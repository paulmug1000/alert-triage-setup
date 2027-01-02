import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { withDeferredClientCommit } from "./deferredCommitAndRecalcCoordinator.js";
import { toPositiveRowNum } from "../utils/rowNumHelpers.js";
import { colLetterToNum } from "./sheetUtils.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { normalizeEditableClientName } from "../utils/noClientNameHelpers.js";
import {
  applyMovedInvoiceSlotMetadataDirect,
  checkInvoiceLineAllocationsSchemaStatus,
  computeVarRetainerDcAutoBump,
  extractJobInvoiceLineIds,
  lookupPlacementsByInvoiceAliases,
  resolveExpenseFreeSlotSkippingParent,
  resolvePartialInvoiceAssignmentWrite,
} from "./invoiceLineAllocationsSchemaStatus.js";
import { resolvePartialDirectCostAssignmentWrite } from "./apTimingAndAllocationsSchemaStatus.js";
import {
  snapshotMovedInvoiceTimingMeta,
  snapshotMovedExpenseTimingMeta,
  transferMovedSlotTimingAndTranches,
  scanOutgoingsContractorsMapExpanded,
  applySalaryTableRowWrites,
  mapAccountingInvoiceRowsDirectHelper,
  initConfirmedJobBookingsSafe,
  captureConfirmedJobBookingsBeforeSafe,
  captureConfirmedSeriesBookingsBeforeSafe,
  reconcileConfirmedJobBookingsAfterSafe,
  reconcileDeletedConfirmedJobOrSeriesSafe,
} from "./utils/jobSlotMoveMetaHelpers.js";
import {
  isJobCostingStyle,
  isDraftExpense,
  toSheetDateFormat,
  isNoEndDateSentinel,
  canonicalizeInvoiceStatus,
  canonicalizeExpenseStatus,
  stripSheetTextEscape,
  isPlaceholderInvoice,
  isPlaceholderExpense,
  parseVariableRetainerTag,
  isFixedScheduleRetainer,
  isVariableRetainerRow,
  parseSheetDate,
  getJobCostingRowFormulasLetterMap,
  hasActiveCrmIntegration,
  isCrmDrivenTab,
  getCrmDisplayName,
  buildJobAddedMeta,
  formatInvoiceNumber,
  formatInvoiceRefForDisplay,
  isJobCostingColJLikelihoodFormula,
} from "../utils/helpers.js";
import { sumRealInvoicesFromGridRows, reconcileIncreasedJobBillableTarget, sumRealExpensesFromGridRows, sumNonAutoSlotRechargedFromGridRows, reconcileIncreasedJobDirectCostsTarget, computeJobCostingContractorFromBills } from "../utils/jobItemsHelpers.js";
import { verifyRelationalJobsParity } from "./relationalJobsService.js";
import { verifyRelationalInputsParity } from "./relationalInputsService.js";
import { buildCanonicalJobTabHeaderRow } from "./relationalJobsService.js";
import { getToleranceValues, buildInvFromAppMetaMap, lookupInvFromAppMeta } from "./sharedHelpers.js";
import { recordCrmFieldOverrides, recordCrmStageOverride } from "./crmOverridesService.js";
import { extractCrmFieldMappingsFromTki, resolveCrmFieldKeyForCol, resolveCrmTabFieldLocks } from "../utils/crmSyncPermissions.js";
import {
  convertColMapToYmMap,
  convertSalariesColMapToSemanticMap,
  splitEntityFormulasAndNotes,
  syncJobBridgeLayoutAfterDirectWrite,
} from "./phase8BridgeLayoutService.js";
import {
  bumpCrossInstanceTabRevision_,
  commitDirectRelationalProjectionToEngine_,
  invalidateSheetContextCache,
  resolveStage2WriteMode_,
} from "./masterEngineService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { checkPhase12Stage2SchemaStatus, extractCreditNoteMetaFromInvoiceRow } from "./phase12SchemaStatus.js";
import { buildExternalIdCandidates_, buildInvoiceNumberCandidates_, syncAndEvaluatePureJobFormulas_ } from "./relationalJobWriteEngine.js";
import {
  ALLOWED_JOBS_WRITE_MODES,
  NBTF_MONTHLY_COL_SET,
  OUTGOINGS_MONTHLY_COL_SET,
  PROTOTYPE_KEYS,
  UUID_REGEX,
  allocateSheetRowsAtomic,
  applyNormalizedCellWrite_,
  checkPhase7bDirectWritesSchemaStatus,
  colIdxToLetter_,
  formatTableDateCellText_,
  getLiveClientTabGrid_,
  isClientSheetBridgeOff,
  isDirectRelationalWriteEnabled,
  mergePreservedOutOfWindowSalariesYmMap_,
  mergePreservedOutOfWindowYmMap_,
  parseDeliveryFraction_,
  parseNullableNumeric_,
  parseNumericOrDefault_,
  parseValidSheetRow_,
  resolveDirectWriteContext_,
} from "./relationalWorkspaceCore.js";
import {
  computeOutgoingFyTotals_,
  hydrateEntityFormulasAndNotes_,
  loadClientYmLookups_,
  recomputeMakingUpCosNotesForCols_,
  resolveSemanticMonthlyColMap_,
  resolveSemanticSalariesColMap_,
  syncOutgoingsContractorEntriesForCells_,
} from "./relationalWorkspaceInputsService.js";
import {
  detectNonJobExternalFormulaConflicts_,
  isOverridableJobCostingDefaultFormula_,
  recordNonJobFormulaOverrides_,
} from "./formulaOverrideHelper.js";
import {
  applyPureEntityFormulaAwareValue_,
  executePureJobMutationDirect_,
} from "./relationalJobWriteEngine.js";
import {
  applyA1BatchToVirtualGrid_,
  clearSlotNotesInVirtualGrid_,
  reconcileAndPersistJobSlotsDirect_,
  remapNormResForResponse_,
  resolveCrmSyncLockStateDirect_,
  resolveJobAndSlotDirect_,
  resolveSlotFkMapsDirect_,
} from "./relationalWorkspaceJobsCoreService.js";

export async function assignInvoiceToJobDirect({
  clientSheetId,
  clientName = "",
  masterSheetId = "",
  rowNum,
  slotNum,
  invoice = null,
  invoices = null,
  createNewRow = false,
  jobClient = "",
  jobName = "",
  updateClientName = false,
  newClientName = "",
  updateJobName = false,
  newJobName = "",
  updateJobRevenue = false,
  newJobRevenue = undefined,
  keepJobRevenue = false,
  unlinkExternalRevenue = false,
  updateJobRecharged = false,
  newJobRecharged = undefined,
  explicitSlotSelection = false,
  keepManualPlaceholders = undefined,
  allowReplaceBlankStatusRef = false,
  fromTriage = false,
  jobUuid = null,
  invoiceUuid = null,
}) {
  const invoiceList = Array.isArray(invoices) && invoices.length > 0 ? invoices : (invoice ? [invoice] : []);
  if (invoiceList.length === 0) return { handled: false };

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const resolved = await resolveJobAndSlotDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    jobUuid,
    itemUuid: invoiceUuid,
    entityTable: "pulse_job_invoices",
    rowNum,
    slotNum,
    jobClient,
    jobName,
    allowFallbackByNames: true,
  });
  const { job } = resolved;
  if (!job?.id) return { handled: false };

  const effectiveTab = job.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
  const isConfTab = effectiveTab === "Confirmed";
  const tolerRes = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const { resolveLiveInvoiceSlot_, isAutoInvoicePlaceholderRef_ } = await import("./workspaces.js");

  const batchInvParentRow = parseValidSheetRow_(job.sheet_row_num);
  const batchInvOffset = resolved.existingSlot ? Number(resolved.existingSlot.row_offset || 0) : (batchInvParentRow !== null && resolved.parsedRow >= batchInvParentRow ? resolved.parsedRow - batchInvParentRow : 0);
  const reqStartSlot = resolved.parsedSlot >= 1 && resolved.parsedSlot <= 3 ? resolved.parsedSlot : 1;

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: effectiveTab,
    job,
    normalizeKind: "invoice",
    extraChildRows: createNewRow ? 1 : 0,
    tolerances: tolerRes,
    repackSlots: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, headerRow, writeCell, appendVirtualChildRow }) => {
      let firstNewVRow = createNewRow ? group.lastRowNum : null;
      let currVRow = createNewRow
        ? group.lastRowNum
        : Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, batchInvOffset)));
      let currSlot = createNewRow ? 1 : reqStartSlot;

      const cleanNewClientName = String(newClientName || "").trim();
      if (updateClientName && cleanNewClientName) {
        for (const r of group.allRowNums) {
          const existingA = String(valuesGrid?.[r - 1]?.[0] || "").trim();
          if (r === 2 || (createNewRow && r === currVRow) || existingA !== "") {
            writeCell(r - 1, 0, sanitizeFormulaInput(cleanNewClientName));
          }
        }
      }

      const cleanNewJobName = String(newJobName || "").trim();
      if (updateJobName && cleanNewJobName) {
        for (const r of group.allRowNums) {
          const existingB = String(valuesGrid?.[r - 1]?.[1] || "").trim();
          if (r === 2 || (createNewRow && r === currVRow) || existingB !== "") {
            writeCell(r - 1, 1, sanitizeFormulaInput(cleanNewJobName));
          }
        }
      }

      let effectiveRecharged = undefined;
      if (isConfTab && updateJobRecharged && newJobRecharged !== undefined) {
        const newRechNum = Math.max(0, Math.round((parseFloat(String(newJobRecharged ?? "0").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100);
        const rechCellVal = newRechNum > 0 ? newRechNum : "";
        writeCell(1, 17, rechCellVal);
        effectiveRecharged = rechCellVal;
      }

      let effectiveRevenue = undefined;

      const placed = [];
      let firstVRow = currVRow;
      let firstVSlot = currSlot;
      let lastVRow = currVRow;
      let lastVSlot = currSlot;

      const cnAllocByKey = new Map();
      const cnLookupRefs = [];
      for (const invItem of invoiceList) {
        const amtCheck = parseFloat(String(invItem?.amount ?? "0").replace(/[£$€,\s]/g, "")) || 0;
        const hasAlloc = Array.isArray(invItem?.allocatedInvoiceNumbers) && invItem.allocatedInvoiceNumbers.length > 0;
        if ((amtCheck < -0.005 || Boolean(invItem?.isCreditNote)) && !hasAlloc) {
          const rawNo = String(invItem?.invoiceNo || invItem?.ref || "").replace(/^#/, "").trim();
          if (rawNo) cnLookupRefs.push(rawNo);
        }
      }
      if (cnLookupRefs.length > 0) {
        try {
          const p12Status = await checkPhase12Stage2SchemaStatus({ supabase });
          const selCols = p12Status.creditNoteMetaReady
            ? "invoice_number, external_id, credit_note_meta, raw_row"
            : "invoice_number, external_id, raw_row";
          const { data: cnRows } = await supabase
            .from("accounting_invoices")
            .select(selCols)
            .eq("client_id", sbCtx.clientId)
            .eq("record_kind", "invoice")
            .in("invoice_number", cnLookupRefs);
          for (const row of cnRows || []) {
            const meta = extractCreditNoteMetaFromInvoiceRow(row);
            const allocs = Array.isArray(meta?.allocatedInvoiceNumbers)
              ? meta.allocatedInvoiceNumbers.map((x) => String(x || "").trim()).filter(Boolean)
              : [];
            if (allocs.length > 0) {
              const normNo = String(row.invoice_number || "").replace(/^#/, "").trim().toLowerCase();
              if (normNo && !PROTOTYPE_KEYS.has(normNo)) cnAllocByKey.set(normNo, allocs);
            }
          }
        } catch { /* non-blocking lookup */ }
      }

      for (let i = 0; i < invoiceList.length; i++) {
        const inv = invoiceList[i];
        let tVRow = currVRow;
        let tSlot = currSlot;
        let invWasNewRow = Boolean(createNewRow && i === 0);

        if (createNewRow && currSlot > 3) {
          tVRow = appendVirtualChildRow();
          tSlot = 1;
          invWasNewRow = true;
          if (firstNewVRow === null) firstNewVRow = tVRow;
        } else if (!(createNewRow && i === 0)) {
          const baseInvForSlot = inv?.invoiceNo ? inv : (inv?.ref ? { ...inv, invoiceNo: inv.ref } : inv);
          const invNormKey = String(baseInvForSlot?.invoiceNo || "").replace(/^#/, "").trim().toLowerCase();
          const invForSlot =
            (!Array.isArray(baseInvForSlot?.allocatedInvoiceNumbers) || baseInvForSlot.allocatedInvoiceNumbers.length === 0) &&
            invNormKey && cnAllocByKey.has(invNormKey)
              ? { ...baseInvForSlot, allocatedInvoiceNumbers: cnAllocByKey.get(invNormKey) }
              : baseInvForSlot;
          const liveResolved = await resolveLiveInvoiceSlot_(
            null,
            sbCtx.clientSheetId || "",
            effectiveTab,
            group.allRowNums,
            currVRow,
            currSlot,
            invForSlot,
            {
              preferRequestedIfValid: Boolean(!fromTriage && !createNewRow && explicitSlotSelection && i === 0),
              allowReplaceBlankStatusRequestedSlot: Boolean(!fromTriage && explicitSlotSelection && allowReplaceBlankStatusRef && i === 0),
              skipManualPlaceholders: Boolean(!fromTriage && keepManualPlaceholders),
              cachedAllRows: valuesGrid,
              jobClient: cleanNewClientName || jobClient || job.customer_name || "",
              jobName: cleanNewJobName || jobName || job.job_name || "",
              inMemoryOnly: true,
            }
          ).catch(() => null);

          if (liveResolved?.rowNum && liveResolved?.slotNum) {
            while (liveResolved.rowNum >= 2 && !group.allRowNums.includes(liveResolved.rowNum)) {
              const prevLen = group.allRowNums.length;
              appendVirtualChildRow();
              if (group.allRowNums.length === prevLen) break;
            }
            tVRow = liveResolved.rowNum;
            tSlot = liveResolved.slotNum;
            invWasNewRow = Boolean(liveResolved.createdNewRow);
            if (liveResolved.createdNewRow && firstNewVRow === null) firstNewVRow = tVRow;
          } else {
            // Check if any slot across group is completely free or placeholder; otherwise spill to new virtual child row
            const skipParentRow = group.allRowNums.length > 1 && isFixedScheduleRetainer(valuesGrid[1]);
            let foundFree = null;
            for (const rn of group.allRowNums) {
              if (skipParentRow && rn === group.parentRowNum) continue;
              const rArr = valuesGrid[rn - 1] || [];
              for (let s = 1; s <= 3; s++) {
                const bc = s === 1 ? 41 : s === 2 ? 48 : 55;
                const refV = String(rArr[bc + 1] ?? "").trim();
                const amtV = parseFloat(String(rArr[bc] ?? "").replace(/[£$€,\s]/g, "")) || 0;
                if (!refV && amtV === 0) {
                  foundFree = { rowNum: rn, slotNum: s };
                  break;
                }
              }
              if (foundFree) break;
            }
            if (foundFree) {
              tVRow = foundFree.rowNum;
              tSlot = foundFree.slotNum;
            } else {
              tVRow = appendVirtualChildRow();
              tSlot = 1;
              invWasNewRow = true;
              if (firstNewVRow === null) firstNewVRow = tVRow;
            }
          }
        }

        const baseCol = tSlot === 1 ? 41 : tSlot === 2 ? 48 : 55;
        const formattedSent = inv.sentDate ? (toSheetDateFormat(inv.sentDate) || "") : "";
        let days = 30;
        if (inv.sentDate && inv.dueDate) {
          const sentD = parseSheetDate(inv.sentDate);
          const dueD = parseSheetDate(inv.dueDate);
          if (sentD && dueD) {
            const diff = Math.round((dueD.getTime() - sentD.getTime()) / 86400000);
            if (!Number.isNaN(diff)) days = diff;
          }
        } else if (inv.daysToPay !== undefined && inv.daysToPay !== null && String(inv.daysToPay).trim() !== "") {
          const parsedDays = parseInt(inv.daysToPay, 10);
          if (!Number.isNaN(parsedDays)) days = parsedDays;
        }
        const invAmt = parseFloat(String(inv.amount ?? "0").replace(/[£$€,\s]/g, "")) || 0;
        const invRef = stripSheetTextEscape(inv.invoiceNo || inv.ref || "");
        const cleanStatus = inv.status ? canonicalizeInvoiceStatus(inv.status) : "";
        const invStatus = sanitizeFormulaInput(cleanStatus);
        const hasAssignRech = isConfTab && inv.ofWhichRechgd !== undefined;
        const rechNum = hasAssignRech
          ? Math.round((parseFloat(String(inv.ofWhichRechgd || "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100
          : 0;
        const cleanRechNum = invAmt < 0 ? rechNum : Math.max(0, rechNum);
        const rechVal = hasAssignRech ? (Math.abs(cleanRechNum) > 0.004 ? cleanRechNum : "") : undefined;
        const cmVal = (isConfTab && inv.costMonth !== undefined)
          ? (Math.abs(cleanRechNum) > 0.004 ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "")
          : undefined;

        writeCell(tVRow - 1, baseCol, invAmt);
        writeCell(tVRow - 1, baseCol + 1, invRef);
        if (formattedSent) writeCell(tVRow - 1, baseCol + 2, formattedSent);
        writeCell(tVRow - 1, baseCol + 3, days);
        writeCell(tVRow - 1, baseCol + 4, invStatus);
        if (hasAssignRech) writeCell(tVRow - 1, baseCol + 5, rechVal);
        if (cmVal !== undefined && (isConfTab || tSlot !== 3)) writeCell(tVRow - 1, baseCol + 6, cmVal);

        placed.push({
          rowNum: tVRow,
          slotNum: tSlot,
          invoiceNo: inv.invoiceNo || inv.ref || invRef,
          amount: invAmt,
          amt: invAmt,
          sentDate: formattedSent || inv.sentDate || "",
          daysToPay: days,
          status: cleanStatus,
          ...(hasAssignRech ? { ofWhichRechgd: rechVal } : {}),
          ...(cmVal !== undefined ? { costMonth: cmVal } : {}),
          isNewRow: invWasNewRow,
        });
        if (i === 0) {
          firstVRow = tVRow;
          firstVSlot = tSlot;
        }
        lastVRow = tVRow;
        lastVSlot = tSlot;
        currVRow = tVRow;
        currSlot = tSlot + 1;
      }

      if (updateJobRevenue && newJobRevenue !== undefined) {
        const rawReq = parseFloat(String(newJobRevenue ?? "0").replace(/[£$€,\s]/g, "")) || 0;
        const rechargedExp = isConfTab ? (parseFloat(String(valuesGrid?.[1]?.[17] || "0").replace(/[£$€,\s]/g, "")) || 0) : 0;
        const isCreditNotePlacement = invoiceList.some((invItem) => Boolean(invItem?.isCreditNote) || (parseFloat(String(invItem?.amount ?? "0").replace(/[£$€,\s]/g, "")) || 0) < -0.005);
        const { realInvoiced, realFeeInvoiced } = sumRealInvoicesFromGridRows(valuesGrid, group.allRowNums);
        const requestedBillable = reconcileIncreasedJobBillableTarget({ requestedBillable: rawReq, postPlacementRealInvoiced: realInvoiced, postPlacementRealFeeInvoiced: realFeeInvoiced, rechargedExpenses: rechargedExp, isVariableRetainer: isConfTab && isVariableRetainerRow(valuesGrid[1]), isFixedRetainer: isConfTab && isFixedScheduleRetainer(valuesGrid[1]), isCreditNotePlacement });
        writeCell(1, 32, (effectiveRevenue = Math.max(0, Math.round((requestedBillable - rechargedExp) * 100) / 100)));
      }

      const hasExtRevLink = Boolean(job?.extra_fields?._externalLinks?.revenue?.spreadsheetId);
      const shouldUnlinkExternalRevenue = Boolean(
        updateJobRevenue && (unlinkExternalRevenue || (isConfTab && isVariableRetainerRow(valuesGrid[1]) && hasExtRevLink))
      );

      let varRetUpdatedRev = undefined;
      if (isConfTab && !updateJobRevenue && !keepJobRevenue && !hasExtRevLink && isVariableRetainerRow(valuesGrid[1])) {
        const { realFeeInvoiced, realInvCount } = sumRealInvoicesFromGridRows(valuesGrid, group.allRowNums, { includeDrafts: true });
        const realFeeTotal = Math.max(0, realFeeInvoiced);
        if (realInvCount > 0) {
          const isJC = isJobCostingStyle({ headers: headerRow });
          const existingF = String(formulasGrid[1]?.[32] ?? "").trim();
          const hasProtectedCustomFormula =
            existingF.startsWith("=") &&
            !isOverridableJobCostingDefaultFormula_(isConfTab ? "Confirmed" : "Pipeline", 32, existingF, isJC);
          if (!hasProtectedCustomFormula) {
            varRetUpdatedRev = realFeeTotal;
            effectiveRevenue = realFeeTotal;
            writeCell(1, 32, realFeeTotal);
          }
        }
      }

      return {
        placed,
        firstNewVRow,
        firstVRow,
        firstVSlot,
        lastVRow,
        lastVSlot,
        effectiveRevenue,
        effectiveRecharged,
        varRetUpdatedRev,
        unlinkExternalRevenue: shouldUnlinkExternalRevenue,
        effectiveBudgetOrRevenue: { invoice: effectiveRevenue },
      };
    },
  });

  if (!reconcRes?.handled) return { handled: false };

  const m = reconcRes.mutRes || {};
  const realParentRow = parseValidSheetRow_(reconcRes.job.sheet_row_num);
  const rowDelta = realParentRow !== null ? realParentRow - 2 : 0;
  const invRelocs = reconcRes.normRes?.relocations || [];
  const remapCoord = (vR, vS) => {
    const rel = invRelocs.find((r) => !r.isEmpty && r.fromRow === vR && r.fromSlot === vS);
    return rel ? { vRow: rel.toRow, vSlot: rel.toSlot } : { vRow: vR, vSlot: vS };
  };
  const remappedFirst = remapCoord(m.firstVRow || m.lastVRow || 2, m.firstVSlot || m.lastVSlot || 1);
  const remappedPlaced = (m.placed || []).map((p) => {
    const next = remapCoord(p.rowNum, p.slotNum);
    return {
      ...p,
      rowNum: realParentRow !== null ? next.vRow + rowDelta : null,
      slotNum: next.vSlot,
    };
  });
  const firstNewRowNum = m.firstNewVRow && realParentRow !== null ? m.firstNewVRow + rowDelta : null;
  const targetRowNum = realParentRow !== null ? remappedFirst.vRow + rowDelta : null;
  const { placeholderAdjustment, normalizedSlots } = remapNormResForResponse_(reconcRes.normRes, realParentRow || 2, 2);

  return {
    handled: true,
    success: true,
    jobUuid: reconcRes.job.id,
    newRowNum: createNewRow ? (firstNewRowNum ?? targetRowNum) : firstNewRowNum,
    targetRowNum,
    targetSlotNum: remappedFirst.vSlot || 1,
    placed: remappedPlaced,
    placeholderAdjustment,
    normalizedSlots,
    updatedRevenue: (updateJobRevenue || m.varRetUpdatedRev !== undefined) ? m.effectiveRevenue : undefined,
    updatedRechargedExpenses: updateJobRecharged ? m.effectiveRecharged : undefined,
    unlinkedExternalRevenue: Boolean(m.unlinkExternalRevenue),
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    endClient: reconcRes.job.customer_name || "",
    jobName: reconcRes.job.job_name || "",
    didInvalidateCache: Boolean(reconcRes?.didInvalidateCache),
  };
}

function formatCatalogExpenseDescription_(exp) {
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
      if (!vendor || rawDesc.toLowerCase() !== vendor.toLowerCase()) description = rawDesc;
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
}

export async function assignExpenseToJobDirect({
  clientSheetId,
  clientName = "",
  masterSheetId = "",
  rowNum,
  slotNum,
  expense = null,
  expenses = null,
  createNewRow = false,
  jobClient = "",
  jobName = "",
  jobUuid = null,
  expenseUuid = null,
  jobBudget = undefined,
  fromTriage = false,
  replacePlaceholderSlot = null,
}) {
  const expenseList = Array.isArray(expenses) && expenses.length > 0 ? expenses : (expense ? [expense] : []);
  if (expenseList.length === 0) return { handled: false };

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const resolved = await resolveJobAndSlotDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    jobUuid,
    itemUuid: expenseUuid,
    entityTable: "pulse_job_expenses",
    rowNum,
    slotNum,
    jobClient,
    jobName,
    allowFallbackByNames: true,
  });
  const { job } = resolved;
  if (!job?.id) {
    if (sbCtx.gridStorageRetired) {
      throw Object.assign(new Error("Target job could not be found. Please refresh and try again."), { statusCode: 404 });
    }
    return { handled: false };
  }

  const effectiveTab = job.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
  const tolerRes = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const { resolveLiveExpenseSlot_, isAutoExpensePlaceholderId_ } = await import("./workspaces.js");

  const batchExpParentRow = parseValidSheetRow_(job.sheet_row_num);
  const batchExpOffset = resolved.existingSlot ? Number(resolved.existingSlot.row_offset || 0) : (batchExpParentRow !== null && resolved.parsedRow >= batchExpParentRow ? resolved.parsedRow - batchExpParentRow : 0);
  const reqStartSlot = resolved.parsedSlot >= 1 && resolved.parsedSlot <= 3 ? resolved.parsedSlot : 1;

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: effectiveTab,
    job,
    normalizeKind: "expense",
    extraChildRows: createNewRow ? 1 : 0,
    tolerances: tolerRes,
    repackSlots: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, headerRow, writeCell, appendVirtualChildRow }) => {
      let firstNewVRow = createNewRow ? group.lastRowNum : null;
      let currVRow = createNewRow
        ? group.lastRowNum
        : Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, batchExpOffset)));
      let currSlot = createNewRow ? 1 : reqStartSlot;

      const placed = [];
      let lastVRow = currVRow;
      let lastVSlot = currSlot;

      for (let i = 0; i < expenseList.length; i++) {
        const exp = expenseList[i];
        let tVRow = currVRow;
        let tSlot = currSlot;

        if (createNewRow && currSlot > 3) {
          tVRow = appendVirtualChildRow();
          tSlot = 1;
          if (firstNewVRow === null) firstNewVRow = tVRow;
        } else if (!createNewRow) {
          const liveResolved = await resolveLiveExpenseSlot_(
            null,
            sbCtx.clientSheetId || "",
            effectiveTab,
            group.allRowNums,
            currVRow,
            currSlot,
            exp,
            {
              preferRequestedIfValid: Boolean((!fromTriage || replacePlaceholderSlot) && expenseList.length === 1),
              allowReplaceBlankStatusRequestedSlot: Boolean(replacePlaceholderSlot?.allowReplaceBlankStatusRef),
              cachedAllRows: valuesGrid,
              jobClient: jobClient || job.customer_name || "",
              jobName: jobName || job.job_name || "",
              inMemoryOnly: true,
            }
          ).catch(() => null);

          if (liveResolved?.rowNum && liveResolved?.slotNum) {
            while (liveResolved.rowNum >= 2 && !group.allRowNums.includes(liveResolved.rowNum)) {
              const prevLen = group.allRowNums.length;
              appendVirtualChildRow();
              if (group.allRowNums.length === prevLen) break;
            }
            tVRow = liveResolved.rowNum;
            tSlot = liveResolved.slotNum;
            if (liveResolved.createdNewRow && firstNewVRow === null) firstNewVRow = tVRow;
          } else {
            const isMultiRowFixedRetExp = isFixedScheduleRetainer(valuesGrid[1]) && !isVariableRetainerRow(valuesGrid[1]) && group.allRowNums.length > 1;
            const foundFree = resolveExpenseFreeSlotSkippingParent(group, valuesGrid, isMultiRowFixedRetExp);
            if (foundFree) { tVRow = foundFree.rowNum; tSlot = foundFree.slotNum; }
            else { tVRow = appendVirtualChildRow(); tSlot = 1; if (firstNewVRow === null) firstNewVRow = tVRow; }
          }
        }

        const baseCol = tSlot === 1 ? 75 : tSlot === 2 ? 82 : 89;
        const formattedDate = exp.date ? (toSheetDateFormat(exp.date) || exp.date) : "";
        const desc = formatCatalogExpenseDescription_(exp);
        const days = parseInt(exp.daysToPay, 10) || 30;
        const amt = parseFloat(String(exp.amount ?? "0").replace(/[£$€,\s]/g, "")) || 0;
        const explicitVat = String(exp.vatYesNo ?? exp.vat ?? "").trim().toLowerCase();
        const vatAmountRaw = parseFloat(String(exp.vatAmount ?? "0").replace(/[£$€,\s]/g, "")) || 0;
        const vatYesNo = explicitVat === "yes" ? "Yes" : explicitVat === "no" ? "No" : (Math.abs(vatAmountRaw) > 0.005 ? "Yes" : "No");
        const rawExpStatus = String(exp.status || "").trim();
        const cleanExpStatus = rawExpStatus.toLowerCase() === "placeholder"
          ? ""
          : (rawExpStatus ? canonicalizeExpenseStatus(rawExpStatus) : "");
        const st = sanitizeFormulaInput(cleanExpStatus);
        const txId = sanitizeFormulaInput(exp.appId || "");
        const vals = [sanitizeFormulaInput(desc), amt, sanitizeFormulaInput(vatYesNo), formattedDate, days, st, txId];

        for (let k = 0; k < 7; k++) {
          writeCell(tVRow - 1, baseCol + k, vals[k]);
        }

        placed.push({
          rowNum: tVRow,
          slotNum: tSlot,
          description: desc,
          amount: amt,
          amt,
          vat: vatYesNo,
          date: formattedDate,
          status: st,
          transactionId: txId,
          appId: exp.appId || txId,
        });
        lastVRow = tVRow;
        lastVSlot = tSlot;
        currVRow = tVRow;
        currSlot = tSlot + 1;
      }

      let varRetAutoBumpedDc = null;
      if (effectiveTab === "Confirmed" && isVariableRetainerRow(valuesGrid[1])) {
        const bump = computeVarRetainerDcAutoBump({ allRowNums: group.allRowNums, valuesGrid, formulasGrid, headerRow, isJC: isJobCostingStyle({ headers: headerRow }), isDraftExpenseFn: isDraftExpense, isAutoExpensePhFn: isAutoExpensePlaceholderId_, isPlaceholderExpenseFn: isPlaceholderExpense, computeJcContractorFn: computeJobCostingContractorFromBills });
        if (bump) {
          varRetAutoBumpedDc = bump.value;
          writeCell(1, bump.dcCol, bump.value);
          if (bump.syncCol33 !== null) valuesGrid[1][33] = bump.syncCol33;
        }
      }

      return {
        placed,
        firstNewVRow,
        lastVRow,
        lastVSlot,
        varRetAutoBumpedDc,
        effectiveBudgetOrRevenue: {
          expense: varRetAutoBumpedDc !== null ? varRetAutoBumpedDc : jobBudget,
        },
      };
    },
  });

  if (!reconcRes?.handled) return { handled: false };

  const m = reconcRes.mutRes || {};
  const realParentRow = parseValidSheetRow_(reconcRes.job.sheet_row_num);
  const rowDelta = realParentRow !== null ? realParentRow - 2 : 0;
  const expRelocs = reconcRes.normRes?.relocations || [];
  const remapExpCoord = (vR, vS) => {
    const rel = expRelocs.find((r) => !r.isEmpty && r.fromRow === vR && r.fromSlot === vS);
    return rel ? { vRow: rel.toRow, vSlot: rel.toSlot } : { vRow: vR, vSlot: vS };
  };
  const remappedPlaced = (m.placed || []).map((p) => {
    const next = remapExpCoord(p.rowNum, p.slotNum);
    return {
      ...p,
      rowNum: realParentRow !== null ? next.vRow + rowDelta : null,
      slotNum: next.vSlot,
    };
  });
  const remappedLast = remapExpCoord(m.lastVRow || 2, m.lastVSlot || 1);
  const firstNewRowNum = m.firstNewVRow && realParentRow !== null ? m.firstNewVRow + rowDelta : null;
  const targetRowNum = realParentRow !== null ? remappedLast.vRow + rowDelta : null;
  const { placeholderAdjustment, normalizedSlots } = remapNormResForResponse_(reconcRes.normRes, realParentRow || 2, 2);

  return {
    handled: true,
    success: true,
    jobUuid: reconcRes.job.id,
    targetRowNum,
    targetSlotNum: remappedLast.vSlot || 1,
    firstNewRowNum,
    placed: remappedPlaced,
    placeholderAdjustment,
    normalizedSlots,
    ...(m.varRetAutoBumpedDc !== null && m.varRetAutoBumpedDc !== undefined ? { updatedDirectCosts: m.varRetAutoBumpedDc } : {}),
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    endClient: reconcRes.job.customer_name || "",
    jobName: reconcRes.job.job_name || "",
    didInvalidateCache: Boolean(reconcRes?.didInvalidateCache),
  };
}

export async function moveInvoiceToJobDirect({
  clientSheetId,
  clientName = "",
  masterSheetId = "",
  tabName = "Confirmed",
  sourceRowNum,
  sourceSlotNum,
  sourceJobClient = "",
  sourceJobName = "",
  targetJobClient = "",
  targetJobName = "",
  targetRowNum,
  targetRowOffset = null,
  targetSlotNum,
  createNewRow = false,
  updateTargetRevenue = false,
  newTargetRevenue = undefined,
  invoice,
  sourceJobUuid = null,
  sourceInvoiceUuid = null,
  targetJobUuid = null,
  targetInvoiceUuid = null,
}) {
  if (!invoice) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;
  return await withDeferredClientCommit(sbCtx, async () => {
  const supabase = getSupabaseAdmin();
  const initialTab = tabName === "Pipeline" ? "Pipeline" : "Confirmed";

  const [srcResolved, tgtResolved] = await Promise.all([
    resolveJobAndSlotDirect_({
      sbCtx,
      supabase,
      tabName: initialTab,
      jobUuid: sourceJobUuid,
      itemUuid: sourceInvoiceUuid,
      entityTable: "pulse_job_invoices",
      rowNum: sourceRowNum,
      slotNum: sourceSlotNum,
      jobClient: normalizeEditableClientName(sourceJobClient),
      jobName: sourceJobName,
      allowFallbackByNames: true,
    }),
    resolveJobAndSlotDirect_({
      sbCtx,
      supabase,
      tabName: initialTab,
      jobUuid: targetJobUuid,
      itemUuid: targetInvoiceUuid,
      entityTable: "pulse_job_invoices",
      rowNum: targetRowNum,
      slotNum: targetSlotNum,
      jobClient: normalizeEditableClientName(targetJobClient),
      jobName: targetJobName,
      allowFallbackByNames: true,
    }),
  ]);

  if (!srcResolved.job?.id || !tgtResolved.job?.id) return { handled: false };

  const effectiveTab = srcResolved.effectiveTab === "Pipeline" ? "Pipeline" : "Confirmed";
  const isConfTab = effectiveTab === "Confirmed";
  const tolerRes = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const [{ buildRetainerChildPlaceholderSlot }, { resolveLiveInvoiceSlot_ }] = await Promise.all([
    import("./retainers.js"),
    import("./workspaces.js"),
  ]);

  const srcParentRow = parseValidSheetRow_(srcResolved.job.sheet_row_num);
  const srcOffset = srcResolved.existingSlot ? Number(srcResolved.existingSlot.row_offset || 0) : (srcParentRow !== null && srcResolved.parsedRow >= srcParentRow ? srcResolved.parsedRow - srcParentRow : 0);
  const tgtParentRow = parseValidSheetRow_(tgtResolved.job.sheet_row_num);
  const parsedExplicitTgtOffset =
    targetRowOffset !== null && targetRowOffset !== undefined && targetRowOffset !== ""
      ? parseInt(String(targetRowOffset), 10)
      : NaN;
  const tgtOffset = Number.isInteger(parsedExplicitTgtOffset) && parsedExplicitTgtOffset >= 0
    ? parsedExplicitTgtOffset
    : (tgtResolved.existingSlot
      ? Number(tgtResolved.existingSlot.row_offset || 0)
      : (tgtParentRow !== null && tgtResolved.parsedRow >= tgtParentRow ? tgtResolved.parsedRow - tgtParentRow : 0));
  const srcSlotNum = srcResolved.parsedSlot >= 1 && srcResolved.parsedSlot <= 3 ? srcResolved.parsedSlot : 1;
  const sBaseCol = srcSlotNum === 1 ? 41 : srcSlotNum === 2 ? 48 : 55;

  const rawDaysToPay = parseInt(String(invoice.daysToPay ?? ""), 10);
  const daysToPay =
    invoice.daysToPay !== "" &&
    invoice.daysToPay !== null &&
    invoice.daysToPay !== undefined &&
    Number.isFinite(rawDaysToPay) &&
    rawDaysToPay >= 0
      ? rawDaysToPay
      : 30;
  const invAmt = parseFloat(invoice.amount) || 0;
  const invRef = stripSheetTextEscape(invoice.invoiceNo || invoice.ref || "");
  const invStatus = sanitizeFormulaInput(invoice.status ? canonicalizeInvoiceStatus(invoice.status) : "Sent");
  const formattedSentDate = invoice.sentDate ? (toSheetDateFormat(invoice.sentDate) || invoice.sentDate) : "";

  const isSameJobMove = srcResolved.job.id === tgtResolved.job.id;
  const beforeInvSrcBooking = !isSameJobMove && isConfTab ? await captureConfirmedJobBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, job: srcResolved.job, tabName: effectiveTab }) : null;
  const beforeInvTgtBooking = isConfTab ? await captureConfirmedJobBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, job: tgtResolved.job, tabName: effectiveTab }) : null;

  if (isSameJobMove) {
    const reconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: effectiveTab,
      job: srcResolved.job,
      normalizeKind: "invoice",
      extraChildRows: createNewRow ? 1 : 0,
      tolerances: tolerRes,
      repackSlots: true,
      mutateProjectedGridFn: async ({ group, valuesGrid, notesGrid, headerRow, writeCell }) => {
        const vSrcRow = Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, srcOffset)));
        const srcRowBefore = [...(valuesGrid[vSrcRow - 1] || [])];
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

        const vTgtRow = createNewRow
          ? group.lastRowNum
          : Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, tgtOffset)));
        const vTgtSlot = createNewRow ? 1 : (tgtResolved.parsedSlot >= 1 && tgtResolved.parsedSlot <= 3 ? tgtResolved.parsedSlot : 1);
        const tBaseCol = vTgtSlot === 1 ? 41 : vTgtSlot === 2 ? 48 : 55;

        // Capture source notes, clear source slot & notes, then write destination slot
        const clearLen = isConfTab || srcSlotNum !== 3 ? 7 : 5;
        const capturedSrcNotes = [];
        for (let k = 0; k < clearLen; k++) {
          capturedSrcNotes.push(notesGrid?.[`${vSrcRow - 1}:${sBaseCol + k}`] || "");
        }
        let notesChanged = clearSlotNotesInVirtualGrid_(notesGrid, vSrcRow - 1, sBaseCol, clearLen);
        for (let k = 0; k < clearLen; k++) writeCell(vSrcRow - 1, sBaseCol + k, "");

        const tgtWriteVals = isConfTab || vTgtSlot !== 3
          ? [invAmt, invRef, formattedSentDate, daysToPay, invStatus, movedRechVal, movedCostMonth]
          : [invAmt, invRef, formattedSentDate, daysToPay, invStatus];
        for (let k = 0; k < tgtWriteVals.length; k++) {
          writeCell(vTgtRow - 1, tBaseCol + k, tgtWriteVals[k]);
          if (notesGrid) {
            const dstKey = `${vTgtRow - 1}:${tBaseCol + k}`;
            if (capturedSrcNotes[k]) {
              notesGrid[dstKey] = capturedSrcNotes[k];
              notesChanged = true;
            } else if (Object.prototype.hasOwnProperty.call(notesGrid, dstKey)) {
              delete notesGrid[dstKey];
              notesChanged = true;
            }
          }
        }

        let effectiveTargetRevenue = undefined;
        if (updateTargetRevenue && newTargetRevenue !== undefined) {
          const reqBill = parseFloat(newTargetRevenue) || 0;
          const rechExp = isConfTab ? (parseFloat(String(valuesGrid[1]?.[17] || "0").replace(/[£$€,\s]/g, "")) || 0) : 0;
          const { realInvoiced, realFeeInvoiced } = sumRealInvoicesFromGridRows(valuesGrid, group.allRowNums);
          const recBill = reconcileIncreasedJobBillableTarget({ requestedBillable: reqBill, postPlacementRealInvoiced: realInvoiced, postPlacementRealFeeInvoiced: realFeeInvoiced, rechargedExpenses: rechExp, isVariableRetainer: isConfTab && isVariableRetainerRow(valuesGrid[1]), isFixedRetainer: isConfTab && isFixedScheduleRetainer(valuesGrid[1]), isCreditNotePlacement: invAmt < -0.005 });
          writeCell(1, 32, (effectiveTargetRevenue = Math.max(0, Math.round((recBill - rechExp) * 100) / 100)));
        }

        let restoredSourceSlot = null;
        if (isConfTab && vTgtRow !== vSrcRow && vSrcRow !== 2) {
          const parentRow = valuesGrid[1] || [];
          const srcAfter = valuesGrid[vSrcRow - 1] || [];
          const stillHasInv = [41, 48, 55].some((col) => {
            const a = parseFloat(String(srcAfter[col] ?? "0").replace(/[£$€,\s]/g, "")) || 0;
            const rf = String(srcAfter[col + 1] ?? "").trim();
            const snt = String(srcAfter[col + 2] ?? "").trim();
            const st = String(srcAfter[col + 4] ?? "").trim();
            return a > 0 || rf !== "" || snt !== "" || st !== "";
          });
          if (isFixedScheduleRetainer(parentRow) && !stillHasInv) {
            const retChildRows = group.allRowNums.filter((rn) => rn !== 2).map((rn) => ({ rowNum: rn, row: valuesGrid[rn - 1] || [] }));
            const restored = buildRetainerChildPlaceholderSlot({
              parentRow,
              childRows: retChildRows,
              targetRowNum: vSrcRow,
              deletedRowSnapshot: srcRowBefore,
              tolerance: tolerRes,
            });
            if (restored) {
              restoredSourceSlot = { rowNum: vSrcRow, ...restored.slot };
              for (let k = 0; k < restored.values.length; k++) writeCell(vSrcRow - 1, 41 + k, restored.values[k]);
            }
          }
        }

        return {
          vTgtRow,
          vTgtSlot,
          effectiveTargetRevenue,
          restoredSourceSlot,
          notesChanged,
          effectiveBudgetOrRevenue: { invoice: effectiveTargetRevenue },
        };
      },
    });

    if (!reconcRes?.handled) return { handled: false };
    await reconcileConfirmedJobBookingsAfterSafe({ supabase, sbCtx, jobId: reconcRes.job.id, captured: beforeInvTgtBooking });
    const m = reconcRes.mutRes || {};
    const realParent = parseValidSheetRow_(reconcRes.job.sheet_row_num);
    const rowDelta = realParent !== null ? realParent - 2 : 0;
    const { placeholderAdjustment, normalizedSlots } = remapNormResForResponse_(reconcRes.normRes, realParent || 2, 2);
    return {
      handled: true,
      success: true,
      targetRowNum: realParent !== null ? Number(m.vTgtRow) + rowDelta : null,
      targetSlotNum: m.vTgtSlot,
      isNewRow: Boolean(createNewRow),
      restoredSourceSlot: m.restoredSourceSlot
        ? { ...m.restoredSourceSlot, rowNum: realParent !== null ? Number(m.restoredSourceSlot.rowNum) + rowDelta : null }
        : null,
      sourcePlaceholderAdjustment: placeholderAdjustment,
      targetPlaceholderAdjustment: placeholderAdjustment,
      sourceNormalizedSlots: normalizedSlots,
      targetNormalizedSlots: normalizedSlots,
      updatedTargetRevenue: updateTargetRevenue ? m.effectiveTargetRevenue : undefined,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      targetJobName: reconcRes.job.job_name || "",
      sourceJobName: reconcRes.job.job_name || "",
    };
  }

  // Cross-job move: extract source recharged metadata first, write target FIRST, then clear source, then single commit
  const { data: srcInvsBefore } = await supabase
    .from("pulse_job_invoices")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", srcResolved.job.id);
  const _unusedCrossJobSrcOffset = srcOffset;
  const matchedSrcInv = (srcInvsBefore || []).find((i) => Number(i.row_offset) === srcOffset && Number(i.slot_index) === srcSlotNum - 1);
  const rawMovedRech = isConfTab
    ? (invoice.ofWhichRechgd !== undefined ? invoice.ofWhichRechgd : (matchedSrcInv?.of_which_recharged ?? ""))
    : "";
  const movedRechNum = isConfTab
    ? Math.round((parseFloat(String(rawMovedRech || "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100
    : 0;
  const movedRechVal = movedRechNum > 0 ? movedRechNum : "";
  const movedCostMonth = (isConfTab && movedRechNum > 0)
    ? sanitizeFormulaInput(String(invoice.costMonth !== undefined ? invoice.costMonth : (matchedSrcInv?.cost_month ?? "")).trim())
    : "";

  const tgtReconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: effectiveTab,
    job: tgtResolved.job,
    normalizeKind: "invoice",
    extraChildRows: createNewRow ? 1 : 0,
    tolerances: tolerRes,
    repackSlots: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, notesGrid, headerRow, writeCell, appendVirtualChildRow }) => {
      let vTgtRow = createNewRow ? group.lastRowNum : Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, tgtOffset)));
      let vTgtSlot = createNewRow ? 1 : (tgtResolved.parsedSlot >= 1 && tgtResolved.parsedSlot <= 3 ? tgtResolved.parsedSlot : 1);
      if (!createNewRow) {
        const liveResolved = await resolveLiveInvoiceSlot_(null, sbCtx.clientSheetId || "", effectiveTab, group.allRowNums, vTgtRow, vTgtSlot, { invoiceNo: invRef, amount: invAmt, sentDate: formattedSentDate, status: invStatus }, { preferRequestedIfValid: true, cachedAllRows: valuesGrid, inMemoryOnly: true }).catch(() => null);
        if (liveResolved?.rowNum && liveResolved?.slotNum) {
          while (liveResolved.rowNum >= 2 && !group.allRowNums.includes(liveResolved.rowNum)) { const prevLen = group.allRowNums.length; appendVirtualChildRow(); if (group.allRowNums.length === prevLen) break; }
          vTgtRow = liveResolved.rowNum;
          vTgtSlot = liveResolved.slotNum;
        }
      }
      const tBaseCol = vTgtSlot === 1 ? 41 : vTgtSlot === 2 ? 48 : 55;
      const tgtWriteVals = isConfTab || vTgtSlot !== 3
        ? [invAmt, invRef, formattedSentDate, daysToPay, invStatus, movedRechVal, movedCostMonth]
        : [invAmt, invRef, formattedSentDate, daysToPay, invStatus];
      let notesChanged = false;
      const srcSlotNotes = matchedSrcInv?.cell_notes && typeof matchedSrcInv.cell_notes === "object" ? matchedSrcInv.cell_notes : null;
      for (let k = 0; k < tgtWriteVals.length; k++) {
        writeCell(vTgtRow - 1, tBaseCol + k, tgtWriteVals[k]);
        if (srcSlotNotes && srcSlotNotes[String(k)] && notesGrid) {
          notesGrid[`${vTgtRow - 1}:${tBaseCol + k}`] = srcSlotNotes[String(k)];
          notesChanged = true;
        }
      }
      if (isConfTab && movedRechNum > 0) {
        const postMoveRech = sumNonAutoSlotRechargedFromGridRows(valuesGrid, group.allRowNums);
        const curRech = parseFloat(String(valuesGrid[1]?.[17] || "0").replace(/[£$€,\s]/g, "")) || 0;
        if (postMoveRech > curRech + 0.01) writeCell(1, 17, postMoveRech);
      }
      let effectiveTargetRevenue = undefined;
      if (updateTargetRevenue && newTargetRevenue !== undefined) {
        const reqBill = parseFloat(newTargetRevenue) || 0;
        const rechExp = isConfTab ? (parseFloat(String(valuesGrid[1]?.[17] || "0").replace(/[£$€,\s]/g, "")) || 0) : 0;
        const { realInvoiced, realFeeInvoiced } = sumRealInvoicesFromGridRows(valuesGrid, group.allRowNums);
        const recBill = reconcileIncreasedJobBillableTarget({ requestedBillable: reqBill, postPlacementRealInvoiced: realInvoiced, postPlacementRealFeeInvoiced: realFeeInvoiced, rechargedExpenses: rechExp, isVariableRetainer: isConfTab && isVariableRetainerRow(valuesGrid[1]), isFixedRetainer: isConfTab && isFixedScheduleRetainer(valuesGrid[1]), isCreditNotePlacement: invAmt < -0.005 });
        writeCell(1, 32, (effectiveTargetRevenue = Math.max(0, Math.round((recBill - rechExp) * 100) / 100)));
      }

      return {
        vTgtRow,
        vTgtSlot,
        effectiveTargetRevenue,
        notesChanged,
        effectiveBudgetOrRevenue: { invoice: effectiveTargetRevenue },
      };
    },
  });

  if (!tgtReconcRes?.handled) return { handled: false };
  const movedSrcLineIds = matchedSrcInv ? extractJobInvoiceLineIds(matchedSrcInv) : [];
  if (matchedSrcInv) {
    const mTgt = tgtReconcRes.mutRes || {};
    if (matchedSrcInv.accounting_invoice_id || movedSrcLineIds.length > 0) {
      await applyMovedInvoiceSlotMetadataDirect(
        supabase,
        sbCtx.clientId,
        tgtReconcRes.job.id,
        [{ rowOffset: Math.max(0, Number(mTgt.vTgtRow || 2) - 2), slotIndex: Math.max(0, Number(mTgt.vTgtSlot || 1) - 1), invoiceRef: invRef, accountingInvoiceId: matchedSrcInv.accounting_invoice_id || null, accountingLineIds: movedSrcLineIds }],
        tgtReconcRes.normRes?.relocations || []
      );
    }
    await transferMovedSlotTimingAndTranches({
      supabase,
      clientId: sbCtx.clientId,
      targetJobId: tgtReconcRes.job.id,
      itemType: "invoice",
      movedEntries: [{
        rowOffset: Math.max(0, Number(mTgt.vTgtRow || 2) - 2),
        slotIndex: Math.max(0, Number(mTgt.vTgtSlot || 1) - 1),
        matchKey: invRef,
        meta: snapshotMovedInvoiceTimingMeta(matchedSrcInv),
      }],
      relocations: tgtReconcRes.normRes?.relocations || [],
    });
  }

  const srcReconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: effectiveTab,
    job: srcResolved.job,
    normalizeKind: "invoice",
    tolerances: tolerRes,
    repackSlots: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, notesGrid, writeCell }) => {
      const vSrcRow = Math.max(2, Math.min(group.lastRowNum, 2 + srcOffset));
      const srcRowBefore = [...(valuesGrid[vSrcRow - 1] || [])];
      const clearLen = isConfTab || srcSlotNum !== 3 ? 7 : 5;
      for (let k = 0; k < clearLen; k++) writeCell(vSrcRow - 1, sBaseCol + k, "");
      const notesChanged = clearSlotNotesInVirtualGrid_(notesGrid, vSrcRow - 1, sBaseCol, clearLen);

      let restoredSourceSlot = null;
      if (isConfTab && vSrcRow !== 2) {
        const parentRow = valuesGrid[1] || [];
        const srcAfter = valuesGrid[vSrcRow - 1] || [];
        const stillHasInv = [41, 48, 55].some((col) => {
          const a = parseFloat(String(srcAfter[col] ?? "0").replace(/[£$€,\s]/g, "")) || 0;
          const rf = String(srcAfter[col + 1] ?? "").trim();
          const snt = String(srcAfter[col + 2] ?? "").trim();
          const st = String(srcAfter[col + 4] ?? "").trim();
          return a > 0 || rf !== "" || snt !== "" || st !== "";
        });
        if (String(parentRow[35] ?? "").trim().toLowerCase().includes("retainer") && !stillHasInv) {
          const retChildRows = group.allRowNums.filter((rn) => rn !== 2).map((rn) => ({ rowNum: rn, row: valuesGrid[rn - 1] || [] }));
          const restored = buildRetainerChildPlaceholderSlot({
            parentRow,
            childRows: retChildRows,
            targetRowNum: vSrcRow,
            deletedRowSnapshot: srcRowBefore,
            tolerance: tolerRes,
          });
          if (restored) {
            restoredSourceSlot = { rowNum: vSrcRow, ...restored.slot };
            for (let k = 0; k < restored.values.length; k++) writeCell(vSrcRow - 1, 41 + k, restored.values[k]);
          }
        }
      }
      return { restoredSourceSlot, notesChanged };
    },
  });

  const moveInvCommitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, [effectiveTab], {
    deferComparisonRecompute: true,
    ...(resolveStage2WriteMode_(sbCtx) === "pure_entity" ? { onlyCrossJobFormulas: true, editedJobId: tgtReconcRes.job.id } : {}),
    ...(tgtReconcRes.notesDidChange || srcReconcRes?.notesDidChange ? { notesChangedTabs: [effectiveTab], allowClearAllNotesTabs: [effectiveTab] } : {}),
  });
  await Promise.all([
    reconcileConfirmedJobBookingsAfterSafe({ supabase, sbCtx, jobId: tgtReconcRes.job.id, captured: beforeInvTgtBooking }),
    reconcileConfirmedJobBookingsAfterSafe({ supabase, sbCtx, jobId: srcReconcRes?.job?.id || srcResolved.job.id, captured: beforeInvSrcBooking }),
  ]);

  // Re-fetch post-commit targetJob coordinate in case source repack shifted rows
  const { data: freshTgtJob } = await supabase
    .from("pulse_jobs")
    .select("sheet_row_num, job_name")
    .eq("id", tgtResolved.job.id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  const realTgtParent = parseValidSheetRow_(freshTgtJob?.sheet_row_num) ?? parseValidSheetRow_(tgtReconcRes.job.sheet_row_num);
  const realSrcParent = parseValidSheetRow_(srcReconcRes?.job?.sheet_row_num) ?? parseValidSheetRow_(srcResolved.job.sheet_row_num);

  const tm = tgtReconcRes.mutRes || {};
  const sm = srcReconcRes?.mutRes || {};
  const { placeholderAdjustment: targetPlaceholderAdjustment, normalizedSlots: targetNormalizedSlots } =
    remapNormResForResponse_(tgtReconcRes.normRes, realTgtParent || 2, 2);
  const { placeholderAdjustment: sourcePlaceholderAdjustment, normalizedSlots: sourceNormalizedSlots } =
    remapNormResForResponse_(srcReconcRes?.normRes, realSrcParent || 2, 2);

  return {
    handled: true,
    success: true,
    targetRowNum: realTgtParent !== null ? Number(tm.vTgtRow) + (realTgtParent - 2) : null,
    targetSlotNum: tm.vTgtSlot,
    isNewRow: Boolean(createNewRow),
    restoredSourceSlot: sm.restoredSourceSlot
      ? { ...sm.restoredSourceSlot, rowNum: realSrcParent !== null ? Number(sm.restoredSourceSlot.rowNum) + (realSrcParent - 2) : null }
      : null,
    sourcePlaceholderAdjustment,
    targetPlaceholderAdjustment,
    sourceNormalizedSlots,
    targetNormalizedSlots,
    didInvalidateCache: Boolean(moveInvCommitRes?.didInvalidateCache),
    updatedTargetRevenue: updateTargetRevenue ? tm.effectiveTargetRevenue : undefined,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    targetJobName: freshTgtJob?.job_name || tgtResolved.job.job_name || "",
    sourceJobName: srcResolved.job.job_name || "",
  };
  });
}

export async function moveExpenseToJobDirect({
  clientSheetId,
  clientName = "",
  masterSheetId = "",
  tabName = "Confirmed",
  sourceRowNum,
  sourceSlotNum,
  sourceJobClient = "",
  sourceJobName = "",
  targetJobClient = "",
  targetJobName = "",
  targetRowNum,
  targetSlotNum,
  createNewRow = false,
  updateTargetBudget = false,
  newTargetBudget = undefined,
  moveAllSiblingTranches = false,
  expense,
  sourceJobUuid = null,
  sourceExpenseUuid = null,
  targetJobUuid = null,
  targetExpenseUuid = null,
}) {
  if (!expense) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const initialTab = tabName === "Pipeline" ? "Pipeline" : "Confirmed";

  const [srcResolved, tgtResolved] = await Promise.all([
    resolveJobAndSlotDirect_({
      sbCtx,
      supabase,
      tabName: initialTab,
      jobUuid: sourceJobUuid,
      itemUuid: sourceExpenseUuid,
      entityTable: "pulse_job_expenses",
      rowNum: sourceRowNum,
      slotNum: sourceSlotNum,
      jobClient: normalizeEditableClientName(sourceJobClient),
      jobName: sourceJobName,
      allowFallbackByNames: true,
    }),
    resolveJobAndSlotDirect_({
      sbCtx,
      supabase,
      tabName: initialTab,
      jobUuid: targetJobUuid,
      itemUuid: targetExpenseUuid,
      entityTable: "pulse_job_expenses",
      rowNum: targetRowNum,
      slotNum: targetSlotNum,
      jobClient: normalizeEditableClientName(targetJobClient),
      jobName: targetJobName,
      allowFallbackByNames: true,
    }),
  ]);

  if (!srcResolved.job?.id || !tgtResolved.job?.id) return { handled: false };

  const effectiveTab = srcResolved.effectiveTab === "Pipeline" ? "Pipeline" : "Confirmed";
  const tolerRes = await getToleranceValues(null, sbCtx.masterSheetId || "", {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const { findAvailableSlotInGroup_ } = await import("./accountingCatalogService.js");

  const srcParentRow = parseValidSheetRow_(srcResolved.job.sheet_row_num);
  const srcOffset = srcResolved.existingSlot
    ? Number(srcResolved.existingSlot.row_offset || 0)
    : (srcParentRow !== null && srcResolved.parsedRow >= srcParentRow ? srcResolved.parsedRow - srcParentRow : 0);
  const tgtParentRow = parseValidSheetRow_(tgtResolved.job.sheet_row_num);
  const tgtOffset = tgtResolved.existingSlot
    ? Number(tgtResolved.existingSlot.row_offset || 0)
    : (tgtParentRow !== null && tgtResolved.parsedRow >= tgtParentRow ? tgtResolved.parsedRow - tgtParentRow : 0);
  const srcSlotNum = srcResolved.parsedSlot >= 1 && srcResolved.parsedSlot <= 3 ? srcResolved.parsedSlot : 1;

  const cleanTxId = sanitizeFormulaInput(String(expense.transactionId || expense.appId || "").trim());
  const isRealSynced = Boolean(
    cleanTxId &&
    !isPlaceholderExpense(cleanTxId, expense.description || "", expense.status || "")
  );
  const sanitizedStatus = isRealSynced
    ? sanitizeFormulaInput(canonicalizeExpenseStatus(expense.status || "") || "")
    : (String(expense.status || "").trim().toLowerCase() === "placeholder"
      ? ""
      : sanitizeFormulaInput(canonicalizeExpenseStatus(expense.status || "") || ""));
  const formattedSingleDate = expense.date ? (toSheetDateFormat(expense.date) || expense.date) : "";
  const singleVals = [
    sanitizeFormulaInput(String(expense.description || "").trim()),
    Math.round((parseFloat(String(expense.amount ?? "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100,
    sanitizeFormulaInput(String(expense.vat || "No").trim() || "No"),
    formattedSingleDate,
    parseInt(expense.daysToPay, 10) || 30,
    sanitizedStatus,
    cleanTxId,
  ];

  const writeExpenseSlot = (writeCell, vRow, vSlot, vals) => {
    const bCol = vSlot === 1 ? 75 : vSlot === 2 ? 82 : 89;
    for (let k = 0; k < 7; k++) {
      writeCell(vRow - 1, bCol + k, vals[k]);
    }
  };

  const applyBudgetUpdateIfSafe = (valuesGrid, formulasGrid, headerRow, writeCell, allRowNums = []) => {
    if (!updateTargetBudget || newTargetBudget === undefined) return undefined;
    const isJC = isJobCostingStyle({ headers: headerRow });
    if (isJC) return undefined;
    const rawBudget = Math.max(0, Math.round((parseFloat(String(newTargetBudget).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100);
    const budget = reconcileIncreasedJobDirectCostsTarget({ requestedBudget: rawBudget, postPlacementRealDirectCosts: sumRealExpensesFromGridRows(valuesGrid, allRowNums), isFixedRetainer: isFixedScheduleRetainer(valuesGrid[1]), isJobCosting: isJC });
    if (isVariableRetainerRow(valuesGrid[1]) && String(formulasGrid[1]?.[33] || "").trim().startsWith("=")) return undefined;
    writeCell(1, 33, budget);
    return budget;
  };

  const isSameJobMove = srcResolved.job.id === tgtResolved.job.id;
  const beforeExpSrcBooking = !isSameJobMove && effectiveTab === "Confirmed" ? await captureConfirmedJobBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, job: srcResolved.job, tabName: effectiveTab }) : null;
  const beforeExpTgtBooking = effectiveTab === "Confirmed" ? await captureConfirmedJobBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, job: tgtResolved.job, tabName: effectiveTab }) : null;

  if (isSameJobMove) {
    const reconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: effectiveTab,
      job: srcResolved.job,
      normalizeKind: "expense",
      extraChildRows: createNewRow ? 1 : 0,
      tolerances: tolerRes,
      repackSlots: true,
      mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, notesGrid, headerRow, writeCell }) => {
        const vSrcRow = Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, srcOffset)));
        const vTgtRow = createNewRow
          ? group.lastRowNum
          : Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, tgtOffset)));
        const vTgtSlot = createNewRow ? 1 : (tgtResolved.parsedSlot >= 1 && tgtResolved.parsedSlot <= 3 ? tgtResolved.parsedSlot : 1);

        const sBaseCol = srcSlotNum === 1 ? 75 : srcSlotNum === 2 ? 82 : 89;
        const tBaseCol = vTgtSlot === 1 ? 75 : vTgtSlot === 2 ? 82 : 89;
        const capturedSrcNotes = Array.from({ length: 7 }, (_, k) => notesGrid?.[`${vSrcRow - 1}:${sBaseCol + k}`] || "");
        let notesChanged = clearSlotNotesInVirtualGrid_(notesGrid, vSrcRow - 1, sBaseCol, 7);

        writeExpenseSlot(writeCell, vSrcRow, srcSlotNum, ["", "", "", "", "", "", ""]);
        writeExpenseSlot(writeCell, vTgtRow, vTgtSlot, singleVals);
        if (notesGrid) {
          for (let k = 0; k < 7; k++) {
            const dstKey = `${vTgtRow - 1}:${tBaseCol + k}`;
            if (capturedSrcNotes[k]) {
              notesGrid[dstKey] = capturedSrcNotes[k];
              notesChanged = true;
            } else if (Object.prototype.hasOwnProperty.call(notesGrid, dstKey)) {
              delete notesGrid[dstKey];
              notesChanged = true;
            }
          }
        }

        const effectiveTargetBudget = applyBudgetUpdateIfSafe(valuesGrid, formulasGrid, headerRow, writeCell, group.allRowNums);
        return {
          vTgtRow,
          vTgtSlot,
          effectiveTargetBudget,
          notesChanged,
          effectiveBudgetOrRevenue: { expense: effectiveTargetBudget },
        };
      },
    });

    if (!reconcRes?.handled) return { handled: false };
    await reconcileConfirmedJobBookingsAfterSafe({ supabase, sbCtx, jobId: reconcRes.job.id, captured: beforeExpTgtBooking });
    const m = reconcRes.mutRes || {};
    const realParent = parseValidSheetRow_(reconcRes.job.sheet_row_num) ?? 2;
    const { placeholderAdjustment, normalizedSlots } = remapNormResForResponse_(reconcRes.normRes, realParent, 2);
    return {
      handled: true,
      success: true,
      targetRowNum: Number(m.vTgtRow) + (realParent - 2),
      targetSlotNum: m.vTgtSlot,
      isNewRow: Boolean(createNewRow),
      movedTrancheCount: 1,
      sourcePlaceholderAdjustment: placeholderAdjustment,
      targetPlaceholderAdjustment: placeholderAdjustment,
      sourceNormalizedSlots: normalizedSlots,
      targetNormalizedSlots: normalizedSlots,
      updatedTargetBudget: m.effectiveTargetBudget,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      targetJobName: reconcRes.job.job_name || "",
      sourceJobName: reconcRes.job.job_name || "",
    };
  }

  // Cross-job move: load source job expense rows first
  const { data: srcExpsBefore } = await supabase
    .from("pulse_job_expenses")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", srcResolved.job.id)
    .order("row_offset", { ascending: true })
    .order("slot_index", { ascending: true });

  let preparedPlacements = [];
  if (moveAllSiblingTranches && isRealSynced && Array.isArray(srcExpsBefore) && srcExpsBefore.length > 0) {
    const cleanTxLower = cleanTxId.toLowerCase();
    const matching = srcExpsBefore.filter(
      (e) => !e.is_placeholder && String(e.external_app_id || "").trim().toLowerCase() === cleanTxLower
    );
    if (matching.length > 0) {
      preparedPlacements = matching.map((s) => {
        const dtStr = s.received_date ? (toSheetDateFormat(s.received_date) || s.received_date) : "";
        const dObj = parseSheetDate(s.received_date || "");
        const targetMonthKey = dObj ? `${dObj.getFullYear()}-${String(dObj.getMonth() + 1).padStart(2, "0")}` : "";
        return {
          rowOffset: Number(s.row_offset || 0),
          slotNum: Number(s.slot_index || 0) + 1,
          vals: [
            sanitizeFormulaInput(String(s.description || "").trim()),
            Math.round((parseFloat(s.amount) || 0) * 100) / 100,
            sanitizeFormulaInput(String(s.vat_applicable || "").trim() || "No"),
            dtStr,
            s.days_to_pay || 30,
            sanitizeFormulaInput(canonicalizeExpenseStatus(s.status || "") || ""),
            sanitizeFormulaInput(String(s.external_app_id || "").trim()),
          ],
          targetMonthKey,
          slotNotes: s.cell_notes && typeof s.cell_notes === "object" ? s.cell_notes : null,
          timingMeta: snapshotMovedExpenseTimingMeta(s),
        };
      });
    }
  }
  if (preparedPlacements.length === 0) {
    const matchedSingleSrcExp =
      (srcExpsBefore || []).find((e) => Number(e.row_offset || 0) === srcOffset && Number(e.slot_index || 0) === srcSlotNum - 1) ||
      srcResolved.existingSlot ||
      null;
    const dObj = parseSheetDate(formattedSingleDate);
    const targetMonthKey = dObj ? `${dObj.getFullYear()}-${String(dObj.getMonth() + 1).padStart(2, "0")}` : "";
    preparedPlacements = [{
      rowOffset: srcOffset,
      slotNum: srcSlotNum,
      vals: singleVals,
      targetMonthKey,
      slotNotes: matchedSingleSrcExp?.cell_notes && typeof matchedSingleSrcExp.cell_notes === "object" ? matchedSingleSrcExp.cell_notes : null,
      timingMeta: snapshotMovedExpenseTimingMeta(matchedSingleSrcExp),
    }];
  }

  // Write target FIRST
  const tgtReconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: effectiveTab,
    job: tgtResolved.job,
    normalizeKind: "expense",
    extraChildRows: createNewRow ? 1 : 0,
    tolerances: tolerRes,
    repackSlots: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, notesGrid, headerRow, writeCell, appendVirtualChildRow }) => {
      let firstTgtRow = null;
      let firstTgtSlot = null;
      let notesChanged = false;

      preparedPlacements.forEach((entry, idx) => {
        let vTgtRow = null;
        let vTgtSlot = null;

        if (idx === 0 && preparedPlacements.length === 1 && !createNewRow && tgtResolved.parsedSlot >= 1 && tgtResolved.parsedSlot <= 3) {
          const candidateRow = Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, tgtOffset)));
          const disallowedRetainerParent = isFixedScheduleRetainer(valuesGrid[1]) && group.allRowNums.length > 1 && (candidateRow === 2 || tgtResolved.parsedSlot !== 1);
          const bCol = tgtResolved.parsedSlot === 1 ? 75 : tgtResolved.parsedSlot === 2 ? 82 : 89;
          const curArr = valuesGrid[candidateRow - 1] || [];
          const curReal = Boolean(String(curArr[bCol + 6] ?? "").trim() && !isPlaceholderExpense(String(curArr[bCol + 6] ?? "").trim(), String(curArr[bCol] ?? "").trim(), String(curArr[bCol + 5] ?? "").trim()));
          if (!disallowedRetainerParent && !curReal) { vTgtRow = candidateRow; vTgtSlot = tgtResolved.parsedSlot; }
        } else if (idx === 0 && createNewRow) {
          vTgtRow = group.lastRowNum;
          vTgtSlot = 1;
        }

        if (!vTgtRow || !vTgtSlot) {
          const slotMatch = findAvailableSlotInGroup_(group, "directCost", entry.targetMonthKey);
          vTgtRow = slotMatch ? slotMatch.rowNum : appendVirtualChildRow();
          vTgtSlot = slotMatch ? slotMatch.slotNum : 1;
        }

        writeExpenseSlot(writeCell, vTgtRow, vTgtSlot, entry.vals);
        if (entry.slotNotes && notesGrid) {
          const tBaseCol = vTgtSlot === 1 ? 75 : vTgtSlot === 2 ? 82 : 89;
          for (let k = 0; k < 7; k++) {
            if (entry.slotNotes[String(k)]) {
              notesGrid[`${vTgtRow - 1}:${tBaseCol + k}`] = entry.slotNotes[String(k)];
              notesChanged = true;
            }
          }
        }
        if (idx === 0) {
          firstTgtRow = vTgtRow;
          firstTgtSlot = vTgtSlot;
        }
        entry.destRowOffset = Math.max(0, vTgtRow - 2);
        entry.destSlotIndex = Math.max(0, vTgtSlot - 1);
      });

      const effectiveTargetBudget = applyBudgetUpdateIfSafe(valuesGrid, formulasGrid, headerRow, writeCell);
      return {
        vTgtRow: firstTgtRow || 2,
        vTgtSlot: firstTgtSlot || 1,
        effectiveTargetBudget,
        notesChanged,
        effectiveBudgetOrRevenue: { expense: effectiveTargetBudget },
      };
    },
  });

  if (!tgtReconcRes?.handled) return { handled: false };

  await transferMovedSlotTimingAndTranches({
    supabase,
    clientId: sbCtx.clientId,
    targetJobId: tgtReconcRes.job.id,
    itemType: "directCost",
    movedEntries: preparedPlacements.map((p) => ({
      rowOffset: p.destRowOffset ?? 0,
      slotIndex: p.destSlotIndex ?? 0,
      matchKey: p.vals?.[6] || cleanTxId,
      meta: p.timingMeta,
    })),
    relocations: tgtReconcRes.normRes?.relocations || [],
  });

  // Clear source SECOND
  const srcReconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: effectiveTab,
    job: srcResolved.job,
    normalizeKind: "expense",
    tolerances: tolerRes,
    repackSlots: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ group, notesGrid, writeCell }) => {
      let notesChanged = false;
      for (const entry of preparedPlacements) {
        const vSrcRow = Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, entry.rowOffset)));
        const sBaseCol = entry.slotNum === 1 ? 75 : entry.slotNum === 2 ? 82 : 89;
        writeExpenseSlot(writeCell, vSrcRow, entry.slotNum, ["", "", "", "", "", "", ""]);
        if (clearSlotNotesInVirtualGrid_(notesGrid, vSrcRow - 1, sBaseCol, 7)) {
          notesChanged = true;
        }
      }
      return { notesChanged };
    },
  });

  const moveExpCommitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, [effectiveTab], {
    deferComparisonRecompute: true,
    ...(resolveStage2WriteMode_(sbCtx) === "pure_entity" ? { onlyCrossJobFormulas: true, editedJobId: tgtReconcRes.job.id } : {}),
    ...(tgtReconcRes.notesDidChange || srcReconcRes?.notesDidChange ? { notesChangedTabs: [effectiveTab], allowClearAllNotesTabs: [effectiveTab] } : {}),
  });
  await Promise.all([
    reconcileConfirmedJobBookingsAfterSafe({ supabase, sbCtx, jobId: tgtReconcRes.job.id, captured: beforeExpTgtBooking }),
    reconcileConfirmedJobBookingsAfterSafe({ supabase, sbCtx, jobId: srcReconcRes?.job?.id || srcResolved.job.id, captured: beforeExpSrcBooking }),
  ]);

  const { data: freshTgtJob } = await supabase
    .from("pulse_jobs")
    .select("sheet_row_num, job_name")
    .eq("id", tgtResolved.job.id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  const realTgtParent = parseValidSheetRow_(freshTgtJob?.sheet_row_num ?? tgtReconcRes.job.sheet_row_num) ?? 2;
  const realSrcParent = parseValidSheetRow_(srcReconcRes?.job?.sheet_row_num ?? srcResolved.job.sheet_row_num) ?? 2;

  const tm = tgtReconcRes.mutRes || {};
  const { placeholderAdjustment: targetPlaceholderAdjustment, normalizedSlots: targetNormalizedSlots } =
    remapNormResForResponse_(tgtReconcRes.normRes, realTgtParent, 2);
  const { placeholderAdjustment: sourcePlaceholderAdjustment, normalizedSlots: sourceNormalizedSlots } =
    remapNormResForResponse_(srcReconcRes?.normRes, realSrcParent, 2);

  return {
    handled: true,
    success: true,
    targetRowNum: Number(tm.vTgtRow) + (realTgtParent - 2),
    targetSlotNum: tm.vTgtSlot,
    isNewRow: Boolean(createNewRow),
    movedTrancheCount: preparedPlacements.length,
    sourcePlaceholderAdjustment,
    targetPlaceholderAdjustment,
    sourceNormalizedSlots,
    targetNormalizedSlots,
    updatedTargetBudget: tm.effectiveTargetBudget,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    targetJobName: freshTgtJob?.job_name || tgtResolved.job.job_name || "",
    sourceJobName: srcResolved.job.job_name || "",
    didInvalidateCache: Boolean(moveExpCommitRes?.didInvalidateCache),
  };
}

export async function createJobFromInvoiceDirect({
  clientSheetId,
  clientName = "",
  masterSheetId = "",
  jobName = "",
  projectCode = "",
  revenue,
  directCosts,
  vatYesNo,
  projectType = "Project",
  startDate,
  endDate,
  daysToPay,
  rechargedExpenses,
  invoice,
  skipCommit = false,
  deferComparisonRecompute = true,
}) {
  if (!invoice || String(projectType || "").trim().toLowerCase() === "retainer") {
    return { handled: false };
  }
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;
  return await withDeferredClientCommit(sbCtx, async () => {
  const supabase = getSupabaseAdmin();
  const isStage2Pure = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  const [{ data: bp }, tkiDirect, tols] = await Promise.all([
    isStage2Pure ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Confirmed"),
    isStage2Pure ? loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null) : Promise.resolve(null),
    getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => null),
  ]);
  let headerRow = Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : [];
  if (
    headerRow.length === 0 &&
    (isStage2Pure || sbCtx.storageMode === "pure_relational" || sbCtx.phase9CalcMode === "pure_relational" || sbCtx.jobsMode === "relational")
  ) {
    const tkiStyle = tkiDirect || (await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null));
    const jcFlag =
      String(tkiStyle?.job_costing_style || "").trim().toLowerCase() === "jobcosting" ||
      Boolean(sbCtx?.metadata?.jobCosting);
    headerRow = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: jcFlag });
  }
  if (headerRow.length === 0) return { handled: false };
  const isJobCosting = isJobCostingStyle({ headers: headerRow });

  let clientDefaultDays = 30;
  const b52Val = parseInt(tols?.defaultDaysToPay, 10);
  if (!Number.isNaN(b52Val) && b52Val >= 0 && b52Val <= 365) {
    clientDefaultDays = b52Val;
  }

  let finalDaysToPay = clientDefaultDays;
  const explicitDays = daysToPay !== undefined ? daysToPay : invoice.daysToPay;
  const looksLikeDate = (val) => {
    if (!val) return false;
    const s = String(val).trim();
    return /^[0-9]{4}[-/][0-9]{1,2}[-/][0-9]{1,2}/.test(s) ||
      /^[0-9]{1,2}[-/][A-Za-z]{3}[-/][0-9]{2,4}/.test(s) ||
      /^[0-9]{1,2}\/[0-9]{1,2}\/[0-9]{2,4}/.test(s) ||
      /[A-Za-z]{3,9}/.test(s);
  };
  if (explicitDays !== undefined && explicitDays !== null && explicitDays !== "" && !looksLikeDate(explicitDays)) {
    const parsedDays = parseInt(String(explicitDays).replace(/[^\d-]/g, ""), 10);
    if (!Number.isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365) finalDaysToPay = parsedDays;
  } else if (invoice.sentDate && invoice.dueDate) {
    const sent = parseSheetDate(invoice.sentDate);
    const due = parseSheetDate(invoice.dueDate);
    if (sent && due) {
      const diff = Math.round((due.getTime() - sent.getTime()) / 86400000);
      if (!Number.isNaN(diff)) {
        finalDaysToPay = diff > 0 ? diff : (invoice.status?.toLowerCase() === "paid" ? 0 : clientDefaultDays);
      }
    }
  }
  finalDaysToPay = typeof finalDaysToPay === "number" && !Number.isNaN(finalDaysToPay)
    ? Math.min(365, Math.max(0, finalDaysToPay))
    : clientDefaultDays;

  const todayFormatted = toSheetDateFormat(new Date());
  const rawRechgd = rechargedExpenses ?? invoice.ofWhichRechgd;
  const parsedRechgd = Math.round((parseFloat(rawRechgd) || 0) * 100) / 100;
  const invRechgd = Math.round((parseFloat(invoice.ofWhichRechgd ?? 0) || 0) * 100) / 100;
  const parsedRev = (revenue !== undefined && revenue !== null && String(revenue).trim() !== "")
    ? (parseFloat(revenue) || 0)
    : Math.max(0, Math.round(((parseFloat(invoice.amount) || 0) - invRechgd) * 100) / 100);
  const parsedDir = parseFloat(directCosts) || 0;
  const resolvedStartStr = toSheetDateFormat(startDate || invoice.sentDate);
  const resolvedEndStr = toSheetDateFormat(endDate || invoice.dueDate);

  const bridgeOff = isClientSheetBridgeOff(sbCtx);
  let newRow = null;
  let nextSortOrder = 1;
  if (bridgeOff) {
    const { data: maxSortRow } = await supabase
      .from("pulse_jobs")
      .select("sort_order")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .order("sort_order", { ascending: false })
      .limit(1)
      .maybeSingle();
    nextSortOrder = (Number(maxSortRow?.sort_order) || 0) + 1;
  } else {
    const allocatedRows = await allocateSheetRowsAtomic(sbCtx, "confirmed", 1, 2, 500000);
    newRow = allocatedRows[0];
    nextSortOrder = newRow;
  }
  const effRow = bridgeOff ? 2 : newRow;
  const r0 = effRow - 1;

  const cleanCust = sanitizeFormulaInput(normalizeEditableClientName(invoice.client));
  const cleanJob = sanitizeFormulaInput(String(jobName || invoice.job || "").trim());
  const cleanCode = sanitizeFormulaInput(String(projectCode || "").trim());
  const cleanVat = sanitizeFormulaInput(vatYesNo || (invoice.vatAmount > 0 ? "Yes" : "No"));
  const cleanType = sanitizeFormulaInput(projectType || "Project");

  const rawScalars = {};
  const tmpF = {};
  const scalarEntries = [
    [0, cleanCust],
    [1, cleanJob],
    [2, cleanCode],
    [3, todayFormatted],
    [34, cleanVat],
    [35, cleanType],
  ];
  if (parsedRechgd > 0) scalarEntries.push([17, parsedRechgd]);
  if (isJobCosting) {
    scalarEntries.push([32, parsedRev], [37, resolvedStartStr], [38, resolvedEndStr]);
    if (parsedDir > 0) scalarEntries.push([10, parsedDir]);
    const jcFormulas = getJobCostingRowFormulasLetterMap("Confirmed", effRow, { hasExplicitContractorCosts: parsedDir > 0 });
    for (const [fCol, fStr] of Object.entries(jcFormulas)) {
      scalarEntries.push([colLetterToNum(fCol) - 1, fStr]);
    }
  } else {
    scalarEntries.push([32, parsedRev], [33, parsedDir], [37, resolvedStartStr], [38, resolvedEndStr]);
  }
  const prefixedF = {};
  for (const [colIdx, val] of scalarEntries) {
    applyNormalizedCellWrite_(rawScalars, tmpF, String(colIdx), "Confirmed", r0, colIdx, val);
  }
  for (const [fk, fv] of Object.entries(tmpF)) {
    if (!fk || fk.startsWith("fg:")) continue;
    prefixedF[fk.includes(":") ? fk : `0:${fk}`] = fv;
  }

  const jobSplit = splitEntityFormulasAndNotes({
    entityType: "job",
    record: { custom_formulas: prefixedF, cell_notes: {} },
    tabName: "Confirmed",
  });

  const invAmt = parseFloat(invoice.amount) || 0;
  const invRef = sanitizeFormulaInput(stripSheetTextEscape(invoice.invoiceNo || ""));
  const invSent = toSheetDateFormat(invoice.sentDate);
  const invStatus = sanitizeFormulaInput(canonicalizeInvoiceStatus(invoice.status) || "");
  const invCm = invRechgd > 0 ? sanitizeFormulaInput(String(invoice.costMonth || "").trim()) : "";
  const isPhInv = isPlaceholderInvoice(invRef, invStatus);

  const { invFkByRef } = await resolveSlotFkMapsDirect_(supabase, sbCtx.clientId, {
    invoiceRefs: !isPhInv && invRef ? [invRef] : [],
  });

  const rawCells = [];
  const tmpInvObj = {};
  const tmpInvF = {};
  [invAmt, invRef, invSent, finalDaysToPay, invStatus, invRechgd > 0 ? invRechgd : "", invCm].forEach((cv, rel) => {
    const n = applyNormalizedCellWrite_(tmpInvObj, tmpInvF, String(rel), "Confirmed", r0, 41 + rel, cv);
    rawCells.push(n.value);
  });
  const invSplit = splitEntityFormulasAndNotes({
    entityType: "job_invoice",
    record: { custom_formulas: tmpInvF, cell_notes: {} },
    tabName: "Confirmed",
  });

  const baseInvForEval = {
    row_offset: 0,
    slot_index: 0,
    slot_order: 0,
    amount: invAmt,
    of_which_recharged: invRechgd,
    invoice_ref: invRef,
    send_date: invSent,
    days_to_pay: finalDaysToPay,
    status: invStatus,
    cost_month: invCm,
    description: "",
    is_placeholder: isPhInv,
    raw_cells: rawCells,
    custom_formulas: tmpInvF,
    field_formulas: invSplit.fieldFormulas,
    cell_notes: {},
    field_notes: invSplit.fieldNotes,
  };

  const pureEvalResult = isStage2Pure
    ? syncAndEvaluatePureJobFormulas_({
        tabName: "Confirmed",
        job: {
          is_job_costing: isJobCosting,
          customer_name: cleanCust,
          job_name: cleanJob,
          project_code: cleanCode,
          date_confirmed: todayFormatted,
          vat_applicable: cleanVat,
          job_type: cleanType,
          revenue: parsedRev,
          direct_costs: parsedDir,
          recharged_expenses: parsedRechgd,
          start_date: resolvedStartStr,
          end_date: resolvedEndStr,
          jc_start_date: "",
          jc_end_date: "",
          jc_job_revenue: null,
          jc_contractor_costs: isJobCosting && parsedDir > 0 ? parsedDir : null,
          raw_scalars: rawScalars,
          custom_formulas: prefixedF,
          field_formulas: jobSplit.fieldFormulas,
        },
        invoices: [baseInvForEval],
        tenantKeyInfo: tkiDirect || {},
        realParentRow1: effRow,
      })
    : null;

  const { data: insertedJob, error: insJobErr } = await supabase
    .from("pulse_jobs")
    .insert({
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      tab_type: "confirmed",
      retainer_series_id: null,
      retainer_period_ym: "",
      sort_order: nextSortOrder,
      sheet_row_num: bridgeOff ? null : newRow,
      sheet_child_row_count: 0,
      customer_name: cleanCust,
      job_name: cleanJob,
      project_code: cleanCode,
      lead_owner: "",
      date_confirmed: todayFormatted,
      lead_source: "",
      uneven_split: "",
      revenue: pureEvalResult?.job?.revenue ?? parsedRev,
      direct_costs: pureEvalResult?.job?.direct_costs ?? parsedDir,
      recharged_expenses: pureEvalResult?.job?.recharged_expenses ?? parsedRechgd,
      vat_applicable: cleanVat,
      job_type: cleanType,
      product_line: "",
      start_date: resolvedStartStr,
      end_date: resolvedEndStr,
      no_end_date: isNoEndDateSentinel(resolvedEndStr),
      likelihood_pct: null,
      copied_to_confirmed: "",
      is_job_costing: isJobCosting,
      jc_start_date: "",
      jc_end_date: "",
      jc_job_revenue: null,
      jc_contractor_costs: isJobCosting && parsedDir > 0 ? parsedDir : null,
      raw_scalars: pureEvalResult?.job?.raw_scalars || rawScalars,
      custom_formulas: prefixedF,
      field_formulas: jobSplit.fieldFormulas,
      ...(pureEvalResult ? { semantic_formulas: pureEvalResult.job.semantic_formulas } : {}),
      extra_fields: { _addedMeta: buildJobAddedMeta("invoice") },
      cell_notes: {},
      field_notes: jobSplit.fieldNotes,
    })
    .select("*")
    .single();
  if (insJobErr) throw new Error(`Failed inserting job from invoice: ${insJobErr.message}`);

  const evalInv = pureEvalResult?.invoices?.[0] || baseInvForEval;
  const { error: invErr } = await supabase.from("pulse_job_invoices").insert({
    job_id: insertedJob.id,
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    accounting_invoice_id: !isPhInv && invRef ? (invFkByRef.get(invRef.toLowerCase()) || null) : null,
    row_offset: 0,
    slot_index: 0,
    slot_order: 0,
    amount: evalInv.amount ?? invAmt,
    of_which_recharged: evalInv.of_which_recharged ?? invRechgd,
    invoice_ref: invRef,
    send_date: invSent,
    days_to_pay: evalInv.days_to_pay ?? finalDaysToPay,
    status: invStatus,
    cost_month: invCm,
    description: "",
    is_placeholder: isPhInv,
    raw_cells: evalInv.raw_cells || rawCells,
    custom_formulas: tmpInvF,
    field_formulas: invSplit.fieldFormulas,
    ...(evalInv.semantic_formulas ? { semantic_formulas: evalInv.semantic_formulas } : {}),
    cell_notes: {},
    field_notes: invSplit.fieldNotes,
  });
  if (invErr) throw new Error(`Failed inserting initial invoice on new job: ${invErr.message}`);
  await initConfirmedJobBookingsSafe({ supabase, sbCtx, jobId: insertedJob.id, preloadedJob: insertedJob });
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: insertedJob.id, repackSlots: true });
  let createFromInvCommitRes = null;
  if (!skipCommit) {
    createFromInvCommitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute, ...(resolveStage2WriteMode_(sbCtx) === "pure_entity" ? { onlyCrossJobFormulas: true, editedJobId: insertedJob.id } : {}) });
  }

  return {
    handled: true,
    success: true,
    newRowNum: bridgeOff ? null : newRow,
    jobUuid: insertedJob.id,
    backgroundProvisioning: false,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    didInvalidateCache: Boolean(createFromInvCommitRes?.didInvalidateCache),
  };
  });
}

export async function markPipelineAlreadyConfirmedDirect({
  clientSheetId,
  clientName = "",
  rowNum = null,
  originalRowNum = null,
  jobUuid = null,
  endClientName = "",
  jobName = "",
  updates = [],
  isSysAdmin = false,
  canOverrideCrm = false,
  crmOverride = false,
  crmOverrideNote = "",
  userEmail = "",
  userRole = "",
  skipRecordStageOverride = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const resolved = await resolveJobAndSlotDirect_({
    sbCtx,
    supabase,
    tabName: "Pipeline",
    jobUuid,
    rowNum,
    jobClient: endClientName,
    jobName,
    allowFallbackByNames: Boolean(endClientName || jobName),
  });
  const job = resolved.job;
  if (!job?.id || job.tab_type !== "pipeline") return { handled: false };

  // CRM Pipeline guard using KeyInfo!Q8:Q9 / tenant_key_info
  let crmOverrideUsed = false;
  let resolvedCrmTool = "None";
  let resolvedPipeFieldLocks = null;
  const allowStageOverride = Boolean(canOverrideCrm || isSysAdmin);
  const parentProjectCode = String(job.project_code || "").trim();
  if (parentProjectCode) {
    let crmTool = "None";
    let crmDrives = "NA";
    const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
    if (tki) {
      crmTool = String(tki?.crm_tool || "None").trim() || "None";
      crmDrives = String(tki?.crm_drives || "NA").trim() || "NA";
    } else {
      const { data: kiGrid } = await getLiveClientTabGrid_(sbCtx, "KeyInfo").catch(() => ({ data: null }));
      const kiRows = kiGrid?.values_grid || [];
      crmTool = String(kiRows[7]?.[16] ?? "None").trim() || "None";
      crmDrives = String(kiRows[8]?.[16] ?? "NA").trim() || "NA";
    }
    resolvedCrmTool = crmTool;
    if (hasActiveCrmIntegration(crmTool) && isCrmDrivenTab("pipeline", crmDrives)) {
      resolvedPipeFieldLocks = resolveCrmTabFieldLocks({
        crmTool,
        crmDrives,
        crmFieldMappings: extractCrmFieldMappingsFromTki(tki),
        crmRules: tki?.automation_config?.crm?.rules || null,
        tabName: "Pipeline",
        isJobCosting: Boolean(job?.is_job_costing) || String(tki?.job_costing_style || "").trim().toLowerCase() === "jobcosting",
      }).lockedFields;
      if (allowStageOverride && crmOverride) {
        crmOverrideUsed = true;
      } else {
        throw Object.assign(
          new Error(`Cannot manually confirm a CRM pipeline deal. Please update the deal status directly in ${getCrmDisplayName(crmTool)}.`),
          { statusCode: 400, ...(allowStageOverride ? { requiresCrmOverride: true } : {}) }
        );
      }
    }
  }

  const parsedOrigRow = parseInt(originalRowNum ?? rowNum, 10);
  const realPRow = parseValidSheetRow_(job.sheet_row_num);
  const rowDelta = realPRow !== null && !Number.isNaN(parsedOrigRow) && parsedOrigRow >= 2 ? realPRow - parsedOrigRow : 0;

  const reconcRes = await executePureJobMutationDirect_({
    sbCtx,
    supabase,
    tabName: "Pipeline",
    job,
    normalizeKind: null,
    repackSlots: false,
    mutateEntitiesFn: async ({ job: stateJob, isJobCosting }) => {
      const isJC = Boolean(stateJob.is_job_costing) || Boolean(isJobCosting);
      const nextScalars = { ...(stateJob.raw_scalars && typeof stateJob.raw_scalars === "object" ? stateJob.raw_scalars : {}) };
      const nextForms = { ...(stateJob.custom_formulas && typeof stateJob.custom_formulas === "object" ? stateJob.custom_formulas : {}) };
      const nextFieldForms = { ...(stateJob.field_formulas && typeof stateJob.field_formulas === "object" ? stateJob.field_formulas : {}) };
      const nextSemForms = stateJob.semantic_formulas && typeof stateJob.semantic_formulas === "object" ? { ...stateJob.semantic_formulas } : {};
      stateJob.copied_to_confirmed = "Yes";
      nextScalars["107"] = "Yes";
      stateJob.likelihood_pct = 1;
      nextScalars["39"] = 1;
      stateJob.jc_likelihood_input = null;
      delete nextScalars["9"];
      delete nextForms["0:9"];
      delete nextForms["fg:0:9"];
      delete nextForms["0:39"];
      delete nextForms["fg:0:39"];
      delete nextForms["0:107"];
      delete nextForms["fg:0:107"];
      delete nextFieldForms.jc_likelihood_input;
      delete nextFieldForms.likelihood_pct;
      delete nextFieldForms.copied_to_confirmed;
      delete nextSemForms.jc_likelihood_input;
      delete nextSemForms.likelihood_pct;
      delete nextSemForms.copied_to_confirmed;
      stateJob.raw_scalars = nextScalars;
      stateJob.custom_formulas = nextForms;
      stateJob.field_formulas = nextFieldForms;
      stateJob.semantic_formulas = nextSemForms;

      if (Array.isArray(updates) && updates.length > 0) {
        const ALLOWED_UPDATE_COLS = new Set(["A", "B", "C", "D", "E", "F", "G", "H", "I", "K", "Q", "R", "T", "V", "AB", "AE", "AG", "AH", "AI", "AJ", "AK", "AL", "AM", "AN", "DD"]);
        const PIPE_TEXT_COLS = new Set(["A", "B", "C", "E", "H", "AB", "AE", "AI", "AJ", "AK"]);
        const PIPE_FIELD_KEY_TO_COL = {
          customer_name: "A", customerName: "A", client: "A",
          job_name: "B", jobName: "B",
          project_code: "C", projectCode: "C",
          date_confirmed: "D", dateConfirmed: "D",
          lead_source: "E", leadSource: "E",
          uneven_split: "AE", unevenSplit: "AE",
          revenue: "AG", direct_costs: "AH", directCosts: "AH",
          vat_applicable: "AI", vatApplicable: "AI", vat: "AI",
          job_type: "AJ", jobType: "AJ",
          product_line: "AK", productLine: "AK",
          start_date: "AL", startDate: "AL",
          end_date: "AM", endDate: "AM",
          likelihood_pct: "AN", likelihoodPct: "AN",
          copied_to_confirmed: "DD", copiedToConfirmed: "DD",
        };
        const COL_TO_ENTITY_FIELD = {
          A: "customer_name", B: "job_name", C: "project_code", D: "date_confirmed",
          E: "lead_source", F: "jc_start_date", G: "jc_end_date", H: "notes",
          I: "jc_job_revenue", K: "jc_contractor_costs", Q: "jc_external_costs",
          R: "recharged_expenses", AE: "uneven_split", AG: "revenue",
          AH: "direct_costs", AI: "vat_applicable", AJ: "job_type",
          AK: "product_line", AL: "start_date", AM: "end_date",
          AN: "likelihood_pct", DD: "copied_to_confirmed",
        };
        for (const u of updates) {
          if (u?.value === undefined) continue;
          const match = String(u?.cellRef || "").trim().toUpperCase().match(/^([A-Z]{1,2})(\d{1,7})$/);
          const mappedCol = !match && u?.fieldKey ? (PIPE_FIELD_KEY_TO_COL[String(u.fieldKey).trim()] || "") : "";
          const shiftedMatchRow = match ? parseInt(match[2], 10) + rowDelta : NaN;
          const isTargetParentUpdate = mappedCol
            ? true
            : (realPRow !== null ? shiftedMatchRow === realPRow : (Number.isNaN(parsedOrigRow) || parseInt(match?.[2] || "", 10) === parsedOrigRow));
          const rawCol = match ? match[1] : mappedCol;
          if (!rawCol || !ALLOWED_UPDATE_COLS.has(rawCol) || !isTargetParentUpdate) continue;
          let targetCol = rawCol;
          if (isJC) {
            if (targetCol === "AL") targetCol = "F";
            else if (targetCol === "AM") targetCol = "G";
            else if (targetCol === "AG") targetCol = "I";
            else if (targetCol === "AH") targetCol = "K";
          }
          const colIdx = colLetterToNum(targetCol) - 1;
          const safeVal = typeof u.value === "number"
            ? (PIPE_TEXT_COLS.has(targetCol) ? String(u.value) : u.value)
            : sanitizeFormulaInput(stripSheetTextEscape(String(u.value)));
          const fName = COL_TO_ENTITY_FIELD[targetCol] || "";
          if (fName) {
            applyPureEntityFormulaAwareValue_({
              entityKind: "job",
              entity: stateJob,
              fieldName: fName,
              coordKey: String(colIdx),
              rawInput: safeVal,
              parsedValue: safeVal,
              tabName: "Pipeline",
              isJobCosting: isJC,
              parentRow1: realPRow ?? 2,
            });
          } else {
            stateJob.raw_scalars = { ...(stateJob.raw_scalars || {}), [String(colIdx)]: safeVal };
          }
        }
      }
      return {};
    },
  });

  if (!reconcRes?.handled) return { handled: false };

  if (crmOverrideUsed && !skipRecordStageOverride && sbCtx.clientId) {
    await recordCrmStageOverride({
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
      job: reconcRes.job || job,
      forcedStage: "confirmed",
      crmTool: resolvedCrmTool,
      userEmail,
      userRole,
      note: crmOverrideNote,
      supabase,
    }).catch(() => {});

    if (Array.isArray(updates) && updates.length > 0 && resolvedPipeFieldLocks) {
      const lockedFieldValues = {};
      for (const u of updates) {
        const match = String(u?.cellRef || "").trim().toUpperCase().match(/^([A-Z]{1,2})(\d{1,7})$/);
        const colKey = match ? match[1] : "";
        if ((!match && !u?.fieldKey) || u.value === undefined) continue;
        const fk = colKey ? resolveCrmFieldKeyForCol("Pipeline", colKey) : String(u.fieldKey).trim();
        if (fk && fk !== "other" && fk !== "likelihood" && resolvedPipeFieldLocks[fk] !== false) {
          lockedFieldValues[fk] = u.value;
        }
      }
      if (Object.keys(lockedFieldValues).length > 0) {
        await recordCrmFieldOverrides({
          clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
          job: reconcRes.job || job,
          tabName: "Pipeline",
          fieldValues: lockedFieldValues,
          crmTool: resolvedCrmTool,
          userEmail,
          userRole,
          note: crmOverrideNote,
          supabase,
        }).catch(() => {});
      }
    }
  }

  return {
    handled: true,
    success: true,
    rowNum: parseValidSheetRow_(reconcRes.job.sheet_row_num),
    jobUuid: reconcRes.job.id,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    ...(crmOverrideUsed ? { crmOverrideUsed: true } : {}),
  };
}

// ============================================================================
// PHASE 8C: ACCOUNTING CATALOG DIRECT WRITERS (INVENTORY + BATCH/MOVE)
// ============================================================================

const CATALOG_INVOICE_SELECT_COLS = "id, external_id, invoice_number, contact_name, reference, description, invoice_type, issue_date, due_date, fully_paid_date, status, sub_total, tax_total, total, currency_code, currency_rate, sent_to_contact, recharged_amount, line_items";
const CATALOG_DIRECT_COST_SELECT_COLS = "external_id, cost_type, source_type, supplier_name, description, account_name, txn_date, due_date, paid_date, net_amount, vat_amount, gross_amount, status, reference, currency_code, currency_rate";

async function loadCatalogWithOptionalKeys_(sbCtx, supabase, { table, selectCols, keyCol, extraEq = null, candidatesFn, rowKeyFn, mapFn, emptyResult, onlyKeys = null, errLabel }) {
  if (Array.isArray(onlyKeys) && onlyKeys.length === 0) return emptyResult;
  const wanted = Array.isArray(onlyKeys) ? [...new Set(onlyKeys.map((k) => String(k || "").trim()).filter(Boolean))] : null;
  const loadMeta = () => Promise.all([
    loadTenantConnectorConfig(sbCtx, { supabase }).catch(() => null),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  const loadFull = async () => {
    const { data, error } = await fetchAllPagedRows((from, to) => {
      let q = supabase.from(table).select(selectCols).eq("client_id", sbCtx.clientId);
      if (extraEq) q = q.eq(extraEq[0], extraEq[1]);
      return q.order("sort_order", { ascending: true }).order("id", { ascending: true }).range(from, to);
    });
    if (error) throw new Error(`Failed loading ${errLabel}: ${error.message}`);
    return data || [];
  };
  if (wanted && wanted.length > 0) {
    const candidates = candidatesFn(wanted);
    const targetedRows = [];
    const seen = new Set();
    const [[cfg, tki]] = await Promise.all([
      loadMeta(),
      (async () => {
        for (let i = 0; i < candidates.length; i += 200) {
          let q = supabase.from(table).select(selectCols).eq("client_id", sbCtx.clientId);
          if (extraEq) q = q.eq(extraEq[0], extraEq[1]);
          const { data, error } = await q.in(keyCol, candidates.slice(i, i + 200));
          if (error) throw new Error(`Failed loading ${errLabel}: ${error.message}`);
          for (const row of data || []) {
            const dk = rowKeyFn(row);
            if (dk && seen.has(dk)) continue;
            if (dk) seen.add(dk);
            targetedRows.push(row);
          }
        }
      })(),
    ]);
    const mapped = mapFn(targetedRows, cfg, tki);
    if (wanted.every((k) => mapped.byKey.has(String(k).trim().toLowerCase()))) return mapped;
    return mapFn(await loadFull(), cfg, tki);
  }
  const [rows, [cfg, tki]] = await Promise.all([loadFull(), loadMeta()]);
  return mapFn(rows, cfg, tki);
}

function mapAccountingInvoiceRowsDirect_(invRows, cfg, tki) {
  return mapAccountingInvoiceRowsDirectHelper(invRows, cfg, tki, {
    buildInvFromAppMetaMapFn: buildInvFromAppMetaMap,
    lookupInvFromAppMetaFn: lookupInvFromAppMeta,
    formatInvoiceRefForDisplayFn: formatInvoiceRefForDisplay,
    parseSheetDateFn: parseSheetDate,
    toSheetDateFormatFn: toSheetDateFormat,
    canonicalizeInvoiceStatusFn: canonicalizeInvoiceStatus,
  });
}

async function loadAccountingInvoicesDirect_(sbCtx, supabase, { onlyKeys = null } = {}) {
  return loadCatalogWithOptionalKeys_(sbCtx, supabase, {
    table: "accounting_invoices", selectCols: CATALOG_INVOICE_SELECT_COLS, keyCol: "invoice_number", extraEq: ["record_kind", "invoice"],
    candidatesFn: (keys) => [...new Set([...keys, ...buildInvoiceNumberCandidates_(keys.map((k) => k.replace(/^['#]+/, "")))])],
    rowKeyFn: (r) => r?.id || "", mapFn: mapAccountingInvoiceRowsDirect_,
    emptyResult: { accountingTool: "None", items: [], byKey: new Map() }, onlyKeys, errLabel: "accounting invoices",
  });
}

function mapAccountingDirectCostRowsDirect_(dcRows, _cfg, tki, buildExpenseDescFn) {
  const accountingTool = String(tki?.accounting_tool ?? "None").trim();
  const isQbDir = /quickbooks/i.test(accountingTool);

  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const items = [];
  const byKey = new Map();
  for (const r of dcRows) {
    const appId = String(r.external_id || "").replace(/^'/, "").trim();
    if (!appId) continue;
    const upperStatus = String(r.status || "").trim().toUpperCase();
    if (upperStatus === "VOIDED" || upperStatus === "DELETED") continue;

    const rateRaw = parseFloat(r.currency_rate);
    const rate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 1;
    const convDir = (v) => round2(isQbDir ? (parseFloat(v) || 0) * rate : (parseFloat(v) || 0));
    const amount = convDir(r.net_amount);
    const vatAmount = convDir(r.vat_amount);
    const grossAmount = convDir(r.gross_amount) || round2(amount + vatAmount);
    const dateObj = parseSheetDate(r.txn_date);
    const rawLower = String(r.status || "").trim().toLowerCase();
    const status = canonicalizeExpenseStatus(r.status || "") || (rawLower === "draft" ? "Draft" : "Received");

    const contactName = String(r.supplier_name || "").trim();
    const description = String(r.description || "").trim();
    const accountName = String(r.account_name || "").trim();
    const displayDescription = buildExpenseDescFn({ contactName, description, accountName });
    const key = appId.toLowerCase();

    const item = {
      key,
      itemType: "directCost",
      appId,
      description,
      displayDescription,
      reference: String(r.reference || "").trim(),
      accountName,
      contactName,
      amount,
      vatAmount,
      grossAmount,
      vatYesNo: Math.abs(vatAmount) > 0.005 ? "Yes" : "No",
      date: toSheetDateFormat(r.txn_date),
      datePaid: toSheetDateFormat(r.paid_date),
      daysToPay: 30,
      status,
      currency: String(r.currency_code || "GBP").trim() || "GBP",
      currencyRate: rate,
      dateTs: dateObj ? dateObj.getTime() : 0,
      monthKey: dateObj ? `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, "0")}` : "",
      expenseCategoryType: r.cost_type || "contractor",
      sourceType: String(r.source_type || "").trim(),
    };
    if (!byKey.has(key)) {
      byKey.set(key, item);
      items.push(item);
    }
  }

  return { items, byKey };
}

async function loadAccountingDirectCostsDirect_(sbCtx, supabase, buildExpenseDescFn, { onlyKeys = null } = {}) {
  return loadCatalogWithOptionalKeys_(sbCtx, supabase, {
    table: "accounting_direct_costs", selectCols: CATALOG_DIRECT_COST_SELECT_COLS, keyCol: "external_id",
    candidatesFn: (keys) => [...new Set([...keys, ...buildExternalIdCandidates_(keys.map((k) => k.replace(/^'+/, ""))), ...keys.map((k) => `'${k.replace(/^'+/, "")}`)])],
    rowKeyFn: (r) => String(r?.external_id || "").trim().toLowerCase(),
    mapFn: (rows, cfg, tki) => mapAccountingDirectCostRowsDirect_(rows, cfg, tki, buildExpenseDescFn),
    emptyResult: { items: [], byKey: new Map() }, onlyKeys, errLabel: "accounting direct costs",
  });
}

async function scanOutgoingsContractorsMapDirect_(sbCtx, supabase, parseOutgNoteFn) {
  const { Outgoings: ogLookup } = await loadClientYmLookups_(sbCtx, supabase);
  const outgoingsByAppId = await scanOutgoingsContractorsMapExpanded({
    sbCtx,
    supabase,
    parseOutgNoteFn,
    fetchAllPagedRowsFn: fetchAllPagedRows,
    ogLookup,
    monthlyColSet: OUTGOINGS_MONTHLY_COL_SET,
    colIdxToLetterFn: colIdxToLetter_,
  });
  return { outgoingsByAppId, ogLookup };
}

async function loadConfirmedJobsForCatalog_(sbCtx, supabase, jobUuid = "") {
  if (jobUuid) {
    const { data, error } = await supabase.from("pulse_jobs").select("*").eq("client_id", sbCtx.clientId).eq("tab_type", "confirmed").eq("id", jobUuid).maybeSingle();
    if (error) throw new Error(`Failed loading Confirmed job: ${error.message}`);
    return data ? [data] : [];
  }
  const { data, error } = await fetchAllPagedRows((from, to) =>
    supabase.from("pulse_jobs").select("*").eq("client_id", sbCtx.clientId).eq("tab_type", "confirmed").order("id", { ascending: true }).range(from, to)
  );
  if (error) throw new Error(`Failed loading Confirmed jobs: ${error.message}`);
  return data || [];
}

function matchCatalogTargetJobDirect_(jobsList, targetJob) {
  if (!Array.isArray(jobsList) || !targetJob) return null;
  if (targetJob.jobUuid) {
    const byId = jobsList.find((j) => j.id === targetJob.jobUuid);
    if (byId) return byId;
  }
  const norm = (s) => String(s ?? "").trim().toLowerCase();
  const cleanCode = (s) => {
    const k = norm(s);
    return ["", "-", "n/a", "none", "—"].includes(k) ? "" : k;
  };
  const targetCode = cleanCode(targetJob.projectCode);
  const targetClient = norm(normalizeEditableClientName(targetJob.client));
  const targetName = norm(targetJob.jobName);
  const reqRowNum = parseInt(targetJob.rowNum || targetJob.rowNumber, 10);
  const matchesRow = (j) => {
    const pRow = parseValidSheetRow_(j?.sheet_row_num);
    if (pRow === null || Number.isNaN(reqRowNum) || reqRowNum < 2) return false;
    return reqRowNum >= pRow && reqRowNum <= pRow + Math.max(0, Number(j.sheet_child_row_count) || 0);
  };

  if (targetCode) {
    const byCode = jobsList.find((j) => cleanCode(j.project_code) === targetCode);
    if (byCode) return byCode;
  }
  if (targetClient && targetName) {
    const matches = jobsList.filter(
      (j) => norm(normalizeEditableClientName(j.customer_name)) === targetClient && norm(j.job_name) === targetName
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      if (!Number.isNaN(reqRowNum) && reqRowNum >= 2) {
        return matches.find(matchesRow) || matches[0];
      }
      return matches[0];
    }
  }
  if (!Number.isNaN(reqRowNum) && reqRowNum >= 2) {
    return jobsList.find(matchesRow) || null;
  }
  return null;
}

async function buildGlobalSlotPlacementsDirect_(sbCtx, supabase, itemType) {
  const tableName = itemType === "invoice" ? "pulse_job_invoices" : "pulse_job_expenses";
  const keyCol = itemType === "invoice" ? "invoice_ref" : "external_app_id";
  const joinCols = "pulse_jobs!inner(id, tab_type, sheet_row_num, sheet_child_row_count, customer_name, job_name, project_code, job_type)";
  let selectCols;
  if (itemType === "invoice") {
    const allocStatus = await checkInvoiceLineAllocationsSchemaStatus({ supabase }).catch(() => ({ lineAllocationsReady: false }));
    const lineIdCol = allocStatus?.lineAllocationsReady ? ", accounting_line_ids" : "";
    selectCols = `id, job_id, row_offset, slot_index, is_placeholder, status, amount, invoice_ref, send_date, days_to_pay, of_which_recharged, cost_month, accounting_invoice_id, field_notes, cell_notes${lineIdCol}, ${joinCols}`;
  } else {
    selectCols = `id, job_id, row_offset, slot_index, is_placeholder, status, amount, description, vat_applicable, received_date, days_to_pay, external_app_id, accounting_direct_cost_id, ${joinCols}`;
  }
  const slotMap = new Map();
  const PAGE_SIZE = 1000;
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase
      .from(tableName)
      .select(selectCols)
      .eq("client_id", sbCtx.clientId)
      .eq("pulse_jobs.tab_type", "confirmed")
      .neq("is_placeholder", true)
      .neq(keyCol, "")
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Failed loading job placements (${tableName}): ${error.message}`);
    for (const row of data || []) {
      const pj = row.pulse_jobs;
      if (!pj?.id || row.is_placeholder) continue;
      const rawKey = itemType === "invoice"
        ? (isPlaceholderInvoice(row.invoice_ref, row.status) ? "" : String(row.invoice_ref || "").trim().toLowerCase())
        : (isPlaceholderExpense(row.external_app_id, row.description, row.status) ? "" : String(row.external_app_id || "").trim().toLowerCase());
      if (!rawKey) continue;
      if (!slotMap.has(rawKey)) slotMap.set(rawKey, []);
      const rawRowOff = row.row_offset !== null && row.row_offset !== undefined && row.row_offset !== "" ? Number(row.row_offset) : 0;
      const rawSlotIdx = row.slot_index !== null && row.slot_index !== undefined && row.slot_index !== "" ? Number(row.slot_index) : 0;
      const effectiveOff = rawSlotIdx >= 3 ? rawRowOff + Math.floor(rawSlotIdx / 3) : rawRowOff;
      const effectiveSlotNum = (rawSlotIdx >= 0 ? rawSlotIdx % 3 : 0) + 1;
      slotMap.get(rawKey).push({
        job: pj,
        slotRow: row,
        rowOffset: Number.isInteger(effectiveOff) && effectiveOff >= 0 ? effectiveOff : 0,
        slotNum: effectiveSlotNum,
      });
    }
    if (!Array.isArray(data) || data.length < PAGE_SIZE) break;
  }
  return slotMap;
}

export async function batchAssignOrUnassignJobItemsDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  itemType = "invoice",
  targetJob,
  assignItems = [],
  unassignKeys = [],
  updateJobRevenue = false,
  newJobRevenue,
  updateJobRecharged = false,
  newJobRecharged,
  keepJobRevenue = false,
  unlinkExternalRevenue = false,
  updateClientName = false,
  newClientName = "",
  updateJobName = false,
  newJobName = "",
  targetRowNumber = null,
  updateJobBudget = false,
  newJobBudget,
  keepJobBudget = false,
  updatePeriodDirectCost = false,
  newPeriodDirectCosts,
  retainerPeriodIndex = null,
  retainerRowOffset = null,
  retainerPeriodYm = "",
  retainerPeriodId = null,
  retainerFeeMode = "",
  newPeriodRevenue,
  newRetainerMonthlyFee,
  replacePlaceholderSlot = null,
  keepManualPlaceholders = false,
  isSysAdmin = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const targetJobUuid = targetJob?.jobUuid && UUID_REGEX.test(String(targetJob.jobUuid)) ? String(targetJob.jobUuid) : "";
  const assignKeys = assignItems
    .map((reqItem) =>
      String(
        typeof reqItem === "string"
          ? reqItem
          : reqItem?.key || reqItem?.invoiceNo || reqItem?.appId || ""
      ).trim()
    )
    .filter(Boolean);

  const [catalogMod, workspacesMod] = await Promise.all([
    import("./accountingCatalogService.js"),
    import("./workspaces.js"),
  ]);
  const {
    buildUpdatedJobArraysFromRows_,
    findAvailableSlotInGroup_,
    resolveExplicitPlaceholderSlotInGroup_,
    buildInvoiceWriteValues_,
    buildExpenseWriteValues_,
    buildExpenseDescription_,
    applySlotWriteToGroup_,
    maybeRestoreRetainerSlot_,
    buildRevenueOrBudgetWrites_,
    syncPostMoveInvoiceRechargedInGroup_,
  } = catalogMod;
  const { parseOutgoingsNoteParts_ } = workspacesMod;

  const [confJobs, slotMap, tolerances, catalog, outgoingsScan] = await Promise.all([
    loadConfirmedJobsForCatalog_(sbCtx, supabase, targetJobUuid),
    buildGlobalSlotPlacementsDirect_(sbCtx, supabase, itemType),
    getToleranceValues(null, sbCtx.masterSheetId || "", {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => null),
    itemType === "invoice"
      ? loadAccountingInvoicesDirect_(sbCtx, supabase, { onlyKeys: assignKeys })
      : loadAccountingDirectCostsDirect_(sbCtx, supabase, buildExpenseDescription_, { onlyKeys: assignKeys }),
    itemType === "directCost" && assignItems.length > 0
      ? scanOutgoingsContractorsMapDirect_(sbCtx, supabase, parseOutgoingsNoteParts_)
      : Promise.resolve({ outgoingsByAppId: new Map() }),
  ]);

  const matchedJob = matchCatalogTargetJobDirect_(confJobs || [], targetJob);
  if (!matchedJob) {
    throw Object.assign(new Error("Job could not be found in confirmed jobs. Please save the job first."), { statusCode: 400 });
  }

  let unassignedCount = 0;
  let assignedCount = 0;
  const resolvedAlertKeys = [];
  const unassignedInvoiceNos = [];
  const unassignedExpenseIds = [];


  const beforeBatchBooking = await captureConfirmedJobBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, job: matchedJob, tabName: "Confirmed" });
  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    job: matchedJob,
    normalizeKind: itemType === "invoice" ? "invoice" : "expense",
    tolerances,
    repackSlots: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, notesGrid, headerRow, writeCell, appendVirtualChildRow }) => {
      // Track placement map relative to virtual Row 2
      const targetPlacementsByKey = new Map();
      for (const [k, list] of slotMap.entries()) {
        const local = list.filter((p) => p.job.id === matchedJob.id).map((p) => ({
          rowNum: 2 + p.rowOffset,
          slotNum: p.slotNum,
        }));
        if (local.length > 0) targetPlacementsByKey.set(k, local);
      }
      const initialTargetKeys = new Set(targetPlacementsByKey.keys());
      let notesChanged = false;

      // Step A: Unassign selected keys
      const auxWrites = [];
      for (const rawKey of unassignKeys) {
        const key = String(rawKey || "").trim().toLowerCase();
        if (!key) continue;
        const placements = targetPlacementsByKey.get(key) || [];
        for (const p of placements) {
          const snapshot = valuesGrid[p.rowNum - 1] ? [...valuesGrid[p.rowNum - 1]] : null;
          if (itemType === "invoice" && snapshot) {
            const refCol = p.slotNum === 1 ? 42 : p.slotNum === 2 ? 49 : 56;
            const removedRef = String(snapshot[refCol] || "").trim();
            if (removedRef && !isPlaceholderInvoice(removedRef)) unassignedInvoiceNos.push(removedRef);
          } else if (itemType !== "invoice" && snapshot) {
            const expIdCol = p.slotNum === 1 ? 81 : p.slotNum === 2 ? 88 : 95;
            const expDescCol = expIdCol - 6;
            const expStatusCol = expIdCol - 1;
            const removedAppId = String(snapshot[expIdCol] || "").trim();
            if (
              removedAppId &&
              !isPlaceholderExpense(removedAppId, String(snapshot[expDescCol] || ""), String(snapshot[expStatusCol] || ""))
            ) {
              unassignedExpenseIds.push(removedAppId);
            }
          }
          const blankVals = ["", "", "", "", "", "", ""];
          const w = applySlotWriteToGroup_(group, itemType, p.rowNum, p.slotNum, blankVals);
          const baseCol = itemType === "invoice"
            ? (p.slotNum === 1 ? 41 : p.slotNum === 2 ? 48 : 55)
            : (p.slotNum === 1 ? 75 : p.slotNum === 2 ? 82 : 89);
          if (clearSlotNotesInVirtualGrid_(notesGrid, p.rowNum - 1, baseCol, 7)) {
            notesChanged = true;
          }
          if (itemType === "invoice") {
            maybeRestoreRetainerSlot_(group, p.rowNum, p.slotNum, w, auxWrites, snapshot, tolerances);
          }
          if (w) applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, [w], "Confirmed");
          unassignedCount++;
        }
        targetPlacementsByKey.delete(key);
      }
      if (auxWrites.length > 0) {
        applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, auxWrites, "Confirmed");
      }

      // Step B: Assign selected accounting items into available slots
      let usedExplicitPlaceholderSlot = false;
      const assignedSlotMeta = [];
      for (const reqItem of assignItems) {
        const rawKey = typeof reqItem === "string" ? reqItem : (reqItem?.key || reqItem?.invoiceNo || reqItem?.appId);
        const key = String(rawKey || "").trim().toLowerCase();
        if (!key) continue;

        const authItem = catalog.byKey.get(key);
        if (!authItem) {
          throw Object.assign(new Error(`Item "${rawKey}" was not found in the accounting feed.`), { statusCode: 404 });
        }
        if (initialTargetKeys.has(key) || targetPlacementsByKey.has(key)) continue;

        const matchedAllPlacements = itemType === "invoice" ? lookupPlacementsByInvoiceAliases(slotMap, key, authItem) : (slotMap.get(key) || []);
        const otherPlacements = matchedAllPlacements.filter((p) => p.job.id !== matchedJob.id);
        const inOutgoings = itemType === "directCost" && (outgoingsScan.outgoingsByAppId.get(key) || []).length > 0;
        let partialWrite = null;
        if (otherPlacements.length > 0 || inOutgoings) {
          if (itemType === "invoice" && otherPlacements.length > 0) {
            const pRes = resolvePartialInvoiceAssignmentWrite({ authItem, reqItem, otherPlacements });
            if (pRes.allowed) partialWrite = pRes;
          } else if (itemType === "directCost") {
            const outgEntries = (outgoingsScan.outgoingsByAppId.get(key) || []).map((o) => ({
              amount: o?.amount ?? 0,
              targetDomain: "contractor_entry",
            }));
            const pRes = resolvePartialDirectCostAssignmentWrite({
              authItem,
              reqItem,
              allPlacements: [...otherPlacements, ...outgEntries],
            });
            if (pRes.allowed) partialWrite = pRes;
          }
          if (!partialWrite) {
            throw Object.assign(
              new Error(`"${itemType === "invoice" ? `#${authItem.invoiceNo}` : authItem.displayDescription}" is already assigned elsewhere. Use Reassign to move it.`),
              { statusCode: 409 }
            );
          }
        }

        const targetMonthKey = (typeof reqItem === "object" && reqItem?.monthKey) || authItem.monthKey || "";
        const reqTargetRowNum = Number(
          (typeof reqItem === "object" && reqItem?.targetRowNumber) || targetRowNumber || 0
        ) || 0;
        const realParentNumForRow = parseValidSheetRow_(matchedJob.sheet_row_num);
        let existingSlot = null;
        if (!usedExplicitPlaceholderSlot && replacePlaceholderSlot) {
          existingSlot = resolveExplicitPlaceholderSlotInGroup_(group, itemType, replacePlaceholderSlot);
          if (existingSlot) usedExplicitPlaceholderSlot = true;
        }
        if (!existingSlot && reqTargetRowNum > 0 && realParentNumForRow !== null && reqTargetRowNum >= realParentNumForRow) {
          const vOffset = reqTargetRowNum - realParentNumForRow;
          const vRow = 2 + vOffset;
          if (group.allRowNums.includes(vRow)) {
            const rowArr = valuesGrid[vRow - 1] || [];
            for (let s = 1; s <= 3; s++) {
              const bc = itemType === "invoice"
                ? (s === 1 ? 41 : s === 2 ? 48 : 55)
                : (s === 1 ? 75 : s === 2 ? 82 : 89);
              const refOrId = itemType === "invoice" ? String(rowArr[bc + 1] ?? "").trim() : String(rowArr[bc + 6] ?? "").trim();
              const amtVal = parseFloat(String(rowArr[bc] ?? "").replace(/[£$€,\s]/g, "")) || 0;
              const isEmpty = !refOrId && Math.abs(amtVal) < 0.005;
              const isAutoPh = itemType === "invoice"
                ? refOrId.toUpperCase().startsWith("PLACE-INV-")
                : refOrId.toUpperCase().startsWith("PLACE-EXP-");
              if (isEmpty || isAutoPh) {
                existingSlot = { rowNum: vRow, slotNum: s };
                break;
              }
            }
          }
        }
        if (!existingSlot) {
          existingSlot = findAvailableSlotInGroup_(group, itemType, targetMonthKey, {
            keepManualPlaceholders: Boolean(keepManualPlaceholders || replacePlaceholderSlot),
            isCreditNote: itemType === "invoice" && Boolean(authItem.isCreditNote || Number(authItem.amount) < -0.005),
            allocatedInvoiceNumbers: itemType === "invoice" && Array.isArray(authItem.allocatedInvoiceNumbers) ? authItem.allocatedInvoiceNumbers : [],
          });
        }
        const targetVRow = existingSlot ? existingSlot.rowNum : appendVirtualChildRow();
        const targetVSlot = existingSlot ? existingSlot.slotNum : 1;

        const values = itemType === "invoice"
          ? buildInvoiceWriteValues_({
            ...authItem,
            ...(partialWrite ? { amount: partialWrite.amount, detectedRechargedAmount: partialWrite.detectedRechargedAmount } : {}),
            ...(typeof reqItem === "object" && reqItem?.ofWhichRechgd !== undefined
              ? { ofWhichRechgd: reqItem.ofWhichRechgd, costMonth: reqItem.costMonth || "" }
              : {}),
          })
          : buildExpenseWriteValues_({
            ...authItem,
            ...(partialWrite ? { amount: partialWrite.amount } : {}),
          });

        const w = applySlotWriteToGroup_(group, itemType, targetVRow, targetVSlot, values);
        if (w) applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, [w], "Confirmed");
        if (itemType === "invoice" && (partialWrite?.lineIds?.length > 0 || authItem.accountingInvoiceId)) {
          assignedSlotMeta.push({ rowOffset: Math.max(0, targetVRow - 2), slotIndex: Math.max(0, targetVSlot - 1), invoiceRef: authItem.invoiceNo, accountingInvoiceId: authItem.accountingInvoiceId || null, accountingLineIds: partialWrite?.lineIds || [] });
        }

        assignedCount++;
        resolvedAlertKeys.push(itemType === "invoice" ? authItem.invoiceNo : authItem.appId);
      }

      // Step C: Optional client/job rename, recharged expenses, and job revenue / direct cost budget increase
      const cleanNewClientName = String(newClientName || "").trim();
      if (updateClientName && cleanNewClientName) {
        const safeClient = sanitizeFormulaInput(cleanNewClientName);
        for (const rn of group.allRowNums) {
          const existingA = String(valuesGrid?.[rn - 1]?.[0] || "").trim();
          if (rn === 2 || existingA !== "") {
            writeCell(rn - 1, 0, safeClient);
          }
        }
      }
      const cleanNewJobName = String(newJobName || "").trim();
      if (updateJobName && cleanNewJobName) {
        const safeJob = sanitizeFormulaInput(cleanNewJobName);
        for (const rn of group.allRowNums) {
          const existingB = String(valuesGrid?.[rn - 1]?.[1] || "").trim();
          if (rn === 2 || existingB !== "") {
            writeCell(rn - 1, 1, safeJob);
          }
        }
      }
      let effectiveRecharged = undefined;
      if (itemType === "invoice" && updateJobRecharged && newJobRecharged !== undefined) {
        const newRechNum = Math.max(
          0,
          Math.round((parseFloat(String(newJobRecharged ?? "0").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100
        );
        const rechCellVal = newRechNum > 0 ? newRechNum : "";
        writeCell(1, 17, rechCellVal);
        if (group.allRows?.[1]) group.allRows[1][17] = rechCellVal;
        effectiveRecharged = rechCellVal;
      }

      const isCnBatch = itemType === "invoice" && assignItems.some((reqItem) => { const k = String(typeof reqItem === "string" ? reqItem : (reqItem?.key || reqItem?.invoiceNo || reqItem?.appId) || "").trim().toLowerCase(); const a = catalog.byKey.get(k); return Boolean(a?.isCreditNote || Number(a?.amount) < -0.005); });
      const { writes: budgetWrites, updatedRevenue, updatedDirectCosts } = buildRevenueOrBudgetWrites_(group, itemType, { updateJobRevenue, newJobRevenue, updateJobBudget, newJobBudget, formulaRow: isVariableRetainerRow(valuesGrid[1]) ? (formulasGrid[1] || null) : null, isCreditNotePlacement: isCnBatch });
      if (budgetWrites.length > 0) applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, budgetWrites, "Confirmed");
      const hasExtRevLink = Boolean(matchedJob?.extra_fields?._externalLinks?.revenue?.spreadsheetId);
      const shouldUnlinkExternalRevenue = Boolean(itemType === "invoice" && updateJobRevenue && (unlinkExternalRevenue || (isVariableRetainerRow(valuesGrid[1]) && hasExtRevLink)));
      let varRetUpdatedRev = undefined;
      if (itemType === "invoice" && !updateJobRevenue && !keepJobRevenue && !hasExtRevLink && isVariableRetainerRow(valuesGrid[1])) {
        const { realFeeInvoiced, realInvCount } = sumRealInvoicesFromGridRows(valuesGrid, group.allRowNums, { includeDrafts: true });
        const realFeeTotal = Math.max(0, realFeeInvoiced);
        if (realInvCount > 0) {
          const isJC = isJobCostingStyle({ headers: headerRow });
          const existingF = String(formulasGrid[1]?.[32] ?? "").trim();
          const hasProtectedCustomFormula =
            existingF.startsWith("=") &&
            !isOverridableJobCostingDefaultFormula_("Confirmed", 32, existingF, isJC);
          if (!hasProtectedCustomFormula) {
            varRetUpdatedRev = realFeeTotal;
            writeCell(1, 32, realFeeTotal);
          }
        }
      }

      const finalUpdatedRevenue = updatedRevenue !== undefined ? updatedRevenue : varRetUpdatedRev;

      return {
        updatedRevenue: finalUpdatedRevenue,
        updatedRechargedExpenses: effectiveRecharged,
        unlinkExternalRevenue: shouldUnlinkExternalRevenue,
        updatedDirectCosts,
        notesChanged,
        effectiveBudgetOrRevenue: {
          [itemType === "invoice" ? "invoice" : "expense"]: itemType === "invoice" ? finalUpdatedRevenue : updatedDirectCosts,
        },
        // Capture post-norm grid right after normalize runs via updatedArrays built below
        valuesGridRef: valuesGrid,
        groupRef: group,
        assignedSlotMeta,
      };
    },
  });

  if (!reconcRes?.handled) return { handled: false };
  await reconcileConfirmedJobBookingsAfterSafe({ supabase, sbCtx, jobId: reconcRes.job.id, captured: beforeBatchBooking });
  if (itemType === "invoice" && reconcRes.mutRes?.assignedSlotMeta?.length > 0) {
    const persistedInvsList = Array.isArray(reconcRes.persistedInvs) ? reconcRes.persistedInvs : [];
    const normRefKey_ = (v) => String(v || "").replace(/^#/, "").trim().toLowerCase();
    const pendingSlotMeta = reconcRes.mutRes.assignedSlotMeta.filter((meta) => {
      if (Array.isArray(meta?.accountingLineIds) && meta.accountingLineIds.length > 0) return true;
      const wantedRef = normRefKey_(meta?.invoiceRef);
      const alreadyLinked = persistedInvsList.some(
        (r) =>
          Boolean(r?.accounting_invoice_id) &&
          (!wantedRef || normRefKey_(r?.invoice_ref) === wantedRef) &&
          (!meta?.accountingInvoiceId || r.accounting_invoice_id === meta.accountingInvoiceId)
      );
      return !alreadyLinked;
    });
    if (pendingSlotMeta.length > 0) {
      await applyMovedInvoiceSlotMetadataDirect(
        supabase,
        sbCtx.clientId,
        reconcRes.job.id,
        pendingSlotMeta,
        reconcRes.normRes?.relocations || []
      );
    }
  }

  const realParent = parseValidSheetRow_(reconcRes.job.sheet_row_num) ?? 2;
  const virtualRowsGrid = reconcRes.mutRes?.valuesGridRef || [];
  const childSpan = Math.max(0, Number(reconcRes.job.sheet_child_row_count) || 0);
  const realChildNums = Array.from({ length: childSpan }, (_, i) => realParent + 1 + i);
  const allRealRows = [realParent, ...realChildNums];
  const allRowsMapped = [];
  for (let i = 0; i < allRealRows.length; i++) {
    allRowsMapped[allRealRows[i] - 1] = virtualRowsGrid[1 + i] || [];
  }
  const updatedArrays = buildUpdatedJobArraysFromRows_(
    allRowsMapped,
    allRealRows,
    isFixedScheduleRetainer(virtualRowsGrid[1] || []),
    isSysAdmin
  );

  let followUpResult = null;
  if (
    (itemType === "directCost" && updatePeriodDirectCost && newPeriodDirectCosts !== undefined && newPeriodDirectCosts !== null) ||
    (itemType === "invoice" && retainerFeeMode === "from_month_onward" && Number(newRetainerMonthlyFee) > 0) ||
    (itemType === "invoice" && retainerFeeMode === "this_month_only" && newPeriodRevenue !== undefined && newPeriodRevenue !== null && Number.isFinite(Number(newPeriodRevenue)))
  ) {
    const { applyFixedRetainerPlacementFollowUpDirect } = await import("./relationalRetainersService.js");
    followUpResult = await applyFixedRetainerPlacementFollowUpDirect({
      clientId: sbCtx.clientId,
      clientSheetId: sbCtx.clientSheetId || clientSheetId,
      masterSheetId: sbCtx.masterSheetId || masterSheetId,
      clientName: sbCtx.clientName || clientName,
      jobUuid: reconcRes.job.id,
      retainerSeriesId: reconcRes.job.retainer_series_id || null,
      retainerPeriodId,
      periodIndex: retainerPeriodIndex,
      rowOffset: retainerRowOffset,
      rowNum: targetRowNumber,
      periodYm: retainerPeriodYm,
      updatePeriodDirectCost: Boolean(updatePeriodDirectCost),
      newPeriodDirectCosts,
      retainerFeeMode: String(retainerFeeMode || ""),
      newPeriodRevenue,
      newRetainerMonthlyFee,
      isSysAdmin,
    }).catch((err) => ({ success: false, error: err?.message || "Failed applying retainer period update." }));
  }

  return {
    handled: true,
    success: true,
    assignedCount,
    unassignedCount,
    resolvedAlertKeys,
    unassignedInvoiceNos,
    unassignedExpenseIds,
    allRowsMapped,
    matchedJobName: reconcRes.job.job_name || "",
    matchedJobClient: reconcRes.job.customer_name || "",
    updatedInvoices: updatedArrays.invoices,
    updatedDirectExpenses: updatedArrays.directExpenses,
    ...(followUpResult ? { retainerFollowUp: followUpResult } : {}),
    ...(followUpResult && followUpResult.success === false ? { followUpWarning: followUpResult.error || "Retainer follow-up failed." } : {}),
    ...(keepJobBudget ? { keptJobBudget: true } : {}),
    ...(isSysAdmin ? { childRowNumbers: realChildNums } : {}),
    ...(reconcRes.mutRes?.updatedRevenue !== undefined ? { updatedRevenue: reconcRes.mutRes.updatedRevenue } : {}),
    ...(reconcRes.mutRes?.updatedRechargedExpenses !== undefined ? { updatedRechargedExpenses: reconcRes.mutRes.updatedRechargedExpenses } : {}),
    ...(reconcRes.mutRes?.unlinkExternalRevenue ? { unlinkedExternalRevenue: true } : {}),
    ...(reconcRes.mutRes?.updatedDirectCosts !== undefined ? { updatedDirectCosts: reconcRes.mutRes.updatedDirectCosts } : {}),
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    didInvalidateCache: Boolean(reconcRes?.didInvalidateCache),
  };
}

export async function moveAccountingItemToJobDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  itemType = "invoice",
  itemKey = "",
  sourceType = "auto",
  sourceJob = null,
  targetJob,
  updateJobRevenue = false,
  newJobRevenue,
  updateJobRecharged = false,
  newJobRecharged,
  keepJobRevenue = false,
  unlinkExternalRevenue = false,
  updateClientName = false,
  newClientName = "",
  updateJobName = false,
  newJobName = "",
  targetRowNumber = null,
  updateJobBudget = false,
  newJobBudget,
  keepJobBudget = false,
  updatePeriodDirectCost = false,
  newPeriodDirectCosts,
  retainerPeriodIndex = null,
  retainerRowOffset = null,
  retainerPeriodYm = "",
  retainerPeriodId = null,
  retainerFeeMode = "",
  newPeriodRevenue,
  newRetainerMonthlyFee,
  replacePlaceholderSlot = null,
  keepManualPlaceholders = false,
  isSysAdmin = false,
}) {
  const cleanKey = String(itemKey || "").trim().toLowerCase();
  if (!cleanKey) return { handled: false };

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const [catalogMod, workspacesMod] = await Promise.all([
    import("./accountingCatalogService.js"),
    import("./workspaces.js"),
  ]);
  const {
    buildUpdatedJobArraysFromRows_,
    findAvailableSlotInGroup_,
    resolveExplicitPlaceholderSlotInGroup_,
    buildInvoiceWriteValues_,
    buildExpenseWriteValues_,
    buildExpenseDescription_,
    applySlotWriteToGroup_,
    maybeRestoreRetainerSlot_,
    buildRevenueOrBudgetWrites_,
    syncPostMoveInvoiceRechargedInGroup_,
  } = catalogMod;
  const { parseOutgoingsNoteParts_, buildUpdatedCosNote_ } = workspacesMod;

  const targetMoveJobUuid = targetJob?.jobUuid && UUID_REGEX.test(String(targetJob.jobUuid)) ? String(targetJob.jobUuid) : "";
  const [confJobs, slotMap, tolerances] = await Promise.all([
    loadConfirmedJobsForCatalog_(sbCtx, supabase, targetMoveJobUuid),
    buildGlobalSlotPlacementsDirect_(sbCtx, supabase, itemType),
    getToleranceValues(null, sbCtx.masterSheetId || "", {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => null),
  ]);

  const matchedTargetJob = matchCatalogTargetJobDirect_(confJobs || [], targetJob);
  if (!matchedTargetJob) {
    throw Object.assign(new Error("Destination job could not be found in confirmed jobs."), { statusCode: 400 });
  }

  const jobPlacements = slotMap.get(cleanKey) || [];
  const otherJobPlacements = jobPlacements.filter((p) => p.job.id !== matchedTargetJob.id);

  let outgoingsMatches = [];
  let ogLookup = null;
  if (itemType === "directCost" && (sourceType === "outgoings" || otherJobPlacements.length === 0)) {
    const ogScan = await scanOutgoingsContractorsMapDirect_(sbCtx, supabase, parseOutgoingsNoteParts_);
    outgoingsMatches = ogScan.outgoingsByAppId.get(cleanKey) || [];
    ogLookup = ogScan.ogLookup;
  }

  // Case 1: Move from another Confirmed job (honoring explicit sourceJob for multi-job canonical splits)
  if (otherJobPlacements.length > 0 && sourceType !== "outgoings") {
    const reqSrcJobUuid = sourceJob?.jobUuid && UUID_REGEX.test(String(sourceJob.jobUuid)) ? String(sourceJob.jobUuid) : "";
    const reqSrcInvUuid = sourceJob?.invoiceUuid && UUID_REGEX.test(String(sourceJob.invoiceUuid)) ? String(sourceJob.invoiceUuid) : "";
    const reqSrcRowNum = Number(sourceJob?.rowNum || sourceJob?.rowNumber || 0) || 0;
    const matchedSourcePlacement =
      (reqSrcInvUuid ? otherJobPlacements.find((p) => p.slotRow?.id === reqSrcInvUuid) : null) ||
      (reqSrcJobUuid ? otherJobPlacements.find((p) => p.job?.id === reqSrcJobUuid) : null) ||
      (reqSrcRowNum > 0 ? otherJobPlacements.find((p) => Number(p.job?.sheet_row_num) === reqSrcRowNum) : null) ||
      (!reqSrcInvUuid && !reqSrcJobUuid && !(reqSrcRowNum > 0) ? otherJobPlacements[0] : null);
    if (!matchedSourcePlacement) {
      throw Object.assign(new Error("The specified source job no longer holds this item."), { statusCode: 409 });
    }
    const partialSourceJobRow = matchedSourcePlacement.job;
    const { data: primarySourceJobRow, error: srcJobLoadErr } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", partialSourceJobRow.id)
      .single();
    if (srcJobLoadErr || !primarySourceJobRow) {
      throw new Error(`Failed loading source job ${partialSourceJobRow.id}: ${srcJobLoadErr?.message || "not found"}`);
    }
    const sourcePlacements = otherJobPlacements.filter((p) => p.job.id === primarySourceJobRow.id);

    const preparedPlacements = sourcePlacements.map((p) => {
      const s = p.slotRow;
      const trancheVals = itemType === "invoice"
        ? [
          s.amount ?? "",
          stripSheetTextEscape(s.invoice_ref || ""),
          s.send_date ? (toSheetDateFormat(s.send_date) || s.send_date) : "",
          s.days_to_pay || 30,
          sanitizeFormulaInput(canonicalizeInvoiceStatus(s.status || "")),
          s.of_which_recharged || "",
          sanitizeFormulaInput(String(s.cost_month || "").trim()),
        ]
        : [
          sanitizeFormulaInput(String(s.description || "").trim()),
          Math.round((parseFloat(s.amount) || 0) * 100) / 100,
          String(s.vat_applicable || "").trim() || "No",
          s.received_date ? (toSheetDateFormat(s.received_date) || s.received_date) : "",
          s.days_to_pay || 30,
          sanitizeFormulaInput(canonicalizeExpenseStatus(s.status || "")),
          sanitizeFormulaInput(String(s.external_app_id || "").trim()),
        ];
      const dtStr = itemType === "invoice" ? s.send_date : s.received_date;
      const d = parseSheetDate(dtStr);
      const targetMonthKey = d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}` : "";
      const isCreditNote = itemType === "invoice" && Number(trancheVals[0] || 0) < -0.005;
      return {
        rowOffset: p.rowOffset,
        slotNum: p.slotNum,
        trancheVals,
        targetMonthKey,
        isCreditNote,
        accountingInvoiceId: itemType === "invoice" ? (s.accounting_invoice_id || null) : null,
        accountingLineIds: itemType === "invoice" ? extractJobInvoiceLineIds(s) : [],
        invoiceRef: itemType === "invoice" ? String(s.invoice_ref || "").trim() : "",
        extAppId: itemType !== "invoice" ? String(s.external_app_id || "").trim() : "",
        timingMeta: itemType === "invoice" ? snapshotMovedInvoiceTimingMeta(s) : snapshotMovedExpenseTimingMeta(s),
        allocatedInvoiceNumbers: [],
      };
    });

    if (itemType === "invoice" && preparedPlacements.some((p) => p.isCreditNote)) {
      try {
        const cnIds = preparedPlacements.filter((p) => p.isCreditNote && p.accountingInvoiceId).map((p) => p.accountingInvoiceId);
        const cnRefs = preparedPlacements.filter((p) => p.isCreditNote && !p.accountingInvoiceId && p.invoiceRef).map((p) => p.invoiceRef.replace(/^#/, ""));
        const p12Status = await checkPhase12Stage2SchemaStatus({ supabase });
        const selCols = p12Status.creditNoteMetaReady
          ? "id, invoice_number, credit_note_meta, raw_row"
          : "id, invoice_number, raw_row";
        const [byIdRes, byRefRes] = await Promise.all([
          cnIds.length > 0
            ? supabase.from("accounting_invoices").select(selCols).eq("client_id", sbCtx.clientId).in("id", cnIds)
            : Promise.resolve({ data: [] }),
          cnRefs.length > 0
            ? supabase.from("accounting_invoices").select(selCols).eq("client_id", sbCtx.clientId).eq("record_kind", "invoice").in("invoice_number", cnRefs)
            : Promise.resolve({ data: [] }),
        ]);
        const metaById = new Map();
        const metaByRef = new Map();
        for (const r of [...(byIdRes?.data || []), ...(byRefRes?.data || [])]) {
          const meta = extractCreditNoteMetaFromInvoiceRow(r);
          const allocs = Array.isArray(meta?.allocatedInvoiceNumbers)
            ? meta.allocatedInvoiceNumbers.map((x) => String(x || "").trim()).filter(Boolean)
            : [];
          if (allocs.length > 0) {
            if (r.id) metaById.set(r.id, allocs);
            const refNorm = String(r.invoice_number || "").replace(/^#/, "").trim().toLowerCase();
            if (refNorm && !PROTOTYPE_KEYS.has(refNorm)) metaByRef.set(refNorm, allocs);
          }
        }
        for (const p of preparedPlacements) {
          if (!p.isCreditNote) continue;
          const refNorm = String(p.invoiceRef || "").replace(/^#/, "").trim().toLowerCase();
          p.allocatedInvoiceNumbers = (p.accountingInvoiceId && metaById.get(p.accountingInvoiceId)) || metaByRef.get(refNorm) || [];
        }
      } catch { /* non-blocking lookup */ }
    }

    const [beforeMoveTgtBooking, beforeMoveSrcBooking] = await Promise.all([
      captureConfirmedJobBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, job: matchedTargetJob, tabName: "Confirmed" }),
      captureConfirmedJobBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, job: primarySourceJobRow, tabName: "Confirmed" }),
    ]);
    const tgtReconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job: matchedTargetJob,
      normalizeKind: itemType === "invoice" ? "invoice" : "expense",
      tolerances,
      repackSlots: true,
      skipCommit: true,
      mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, appendVirtualChildRow }) => {
        const movedSlotMeta = [];
        const movedTimingEntries = [];
        let usedMovePhSlot = false;
        for (const entry of preparedPlacements) {
          let slotMatch = null;
          if (!usedMovePhSlot && replacePlaceholderSlot) { slotMatch = resolveExplicitPlaceholderSlotInGroup_(group, itemType, replacePlaceholderSlot); if (slotMatch) usedMovePhSlot = true; }
          if (!slotMatch) slotMatch = findAvailableSlotInGroup_(group, itemType, entry.targetMonthKey, { keepManualPlaceholders: Boolean(keepManualPlaceholders || replacePlaceholderSlot), isCreditNote: entry.isCreditNote, allocatedInvoiceNumbers: entry.allocatedInvoiceNumbers });
          const vRow = slotMatch ? slotMatch.rowNum : appendVirtualChildRow();
          const vSlot = slotMatch ? slotMatch.slotNum : 1;
          const w = applySlotWriteToGroup_(group, itemType, vRow, vSlot, entry.trancheVals);
          if (w) applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, [w], "Confirmed");
          movedTimingEntries.push({
            rowOffset: Math.max(0, vRow - 2),
            slotIndex: Math.max(0, vSlot - 1),
            matchKey: itemType === "invoice" ? (entry.invoiceRef || "") : (entry.extAppId || ""),
            meta: entry.timingMeta,
          });
          if (itemType === "invoice" && (entry.accountingInvoiceId || (Array.isArray(entry.accountingLineIds) && entry.accountingLineIds.length > 0))) {
            movedSlotMeta.push({
              rowOffset: Math.max(0, vRow - 2),
              slotIndex: Math.max(0, vSlot - 1),
              invoiceRef: entry.invoiceRef || "",
              accountingInvoiceId: entry.accountingInvoiceId || null,
              accountingLineIds: Array.isArray(entry.accountingLineIds) ? entry.accountingLineIds : [],
            });
          }
        }
        if (itemType === "invoice") { const rechSync = syncPostMoveInvoiceRechargedInGroup_(group); if (rechSync.write) applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, [rechSync.write], "Confirmed"); }
        const formulaRowCase1 = isVariableRetainerRow(valuesGrid[1]) ? (formulasGrid[1] || null) : null;
        const { writes: budgetWrites, updatedRevenue, updatedDirectCosts } = buildRevenueOrBudgetWrites_(group, itemType, { updateJobRevenue, newJobRevenue, updateJobBudget, newJobBudget, formulaRow: formulaRowCase1, isCreditNotePlacement: itemType === "invoice" && preparedPlacements.some((p) => p.isCreditNote) });
        if (budgetWrites.length > 0) applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, budgetWrites, "Confirmed");
        return {
          updatedRevenue,
          updatedDirectCosts,
          movedSlotMeta,
          movedTimingEntries,
          effectiveBudgetOrRevenue: {
            [itemType === "invoice" ? "invoice" : "expense"]: itemType === "invoice" ? updatedRevenue : updatedDirectCosts,
          },
          valuesGridRef: valuesGrid,
        };
      },
    });

    if (!tgtReconcRes?.handled) return { handled: false };

    if (itemType === "invoice" && Array.isArray(tgtReconcRes.mutRes?.movedSlotMeta) && tgtReconcRes.mutRes.movedSlotMeta.length > 0) {
      await applyMovedInvoiceSlotMetadataDirect(supabase, sbCtx.clientId, tgtReconcRes.job.id, tgtReconcRes.mutRes.movedSlotMeta, tgtReconcRes.normRes?.relocations || []);
    }
    if (Array.isArray(tgtReconcRes.mutRes?.movedTimingEntries) && tgtReconcRes.mutRes.movedTimingEntries.length > 0) {
      await transferMovedSlotTimingAndTranches({
        supabase,
        clientId: sbCtx.clientId,
        targetJobId: tgtReconcRes.job.id,
        itemType,
        movedEntries: tgtReconcRes.mutRes.movedTimingEntries,
        relocations: tgtReconcRes.normRes?.relocations || [],
      });
    }

    const srcReconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job: primarySourceJobRow,
      normalizeKind: itemType === "invoice" ? "invoice" : "expense",
      tolerances,
      repackSlots: true,
      skipCommit: true,
      mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, notesGrid }) => {
        const auxWrites = [];
        let notesChanged = false;
        for (const entry of preparedPlacements) {
          const vSrcRow = Math.max(2, Math.min(group.lastRowNum, 2 + entry.rowOffset));
          const snapshot = valuesGrid[vSrcRow - 1] ? [...valuesGrid[vSrcRow - 1]] : null;
          const w = applySlotWriteToGroup_(group, itemType, vSrcRow, entry.slotNum, ["", "", "", "", "", "", ""]);
          const baseCol = itemType === "invoice"
            ? (entry.slotNum === 1 ? 41 : entry.slotNum === 2 ? 48 : 55)
            : (entry.slotNum === 1 ? 75 : entry.slotNum === 2 ? 82 : 89);
          if (clearSlotNotesInVirtualGrid_(notesGrid, vSrcRow - 1, baseCol, 7)) {
            notesChanged = true;
          }
          if (itemType === "invoice") {
            maybeRestoreRetainerSlot_(group, vSrcRow, entry.slotNum, w, auxWrites, snapshot, tolerances);
          }
          if (w) applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, [w], "Confirmed");
        }
        if (auxWrites.length > 0) applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, auxWrites, "Confirmed");
        return { notesChanged };
      },
    });

    const moveJobCommitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], {
      deferComparisonRecompute: true,
      ...(resolveStage2WriteMode_(sbCtx) === "pure_entity" ? { onlyCrossJobFormulas: true, editedJobId: tgtReconcRes.job.id } : {}),
      ...(tgtReconcRes.notesDidChange || srcReconcRes?.notesDidChange ? { notesChangedTabs: ["Confirmed"], allowClearAllNotesTabs: ["Confirmed"] } : {}),
    });
    await Promise.all([
      reconcileConfirmedJobBookingsAfterSafe({ supabase, sbCtx, jobId: tgtReconcRes.job.id, captured: beforeMoveTgtBooking }),
      reconcileConfirmedJobBookingsAfterSafe({ supabase, sbCtx, jobId: srcReconcRes?.job?.id || primarySourceJobRow.id, captured: beforeMoveSrcBooking }),
    ]);

    const realParent = parseValidSheetRow_(tgtReconcRes.job.sheet_row_num) ?? 2;
    const virtualRowsGrid = tgtReconcRes.mutRes?.valuesGridRef || [];
    const tgtSpan = Math.max(0, Number(tgtReconcRes.job.sheet_child_row_count) || 0);
    const realChildNums = Array.from({ length: tgtSpan }, (_, i) => realParent + 1 + i);
    const allRealRows = [realParent, ...realChildNums];
    const allRowsMapped = [];
    for (let i = 0; i < allRealRows.length; i++) {
      allRowsMapped[allRealRows[i] - 1] = virtualRowsGrid[1 + i] || [];
    }
    const updatedArrays = buildUpdatedJobArraysFromRows_(
      allRowsMapped,
      allRealRows,
      isFixedScheduleRetainer(virtualRowsGrid[1] || []),
      isSysAdmin
    );

    return {
      handled: true,
      success: true,
      movedFrom: "job",
      movedTrancheCount: preparedPlacements.length,
      sourceJobName: primarySourceJobRow.job_name || "",
      targetJobName: tgtReconcRes.job.job_name || "",
      updatedInvoices: updatedArrays.invoices,
      updatedDirectExpenses: updatedArrays.directExpenses,
      ...(tgtReconcRes.mutRes?.updatedRevenue !== undefined ? { updatedRevenue: tgtReconcRes.mutRes.updatedRevenue } : {}),
      ...(tgtReconcRes.mutRes?.updatedDirectCosts !== undefined ? { updatedDirectCosts: tgtReconcRes.mutRes.updatedDirectCosts } : {}),
      ...(keepJobBudget ? { keptJobBudget: true } : {}),
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      didInvalidateCache: Boolean(moveJobCommitRes?.didInvalidateCache),
      ...(await (async () => {
        if (
          (itemType === "directCost" && updatePeriodDirectCost && newPeriodDirectCosts !== undefined && newPeriodDirectCosts !== null) ||
          (itemType === "invoice" && retainerFeeMode === "from_month_onward" && Number(newRetainerMonthlyFee) > 0) ||
          (itemType === "invoice" && retainerFeeMode === "this_month_only" && newPeriodRevenue !== undefined && newPeriodRevenue !== null && Number.isFinite(Number(newPeriodRevenue)))
        ) {
          const { applyFixedRetainerPlacementFollowUpDirect } = await import("./relationalRetainersService.js");
          const fRes = await applyFixedRetainerPlacementFollowUpDirect({
            clientId: sbCtx.clientId,
            clientSheetId: sbCtx.clientSheetId || clientSheetId,
            masterSheetId: sbCtx.masterSheetId || masterSheetId,
            clientName: sbCtx.clientName || clientName,
            jobUuid: tgtReconcRes.job.id,
            retainerSeriesId: tgtReconcRes.job.retainer_series_id || null,
            retainerPeriodId,
            periodIndex: retainerPeriodIndex,
            rowOffset: retainerRowOffset,
            rowNum: targetRowNumber,
            periodYm: retainerPeriodYm,
            updatePeriodDirectCost: Boolean(updatePeriodDirectCost),
            newPeriodDirectCosts,
            retainerFeeMode: String(retainerFeeMode || ""),
            newPeriodRevenue,
            newRetainerMonthlyFee,
            isSysAdmin,
          }).catch((err) => ({ success: false, error: err?.message || "Failed applying retainer period update." }));
          return {
            retainerFollowUp: fRes,
            ...(fRes && fRes.success === false ? { followUpWarning: fRes.error || "Retainer follow-up failed." } : {}),
          };
        }
        return {};
      })()),
    };
  }

  // Case 2: Move direct cost from Contractors (Outgoings rows 13..110) onto target Confirmed job
  if (itemType === "directCost" && outgoingsMatches.length > 0) {
    const catalog = await loadAccountingDirectCostsDirect_(sbCtx, supabase, buildExpenseDescription_, { onlyKeys: [cleanKey] });
    const authItem = catalog.byKey.get(cleanKey);
    const firstMatch = outgoingsMatches[0];
    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const expPayload = authItem || {
      appId: firstMatch.block.appId,
      description: firstMatch.block.description,
      contactName: firstMatch.contractorName,
      amount: round2(outgoingsMatches.reduce((s, m) => s + (parseFloat(m.block.amount) || 0), 0)),
      vatAmount: 0,
      vatYesNo: "No",
      date: firstMatch.block.recDate,
      daysToPay: 30,
      status: firstMatch.block.status || "Received",
    };

    const targetMonthKey = (() => {
      const d = parseSheetDate(expPayload.date || "");
      return d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}` : "";
    })();

    // Step 1: Write destination Confirmed slot FIRST so Outgoings is never wiped if target write fails
    const beforeOutgTgtBooking = await captureConfirmedJobBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, job: matchedTargetJob, tabName: "Confirmed" });
    const tgtReconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job: matchedTargetJob,
      normalizeKind: "expense",
      tolerances,
      repackSlots: true,
      skipCommit: true,
      mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, headerRow, appendVirtualChildRow }) => {
        const slotMatch =
          (replacePlaceholderSlot ? resolveExplicitPlaceholderSlotInGroup_(group, "directCost", replacePlaceholderSlot) : null) ||
          findAvailableSlotInGroup_(group, "directCost", targetMonthKey, { keepManualPlaceholders: Boolean(keepManualPlaceholders || replacePlaceholderSlot) });
        const vRow = slotMatch ? slotMatch.rowNum : appendVirtualChildRow();
        const vSlot = slotMatch ? slotMatch.slotNum : 1;
        const slotVals = buildExpenseWriteValues_(expPayload);
        const w = applySlotWriteToGroup_(group, "directCost", vRow, vSlot, slotVals);
        if (w) applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, [w], "Confirmed");

        const formulaRowCase2 = isVariableRetainerRow(valuesGrid[1]) ? (formulasGrid[1] || null) : null;
        const { writes: budgetWrites, updatedDirectCosts } = buildRevenueOrBudgetWrites_(
          group,
          "directCost",
          { updateJobBudget, newJobBudget, formulaRow: formulaRowCase2 }
        );
        if (budgetWrites.length > 0) {
          const isJC = isJobCostingStyle({ headers: headerRow });
          const realParent = parseValidSheetRow_(matchedTargetJob.sheet_row_num) ?? 2;
          const fixedWrites = isJC
            ? budgetWrites.map((bw) => ({
              ...bw,
              values: (bw.values || []).map((/** @type {any[]} */ rv) =>
                rv.map((cv) => (typeof cv === "string" && cv.includes("I2") ? cv.replace(/\bI2\b/g, `I${realParent}`) : cv))
              ),
            }))
            : budgetWrites;
          applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, fixedWrites, "Confirmed");
        }
        return {
          updatedDirectCosts,
          effectiveBudgetOrRevenue: { expense: updatedDirectCosts },
          valuesGridRef: valuesGrid,
        };
      },
    });

    if (!tgtReconcRes?.handled) return { handled: false };

    // Step 2: Remove matching {App ID} blocks from Outgoings rows 13..110 + sync contractor_entries + Row 111 notes
    const cellMap = new Map();
    for (const m of outgoingsMatches) {
      const ck = `${m.ogRow.id}:${m.colIdx}`;
      if (!cellMap.has(ck)) cellMap.set(ck, m);
    }

    const isStage2Pure = resolveStage2WriteMode_(sbCtx) === "pure_entity";
    const [ymLookups, ogBpRes] = await Promise.all([
      loadClientYmLookups_(sbCtx, supabase),
      isStage2Pure ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Outgoings"),
    ]);
    let ogHeaderRow = Array.isArray(ogBpRes?.data?.values_grid?.[0]) ? ogBpRes.data.values_grid[0] : [];
    if (ogHeaderRow.length === 0 && ymLookups?.Outgoings?.colToYm instanceof Map) {
      ogHeaderRow = [];
      for (const [cIdx, ym] of ymLookups.Outgoings.colToYm.entries()) {
        ogHeaderRow[Number(cIdx)] = ym;
      }
    }

    const rowUpdatesByRow = new Map();
    const updatedCellsForEntries = [];
    const touchedCols = new Set();

    const cleanField = (v) => String(v ?? "").replace(/[{}\r\n]/g, " ").trim();
    for (const cm of cellMap.values()) {
      const ogId = cm.ogRow.id;
      if (!rowUpdatesByRow.has(ogId)) {
        rowUpdatesByRow.set(ogId, {
          og: cm.ogRow,
          monthlyAmounts: resolveSemanticMonthlyColMap_(cm.ogRow, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol),
          cellNotes: { ...(cm.ogRow.cell_notes || {}) },
          customFormulas: { ...(cm.ogRow.custom_formulas || {}) },
        });
      }
      const rec = rowUpdatesByRow.get(ogId);
      const remainingBlocks = (cm.parsedNote.blocks || []).filter((b) => String(b.appId || "").trim().toLowerCase() !== cleanKey);
      const blockStr = remainingBlocks
        .map((b) => {
          const safeId = cleanField(b.appId);
          const safeAmt = Number.isFinite(Number(b.amount)) ? Number(b.amount) : cleanField(b.amount);
          const safeStatus = cleanField(b.status);
          const safeRec = cleanField(b.recDate);
          const safePay = cleanField(b.payDate);
          const safeDesc = cleanField(b.description);
          return `{App ID: ${safeId}}{Amt: ${safeAmt}}{Status:${safeStatus ? " " + safeStatus : ""}}{Rec date:${safeRec ? " " + safeRec : ""}}{Pay date:${safePay ? " " + safePay : ""}}{Description:${safeDesc ? " " + safeDesc : ""}}`;
        })
        .join("\n");
      const noteStr = cm.parsedNote.topNote
        ? cm.parsedNote.topNote + (blockStr ? "\n" + blockStr : "")
        : blockStr;
      const cellTotal = round2(
        remainingBlocks.reduce((sum, b) => sum + (parseFloat(b?.amount) || 0), 0)
      );

      const cKey = String(cm.colIdx);
      if (cellTotal) rec.monthlyAmounts[cKey] = cellTotal;
      else delete rec.monthlyAmounts[cKey];
      if (noteStr) rec.cellNotes[cKey] = noteStr;
      else delete rec.cellNotes[cKey];
      delete rec.customFormulas[cKey];
      delete rec.customFormulas[`fg:${cKey}`];

      touchedCols.add(cm.colIdx);
      updatedCellsForEntries.push({
        outgoingItemId: cm.ogRow.id,
        rowNum: cm.sheetRow,
        colIdx: cm.colIdx,
        noteStr,
        customFormula: "",
      });
    }

    for (const rec of rowUpdatesByRow.values()) {
      const fakeOg = {
        ...rec.og,
        monthly_amounts: rec.monthlyAmounts,
        cell_notes: rec.cellNotes,
        custom_formulas: rec.customFormulas,
      };
      const sp = splitEntityFormulasAndNotes({
        entityType: "outgoing_item",
        record: fakeOg,
        tabName: "Outgoings",
        colToYm: ymLookups.Outgoings.colToYm,
      });
      const { error: ogUpdErr } = await supabase
        .from("pulse_outgoing_items")
        .update({
          monthly_amounts: rec.monthlyAmounts,
          monthly_ym_amounts: mergePreservedOutOfWindowYmMap_(rec.og.monthly_ym_amounts, convertColMapToYmMap(rec.monthlyAmounts, ymLookups.Outgoings.colToYm), ymLookups.Outgoings.ymToCol),
          custom_formulas: rec.customFormulas,
          field_formulas: sp.fieldFormulas,
          cell_notes: rec.cellNotes,
          field_notes: sp.fieldNotes,
        })
        .eq("id", rec.og.id)
        .eq("client_id", sbCtx.clientId);
      if (ogUpdErr) throw new Error(`Failed removing moved contractor cost from Outgoings row ${rec.og.sheet_row_num}: ${ogUpdErr.message}`);
    }

    await syncOutgoingsContractorEntriesForCells_(supabase, sbCtx, ymLookups, updatedCellsForEntries, ogHeaderRow);
    await recomputeMakingUpCosNotesForCols_(supabase, sbCtx, ymLookups, [...touchedCols]);

    const moveOutgCommitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed", "Outgoings", "OutgNotes"], {
      notesChangedTabs: ["Outgoings"],
      allowClearAllNotesTabs: ["Outgoings"],
      deferComparisonRecompute: true,
      ...(resolveStage2WriteMode_(sbCtx) === "pure_entity" ? { onlyCrossJobFormulas: true, editedJobId: tgtReconcRes.job.id } : {}),
    });
    await reconcileConfirmedJobBookingsAfterSafe({ supabase, sbCtx, jobId: tgtReconcRes.job.id, captured: beforeOutgTgtBooking });

    const realParent = parseValidSheetRow_(tgtReconcRes.job.sheet_row_num) ?? 2;
    const virtualRowsGrid = tgtReconcRes.mutRes?.valuesGridRef || [];
    const tgtSpan = Math.max(0, Number(tgtReconcRes.job.sheet_child_row_count) || 0);
    const realChildNums = Array.from({ length: tgtSpan }, (_, i) => realParent + 1 + i);
    const allRealRows = [realParent, ...realChildNums];
    const allRowsMapped = [];
    for (let i = 0; i < allRealRows.length; i++) {
      allRowsMapped[allRealRows[i] - 1] = virtualRowsGrid[1 + i] || [];
    }
    const updatedArrays = buildUpdatedJobArraysFromRows_(
      allRowsMapped,
      allRealRows,
      isFixedScheduleRetainer(virtualRowsGrid[1] || []),
      isSysAdmin
    );

    return {
      handled: true,
      success: true,
      movedFrom: "outgoings",
      movedTrancheCount: outgoingsMatches.length,
      contractorName: firstMatch.contractorName,
      targetJobName: tgtReconcRes.job.job_name || "",
      expPayload,
      updatedDirectExpenses: updatedArrays.directExpenses,
      ...(tgtReconcRes.mutRes?.updatedDirectCosts !== undefined ? { updatedDirectCosts: tgtReconcRes.mutRes.updatedDirectCosts } : {}),
      ...(keepJobBudget ? { keptJobBudget: true } : {}),
      clientId: sbCtx.clientId,
      outgoingItemId: firstMatch.outgoingItemId || firstMatch.item?.id || null,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      didInvalidateCache: Boolean(moveOutgCommitRes?.didInvalidateCache),
      ...(await (async () => {
        if (updatePeriodDirectCost && newPeriodDirectCosts !== undefined && newPeriodDirectCosts !== null) {
          const { applyFixedRetainerPlacementFollowUpDirect } = await import("./relationalRetainersService.js");
          const fRes = await applyFixedRetainerPlacementFollowUpDirect({
            clientId: sbCtx.clientId,
            clientSheetId: sbCtx.clientSheetId || clientSheetId,
            masterSheetId: sbCtx.masterSheetId || masterSheetId,
            clientName: sbCtx.clientName || clientName,
            jobUuid: tgtReconcRes.job.id,
            retainerSeriesId: tgtReconcRes.job.retainer_series_id || null,
            retainerPeriodId,
            periodIndex: retainerPeriodIndex,
            rowOffset: retainerRowOffset,
            rowNum: targetRowNumber,
            periodYm: retainerPeriodYm,
            updatePeriodDirectCost: true,
            newPeriodDirectCosts,
            isSysAdmin,
          }).catch((err) => ({ success: false, error: err?.message || "Failed applying retainer period update." }));
          return {
            retainerFollowUp: fRes,
            ...(fRes && fRes.success === false ? { followUpWarning: fRes.error || "Retainer follow-up failed." } : {}),
          };
        }
        return {};
      })()),
    };
  }

  throw Object.assign(new Error("Item was not found on another job or in Contractors. Please refresh and try again."), { statusCode: 404 });
}

export async function deleteJobDirect({
  clientSheetId,
  clientName,
  targetTab = "Confirmed",
  jobUuid = null,
  rowNum = null,
  checkCrmGuard = false,
  expectedEndClientName = "",
  expectedJobName = "",
  expectedProjectCode = "",
  allowFixedRetainerWithGuard = false,
  allowSingleVariableRetainerRow = true,
  sessionUser = null,
  sourceOrigin = "pma",
  bookingOptions = null,
  skipBookingReconcile = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  return await withDeferredClientCommit(sbCtx, async () => {
  const effectiveTab = String(targetTab || "").trim().toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
  const tabType = effectiveTab === "Pipeline" ? "pipeline" : "confirmed";
  const parsedRow = parseInt(rowNum, 10);
  const supabase = getSupabaseAdmin();

  const norm = (v) => String(v ?? "").trim().toLowerCase();
  const cleanCodeRaw = norm(expectedProjectCode);
  const cleanExpectedCode = ["-", "n/a", "none"].includes(cleanCodeRaw) ? "" : cleanCodeRaw;
  const matchesExpectedIdentity_ = (candidate) => {
    if (!candidate?.id) return false;
    if (expectedJobName && candidate.job_name && norm(expectedJobName) !== norm(candidate.job_name)) return false;
    if (expectedEndClientName && candidate.customer_name && norm(expectedEndClientName) !== norm(candidate.customer_name)) return false;
    if (cleanExpectedCode && candidate.project_code && cleanExpectedCode !== norm(candidate.project_code)) return false;
    return true;
  };

  let job = null;
  let rowMismatchCandidate = null;
  const hasExplicitUuid = Boolean(jobUuid && UUID_REGEX.test(String(jobUuid)));
  if (hasExplicitUuid) {
    const { data, error } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", tabType)
      .eq("id", jobUuid)
      .maybeSingle();
    if (error) throw new Error(`Failed loading job ${jobUuid}: ${error.message}`);
    job = data;
  } else if (!Number.isNaN(parsedRow) && parsedRow >= 2) {
    const { data, error } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", tabType)
      .eq("sheet_row_num", parsedRow)
      .maybeSingle();
    if (error) throw new Error(`Failed loading ${effectiveTab} row ${parsedRow}: ${error.message}`);
    if (data?.id && !matchesExpectedIdentity_(data)) {
      rowMismatchCandidate = data;
      job = null;
    } else {
      job = data;
    }
  }

  // Child-row guard & identity fallback by project code / client + job name when rowNum shifted or was omitted
  if (!job?.id && !hasExplicitUuid && (!Number.isNaN(parsedRow) || cleanExpectedCode || expectedJobName || expectedEndClientName)) {
    const tabJobs = [];
    for (let from = 0; ; from += 1000) {
      const { data, error: tabErr } = await supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", tabType)
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (tabErr) throw new Error(`Failed searching ${effectiveTab} jobs: ${tabErr.message}`);
      if (Array.isArray(data) && data.length > 0) tabJobs.push(...data);
      if (!Array.isArray(data) || data.length < 1000) break;
    }
    if (!Number.isNaN(parsedRow) && parsedRow >= 2) {
      const parentOfChild = (tabJobs || []).find((j) => {
        const sr = Number(j.sheet_row_num);
        const cc = Number(j.sheet_child_row_count) || 0;
        return Number.isInteger(sr) && sr >= 2 && cc > 0 && parsedRow > sr && parsedRow <= sr + cc;
      });
      if (parentOfChild) {
        return {
          handled: true,
          notFound: true,
          statusCode: 409,
          success: false,
          error: "Target row belongs to a child row of another job. Please refresh and try again.",
        };
      }
    }
    if (cleanExpectedCode) {
      job = (tabJobs || []).find((j) => norm(j.project_code) === cleanExpectedCode) || null;
    }
    if (!job && (expectedJobName || expectedEndClientName)) {
      const nc = norm(expectedEndClientName);
      const nj = norm(expectedJobName);
      job =
        (tabJobs || []).find((j) => (!nc || norm(j.customer_name) === nc) && (!nj || norm(j.job_name) === nj)) ||
        (!nc && nj ? ((tabJobs || []).filter((j) => norm(j.job_name) === nj).length === 1 ? (tabJobs || []).find((j) => norm(j.job_name) === nj) : null) : null);
    }
  }

  if (!job?.id && rowMismatchCandidate?.id) {
    throw Object.assign(new Error("Job data has changed since it was opened. Please refresh and try again."), { statusCode: 409 });
  }
  if (!job?.id) {
    return {
      handled: true,
      notFound: true,
      statusCode: 404,
      success: false,
      error: `Job "${expectedJobName || "record"}" was not found in ${effectiveTab} — it may have already been removed.`,
    };
  }
  const varTagRaw = job.uneven_split || job.raw_scalars?.["30"] || job.job_name;
  if (!allowSingleVariableRetainerRow && parseVariableRetainerTag(varTagRaw)) {
    return { handled: false };
  }

  const jobEffectiveTab = job.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
  if (!matchesExpectedIdentity_(job)) {
    throw Object.assign(new Error("Job data has changed since it was opened. Please refresh and try again."), { statusCode: 409 });
  }

  if (checkCrmGuard) {
    if (job.extra_fields?._externalLinks?.crmDealId) {
      return {
        handled: true,
        blockedByCrmGuard: true,
        statusCode: 409,
        success: false,
        error: "Cannot delete a job synced from your CRM. Update or remove the deal in your CRM instead.",
      };
    }
    const { data: linkedDeal } = await supabase
      .from("crm_deals_raw")
      .select("id")
      .eq("client_id", sbCtx.clientId)
      .eq("matched_job_id", job.id)
      .limit(1)
      .maybeSingle();
    if (linkedDeal?.id) {
      return {
        handled: true,
        blockedByCrmGuard: true,
        statusCode: 409,
        success: false,
        error: "Cannot delete a job linked to a CRM deal. Update or remove the deal in your CRM instead.",
      };
    }
    const crmLock = await resolveCrmSyncLockStateDirect_(sbCtx, jobEffectiveTab, job);
    if (crmLock.isCrmSynced) {
      return {
        handled: true,
        blockedByCrmGuard: true,
        statusCode: 409,
        success: false,
        error: `Cannot delete a job synced with ${getCrmDisplayName(crmLock.crmTool)}. Update or remove the deal in your CRM instead.`,
      };
    }
  }

  const [{ data: invRows }, { data: expRows }] = await Promise.all([
    supabase
      .from("pulse_job_invoices")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id),
    supabase
      .from("pulse_job_expenses")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id),
  ]);

  const childCount = Math.max(0, Number(job.sheet_child_row_count) || 0);
  const validJobRow = parseValidSheetRow_(job.sheet_row_num);
  const rowsToClear = validJobRow !== null ? Array.from({ length: childCount + 1 }, (_, i) => validJobRow + i) : [];

  if (allowFixedRetainerWithGuard) {
    for (const inv of invRows || []) {
      const ref = String(inv.invoice_ref || "").trim();
      const st = String(inv.status || "").trim();
      const stLower = st.toLowerCase();
      if ((ref && !isPlaceholderInvoice(ref, st)) || stLower.includes("sent") || stLower.includes("paid")) {
        const errRow = validJobRow !== null ? validJobRow + Number(inv.row_offset || 0) : null;
        throw Object.assign(
          new Error(`Cannot delete retainer: Found real invoice "${ref || st}"${errRow !== null ? ` on row ${errRow}` : ""}`),
          { statusCode: 400 }
        );
      }
    }
    for (const exp of expRows || []) {
      const id = String(exp.external_app_id || "").trim();
      const desc = String(exp.description || "").trim();
      const st = String(exp.status || "").trim();
      const stLower = st.toLowerCase();
      if ((id && !isPlaceholderExpense(id, desc, st)) || stLower === "paid" || stLower === "received") {
        const errRow = validJobRow !== null ? validJobRow + Number(exp.row_offset || 0) : null;
        throw Object.assign(
          new Error(`Cannot delete retainer: Found real expense "${desc || id}"${errRow !== null ? ` on row ${errRow}` : ""}`),
          { statusCode: 400 }
        );
      }
    }
  }

  const unassignedInvoices = [];
  for (const inv of invRows || []) {
    const ref = String(inv.invoice_ref || "").trim();
    const st = String(inv.status || "").trim();
    if (ref && !isPlaceholderInvoice(ref, st)) {
      unassignedInvoices.push({
        invoiceNo: ref,
        amount: parseNumericOrDefault_(inv.amount, 0),
        sentDate: inv.send_date || "",
        status: st,
        slotNum: Number(inv.slot_index || 0) + 1,
        rowNum: validJobRow !== null ? validJobRow + Number(inv.row_offset || 0) : null,
      });
    }
  }

  const beforeDelJobBooking = !skipBookingReconcile && jobEffectiveTab === "Confirmed" ? await captureConfirmedJobBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, job, tabName: jobEffectiveTab }) : null;
  await bumpCrossInstanceTabRevision_(sbCtx.clientName, "client", jobEffectiveTab).catch(() => { });

  const childDelResults = await Promise.all([
    supabase
      .from("pulse_sheet_bridge_layout_map")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("tab_name", jobEffectiveTab)
      .eq("entity_id", job.id),
    supabase
      .from("pulse_sheet_bridge_layout_map")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("tab_name", jobEffectiveTab)
      .eq("parent_entity_id", job.id),
    supabase
      .from("pulse_retainer_periods")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id),
    supabase
      .from("pulse_job_invoices")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id),
    supabase
      .from("pulse_job_expenses")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id),
    supabase
      .from("pulse_notes")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id),
  ]);
  for (const delRes of childDelResults) {
    if (delRes?.error) {
      throw new Error(`Failed deleting job child records: ${delRes.error.message}`);
    }
  }

  const { error: delJobErr } = await supabase
    .from("pulse_jobs")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("id", job.id);
  if (delJobErr) throw new Error(`Failed deleting job: ${delJobErr.message}`);

  if (job.retainer_series_id) {
    const { count } = await supabase
      .from("pulse_jobs")
      .select("id", { count: "exact", head: true })
      .eq("client_id", sbCtx.clientId)
      .eq("retainer_series_id", job.retainer_series_id);
    if ((count || 0) === 0) {
      const { error: delSerErr } = await supabase.from("pulse_retainer_series").delete().eq("client_id", sbCtx.clientId).eq("id", job.retainer_series_id);
      if (delSerErr) throw new Error(`Failed deleting orphan retainer series: ${delSerErr.message}`);
    }
  }

  // Trigger commission projection sync if the deleted job carried commission agreements
  let delJobTabs = [jobEffectiveTab];
  try {
    const { data: hadComm } = await supabase
      .from("pulse_job_commissions")
      .select("id")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .limit(1);
    void hadComm;
    const { syncClientCommissionsBeforeRecalc } = await import("./commissionsService.js");
    const cRes = await syncClientCommissionsBeforeRecalc(supabase, sbCtx.clientId, { clientName: sbCtx.clientName });
    if (Array.isArray(cRes?.dirtyDomains)) {
      for (const t of cRes.dirtyDomains) if (t && !delJobTabs.includes(t)) delJobTabs.push(t);
    }
  } catch { }
  const bookingReconciled = beforeDelJobBooking ? await reconcileDeletedConfirmedJobOrSeriesSafe({ supabase, sbCtx, beforeSnapshot: beforeDelJobBooking.beforeSnapshot, tenantKeyInfo: beforeDelJobBooking.tki, sessionUser, sourceOrigin, bookingOptions, skipCacheAndDirty: true }) : false;
  const delJobCommitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, delJobTabs, { deferComparisonRecompute: true, editedJobId: job.id });
  const unassignedExpenses = [];
  for (const exp of expRows || []) {
    const extId = String(exp.external_app_id || "").trim();
    const desc = String(exp.description || "").trim();
    const st = String(exp.status || "").trim();
    if (extId && !isPlaceholderExpense(extId, desc, st)) {
      unassignedExpenses.push({
        appId: extId,
        description: desc,
        amount: parseNumericOrDefault_(exp.amount, 0),
        status: st,
        slotNum: Number(exp.slot_index || 0) + 1,
        rowNum: validJobRow !== null ? validJobRow + Number(exp.row_offset || 0) : null,
      });
    }
  }

  return {
    handled: true,
    success: true,
    deletedRowNumber: validJobRow,
    clearedRowsCount: rowsToClear.length > 0 ? rowsToClear.length : 1 + childCount,
    rowsToClear,
    jobUuid: job.id,
    tabName: jobEffectiveTab,
    endClient: job.customer_name || "",
    jobName: job.job_name || "",
    unassignedInvoices,
    unassignedExpenses,
    bookingReconciled,
    didInvalidateCache: Boolean(delJobCommitRes?.didInvalidateCache),
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
  });
}

export async function deleteVariableRetainerSeriesDirect({
  clientSheetId,
  clientName,
  jobUuid = null,
  retainerSeriesId = null,
  rowNum = null,
  seriesName = "",
  endClientName = "",
  checkCrmGuard = false,
  sessionUser = null,
  sourceOrigin = "pma",
  bookingOptions = null,
  skipBookingReconcile = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const norm = (v) => String(v ?? "").trim().toLowerCase();
  const parsedRow = parseInt(rowNum, 10);

  const confirmedJobs = [];
  for (let from = 0; ; from += 1000) {
    const { data, error: jobsErr } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (jobsErr) throw new Error(`Failed loading Confirmed jobs: ${jobsErr.message}`);
    if (Array.isArray(data) && data.length > 0) confirmedJobs.push(...data);
    if (!Array.isArray(data) || data.length < 1000) break;
  }

  const confirmedSeries = [];
  for (let from = 0; ; from += 1000) {
    const { data, error: serErr } = await supabase
      .from("pulse_retainer_series")
      .select("id, series_type, series_name")
      .eq("client_id", sbCtx.clientId)
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (serErr) break;
    if (Array.isArray(data) && data.length > 0) confirmedSeries.push(...data);
    if (!Array.isArray(data) || data.length < 1000) break;
  }
  const seriesTypeById = new Map(confirmedSeries.map((s) => [s.id, String(s.series_type || "").trim().toLowerCase()]));
  const variableSeriesIds = new Set(
    confirmedSeries.filter((s) => String(s.series_type || "").trim().toLowerCase() === "variable").map((s) => s.id)
  );

  let anchorJob = null;
  if (jobUuid && UUID_REGEX.test(String(jobUuid))) {
    anchorJob = (confirmedJobs || []).find((j) => j.id === jobUuid) || null;
  }
  if (!anchorJob && retainerSeriesId && UUID_REGEX.test(String(retainerSeriesId))) {
    anchorJob = (confirmedJobs || []).find((j) => j.retainer_series_id === retainerSeriesId) || null;
  }
  if (!anchorJob && !Number.isNaN(parsedRow) && parsedRow >= 2) {
    anchorJob = (confirmedJobs || []).find((j) => Number(j.sheet_row_num) === parsedRow) || null;
  }

  const anchorTag = parseVariableRetainerTag(anchorJob?.uneven_split || anchorJob?.raw_scalars?.["30"] || anchorJob?.job_name);
  if (anchorJob) {
    const anchorSeriesType = anchorJob.retainer_series_id ? seriesTypeById.get(anchorJob.retainer_series_id) : "";
    if (!anchorTag && anchorSeriesType !== "variable") {
      return { handled: false };
    }
  }
  if (retainerSeriesId && seriesTypeById.has(retainerSeriesId) && seriesTypeById.get(retainerSeriesId) !== "variable" && !anchorTag) {
    return { handled: false };
  }

  const targetSeriesId = retainerSeriesId || anchorJob?.retainer_series_id || null;
  const targetSeriesLower = norm(anchorTag?.seriesName || seriesName || "");
  const targetClientLower = norm(anchorJob?.customer_name || endClientName);

  if (!targetSeriesId && !targetSeriesLower) {
    return { handled: true, notFound: true, invalidSeries: true };
  }

  const seriesJobs = (confirmedJobs || []).filter((j) => {
    const jTag = parseVariableRetainerTag(j.uneven_split || j.raw_scalars?.["30"] || j.job_name);
    const isVarJob = Boolean(jTag) || (j.retainer_series_id && variableSeriesIds.has(j.retainer_series_id));
    if (!isVarJob) return false;
    if (targetSeriesId && j.retainer_series_id === targetSeriesId) return true;
    if (!jTag || !targetSeriesLower) return false;
    const sameClient = Boolean(targetClientLower) && norm(j.customer_name) === targetClientLower;
    return sameClient && norm(jTag.seriesName) === targetSeriesLower;
  });

  if (seriesJobs.length === 0) {
    return { handled: true, notFound: true };
  }

  const seriesJobIds = seriesJobs.map((j) => j.id);
  const jobById = new Map(seriesJobs.map((j) => [j.id, j]));

  if (checkCrmGuard) {
    if (seriesJobs.some((j) => j.extra_fields?._externalLinks?.crmDealId)) {
      return {
        handled: true,
        blockedByCrmGuard: true,
        statusCode: 409,
        success: false,
        error: "Cannot delete a retainer synced from your CRM. Update or remove the deal in your CRM instead.",
      };
    }
    const { data: linkedDeal } = await supabase
      .from("crm_deals_raw")
      .select("id")
      .eq("client_id", sbCtx.clientId)
      .in("matched_job_id", seriesJobIds)
      .limit(1)
      .maybeSingle();
    if (linkedDeal?.id) {
      return {
        handled: true,
        blockedByCrmGuard: true,
        statusCode: 409,
        success: false,
        error: "Cannot delete a retainer linked to a CRM deal. Update or remove the deal in your CRM instead.",
      };
    }
    const crmLock = await resolveCrmSyncLockStateDirect_(sbCtx, "Confirmed", seriesJobs[0]);
    if (crmLock.isCrmSynced) {
      return {
        handled: true,
        blockedByCrmGuard: true,
        statusCode: 409,
        success: false,
        error: `Cannot delete a retainer synced with ${getCrmDisplayName(crmLock.crmTool)}. Update or remove the deal in your CRM instead.`,
      };
    }
  }

  const [{ data: seriesInvs, error: invErr }, { data: seriesExps, error: expErr }] = await Promise.all([
    fetchAllPagedRows((f, t) => supabase.from("pulse_job_invoices").select("*").eq("client_id", sbCtx.clientId).in("job_id", seriesJobIds).order("id", { ascending: true }).range(f, t)),
    fetchAllPagedRows((f, t) => supabase.from("pulse_job_expenses").select("*").eq("client_id", sbCtx.clientId).in("job_id", seriesJobIds).order("id", { ascending: true }).range(f, t)),
  ]);
  if (invErr) throw new Error(`Failed checking variable retainer invoices: ${invErr.message}`);
  if (expErr) throw new Error(`Failed checking variable retainer expenses: ${expErr.message}`);

  for (const inv of seriesInvs || []) {
    const ref = String(inv.invoice_ref || "").trim();
    const st = String(inv.status || "").trim();
    const stLower = st.toLowerCase();
    if ((ref && !isPlaceholderInvoice(ref, st)) || stLower.includes("sent") || stLower.includes("paid")) {
      const j = jobById.get(inv.job_id);
      const validJRow = parseValidSheetRow_(j?.sheet_row_num);
      const rNum = validJRow !== null ? validJRow + Number(inv.row_offset || 0) : null;
      throw Object.assign(
        new Error("Cannot delete this variable retainer because it has actual invoices or expenses assigned to it."),
        { statusCode: 400, detailError: `Cannot delete variable retainer: Found real invoice "${ref || st}"${rNum !== null ? ` on row ${rNum}` : ""}` }
      );
    }
  }
  for (const exp of seriesExps || []) {
    const id = String(exp.external_app_id || "").trim();
    const desc = String(exp.description || "").trim();
    const st = String(exp.status || "").trim();
    const stLower = st.toLowerCase();
    if ((id && !isPlaceholderExpense(id, desc, st)) || stLower === "paid" || stLower === "received") {
      const j = jobById.get(exp.job_id);
      const validJRow = parseValidSheetRow_(j?.sheet_row_num);
      const rNum = validJRow !== null ? validJRow + Number(exp.row_offset || 0) : null;
      throw Object.assign(
        new Error("Cannot delete this variable retainer because it has actual invoices or expenses assigned to it."),
        { statusCode: 400, detailError: `Cannot delete variable retainer: Found real expense "${desc || id}"${rNum !== null ? ` on row ${rNum}` : ""}` }
      );
    }
  }

  const rowsToClear = [];
  let totalLogicalRows = 0;
  for (const j of seriesJobs) {
    const baseRow = parseValidSheetRow_(j.sheet_row_num);
    const ch = Math.max(0, Number(j.sheet_child_row_count) || 0);
    totalLogicalRows += 1 + ch;
    if (baseRow !== null) {
      for (let off = 0; off <= ch; off++) rowsToClear.push(baseRow + off);
    }
  }

  const beforeDelSeriesBooking = !skipBookingReconcile ? await captureConfirmedSeriesBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, retainerSeriesId: targetSeriesId, seriesJobs, fallbackJob: seriesJobs[0] }) : null;
  await bumpCrossInstanceTabRevision_(sbCtx.clientName, "client", "Confirmed").catch(() => { });

  const childDelResults = await Promise.all([
    supabase
      .from("pulse_sheet_bridge_layout_map")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("tab_name", "Confirmed")
      .in("entity_id", seriesJobIds),
    supabase
      .from("pulse_sheet_bridge_layout_map")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("tab_name", "Confirmed")
      .in("parent_entity_id", seriesJobIds),
    supabase
      .from("pulse_retainer_periods")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("job_id", seriesJobIds),
    supabase
      .from("pulse_job_invoices")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("job_id", seriesJobIds),
    supabase
      .from("pulse_job_expenses")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("job_id", seriesJobIds),
    supabase
      .from("pulse_notes")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("job_id", seriesJobIds),
  ]);
  for (const delRes of childDelResults) {
    if (delRes?.error) {
      throw new Error(`Failed deleting variable retainer child records: ${delRes.error.message}`);
    }
  }

  const { error: delJobsErr } = await supabase
    .from("pulse_jobs")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .in("id", seriesJobIds);
  if (delJobsErr) throw new Error(`Failed deleting variable retainer jobs: ${delJobsErr.message}`);

  const distinctSeriesIds = [...new Set(seriesJobs.map((j) => j.retainer_series_id).filter(Boolean))];
  for (const sId of distinctSeriesIds) {
    const { count } = await supabase
      .from("pulse_jobs")
      .select("id", { count: "exact", head: true })
      .eq("client_id", sbCtx.clientId)
      .eq("retainer_series_id", sId);
    if ((count || 0) === 0) {
      const { error: delSerErr } = await supabase.from("pulse_retainer_series").delete().eq("client_id", sbCtx.clientId).eq("id", sId);
      if (delSerErr) throw new Error(`Failed deleting orphan retainer series: ${delSerErr.message}`);
    }
  }

  let delSerTabs = ["Confirmed"];
  try {
    const { syncClientCommissionsBeforeRecalc } = await import("./commissionsService.js");
    const cRes = await syncClientCommissionsBeforeRecalc(supabase, sbCtx.clientId, { clientName: sbCtx.clientName });
    if (Array.isArray(cRes?.dirtyDomains)) {
      for (const t of cRes.dirtyDomains) if (t && !delSerTabs.includes(t)) delSerTabs.push(t);
    }
  } catch { }
  const bookingReconciled = beforeDelSeriesBooking ? await reconcileDeletedConfirmedJobOrSeriesSafe({ supabase, sbCtx, beforeSnapshot: beforeDelSeriesBooking.beforeSnapshot, tenantKeyInfo: beforeDelSeriesBooking.tki, sessionUser, sourceOrigin, bookingOptions, skipCacheAndDirty: true }) : false;
  await commitDirectRelationalProjectionToEngine_(sbCtx, delSerTabs, { deferComparisonRecompute: true });
  return {
    handled: true,
    success: true,
    bookingReconciled,
    clearedRowsCount: rowsToClear.length > 0 ? rowsToClear.length : totalLogicalRows,
    rowsToClear: rowsToClear.sort((a, b) => a - b),
    seriesJobIds,
    endClient: seriesJobs[0]?.customer_name || endClientName || "",
    seriesName: anchorTag?.seriesName || seriesName || "",
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}


const formatTablePctCellText_ = (val, fallback = "") => {
  if (val === undefined || val === null || String(val).trim() === "") return fallback;
  if (typeof val === "number" && Number.isFinite(val)) {
    return `${Math.round(val * 10000) / 100}%`;
  }
  const s = String(val).trim();
  return s || fallback;
};


const isEmptyObj_ = (obj) => !obj || typeof obj !== "object" || Object.keys(obj).length === 0;

export async function saveTableDataDirect({
  clientSheetId,
  clientName,
  cellWrites = [],
  entityWrites = [],
  confirmFormulaOverride = false,
  isSysAdmin = false,
  thousandsSeparator = null,
  skipCommit = false,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };
  const hasCellWrites = Array.isArray(cellWrites) && cellWrites.length > 0;
  const hasEntityWrites = Array.isArray(entityWrites) && entityWrites.length > 0;
  if (!hasCellWrites && !hasEntityWrites) {
    return { handled: true, success: true, updatedCount: 0, clientName: sbCtx.clientName, masterSheetId: sbCtx.masterSheetId };
  }

  const supabase = getSupabaseAdmin();
  const [ymLookups, tkiTable] = await Promise.all([
    loadClientYmLookups_(sbCtx, supabase).catch(() => null),
    thousandsSeparator ? Promise.resolve(null) : loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);
  const effTableSep =
    thousandsSeparator ||
    tkiTable?.thousands_separator ||
    (String(tkiTable?.currency_symbol || "").trim() === "€" ? "." : null);
  const affectedTabs = [];
  let entityWriteCount = 0;

  // Semantic-first entity writes (coordinate-free Salaries / Outgoings / NBtoFind mutations)
  if (hasEntityWrites) {
    const preloadedEntities = [];
    const loadedEntityCache = new Map();
    const entityConflictsByTab = { Salaries: [], Outgoings: [], NBtoFind: [] };
    for (const ew of entityWrites) {
      if (!ew || typeof ew !== "object") continue;
      if (ew.employeeUuid && UUID_REGEX.test(String(ew.employeeUuid))) {
        const cacheK = `emp:${ew.employeeUuid}`;
        let emp = loadedEntityCache.get(cacheK);
        if (!emp) {
          const { data } = await supabase
            .from("pulse_employees")
            .select("*")
            .eq("id", ew.employeeUuid)
            .eq("client_id", sbCtx.clientId)
            .maybeSingle();
          emp = data || null;
          if (emp?.id) loadedEntityCache.set(cacheK, emp);
        }
        if (!emp?.id) continue;
        preloadedEntities.push({ kind: "employee", ew, rec: emp });
        if (ew.monthlyYmValues && typeof ew.monthlyYmValues === "object") {
          const { customFormulas } = hydrateEntityFormulasAndNotes_(emp, { entityType: "employee", ymLookup: ymLookups?.Salaries });
          for (const [k, rawVal] of Object.entries(ew.monthlyYmValues)) {
            if (PROTOTYPE_KEYS.has(k)) continue;
            const cIdx = ymLookups?.Salaries?.keyToCol?.get(k);
            entityConflictsByTab.Salaries.push({
              rowNum: emp.sheet_row_num ?? 4,
              colIdx0: Number.isInteger(cIdx) ? cIdx : -1,
              colLetter: Number.isInteger(cIdx) ? colIdxToLetter_(cIdx) : k,
              fieldName: `${emp.employee_name || "Employee"} (${k})`,
              existingFormula: (Number.isInteger(cIdx) ? customFormulas[String(cIdx)] : "") || emp.field_formulas?.[`ym:${k}`] || "",
              incomingVal: sanitizeFormulaInput(rawVal ?? ""),
              existingVal: emp.monthly_ym_overrides?.[k] ?? "",
            });
          }
        }
      } else if (ew.outgoingItemUuid && UUID_REGEX.test(String(ew.outgoingItemUuid))) {
        const cacheK = `og:${ew.outgoingItemUuid}`;
        let og = loadedEntityCache.get(cacheK);
        if (!og) {
          const { data } = await supabase
            .from("pulse_outgoing_items")
            .select("*")
            .eq("id", ew.outgoingItemUuid)
            .eq("client_id", sbCtx.clientId)
            .maybeSingle();
          og = data || null;
          if (og?.id) loadedEntityCache.set(cacheK, og);
        }
        if (!og?.id) continue;
        preloadedEntities.push({ kind: "outgoing_item", ew, rec: og });
        if (ew.monthlyYmValues && typeof ew.monthlyYmValues === "object") {
          const { customFormulas } = hydrateEntityFormulasAndNotes_(og, { entityType: "outgoing_item", ymLookup: ymLookups?.Outgoings });
          for (const [ym, rawVal] of Object.entries(ew.monthlyYmValues)) {
            if (PROTOTYPE_KEYS.has(ym)) continue;
            const cIdx = ymLookups?.Outgoings?.ymToCol?.get(ym);
            entityConflictsByTab.Outgoings.push({
              rowNum: og.sheet_row_num ?? 126,
              colIdx0: Number.isInteger(cIdx) ? cIdx : -1,
              colLetter: Number.isInteger(cIdx) ? colIdxToLetter_(cIdx) : ym,
              fieldName: `${og.name || "Outgoings"} (${ym})`,
              existingFormula: (Number.isInteger(cIdx) ? customFormulas[String(cIdx)] : "") || og.field_formulas?.[`ym:${ym}`] || "",
              incomingVal: sanitizeFormulaInput(rawVal ?? ""),
              existingVal: og.monthly_ym_amounts?.[ym] ?? "",
            });
          }
        }
      } else if (ew.nbFieldKey && ew.monthlyYmValues && typeof ew.monthlyYmValues === "object") {
        const cacheK = `nb:singleton`;
        let nbRec = loadedEntityCache.get(cacheK);
        if (!nbRec) {
          const { data } = await supabase.from("pulse_nb_to_find").select("*").eq("client_id", sbCtx.clientId).maybeSingle();
          nbRec = data || null;
          if (nbRec?.id) loadedEntityCache.set(cacheK, nbRec);
        }
        if (!nbRec?.id) continue;
        preloadedEntities.push({ kind: "nb_to_find", ew, rec: nbRec });
        const semPrefix = `${ew.nbFieldKey}_ym`;
        for (const [ym, rawVal] of Object.entries(ew.monthlyYmValues)) {
          if (PROTOTYPE_KEYS.has(ym)) continue;
          const cIdx = ymLookups?.NBtoFind?.ymToCol?.get(ym);
          entityConflictsByTab.NBtoFind.push({
            rowNum: 3,
            colIdx0: Number.isInteger(cIdx) ? cIdx : -1,
            colLetter: Number.isInteger(cIdx) ? colIdxToLetter_(cIdx) : ym,
            fieldName: `NB to find (${ym})`,
            existingFormula: nbRec.field_formulas?.[`${semPrefix}:${ym}`] || "",
            incomingVal: sanitizeFormulaInput(rawVal ?? ""),
            existingVal: nbRec[`ym_${ew.nbFieldKey}`]?.[ym] ?? "",
          });
        }
      }
    }

    const pendingEntityOverrides = [];
    for (const [tabName, edits] of Object.entries(entityConflictsByTab)) {
      if (!edits.length) continue;
      const { conflicts, overridesToRecord, warningResponse } = detectNonJobExternalFormulaConflicts_({
        tabName,
        edits,
        isSysAdmin,
      });
      if (conflicts.length > 0 && !confirmFormulaOverride) {
        return warningResponse;
      }
      if (conflicts.length > 0 && overridesToRecord.length > 0) {
        pendingEntityOverrides.push({ tabName, overridesToRecord });
      }
    }

    const coalescedUpdates = new Map();
    const queueCoalescedUpdate_ = (table, id, patch, errorLabel, scopeClientId = false) => {
      const key = `${table}:${id}`;
      const existing = coalescedUpdates.get(key);
      if (existing) {
        existing.patch = { ...existing.patch, ...patch };
      } else {
        coalescedUpdates.set(key, { table, id, patch: { ...patch }, errorLabel, scopeClientId });
      }
    };

    for (const { kind, ew, rec } of preloadedEntities) {
      if (kind === "employee") {
        const emp = rec;
        const patch = { ...(ew.fields || {}) };
        if (ew.monthlyYmValues && typeof ew.monthlyYmValues === "object") {
          const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(emp, { entityType: "employee", ymLookup: ymLookups?.Salaries });
          const nextYm = { ...(emp.monthly_ym_overrides || {}) };
          const nextCols = resolveSemanticSalariesColMap_(emp, "monthly_ym_overrides", "monthly_overrides", ymLookups?.Salaries);
          const nextFf = emp.field_formulas && typeof emp.field_formulas === "object" ? { ...emp.field_formulas } : {};
          const empRowNum = toPositiveRowNum(emp.sheet_row_num);
          const effRow0 = empRowNum !== null ? empRowNum - 1 : 3;
          for (const [k, rawVal] of Object.entries(ew.monthlyYmValues)) {
            if (PROTOTYPE_KEYS.has(k)) continue;
            const sanVal = sanitizeFormulaInput(rawVal ?? "");
            const cIdx = ymLookups?.Salaries?.keyToCol?.get(k);
            if (sanVal === "" || rawVal === null) {
              delete nextYm[k];
              if (Number.isInteger(cIdx)) {
                delete nextCols[String(cIdx)];
                delete customFormulas[String(cIdx)];
              }
              delete nextFf[`ym:${k}`];
            } else if (Number.isInteger(cIdx)) {
              applyNormalizedCellWrite_(nextCols, customFormulas, String(cIdx), "Salaries", effRow0, cIdx, sanVal, {
                thousandsSeparator: effTableSep,
              });
              nextYm[k] = nextCols[String(cIdx)] ?? sanVal;
            } else {
              const tV = {};
              const tF = {};
              applyNormalizedCellWrite_(tV, tF, k, "Salaries", effRow0, 11, sanVal, {
                thousandsSeparator: effTableSep,
              });
              if (Object.prototype.hasOwnProperty.call(tV, k) && tV[k] !== "") nextYm[k] = tV[k];
              else delete nextYm[k];
              if (tF[k]) nextFf[`ym:${k}`] = tF[k];
              else delete nextFf[`ym:${k}`];
            }
          }
          const split = splitEntityFormulasAndNotes({
            entityType: "employee",
            record: { custom_formulas: customFormulas, cell_notes: cellNotes, field_formulas: nextFf, field_notes: emp.field_notes },
            tabName: "Salaries",
            colToYm: ymLookups?.Salaries?.colToKey,
          });
          patch.monthly_overrides = nextCols;
          patch.monthly_ym_overrides = mergePreservedOutOfWindowSalariesYmMap_(
            nextYm,
            convertSalariesColMapToSemanticMap(nextCols, ymLookups?.Salaries),
            ymLookups?.Salaries?.baseYmToCol
          );
          patch.custom_formulas = customFormulas;
          patch.cell_notes = cellNotes;
          patch.field_formulas = split.fieldFormulas;
          patch.field_notes = split.fieldNotes;
        }
        queueCoalescedUpdate_("pulse_employees", emp.id, patch, "Failed semantic employee write", true);
        Object.assign(emp, patch);
        entityWriteCount++;
        affectedTabs.push("Salaries");
      } else if (kind === "outgoing_item") {
        const og = rec;
        const patch = { ...(ew.fields || {}) };
        if (ew.monthlyYmValues && typeof ew.monthlyYmValues === "object") {
          const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(og, { entityType: "outgoing_item", ymLookup: ymLookups?.Outgoings });
          const nextYm = { ...(og.monthly_ym_amounts || {}) };
          const nextCols = resolveSemanticMonthlyColMap_(og, "monthly_ym_amounts", "monthly_amounts", ymLookups?.Outgoings?.ymToCol);
          const nextFf = og.field_formulas && typeof og.field_formulas === "object" ? { ...og.field_formulas } : {};
          const ogRowNum = toPositiveRowNum(og.sheet_row_num);
          const effRow0 = ogRowNum !== null ? ogRowNum - 1 : 125;
          for (const [ym, rawVal] of Object.entries(ew.monthlyYmValues)) {
            if (PROTOTYPE_KEYS.has(ym)) continue;
            const sanVal = sanitizeFormulaInput(rawVal ?? "");
            const cIdx = ymLookups?.Outgoings?.ymToCol?.get(ym);
            if (sanVal === "" || rawVal === null) {
              delete nextYm[ym];
              if (Number.isInteger(cIdx)) {
                delete nextCols[String(cIdx)];
                delete customFormulas[String(cIdx)];
              }
              delete nextFf[`ym:${ym}`];
            } else if (Number.isInteger(cIdx)) {
              applyNormalizedCellWrite_(nextCols, customFormulas, String(cIdx), "Outgoings", effRow0, cIdx, sanVal, {
                thousandsSeparator: effTableSep,
              });
              if (Object.prototype.hasOwnProperty.call(nextCols, String(cIdx)) && nextCols[String(cIdx)] !== "") {
                nextYm[ym] = nextCols[String(cIdx)];
              } else {
                delete nextYm[ym];
              }
            } else {
              const tV = {};
              const tF = {};
              applyNormalizedCellWrite_(tV, tF, ym, "Outgoings", effRow0, 6, sanVal, {
                thousandsSeparator: effTableSep,
              });
              if (Object.prototype.hasOwnProperty.call(tV, ym) && tV[ym] !== "") nextYm[ym] = tV[ym];
              else delete nextYm[ym];
              if (tF[ym]) nextFf[`ym:${ym}`] = tF[ym];
              else delete nextFf[`ym:${ym}`];
            }
          }
          const split = splitEntityFormulasAndNotes({
            entityType: "outgoing_item",
            record: { custom_formulas: customFormulas, cell_notes: cellNotes, field_formulas: nextFf, field_notes: og.field_notes },
            tabName: "Outgoings",
            colToYm: ymLookups?.Outgoings?.colToYm,
          });
          patch.monthly_amounts = nextCols;
          patch.monthly_ym_amounts = mergePreservedOutOfWindowYmMap_(
            nextYm,
            convertColMapToYmMap(nextCols, ymLookups?.Outgoings?.colToYm),
            ymLookups?.Outgoings?.ymToCol
          );
          patch.fy_totals = computeOutgoingFyTotals_(nextCols, og.fy_totals, og.sheet_row_num);
          patch.custom_formulas = customFormulas;
          patch.cell_notes = cellNotes;
          patch.field_formulas = split.fieldFormulas;
          patch.field_notes = split.fieldNotes;
        }
        queueCoalescedUpdate_("pulse_outgoing_items", og.id, patch, "Failed semantic outgoings write", true);
        Object.assign(og, patch);
        entityWriteCount++;
        affectedTabs.push("Outgoings");
      } else if (kind === "nb_to_find") {
        const nbRec = rec;
        const colMapByField = {
          manual_revenue_targets: ["manual_revenue_targets", "ym_manual_revenue_targets"],
          manual_direct_costs: ["manual_direct_costs", "ym_manual_direct_costs"],
          total_income_targets: ["total_income_targets", "ym_total_income_targets"],
          use_nb_flags: ["use_nb_flags", "ym_use_nb_flags"],
        };
        const pair = colMapByField[ew.nbFieldKey];
        if (!pair) continue;
        const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(nbRec, { entityType: "nb_to_find", ymLookup: ymLookups?.NBtoFind });
        const nextColObj = { ...(nbRec[pair[0]] || {}) };
        const nextYmObj = { ...(nbRec[pair[1]] || {}) };
        const nextFf = nbRec.field_formulas && typeof nbRec.field_formulas === "object" ? { ...nbRec.field_formulas } : {};
        const NB_ROW_BY_FIELD = { manual_revenue_targets: 3, manual_direct_costs: 5, total_income_targets: 10, use_nb_flags: 25 };
        const rNum = NB_ROW_BY_FIELD[ew.nbFieldKey] || 3;
        const r0 = rNum - 1;
        for (const [ym, rawVal] of Object.entries(ew.monthlyYmValues)) {
          if (PROTOTYPE_KEYS.has(ym)) continue;
          const sanVal = sanitizeFormulaInput(rawVal ?? "");
          const cIdx = ymLookups?.NBtoFind?.ymToCol?.get(ym);
          const semFKey = `${ew.nbFieldKey}_ym:${ym}`;
          if (sanVal === "" || rawVal === null) {
            delete nextYmObj[ym];
            if (Number.isInteger(cIdx)) {
              delete nextColObj[String(cIdx)];
              delete customFormulas[`${r0}:${cIdx}`];
            }
            delete nextFf[semFKey];
          } else if (Number.isInteger(cIdx)) {
            const norm = applyNormalizedCellWrite_({}, customFormulas, `${r0}:${cIdx}`, "NBtoFind", r0, cIdx, sanVal, {
              thousandsSeparator: effTableSep,
            });
            if (norm.value === "" && !norm.formula) {
              delete nextColObj[String(cIdx)];
              delete nextYmObj[ym];
            } else {
              nextColObj[String(cIdx)] = norm.value;
              nextYmObj[ym] = norm.value;
            }
          } else {
            const tV = {};
            const tF = {};
            applyNormalizedCellWrite_(tV, tF, ym, "NBtoFind", r0, 6, sanVal, {
              thousandsSeparator: effTableSep,
            });
            if (Object.prototype.hasOwnProperty.call(tV, ym) && tV[ym] !== "") nextYmObj[ym] = tV[ym];
            else delete nextYmObj[ym];
            if (tF[ym]) nextFf[semFKey] = tF[ym];
            else delete nextFf[semFKey];
          }
        }
        const split = splitEntityFormulasAndNotes({
          entityType: "nb_to_find",
          record: { custom_formulas: customFormulas, cell_notes: cellNotes, field_formulas: nextFf, field_notes: nbRec.field_notes },
          tabName: "NBtoFind",
          colToYm: ymLookups?.NBtoFind?.colToYm,
        });
        const nbPatch = {
          [pair[0]]: nextColObj,
          [pair[1]]: nextYmObj,
          custom_formulas: customFormulas,
          cell_notes: cellNotes,
          field_formulas: split.fieldFormulas,
          field_notes: split.fieldNotes,
        };
        queueCoalescedUpdate_("pulse_nb_to_find", nbRec.id, nbPatch, "Failed semantic NBtoFind write", true);
        Object.assign(nbRec, nbPatch);
        entityWriteCount++;
        affectedTabs.push("NBtoFind");
      }
    }
    const pendingDbUpdates = [...coalescedUpdates.values()];
    for (let i = 0; i < pendingDbUpdates.length; i += 25) {
      await Promise.all(
        pendingDbUpdates.slice(i, i + 25).map(async (u) => {
          let q = supabase.from(u.table).update(u.patch).eq("id", u.id);
          if (u.scopeClientId) q = q.eq("client_id", sbCtx.clientId);
          const { error } = await q;
          if (error) throw new Error(`${u.errorLabel}: ${error.message}`);
        })
      );
    }
    for (const { tabName, overridesToRecord } of pendingEntityOverrides) {
      await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, tabName, overridesToRecord);
    }
  }

  const salWrites = (cellWrites || []).filter((w) => w.tabName === "Salaries");
  const outWrites = (cellWrites || []).filter((w) => w.tabName === "Outgoings");
  const nbWrites = (cellWrites || []).filter((w) => w.tabName === "NBtoFind");

  if (salWrites.length > 0) {
    const { data: existingEmps } = await supabase
      .from("pulse_employees")
      .select("*")
      .eq("client_id", sbCtx.clientId);
    const empByRow = new Map(
      (existingEmps || [])
        .filter((e) => toPositiveRowNum(e?.sheet_row_num) !== null)
        .map((e) => [Number(e.sheet_row_num), e])
    );
    const modifiedRows = new Set();

    const salEdits = [];
    for (const w of salWrites) {
      for (let r = w.minRow; r <= w.maxRow; r++) {
        const emp = empByRow.get(r);
        if (!emp) continue;
        const { customFormulas } = hydrateEntityFormulasAndNotes_(emp, { entityType: "employee", ymLookup: ymLookups?.Salaries });
        const rowOffset = r - w.minRow;
        for (let c = w.minColIdx; c <= w.maxColIdx; c++) {
          const val = w.values?.[rowOffset]?.[c - w.minColIdx] ?? "";
          salEdits.push({
            rowNum: r,
            colIdx0: c,
            colLetter: colIdxToLetter_(c),
            fieldName: `${emp.employee_name || `Employee row ${r}`} (${colIdxToLetter_(c)})`,
            existingFormula: customFormulas[String(c)] || "",
            incomingVal: sanitizeFormulaInput(val),
            existingVal: c <= 8 ? (emp.raw_scalars?.[String(c)] ?? "") : (emp.monthly_overrides?.[String(c)] ?? ""),
          });
        }
      }
    }
    const { conflicts: salConflicts, overridesToRecord: salOverrides, warningResponse: salWarn } =
      detectNonJobExternalFormulaConflicts_({ tabName: "Salaries", edits: salEdits, isSysAdmin });
    if (salConflicts.length > 0 && !confirmFormulaOverride) {
      return salWarn;
    }

    for (const w of salWrites) {
      for (let r = w.minRow; r <= w.maxRow; r++) {
        let emp = empByRow.get(r);
        if (!emp) {
          emp = {
            client_id: sbCtx.clientId,
            client_name: sbCtx.clientName,
            sheet_row_num: r,
            sort_order: Math.max(0, r - 4),
            employee_name: "",
            role_title: "",
            fte_salary: 0,
            fte: 1,
            start_date: "",
            end_date: "",
            delivery_pct: 0,
            student_loan_plan: "",
            pension_pct: "",
            raw_scalars: {},
            monthly_overrides: {},
            monthly_ym_overrides: {},
            monthly_forecasts: {},
            monthly_ym_forecasts: {},
            monthly_effective: {},
            monthly_ym_effective: {},
            custom_formulas: {},
            cell_notes: {},
          };
          empByRow.set(r, emp);
        }
        const rowOffset = r - w.minRow;
        applySalaryTableRowWrites({
          emp,
          w,
          r,
          rowOffset,
          effTableSep,
          ymLookups,
          resolveSemanticSalariesColMapFn: resolveSemanticSalariesColMap_,
          mergePreservedOutOfWindowSalariesYmMapFn: mergePreservedOutOfWindowSalariesYmMap_,
          convertSalariesColMapToSemanticMapFn: convertSalariesColMapToSemanticMap,
          applyNormalizedCellWriteFn: applyNormalizedCellWrite_,
          parseNullableNumericFn: parseNullableNumeric_,
          formatTableDateCellTextFn: formatTableDateCellText_,
          parseDeliveryFractionFn: parseDeliveryFraction_,
          formatTablePctCellTextFn: formatTablePctCellText_,
        });
        const { cellNotes } = emp.id
          ? hydrateEntityFormulasAndNotes_(emp, { entityType: "employee", ymLookup: ymLookups?.Salaries })
          : { cellNotes: emp.cell_notes && typeof emp.cell_notes === "object" ? { ...emp.cell_notes } : {} };
        emp.cell_notes = cellNotes;
        const split = splitEntityFormulasAndNotes({
          entityType: "employee",
          record: emp,
          tabName: "Salaries",
          colToYm: ymLookups?.Salaries?.colToKey,
        });
        emp.field_formulas = split.fieldFormulas;
        emp.field_notes = split.fieldNotes;
        modifiedRows.add(r);
      }
    }

    const toUpsert = [];
    const toInsert = [];
    const toDeleteIds = [];
    for (const r of modifiedRows) {
      const emp = empByRow.get(r);
      if (!emp) continue;
      const isRowEmpty =
        isEmptyObj_(emp.raw_scalars) &&
        isEmptyObj_(emp.monthly_overrides) &&
        isEmptyObj_(emp.monthly_ym_overrides) &&
        isEmptyObj_(emp.custom_formulas) &&
        isEmptyObj_(emp.field_formulas) &&
        isEmptyObj_(emp.cell_notes) &&
        isEmptyObj_(emp.field_notes);
      if (isRowEmpty) {
        if (emp.id) toDeleteIds.push(emp.id);
        continue;
      }
      if (emp.id) toUpsert.push(emp);
      else toInsert.push(emp);
    }
    if (toUpsert.length > 0) {
      const { error } = await supabase.from("pulse_employees").upsert(toUpsert, { onConflict: "id" });
      if (error) throw new Error(`Failed updating Salaries table rows: ${error.message}`);
    }
    if (toInsert.length > 0) {
      const { error } = await supabase.from("pulse_employees").insert(toInsert);
      if (error) throw new Error(`Failed inserting Salaries table rows: ${error.message}`);
    }
    if (toDeleteIds.length > 0) {
      const { error } = await supabase.from("pulse_employees").delete().eq("client_id", sbCtx.clientId).in("id", toDeleteIds);
      if (error) throw new Error(`Failed deleting cleared Salaries rows: ${error.message}`);
    }
    if (salConflicts.length > 0 && confirmFormulaOverride) {
      await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Salaries", salOverrides);
    }
    affectedTabs.push("Salaries");
  }

  if (outWrites.length > 0) {
    const { data: existingOut, error: outErr } = await fetchAllPagedRows((f, t) => supabase.from("pulse_outgoing_items").select("*").eq("client_id", sbCtx.clientId).order("id", { ascending: true }).range(f, t));
    if (outErr) throw new Error(`Failed loading Outgoings items: ${outErr.message}`);
    const outByRow = new Map(
      (existingOut || [])
        .filter((o) => toPositiveRowNum(o?.sheet_row_num) !== null)
        .map((o) => [Number(o.sheet_row_num), o])
    );
    const modifiedRows = new Set();
    const newRowsSet = new Set();
    const wroteDelColSet = new Set();

    const sectionForRow_ = (r) => {
      if (r >= 13 && r <= 110) return "contractor";
      if (r === 118 || r === 119) return "dividend";
      if (r >= 126 && r <= 224) return "expense";
      return null;
    };

    const outEdits = [];
    for (const w of outWrites) {
      for (let r = w.minRow; r <= w.maxRow; r++) {
        const item = outByRow.get(r);
        if (!item) continue;
        const { customFormulas } = hydrateEntityFormulasAndNotes_(item, { entityType: "outgoing_item", ymLookup: ymLookups?.Outgoings });
        const monthlyAmounts = resolveSemanticMonthlyColMap_(item, "monthly_ym_amounts", "monthly_amounts", ymLookups?.Outgoings?.ymToCol);
        const rowOffset = r - w.minRow;
        for (let c = w.minColIdx; c <= w.maxColIdx; c++) {
          if (c > 5 && !OUTGOINGS_MONTHLY_COL_SET.has(c)) continue;
          const val = w.values?.[rowOffset]?.[c - w.minColIdx] ?? "";
          outEdits.push({
            rowNum: r,
            colIdx0: c,
            colLetter: colIdxToLetter_(c),
            fieldName: `${item.name || `Outgoings row ${r}`} (${colIdxToLetter_(c)})`,
            existingFormula: customFormulas[String(c)] || "",
            incomingVal: sanitizeFormulaInput(val),
            existingVal: c <= 5 ? (item.raw_scalars?.[String(c)] ?? "") : (monthlyAmounts[String(c)] ?? ""),
          });
        }
      }
    }
    const { conflicts: outConflicts, overridesToRecord: outOverrides, warningResponse: outWarn } =
      detectNonJobExternalFormulaConflicts_({ tabName: "Outgoings", edits: outEdits, isSysAdmin });
    if (outConflicts.length > 0 && !confirmFormulaOverride) {
      return outWarn;
    }

    for (const w of outWrites) {
      for (let r = w.minRow; r <= w.maxRow; r++) {
        const rowSec = sectionForRow_(r);
        if (!rowSec) {
          throw Object.assign(new Error("This row is not within an editable section."), { statusCode: 403 });
        }
        let item = outByRow.get(r);
        if (!item) {
          item = {
            client_id: sbCtx.clientId,
            client_name: sbCtx.clientName,
            section: rowSec,
            sort_order: r,
            sheet_row_num: r,
            name: "",
            vat_applicable: "No",
            invoice_timing: "Curr",
            payment_timing: "Curr",
            delivery_pct: rowSec === "contractor" ? 1 : 0,
            is_hidden: false,
            is_system_row: false,
            raw_scalars: {},
            monthly_amounts: {},
            monthly_ym_amounts: {},
            fy_totals: {},
            custom_formulas: {},
            cell_notes: {},
          };
          outByRow.set(r, item);
          newRowsSet.add(r);
        }
        const origYmAmounts = item.monthly_ym_amounts && typeof item.monthly_ym_amounts === "object" ? item.monthly_ym_amounts : {};
        const rawScalars = item.raw_scalars && typeof item.raw_scalars === "object" ? { ...item.raw_scalars } : {};
        const monthlyAmounts = resolveSemanticMonthlyColMap_(item, "monthly_ym_amounts", "monthly_amounts", ymLookups?.Outgoings?.ymToCol);
        const { customFormulas, cellNotes } = item.id
          ? hydrateEntityFormulasAndNotes_(item, { entityType: "outgoing_item", ymLookup: ymLookups?.Outgoings })
          : {
              customFormulas: item.custom_formulas && typeof item.custom_formulas === "object" ? { ...item.custom_formulas } : {},
              cellNotes: item.cell_notes && typeof item.cell_notes === "object" ? { ...item.cell_notes } : {},
            };
        const rowOffset = r - w.minRow;
        for (let c = w.minColIdx; c <= w.maxColIdx; c++) {
          const val = w.values?.[rowOffset]?.[c - w.minColIdx] ?? "";
          if (c >= 0 && c <= 5) {
            const norm = applyNormalizedCellWrite_(rawScalars, customFormulas, String(c), "Outgoings", r - 1, c, val, {
              thousandsSeparator: effTableSep,
            });
            const sv = norm.value;
            if (c === 0) {
              item.name = String(sv ?? "").trim();
              item.is_hidden = item.name.toLowerCase() === "hide";
            } else if (c === 1) item.vat_applicable = String(sv ?? "").trim() || "No";
            else if (c === 2) item.invoice_timing = String(sv ?? "").trim() || "Curr";
            else if (c === 3) item.payment_timing = String(sv ?? "").trim() || "Curr";
            else if (c === 4) {
              wroteDelColSet.add(r);
              item.delivery_pct = parseDeliveryFraction_(sv, rowSec === "contractor" ? 1 : 0);
            }
          } else if (OUTGOINGS_MONTHLY_COL_SET.has(c)) {
            applyNormalizedCellWrite_(monthlyAmounts, customFormulas, String(c), "Outgoings", r - 1, c, val, {
              thousandsSeparator: effTableSep,
            });
          }
        }
        const inWindowYm = convertColMapToYmMap(monthlyAmounts, ymLookups?.Outgoings?.colToYm);
        const mergedYm = mergePreservedOutOfWindowYmMap_(origYmAmounts, inWindowYm, ymLookups?.Outgoings?.ymToCol);
        if (
          newRowsSet.has(r) &&
          !wroteDelColSet.has(r) &&
          (rowSec === "contractor" || rowSec === "expense") &&
          (!isEmptyObj_(monthlyAmounts) || !isEmptyObj_(mergedYm) || !isEmptyObj_(rawScalars))
        ) {
          rawScalars["4"] = rowSec === "contractor" ? 1 : 0;
        }
        item.raw_scalars = rawScalars;
        item.monthly_amounts = monthlyAmounts;
        item.monthly_ym_amounts = mergedYm;
        item.fy_totals = computeOutgoingFyTotals_(monthlyAmounts, item.fy_totals, r);
        item.custom_formulas = customFormulas;
        item.cell_notes = cellNotes;
        const split = splitEntityFormulasAndNotes({
          entityType: "outgoing_item",
          record: item,
          tabName: "Outgoings",
          colToYm: ymLookups?.Outgoings?.colToYm,
        });
        item.field_formulas = split.fieldFormulas;
        item.field_notes = split.fieldNotes;
        modifiedRows.add(r);
      }
    }

    const toUpsert = [];
    const toInsert = [];
    const toDeleteIds = [];
    for (const r of modifiedRows) {
      const item = outByRow.get(r);
      if (!item) continue;
      const isRowEmpty =
        !item.is_system_row &&
        isEmptyObj_(item.raw_scalars) &&
        isEmptyObj_(item.monthly_amounts) &&
        isEmptyObj_(item.monthly_ym_amounts) &&
        isEmptyObj_(item.custom_formulas) &&
        isEmptyObj_(item.cell_notes);
      if (isRowEmpty) {
        if (item.id) toDeleteIds.push(item.id);
        continue;
      }
      if (item.id) toUpsert.push(item);
      else toInsert.push(item);
    }
    if (toUpsert.length > 0) {
      const { error } = await supabase.from("pulse_outgoing_items").upsert(toUpsert, { onConflict: "id" });
      if (error) throw new Error(`Failed updating Outgoings table rows: ${error.message}`);
    }
    if (toInsert.length > 0) {
      const { error } = await supabase.from("pulse_outgoing_items").insert(toInsert);
      if (error) throw new Error(`Failed inserting Outgoings table rows: ${error.message}`);
    }
    if (toDeleteIds.length > 0) {
      const { error } = await supabase.from("pulse_outgoing_items").delete().eq("client_id", sbCtx.clientId).in("id", toDeleteIds);
      if (error) throw new Error(`Failed deleting cleared Outgoings rows: ${error.message}`);
    }
    if (outConflicts.length > 0 && confirmFormulaOverride) {
      await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "Outgoings", outOverrides);
    }
    affectedTabs.push("Outgoings");
  }

  if (nbWrites.length > 0) {
    let { data: nbRec, error: nbErr } = await supabase
      .from("pulse_nb_to_find")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (nbErr) throw new Error(`Failed loading pulse_nb_to_find: ${nbErr.message}`);
    if (!nbRec?.id) {
      const { data: insertedNb, error: insNbErr } = await supabase
        .from("pulse_nb_to_find")
        .insert({
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName,
          use_targets: "No",
          use_budget_for_targets: "No",
          direct_costs_pct: "0%",
        })
        .select("*")
        .single();
      if (insNbErr || !insertedNb?.id) {
        throw new Error(`Failed initializing pulse_nb_to_find: ${insNbErr?.message || "insert failed"}`);
      }
      nbRec = insertedNb;
    }

    const rawCells = nbRec.raw_cells && typeof nbRec.raw_cells === "object" ? { ...nbRec.raw_cells } : {};
    const { customFormulas, cellNotes } = hydrateEntityFormulasAndNotes_(nbRec, { entityType: "nb_to_find", ymLookup: ymLookups?.NBtoFind });
    const nbYmToCol = ymLookups?.NBtoFind?.ymToCol;
    const revTargets = resolveSemanticMonthlyColMap_(nbRec, "ym_manual_revenue_targets", "manual_revenue_targets", nbYmToCol);
    const manualDirectCosts = resolveSemanticMonthlyColMap_(nbRec, "ym_manual_direct_costs", "manual_direct_costs", nbYmToCol);
    const totalIncomeTargets = resolveSemanticMonthlyColMap_(nbRec, "ym_total_income_targets", "total_income_targets", nbYmToCol);
    const useNbFlags = resolveSemanticMonthlyColMap_(nbRec, "ym_use_nb_flags", "use_nb_flags", nbYmToCol);
    let useTargets = nbRec.use_targets || "No";
    let useBudget = nbRec.use_budget_for_targets || "No";
    let dcPct = nbRec.direct_costs_pct || "0%";

    const nbEdits = [];
    for (const w of nbWrites) {
      for (let r = w.minRow; r <= w.maxRow; r++) {
        const r0 = r - 1;
        const rowOffset = r - w.minRow;
        for (let c = w.minColIdx; c <= w.maxColIdx; c++) {
          const val = w.values?.[rowOffset]?.[c - w.minColIdx] ?? "";
          nbEdits.push({
            rowNum: r,
            colIdx0: c,
            colLetter: colIdxToLetter_(c),
            fieldName: `NB to find row ${r} (${colIdxToLetter_(c)})`,
            existingFormula: customFormulas[`${r0}:${c}`] || "",
            incomingVal: sanitizeFormulaInput(val),
            existingVal: rawCells[`${r0}:${c}`] ?? "",
          });
        }
      }
    }
    const { conflicts: nbConflicts, overridesToRecord: nbOverrides, warningResponse: nbWarn } =
      detectNonJobExternalFormulaConflicts_({ tabName: "NBtoFind", edits: nbEdits, isSysAdmin });
    if (nbConflicts.length > 0 && !confirmFormulaOverride) {
      return nbWarn;
    }

    for (const w of nbWrites) {
      for (let r = w.minRow; r <= w.maxRow; r++) {
        const r0 = r - 1;
        const rowOffset = r - w.minRow;
        for (let c = w.minColIdx; c <= w.maxColIdx; c++) {
          const val = w.values?.[rowOffset]?.[c - w.minColIdx] ?? "";
          const norm = applyNormalizedCellWrite_(rawCells, customFormulas, `${r0}:${c}`, "NBtoFind", r0, c, val, {
            thousandsSeparator: effTableSep,
          });
          if (r === 9 && c === 0) useTargets = String(norm.value ?? "").trim().toLowerCase() === "yes" ? "Yes" : "No";
          if (r === 12 && c === 0) useBudget = String(norm.value ?? "").trim().toLowerCase() === "yes" ? "Yes" : "No";
          if (r === 21 && c === 0) dcPct = formatTablePctCellText_(norm.value, "0%");
          if (r === 3 && NBTF_MONTHLY_COL_SET.has(c)) {
            if (norm.value === "" && !norm.formula) delete revTargets[String(c)];
            else revTargets[String(c)] = norm.value;
          }
          if (r === 5 && NBTF_MONTHLY_COL_SET.has(c)) {
            if (norm.value === "" && !norm.formula) delete manualDirectCosts[String(c)];
            else manualDirectCosts[String(c)] = norm.value;
          }
          if (r === 10 && NBTF_MONTHLY_COL_SET.has(c)) {
            if (norm.value === "" && !norm.formula) delete totalIncomeTargets[String(c)];
            else totalIncomeTargets[String(c)] = norm.value;
          }
          if (r === 25 && NBTF_MONTHLY_COL_SET.has(c)) {
            if (norm.value === "" && !norm.formula) delete useNbFlags[String(c)];
            else useNbFlags[String(c)] = norm.value;
          }
        }
      }
    }

    const nbSplit = splitEntityFormulasAndNotes({
      entityType: "nb_to_find",
      record: { custom_formulas: customFormulas, cell_notes: cellNotes, field_formulas: nbRec.field_formulas, field_notes: nbRec.field_notes },
      tabName: "NBtoFind",
      colToYm: ymLookups?.NBtoFind?.colToYm,
    });

    const nbColToYm = ymLookups?.NBtoFind?.colToYm;
    const { error: updNbErr } = await supabase
      .from("pulse_nb_to_find")
      .update({
        use_targets: useTargets,
        use_budget_for_targets: useBudget,
        direct_costs_pct: dcPct,
        manual_revenue_targets: revTargets,
        ym_manual_revenue_targets: mergePreservedOutOfWindowYmMap_(nbRec.ym_manual_revenue_targets, convertColMapToYmMap(revTargets, nbColToYm), nbYmToCol),
        manual_direct_costs: manualDirectCosts,
        ym_manual_direct_costs: mergePreservedOutOfWindowYmMap_(nbRec.ym_manual_direct_costs, convertColMapToYmMap(manualDirectCosts, nbColToYm), nbYmToCol),
        total_income_targets: totalIncomeTargets,
        ym_total_income_targets: mergePreservedOutOfWindowYmMap_(nbRec.ym_total_income_targets, convertColMapToYmMap(totalIncomeTargets, nbColToYm), nbYmToCol),
        use_nb_flags: useNbFlags,
        ym_use_nb_flags: mergePreservedOutOfWindowYmMap_(nbRec.ym_use_nb_flags, convertColMapToYmMap(useNbFlags, nbColToYm), nbYmToCol),
        raw_cells: rawCells,
        custom_formulas: customFormulas,
        cell_notes: cellNotes,
        field_formulas: nbSplit.fieldFormulas,
        field_notes: nbSplit.fieldNotes,
      })
      .eq("id", nbRec.id)
      .eq("client_id", sbCtx.clientId);
    if (updNbErr) throw new Error(`Failed updating NBtoFind table cells: ${updNbErr.message}`);
    if (nbConflicts.length > 0 && confirmFormulaOverride) {
      await recordNonJobFormulaOverrides_(supabase, sbCtx.clientId, "NBtoFind", nbOverrides);
    }
    affectedTabs.push("NBtoFind");
  }

  const uniqueAffectedTabs = [...new Set(affectedTabs)];
  if (!skipCommit && uniqueAffectedTabs.length > 0) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, uniqueAffectedTabs, { deferComparisonRecompute: true });
  }

  return {
    handled: true,
    success: true,
    updatedCount: (cellWrites?.length || 0) + entityWriteCount,
    affectedTabs: uniqueAffectedTabs,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function commitTableDataBatchDirect({
  clientSheetId,
  clientName = "",
  tabs = [],
  notesChangedTabs = [],
  allowClearAllNotesTabs = [],
  skipPrimaryRelationalInputsSync = false,
}) {
  const uniqueTabs = [...new Set((tabs || []).filter(Boolean))];
  if (uniqueTabs.length === 0) return { handled: true, committed: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "inputs")) return { handled: false };
  await commitDirectRelationalProjectionToEngine_(sbCtx, uniqueTabs, {
    deferComparisonRecompute: true,
    ...(notesChangedTabs.length > 0 ? { notesChangedTabs } : {}),
    ...(allowClearAllNotesTabs.length > 0 ? { allowClearAllNotesTabs } : {}),
    ...(skipPrimaryRelationalInputsSync ? { skipPrimaryRelationalInputsSync: true } : {}),
  });
  return { handled: true, committed: true };
}

// Re-exported from relationalWorkspaceWriteParityService.js (kept under 5,000-line limit)
export {
  verifyDirectRelationalWriteParity,
  setClientJobsWriteMode,
} from "./relationalWorkspaceWriteParityService.js";
