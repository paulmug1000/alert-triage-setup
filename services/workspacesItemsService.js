// Split module from workspaces.js (workspacesItemsService.js)
import { waitUntil } from "@vercel/functions";
import { withRetry, extractSheetIdFromUrl, colIndexToLetter } from "./sheetsClient.js";
import { getToleranceValues } from "./sharedHelpers.js";
import {
  isPlaceholderInvoice,
  isPlaceholderExpense,
  isDraftExpense,
  formatInvoiceRefForSheet,
  formatTextForSheetUserEntered,
  stripSheetTextEscape,
  toSheetDateFormat,
  parseSheetDate,
  canonicalizeInvoiceStatus,
  canonicalizeExpenseStatus,
  isJobCostingStyle,
  isVariableRetainerRow,
  isFixedScheduleRetainer,
} from "../utils/helpers.js";
import {
  computeJobCostingContractorFromBills,
  sumRealInvoicesFromGridRows,
  reconcileIncreasedJobBillableTarget,
} from "../utils/jobItemsHelpers.js";
import { sanitizeFormulaInput, resolveClientNameBySheetId, unwrapSheetId } from "./userPermissions.js";
import { logPmaActivity } from "./pmaLogger.js";
import { resolveAuthoritativeJobAnchor, resolveAuthoritativeSlotItemAnchor } from "./relationalJobsService.js";
import {
  updateInvoiceSlotDirect,
  updateExpenseSlotDirect,
  verifyInvoiceSlotDirect,
  verifyExpenseInPulseDirect,
  assignInvoiceToJobDirect,
  assignExpenseToJobDirect,
  moveInvoiceToJobDirect,
  moveExpenseToJobDirect,
} from "./relationalWorkspaceService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { flushImmediateAndScheduleBackgroundClientRecomputes, resolveSupabaseSheetContext } from "./masterEngineService.js";
import { isSupabaseConfigured } from "./supabaseClient.js";
import { resolveAssignedAlertsInMemoryAndCache, reopenUnassignedAlertsInMemory } from "./alertState.js";
import { buildRetainerChildPlaceholderSlot } from "./retainers.js";
import { recordCatalogMoveItemFeedback } from "./matchingLearningFeedbackHooks.js";
import {
  insertChildJobRow_,
  resolveFullJobRowGroup_,
  resolveLiveExpenseSlot_,
  isAutoExpensePlaceholderId_,
  runAdjustAndNormalizeJobSlots_,
  mergeSlotBatchWrites_,
  adjustJobExpensePlaceholders_,
  resetExpenseSlotFormatting_,
  applySlotNoteAndFormattingRelocations_,
  hasNonZeroMoney_,
  resolveLiveInvoiceSlot_,
  isAutoInvoicePlaceholderRef_,
  resetInvoiceSlotFormatting_,
  resolveMasterSheetIdForClient_,
  parseOutgoingsMonthHeaders_,
  parseOutgoingsNoteParts_,
  adjustJobInvoicePlaceholders_,
} from "./workspacesShared.js";

export async function handleAssignExpenseToJob(req, res, sheets) {
  let { clientSheetId, masterSheetId, rowNum, slotNum, expense, expenses, createNewRow, jobLastRow, jobClient, jobName, jobRows, jobUuid, expenseUuid } = req.body;
  const expenseList = Array.isArray(expenses) && expenses.length > 0 ? expenses : (expense ? [expense] : []);
  if (!clientSheetId || expenseList.length === 0) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or expense" });
  }
  if (expenseList.length > 50) {
    return res.status(400).json({ success: false, error: "Too many expenses in batch (max 50)." });
  }
  if (!createNewRow && !jobUuid && !expenseUuid && (!rowNum || !slotNum)) {
    return res.status(400).json({ success: false, error: "Missing rowNum or slotNum" });
  }
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    if (expenseUuid) {
      const slotAnchor = await resolveAuthoritativeSlotItemAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        entityType: "job_expense",
        itemUuid: expenseUuid,
        expectedTabName: "Confirmed",
        fallbackRowNum: rowNum,
        fallbackSlotNum: slotNum,
      });
      if (slotAnchor?.resolved) {
        if (slotAnchor.rowNum) rowNum = slotAnchor.rowNum;
        if (slotAnchor.slotNum) slotNum = slotAnchor.slotNum;
        if (slotAnchor.jobUuid && !jobUuid) jobUuid = slotAnchor.jobUuid;
      }
    }
    if (jobUuid) {
      const anchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid,
        expectedTabName: "Confirmed",
        fallbackRowNum: rowNum,
      });
      if (anchor?.resolved) {
        if (!rowNum && anchor.parentRowNum) rowNum = anchor.parentRowNum;
        if (!slotNum) slotNum = 1;
        jobLastRow = anchor.lastRowNum || jobLastRow || rowNum;
        if ((!Array.isArray(jobRows) || jobRows.length === 0) && Array.isArray(anchor.rowNums)) {
          jobRows = anchor.rowNums;
        }
      }
    }
    const hasRelExpId = Boolean(jobUuid || expenseUuid);
    if (hasRelExpId && !slotNum) slotNum = 1;
    if (!createNewRow && !hasRelExpId && (!rowNum || !slotNum)) {
      return res.status(400).json({ success: false, error: "Missing rowNum or slotNum" });
    }

    /** @type {any} */
    const directAssignExp = await assignExpenseToJobDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      masterSheetId: masterSheetId || "",
      rowNum,
      slotNum,
      expense,
      expenses: expenseList,
      createNewRow: Boolean(createNewRow),
      jobClient: jobClient || "",
      jobName: jobName || "",
      jobUuid: jobUuid || null,
      expenseUuid: expenseUuid || null,
      jobBudget: req.body.jobBudget,
      fromTriage: Boolean(req.body.fromTriage),
      replacePlaceholderSlot: req.body.replacePlaceholderSlot || null,
    });
    if (directAssignExp?.handled) {
      const placed = directAssignExp.placed || [];
      const firstPlaced = placed[0] || { rowNum: directAssignExp.targetRowNum, slotNum: directAssignExp.targetSlotNum, amt: 0 };
      const effectiveClient = directAssignExp.endClient || jobClient || "";
      const effectiveJob = directAssignExp.jobName || jobName || "";
      const jobIdentifier = (effectiveClient && effectiveJob) ? `"${effectiveClient} - ${effectiveJob}"` : `"${effectiveJob || effectiveClient || "Job"}"`;
      const summaryStr = placed.length === 1
        ? `Placed expense '${firstPlaced.description || expenseList[0]?.description || ""}' (£${firstPlaced.amount ?? firstPlaced.amt ?? 0}) into ${jobIdentifier} (Row ${firstPlaced.rowNum}, Slot ${firstPlaced.slotNum})`
        : `Placed ${placed.length} expenses into ${jobIdentifier} sequentially starting at Row ${firstPlaced.rowNum}, Slot ${firstPlaced.slotNum}`;
      const assignedExpenseIds = placed.map((p) => p.appId).filter(Boolean);
      const tenantClient = directAssignExp.clientName || req.body.clientName || "";
      if (assignedExpenseIds.length > 0) {
        await resolveAssignedAlertsInMemoryAndCache(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          expenseIds: assignedExpenseIds,
          sessionId: req.body.sessionId || null,
        }).catch(() => { });
      }
      if (!directAssignExp.didInvalidateCache) {
        await invalidatePmaClientCache(sheetIdClean, masterSheetId || directAssignExp.masterSheetId, ["outgoings", "jobs"]).catch(() => { });
      }
      const bgExpAssign = (async () => {
        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "EXPENSES",
          action: createNewRow ? "Expense Placed (New Row)" : (placed.length > 1 ? "Expenses Placed (Sequential)" : "Expense Placed"),
          summary: summaryStr,
          details: {
            count: placed.length,
            endClient: effectiveClient,
            jobName: effectiveJob,
            clientName: tenantClient,
            placed,
          },
        }).catch(e => console.error("PMA log failed:", e));
      })();
      try { waitUntil(bgExpAssign); } catch (_) { }
      return res.status(200).json({
        success: true,
        placed,
        newRowNum: createNewRow ? directAssignExp.targetRowNum : undefined,
        newRowsCreated: Boolean(directAssignExp.firstNewRowNum || directAssignExp.placeholderAdjustment?.newChildRowCreated),
        placeholderAdjustment: directAssignExp.placeholderAdjustment,
        normalizedSlots: directAssignExp.normalizedSlots,
        ...(directAssignExp.updatedDirectCosts !== undefined ? { updatedDirectCosts: directAssignExp.updatedDirectCosts } : {}),
      });
    }

    if (isSupabaseConfigured()) {
      const ctxCheck = await resolveSupabaseSheetContext({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
      }).catch(() => null);
      if (
        ctxCheck?.clientMode === "supabase" &&
        ctxCheck?.jobsWriteMode === "relational_direct" &&
        ctxCheck?.gridStorageRetired
      ) {
        return res.status(503).json({
          success: false,
          error: "Could not save expense right now. Please try again in a moment.",
        });
      }
    }

    const slotCols = {
      1: { d: "BX", a: "BY", v: "BZ", dt: "CA", dp: "CB", st: "CC", id: "CD" },
      2: { d: "CE", a: "CF", v: "CG", dt: "CH", dp: "CI", st: "CJ", id: "CK" },
      3: { d: "CL", a: "CM", v: "CN", dt: "CO", dp: "CP", st: "CQ", id: "CR" },
    };

    const getExpenseDescription = (exp) => {
      let rawVendor = String(exp?.contactName || "").trim();
      let rawDesc = String(exp?.description || "").trim();
      const rawAccount = String(exp?.accountName || "").trim();
      const bracketRegex = /^([^(]+?)\s*[\(\[]([^)\]]+)[\)\]]$/;

      let vendor = "";
      let description = "";

      if (rawVendor) {
        const vMatch = rawVendor.match(bracketRegex);
        if (vMatch) {
          vendor = vMatch[1].trim();
          description = vMatch[2].trim();
        } else {
          vendor = rawVendor;
        }
      }

      if (rawDesc) {
        const dMatch = rawDesc.match(bracketRegex);
        if (dMatch) {
          if (!vendor) vendor = dMatch[1].trim();
          if (!description || description === rawDesc) description = dMatch[2].trim();
        } else if (!description) {
          if (!vendor || rawDesc.toLowerCase() !== vendor.toLowerCase()) {
            description = rawDesc;
          }
        }
      }

      if (!vendor) {
        vendor = rawDesc || rawAccount || "Expense";
        if (vendor === description) description = "";
      }

      if (description && vendor && description.toLowerCase() === vendor.toLowerCase()) {
        description = "";
      }

      if (vendor && description) return `${vendor} (${description})`;
      return vendor || description || exp?.accountName || "";
    };

    let currRowNum = rowNum;
    let currSlotNum = slotNum;
    let dynamicJobLastRow = jobLastRow || rowNum;

    // Track known rows for this job so multi-item sequential placement can spill across rows
    let knownJobRows = Array.isArray(jobRows) ? jobRows.map(r => typeof r === "object" ? r.rowNum : r) : [rowNum].filter(Boolean);

    if (createNewRow) {
      if (!jobLastRow) return res.status(400).json({ success: false, error: "Missing jobLastRow for createNewRow" });
      const newRowNum = await insertChildJobRow_(sheets, sheetIdClean, jobLastRow, jobClient, jobName);
      currRowNum = newRowNum;
      currSlotNum = 1;
      dynamicJobLastRow = newRowNum;
      knownJobRows.push(newRowNum);
    }

    const valueUpdates = [];
    const dateUpdates = [];
    const placed = [];

    // Live-resolve job rows and slot availability before writing (in parallel with tolerance values lookup)
    const seedRows = knownJobRows.length > 0 ? knownJobRows : [currRowNum].filter(Boolean);
    let [liveGroup, preloadedTolerances] = await Promise.all([
      resolveFullJobRowGroup_(sheets, sheetIdClean, "Confirmed", seedRows).catch(() => null),
      masterSheetId
        ? getToleranceValues(sheets, masterSheetId).catch(() => null)
        : Promise.resolve(null)
    ]);
    if (liveGroup && liveGroup.allRowNums.length > 0) {
      for (const rNum of liveGroup.allRowNums) {
        if (!knownJobRows.includes(rNum)) knownJobRows.push(rNum);
      }
      knownJobRows.sort((a, b) => a - b);
      liveGroup.allRowNums = [...knownJobRows];
      dynamicJobLastRow = Math.max(liveGroup.lastRowNum, ...knownJobRows);
    }

    for (const exp of expenseList) {
      if (!createNewRow && liveGroup) {
        const resolved = await resolveLiveExpenseSlot_(
          sheets,
          sheetIdClean,
          "Confirmed",
          knownJobRows,
          currRowNum,
          currSlotNum,
          exp,
          {
            preferRequestedIfValid: Boolean((!req.body.fromTriage || req.body.replacePlaceholderSlot) && expenseList.length === 1),
            allowReplaceBlankStatusRequestedSlot: Boolean(req.body.replacePlaceholderSlot?.allowReplaceBlankStatusRef),
            cachedAllRows: liveGroup.allRows,
            jobClient,
            jobName
          }
        );
        currRowNum = resolved.rowNum;
        currSlotNum = resolved.slotNum;
        if (resolved.createdNewRow) {
          dynamicJobLastRow = currRowNum;
          if (!knownJobRows.includes(currRowNum)) knownJobRows.push(currRowNum);
          liveGroup.allRows.splice(currRowNum - 1, 0, [jobClient || "", jobName || ""]);
        }
        // Mark slot as occupied in cachedAllRows so subsequent expenses in a multi-item batch pick the next priority slot
        const baseCol = currSlotNum === 1 ? 75 : currSlotNum === 2 ? 82 : 89;
        if (!liveGroup.allRows[currRowNum - 1]) liveGroup.allRows[currRowNum - 1] = [];
        liveGroup.allRows[currRowNum - 1][baseCol] = exp.description || exp.contactName || "Expense";
        liveGroup.allRows[currRowNum - 1][baseCol + 1] = exp.amount || 0;
        liveGroup.allRows[currRowNum - 1][baseCol + 6] = exp.appId || "ASSIGNED";
      } else if (currSlotNum > 3) {
        // If current slot exceeds 3, spill over to the next row of this job or create a new child row
        const nextKnownRow = knownJobRows.find(r => r > currRowNum);
        if (nextKnownRow) {
          currRowNum = nextKnownRow;
          currSlotNum = 1;
        } else {
          const newRowNum = await insertChildJobRow_(sheets, sheetIdClean, dynamicJobLastRow, jobClient, jobName);
          currRowNum = newRowNum;
          currSlotNum = 1;
          dynamicJobLastRow = newRowNum;
          knownJobRows.push(newRowNum);
          if (Array.isArray(liveGroup?.allRows) && Number.isInteger(newRowNum) && newRowNum >= 1) {
            liveGroup.allRows.splice(newRowNum - 1, 0, [jobClient || "", jobName || ""]);
          }
        }
      }

      const slotColsForSlot = slotCols[currSlotNum];
      if (!slotColsForSlot) break;

      const vatAmountRaw = parseFloat(String(exp.vatAmount || "0").replace(/[£$€,]/g, "")) || 0;
      const vatYesNo = Math.abs(vatAmountRaw) > 0.005 ? "Yes" : "No";
      const descToSave = getExpenseDescription(exp);
      const cleanExpStatus = String(exp.status || "").trim().toLowerCase() === "placeholder" ? "" : (exp.status || "");
      const dateStrToWrite = exp.date ? (toSheetDateFormat(exp.date) || exp.date) : "";

      if (liveGroup && liveGroup.allRows) {
        const baseCol = currSlotNum === 1 ? 75 : currSlotNum === 2 ? 82 : 89;
        if (!liveGroup.allRows[currRowNum - 1]) liveGroup.allRows[currRowNum - 1] = [];
        liveGroup.allRows[currRowNum - 1][baseCol] = descToSave;
        liveGroup.allRows[currRowNum - 1][baseCol + 1] = exp.amount || 0;
        liveGroup.allRows[currRowNum - 1][baseCol + 2] = vatYesNo;
        liveGroup.allRows[currRowNum - 1][baseCol + 3] = dateStrToWrite;
        liveGroup.allRows[currRowNum - 1][baseCol + 4] = 30;
        liveGroup.allRows[currRowNum - 1][baseCol + 5] = cleanExpStatus;
        liveGroup.allRows[currRowNum - 1][baseCol + 6] = exp.appId || "";
      }

      valueUpdates.push({
        range: `Confirmed!${slotColsForSlot.d}${currRowNum}:${slotColsForSlot.id}${currRowNum}`,
        values: [[
          formatTextForSheetUserEntered(descToSave),
          exp.amount || 0,
          formatTextForSheetUserEntered(vatYesNo),
          dateStrToWrite,
          30,
          formatTextForSheetUserEntered(cleanExpStatus),
          formatTextForSheetUserEntered(exp.appId || "")
        ]]
      });

      placed.push({
        rowNum: currRowNum,
        slotNum: currSlotNum,
        description: descToSave,
        amount: exp.amount || 0,
        vat: vatYesNo,
        date: dateStrToWrite,
        status: cleanExpStatus,
        transactionId: exp.appId || "",
        appId: exp.appId || ""
      });

      currSlotNum++;
    }

    // Compute slot normalization & placeholder adjustments BEFORE flushing valueUpdates so that any child row insertion
    // happens first and all value writes (placed expenses + new child row A/B/AJ + auto-placeholders + compaction)
    // are executed in a SINGLE values.batchUpdate call!
    let effectiveJobBudget = req.body.jobBudget;
    let varRetAutoBumpedDc = null;
    if (liveGroup && isVariableRetainerRow(liveGroup.parentRow)) {
      let realBillsTotal = 0;
      for (const rNum of liveGroup.allRowNums || []) {
        const rArr = liveGroup.allRows?.[rNum - 1] || [];
        for (let s = 1; s <= 3; s++) {
          const base = s === 1 ? 75 : s === 2 ? 82 : 89;
          const desc = String(rArr[base] || "").trim();
          const amt = parseFloat(String(rArr[base + 1] || "0").replace(/[£$€,\s]/g, "")) || 0;
          const st = String(rArr[base + 5] || "").trim();
          const id = String(rArr[base + 6] || "").trim();
          if (amt !== 0 && !isDraftExpense(id, st) && !isAutoExpensePlaceholderId_(id) && !isPlaceholderExpense(id, desc, st)) {
            realBillsTotal += amt;
          }
        }
      }
      realBillsTotal = Math.round(realBillsTotal * 100) / 100;
      const isJC = isJobCostingStyle({ headers: liveGroup.allRows?.[0] || [] });
      const curTarget = isJC
        ? (parseFloat(String(liveGroup.parentRow?.[10] || "0").replace(/[£$€,\s]/g, "")) || 0)
        : (parseFloat(String(liveGroup.parentRow?.[33] || "0").replace(/[£$€,\s]/g, "")) || 0);
      const nextTarget = isJC
        ? computeJobCostingContractorFromBills({
            realAttachedBills: realBillsTotal,
            externalCosts: parseFloat(String(liveGroup.parentRow?.[16] || "0").replace(/[£$€,\s]/g, "")) || 0,
            legacyPropSuccFeeAmt: 0,
          })
        : realBillsTotal;
      if (nextTarget > curTarget + 0.01) {
        try {
          const fResp = await sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `Confirmed!A${liveGroup.parentRowNum}:AM${liveGroup.parentRowNum}`,
            valueRenderOption: "FORMULA",
          });
          const fRow = fResp.data?.values?.[0] || [];
          const dcColIdx = isJC ? 10 : 33;
          const dcColLetter = isJC ? "K" : "AH";
          const dcFormula = String(fRow[dcColIdx] ?? "").trim();
          if (!dcFormula.startsWith("=")) {
            valueUpdates.push({ range: `Confirmed!${dcColLetter}${liveGroup.parentRowNum}`, values: [[nextTarget]] });
            if (liveGroup.parentRow) liveGroup.parentRow[dcColIdx] = nextTarget;
            if (liveGroup.allRows?.[liveGroup.parentRowNum - 1]) liveGroup.allRows[liveGroup.parentRowNum - 1][dcColIdx] = nextTarget;
            if (isJC) {
              if (liveGroup.parentRow) liveGroup.parentRow[33] = realBillsTotal;
              if (liveGroup.allRows?.[liveGroup.parentRowNum - 1]) liveGroup.allRows[liveGroup.parentRowNum - 1][33] = realBillsTotal;
            }
            effectiveJobBudget = realBillsTotal;
            varRetAutoBumpedDc = nextTarget;
          }
        } catch (fErr) {
          console.warn("Variable retainer AH formula check warning:", fErr.message);
        }
      }
    }

    let placeholderAdjustment = null;
    let normalizedSlots = [];
    let slotRelocations = [];
    let mergedValueUpdates = valueUpdates;
    try {
      if (liveGroup) {
        const normRes = await runAdjustAndNormalizeJobSlots_(
          sheets,
          sheetIdClean,
          "Confirmed",
          liveGroup,
          "expense",
          { jobBudgetOrRevenue: effectiveJobBudget, masterSheetId, preloadedTolerances }
        );
        placeholderAdjustment = normRes.placeholderAdjustment;
        normalizedSlots = normRes.normalizedSlots;
        slotRelocations = normRes.relocations;
        knownJobRows = [...liveGroup.allRowNums];
        mergedValueUpdates = mergeSlotBatchWrites_(valueUpdates, normRes.batchData);
        if (slotRelocations.length > 0) {
          for (const p of placed) {
            const rel = slotRelocations.find(r => !r.isEmpty && r.fromRow === p.rowNum && r.fromSlot === p.slotNum);
            if (rel) {
              p.rowNum = rel.toRow;
              p.slotNum = rel.toSlot;
            }
          }
        }
      } else {
        placeholderAdjustment = await adjustJobExpensePlaceholders_(
          sheets,
          sheetIdClean,
          "Confirmed",
          knownJobRows,
          req.body.jobBudget,
          masterSheetId,
          null,
          { preloadedTolerances, returnBatchDataOnly: true }
        );
        if (placeholderAdjustment?.newChildRow && !knownJobRows.includes(placeholderAdjustment.newChildRow)) {
          knownJobRows.push(placeholderAdjustment.newChildRow);
        }
        if (Array.isArray(placeholderAdjustment?.batchData) && placeholderAdjustment.batchData.length > 0) {
          mergedValueUpdates = mergeSlotBatchWrites_(valueUpdates, placeholderAdjustment.batchData);
        }
      }
    } catch (pErr) {
      console.warn("handleAssignExpenseToJob placeholder/normalization adjustment failed (non-fatal):", pErr.message);
    }

    if (mergedValueUpdates.length > 0) {
      for (const p of placed) {
        await resetExpenseSlotFormatting_(sheets, sheetIdClean, "Confirmed", p.rowNum, p.slotNum);
      }
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: mergedValueUpdates,
        },
      });
    }

    const jobIdentifier = (jobClient && jobName) ? `"${jobClient} - ${jobName}"` : `"${jobName || jobClient || "Job"}"`;

    const summaryStr = placed.length === 1
      ? `Placed expense '${placed[0].description}' (£${placed[0].amount}) into ${jobIdentifier} (Row ${placed[0].rowNum}, Slot ${placed[0].slotNum})`
      : `Placed ${placed.length} expenses into ${jobIdentifier} sequentially starting at Row ${placed[0].rowNum}, Slot ${placed[0].slotNum}`;

    const assignedExpenseIds = placed.map(p => p.appId || p.transactionId).filter(Boolean);
    let tenantClient = req.body.clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId).catch(() => "");
    }
    if (assignedExpenseIds.length > 0) {
      await resolveAssignedAlertsInMemoryAndCache(sheets, {
        acSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        expenseIds: assignedExpenseIds,
        sessionId: req.body.sessionId || null,
      }).catch(() => { });
    }

    const bgTasks = (async () => {
      if (liveGroup && slotRelocations.length > 0) {
        await applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, "Confirmed", liveGroup, "expense", slotRelocations);
      }
      try {
        await invalidatePmaClientCache(sheetIdClean, masterSheetId, ["outgoings", "jobs"]);
      } catch (cErr) { }
      if (tenantClient) {
        await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });
      }
      try {
        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "EXPENSES",
          action: createNewRow ? "Expense Placed (New Row)" : (placed.length > 1 ? "Expenses Placed (Sequential)" : "Expense Placed"),
          summary: summaryStr,
          details: {
            count: placed.length,
            endClient: jobClient,
            jobName,
            clientName: tenantClient,
            placed
          }
        });
      } catch (e) {
        console.error("PMA log failed:", e);
      }
    })();
    try { waitUntil(bgTasks); } catch (_) { }

    return res.status(200).json({
      success: true,
      placed,
      newRowNum: createNewRow ? currRowNum : undefined,
      newRowsCreated: Boolean(
        knownJobRows.length > (Array.isArray(jobRows) ? jobRows.length : 1) ||
        placeholderAdjustment?.newChildRowCreated
      ),
      placeholderAdjustment,
      normalizedSlots,
      ...(varRetAutoBumpedDc !== null ? { updatedDirectCosts: varRetAutoBumpedDc } : {})
    });
  } catch (err) {
    console.error("❌ assign_expense_to_job error:", err);
    const code = Number(err?.statusCode) >= 400 && Number(err?.statusCode) < 600 ? Number(err.statusCode) : 500;
    return res.status(code).json({ success: false, error: err.message });
  }
}

export async function handleUpdateExpenseSlot(req, res, sheets) {
  let { clientSheetId, masterSheetId, rowNum, slotNum, expense, deleteSlot, tabName, jobClient, jobName, createNewRow, jobUuid, expenseUuid, expenseRef, clearAllSiblingTranches } = req.body;
  if (!clientSheetId || (!expenseUuid && !jobUuid && (!rowNum || (!slotNum && !createNewRow)))) return res.status(400).json({ success: false, error: "Missing clientSheetId, rowNum, or slotNum" });
  if (!deleteSlot && !expense) return res.status(400).json({ success: false, error: "Missing expense (or set deleteSlot: true)" });
  try {
    const sheetIdClean = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
    const masterIdClean = masterSheetId ? unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId) : "";
    let targetTab = tabName ? String(tabName).trim() : "Confirmed";
    if (targetTab !== "Confirmed" && targetTab !== "Pipeline") {
      return res.status(400).json({ success: false, error: "Invalid tabName" });
    }

    let resolvedAnchorRowNums = null;
    if (expenseUuid) {
      const slotAnchor = await resolveAuthoritativeSlotItemAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        entityType: "job_expense",
        itemUuid: expenseUuid,
        expectedTabName: targetTab,
        fallbackRowNum: rowNum,
        fallbackSlotNum: slotNum,
      });
      if (slotAnchor?.resolved) {
        if (slotAnchor.rowNum) rowNum = slotAnchor.rowNum;
        if (slotAnchor.slotNum) slotNum = slotAnchor.slotNum;
        if (slotAnchor.jobUuid && !jobUuid) jobUuid = slotAnchor.jobUuid;
        if (slotAnchor.tabName) targetTab = slotAnchor.tabName;
      }
    }
    if (jobUuid) {
      const anchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid,
        expectedTabName: targetTab,
        fallbackRowNum: rowNum,
      });
      if (anchor?.resolved) {
        if (createNewRow) {
          rowNum = anchor.lastRowNum || rowNum || anchor.parentRowNum;
        } else if (!rowNum && anchor.parentRowNum) {
          rowNum = anchor.parentRowNum;
        }
        if (Array.isArray(anchor.rowNums) && anchor.rowNums.length > 0) {
          resolvedAnchorRowNums = anchor.rowNums;
        }
        if (anchor.tabName && !tabName) targetTab = anchor.tabName;
      }
    }

    let actualRowNum = rowNum !== undefined && rowNum !== null && String(rowNum).trim() !== "" ? parseInt(rowNum, 10) : NaN;
    const hasExpenseRelId = Boolean(jobUuid || expenseUuid);
    if ((isNaN(actualRowNum) || actualRowNum < 2) && !hasExpenseRelId) {
      return res.status(400).json({ success: false, error: "Invalid rowNum" });
    }
    let actualSlotNum = parseInt(slotNum, 10);

    /** @type {any} */
    const directExpRes = await updateExpenseSlotDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      targetTab,
      rowNum: !isNaN(actualRowNum) && actualRowNum >= 2 ? actualRowNum : null,
      slotNum: actualSlotNum,
      jobUuid: jobUuid || null,
      expenseUuid: expenseUuid || null,
      expense,
      deleteSlot: Boolean(deleteSlot),
      createNewRow: Boolean(createNewRow),
      expenseRef: expenseRef || "",
      clearAllSiblingTranches: Boolean(clearAllSiblingTranches),
      jobClient: jobClient || "",
      jobName: jobName || "",
      jobBudget: req.body.jobBudget,
      updateJobBudget: Boolean(req.body.updateJobBudget),
      newJobBudget: req.body.newJobBudget,
      keepJobBudget: Boolean(req.body.keepJobBudget),
      fromTriage: Boolean(req.body.fromTriage),
      masterSheetId: masterIdClean,
    });
    if (directExpRes?.handled) {
      if (directExpRes.alreadyDeleted) {
        return res.status(200).json({
          success: true,
          alreadyDeleted: true,
          message: directExpRes.message || "Expense was not found on this job. It appears to have already been removed.",
        });
      }
      let retainerFollowUpWarning = null;
      if (
        !deleteSlot &&
        targetTab === "Confirmed" &&
        req.body.updatePeriodDirectCost &&
        req.body.newPeriodDirectCosts !== undefined &&
        req.body.newPeriodDirectCosts !== null
      ) {
        const { applyFixedRetainerPlacementFollowUpDirect } = await import("./relationalRetainersService.js");
        const fRes = await applyFixedRetainerPlacementFollowUpDirect({
          clientSheetId: sheetIdClean,
          masterSheetId: masterIdClean || directExpRes.masterSheetId || "",
          clientName: directExpRes.clientName || req.body.clientName || "",
          jobUuid: directExpRes.jobUuid || jobUuid || null,
          retainerPeriodId: req.body.retainerPeriodId || null,
          periodIndex: req.body.retainerPeriodIndex ?? null,
          rowOffset: req.body.retainerRowOffset ?? null,
          rowNum: directExpRes.rowNum ?? actualRowNum ?? null,
          periodYm: String(req.body.retainerPeriodYm || ""),
          updatePeriodDirectCost: true,
          newPeriodDirectCosts: req.body.newPeriodDirectCosts,
          isSysAdmin: Boolean(req._liveSessionUser?.isAdmin || req._liveSessionUser?.role === "Admin"),
          userEmail: req._liveSessionUser?.email || "",
        }).catch((err) => {
          console.error("Fixed retainer period DC follow-up failed:", err?.message || err);
          return { success: false, error: err?.message || "Failed updating retainer period direct cost." };
        });
        if (fRes && fRes.success === false) {
          retainerFollowUpWarning = fRes.error || "Failed updating retainer period direct cost.";
        }
      }
      if (!directExpRes.didInvalidateCache) {
        await invalidatePmaClientCache(sheetIdClean, masterIdClean || directExpRes.masterSheetId, ["outgoings", "jobs", "retainers", "cash"]).catch(() => { });
      }
      const tenantClient = directExpRes.clientName || req.body.clientName || "";
      const incomingExpId = String(expense?.transactionId || expense?.appId || "").trim();
      const incomingIsReal = !deleteSlot && incomingExpId && !isPlaceholderExpense(incomingExpId, expense?.description || "", expense?.status || "");
      const oldExpId = directExpRes.deletedSlotAppId || "";
      const replacedRealExp = oldExpId && (
        deleteSlot || !incomingIsReal || oldExpId.replace(/^#/, "").toLowerCase() !== incomingExpId.replace(/^#/, "").toLowerCase()
      );
      if (targetTab === "Confirmed" && replacedRealExp) {
        await reopenUnassignedAlertsInMemory(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          clientSheetId: sheetIdClean,
          expenseIds: [oldExpId],
        }).catch(() => { });
      }
      if (targetTab === "Confirmed" && incomingIsReal) {
        await resolveAssignedAlertsInMemoryAndCache(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          expenseIds: [incomingExpId],
          sessionId: req.body.sessionId || null,
        }).catch(() => { });
      }
      const bgExpLog = (async () => {
        const endClient = req.body.endClientName || directExpRes.endClient || "";
        const job = req.body.jobName || directExpRes.jobName || "";
        const jobIdentifier = (endClient && job) ? `"${endClient} - ${job}"` : `"${job || endClient || `Row ${directExpRes.rowNum}`}"`;
        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: directExpRes.clientName || req.body.clientName || "",
          category: "EXPENSES",
          action: deleteSlot ? "Expense Slot Cleared" : "Expense Slot Updated",
          summary: deleteSlot
            ? `Cleared expense slot #${directExpRes.slotNum} on ${targetTab} Row ${directExpRes.rowNum} for ${jobIdentifier}`
            : `Updated expense slot #${directExpRes.slotNum} on ${targetTab} Row ${directExpRes.rowNum} for ${jobIdentifier} (${expense?.description || "Expense"}, £${expense?.amount || 0})`,
          details: {
            slotNum: directExpRes.slotNum,
            rowNum: directExpRes.rowNum,
            endClient,
            jobName: job,
            clientName: directExpRes.clientName || req.body.clientName || "",
            deleteSlot: Boolean(deleteSlot),
            description: expense?.description,
            amount: expense?.amount,
            status: expense?.status,
          },
        }).catch(e => console.error("PMA log failed:", e));
      })();
      try { waitUntil(bgExpLog); } catch (_) { }
      return res.status(200).json({
        success: true,
        rowNum: directExpRes.rowNum,
        slotNum: directExpRes.slotNum,
        jobUuid: directExpRes.jobUuid || jobUuid || null,
        expenseUuid: directExpRes.expenseUuid || expenseUuid || null,
        placeholderAdjustment: directExpRes.placeholderAdjustment || null,
        normalizedSlots: directExpRes.normalizedSlots || [],
        ...(directExpRes.updatedDirectCosts !== undefined ? { updatedDirectCosts: directExpRes.updatedDirectCosts } : {}),
        ...(retainerFollowUpWarning ? { followUpWarning: retainerFollowUpWarning } : {}),
      });
    }

    if (isNaN(actualRowNum) || actualRowNum < 2) {
      return res.status(400).json({ success: false, error: "Invalid rowNum" });
    }

    let resolvedExpenseJobRows = Array.isArray(req.body.jobRowNums) && req.body.jobRowNums.length > 0
      ? req.body.jobRowNums
      : (resolvedAnchorRowNums || [actualRowNum]);

    const [liveGroup, preloadedTolerances] = await Promise.all([
      resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, resolvedExpenseJobRows).catch(() => null),
      masterIdClean
        ? getToleranceValues(sheets, masterIdClean).catch(() => null)
        : Promise.resolve(null),
    ]);

    if (liveGroup && liveGroup.allRowNums.length > 0) {
      resolvedExpenseJobRows = [...liveGroup.allRowNums];
    }

    let deferredChildRowWrites = [];
    if (createNewRow) {
      const childResult = await insertChildJobRow_(sheets, sheetIdClean, actualRowNum, jobClient || "", jobName || "", {
        deferValueWrites: true,
        tabName: targetTab,
      });
      const newRowNum = typeof childResult === "object" ? childResult.targetRowNum : childResult;
      if (childResult?.valueUpdates) deferredChildRowWrites = childResult.valueUpdates;
      actualRowNum = newRowNum;
      actualSlotNum = 1;
      if (!resolvedExpenseJobRows.includes(newRowNum)) resolvedExpenseJobRows.push(newRowNum);
      if (liveGroup) {
        if (!liveGroup.allRowNums.includes(newRowNum)) liveGroup.allRowNums.push(newRowNum);
        liveGroup.allRowNums.sort((a, b) => a - b);
        liveGroup.lastRowNum = Math.max(liveGroup.lastRowNum, newRowNum);
        if (Array.isArray(liveGroup.allRows)) {
          liveGroup.allRows.splice(newRowNum - 1, 0, [jobClient || "", jobName || ""]);
        }
      }
    } else if (!deleteSlot && expense) {
      try {
        const liveResolved = await resolveLiveExpenseSlot_(
          sheets,
          sheetIdClean,
          targetTab,
          resolvedExpenseJobRows,
          actualRowNum,
          actualSlotNum,
          expense,
          {
            preferRequestedIfValid: !req.body.fromTriage,
            cachedAllRows: liveGroup?.allRows || null,
            jobClient: jobClient || req.body.endClientName || "",
            jobName: jobName || ""
          }
        );
        if (liveResolved?.rowNum && liveResolved?.slotNum) {
          actualRowNum = liveResolved.rowNum;
          actualSlotNum = liveResolved.slotNum;
          if (Array.isArray(liveResolved.allRowNums) && liveResolved.allRowNums.length > 0) {
            resolvedExpenseJobRows = liveResolved.allRowNums;
          }
        }
      } catch (liveErr) {
        console.warn("Live expense slot verification skipped:", liveErr.message);
      }
    }

    const slotCols = {
      1: { d: "BX", a: "BY", v: "BZ", dt: "CA", dp: "CB", st: "CC", id: "CD" },
      2: { d: "CE", a: "CF", v: "CG", dt: "CH", dp: "CI", st: "CJ", id: "CK" },
      3: { d: "CL", a: "CM", v: "CN", dt: "CO", dp: "CP", st: "CQ", id: "CR" },
    }[actualSlotNum];
    if (!slotCols) return res.status(400).json({ success: false, error: "Invalid slotNum" });

    const isExpPlaceholder = !deleteSlot && expense && (
      isPlaceholderExpense(expense.transactionId, expense.description, expense.status) ||
      (!String(expense.transactionId || "").trim() && String(expense.status || "").trim().toLowerCase() === "placeholder")
    );
    const sanitizedExpStatus = (!deleteSlot && expense)
      ? (isExpPlaceholder || String(expense.status || "").trim().toLowerCase() === "placeholder" ? "" : (expense.status || ""))
      : "";

    const formattedDate = (!deleteSlot && expense?.date) ? (toSheetDateFormat(expense.date) || expense.date) : "";
    const values = deleteSlot
      ? ["", "", "", "", "", "", ""]
      : [
        sanitizeFormulaInput(expense.description || ""),
        expense.amount || 0,
        expense.vat || "No",
        formattedDate,
        expense.daysToPay || 30,
        sanitizeFormulaInput(sanitizedExpStatus),
        sanitizeFormulaInput(expense.transactionId || ""),
      ];

    const expBaseCol = actualSlotNum === 1 ? 75 : actualSlotNum === 2 ? 82 : 89;
    const prevRowSnapshotExp = liveGroup?.allRows?.[actualRowNum - 1] ? [...liveGroup.allRows[actualRowNum - 1]] : null;
    const prevExpIdRaw = prevRowSnapshotExp ? String(prevRowSnapshotExp[expBaseCol + 6] ?? "").trim() : "";
    const prevSlotAppId = (
      prevExpIdRaw &&
      !isPlaceholderExpense(prevExpIdRaw, String(prevRowSnapshotExp[expBaseCol] ?? ""), String(prevRowSnapshotExp[expBaseCol + 5] ?? ""))
    ) ? prevExpIdRaw : "";

    // Update cachedAllRows in-place so adjustJobExpensePlaceholders_ needs zero additional reads
    if (liveGroup?.allRows) {
      if (!liveGroup.allRows[actualRowNum - 1]) liveGroup.allRows[actualRowNum - 1] = [];
      for (let k = 0; k < 7; k++) {
        liveGroup.allRows[actualRowNum - 1][expBaseCol + k] = values[k];
      }
    }

    const sheetValues = deleteSlot
      ? ["", "", "", "", "", "", ""]
      : [
        formatTextForSheetUserEntered(expense.description || ""),
        values[1],
        formatTextForSheetUserEntered(values[2]),
        values[3],
        values[4],
        formatTextForSheetUserEntered(values[5]),
        formatTextForSheetUserEntered(expense.transactionId || ""),
      ];

    let allWriteData = [
      ...deferredChildRowWrites,
      {
        range: `${targetTab}!${slotCols.d}${actualRowNum}:${slotCols.id}${actualRowNum}`,
        values: [sheetValues],
      },
    ];

    if (deleteSlot && clearAllSiblingTranches && prevSlotAppId && liveGroup?.allRowNums) {
      const slotColsByNum = {
        1: { d: "BX", id: "CD", base: 75 },
        2: { d: "CE", id: "CK", base: 82 },
        3: { d: "CL", id: "CR", base: 89 },
      };
      const prevLower = prevSlotAppId.toLowerCase();
      for (const rNum of liveGroup.allRowNums) {
        const rArr = liveGroup.allRows?.[rNum - 1] || [];
        for (const sNum of [1, 2, 3]) {
          if (Number(rNum) === Number(actualRowNum) && Number(sNum) === Number(actualSlotNum)) continue;
          const sc = slotColsByNum[sNum];
          const sId = String(rArr[sc.base + 6] ?? "").trim();
          if (sId && sId.toLowerCase() === prevLower) {
            for (let k = 0; k < 7; k++) rArr[sc.base + k] = "";
            allWriteData.push({
              range: `${targetTab}!${sc.d}${rNum}:${sc.id}${rNum}`,
              values: [["", "", "", "", "", "", ""]],
            });
          }
        }
      }
    }

    let varRetAutoBumpedDc = null;
    if (
      targetTab === "Confirmed" &&
      !deleteSlot &&
      !isExpPlaceholder &&
      liveGroup?.parentRow &&
      isVariableRetainerRow(liveGroup.parentRow)
    ) {
      const pRowNum = liveGroup.parentRowNum || actualRowNum;
      const pRowArr = liveGroup.allRows?.[pRowNum - 1] || liveGroup.parentRow;
      let realBillsTotal = 0;
      for (const rn of (liveGroup.allRowNums || [pRowNum])) {
        const rArr = liveGroup.allRows?.[rn - 1] || [];
        for (const baseCol of [75, 82, 89]) {
          const dStr = String(rArr[baseCol] ?? "").trim();
          const aNum = parseFloat(String(rArr[baseCol + 1] ?? "").replace(/[£$€,\s]/g, "")) || 0;
          const stStr = String(rArr[baseCol + 5] ?? "").trim().toLowerCase();
          const idStr = String(rArr[baseCol + 6] ?? "").trim();
          if (Math.abs(aNum) > 0.005 && !isDraftExpense(stStr) && (!isAutoExpensePlaceholderId_(idStr) && (!isPlaceholderExpense(idStr, dStr, stStr) || stStr === "paid" || stStr === "received"))) {
            realBillsTotal += aNum;
          }
        }
      }
      realBillsTotal = Math.round(realBillsTotal * 100) / 100;
      const isJC = isJobCostingStyle({ headers: liveGroup.allRows?.[0] || [] });
      const curDC = parseFloat(String(pRowArr[isJC ? 10 : 33] ?? "").replace(/[£$€,\s]/g, "")) || 0;
      const needsBump = realBillsTotal > curDC + 0.01 || (isJC && realBillsTotal < 0 && realBillsTotal < curDC - 0.01);
      if (needsBump) {
        const fResp = await sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `Confirmed!${isJC ? "K" : "AH"}${pRowNum}`,
          valueRenderOption: "FORMULA",
        }).catch(() => null);
        const existingF = String(fResp?.data?.values?.[0]?.[0] ?? "").trim();
        if (!existingF.startsWith("=")) {
          varRetAutoBumpedDc = realBillsTotal;
          allWriteData.push({ range: `Confirmed!${isJC ? "K" : "AH"}${pRowNum}`, values: [[varRetAutoBumpedDc]] });
          pRowArr[isJC ? 10 : 33] = varRetAutoBumpedDc;
          if (!isJC) pRowArr[33] = varRetAutoBumpedDc;
        }
      }
    }

    let placeholderAdjustment = null;
    let normalizedSlots = [];
    let slotRelocations = [];
    try {
      const effectiveBudgetArg = varRetAutoBumpedDc !== null ? varRetAutoBumpedDc : req.body.jobBudget;
      if (liveGroup) {
        const normRes = await runAdjustAndNormalizeJobSlots_(
          sheets,
          sheetIdClean,
          targetTab,
          liveGroup,
          "expense",
          { jobBudgetOrRevenue: effectiveBudgetArg, masterSheetId: masterIdClean, preloadedTolerances }
        );
        placeholderAdjustment = normRes.placeholderAdjustment;
        normalizedSlots = normRes.normalizedSlots;
        slotRelocations = normRes.relocations;
        allWriteData = mergeSlotBatchWrites_(allWriteData, normRes.batchData);
      } else {
        placeholderAdjustment = await adjustJobExpensePlaceholders_(
          sheets,
          sheetIdClean,
          targetTab,
          resolvedExpenseJobRows,
          req.body.jobBudget,
          masterIdClean,
          null,
          { preloadedTolerances, returnBatchDataOnly: true }
        );
        if (Array.isArray(placeholderAdjustment?.batchData) && placeholderAdjustment.batchData.length > 0) {
          allWriteData = mergeSlotBatchWrites_(allWriteData, placeholderAdjustment.batchData);
        }
      }
    } catch (pErr) {
      console.warn("handleUpdateExpenseSlot placeholder/normalization adjustment failed (non-fatal):", pErr.message);
    }

    if (!deleteSlot && !isExpPlaceholder) {
      await resetExpenseSlotFormatting_(sheets, sheetIdClean, targetTab, actualRowNum, actualSlotNum);
    }

    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: sheetIdClean,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: allWriteData,
      },
    });

    let tenantClient = req.body.clientName || "";
    if (!tenantClient && targetTab === "Confirmed") {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId).catch(() => "");
    }
    const incomingExpIdLegacy = String(expense?.transactionId || expense?.appId || "").trim();
    const incomingIsRealLegacy = !deleteSlot && !isExpPlaceholder && incomingExpIdLegacy;
    const replacedLegacyExp = prevSlotAppId && (
      deleteSlot || !incomingIsRealLegacy || prevSlotAppId.replace(/^#/, "").toLowerCase() !== incomingExpIdLegacy.replace(/^#/, "").toLowerCase()
    );
    if (targetTab === "Confirmed" && replacedLegacyExp) {
      await reopenUnassignedAlertsInMemory(sheets, {
        acSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        clientSheetId: sheetIdClean,
        expenseIds: [prevSlotAppId],
        confirmedRows: liveGroup?.allRows || null,
      }).catch(() => { });
    }
    if (targetTab === "Confirmed" && incomingIsRealLegacy) {
      await resolveAssignedAlertsInMemoryAndCache(sheets, {
        acSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        expenseIds: [incomingExpIdLegacy],
        sessionId: req.body.sessionId || null,
      }).catch(() => { });
    }

    const bgTasks = (async () => {
      if (liveGroup && slotRelocations.length > 0) {
        await applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, targetTab, liveGroup, "expense", slotRelocations);
      }
      try {
        await invalidatePmaClientCache(sheetIdClean, masterIdClean, ["outgoings", "jobs", "retainers", "cash"]);
      } catch (_) { }
      try {
        if (!tenantClient) {
          tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
        }
        if (tenantClient) {
          await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });
          if (replacedLegacyExp) {
            await import("./masterSyncEngine.js")
              .then(({ recomputeClientComparisonsInSupabase }) =>
                recomputeClientComparisonsInSupabase(sheets, tenantClient)
              )
              .catch(() => { });
          }
        }
        let endClient = req.body.endClientName || String(liveGroup?.parentRow?.[0] || "").trim() || "";
        let job = req.body.jobName || String(liveGroup?.parentRow?.[1] || "").trim() || "";
        const jobIdentifier = (endClient && job) ? `"${endClient} - ${job}"` : `"${job || endClient || `Row ${rowNum}`}"`;

        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "EXPENSES",
          action: deleteSlot ? "Expense Slot Cleared" : "Expense Slot Updated",
          summary: deleteSlot
            ? `Cleared expense slot #${slotNum} on ${targetTab} Row ${rowNum} for ${jobIdentifier}`
            : `Updated expense slot #${slotNum} on ${targetTab} Row ${rowNum} for ${jobIdentifier} (${expense?.description || "Expense"}, £${expense?.amount || 0})`,
          details: {
            slotNum,
            rowNum,
            endClient,
            jobName: job,
            clientName: tenantClient,
            deleteSlot: !!deleteSlot,
            description: expense?.description,
            amount: expense?.amount,
            status: expense?.status
          }
        });
      } catch (e) {
        console.error("PMA log failed:", e);
      }
    })();
    try { waitUntil(bgTasks); } catch (_) { }

    return res.status(200).json({
      success: true,
      rowNum: actualRowNum,
      slotNum: actualSlotNum,
      placeholderAdjustment,
      normalizedSlots,
      ...(varRetAutoBumpedDc !== null ? { updatedDirectCosts: varRetAutoBumpedDc } : {})
    });
  } catch (err) {
    console.error("❌ update_expense_slot error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleAssignInvoiceToJob(req, res, sheets) {
  let {
    clientSheetId, masterSheetId, rowNum, slotNum, invoice, invoices, createNewRow,
    jobLastRow, jobClient, jobName, updateClientName, newClientName, jobRowNums,
    updateJobName, newJobName, isRetainerMonth, jobUuid, invoiceUuid
  } = req.body;
  const invoiceList = Array.isArray(invoices) && invoices.length > 0
    ? invoices
    : (invoice ? [invoice] : []);
  const primaryInvoice = invoiceList[0] || null;

  console.log(`ℹ PMA handleAssignInvoiceToJob: client="${req.body.clientName}", job="${jobName}", count=${invoiceList.length}, invoiceNo="${primaryInvoice?.invoiceNo}", createNewRow=${createNewRow}, rowNum=${rowNum}, slotNum=${slotNum}`);
  if (!clientSheetId || invoiceList.length === 0) {
    console.error(`❌ PMA handleAssignInvoiceToJob: Missing clientSheetId (${clientSheetId}) or invoice (${invoiceList.length})`);
    return res.status(400).json({ success: false, error: "Missing clientSheetId or invoice" });
  }
  if (invoiceList.length > 50) {
    return res.status(400).json({ success: false, error: "Too many invoices in a single placement request (max 50)." });
  }
  if (!createNewRow && !jobUuid && !invoiceUuid && (!rowNum || !slotNum)) {
    console.error(`❌ PMA handleAssignInvoiceToJob: Missing rowNum (${rowNum}) or slotNum (${slotNum})`);
    return res.status(400).json({ success: false, error: "Missing rowNum or slotNum" });
  }
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    if (invoiceUuid) {
      const slotAnchor = await resolveAuthoritativeSlotItemAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        entityType: "job_invoice",
        itemUuid: invoiceUuid,
        expectedTabName: "Confirmed",
        fallbackRowNum: rowNum,
        fallbackSlotNum: slotNum,
      });
      if (slotAnchor?.resolved) {
        if (slotAnchor.rowNum) rowNum = slotAnchor.rowNum;
        if (slotAnchor.slotNum) slotNum = slotAnchor.slotNum;
        if (slotAnchor.jobUuid && !jobUuid) jobUuid = slotAnchor.jobUuid;
      }
    }
    if (jobUuid) {
      const anchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid,
        expectedTabName: "Confirmed",
        fallbackRowNum: rowNum,
      });
      if (anchor?.resolved) {
        if (!rowNum && anchor.parentRowNum) rowNum = anchor.parentRowNum;
        if (!slotNum) slotNum = 1;
        jobLastRow = anchor.lastRowNum || jobLastRow || rowNum;
        if ((!Array.isArray(jobRowNums) || jobRowNums.length === 0) && Array.isArray(anchor.rowNums)) {
          jobRowNums = anchor.rowNums;
        }
      }
    }
    const hasRelInvId = Boolean(jobUuid || invoiceUuid);
    if (hasRelInvId && !slotNum) slotNum = 1;
    if (!createNewRow && !hasRelInvId && (!rowNum || !slotNum)) {
      console.error(`❌ PMA handleAssignInvoiceToJob: Missing rowNum (${rowNum}) or slotNum (${slotNum}) after UUID lookup`);
      return res.status(400).json({ success: false, error: "Missing rowNum or slotNum" });
    }

    /** @type {any} */
    const directAssignInv = await assignInvoiceToJobDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      masterSheetId: masterSheetId || "",
      rowNum,
      slotNum,
      invoice,
      invoices: invoiceList,
      createNewRow: Boolean(createNewRow),
      jobClient: jobClient || "",
      jobName: jobName || "",
      updateClientName: Boolean(updateClientName),
      newClientName: newClientName || "",
      updateJobName: Boolean(updateJobName),
      newJobName: newJobName || "",
      updateJobRevenue: Boolean(req.body.updateJobRevenue),
      newJobRevenue: req.body.newJobRevenue,
      keepJobRevenue: Boolean(req.body.keepJobRevenue),
      unlinkExternalRevenue: Boolean(req.body.unlinkExternalRevenue),
      updateJobRecharged: Boolean(req.body.updateJobRecharged),
      newJobRecharged: req.body.newJobRecharged,
      explicitSlotSelection: Boolean(req.body.explicitSlotSelection),
      keepManualPlaceholders: req.body.keepManualPlaceholders !== undefined ? Boolean(req.body.keepManualPlaceholders) : undefined,
      allowReplaceBlankStatusRef: Boolean(req.body.allowReplaceBlankStatusRef),
      fromTriage: Boolean(req.body.fromTriage),
      jobUuid: jobUuid || null,
      invoiceUuid: invoiceUuid || null,
    });
    if (directAssignInv?.handled) {
      if (!directAssignInv.didInvalidateCache) {
        await invalidatePmaClientCache(
          sheetIdClean,
          masterSheetId || directAssignInv.masterSheetId,
          ["invoices", "jobs", "retainers", "cash"]
        ).catch(() => { });
      }
      const endClient = directAssignInv.endClient || jobClient || "";
      const effectiveJob = directAssignInv.jobName || jobName || "";
      const jobIdentifier = (endClient && effectiveJob) ? `"${endClient} - ${effectiveJob}"` : `"${effectiveJob || endClient || "Job"}"`;
      const placedInvoiceNos = invoiceList.map((i) => i?.invoiceNo || i?.ref).filter(Boolean);
      const tenantClient = directAssignInv.clientName || req.body.clientName || "";
      if (placedInvoiceNos.length > 0) {
        await resolveAssignedAlertsInMemoryAndCache(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          invoiceNos: placedInvoiceNos,
          sessionId: req.body.sessionId || null,
        }).catch(() => { });
      }
      const bgInvAssign = (async () => {
        const totalPlacedAmt = invoiceList.reduce((s, i) => s + (parseFloat(i?.amount) || 0), 0);
        const logSummary = invoiceList.length === 1
          ? `Placed invoice #${primaryInvoice.invoiceNo} (£${primaryInvoice.amount || 0}) into ${jobIdentifier} (Row ${directAssignInv.targetRowNum}, Slot ${directAssignInv.targetSlotNum})`
          : `Placed ${invoiceList.length} invoices (${placedInvoiceNos.map((n) => `#${n}`).join(", ")}, total £${totalPlacedAmt.toFixed(2)}) into ${jobIdentifier}`;
        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: invoiceList.length > 1
            ? "Multiple Invoices Placed"
            : (createNewRow ? "Invoice Placed (New Row)" : "Invoice Placed"),
          summary: logSummary,
          details: {
            invoiceNumber: primaryInvoice.invoiceNo,
            invoiceNumbers: placedInvoiceNos,
            amount: invoiceList.length === 1 ? primaryInvoice.amount : totalPlacedAmt,
            jobName: effectiveJob,
            endClient,
            clientName: tenantClient,
            slot: directAssignInv.targetSlotNum,
            row: directAssignInv.targetRowNum,
            isNewRow: Boolean(createNewRow),
            placedCount: (directAssignInv.placed || []).length,
          },
        }).catch(e => console.error("PMA log failed:", e));
      })();
      try { waitUntil(bgInvAssign); } catch (_) { }
      return res.status(200).json({
        success: true,
        newRowNum: directAssignInv.newRowNum,
        targetRowNum: directAssignInv.targetRowNum,
        rowShifted: directAssignInv.targetRowNum !== rowNum,
        placed: directAssignInv.placed,
        placeholderAdjustment: directAssignInv.placeholderAdjustment,
        normalizedSlots: directAssignInv.normalizedSlots,
        updatedRevenue: directAssignInv.updatedRevenue,
        updatedRechargedExpenses: directAssignInv.updatedRechargedExpenses,
        unlinkedExternalRevenue: Boolean(directAssignInv.unlinkedExternalRevenue),
      });
    }
    const slotCols = {
      1: { a: "AP", ref: "AQ", sent: "AR", days: "AS", st: "AT", rech: "AU", cm: "AV" },
      2: { a: "AW", ref: "AX", sent: "AY", days: "AZ", st: "BA", rech: "BB", cm: "BC" },
      3: { a: "BD", ref: "BE", sent: "BF", days: "BG", st: "BH", rech: "BI", cm: "BJ" },
    };

    const effectiveClientName = (updateClientName && newClientName) ? newClientName : (jobClient || "");
    const effectiveJobName = (updateJobName && newJobName) ? newJobName : (jobName || "");

    const norm = (s) => String(s || "").trim().toLowerCase();
    const targetClient = norm(jobClient);
    const targetJobName = norm(jobName);

    let currentMaxRows = 5000;
    let gridSheetId = null;
    let existingRowGroups = [];
    let allRows = [];
    let preloadedTolerances = null;

    const findMatchingRowsIn = (rowsArr) => {
      const indices = [];
      for (let i = 1; i < rowsArr.length; i++) {
        const r = rowsArr[i];
        if (!r) continue;
        const c = norm(r[0]);
        const j = norm(r[1]);
        if (targetClient && targetJobName && c === targetClient && j === targetJobName) {
          indices.push(i + 1);
        }
      }
      if (indices.length === 0 && targetJobName) {
        for (let i = 1; i < rowsArr.length; i++) {
          const r = rowsArr[i];
          if (!r) continue;
          const j = norm(r[1]);
          if (j === targetJobName) {
            indices.push(i + 1);
          }
        }
      }
      return indices;
    };

    if (createNewRow || invoiceList.length > 1) {
      const [metaResp, fullResp, tols] = await Promise.all([
        createNewRow
          ? sheets.spreadsheets.get({
            spreadsheetId: sheetIdClean,
            fields: "sheets(properties.sheetId,properties.title,properties.gridProperties,rowGroups)",
          })
          : Promise.resolve(null),
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: "Confirmed!A1:CR5000",
          valueRenderOption: "UNFORMATTED_VALUE",
        }),
        masterSheetId ? getToleranceValues(sheets, masterSheetId).catch(() => null) : Promise.resolve(null),
      ]);
      preloadedTolerances = tols;
      if (createNewRow) {
        const confirmedSheet = metaResp.data.sheets.find(s => s.properties.title === "Confirmed");
        if (!confirmedSheet) return res.status(400).json({ success: false, error: "Confirmed jobs view not found" });
        gridSheetId = confirmedSheet.properties.sheetId;
        currentMaxRows = confirmedSheet.properties.gridProperties?.rowCount || 5000;
        existingRowGroups = confirmedSheet.rowGroups || [];
      }
      allRows = fullResp.data.values || [];
    } else {
      const seedCandidates = (Array.isArray(jobRowNums) && jobRowNums.length > 0 ? jobRowNums : [rowNum])
        .map(n => parseInt(n, 10))
        .filter(n => !isNaN(n) && n >= 2);
      const minSeed = seedCandidates.length > 0 ? Math.min(...seedCandidates) : (parseInt(rowNum, 10) || 2);
      const maxSeed = seedCandidates.length > 0 ? Math.max(...seedCandidates) : (parseInt(rowNum, 10) || 2);
      const winStart = Math.max(1, minSeed - 40);
      const winEnd = maxSeed + 60;

      const [winResp, tols] = await Promise.all([
        sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `Confirmed!A${winStart}:BJ${winEnd}`,
          valueRenderOption: "UNFORMATTED_VALUE",
        }).catch(() => null),
        masterSheetId ? getToleranceValues(sheets, masterSheetId).catch(() => null) : Promise.resolve(null),
      ]);
      preloadedTolerances = tols;

      let windowResolved = false;
      if (winResp?.data?.values) {
        const fetched = winResp.data.values;
        const sparseRows = [];
        for (let i = 0; i < fetched.length; i++) {
          sparseRows[winStart - 1 + i] = fetched[i];
        }
        const winMatches = findMatchingRowsIn(sparseRows);
        const hitsBoundary = winMatches.length > 0 && (
          (winStart > 2 && winMatches[0] <= winStart + 1) ||
          winMatches[winMatches.length - 1] >= winEnd - 1
        );
        const directRowMatch = winMatches.length === 0 && targetJobName && norm(sparseRows[rowNum - 1]?.[1]) === targetJobName;
        if ((winMatches.length > 0 && !hitsBoundary) || directRowMatch) {
          allRows = sparseRows;
          windowResolved = true;
        }
      }

      if (!windowResolved) {
        const fullResp = await sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: "Confirmed!A1:BJ5000",
          valueRenderOption: "UNFORMATTED_VALUE",
        });
        allRows = fullResp.data.values || [];
      }
    }

    const matchingRowIndices = findMatchingRowsIn(allRows);
    const seedRowIdx0 = ((rowNum || matchingRowIndices[0] || 2) - 1);
    const isTargetRetainerRow =
      Boolean(isRetainerMonth) ||
      String(allRows[seedRowIdx0]?.[35] || "").trim().toLowerCase().includes("retainer");

    let targetRowNum = rowNum;
    let targetSlotNum = slotNum;
    const allWriteData = [];
    const touchedSlots = [];
    const placed = [];
    let firstNewRowNum = undefined;
    let lastResolvedGroup = null;

    const initialSeedRows =
      !createNewRow && isTargetRetainerRow && rowNum
        ? [rowNum]
        : (matchingRowIndices.length > 0 ? matchingRowIndices : [rowNum].filter(Boolean));
    const jobRowNumsSet = new Set(initialSeedRows.map(n => parseInt(n, 10)).filter(n => !isNaN(n) && n >= 2));

    for (let idx = 0; idx < invoiceList.length; idx++) {
      const inv = invoiceList[idx];
      let invRowNum = targetRowNum;
      let invSlotNum = targetSlotNum;
      let invWasNewRow = false;

      if (idx === 0 && createNewRow) {
        const actualJobLastRow = matchingRowIndices.length > 0
          ? matchingRowIndices[matchingRowIndices.length - 1]
          : jobLastRow;
        if (!actualJobLastRow) return res.status(400).json({ success: false, error: "Missing jobLastRow for createNewRow" });

        let trueLastRow = 0;
        for (let r = allRows.length - 1; r >= 0; r--) {
          const row = allRows[r] || [];
          const z1 = row.slice(0, 5).some(c => c !== "" && c != null);
          const hasRech = hasNonZeroMoney_(row[17]);
          const z2 = row.slice(32, 39).some(c => c !== "" && c != null);
          const z3 = row.slice(41, 62).some(c => c !== "" && c != null);
          const z4 = row.slice(75, 96).some(c => c !== "" && c != null);
          if (z1 || z2 || z3 || z4 || hasRech) { trueLastRow = r + 1; break; }
        }

        const jobVAT = allRows[actualJobLastRow - 1]?.[34] ?? "";
        const vatAmountVal = parseFloat(String(inv.vatAmount || inv.vatIncluded || 0)) || 0;
        const vatVal = vatAmountVal > 0 ? "Yes" : (inv.vatYesNo || jobVAT || "No");

        const structuralRequests = [];
        if (currentMaxRows - (trueLastRow + 1) < 1) {
          structuralRequests.push({
            insertDimension: {
              range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: currentMaxRows, endIndex: currentMaxRows + 5 },
              inheritFromBefore: true,
            },
          });
          currentMaxRows += 5;
        }

        const sourceRowIndex0 = trueLastRow;
        const destRowIndex0 = actualJobLastRow;

        if (sourceRowIndex0 > destRowIndex0) {
          structuralRequests.push({
            moveDimension: {
              source: { sheetId: gridSheetId, dimension: "ROWS", startIndex: sourceRowIndex0, endIndex: sourceRowIndex0 + 1 },
              destinationIndex: destRowIndex0,
            },
          });
        }

        invRowNum = actualJobLastRow + 1;
        invSlotNum = 1;
        invWasNewRow = true;
        firstNewRowNum = invRowNum;

        const destRowIndex1based0 = actualJobLastRow;
        const coveringGroup = existingRowGroups.find(g =>
          g.range?.startIndex <= destRowIndex1based0 - 1 && g.range?.endIndex >= destRowIndex1based0
        );
        if (coveringGroup) {
          const groupEndIdx = coveringGroup.range.endIndex + 1;
          structuralRequests.push(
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
                  startIndex: coveringGroup.range.startIndex, endIndex: groupEndIdx,
                }
              }
            },
          );
          if (coveringGroup.collapsed) {
            structuralRequests.push(
              {
                updateDimensionGroup: {
                  dimensionGroup: {
                    range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: coveringGroup.range.startIndex, endIndex: groupEndIdx },
                    depth: coveringGroup.depth || 1,
                    collapsed: true,
                  },
                  fields: "collapsed",
                },
              },
              {
                updateDimensionProperties: {
                  range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: coveringGroup.range.startIndex, endIndex: groupEndIdx },
                  properties: { hiddenByUser: true },
                  fields: "hiddenByUser",
                },
              }
            );
          } else {
            structuralRequests.push({
              updateDimensionProperties: {
                range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: coveringGroup.range.startIndex, endIndex: groupEndIdx },
                properties: { hiddenByUser: false },
                fields: "hiddenByUser",
              },
            });
          }
        } else {
          structuralRequests.push(
            {
              addDimensionGroup: {
                range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: destRowIndex1based0, endIndex: destRowIndex1based0 + 1 },
              },
            },
            {
              updateDimensionProperties: {
                range: { sheetId: gridSheetId, dimension: "ROWS", startIndex: destRowIndex1based0, endIndex: destRowIndex1based0 + 1 },
                properties: { hiddenByUser: false },
                fields: "hiddenByUser",
              },
            }
          );
        }

        // Execute all structural & grouping operations in a single batchUpdate call
        if (structuralRequests.length > 0) {
          await sheets.spreadsheets.batchUpdate({
            spreadsheetId: sheetIdClean,
            requestBody: { requests: structuralRequests },
            _skipFormulaRecompute: true,
          });
        }

        allWriteData.push(
          { range: `Confirmed!A${invRowNum}`, values: [[sanitizeFormulaInput(effectiveClientName)]] },
          { range: `Confirmed!B${invRowNum}`, values: [[sanitizeFormulaInput(effectiveJobName)]] },
          { range: `Confirmed!AI${invRowNum}`, values: [[vatVal]] },
        );

        // Reflect the newly inserted child row in allRows (shifting subsequent rows down to match moveDimension)
        const newRowArr = [];
        newRowArr[0] = effectiveClientName;
        newRowArr[1] = effectiveJobName;
        newRowArr[34] = vatVal;
        if (invRowNum - 1 < allRows.length) {
          allRows.splice(invRowNum - 1, 0, newRowArr);
        } else {
          allRows[invRowNum - 1] = newRowArr;
        }
        jobRowNumsSet.add(invRowNum);
        targetRowNum = invRowNum;
        targetSlotNum = invSlotNum;
      } else {
        // Existing row slot placement (or overflow for multi-invoice)
        if (idx === 0 && !matchingRowIndices.includes(rowNum)) {
          if (matchingRowIndices.length > 0) {
            const origJobRows = Array.isArray(jobRowNums) ? jobRowNums : [rowNum];
            const relIdx = origJobRows.indexOf(rowNum);
            if (relIdx >= 0 && matchingRowIndices[relIdx]) {
              invRowNum = matchingRowIndices[relIdx];
            } else {
              const slotBaseCol = invSlotNum === 1 ? 41 : invSlotNum === 2 ? 48 : 55;
              const foundRow = matchingRowIndices.find(rNum => {
                const r = allRows[rNum - 1] || [];
                const amt = String(r[slotBaseCol] || "").trim();
                const ref = String(r[slotBaseCol + 1] || "").trim();
                return !ref || isPlaceholderInvoice(ref) || !amt;
              });
              invRowNum = foundRow || matchingRowIndices[0];
            }
            if (!isTargetRetainerRow) {
              jobRowNumsSet.clear();
              matchingRowIndices.forEach(n => jobRowNumsSet.add(n));
            } else {
              jobRowNumsSet.clear();
              jobRowNumsSet.add(invRowNum);
            }
            console.log(`ℹ Reconciled shifted row from ${rowNum} to ${invRowNum} for job "${jobName}"`);
          } else {
            const candJob = norm(allRows[rowNum - 1]?.[1]);
            if (targetJobName && candJob === targetJobName) {
              invRowNum = rowNum;
            } else {
              return res.status(400).json({
                success: false,
                error: `Could not verify job "${jobName}" on Confirmed sheet (expected row ${rowNum}). Rows may have been moved or deleted. Please refresh the page.`
              });
            }
          }
        }

        // Live-resolve best slot across the job's parent + child rows using the 5-step priority order
        try {
          const seedRowsForJob = Array.from(jobRowNumsSet);
          if (seedRowsForJob.length === 0 && invRowNum) seedRowsForJob.push(invRowNum);
          const liveResolved = await resolveLiveInvoiceSlot_(
            sheets,
            sheetIdClean,
            "Confirmed",
            seedRowsForJob,
            invRowNum,
            invSlotNum,
            inv,
            {
              preferRequestedIfValid: Boolean(!req.body.fromTriage && req.body.explicitSlotSelection && idx === 0),
              allowReplaceBlankStatusRequestedSlot: Boolean(!req.body.fromTriage && req.body.explicitSlotSelection && req.body.allowReplaceBlankStatusRef && idx === 0),
              skipManualPlaceholders: Boolean(!req.body.fromTriage && req.body.keepManualPlaceholders),
              cachedAllRows: allRows,
              jobClient: effectiveClientName,
              jobName: effectiveJobName
            }
          );
          if (liveResolved?.rowNum && liveResolved?.slotNum) {
            invRowNum = liveResolved.rowNum;
            invSlotNum = liveResolved.slotNum;
            invWasNewRow = Boolean(liveResolved.createdNewRow);
            if (invWasNewRow) {
              if (firstNewRowNum === undefined) firstNewRowNum = invRowNum;
              const newChildArr = [];
              newChildArr[0] = effectiveClientName;
              newChildArr[1] = effectiveJobName;
              if (invRowNum - 1 < allRows.length) {
                allRows.splice(invRowNum - 1, 0, newChildArr);
              } else {
                allRows[invRowNum - 1] = newChildArr;
              }
            }
            if (liveResolved.group) {
              lastResolvedGroup = liveResolved.group;
            }
            if (Array.isArray(liveResolved.allRowNums)) {
              for (const rNum of liveResolved.allRowNums) {
                jobRowNumsSet.add(rNum);
              }
            }
            jobRowNumsSet.add(invRowNum);
          }
        } catch (liveErr) {
          console.warn("handleAssignInvoiceToJob live slot resolution skipped:", liveErr.message);
        }

        if (idx === 0) {
          targetRowNum = invRowNum;
          targetSlotNum = invSlotNum;
        }
      }

      const slotColsForSlot = slotCols[invSlotNum];
      if (!slotColsForSlot) return res.status(400).json({ success: false, error: "Invalid slotNum" });

      let daysToPay = 30;
      if (inv.sentDate && inv.dueDate) {
        const sent = parseSheetDate(inv.sentDate);
        const due = parseSheetDate(inv.dueDate);
        if (sent && due) {
          const diff = Math.round((due.getTime() - sent.getTime()) / 86400000);
          if (!isNaN(diff)) daysToPay = diff;
        }
      }

      const formattedSentStr = inv.sentDate ? (toSheetDateFormat(inv.sentDate) || "") : "";
      const formattedRefStr = formatInvoiceRefForSheet(inv.invoiceNo || inv.ref || "");
      const hasAssignRech = inv.ofWhichRechgd !== undefined;
      const assignRechVal = hasAssignRech ? ((parseFloat(String(inv.ofWhichRechgd || "").replace(/[£$€,\s]/g, "")) || 0) > 0 ? Math.round((parseFloat(String(inv.ofWhichRechgd || "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100 : "") : undefined;
      const assignCmVal = inv.costMonth !== undefined ? (Number(assignRechVal) > 0 ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "") : undefined;

      allWriteData.push(
        { range: `Confirmed!${slotColsForSlot.a}${invRowNum}`, values: [[inv.amount || 0]] },
        { range: `Confirmed!${slotColsForSlot.ref}${invRowNum}`, values: [[formattedRefStr]] },
        { range: `Confirmed!${slotColsForSlot.days}${invRowNum}`, values: [[daysToPay]] },
        { range: `Confirmed!${slotColsForSlot.st}${invRowNum}`, values: [[sanitizeFormulaInput(inv.status || "")]] },
      );
      if (hasAssignRech) {
        allWriteData.push({ range: `Confirmed!${slotColsForSlot.rech}${invRowNum}`, values: [[assignRechVal]] });
      }
      if (assignCmVal !== undefined) {
        allWriteData.push({ range: `Confirmed!${slotColsForSlot.cm}${invRowNum}`, values: [[assignCmVal]] });
      }
      if (formattedSentStr) {
        allWriteData.push({
          range: `Confirmed!${slotColsForSlot.sent}${invRowNum}`,
          values: [[formattedSentStr]],
        });
      }

      // Update in-memory allRows for invRowNum immediately so subsequent invoices in a batch & placeholder adjustments see this slot!
      if (allRows) {
        if (!allRows[invRowNum - 1]) allRows[invRowNum - 1] = [];
        const baseCol = invSlotNum === 1 ? 41 : invSlotNum === 2 ? 48 : 55;
        allRows[invRowNum - 1][baseCol] = inv.amount || 0;
        allRows[invRowNum - 1][baseCol + 1] = inv.invoiceNo || "";
        allRows[invRowNum - 1][baseCol + 2] = formattedSentStr;
        allRows[invRowNum - 1][baseCol + 3] = daysToPay;
        allRows[invRowNum - 1][baseCol + 4] = inv.status || "";
        if (hasAssignRech) allRows[invRowNum - 1][baseCol + 5] = assignRechVal;
        if (assignCmVal !== undefined) allRows[invRowNum - 1][baseCol + 6] = assignCmVal;
      }

      touchedSlots.push({ rowNum: invRowNum, slotNum: invSlotNum });
      placed.push({
        rowNum: invRowNum,
        slotNum: invSlotNum,
        invoiceNo: inv.invoiceNo || "",
        amount: inv.amount || 0,
        sentDate: formattedSentStr || inv.sentDate || "",
        daysToPay,
        status: inv.status || "",
        ...(hasAssignRech ? { ofWhichRechgd: assignRechVal } : {}),
        ...(assignCmVal !== undefined ? { costMonth: assignCmVal } : {}),
        isNewRow: invWasNewRow,
      });
    }

    if (updateClientName && newClientName) {
      const rowsToUpdate = new Set(matchingRowIndices.length > 0 ? matchingRowIndices : (Array.isArray(jobRowNums) ? jobRowNums : []));
      jobRowNumsSet.forEach(r => rowsToUpdate.add(r));
      if (rowNum) rowsToUpdate.add(rowNum);
      if (targetRowNum) rowsToUpdate.add(targetRowNum);

      for (const r of rowsToUpdate) {
        allWriteData.push({
          range: `Confirmed!A${r}`,
          values: [[sanitizeFormulaInput(newClientName)]]
        });
        if (allRows[r - 1]) allRows[r - 1][0] = newClientName;
      }
    }

    if (updateJobName && newJobName) {
      const rowsToUpdate = new Set(matchingRowIndices.length > 0 ? matchingRowIndices : (Array.isArray(jobRowNums) ? jobRowNums : []));
      jobRowNumsSet.forEach(r => rowsToUpdate.add(r));
      if (rowNum) rowsToUpdate.add(rowNum);
      if (targetRowNum) rowsToUpdate.add(targetRowNum);

      for (const r of rowsToUpdate) {
        allWriteData.push({
          range: `Confirmed!B${r}`,
          values: [[sanitizeFormulaInput(newJobName)]]
        });
        if (allRows[r - 1]) allRows[r - 1][1] = newJobName;
      }
    }

    // Update recharged expenses (Col R) if requested before revenue/placeholder calculations
    const sortedJobRowNums = Array.from(jobRowNumsSet).filter(n => n >= 2).sort((a, b) => a - b);
    const parentRowIndex =
      lastResolvedGroup?.parentRowNum ||
      (isTargetRetainerRow && !createNewRow && rowNum ? rowNum : null) ||
      (sortedJobRowNums.length > 0 ? sortedJobRowNums[0] : (createNewRow ? targetRowNum : rowNum));

    let effectiveRecharged = undefined;
    if (req.body.updateJobRecharged && req.body.newJobRecharged !== undefined) {
      const newRechNum = Math.max(0, Math.round((parseFloat(req.body.newJobRecharged) || 0) * 100) / 100);
      const rechCellVal = newRechNum > 0 ? newRechNum : "";
      allWriteData.push({
        range: `Confirmed!R${parentRowIndex}`,
        values: [[rechCellVal]],
      });
      if (allRows[parentRowIndex - 1]) allRows[parentRowIndex - 1][17] = rechCellVal;
      effectiveRecharged = rechCellVal;
    }

    // Update revenue if user chose to increase job revenue to match total invoiced
    let effectiveRevenue = undefined;
    if (req.body.updateJobRevenue && req.body.newJobRevenue !== undefined) {
      const rawRequestedBillable = parseFloat(req.body.newJobRevenue) || 0;
      const isJobCosting = isJobCostingStyle({ headers: allRows?.[0] || [] });
      const rechargedExp = parseFloat(String(allRows?.[parentRowIndex - 1]?.[17] || "0").replace(/[£$€,\s]/g, "")) || 0;
      const invRowNumsForFloor =
        sortedJobRowNums.length > 0
          ? [...new Set([...sortedJobRowNums, ...(createNewRow ? [targetRowNum] : [])])]
          : [targetRowNum];
      const isCreditNotePlacement = invoiceList.some(
        (invItem) =>
          Boolean(invItem?.isCreditNote) ||
          (parseFloat(String(invItem?.amount ?? "0").replace(/[£$€,\s]/g, "")) || 0) < -0.005
      );
      const { realInvoiced, realFeeInvoiced } = sumRealInvoicesFromGridRows(allRows, invRowNumsForFloor);
      const requestedBillable = reconcileIncreasedJobBillableTarget({
        requestedBillable: rawRequestedBillable,
        postPlacementRealInvoiced: realInvoiced,
        postPlacementRealFeeInvoiced: realFeeInvoiced,
        rechargedExpenses: rechargedExp,
        isVariableRetainer: isVariableRetainerRow(allRows?.[parentRowIndex - 1]),
        isFixedRetainer: isFixedScheduleRetainer(allRows?.[parentRowIndex - 1]),
        isCreditNotePlacement,
      });
      const pureFeeRevenue = Math.max(0, Math.round((requestedBillable - rechargedExp) * 100) / 100);
      if (isJobCosting) {
        allWriteData.push(
          { range: `Confirmed!I${parentRowIndex}`, values: [[pureFeeRevenue]] },
          { range: `Confirmed!AG${parentRowIndex}`, values: [[`=if(I${parentRowIndex}=0,"",I${parentRowIndex})`]] }
        );
      } else {
        allWriteData.push({
          range: `Confirmed!AG${parentRowIndex}`,
          values: [[pureFeeRevenue]]
        });
      }
      if (allRows[parentRowIndex - 1]) allRows[parentRowIndex - 1][32] = pureFeeRevenue;
      effectiveRevenue = pureFeeRevenue;
    }

    // Compute slot normalization & placeholder adjustments BEFORE flushing allWriteData so all cell updates happen in a SINGLE batchUpdate!
    const allJobRowsToCheck = sortedJobRowNums.length > 0 ? [...sortedJobRowNums] : [targetRowNum];
    if (createNewRow && !allJobRowsToCheck.includes(targetRowNum)) {
      allJobRowsToCheck.push(targetRowNum);
    }
    const invRowNums = [...new Set(allJobRowsToCheck)].filter(n => n >= 2).sort((a, b) => a - b);
    const invParentRowNum = parentRowIndex || invRowNums[0] || targetRowNum;
    const invGroup = {
      parentRowNum: invParentRowNum,
      lastRowNum: invRowNums[invRowNums.length - 1] || targetRowNum,
      allRowNums: invRowNums,
      parentRow: allRows[invParentRowNum - 1] || [],
      allRows,
    };

    // For Variable Retainers: auto-update monthly revenue (AG) to the sum of real fee invoices
    // on this month row (unless AG holds a custom sheet formula or updateJobRevenue was already set).
    let varRetUpdatedRev = undefined;
    if (isVariableRetainerRow(invGroup.parentRow) && effectiveRevenue === undefined && !req.body.keepJobRevenue) {
      let realFeeTotal = 0;
      let realInvCount = 0;
      for (const rNum of invGroup.allRowNums) {
        const rArr = invGroup.allRows[rNum - 1] || [];
        for (let s = 1; s <= 3; s++) {
          const base = s === 1 ? 41 : s === 2 ? 48 : 55;
          const amt = parseFloat(String(rArr[base] || "0").replace(/[£$€,\s]/g, "")) || 0;
          const ref = String(rArr[base + 1] || "").trim();
          const st = String(rArr[base + 4] || "").trim();
          const rech = parseFloat(String(rArr[base + 5] || "0").replace(/[£$€,\s]/g, "")) || 0;
          if (ref && !isAutoInvoicePlaceholderRef_(ref) && !isPlaceholderInvoice(ref, st)) {
            realFeeTotal += amt < 0 ? amt - rech : Math.max(0, amt - rech);
            realInvCount++;
          }
        }
      }
      realFeeTotal = Math.round(realFeeTotal * 100) / 100;
      if (realInvCount > 0) {
        try {
          const fResp = await sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `Confirmed!A${invParentRowNum}:AM${invParentRowNum}`,
            valueRenderOption: "FORMULA",
          });
          const fRow = fResp.data?.values?.[0] || [];
          const isJC = isJobCostingStyle({ headers: allRows?.[0] || [] });
          const revColIdx = isJC ? 8 : 32;
          const revFormula = String(fRow[revColIdx] ?? "").trim();
          if (!revFormula.startsWith("=")) {
            if (isJC) {
              allWriteData.push(
                { range: `Confirmed!I${invParentRowNum}`, values: [[realFeeTotal]] },
                { range: `Confirmed!AG${invParentRowNum}`, values: [[`=if(I${invParentRowNum}=0,"",I${invParentRowNum})`]] }
              );
            } else {
              allWriteData.push({ range: `Confirmed!AG${invParentRowNum}`, values: [[realFeeTotal]] });
            }
            if (allRows[invParentRowNum - 1]) allRows[invParentRowNum - 1][32] = realFeeTotal;
            effectiveRevenue = realFeeTotal;
            varRetUpdatedRev = realFeeTotal;
          }
        } catch (fErr) {
          console.warn("Variable retainer AG formula check warning:", fErr.message);
        }
      }
    }

    let placeholderAdjustment = null;
    let normalizedSlots = [];
    let invRelocations = [];
    let mergedWriteData = allWriteData;
    try {
      const normRes = await runAdjustAndNormalizeJobSlots_(
        sheets,
        sheetIdClean,
        "Confirmed",
        invGroup,
        "invoice",
        { jobBudgetOrRevenue: effectiveRevenue, masterSheetId, preloadedTolerances }
      );
      placeholderAdjustment = normRes.placeholderAdjustment;
      normalizedSlots = normRes.normalizedSlots;
      invRelocations = normRes.relocations;
      mergedWriteData = mergeSlotBatchWrites_(allWriteData, normRes.batchData);
      if (invRelocations.length > 0) {
        const rel = invRelocations.find(r => !r.isEmpty && r.fromRow === targetRowNum && r.fromSlot === targetSlotNum);
        if (rel) {
          targetRowNum = rel.toRow;
          targetSlotNum = rel.toSlot;
        }
        for (const pItem of placed) {
          const pRel = invRelocations.find(r => !r.isEmpty && r.fromRow === pItem.rowNum && r.fromSlot === pItem.slotNum);
          if (pRel) {
            pItem.rowNum = pRel.toRow;
            pItem.slotNum = pRel.toSlot;
          }
        }
        for (const ts of touchedSlots) {
          const tRel = invRelocations.find(r => !r.isEmpty && r.fromRow === ts.rowNum && r.fromSlot === ts.slotNum);
          if (tRel) {
            ts.rowNum = tRel.toRow;
            ts.slotNum = tRel.toSlot;
          }
        }
      }
    } catch (pErr) {
      console.warn("handleAssignInvoiceToJob placeholder/normalization adjustment failed (non-fatal):", pErr.message);
    }

    if (mergedWriteData.length > 0) {
      const uniqueSlots = new Map();
      for (const ts of touchedSlots) {
        uniqueSlots.set(`${ts.rowNum}_${ts.slotNum}`, ts);
      }
      if (uniqueSlots.size === 0 && targetRowNum && targetSlotNum) {
        uniqueSlots.set(`${targetRowNum}_${targetSlotNum}`, { rowNum: targetRowNum, slotNum: targetSlotNum });
      }
      await Promise.all(
        Array.from(uniqueSlots.values()).map((ts) =>
          resetInvoiceSlotFormatting_(sheets, sheetIdClean, "Confirmed", ts.rowNum, ts.slotNum)
        )
      );
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: mergedWriteData,
        },
      });
    }

    try {
      await invalidatePmaClientCache(sheetIdClean, masterSheetId, ["invoices", "jobs", "retainers", "cash"]);
    } catch (_) { }

    const endClient = effectiveClientName || jobClient || "";
    const jobIdentifier = (endClient && jobName) ? `"${endClient} - ${jobName}"` : `"${jobName || endClient || "Job"}"`;
    const placedInvoiceNos = invoiceList.map(i => i?.invoiceNo).filter(Boolean);
    let tenantClient = req.body.clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId).catch(() => "");
    }
    if (placedInvoiceNos.length > 0) {
      await resolveAssignedAlertsInMemoryAndCache(sheets, {
        acSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        invoiceNos: placedInvoiceNos,
        sessionId: req.body.sessionId || null,
      }).catch(() => { });
    }

    const bgInvoiceTasks = (async () => {
      if (mergedWriteData.length > 0 && invRelocations.length > 0) {
        await applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, "Confirmed", invGroup, "invoice", invRelocations);
      }
      if (tenantClient) {
        await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });
      }
      if (tenantClient) {
        await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });
      }
      try {
        const totalPlacedAmt = invoiceList.reduce((s, i) => s + (parseFloat(i?.amount) || 0), 0);
        const logSummary = invoiceList.length === 1
          ? `Placed invoice #${primaryInvoice.invoiceNo} (£${primaryInvoice.amount || 0}) into ${jobIdentifier} (Row ${targetRowNum}, Slot ${targetSlotNum})`
          : `Placed ${invoiceList.length} invoices (${placedInvoiceNos.map(n => `#${n}`).join(", ")}, total £${totalPlacedAmt.toFixed(2)}) into ${jobIdentifier}`;
        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: invoiceList.length > 1
            ? "Multiple Invoices Placed"
            : (createNewRow ? "Invoice Placed (New Row)" : "Invoice Placed"),
          summary: logSummary,
          details: {
            invoiceNumber: primaryInvoice.invoiceNo,
            invoiceNumbers: placedInvoiceNos,
            amount: invoiceList.length === 1 ? primaryInvoice.amount : totalPlacedAmt,
            jobName,
            endClient,
            clientName: tenantClient,
            slot: targetSlotNum,
            row: targetRowNum,
            isNewRow: !!createNewRow,
            placedCount: placed.length,
          }
        });
      } catch (e) {
        console.error("PMA log failed:", e);
      }
    })();
    try { waitUntil(bgInvoiceTasks); } catch (_) { }

    return res.status(200).json({
      success: true,
      newRowNum: createNewRow ? (firstNewRowNum ?? targetRowNum) : firstNewRowNum,
      targetRowNum,
      rowShifted: targetRowNum !== rowNum,
      placed,
      placeholderAdjustment,
      normalizedSlots,
      updatedRevenue: (req.body.updateJobRevenue || varRetUpdatedRev !== undefined) ? effectiveRevenue : undefined,
      updatedRechargedExpenses: req.body.updateJobRecharged ? effectiveRecharged : undefined
    });
  } catch (err) {
    console.error("❌ assign_invoice_to_job error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleMoveInvoiceToJob(req, res, sheets) {
  let {
    clientSheetId, masterSheetId, tabName,
    sourceRowNum, sourceSlotNum, sourceJobClient, sourceJobName, invoiceRef,
    targetJobClient, targetJobName, targetRowNum, targetSlotNum, createNewRow, targetJobLastRow,
    updateTargetRevenue, newTargetRevenue,
    invoice,
    sourceJobUuid, sourceInvoiceUuid, targetJobUuid, targetInvoiceUuid
  } = req.body;

  if (!clientSheetId || !invoice) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or invoice" });
  }
  if (!sourceInvoiceUuid && !sourceJobUuid && (!sourceRowNum || !sourceSlotNum)) {
    return res.status(400).json({ success: false, error: "Missing sourceRowNum or sourceSlotNum" });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    let targetTab = tabName ? String(tabName).trim() : "Confirmed";
    if (targetTab !== "Confirmed" && targetTab !== "Pipeline") {
      return res.status(400).json({ success: false, error: "Invalid tabName" });
    }

    if (sourceInvoiceUuid) {
      const sAnchor = await resolveAuthoritativeSlotItemAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        entityType: "job_invoice",
        itemUuid: sourceInvoiceUuid,
        expectedTabName: targetTab,
        fallbackRowNum: sourceRowNum,
        fallbackSlotNum: sourceSlotNum,
      });
      if (sAnchor?.resolved) {
        if (sAnchor.rowNum) sourceRowNum = sAnchor.rowNum;
        if (sAnchor.slotNum) sourceSlotNum = sAnchor.slotNum;
        if (sAnchor.jobUuid && !sourceJobUuid) sourceJobUuid = sAnchor.jobUuid;
        if (sAnchor.tabName && !tabName) targetTab = sAnchor.tabName;
      }
    } else if (sourceJobUuid && sourceRowNum) {
      const sjAnchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid: sourceJobUuid,
        expectedTabName: targetTab,
        fallbackRowNum: sourceRowNum,
      });
      if (sjAnchor?.resolved && sjAnchor.parentRowNum && !sourceRowNum) {
        sourceRowNum = sjAnchor.parentRowNum;
      }
    }
    if ((!sourceRowNum && !sourceInvoiceUuid && !sourceJobUuid) || !sourceSlotNum) {
      return res.status(400).json({ success: false, error: "Missing sourceRowNum or sourceSlotNum" });
    }

    if (targetInvoiceUuid) {
      const tSlotAnchor = await resolveAuthoritativeSlotItemAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        entityType: "job_invoice",
        itemUuid: targetInvoiceUuid,
        expectedTabName: targetTab,
        fallbackRowNum: targetRowNum,
        fallbackSlotNum: targetSlotNum,
      });
      if (tSlotAnchor?.resolved) {
        if (tSlotAnchor.rowNum) targetRowNum = tSlotAnchor.rowNum;
        if (tSlotAnchor.slotNum) targetSlotNum = tSlotAnchor.slotNum;
        if (tSlotAnchor.jobUuid && !targetJobUuid) targetJobUuid = tSlotAnchor.jobUuid;
      }
    }
    if (targetJobUuid) {
      const tAnchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid: targetJobUuid,
        expectedTabName: targetTab,
        fallbackRowNum: targetRowNum,
      });
      if (tAnchor?.resolved) {
        if (!targetRowNum && tAnchor.parentRowNum) targetRowNum = tAnchor.parentRowNum;
        targetJobLastRow = tAnchor.lastRowNum || targetJobLastRow || targetRowNum;
        if (!targetSlotNum) targetSlotNum = 1;
      }
    }

    const isConfTab = targetTab === "Confirmed";
    const slotCols = {
      1: { a: "AP", ref: "AQ", sent: "AR", days: "AS", st: "AT", rech: "AU", cm: "AV" },
      2: { a: "AW", ref: "AX", sent: "AY", days: "AZ", st: "BA", rech: "BB", cm: "BC" },
      3: { a: "BD", ref: "BE", sent: "BF", days: "BG", st: "BH", rech: "BI", cm: "BJ" },
    };

    /** @type {any} */
    const directMoveRes = await moveInvoiceToJobDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      masterSheetId: masterSheetId || "",
      tabName: targetTab,
      sourceRowNum,
      sourceSlotNum,
      sourceJobClient,
      sourceJobName,
      targetJobClient,
      targetJobName,
      targetRowNum,
      targetSlotNum,
      createNewRow: Boolean(createNewRow),
      updateTargetRevenue: Boolean(updateTargetRevenue),
      newTargetRevenue,
      invoice,
      sourceJobUuid: sourceJobUuid || null,
      sourceInvoiceUuid: sourceInvoiceUuid || null,
      targetJobUuid: targetJobUuid || null,
      targetInvoiceUuid: targetInvoiceUuid || null,
    });
    if (directMoveRes?.handled) {
      let retainerFollowUpWarning = null;
      if (
        targetTab === "Confirmed" &&
        ((req.body.retainerFeeMode === "from_month_onward" && Number(req.body.newRetainerMonthlyFee) > 0) ||
          (req.body.retainerFeeMode === "this_month_only" && req.body.newPeriodRevenue !== undefined && req.body.newPeriodRevenue !== null && Number.isFinite(Number(req.body.newPeriodRevenue))))
      ) {
        const { applyFixedRetainerPlacementFollowUpDirect } = await import("./relationalRetainersService.js");
        const fRes = await applyFixedRetainerPlacementFollowUpDirect({
          clientSheetId: sheetIdClean,
          masterSheetId: masterSheetId || directMoveRes.masterSheetId || "",
          clientName: directMoveRes.clientName || req.body.clientName || "",
          jobUuid: targetJobUuid || null,
          retainerPeriodId: req.body.retainerPeriodId || null,
          periodIndex: req.body.retainerPeriodIndex ?? null,
          rowOffset: req.body.retainerRowOffset ?? null,
          rowNum: directMoveRes.targetRowNum ?? targetRowNum ?? null,
          periodYm: String(req.body.retainerPeriodYm || ""),
          retainerFeeMode: req.body.retainerFeeMode,
          newPeriodRevenue: req.body.newPeriodRevenue,
          newRetainerMonthlyFee: req.body.newRetainerMonthlyFee,
          isSysAdmin: Boolean(req._liveSessionUser?.isAdmin || req._liveSessionUser?.role === "Admin"),
          userEmail: req._liveSessionUser?.email || "",
        }).catch((err) => {
          console.error("Fixed retainer fee follow-up on move failed:", err?.message || err);
          return { success: false, error: err?.message || "Failed updating retainer fee." };
        });
        if (fRes && fRes.success === false) {
          retainerFollowUpWarning = fRes.error || "Failed updating retainer fee.";
        }
      }
      const invAmt = parseFloat(invoice.amount) || 0;
      const invRef = stripSheetTextEscape(invoice.invoiceNo || invoice.ref || "");
      if (!directMoveRes.didInvalidateCache) {
        await invalidatePmaClientCache(sheetIdClean, masterSheetId || directMoveRes.masterSheetId, ["invoices", "jobs", "retainers", "cash"]).catch(() => { });
      }
      const tenantClient = directMoveRes.clientName || req.body.clientName || "";
      if (targetTab === "Confirmed" && !isPlaceholderInvoice(invRef, invoice?.status)) {
        try {
          waitUntil(recordCatalogMoveItemFeedback({
            clientId: req.body?.clientId || directMoveRes.clientId || "",
            clientName: tenantClient,
            itemType: "invoice",
            item: invoice,
            sourceJob: { id: sourceJobUuid || null, client: sourceJobClient || "", jobName: sourceJobName || directMoveRes.sourceJobName || "" },
            targetJob: { id: targetJobUuid || null, client: targetJobClient || "", jobName: targetJobName || directMoveRes.targetJobName || "" },
            pinExplicit: Boolean(req.body?.rememberMapping),
            userEmail: req._liveSessionUser?.email || "",
          }));
        } catch (_) { }
      }
      const bgMoveLog = (async () => {
        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: "Invoice Moved",
          summary: `Moved invoice #${invRef} (£${invAmt}) from "${sourceJobName || directMoveRes.sourceJobName || ""}" to "${targetJobName || directMoveRes.targetJobName || ""}"`,
          details: {
            invoiceNumber: invRef,
            amount: invAmt,
            sourceJobName: sourceJobName || directMoveRes.sourceJobName || "",
            targetJobName: targetJobName || directMoveRes.targetJobName || "",
            sourceRowNum,
            targetRowNum: directMoveRes.targetRowNum,
            targetSlotNum: directMoveRes.targetSlotNum,
            clientName: tenantClient,
          },
        }).catch(e => console.error("PMA log failed:", e));
      })();
      try { waitUntil(bgMoveLog); } catch (_) { }
      return res.status(200).json({
        success: true,
        targetRowNum: directMoveRes.targetRowNum,
        targetSlotNum: directMoveRes.targetSlotNum,
        isNewRow: directMoveRes.isNewRow,
        restoredSourceSlot: directMoveRes.restoredSourceSlot,
        sourcePlaceholderAdjustment: directMoveRes.sourcePlaceholderAdjustment,
        targetPlaceholderAdjustment: directMoveRes.targetPlaceholderAdjustment,
        sourceNormalizedSlots: directMoveRes.sourceNormalizedSlots,
        targetNormalizedSlots: directMoveRes.targetNormalizedSlots,
        updatedTargetRevenue: directMoveRes.updatedTargetRevenue,
        ...(retainerFollowUpWarning ? { followUpWarning: retainerFollowUpWarning } : {}),
      });
    }
    if (!sourceRowNum) {
      return res.status(400).json({ success: false, error: "Missing sourceRowNum or sourceSlotNum" });
    }
    const sSlotCols = slotCols[sourceSlotNum];
    if (!sSlotCols) return res.status(400).json({ success: false, error: "Invalid sourceSlotNum" });

    let actualTargetRowNum = targetRowNum;
    let actualTargetSlotNum = targetSlotNum;

    const [sourceGroup, rawTargetGroup, preloadedTolerances] = await Promise.all([
      resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, [sourceRowNum]).catch(() => null),
      resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, [targetRowNum || targetJobLastRow].filter(Boolean)).catch(() => null),
      masterSheetId
        ? getToleranceValues(sheets, masterSheetId).catch(() => null)
        : Promise.resolve(null),
    ]);
    let targetGroup = rawTargetGroup;
    const isSameJobMove = Boolean(
      sourceGroup?.parentRowNum &&
      targetGroup?.parentRowNum &&
      sourceGroup.parentRowNum === targetGroup.parentRowNum
    );
    if (isSameJobMove) {
      targetGroup = sourceGroup;
    }

    let deferredChildRowWrites = [];
    if (createNewRow) {
      const childResult = await insertChildJobRow_(
        sheets,
        sheetIdClean,
        targetJobLastRow || targetRowNum,
        targetJobClient,
        targetJobName,
        { deferValueWrites: true, tabName: targetTab }
      );
      const newRowNum = typeof childResult === "object" ? childResult.targetRowNum : childResult;
      if (childResult?.valueUpdates) deferredChildRowWrites = childResult.valueUpdates;
      actualTargetRowNum = newRowNum;
      actualTargetSlotNum = 1;
      if (targetGroup) {
        if (!targetGroup.allRowNums.includes(newRowNum)) targetGroup.allRowNums.push(newRowNum);
        targetGroup.allRowNums.sort((a, b) => a - b);
        targetGroup.lastRowNum = Math.max(targetGroup.lastRowNum, newRowNum);
        if (Array.isArray(targetGroup.allRows)) {
          targetGroup.allRows.splice(newRowNum - 1, 0, [targetJobClient || "", targetJobName || ""]);
        }
      }
    }

    const tSlotCols = slotCols[actualTargetSlotNum];
    if (!tSlotCols) return res.status(400).json({ success: false, error: "Invalid targetSlotNum" });

    const daysToPay = parseInt(invoice.daysToPay, 10) || 30;
    const invAmt = parseFloat(invoice.amount) || 0;
    const invRef = formatInvoiceRefForSheet(invoice.invoiceNo || invoice.ref || "");
    const invStatus = sanitizeFormulaInput(invoice.status ? canonicalizeInvoiceStatus(invoice.status) : "Sent");
    const formattedSentDate = invoice.sentDate ? (toSheetDateFormat(invoice.sentDate) || invoice.sentDate) : "";

    const sBaseCol = sourceSlotNum === 1 ? 41 : sourceSlotNum === 2 ? 48 : 55;
    const srcRowBefore = sourceGroup?.allRows?.[sourceRowNum - 1] || [];
    const rawMovedRech = isConfTab
      ? (invoice.ofWhichRechgd !== undefined ? invoice.ofWhichRechgd : srcRowBefore[sBaseCol + 5])
      : "";
    const movedRechNum = isConfTab
      ? Math.round((parseFloat(String(rawMovedRech || "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100
      : 0;
    const movedRechVal = movedRechNum > 0 ? movedRechNum : "";
    const movedCostMonth = (isConfTab && movedRechNum > 0)
      ? sanitizeFormulaInput(String(invoice.costMonth !== undefined ? invoice.costMonth : (srcRowBefore[sBaseCol + 6] ?? "")).trim())
      : "";

    let effectiveTargetRevenue = undefined;
    /** @type {{ range: string, values: any[][] }} */
    const sourceSlotWrite = {
      range: isConfTab
        ? `${targetTab}!${sSlotCols.a}${sourceRowNum}:${sSlotCols.cm}${sourceRowNum}`
        : `${targetTab}!${sSlotCols.a}${sourceRowNum}:${sSlotCols.st}${sourceRowNum}`,
      values: [isConfTab ? ["", "", "", "", "", "", ""] : ["", "", "", "", ""]],
    };
    const allWriteData = [
      ...deferredChildRowWrites,
      // Clear source slot (or restore retainer placeholder if Slot 1 on emptied retainer child row)
      sourceSlotWrite,
      // Write target slot
      {
        range: isConfTab
          ? `${targetTab}!${tSlotCols.a}${actualTargetRowNum}:${tSlotCols.cm}${actualTargetRowNum}`
          : `${targetTab}!${tSlotCols.a}${actualTargetRowNum}:${tSlotCols.st}${actualTargetRowNum}`,
        values: [isConfTab
          ? [invAmt, invRef, formattedSentDate, daysToPay, invStatus, movedRechVal, movedCostMonth]
          : [invAmt, invRef, formattedSentDate, daysToPay, invStatus]],
      },
    ];

    if (updateTargetRevenue && newTargetRevenue !== undefined) {
      const requestedTargetBillable = parseFloat(newTargetRevenue) || 0;
      const revTargetRow = targetGroup?.parentRowNum || actualTargetRowNum;
      const isJobCosting = isJobCostingStyle({ headers: targetGroup?.allRows?.[0] || [] });
      const rechargedExp = isConfTab
        ? (parseFloat(String(targetGroup?.allRows?.[revTargetRow - 1]?.[17] || "0").replace(/[£$€,\s]/g, "")) || 0)
        : 0;
      const pureFeeRevenue = Math.max(0, Math.round((requestedTargetBillable - rechargedExp) * 100) / 100);
      if (isJobCosting) {
        allWriteData.push(
          { range: `${targetTab}!I${revTargetRow}`, values: [[pureFeeRevenue]] },
          { range: `${targetTab}!AG${revTargetRow}`, values: [[isConfTab ? `=if(I${revTargetRow}=0,"",I${revTargetRow})` : `=I${revTargetRow}`]] }
        );
      } else {
        allWriteData.push({
          range: `${targetTab}!AG${revTargetRow}`,
          values: [[pureFeeRevenue]],
        });
      }
      effectiveTargetRevenue = pureFeeRevenue;
    }

    const sourceRowSnapshot = sourceGroup?.allRows?.[sourceRowNum - 1]
      ? [...sourceGroup.allRows[sourceRowNum - 1]]
      : null;

    // Update preloaded groups in-place so adjustJobInvoicePlaceholders_ computes in-memory and any structural
    // child-row insertions inside adjustJobInvoicePlaceholders_ run BEFORE values.batchUpdate!
    if (sourceGroup?.allRows?.[sourceRowNum - 1]) {
      const clearLen = isConfTab ? 7 : 5;
      for (let k = 0; k < clearLen; k++) sourceGroup.allRows[sourceRowNum - 1][sBaseCol + k] = "";
    }

    let restoredSourceSlot = null;
    if (
      targetTab === "Confirmed" &&
      sourceGroup?.allRows?.[sourceRowNum - 1] &&
      !(targetGroup?.parentRowNum && sourceGroup?.parentRowNum && targetGroup.parentRowNum === sourceGroup.parentRowNum && Number(actualTargetRowNum) === Number(sourceRowNum))
    ) {
      const srcParentRow = sourceGroup.parentRow || sourceGroup.allRows[sourceGroup.parentRowNum - 1] || [];
      const isSourceRetainer = String(srcParentRow[35] ?? "").trim().toLowerCase().includes("retainer");
      const srcRowAfterClear = sourceGroup.allRows[sourceRowNum - 1];
      const srcStillHasInvoice = [41, 48, 55].some((col) => {
        const a = parseFloat(String(srcRowAfterClear[col] ?? "0").replace(/[£$€,\s]/g, "")) || 0;
        const rf = String(srcRowAfterClear[col + 1] ?? "").trim();
        const snt = String(srcRowAfterClear[col + 2] ?? "").trim();
        const st = String(srcRowAfterClear[col + 4] ?? "").trim();
        return a > 0 || rf !== "" || snt !== "" || st !== "";
      });
      if (isSourceRetainer && sourceGroup.parentRowNum && Number(sourceRowNum) !== Number(sourceGroup.parentRowNum) && !srcStillHasInvoice) {
        let srcTolerances = preloadedTolerances;
        if (!srcTolerances) {
          const resolvedSrcMaster = masterSheetId || (await resolveMasterSheetIdForClient_(sheets, sheetIdClean).catch(() => ""));
          if (resolvedSrcMaster) {
            srcTolerances = await getToleranceValues(sheets, resolvedSrcMaster).catch(() => null);
          }
        }
        const srcChildRows = (sourceGroup.allRowNums || [])
          .filter((rNum) => rNum !== sourceGroup.parentRowNum)
          .map((rNum) => ({ rowNum: rNum, row: sourceGroup.allRows[rNum - 1] || [] }));
        const restored = buildRetainerChildPlaceholderSlot({
          parentRow: srcParentRow,
          childRows: srcChildRows,
          targetRowNum: Number(sourceRowNum),
          deletedRowSnapshot: sourceRowSnapshot,
          tolerance: srcTolerances,
        });
        if (restored) {
          restoredSourceSlot = { rowNum: Number(sourceRowNum), ...restored.slot };
          if (Number(sourceSlotNum) === 1) {
            sourceSlotWrite.values = [[...restored.values, "", ""]];
          } else {
            allWriteData.push({
              range: `${targetTab}!AP${sourceRowNum}:AT${sourceRowNum}`,
              values: [restored.values],
            });
          }
          for (let k = 0; k < 5; k++) {
            sourceGroup.allRows[sourceRowNum - 1][41 + k] = restored.values[k];
          }
        }
      }
    }
    if (targetGroup?.allRows) {
      if (!targetGroup.allRows[actualTargetRowNum - 1]) targetGroup.allRows[actualTargetRowNum - 1] = [];
      const tBaseCol = actualTargetSlotNum === 1 ? 41 : actualTargetSlotNum === 2 ? 48 : 55;
      const tVals = isConfTab
        ? [invAmt, invRef, formattedSentDate, daysToPay, invStatus, movedRechVal, movedCostMonth]
        : [invAmt, invRef, formattedSentDate, daysToPay, invStatus];
      for (let k = 0; k < tVals.length; k++) targetGroup.allRows[actualTargetRowNum - 1][tBaseCol + k] = tVals[k];
      if (effectiveTargetRevenue !== undefined && targetGroup.allRows[targetGroup.parentRowNum - 1]) {
        targetGroup.allRows[targetGroup.parentRowNum - 1][32] = effectiveTargetRevenue;
      }
    }

    let sourcePlaceholderAdjustment = null;
    let targetPlaceholderAdjustment = null;
    let sourceNormalizedSlots = [];
    let targetNormalizedSlots = [];
    let sourceRelocations = [];
    let targetRelocations = [];
    let mergedMoveWrites = allWriteData;

    if (isSameJobMove && sourceGroup) {
      const sameNorm = await runAdjustAndNormalizeJobSlots_(
        sheets,
        sheetIdClean,
        targetTab,
        sourceGroup,
        "invoice",
        { jobBudgetOrRevenue: effectiveTargetRevenue, masterSheetId, preloadedTolerances }
      ).catch(err => {
        console.warn("Same-job move slot normalization failed:", err.message);
        return { placeholderAdjustment: null, batchData: [], relocations: [], normalizedSlots: [] };
      });
      sourcePlaceholderAdjustment = sameNorm.placeholderAdjustment;
      targetPlaceholderAdjustment = sameNorm.placeholderAdjustment;
      sourceNormalizedSlots = sameNorm.normalizedSlots;
      targetNormalizedSlots = sameNorm.normalizedSlots;
      sourceRelocations = sameNorm.relocations;
      mergedMoveWrites = mergeSlotBatchWrites_(allWriteData, sameNorm.batchData);
    } else {
      const [srcNorm, tgtNorm] = await Promise.all([
        sourceGroup
          ? runAdjustAndNormalizeJobSlots_(sheets, sheetIdClean, targetTab, sourceGroup, "invoice", { preloadedTolerances })
            .catch(sErr => {
              console.warn("Source job placeholder/normalization check failed:", sErr.message);
              return { placeholderAdjustment: null, batchData: [], relocations: [], normalizedSlots: [] };
            })
          : Promise.resolve({ placeholderAdjustment: null, batchData: [], relocations: [], normalizedSlots: [] }),
        targetGroup
          ? runAdjustAndNormalizeJobSlots_(sheets, sheetIdClean, targetTab, targetGroup, "invoice", { jobBudgetOrRevenue: effectiveTargetRevenue, masterSheetId, preloadedTolerances })
            .catch(tErr => {
              console.warn("Target job placeholder/normalization check failed:", tErr.message);
              return { placeholderAdjustment: null, batchData: [], relocations: [], normalizedSlots: [] };
            })
          : Promise.resolve({ placeholderAdjustment: null, batchData: [], relocations: [], normalizedSlots: [] }),
      ]);
      sourcePlaceholderAdjustment = srcNorm.placeholderAdjustment;
      targetPlaceholderAdjustment = tgtNorm.placeholderAdjustment;
      sourceNormalizedSlots = srcNorm.normalizedSlots;
      targetNormalizedSlots = tgtNorm.normalizedSlots;
      sourceRelocations = srcNorm.relocations;
      targetRelocations = tgtNorm.relocations;
      mergedMoveWrites = mergeSlotBatchWrites_(allWriteData, srcNorm.batchData, tgtNorm.batchData);
    }

    await Promise.all([
      resetInvoiceSlotFormatting_(sheets, sheetIdClean, targetTab, sourceRowNum, sourceSlotNum),
      resetInvoiceSlotFormatting_(sheets, sheetIdClean, targetTab, actualTargetRowNum, actualTargetSlotNum),
    ]);

    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: mergedMoveWrites,
        },
      })
    );

    const bgTasks = (async () => {
      if ((sourceGroup && sourceRelocations.length > 0) || (!isSameJobMove && targetGroup && targetRelocations.length > 0)) {
        await Promise.all([
          sourceGroup && sourceRelocations.length > 0
            ? applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, targetTab, sourceGroup, "invoice", sourceRelocations)
            : Promise.resolve(),
          !isSameJobMove && targetGroup && targetRelocations.length > 0
            ? applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, targetTab, targetGroup, "invoice", targetRelocations)
            : Promise.resolve(),
        ]);
      }
      try {
        await invalidatePmaClientCache(sheetIdClean, masterSheetId, ["invoices", "jobs", "retainers", "cash"]);
      } catch (_) { }
      try {
        let tenantClient = req.body.clientName || "";
        if (!tenantClient) {
          tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
        }
        if (tenantClient) {
          await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });
        }
        if (targetTab === "Confirmed" && !isPlaceholderInvoice(invRef, invoice?.status)) {
          await recordCatalogMoveItemFeedback({
            clientId: req.body?.clientId || "",
            clientName: tenantClient,
            itemType: "invoice",
            item: invoice,
            sourceJob: { id: sourceJobUuid || null, client: sourceJobClient || "", jobName: sourceJobName || "" },
            targetJob: { id: targetJobUuid || null, client: targetJobClient || "", jobName: targetJobName || "" },
            pinExplicit: Boolean(req.body?.rememberMapping),
            userEmail: req._liveSessionUser?.email || "",
          }).catch(() => { });
        }

        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: "Invoice Moved",
          summary: `Moved invoice #${invRef} (£${invAmt}) from "${sourceJobName}" to "${targetJobName}"`,
          details: {
            invoiceNumber: invRef,
            amount: invAmt,
            sourceJobName,
            targetJobName,
            sourceRowNum,
            targetRowNum: actualTargetRowNum,
            targetSlotNum: actualTargetSlotNum,
            clientName: tenantClient
          }
        });
      } catch (e) {
        console.error("PMA log failed:", e);
      }
    })();
    try { waitUntil(bgTasks); } catch (_) { }

    return res.status(200).json({
      success: true,
      targetRowNum: actualTargetRowNum,
      targetSlotNum: actualTargetSlotNum,
      isNewRow: !!createNewRow,
      restoredSourceSlot,
      sourcePlaceholderAdjustment,
      targetPlaceholderAdjustment,
      sourceNormalizedSlots,
      targetNormalizedSlots,
      updatedTargetRevenue: updateTargetRevenue ? effectiveTargetRevenue : undefined
    });
  } catch (err) {
    console.error("❌ handleMoveInvoiceToJob error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleMoveExpenseToJob(req, res, sheets) {
  let {
    clientSheetId, masterSheetId, tabName,
    sourceRowNum, sourceSlotNum, sourceJobClient, sourceJobName,
    targetJobClient, targetJobName, targetRowNum, targetSlotNum, createNewRow, targetJobLastRow,
    updateTargetBudget, newTargetBudget, moveAllSiblingTranches,
    expense,
    sourceJobUuid, sourceExpenseUuid, targetJobUuid, targetExpenseUuid
  } = req.body;

  if (!clientSheetId || !expense) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or expense" });
  }
  if (!sourceExpenseUuid && !sourceJobUuid && (!sourceRowNum || !sourceSlotNum)) {
    return res.status(400).json({ success: false, error: "Missing sourceRowNum or sourceSlotNum" });
  }

  try {
    const sheetIdClean = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
    const masterIdClean = masterSheetId ? unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId) : "";
    let targetTab = tabName ? String(tabName).trim() : "Confirmed";
    if (targetTab !== "Confirmed" && targetTab !== "Pipeline") {
      return res.status(400).json({ success: false, error: "Invalid tabName" });
    }

    if (sourceExpenseUuid) {
      const sAnchor = await resolveAuthoritativeSlotItemAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        entityType: "job_expense",
        itemUuid: sourceExpenseUuid,
        expectedTabName: targetTab,
        fallbackRowNum: sourceRowNum,
        fallbackSlotNum: sourceSlotNum,
      });
      if (sAnchor?.resolved) {
        if (sAnchor.rowNum) sourceRowNum = sAnchor.rowNum;
        if (sAnchor.slotNum) sourceSlotNum = sAnchor.slotNum;
        if (sAnchor.jobUuid && !sourceJobUuid) sourceJobUuid = sAnchor.jobUuid;
        if (sAnchor.tabName && !tabName) targetTab = sAnchor.tabName;
      }
    } else if (sourceJobUuid && !sourceRowNum) {
      const sjAnchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid: sourceJobUuid,
        expectedTabName: targetTab,
        fallbackRowNum: sourceRowNum,
      });
      if (sjAnchor?.resolved && sjAnchor.parentRowNum) {
        sourceRowNum = sjAnchor.parentRowNum;
      }
    }
    if ((!sourceRowNum && !sourceExpenseUuid && !sourceJobUuid) || !sourceSlotNum) {
      return res.status(400).json({ success: false, error: "Missing sourceRowNum or sourceSlotNum" });
    }

    if (targetExpenseUuid) {
      const tSlotAnchor = await resolveAuthoritativeSlotItemAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        entityType: "job_expense",
        itemUuid: targetExpenseUuid,
        expectedTabName: targetTab,
        fallbackRowNum: targetRowNum,
        fallbackSlotNum: targetSlotNum,
      });
      if (tSlotAnchor?.resolved) {
        if (tSlotAnchor.rowNum) targetRowNum = tSlotAnchor.rowNum;
        if (tSlotAnchor.slotNum) targetSlotNum = tSlotAnchor.slotNum;
        if (tSlotAnchor.jobUuid && !targetJobUuid) targetJobUuid = tSlotAnchor.jobUuid;
      }
    }
    if (targetJobUuid) {
      const tAnchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid: targetJobUuid,
        expectedTabName: targetTab,
        fallbackRowNum: targetRowNum,
      });
      if (tAnchor?.resolved) {
        if (!targetRowNum && tAnchor.parentRowNum) targetRowNum = tAnchor.parentRowNum;
        targetJobLastRow = tAnchor.lastRowNum || targetJobLastRow || targetRowNum;
        if (!targetSlotNum) targetSlotNum = 1;
      }
    }

    /** @type {any} */
    const directMoveRes = await moveExpenseToJobDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      masterSheetId: masterIdClean,
      tabName: targetTab,
      sourceRowNum,
      sourceSlotNum,
      sourceJobClient,
      sourceJobName,
      targetJobClient,
      targetJobName,
      targetRowNum,
      targetSlotNum,
      createNewRow: Boolean(createNewRow),
      updateTargetBudget: Boolean(updateTargetBudget),
      newTargetBudget,
      moveAllSiblingTranches: Boolean(moveAllSiblingTranches),
      expense,
      sourceJobUuid: sourceJobUuid || null,
      sourceExpenseUuid: sourceExpenseUuid || null,
      targetJobUuid: targetJobUuid || null,
      targetExpenseUuid: targetExpenseUuid || null,
    });
    if (directMoveRes?.handled) {
      let retainerFollowUpWarning = null;
      if (
        targetTab === "Confirmed" &&
        req.body.updatePeriodDirectCost &&
        req.body.newPeriodDirectCosts !== undefined &&
        req.body.newPeriodDirectCosts !== null
      ) {
        const { applyFixedRetainerPlacementFollowUpDirect } = await import("./relationalRetainersService.js");
        const fRes = await applyFixedRetainerPlacementFollowUpDirect({
          clientSheetId: sheetIdClean,
          masterSheetId: masterIdClean || directMoveRes.masterSheetId || "",
          clientName: directMoveRes.clientName || req.body.clientName || "",
          jobUuid: targetJobUuid || null,
          retainerPeriodId: req.body.retainerPeriodId || null,
          periodIndex: req.body.retainerPeriodIndex ?? null,
          rowOffset: req.body.retainerRowOffset ?? null,
          rowNum: directMoveRes.targetRowNum ?? targetRowNum ?? null,
          periodYm: String(req.body.retainerPeriodYm || ""),
          updatePeriodDirectCost: true,
          newPeriodDirectCosts: req.body.newPeriodDirectCosts,
          isSysAdmin: Boolean(req._liveSessionUser?.isAdmin || req._liveSessionUser?.role === "Admin"),
          userEmail: req._liveSessionUser?.email || "",
        }).catch((err) => {
          console.error("Fixed retainer DC follow-up on move failed:", err?.message || err);
          return { success: false, error: err?.message || "Failed updating retainer direct cost." };
        });
        if (fRes && fRes.success === false) {
          retainerFollowUpWarning = fRes.error || "Failed updating retainer direct cost.";
        }
      }
      const expAmt = Math.round((parseFloat(String(expense.amount ?? "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
      const expLabel = String(expense.description || expense.transactionId || "Expense").trim();
      const effectiveMasterId = masterIdClean || directMoveRes.masterSheetId || "";
      if (!directMoveRes.didInvalidateCache) {
        await invalidatePmaClientCache(sheetIdClean, effectiveMasterId, ["outgoings", "jobs", "retainers", "cash", "views"]).catch(() => { });
      }
      const tenantClient = directMoveRes.clientName || req.body.clientName || "";
      if (targetTab === "Confirmed" && !isPlaceholderExpense(expense?.transactionId || expense?.appId || "", expense?.description || "", expense?.status || "")) {
        try {
          waitUntil(recordCatalogMoveItemFeedback({
            clientId: req.body?.clientId || "", clientName: tenantClient, itemType: "directCost", item: expense,
            sourceJob: { id: sourceJobUuid || null, client: sourceJobClient || "", jobName: sourceJobName || directMoveRes.sourceJobName || "" },
            targetJob: { id: targetJobUuid || null, client: targetJobClient || "", jobName: targetJobName || directMoveRes.targetJobName || "" },
            pinExplicit: Boolean(req.body?.rememberMapping), userEmail: req._liveSessionUser?.email || "",
          }));
        } catch (_) { }
      }
      const bgMoveLog = (async () => {
        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "EXPENSES",
          action: "Expense Moved",
          summary: `Moved expense "${expLabel}" (£${expAmt}) from "${sourceJobName || directMoveRes.sourceJobName || ""}" to "${targetJobName || directMoveRes.targetJobName || ""}"`,
          details: {
            description: expense.description || "",
            transactionId: expense.transactionId || "",
            amount: expAmt,
            movedTrancheCount: directMoveRes.movedTrancheCount || 1,
            sourceJobName: sourceJobName || directMoveRes.sourceJobName || "",
            targetJobName: targetJobName || directMoveRes.targetJobName || "",
            sourceRowNum,
            targetRowNum: directMoveRes.targetRowNum,
            targetSlotNum: directMoveRes.targetSlotNum,
            clientName: tenantClient,
          },
        }).catch(e => console.error("PMA log failed:", e));
      })();
      try { waitUntil(bgMoveLog); } catch (_) { }
      return res.status(200).json({
        success: true,
        targetRowNum: directMoveRes.targetRowNum,
        targetSlotNum: directMoveRes.targetSlotNum,
        isNewRow: directMoveRes.isNewRow,
        movedTrancheCount: directMoveRes.movedTrancheCount || 1,
        sourcePlaceholderAdjustment: directMoveRes.sourcePlaceholderAdjustment,
        targetPlaceholderAdjustment: directMoveRes.targetPlaceholderAdjustment,
        sourceNormalizedSlots: directMoveRes.sourceNormalizedSlots,
        targetNormalizedSlots: directMoveRes.targetNormalizedSlots,
        updatedTargetBudget: directMoveRes.updatedTargetBudget,
        ...(retainerFollowUpWarning ? { followUpWarning: retainerFollowUpWarning } : {}),
      });
    }

    if (!sourceRowNum) {
      return res.status(400).json({ success: false, error: "Missing sourceRowNum or sourceSlotNum" });
    }
    const expSlotCols = {
      1: { d: "BX", a: "BY", v: "BZ", dt: "CA", dp: "CB", st: "CC", id: "CD", base: 75 },
      2: { d: "CE", a: "CF", v: "CG", dt: "CH", dp: "CI", st: "CJ", id: "CK", base: 82 },
      3: { d: "CL", a: "CM", v: "CN", dt: "CO", dp: "CP", st: "CQ", id: "CR", base: 89 },
    };
    const sSlotCols = expSlotCols[sourceSlotNum];
    if (!sSlotCols) return res.status(400).json({ success: false, error: "Invalid sourceSlotNum" });

    const [sourceGroup, rawTargetGroup, preloadedTolerances, catalogMod] = await Promise.all([
      resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, [sourceRowNum]).catch(() => null),
      resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, [targetRowNum || targetJobLastRow].filter(Boolean)).catch(() => null),
      masterIdClean
        ? getToleranceValues(sheets, masterIdClean).catch(() => null)
        : Promise.resolve(null),
      import("./accountingCatalogService.js"),
    ]);
    const { findAvailableSlotInGroup_ } = catalogMod;
    let targetGroup = rawTargetGroup;
    const isSameJobMove = Boolean(
      sourceGroup?.parentRowNum &&
      targetGroup?.parentRowNum &&
      sourceGroup.parentRowNum === targetGroup.parentRowNum
    );
    if (isSameJobMove) {
      targetGroup = sourceGroup;
    }

    const daysToPay = parseInt(expense.daysToPay, 10) || 30;
    const expAmt = Math.round((parseFloat(String(expense.amount ?? "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100;
    const expDesc = String(expense.description || "").trim();
    const expVat = String(expense.vat || "No").trim() || "No";
    const expTxId = String(expense.transactionId || expense.appId || "").trim();
    const isRealSynced = Boolean(expTxId && !isPlaceholderExpense(expTxId, expDesc, expense.status || ""));
    const expStatus = isRealSynced
      ? canonicalizeExpenseStatus(expense.status || "Received")
      : (String(expense.status || "").trim().toLowerCase() === "placeholder"
        ? ""
        : canonicalizeExpenseStatus(expense.status || ""));
    const formattedExpDate = expense.date ? (toSheetDateFormat(expense.date) || expense.date) : "";

    const buildSheetExpVals = ({ desc, amt, vat, dt, dp, st, id }) => [
      formatTextForSheetUserEntered(desc || ""),
      Math.round((parseFloat(String(amt ?? "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100,
      formatTextForSheetUserEntered(vat || "No"),
      dt ? (toSheetDateFormat(dt) || dt) : "",
      parseInt(dp, 10) || 30,
      formatTextForSheetUserEntered(st || ""),
      formatTextForSheetUserEntered(id || ""),
    ];

    let preparedPlacements = [];
    if (!isSameJobMove && moveAllSiblingTranches && isRealSynced && sourceGroup?.allRowNums) {
      const cleanTxLower = expTxId.toLowerCase();
      for (const rNum of sourceGroup.allRowNums) {
        const rawRow = sourceGroup.allRows?.[rNum - 1] || [];
        for (const sNum of [1, 2, 3]) {
          const sc = expSlotCols[sNum];
          const sId = String(rawRow[sc.base + 6] ?? "").trim();
          if (sId && sId.toLowerCase() === cleanTxLower) {
            const dtRaw = rawRow[sc.base + 3] ? (toSheetDateFormat(rawRow[sc.base + 3]) || rawRow[sc.base + 3]) : "";
            const dObj = parseSheetDate(dtRaw);
            const targetMonthKey = dObj ? `${dObj.getFullYear()}-${String(dObj.getMonth() + 1).padStart(2, "0")}` : "";
            preparedPlacements.push({
              rowNum: rNum,
              slotNum: sNum,
              vals: buildSheetExpVals({
                desc: String(rawRow[sc.base] ?? "").trim(),
                amt: rawRow[sc.base + 1],
                vat: String(rawRow[sc.base + 2] ?? "").trim() || "No",
                dt: dtRaw,
                dp: rawRow[sc.base + 4] || 30,
                st: canonicalizeExpenseStatus(String(rawRow[sc.base + 5] ?? "")),
                id: sId,
              }),
              targetMonthKey,
            });
          }
        }
      }
    }
    if (preparedPlacements.length === 0) {
      const dObj = parseSheetDate(formattedExpDate);
      const targetMonthKey = dObj ? `${dObj.getFullYear()}-${String(dObj.getMonth() + 1).padStart(2, "0")}` : "";
      preparedPlacements = [{
        rowNum: Number(sourceRowNum),
        slotNum: Number(sourceSlotNum),
        vals: buildSheetExpVals({
          desc: expDesc,
          amt: expAmt,
          vat: expVat,
          dt: formattedExpDate,
          dp: daysToPay,
          st: expStatus,
          id: expTxId,
        }),
        targetMonthKey,
      }];
    }

    const allWriteData = [];
    const touchedTargetSlots = [];
    let actualTargetRowNum = targetRowNum;
    let actualTargetSlotNum = targetSlotNum || 1;
    let createdChildRow = Boolean(createNewRow);

    for (let idx = 0; idx < preparedPlacements.length; idx++) {
      const entry = preparedPlacements[idx];
      let destRow = null;
      let destSlot = null;

      if (idx === 0 && preparedPlacements.length === 1 && !createNewRow && targetRowNum && targetSlotNum && targetGroup?.allRows) {
        const sc = expSlotCols[targetSlotNum];
        const rowArr = targetGroup.allRows[targetRowNum - 1] || [];
        const curDesc = String(rowArr[sc.base] ?? "").trim();
        const curId = String(rowArr[sc.base + 6] ?? "").trim();
        const curSt = String(rowArr[sc.base + 5] ?? "").trim();
        const curReal = Boolean(curId && !isPlaceholderExpense(curId, curDesc, curSt));
        if (!curReal) {
          destRow = Number(targetRowNum);
          destSlot = Number(targetSlotNum);
        }
      }

      if (!destRow && targetGroup) {
        const available = (!createNewRow || idx > 0) ? findAvailableSlotInGroup_(targetGroup, "directCost", entry.targetMonthKey) : null;
        if (available) {
          destRow = available.rowNum;
          destSlot = available.slotNum;
        } else {
          const childResult = await insertChildJobRow_(
            sheets,
            sheetIdClean,
            targetGroup.lastRowNum || targetJobLastRow || targetRowNum,
            targetJobClient,
            targetJobName,
            { cachedAllRows: targetGroup.allRows, deferValueWrites: true, tabName: targetTab }
          );
          const newRowNum = typeof childResult === "object" ? childResult.targetRowNum : childResult;
          if (childResult?.valueUpdates) allWriteData.push(...childResult.valueUpdates);
          createdChildRow = true;
          destRow = newRowNum;
          destSlot = 1;

          if (!targetGroup.allRowNums.includes(newRowNum)) targetGroup.allRowNums.push(newRowNum);
          targetGroup.allRowNums.sort((a, b) => a - b);
          targetGroup.lastRowNum = Math.max(targetGroup.lastRowNum, newRowNum);
          if (Array.isArray(targetGroup.allRows)) {
            targetGroup.allRows.splice(newRowNum - 1, 0, [targetJobClient || "", targetJobName || ""]);
          }
          if (!isSameJobMove && sourceGroup) {
            for (const pItem of preparedPlacements) {
              if (pItem.rowNum >= newRowNum) pItem.rowNum += 1;
            }
            if (sourceGroup.parentRowNum >= newRowNum) sourceGroup.parentRowNum += 1;
            if (sourceGroup.lastRowNum >= newRowNum) sourceGroup.lastRowNum += 1;
            sourceGroup.allRowNums = (sourceGroup.allRowNums || []).map((rn) => (rn >= newRowNum ? rn + 1 : rn));
            if (Array.isArray(sourceGroup.allRows) && newRowNum - 1 <= sourceGroup.allRows.length) {
              sourceGroup.allRows.splice(newRowNum - 1, 0, []);
            }
            sourceGroup.parentRow = sourceGroup.allRows?.[sourceGroup.parentRowNum - 1] || sourceGroup.parentRow;
          }
        }
      } else if (!destRow) {
        if (createNewRow && idx === 0) {
          const childResult = await insertChildJobRow_(
            sheets,
            sheetIdClean,
            targetJobLastRow || targetRowNum,
            targetJobClient,
            targetJobName,
            { deferValueWrites: true, tabName: targetTab }
          );
          const newRowNum = typeof childResult === "object" ? childResult.targetRowNum : childResult;
          if (childResult?.valueUpdates) allWriteData.push(...childResult.valueUpdates);
          destRow = newRowNum;
          destSlot = 1;
        } else {
          destRow = Number(targetRowNum);
          destSlot = Number(targetSlotNum || 1);
        }
      }

      const tSlotCols = expSlotCols[destSlot];
      if (!tSlotCols) return res.status(400).json({ success: false, error: "Invalid targetSlotNum" });

      allWriteData.push({
        range: `${targetTab}!${tSlotCols.d}${destRow}:${tSlotCols.id}${destRow}`,
        values: [entry.vals],
      });
      if (targetGroup?.allRows) {
        if (!targetGroup.allRows[destRow - 1]) targetGroup.allRows[destRow - 1] = [];
        for (let k = 0; k < entry.vals.length; k++) {
          targetGroup.allRows[destRow - 1][tSlotCols.base + k] = entry.vals[k];
        }
      }
      touchedTargetSlots.push({ rowNum: destRow, slotNum: destSlot });
      if (idx === 0) {
        actualTargetRowNum = destRow;
        actualTargetSlotNum = destSlot;
      }
    }

    for (const entry of preparedPlacements) {
      const srcCols = expSlotCols[entry.slotNum];
      if (!srcCols) continue;
      allWriteData.push({
        range: `${targetTab}!${srcCols.d}${entry.rowNum}:${srcCols.id}${entry.rowNum}`,
        values: [["", "", "", "", "", "", ""]],
      });
      if (sourceGroup?.allRows?.[entry.rowNum - 1]) {
        for (let k = 0; k < 7; k++) sourceGroup.allRows[entry.rowNum - 1][srcCols.base + k] = "";
      }
    }

    let effectiveTargetBudget = undefined;
    if (updateTargetBudget && newTargetBudget !== undefined) {
      const budgetTargetRow = targetGroup?.parentRowNum || actualTargetRowNum;
      const isJobCosting = isJobCostingStyle({ headers: targetGroup?.allRows?.[0] || [] });
      if (!isJobCosting && budgetTargetRow) {
        let canWriteBudget = true;
        if (targetGroup?.parentRow && isVariableRetainerRow(targetGroup.parentRow)) {
          const fResp = await sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `${targetTab}!AH${budgetTargetRow}`,
            valueRenderOption: "FORMULA",
          }).catch(() => null);
          const existingF = String(fResp?.data?.values?.[0]?.[0] ?? "").trim();
          if (existingF.startsWith("=")) canWriteBudget = false;
        }
        if (canWriteBudget) {
          const budgetNum = Math.max(0, Math.round((parseFloat(String(newTargetBudget).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100);
          allWriteData.push({
            range: `${targetTab}!AH${budgetTargetRow}`,
            values: [[budgetNum]],
          });
          if (targetGroup?.allRows?.[budgetTargetRow - 1]) {
            targetGroup.allRows[budgetTargetRow - 1][33] = budgetNum;
          }
          effectiveTargetBudget = budgetNum;
        }
      }
    }

    let sourcePlaceholderAdjustment = null;
    let targetPlaceholderAdjustment = null;
    let sourceNormalizedSlots = [];
    let targetNormalizedSlots = [];
    let sourceRelocations = [];
    let targetRelocations = [];
    let mergedMoveWrites = allWriteData;

    if (isSameJobMove && sourceGroup) {
      const sameNorm = await runAdjustAndNormalizeJobSlots_(
        sheets,
        sheetIdClean,
        targetTab,
        sourceGroup,
        "expense",
        { jobBudgetOrRevenue: effectiveTargetBudget, masterSheetId: masterIdClean, preloadedTolerances }
      ).catch(err => {
        console.warn("Same-job expense move slot normalization failed:", err.message);
        return { placeholderAdjustment: null, batchData: [], relocations: [], normalizedSlots: [] };
      });
      sourcePlaceholderAdjustment = sameNorm.placeholderAdjustment;
      targetPlaceholderAdjustment = sameNorm.placeholderAdjustment;
      sourceNormalizedSlots = sameNorm.normalizedSlots;
      targetNormalizedSlots = sameNorm.normalizedSlots;
      sourceRelocations = sameNorm.relocations;
      mergedMoveWrites = mergeSlotBatchWrites_(allWriteData, sameNorm.batchData);
    } else {
      const [srcNorm, tgtNorm] = await Promise.all([
        sourceGroup
          ? runAdjustAndNormalizeJobSlots_(sheets, sheetIdClean, targetTab, sourceGroup, "expense", { preloadedTolerances })
            .catch(sErr => {
              console.warn("Source job expense placeholder/normalization check failed:", sErr.message);
              return { placeholderAdjustment: null, batchData: [], relocations: [], normalizedSlots: [] };
            })
          : Promise.resolve({ placeholderAdjustment: null, batchData: [], relocations: [], normalizedSlots: [] }),
        targetGroup
          ? runAdjustAndNormalizeJobSlots_(sheets, sheetIdClean, targetTab, targetGroup, "expense", { jobBudgetOrRevenue: effectiveTargetBudget, masterSheetId: masterIdClean, preloadedTolerances })
            .catch(tErr => {
              console.warn("Target job expense placeholder/normalization check failed:", tErr.message);
              return { placeholderAdjustment: null, batchData: [], relocations: [], normalizedSlots: [] };
            })
          : Promise.resolve({ placeholderAdjustment: null, batchData: [], relocations: [], normalizedSlots: [] }),
      ]);
      sourcePlaceholderAdjustment = srcNorm.placeholderAdjustment;
      targetPlaceholderAdjustment = tgtNorm.placeholderAdjustment;
      sourceNormalizedSlots = srcNorm.normalizedSlots;
      targetNormalizedSlots = tgtNorm.normalizedSlots;
      sourceRelocations = srcNorm.relocations;
      targetRelocations = tgtNorm.relocations;
      mergedMoveWrites = mergeSlotBatchWrites_(allWriteData, srcNorm.batchData, tgtNorm.batchData);
    }

    await Promise.all([
      ...preparedPlacements.map((p) => resetExpenseSlotFormatting_(sheets, sheetIdClean, targetTab, p.rowNum, p.slotNum)),
      ...touchedTargetSlots.map((ts) => resetExpenseSlotFormatting_(sheets, sheetIdClean, targetTab, ts.rowNum, ts.slotNum)),
    ]);

    await withRetry(() =>
      sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheetIdClean,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: mergedMoveWrites,
        },
      })
    );

    const bgTasks = (async () => {
      if ((sourceGroup && sourceRelocations.length > 0) || (!isSameJobMove && targetGroup && targetRelocations.length > 0)) {
        await Promise.all([
          sourceGroup && sourceRelocations.length > 0
            ? applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, targetTab, sourceGroup, "expense", sourceRelocations)
            : Promise.resolve(),
          !isSameJobMove && targetGroup && targetRelocations.length > 0
            ? applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, targetTab, targetGroup, "expense", targetRelocations)
            : Promise.resolve(),
        ]);
      }
      try {
        await invalidatePmaClientCache(sheetIdClean, masterIdClean, ["outgoings", "jobs", "retainers", "cash", "views"]);
      } catch (_) { }
      try {
        let tenantClient = req.body.clientName || "";
        if (!tenantClient) {
          tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId);
        }
        if (tenantClient) {
          await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });
          await import("./masterSyncEngine.js")
            .then(({ recomputeClientComparisonsInSupabase }) =>
              recomputeClientComparisonsInSupabase(sheets, tenantClient)
            )
            .catch(() => { });
        }
        if (targetTab === "Confirmed" && !isPlaceholderExpense(expTxId, expDesc, expense?.status || "")) {
          await recordCatalogMoveItemFeedback({
            clientId: req.body?.clientId || "",
            clientName: tenantClient,
            itemType: "directCost",
            item: expense,
            sourceJob: { id: sourceJobUuid || null, client: sourceJobClient || "", jobName: sourceJobName || "" },
            targetJob: { id: targetJobUuid || null, client: targetJobClient || "", jobName: targetJobName || "" },
            pinExplicit: Boolean(req.body?.rememberMapping),
            userEmail: req._liveSessionUser?.email || "",
          }).catch(() => { });
        }

        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "EXPENSES",
          action: "Expense Moved",
          summary: `Moved expense "${expDesc || expTxId || "Expense"}" (£${expAmt}) from "${sourceJobName}" to "${targetJobName}"`,
          details: {
            description: expDesc,
            transactionId: expTxId,
            amount: expAmt,
            movedTrancheCount: preparedPlacements.length,
            sourceJobName,
            targetJobName,
            sourceRowNum,
            targetRowNum: actualTargetRowNum,
            targetSlotNum: actualTargetSlotNum,
            clientName: tenantClient
          }
        });
      } catch (e) {
        console.error("PMA log failed:", e);
      }
    })();
    try { waitUntil(bgTasks); } catch (_) { }

    return res.status(200).json({
      success: true,
      targetRowNum: actualTargetRowNum,
      targetSlotNum: actualTargetSlotNum,
      isNewRow: createdChildRow,
      movedTrancheCount: preparedPlacements.length,
      sourcePlaceholderAdjustment,
      targetPlaceholderAdjustment,
      sourceNormalizedSlots,
      targetNormalizedSlots,
      updatedTargetBudget: effectiveTargetBudget,
    });
  } catch (err) {
    console.error("❌ handleMoveExpenseToJob error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleVerifyInvoiceSlot(req, res, sheets) {
  const { clientSheetId, rowNum, slotNum, invoiceRef, tabName } = req.body;
  if (!clientSheetId || !invoiceRef) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or invoiceRef" });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    const targetTab = tabName ? String(tabName).trim() : "Confirmed";
    if (targetTab !== "Confirmed" && targetTab !== "Pipeline") {
      return res.status(400).json({ success: false, error: "Invalid tabName" });
    }

    /** @type {any} */
    const directVerifyInv = await verifyInvoiceSlotDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body?.clientName || "",
      rowNum,
      jobUuid: req.body?.jobUuid || null,
      invoiceUuid: req.body?.invoiceUuid || null,
      invoiceRef,
      tabName: targetTab,
    }).catch(() => ({ handled: false }));
    if (directVerifyInv?.handled && directVerifyInv.payload) {
      return res.status(200).json(directVerifyInv.payload);
    }

    const cleanTargetRef = String(invoiceRef).trim().toLowerCase();
    const parsedRowNum = rowNum ? parseInt(rowNum, 10) : null;

    const isConfTab = targetTab === "Confirmed";
    const extractSlotMatchFromRow = (rowVals, liveRowNum) => {
      if (!rowVals) return null;
      const slots = [
        { slotNum: 1, base: 41, ref: String(rowVals[42] || "").trim(), amt: rowVals[41], sent: rowVals[43], status: rowVals[45] },
        { slotNum: 2, base: 48, ref: String(rowVals[49] || "").trim(), amt: rowVals[48], sent: rowVals[50], status: rowVals[52] },
        { slotNum: 3, base: 55, ref: String(rowVals[56] || "").trim(), amt: rowVals[55], sent: rowVals[57], status: rowVals[59] },
      ];
      const match = slots.find(s => s.ref.toLowerCase() === cleanTargetRef);
      if (!match) return null;
      return {
        success: true,
        found: true,
        liveRowNum,
        liveSlotNum: match.slotNum,
        liveClient: String(rowVals[0] || "").trim(),
        liveJobName: String(rowVals[1] || "").trim(),
        liveProjectCode: String(rowVals[2] || "").trim(),
        liveAmount: match.amt || "",
        liveSentDate: match.sent || "",
        liveStatus: canonicalizeInvoiceStatus(match.status) || "",
        liveOfWhichRechgd: isConfTab ? (rowVals[match.base + 5] || "") : "",
        liveCostMonth: isConfTab ? String(rowVals[match.base + 6] || "").trim() : "",
        rowShifted: parsedRowNum ? liveRowNum !== parsedRowNum : false
      };
    };

    // 1. If rowNum provided as hint, check a local window (+/- 35 rows) first to avoid downloading 5,000 rows
    const invEndLetter = isConfTab ? "BJ" : "BH";
    if (parsedRowNum && parsedRowNum > 0) {
      const winStart = Math.max(2, parsedRowNum - 35);
      const winEnd = parsedRowNum + 35;
      try {
        const checkResp = await sheets.spreadsheets.values.get({
          spreadsheetId: sheetIdClean,
          range: `${targetTab}!A${winStart}:${invEndLetter}${winEnd}`,
          valueRenderOption: "FORMATTED_VALUE"
        });
        const winRows = checkResp.data.values || [];
        // Check exact rowNum first
        const exactOffset = parsedRowNum - winStart;
        if (exactOffset >= 0 && exactOffset < winRows.length) {
          const exactHit = extractSlotMatchFromRow(winRows[exactOffset], parsedRowNum);
          if (exactHit) return res.status(200).json(exactHit);
        }
        // Check neighboring rows in the local window
        for (let i = 0; i < winRows.length; i++) {
          if (i === exactOffset) continue;
          const neighborHit = extractSlotMatchFromRow(winRows[i], winStart + i);
          if (neighborHit) return res.status(200).json(neighborHit);
        }
      } catch (rowErr) {
        console.warn(`handleVerifyInvoiceSlot window check failed around row ${parsedRowNum}:`, rowErr.message);
      }
    }

    // 2. Fallback: scan the tab if not found in the local window
    const scanResp = await sheets.spreadsheets.values.get({
      spreadsheetId: sheetIdClean,
      range: `${targetTab}!A1:${invEndLetter}5000`,
      valueRenderOption: "FORMATTED_VALUE"
    });
    const allRows = scanResp.data.values || [];

    for (let r = 0; r < allRows.length; r++) {
      const hit = extractSlotMatchFromRow(allRows[r], r + 1);
      if (hit) return res.status(200).json(hit);
    }

    // 3. Not found anywhere on the tab
    return res.status(200).json({
      success: true,
      found: false,
      message: `Invoice reference "${invoiceRef}" was not found on ${targetTab}.`
    });
  } catch (err) {
    console.error("❌ handleVerifyInvoiceSlot error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleVerifyExpenseInPulse(req, res, sheets) {
  const { clientSheetId, expRef, rowNum, endClientName, jobName } = req.body;
  if (!clientSheetId || !expRef) {
    return res.status(400).json({ success: false, error: "Missing clientSheetId or expRef" });
  }

  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    /** @type {any} */
    const directVerifyExp = await verifyExpenseInPulseDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body?.clientName || "",
      expRef,
      rowNum,
      endClientName,
      jobName,
    }).catch(() => ({ handled: false }));
    if (directVerifyExp?.handled && directVerifyExp.payload) {
      return res.status(200).json(directVerifyExp.payload);
    }

    const cleanTargetRef = String(expRef).trim().toLowerCase();
    const parsedRowNum = rowNum ? parseInt(rowNum, 10) : null;
    const expectOutgoingsOnly = String(endClientName || "").trim().toLowerCase() === "outgoings" && !parsedRowNum;

    const extractConfirmedExpenseMatch = (rowsArr, idxOffset, liveRowNum, rowVals) => {
      if (!rowVals) return null;
      const slots = [
        { slotNum: 1, desc: rowVals[75], amt: rowVals[76], dt: rowVals[78], st: rowVals[80], ref: String(rowVals[81] || "").trim() },
        { slotNum: 2, desc: rowVals[82], amt: rowVals[83], dt: rowVals[85], st: rowVals[87], ref: String(rowVals[88] || "").trim() },
        { slotNum: 3, desc: rowVals[89], amt: rowVals[90], dt: rowVals[92], st: rowVals[94], ref: String(rowVals[95] || "").trim() },
      ];
      const match = slots.find(s => s.ref.toLowerCase() === cleanTargetRef);
      if (!match) return null;

      let liveClient = String(rowVals[0] || "").trim();
      let liveJob = String(rowVals[1] || "").trim();
      let liveCode = String(rowVals[2] || "").trim();
      if (!liveClient && !liveJob && Array.isArray(rowsArr)) {
        for (let back = idxOffset - 1; back >= 0; back--) {
          const prev = rowsArr[back] || [];
          const pc = String(prev[0] || "").trim();
          const pj = String(prev[1] || "").trim();
          if (pc || pj) {
            liveClient = pc;
            liveJob = pj;
            if (!liveCode) liveCode = String(prev[2] || "").trim();
            break;
          }
          if (!prev.some(c => String(c || "").trim() !== "")) break;
        }
      }

      return {
        success: true,
        found: true,
        locationType: "confirmed",
        liveRowNum,
        liveSlotNum: match.slotNum,
        liveClient: liveClient || String(endClientName || "").trim(),
        liveJobName: liveJob || String(jobName || "").trim(),
        liveProjectCode: liveCode,
        liveDescription: String(match.desc || "").trim(),
        liveAmount: match.amt || "",
        liveDate: String(match.dt || "").trim(),
        liveStatus: String(match.st || "").trim(),
        rowShifted: parsedRowNum ? liveRowNum !== parsedRowNum : false,
      };
    };

    // Step A: Scan Confirmed direct-cost slots (window first, then full tab)
    if (!expectOutgoingsOnly) {
      if (parsedRowNum && parsedRowNum > 0) {
        const winStart = Math.max(2, parsedRowNum - 35);
        const winEnd = parsedRowNum + 35;
        try {
          const winResp = await sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `Confirmed!A${winStart}:CR${winEnd}`,
            valueRenderOption: "FORMATTED_VALUE",
          });
          const winRows = winResp.data.values || [];
          const exactOffset = parsedRowNum - winStart;
          if (exactOffset >= 0 && exactOffset < winRows.length) {
            const exactHit = extractConfirmedExpenseMatch(winRows, exactOffset, parsedRowNum, winRows[exactOffset]);
            if (exactHit) return res.status(200).json(exactHit);
          }
          for (let i = 0; i < winRows.length; i++) {
            if (i === exactOffset) continue;
            const neighborHit = extractConfirmedExpenseMatch(winRows, i, winStart + i, winRows[i]);
            if (neighborHit) return res.status(200).json(neighborHit);
          }
        } catch (rowErr) {
          console.warn(`handleVerifyExpenseInPulse Confirmed window check skipped around row ${parsedRowNum}:`, rowErr.message);
        }
      }

      const confResp = await sheets.spreadsheets.values.get({
        spreadsheetId: sheetIdClean,
        range: "Confirmed!A1:CR5000",
        valueRenderOption: "FORMATTED_VALUE",
      });
      const confRows = confResp.data.values || [];
      for (let r = 1; r < confRows.length; r++) {
        const hit = extractConfirmedExpenseMatch(confRows, r, r + 1, confRows[r]);
        if (hit) return res.status(200).json(hit);
      }
    }

    // Step B: Scan Outgoings cell notes (rows 13..111 and 124..229 to exclude salary rows)
    const ogResp = await withRetry(() =>
      sheets.spreadsheets.get({
        spreadsheetId: sheetIdClean,
        ranges: ["Outgoings!A1:AV1", "Outgoings!A13:AV111", "Outgoings!A124:AV229"],
        includeGridData: true,
        fields: "sheets.data.rowData.values(formattedValue,note,effectiveValue)",
      })
    );
    const sheetGrids = ogResp.data?.sheets?.[0]?.data || [];
    const headerCells = sheetGrids[0]?.rowData?.[0]?.values || [];
    const months = parseOutgoingsMonthHeaders_(headerCells);
    const monthByColIndex = new Map(months.map(m => [m.colIndex, m]));

    const rowSections = [
      { startRow: 13, rows: sheetGrids[1]?.rowData || [] },
      { startRow: 124, rows: sheetGrids[2]?.rowData || [] },
    ];

    for (const section of rowSections) {
      for (let r = 0; r < section.rows.length; r++) {
        const sheetRow = section.startRow + r;
        const rowCells = section.rows[r]?.values || [];
        const categoryName = String(rowCells[0]?.formattedValue || rowCells[1]?.formattedValue || jobName || "").trim();
        for (let colIdx = 6; colIdx < rowCells.length; colIdx++) {
          const note = rowCells[colIdx]?.note || "";
          if (!note || !note.includes("{App ID:")) continue;
          const parts = parseOutgoingsNoteParts_(note);
          const matchedBlock = parts.blocks.find(b => String(b.appId || "").trim().toLowerCase() === cleanTargetRef);
          if (matchedBlock) {
            const remainingBlocks = parts.blocks.filter(b => String(b.appId || "").trim().toLowerCase() !== cleanTargetRef);
            const colLetter = colIndexToLetter(colIdx + 1);
            const monthInfo = monthByColIndex.get(colIdx);
            return res.status(200).json({
              success: true,
              found: true,
              locationType: "outgoings",
              sheetRow,
              colLetter,
              categoryName: categoryName || String(jobName || "Overheads").trim(),
              monthLabel: monthInfo?.label || colLetter,
              topNote: parts.topNote || "",
              remainingBlocks,
              removedBlock: matchedBlock,
            });
          }
        }
      }
    }

    return res.status(200).json({
      success: true,
      found: false,
      message: `Expense reference "${expRef}" was not found in Pulse.`,
    });
  } catch (err) {
    console.error("❌ handleVerifyExpenseInPulse error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}

export async function handleUpdateInvoiceSlot(req, res, sheets) {
  let { clientSheetId, masterSheetId, rowNum, slotNum, invoice, deleteSlot, jobClient, jobName, tabName, createNewRow, updateClientName, newClientName, jobUuid, invoiceUuid } = req.body;
  const cleanNewClientName = String(newClientName || "").trim();
  const childRowClientName = (updateClientName && cleanNewClientName) ? cleanNewClientName : (jobClient || "");
  if (!clientSheetId || (!invoiceUuid && !jobUuid && (!rowNum || (!slotNum && !createNewRow)))) return res.status(400).json({ success: false, error: "Missing clientSheetId, rowNum, or slotNum" });
  if (!deleteSlot && !invoice) return res.status(400).json({ success: false, error: "Missing invoice (or set deleteSlot: true)" });
  try {
    const sheetIdClean = extractSheetIdFromUrl(clientSheetId) || clientSheetId;
    let targetTab = tabName ? String(tabName).trim() : "Confirmed";
    if (targetTab !== "Confirmed" && targetTab !== "Pipeline") {
      return res.status(400).json({ success: false, error: "Invalid tabName" });
    }

    let resolvedAnchorRowNums = null;
    if (invoiceUuid) {
      const slotAnchor = await resolveAuthoritativeSlotItemAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        entityType: "job_invoice",
        itemUuid: invoiceUuid,
        expectedTabName: targetTab,
        fallbackRowNum: rowNum,
        fallbackSlotNum: slotNum,
      });
      if (slotAnchor?.resolved) {
        if (slotAnchor.rowNum) rowNum = slotAnchor.rowNum;
        if (slotAnchor.slotNum) slotNum = slotAnchor.slotNum;
        if (slotAnchor.jobUuid && !jobUuid) jobUuid = slotAnchor.jobUuid;
        if (slotAnchor.tabName) targetTab = slotAnchor.tabName;
      }
    }
    if (jobUuid) {
      const anchor = await resolveAuthoritativeJobAnchor({
        spreadsheetId: sheetIdClean,
        clientName: req.body.clientName || "",
        jobUuid,
        expectedTabName: targetTab,
        fallbackRowNum: rowNum,
      });
      if (anchor?.resolved) {
        if (createNewRow) {
          rowNum = anchor.lastRowNum || rowNum || anchor.parentRowNum;
        } else if (!rowNum && anchor.parentRowNum) {
          rowNum = anchor.parentRowNum;
        }
        if (Array.isArray(anchor.rowNums) && anchor.rowNums.length > 0) {
          resolvedAnchorRowNums = anchor.rowNums;
        }
        if (anchor.tabName && !tabName) targetTab = anchor.tabName;
      }
    }

    let actualRowNum = rowNum !== undefined && rowNum !== null && String(rowNum).trim() !== "" ? parseInt(rowNum, 10) : NaN;
    const hasInvRelId = Boolean(jobUuid || invoiceUuid);
    if ((isNaN(actualRowNum) || actualRowNum < 2) && !hasInvRelId) {
      return res.status(400).json({ success: false, error: "Invalid rowNum" });
    }
    let actualSlotNum = parseInt(slotNum, 10);

    /** @type {any} */
    const directInvRes = await updateInvoiceSlotDirect({
      clientSheetId: sheetIdClean,
      clientName: req.body.clientName || "",
      targetTab,
      rowNum: !isNaN(actualRowNum) && actualRowNum >= 2 ? actualRowNum : null,
      slotNum: actualSlotNum,
      jobUuid: jobUuid || null,
      invoiceUuid: invoiceUuid || null,
      invoice,
      deleteSlot: Boolean(deleteSlot),
      createNewRow: Boolean(createNewRow),
      updateJobRevenue: Boolean(req.body.updateJobRevenue),
      newJobRevenue: req.body.newJobRevenue,
      keepJobRevenue: Boolean(req.body.keepJobRevenue),
      unlinkExternalRevenue: Boolean(req.body.unlinkExternalRevenue),
      updateJobRecharged: Boolean(req.body.updateJobRecharged),
      newJobRecharged: req.body.newJobRecharged,
      updateClientName: Boolean(req.body.updateClientName),
      newClientName: req.body.newClientName || "",
      invoiceRef: req.body.invoiceRef || "",
      jobClient: jobClient || req.body.endClientName || "",
      jobName: jobName || "",
      fromTriage: Boolean(req.body.fromTriage),
      masterSheetId: masterSheetId || "",
    });
    if (directInvRes?.handled) {
      if (directInvRes.alreadyDeleted) {
        return res.status(200).json({
          success: true,
          alreadyDeleted: true,
          message: directInvRes.message || "Invoice reference was not found in confirmed jobs. It appears to have already been removed.",
        });
      }
      let retainerFollowUpWarning = null;
      if (
        !deleteSlot &&
        targetTab === "Confirmed" &&
        ((req.body.retainerFeeMode === "from_month_onward" && Number(req.body.newRetainerMonthlyFee) > 0) ||
          (req.body.retainerFeeMode === "this_month_only" && req.body.newPeriodRevenue !== undefined && req.body.newPeriodRevenue !== null && Number.isFinite(Number(req.body.newPeriodRevenue))))
      ) {
        const { applyFixedRetainerPlacementFollowUpDirect } = await import("./relationalRetainersService.js");
        const fRes = await applyFixedRetainerPlacementFollowUpDirect({
          clientSheetId: sheetIdClean,
          masterSheetId: masterSheetId || directInvRes.masterSheetId || "",
          clientName: directInvRes.clientName || req.body.clientName || "",
          jobUuid: directInvRes.jobUuid || jobUuid || null,
          retainerPeriodId: req.body.retainerPeriodId || null,
          periodIndex: req.body.retainerPeriodIndex ?? null,
          rowOffset: req.body.retainerRowOffset ?? null,
          rowNum: directInvRes.rowNum ?? actualRowNum ?? null,
          periodYm: String(req.body.retainerPeriodYm || ""),
          retainerFeeMode: req.body.retainerFeeMode,
          newPeriodRevenue: req.body.newPeriodRevenue,
          newRetainerMonthlyFee: req.body.newRetainerMonthlyFee,
          isSysAdmin: Boolean(req._liveSessionUser?.isAdmin || req._liveSessionUser?.role === "Admin"),
          userEmail: req._liveSessionUser?.email || "",
        }).catch((err) => {
          console.error("Fixed retainer fee follow-up failed:", err?.message || err);
          return { success: false, error: err?.message || "Failed updating retainer fee." };
        });
        if (fRes && fRes.success === false) {
          retainerFollowUpWarning = fRes.error || "Failed updating retainer fee.";
        }
      }
      if (!directInvRes.didInvalidateCache) {
        await invalidatePmaClientCache(
          sheetIdClean,
          masterSheetId || directInvRes.masterSheetId,
          ["jobs", "invoices", "retainers", "cash"]
        ).catch(() => { });
      }
      const tenantClient = directInvRes.clientName || req.body.clientName || "";
      if (targetTab === "Confirmed" && directInvRes.deletedSlotRef && !isPlaceholderInvoice(directInvRes.deletedSlotRef)) {
        const prevNorm = String(directInvRes.deletedSlotRef).trim().replace(/^#/, "").toLowerCase();
        const nextNorm = !deleteSlot && invoice?.invoiceNo && !isPlaceholderInvoice(invoice.invoiceNo, invoice.status)
          ? String(invoice.invoiceNo).trim().replace(/^#/, "").toLowerCase()
          : "";
        if (deleteSlot || prevNorm !== nextNorm) {
          await reopenUnassignedAlertsInMemory(sheets, {
            acSheetId: req.body.automationCommanderSheetId,
            clientName: tenantClient,
            clientSheetId: sheetIdClean,
            invoiceNos: [directInvRes.deletedSlotRef],
          }).catch(() => { });
        }
      }
      if (!deleteSlot && targetTab === "Confirmed" && invoice?.invoiceNo && !isPlaceholderInvoice(invoice.invoiceNo, invoice.status)) {
        await resolveAssignedAlertsInMemoryAndCache(sheets, {
          acSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          invoiceNos: [invoice.invoiceNo],
          sessionId: req.body.sessionId || null,
        }).catch(() => { });
      }
      const bgInvLog = (async () => {
        const endClient = req.body.endClientName || directInvRes.endClient || "";
        const job = req.body.jobName || directInvRes.jobName || "";
        const jobIdentifier = (endClient && job) ? `"${endClient} - ${job}"` : `"${job || endClient || `Row ${directInvRes.rowNum}`}"`;
        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: directInvRes.restoredPlaceholderSlot
            ? "Invoice Cleared & Retainer Placeholder Restored"
            : (deleteSlot ? "Invoice Slot Cleared" : "Invoice Slot Updated"),
          summary: directInvRes.restoredPlaceholderSlot
            ? `Cleared invoice slot #${directInvRes.slotNum} on ${targetTab} Row ${directInvRes.rowNum} for ${jobIdentifier} and restored manual retainer placeholder`
            : (deleteSlot
              ? `Cleared invoice slot #${directInvRes.slotNum} on ${targetTab} Row ${directInvRes.rowNum} for ${jobIdentifier}`
              : `Updated invoice slot #${directInvRes.slotNum} on ${targetTab} Row ${directInvRes.rowNum} for ${jobIdentifier} (Inv #${invoice?.invoiceNo || ""}, £${invoice?.amount || 0})`),
          details: {
            slotNum: directInvRes.slotNum,
            rowNum: directInvRes.rowNum,
            endClient,
            jobName: job,
            clientName: tenantClient,
            deleteSlot: Boolean(deleteSlot),
            restoredPlaceholderSlot: directInvRes.restoredPlaceholderSlot || undefined,
            invoiceNumber: invoice?.invoiceNo || directInvRes.deletedSlotRef || undefined,
            amount: invoice?.amount,
            status: invoice?.status,
          },
        }).catch(e => console.error("PMA log failed:", e));
      })();
      try { waitUntil(bgInvLog); } catch (_) { }
      if (!deleteSlot && (invoice?.overridePaymentDate || invoice?.resetPaymentOverride) && (req.body.clientId || tenantClient)) {
        try {
          const { updateInvoicePaymentTiming } = await import("./invoicePaymentDateService.js");
          const sbCtxOverride = await resolveSupabaseSheetContext({
            clientId: req.body.clientId || undefined,
            spreadsheetId: sheetIdClean,
            clientName: tenantClient,
          }).catch(() => null);
          if (sbCtxOverride?.clientId) {
            await updateInvoicePaymentTiming({
              sessionUser: req._liveSessionUser || req.user || { email: "PMA user" },
              clientId: sbCtxOverride.clientId,
              clientSheetId: sheetIdClean,
              clientName: tenantClient,
              invoiceUuid: directInvRes.invoiceUuid || invoiceUuid || null,
              invoiceNo: invoice?.invoiceNo || "",
              mode: invoice?.resetPaymentOverride ? "reset" : "override",
              overridePaymentDate: invoice?.overridePaymentDate || "",
              overrideNote: invoice?.overrideNote || "",
            });
          }
        } catch (ovErr) {
          console.warn("Non-fatal invoice payment date override sync warning:", ovErr?.message || ovErr);
        }
      }
      return res.status(200).json({
        success: true,
        rowNum: directInvRes.rowNum,
        slotNum: directInvRes.slotNum,
        jobUuid: directInvRes.jobUuid || jobUuid || null,
        invoiceUuid: directInvRes.invoiceUuid || invoiceUuid || null,
        restoredPlaceholderSlot: directInvRes.restoredPlaceholderSlot || null,
        placeholderAdjustment: directInvRes.placeholderAdjustment || null,
        normalizedSlots: directInvRes.normalizedSlots || [],
        updatedRevenue: directInvRes.updatedRevenue,
        updatedRechargedExpenses: directInvRes.updatedRechargedExpenses,
        unlinkedExternalRevenue: Boolean(directInvRes.unlinkedExternalRevenue),
        ...(retainerFollowUpWarning ? { followUpWarning: retainerFollowUpWarning } : {}),
      });
    }

    if (isNaN(actualRowNum) || actualRowNum < 2) {
      return res.status(400).json({ success: false, error: "Invalid rowNum" });
    }

    if (isNaN(actualRowNum) || actualRowNum < 2) {
      return res.status(400).json({ success: false, error: "Invalid rowNum" });
    }

    let resolvedInvoiceJobRows = Array.isArray(req.body.jobRowNums) && req.body.jobRowNums.length > 0
      ? req.body.jobRowNums.map(n => parseInt(n, 10)).filter(n => !isNaN(n) && n >= 2)
      : (resolvedAnchorRowNums || [actualRowNum]);
    if (resolvedInvoiceJobRows.length === 0) resolvedInvoiceJobRows = [actualRowNum];

    // Fetch local job window (A:CR) and tolerance values in parallel so we have client/job names,
    // all 3 invoice slots, and revenue in memory from a SINGLE read!
    const [liveGroup, preloadedTolerances] = await Promise.all([
      resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, resolvedInvoiceJobRows).catch(() => null),
      masterSheetId
        ? getToleranceValues(sheets, masterSheetId).catch(() => null)
        : Promise.resolve(null),
    ]);

    let cachedAllRows = liveGroup?.allRows || null;
    if (liveGroup && liveGroup.allRowNums.length > 0) {
      resolvedInvoiceJobRows = [...liveGroup.allRowNums];
    }
    let resolvedParentRowNum = liveGroup?.parentRowNum || actualRowNum;

    let deferredChildRowWrites = [];
    if (createNewRow) {
      const childResult = await insertChildJobRow_(sheets, sheetIdClean, actualRowNum, childRowClientName, jobName || "", {
        deferValueWrites: true,
        tabName: targetTab,
      });
      const newRowNum = typeof childResult === "object" ? childResult.targetRowNum : childResult;
      if (childResult?.valueUpdates) deferredChildRowWrites = childResult.valueUpdates;
      actualRowNum = newRowNum;
      actualSlotNum = 1;
      if (!resolvedInvoiceJobRows.includes(newRowNum)) resolvedInvoiceJobRows.push(newRowNum);
      if (liveGroup) {
        if (!liveGroup.allRowNums.includes(newRowNum)) liveGroup.allRowNums.push(newRowNum);
        liveGroup.allRowNums.sort((a, b) => a - b);
        liveGroup.lastRowNum = Math.max(liveGroup.lastRowNum, newRowNum);
        if (Array.isArray(liveGroup.allRows)) {
          liveGroup.allRows.splice(newRowNum - 1, 0, [childRowClientName || "", jobName || ""]);
        }
      }
    }

    let verifiedClient = jobClient || req.body.endClientName || String(liveGroup?.parentRow?.[0] || "").trim() || "";
    let verifiedJob = jobName || req.body.jobName || String(liveGroup?.parentRow?.[1] || "").trim() || "";
    let invoiceRefFound = false;

    const norm = (s) => String(s || "").trim().toLowerCase();

    if (!createNewRow && (jobClient || jobName)) {
      const targetClient = norm(jobClient);
      const targetJobName = norm(jobName);
      const currentVals = cachedAllRows?.[actualRowNum - 1] || [];
      const curClient = norm(currentVals[0]);
      const curJob = norm(currentVals[1]);
      if (currentVals[0]) verifiedClient = String(currentVals[0]).trim();
      if (currentVals[1]) verifiedJob = String(currentVals[1]).trim();

      if ((targetClient && curClient !== targetClient) || (targetJobName && curJob !== targetJobName)) {
        // First search within cachedAllRows window
        const matches = [];
        if (cachedAllRows) {
          for (let i = 1; i < cachedAllRows.length; i++) {
            const r = cachedAllRows[i];
            if (!r) continue;
            if (norm(r[0]) === targetClient && norm(r[1]) === targetJobName) {
              matches.push(i + 1);
            }
          }
        }
        if (matches.length === 0) {
          try {
            const searchResp = await sheets.spreadsheets.values.get({
              spreadsheetId: sheetIdClean,
              range: `${targetTab}!A1:B5000`,
              valueRenderOption: "UNFORMATTED_VALUE"
            });
            const searchRows = searchResp.data.values || [];
            for (let i = 1; i < searchRows.length; i++) {
              const r = searchRows[i] || [];
              if (norm(r[0]) === targetClient && norm(r[1]) === targetJobName) {
                matches.push(i + 1);
              }
            }
          } catch (checkErr) {
            console.warn(`Row verification check failed in update_invoice_slot on ${targetTab}:`, checkErr.message);
          }
        }
        if (matches.length > 0 && !matches.includes(actualRowNum)) {
          actualRowNum = matches[0];
          resolvedInvoiceJobRows = matches;
          resolvedParentRowNum = matches[0];
          console.log(`ℹ Reconciled update_invoice_slot row from ${rowNum} to ${actualRowNum} on ${targetTab} for job "${jobName}"`);
        }
      }
    }

    if (req.body.invoiceRef) {
      const cleanTargetRef = norm(req.body.invoiceRef);
      const checkRowForRef = (rowArr) => {
        if (!rowArr) return 0;
        if (norm(rowArr[42]) === cleanTargetRef) return 1;
        if (norm(rowArr[49]) === cleanTargetRef) return 2;
        if (norm(rowArr[56]) === cleanTargetRef) return 3;
        return 0;
      };

      // 1. Check actualRowNum in memory first
      const directSlot = checkRowForRef(cachedAllRows?.[actualRowNum - 1]);
      if (directSlot > 0) {
        actualSlotNum = directSlot;
        invoiceRefFound = true;
      } else if (cachedAllRows) {
        // 2. Check all other rows in the fetched window in memory
        for (let r = 0; r < cachedAllRows.length; r++) {
          const s = checkRowForRef(cachedAllRows[r]);
          if (s > 0) {
            actualRowNum = r + 1;
            actualSlotNum = s;
            invoiceRefFound = true;
            break;
          }
        }
      }

      // 3. Only if not found in local window, fall back to scanning AQ1:BE5000
      if (!invoiceRefFound) {
        try {
          const scanResp = await sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `${targetTab}!AQ1:BE5000`,
            valueRenderOption: "UNFORMATTED_VALUE"
          });
          const allScanRows = scanResp.data.values || [];
          for (let r = 0; r < allScanRows.length; r++) {
            const rowArr = allScanRows[r] || [];
            const r1 = norm(rowArr[0]);
            const r2 = norm(rowArr[7]);
            const r3 = norm(rowArr[14]);
            if (r1 === cleanTargetRef) { actualRowNum = r + 1; actualSlotNum = 1; invoiceRefFound = true; break; }
            if (r2 === cleanTargetRef) { actualRowNum = r + 1; actualSlotNum = 2; invoiceRefFound = true; break; }
            if (r3 === cleanTargetRef) { actualRowNum = r + 1; actualSlotNum = 3; invoiceRefFound = true; break; }
          }
          if (invoiceRefFound && !resolvedInvoiceJobRows.includes(actualRowNum)) {
            resolvedInvoiceJobRows = [actualRowNum];
            cachedAllRows = null;
          }
        } catch (scanErr) {
          console.warn("Invoice slot ref verification check skipped:", scanErr.message);
        }
      }

      // If deleteSlot is true and the invoiceRef was not found anywhere, do not write to arbitrary row
      if (deleteSlot && !invoiceRefFound) {
        console.log(`ℹ Invoice "${req.body.invoiceRef}" is no longer on ${targetTab}; already deleted.`);
        return res.status(200).json({
          success: true,
          alreadyDeleted: true,
          message: "Invoice reference was not found in confirmed jobs. It appears to have already been removed."
        });
      }
    }

    if (!deleteSlot && !createNewRow && invoice && !invoiceRefFound) {
      try {
        const liveResolved = await resolveLiveInvoiceSlot_(
          sheets,
          sheetIdClean,
          targetTab,
          resolvedInvoiceJobRows,
          actualRowNum,
          actualSlotNum,
          invoice,
          {
            preferRequestedIfValid: !req.body.fromTriage,
            cachedAllRows,
            jobClient: jobClient || req.body.endClientName || "",
            jobName: jobName || ""
          }
        );
        if (liveResolved?.rowNum && liveResolved?.slotNum) {
          actualRowNum = liveResolved.rowNum;
          actualSlotNum = liveResolved.slotNum;
          if (Array.isArray(liveResolved.allRowNums) && liveResolved.allRowNums.length > 0) {
            resolvedInvoiceJobRows = liveResolved.allRowNums;
          }
          if (liveResolved.parentRowNum) {
            resolvedParentRowNum = liveResolved.parentRowNum;
          }
        }
      } catch (liveErr) {
        console.warn("Live invoice slot verification skipped:", liveErr.message);
      }
    }

    const isConfTab = targetTab === "Confirmed";
    const slotCols = {
      1: { a: "AP", ref: "AQ", sent: "AR", days: "AS", st: "AT", rech: "AU", cm: "AV" },
      2: { a: "AW", ref: "AX", sent: "AY", days: "AZ", st: "BA", rech: "BB", cm: "BC" },
      3: { a: "BD", ref: "BE", sent: "BF", days: "BG", st: "BH", rech: "BI", cm: "BJ" },
    }[actualSlotNum];
    if (!slotCols) return res.status(400).json({ success: false, error: "Invalid slotNum" });

    const isInvPlaceholder = !deleteSlot && invoice && (
      isPlaceholderInvoice(invoice.invoiceNo, invoice.status) ||
      !String(invoice.invoiceNo || "").trim()
    );
    const sanitizedInvStatus = (!deleteSlot && invoice)
      ? (isInvPlaceholder || String(invoice.status || "").trim().toLowerCase() === "placeholder"
        ? ""
        : (invoice.status ? canonicalizeInvoiceStatus(invoice.status) : ""))
      : "";

    const formattedSentDate = (!deleteSlot && invoice?.sentDate)
      ? (toSheetDateFormat(invoice.sentDate) || invoice.sentDate)
      : "";

    const hasRechFieldsUpdate = isConfTab && !deleteSlot && invoice && (invoice.ofWhichRechgd !== undefined || invoice.costMonth !== undefined);
    const writeFull7Cols = isConfTab && (deleteSlot || hasRechFieldsUpdate);
    const parsedRechNum = (!deleteSlot && hasRechFieldsUpdate)
      ? Math.round((parseFloat(String(invoice.ofWhichRechgd || "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100
      : 0;
    const rechCellVal = parsedRechNum > 0 ? parsedRechNum : "";
    const cmCellVal = (hasRechFieldsUpdate && parsedRechNum > 0 && invoice.costMonth !== undefined)
      ? sanitizeFormulaInput(String(invoice.costMonth || "").trim())
      : (hasRechFieldsUpdate && parsedRechNum > 0 && invoice.costMonth === undefined
        ? (cachedAllRows?.[actualRowNum - 1]?.[(actualSlotNum === 1 ? 41 : actualSlotNum === 2 ? 48 : 55) + 6] ?? "")
        : "");

    const values = deleteSlot
      ? (isConfTab ? ["", "", "", "", "", "", ""] : ["", "", "", "", ""])
      : [
        invoice.amount || 0,
        formatInvoiceRefForSheet(invoice.invoiceNo || ""),
        formattedSentDate,
        invoice.daysToPay || 30,
        sanitizeFormulaInput(sanitizedInvStatus),
        ...(writeFull7Cols ? [rechCellVal, cmCellVal] : []),
      ];

    if (
      deleteSlot &&
      targetTab === "Confirmed" &&
      (!cachedAllRows || !cachedAllRows[actualRowNum - 1] || !cachedAllRows[resolvedParentRowNum - 1])
    ) {
      const refreshedGroup = await resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, [actualRowNum]).catch(() => null);
      if (refreshedGroup) {
        cachedAllRows = refreshedGroup.allRows;
        resolvedParentRowNum = refreshedGroup.parentRowNum;
        if (Array.isArray(refreshedGroup.allRowNums) && refreshedGroup.allRowNums.length > 0) {
          resolvedInvoiceJobRows = [...refreshedGroup.allRowNums];
        }
      }
    }

    const deletedRowSnapshot = cachedAllRows?.[actualRowNum - 1]
      ? [...cachedAllRows[actualRowNum - 1]]
      : null;

    const deletedSlotBaseCol = actualSlotNum === 1 ? 41 : actualSlotNum === 2 ? 48 : 55;
    const prevSlotRefLegacy = deletedRowSnapshot
      ? String(deletedRowSnapshot[deletedSlotBaseCol + 1] ?? "").trim()
      : "";
    const deletedSlotRef = deleteSlot ? prevSlotRefLegacy : "";

    // Update cachedAllRows in-place so adjustJobInvoicePlaceholders_ requires zero additional reads
    if (cachedAllRows) {
      const baseCol = actualSlotNum === 1 ? 41 : actualSlotNum === 2 ? 48 : 55;
      if (!cachedAllRows[actualRowNum - 1]) cachedAllRows[actualRowNum - 1] = [];
      for (let k = 0; k < values.length; k++) {
        cachedAllRows[actualRowNum - 1][baseCol + k] = values[k];
      }
    }

    const primarySlotWrite = {
      range: writeFull7Cols
        ? `${targetTab}!${slotCols.a}${actualRowNum}:${slotCols.cm}${actualRowNum}`
        : `${targetTab}!${slotCols.a}${actualRowNum}:${slotCols.st}${actualRowNum}`,
      values: [values],
    };
    const allWriteData = [
      ...deferredChildRowWrites,
      primarySlotWrite,
    ];

    if (!deleteSlot && updateClientName && cleanNewClientName) {
      const rowsForClientSync = new Set(resolvedInvoiceJobRows);
      if (resolvedParentRowNum) rowsForClientSync.add(resolvedParentRowNum);
      if (actualRowNum) rowsForClientSync.add(actualRowNum);
      for (const r of rowsForClientSync) {
        const existingA = cachedAllRows ? String(cachedAllRows?.[r - 1]?.[0] || "").trim() : "";
        const shouldWriteRowA = r === resolvedParentRowNum || (createNewRow && r === actualRowNum) || existingA !== "" || !cachedAllRows;
        if (shouldWriteRowA) {
          allWriteData.push({
            range: `${targetTab}!A${r}`,
            values: [[sanitizeFormulaInput(cleanNewClientName)]],
          });
          if (cachedAllRows?.[r - 1]) {
            cachedAllRows[r - 1][0] = cleanNewClientName;
          }
        }
      }
      verifiedClient = cleanNewClientName;
    }

    // Update recharged expenses (Col R) if requested before revenue/placeholder calculations
    let effectiveRecharged = undefined;
    if (isConfTab && req.body.updateJobRecharged && req.body.newJobRecharged !== undefined) {
      const rechTargetRow = resolvedParentRowNum || actualRowNum;
      const newRechNum = Math.max(0, Math.round((parseFloat(req.body.newJobRecharged) || 0) * 100) / 100);
      const rechCellVal = newRechNum > 0 ? newRechNum : "";
      allWriteData.push({
        range: `Confirmed!R${rechTargetRow}`,
        values: [[rechCellVal]],
      });
      if (cachedAllRows?.[rechTargetRow - 1]) {
        cachedAllRows[rechTargetRow - 1][17] = rechCellVal;
      }
      effectiveRecharged = rechCellVal;
    }

    // Update revenue if requested
    let effectiveRevenue = undefined;
    if (req.body.updateJobRevenue && req.body.newJobRevenue !== undefined) {
      const rawRequestedBillable = parseFloat(req.body.newJobRevenue) || 0;
      const revTargetRow = resolvedParentRowNum || actualRowNum;
      const isJobCosting = isJobCostingStyle({ headers: cachedAllRows?.[0] || [] });
      const rechargedExp = isConfTab
        ? (parseFloat(String(cachedAllRows?.[revTargetRow - 1]?.[17] || "0").replace(/[£$€,\s]/g, "")) || 0)
        : 0;
      let requestedBillable = rawRequestedBillable;
      if (!deleteSlot && !isInvPlaceholder && cachedAllRows) {
        const { realInvoiced, realFeeInvoiced } = sumRealInvoicesFromGridRows(cachedAllRows, resolvedInvoiceJobRows);
        const invAmtCheck = parseFloat(String(invoice?.amount ?? "0").replace(/[£$€,\s]/g, "")) || 0;
        requestedBillable = reconcileIncreasedJobBillableTarget({
          requestedBillable: rawRequestedBillable,
          postPlacementRealInvoiced: realInvoiced,
          postPlacementRealFeeInvoiced: realFeeInvoiced,
          rechargedExpenses: rechargedExp,
          isVariableRetainer: isConfTab && isVariableRetainerRow(cachedAllRows?.[revTargetRow - 1]),
          isFixedRetainer: isConfTab && isFixedScheduleRetainer(cachedAllRows?.[revTargetRow - 1]),
          isCreditNotePlacement: Boolean(invoice?.isCreditNote || invAmtCheck < -0.005),
        });
      }
      const pureFeeRevenue = Math.max(0, Math.round((requestedBillable - rechargedExp) * 100) / 100);
      if (isJobCosting) {
        allWriteData.push(
          { range: `${targetTab}!I${revTargetRow}`, values: [[pureFeeRevenue]] },
          { range: `${targetTab}!AG${revTargetRow}`, values: [[isConfTab ? `=if(I${revTargetRow}=0,"",I${revTargetRow})` : `=I${revTargetRow}`]] }
        );
      } else {
        allWriteData.push({
          range: `${targetTab}!AG${revTargetRow}`,
          values: [[pureFeeRevenue]],
        });
      }
      if (cachedAllRows?.[revTargetRow - 1]) {
        cachedAllRows[revTargetRow - 1][32] = pureFeeRevenue;
      }
      effectiveRevenue = pureFeeRevenue;
    }

    // Compute placeholder adjustments BEFORE flushing allWriteData so all writes execute in a SINGLE batchUpdate!
    let restoredPlaceholderSlot = null;
    if (
      deleteSlot &&
      targetTab === "Confirmed" &&
      cachedAllRows &&
      resolvedParentRowNum &&
      Number(actualRowNum) !== Number(resolvedParentRowNum)
    ) {
      const parentRow = cachedAllRows[resolvedParentRowNum - 1] || [];
      const isRetainerParent = isFixedScheduleRetainer(parentRow);
      const rowAfterDelete = cachedAllRows[actualRowNum - 1] || [];
      const rowStillHasInvoice = [41, 48, 55].some((col) => {
        const a = parseFloat(String(rowAfterDelete[col] ?? "0").replace(/[£$€,\s]/g, "")) || 0;
        const rf = String(rowAfterDelete[col + 1] ?? "").trim();
        const snt = String(rowAfterDelete[col + 2] ?? "").trim();
        const st = String(rowAfterDelete[col + 4] ?? "").trim();
        return a > 0 || rf !== "" || snt !== "" || st !== "";
      });
      if (isRetainerParent && !rowStillHasInvoice) {
        let effectiveTolerances = preloadedTolerances;
        if (!effectiveTolerances) {
          const resolvedMaster = masterSheetId || (await resolveMasterSheetIdForClient_(sheets, sheetIdClean).catch(() => ""));
          if (resolvedMaster) {
            effectiveTolerances = await getToleranceValues(sheets, resolvedMaster).catch(() => null);
          }
        }
        const retChildRows = resolvedInvoiceJobRows
          .filter((rNum) => Number(rNum) !== Number(resolvedParentRowNum))
          .map((rNum) => ({ rowNum: rNum, row: cachedAllRows[rNum - 1] || [] }));
        const restored = buildRetainerChildPlaceholderSlot({
          parentRow,
          childRows: retChildRows,
          targetRowNum: Number(actualRowNum),
          deletedRowSnapshot,
          tolerance: effectiveTolerances,
          overrideMonthlyRevenue: effectiveRevenue,
        });
        if (restored) {
          restoredPlaceholderSlot = { rowNum: Number(actualRowNum), ...restored.slot };
          if (Number(actualSlotNum) === 1) {
            primarySlotWrite.values = [[...restored.values, "", ""]];
          } else {
            allWriteData.push({
              range: `${targetTab}!AP${actualRowNum}:AT${actualRowNum}`,
              values: [restored.values],
            });
          }
          if (!cachedAllRows[actualRowNum - 1]) cachedAllRows[actualRowNum - 1] = [];
          for (let k = 0; k < 5; k++) {
            cachedAllRows[actualRowNum - 1][41 + k] = restored.values[k];
          }
        }
      }
    }

    let varRetUpdatedRev = undefined;
    if (
      isConfTab &&
      !deleteSlot &&
      !isInvPlaceholder &&
      !req.body.updateJobRevenue &&
      !req.body.keepJobRevenue &&
      cachedAllRows &&
      (resolvedParentRowNum || actualRowNum)
    ) {
      const pRowNum = resolvedParentRowNum || actualRowNum;
      const pRowArr = cachedAllRows[pRowNum - 1] || [];
      if (isVariableRetainerRow(pRowArr)) {
        let realFeeTotal = 0;
        for (const rn of resolvedInvoiceJobRows) {
          const rArr = cachedAllRows[rn - 1] || [];
          for (const baseCol of [41, 48, 55]) {
            const amt = parseFloat(String(rArr[baseCol] ?? "").replace(/[£$€,\s]/g, "")) || 0;
            const refStr = String(rArr[baseCol + 1] ?? "").trim();
            const stStr = String(rArr[baseCol + 4] ?? "").trim().toLowerCase();
            const rechAmt = parseFloat(String(rArr[baseCol + 5] ?? "").replace(/[£$€,\s]/g, "")) || 0;
            if (amt !== 0 && !isPlaceholderInvoice(refStr, stStr) && stStr !== "draft") {
              realFeeTotal += amt < 0 ? amt - rechAmt : Math.max(0, amt - rechAmt);
            }
          }
        }
        realFeeTotal = Math.round(realFeeTotal * 100) / 100;
        const curRev = parseFloat(String(pRowArr[32] ?? "").replace(/[£$€,\s]/g, "")) || 0;
        if (realFeeTotal > 0 && Math.abs(realFeeTotal - curRev) > 0.01) {
          const isJC = isJobCostingStyle({ headers: cachedAllRows[0] || [] });
          const fResp = await sheets.spreadsheets.values.get({
            spreadsheetId: sheetIdClean,
            range: `Confirmed!${isJC ? "I" : "AG"}${pRowNum}`,
            valueRenderOption: "FORMULA",
          }).catch(() => null);
          const existingF = String(fResp?.data?.values?.[0]?.[0] ?? "").trim();
          if (!existingF.startsWith("=")) {
            varRetUpdatedRev = realFeeTotal;
            effectiveRevenue = realFeeTotal;
            allWriteData.push({ range: `Confirmed!${isJC ? "I" : "AG"}${pRowNum}`, values: [[realFeeTotal]] });
            pRowArr[isJC ? 8 : 32] = realFeeTotal;
            pRowArr[32] = realFeeTotal;
          }
        }
      }
    }

    let placeholderAdjustment = null;
    let normalizedSlots = [];
    let invRelocations = [];
    let mergedWriteData = allWriteData;
    try {
      let groupForNorm = liveGroup && cachedAllRows
        ? {
          parentRowNum: resolvedParentRowNum || liveGroup.parentRowNum,
          lastRowNum: Math.max(...resolvedInvoiceJobRows),
          allRowNums: [...resolvedInvoiceJobRows].sort((a, b) => a - b),
          parentRow: cachedAllRows[(resolvedParentRowNum || liveGroup.parentRowNum) - 1] || liveGroup.parentRow || [],
          allRows: cachedAllRows,
        }
        : null;
      if (!groupForNorm) {
        groupForNorm = await resolveFullJobRowGroup_(sheets, sheetIdClean, targetTab, resolvedInvoiceJobRows).catch(() => null);
        if (groupForNorm?.allRows) {
          const baseCol = actualSlotNum === 1 ? 41 : actualSlotNum === 2 ? 48 : 55;
          if (!groupForNorm.allRows[actualRowNum - 1]) groupForNorm.allRows[actualRowNum - 1] = [];
          for (let k = 0; k < values.length; k++) {
            groupForNorm.allRows[actualRowNum - 1][baseCol + k] = values[k];
          }
        }
      }
      if (groupForNorm) {
        const normRes = await runAdjustAndNormalizeJobSlots_(
          sheets,
          sheetIdClean,
          targetTab,
          groupForNorm,
          "invoice",
          { jobBudgetOrRevenue: effectiveRevenue, masterSheetId, preloadedTolerances }
        );
        placeholderAdjustment = normRes.placeholderAdjustment;
        normalizedSlots = normRes.normalizedSlots;
        invRelocations = normRes.relocations;
        if (liveGroup && Array.isArray(normRes.clearedEmptyChildRows) && normRes.clearedEmptyChildRows.length > 0) {
          const clearedSet = new Set(normRes.clearedEmptyChildRows);
          liveGroup.allRowNums = liveGroup.allRowNums.filter(n => !clearedSet.has(n));
          liveGroup.lastRowNum = liveGroup.allRowNums.length > 0 ? Math.max(...liveGroup.allRowNums) : liveGroup.parentRowNum;
          resolvedInvoiceJobRows = [...liveGroup.allRowNums];
        }
        mergedWriteData = mergeSlotBatchWrites_(allWriteData, normRes.batchData);
      } else {
        placeholderAdjustment = await adjustJobInvoicePlaceholders_(
          sheets,
          sheetIdClean,
          targetTab,
          resolvedInvoiceJobRows,
          effectiveRevenue,
          masterSheetId,
          cachedAllRows,
          { preloadedTolerances, returnBatchDataOnly: true }
        );
        if (Array.isArray(placeholderAdjustment?.batchData) && placeholderAdjustment.batchData.length > 0) {
          mergedWriteData = mergeSlotBatchWrites_(allWriteData, placeholderAdjustment.batchData);
        }
      }
    } catch (pErr) {
      console.warn("handleUpdateInvoiceSlot placeholder/normalization adjustment failed (non-fatal):", pErr.message);
    }

    if (!deleteSlot && !isInvPlaceholder) {
      await resetInvoiceSlotFormatting_(sheets, sheetIdClean, targetTab, actualRowNum, actualSlotNum);
    }

    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: sheetIdClean,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: mergedWriteData,
      },
    });

    try {
      await invalidatePmaClientCache(sheetIdClean, masterSheetId, ["invoices", "jobs", "retainers", "cash"]);
    } catch (_) { }

    let tenantClient = req.body.clientName || "";
    if (!tenantClient) {
      tenantClient = await resolveClientNameBySheetId(sheets, sheetIdClean, req.body.automationCommanderSheetId).catch(() => "");
    }
    const prevInvNorm = prevSlotRefLegacy ? prevSlotRefLegacy.replace(/^#/, "").toLowerCase() : "";
    const nextInvNorm = (!deleteSlot && invoice?.invoiceNo && !isInvPlaceholder)
      ? String(invoice.invoiceNo).trim().replace(/^#/, "").toLowerCase()
      : "";
    if (isConfTab && prevSlotRefLegacy && !isPlaceholderInvoice(prevSlotRefLegacy) && (deleteSlot || prevInvNorm !== nextInvNorm)) {
      await reopenUnassignedAlertsInMemory(sheets, {
        acSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        clientSheetId: sheetIdClean,
        invoiceNos: [prevSlotRefLegacy],
        confirmedRows: cachedAllRows,
      }).catch(() => { });
    }
    if (!deleteSlot && isConfTab && invoice?.invoiceNo && !isInvPlaceholder) {
      await resolveAssignedAlertsInMemoryAndCache(sheets, {
        acSheetId: req.body.automationCommanderSheetId,
        clientName: tenantClient,
        invoiceNos: [invoice.invoiceNo],
        sessionId: req.body.sessionId || null,
      }).catch(() => { });
    }

    const bgTasks = (async () => {
      if (tenantClient) {
        await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, tenantClient).catch(() => { });
      }
      if (invRelocations.length > 0) {
        const relocGroup = liveGroup || { allRowNums: resolvedInvoiceJobRows };
        await applySlotNoteAndFormattingRelocations_(sheets, sheetIdClean, targetTab, relocGroup, "invoice", invRelocations);
      }
      try {
        let endClient = req.body.endClientName || verifiedClient || "";
        let job = req.body.jobName || verifiedJob || "";
        const jobIdentifier = (endClient && job) ? `"${endClient} - ${job}"` : `"${job || endClient || `Row ${rowNum}`}"`;

        await logPmaActivity(sheets, {
          automationCommanderSheetId: req.body.automationCommanderSheetId,
          clientName: tenantClient,
          category: "INVOICES",
          action: restoredPlaceholderSlot
            ? "Invoice Cleared & Retainer Placeholder Restored"
            : (deleteSlot ? "Invoice Slot Cleared" : "Invoice Slot Updated"),
          summary: restoredPlaceholderSlot
            ? `Cleared invoice slot #${actualSlotNum} on ${targetTab} Row ${actualRowNum} for ${jobIdentifier} and restored manual retainer placeholder`
            : (deleteSlot
              ? `Cleared invoice slot #${actualSlotNum} on ${targetTab} Row ${actualRowNum} for ${jobIdentifier}`
              : `Updated invoice slot #${actualSlotNum} on ${targetTab} Row ${actualRowNum} for ${jobIdentifier} (Inv #${invoice?.invoiceNo || ""}, £${invoice?.amount || 0})`),
          details: {
            slotNum: actualSlotNum,
            rowNum: actualRowNum,
            endClient,
            jobName: job,
            clientName: tenantClient,
            deleteSlot: !!deleteSlot,
            restoredPlaceholderSlot: restoredPlaceholderSlot || undefined,
            invoiceNumber: invoice?.invoiceNo || deletedSlotRef || undefined,
            amount: invoice?.amount,
            status: invoice?.status
          }
        });
      } catch (e) {
        console.error("PMA log failed:", e);
      }
    })();
    try { waitUntil(bgTasks); } catch (_) { }

    return res.status(200).json({
      success: true,
      rowNum: actualRowNum,
      slotNum: actualSlotNum,
      restoredPlaceholderSlot,
      placeholderAdjustment,
      normalizedSlots,
      updatedRevenue: (req.body.updateJobRevenue || varRetUpdatedRev !== undefined) ? effectiveRevenue : undefined,
      updatedRechargedExpenses: req.body.updateJobRecharged ? effectiveRecharged : undefined
    });
  } catch (err) {
    console.error("❌ update_invoice_slot error:", err);
    return res.status(500).json({ success: false, error: err.message });
  }
}
