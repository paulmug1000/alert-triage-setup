/**
 * ============================================================================
 * RELATIONAL RETAINERS DIRECT SQL SERVICE (Stage 8C-2b)
 * ============================================================================
 * Executes zero-Sheets PostgreSQL mutations for Fixed-Schedule and Variable
 * Retainers when `clients.jobs_write_mode === 'relational_direct'` and Phase 8
 * / Phase 2 relational read+write modes are active.
 *
 * Maintains 100% verbatim Parity & Invariants across:
 *   - `pulse_retainer_series` (`series_type = 'fixed' | 'variable'`)
 *   - `pulse_retainer_periods` (Fixed Retainer child periods `period_index = 0..N-1`)
 *   - `pulse_jobs` (`raw_scalars`, `extra_fields`, `custom_formulas`, `jc_*`, `AE` tag)
 *   - `pulse_job_invoices` / `pulse_job_expenses` (`retainer_period_id` + accounting FKs)
 *   - `pulse_sheet_bridge_layout_map` & virtual grid engine projection
 *
 * Security / Circular-Import Guardrail:
 *   NEVER add top-level static imports from `./workspaces.js`, `./retainers.js`,
 *   `./proactiveChecks.js`, or `./accountingCatalogService.js`. Use lazy
 *   `await import(...)` inside async functions.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { colLetterToNum } from "./sheetUtils.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { commitDirectRelationalProjectionToEngine_, resolveStage2WriteMode_ } from "./masterEngineService.js";
import { withDeferredClientCommit } from "./deferredCommitAndRecalcCoordinator.js";
import { buildTypedJobReadRecordsFromBundle, buildCompatRowArrayFromTypedRecords } from "./relationalJobReadService.js";
import { preloadClientRelationalJobsBundle, buildRelationalFormattedTabRowsFromBundle, parseTabGridToRelationalModel, buildCanonicalJobTabHeaderRow, buildPhase8PlacedJobsList_ } from "./relationalJobsService.js";
import { rewriteSheetFormulaForRowAndSlotShift, splitEntityFormulasAndNotes, syncJobBridgeLayoutAfterDirectWrite, syncManyJobBridgeLayoutsAfterDirectWrite } from "./phase8BridgeLayoutService.js";
import { getToleranceValues } from "./sharedHelpers.js";
import { relinkNotesForJobChange } from "./pulseNotesService.js";
import { buildJobNoteKey, buildJobNoteLabel } from "../utils/pulseNotesKeys.js";
import { allocateSheetRowsAtomic, applyA1BatchToVirtualGrid_, applyNormalizedCellWrite_, isClientSheetBridgeOff, isDirectRelationalWriteEnabled, reconcileAndPersistJobSlotsDirect_, resolveDirectWriteContext_, resolveSlotFkMapsDirect_, writeVirtualGridCell_ } from "./relationalWorkspaceService.js";
import { isJobCostingStyle, getJobCostingRowFormulasLetterMap, isNoEndDateSentinel, NO_END_DATE_SHEET_VALUE, isPlaceholderInvoice, isPlaceholderExpense, stripSheetTextEscape, canonicalizeInvoiceStatus, canonicalizeExpenseStatus, parseAccountingFloat, parseVariableRetainerTag, formatVariableRetainerTag, formatVarRetainerMonthJobName, computeInclusiveRetainerMonths, toSheetDateFormat, ALLOWED_JOB_ADDED_SOURCES, buildJobAddedMeta, normalizePeriodDirectCostOverridesMap, normalizePeriodRevenueOverridesMap } from "../utils/helpers.js";
const parseMoneyStrict_ = (v) => { const n = parseAccountingFloat(v, { stripPercent: false, strict: true }); return n === null ? NaN : n; };
import { PROTOTYPE_KEYS, buildVarSeriesKey_, deleteJobsAndChildrenDirect_, isPureRelationalCtx_, loadConfirmedRetainerContextDirect_, loadRetainerEntityTabMeta_, nonFormulaStr_, normText_, parseNonNegDays_, parseValidRowNum_, parseYmKeyFromDateObj_, projectSingleConfirmedRetainerGrid_, repackConfirmedAndSyncBridgeSafely_, safeDateCell_, safeMoneyCell_, syncFixedRetainerPeriodsAndSeriesDirect_, syncPureRetainerJobSemanticFormulasDirect_ } from "./relationalRetainersShared.js";
import { buildJobInvoiceLineIdsDbPatch, checkInvoiceLineAllocationsSchemaStatus, extractJobInvoiceLineIds } from "./invoiceLineAllocationsSchemaStatus.js";
import { initConfirmedJobBookingsSafe, captureConfirmedJobBookingsBeforeSafe, reconcileConfirmedJobBookingsAfterSafe } from "./utils/jobSlotMoveMetaHelpers.js";
import { parseOptionalSplitDirectCosts, applySplitDirectCostsToChildRow, buildChildDirectCostColumnsFromSplit, seedBaselineTierForSplitRetainerSeries } from "./retainerSplitDirectCostsHelper.js";
import { clearOriginalSendDateOnSlot } from "./utils/retainerMatchingAndOriginalDateHelpers.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { attachJobCostingOptOutPayload, checkDirectCostsV2SchemaStatus } from "./directCostsV2SchemaStatus.js";
import { isWave10DirectCostsV2Active } from "./calcEngine/wave10DirectCostsVersion.js";
import { buildWave10JobRowFormulas } from "./sheetBridge/wave10SheetFormulas.js";
import { buildBlankPoolRowMoveRequest } from "./sheetBridge/sheetBridgeStructuralRowPool.js";

// FIXED RETAINER DIRECT WRITERS (100% VERBATIM SERVICES/RETAINERS.JS PARITY)
// ============================================================================

export async function renameRetainerJobDirect({
  clientSheetId,
  clientName = "",
  oldClient = "",
  oldJobName = "",
  newJobName = "",
  parentRowNum = null,
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
}) {
  if (!newJobName) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  return await withDeferredClientCommit(sbCtx, async () => {
  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  // Locate target job via UUID, seriesId, periodId, rowNum, or names
  const ctx = await loadConfirmedRetainerContextDirect_(supabase, sbCtx, {
    jobUuid,
    retainerSeriesId,
    retainerPeriodId,
    parentRowNum,
    client: oldClient,
    jobName: oldJobName,
  });
  if (!ctx?.job?.id) return { handled: false };

  const { job } = ctx;
  const varTagRaw = job.uneven_split || job.raw_scalars?.["30"] || "";
  const vrMeta = parseVariableRetainerTag(varTagRaw);

  if (vrMeta) {
    // Variable Retainer Rename: update series + EVERY sibling month job across Confirmed (fixes legacy window bug)
    const targetClientLower = normText_(job.customer_name || oldClient);
    const targetSeriesLower = normText_(vrMeta.seriesName);
    const cleanNewSeries = String(newJobName).replace(/[\r\n\t]+/g, " ").replace(/\|/g, "-").trim();

    let siblingJobs = [];
    if (job.retainer_series_id) {
      const { data, error: sibErr } = await supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", "confirmed")
        .eq("retainer_series_id", job.retainer_series_id)
        .order("sheet_row_num", { ascending: true });
      if (sibErr) throw new Error(`Failed loading sibling variable retainer jobs: ${sibErr.message}`);
      siblingJobs = data || [];
    }
    if (siblingJobs.length === 0) {
      const { data: allConf, error: allSibErr } = await fetchAllPagedRows(() =>
        supabase
          .from("pulse_jobs")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("tab_type", "confirmed")
          .order("sheet_row_num", { ascending: true })
          .order("id", { ascending: true })
      );
      if (allSibErr) throw new Error(`Failed searching variable retainer siblings: ${allSibErr.message}`);
      siblingJobs = (allConf || []).filter((j) => {
        if (normText_(j.customer_name) !== targetClientLower) return false;
        const m = parseVariableRetainerTag(j.uneven_split || j.raw_scalars?.["30"]);
        return m && normText_(m.seriesName) === targetSeriesLower;
      });
    }

    const sibIds = siblingJobs.map((s) => s.id).filter(Boolean);
    const [sibInvsRes, sibExpsRes] = sibIds.length > 0
      ? await Promise.all([
          fetchAllPagedRows((from, to) =>
            supabase.from("pulse_job_invoices").select("*").eq("client_id", sbCtx.clientId).in("job_id", sibIds).order("id", { ascending: true }).range(from, to)
          ),
          fetchAllPagedRows((from, to) =>
            supabase.from("pulse_job_expenses").select("*").eq("client_id", sbCtx.clientId).in("job_id", sibIds).order("id", { ascending: true }).range(from, to)
          ),
        ])
      : [{ data: [] }, { data: [] }];
    const sibInvsByJob = new Map();
    for (const inv of sibInvsRes.data || []) {
      if (!sibInvsByJob.has(inv.job_id)) sibInvsByJob.set(inv.job_id, []);
      sibInvsByJob.get(inv.job_id).push(inv);
    }
    const sibExpsByJob = new Map();
    for (const exp of sibExpsRes.data || []) {
      if (!sibExpsByJob.has(exp.job_id)) sibExpsByJob.set(exp.job_id, []);
      sibExpsByJob.get(exp.job_id).push(exp);
    }

    let writesCount = 0;
    const varRenameTasks = [];
    const varSeriesId = siblingJobs.find((sj) => sj.retainer_series_id)?.retainer_series_id || null;
    if (varSeriesId) {
      const firstSeriesJob = siblingJobs.find((sj) => sj.retainer_series_id === varSeriesId) || job;
      const { error: serUpdErr } = await supabase
        .from("pulse_retainer_series")
        .update({
          series_name: cleanNewSeries,
          series_key: buildVarSeriesKey_(firstSeriesJob.customer_name, cleanNewSeries),
        })
        .eq("id", varSeriesId)
        .eq("client_id", sbCtx.clientId);
      if (serUpdErr) {
        if (serUpdErr.code === "23505" || /duplicate key/i.test(serUpdErr.message || "")) {
          return {
            handled: true,
            statusCode: 409,
            success: false,
            error: "A retainer with that client and series name already exists.",
          };
        }
        throw new Error(`Failed updating variable retainer series name: ${serUpdErr.message}`);
      }
    }

    for (const sj of siblingJobs) {
      const rMeta = parseVariableRetainerTag(sj.uneven_split || sj.raw_scalars?.["30"]) || vrMeta;
      const startRaw = sj.is_job_costing ? (sj.jc_start_date || sj.start_date) : sj.start_date;
      const mStart = retMod.retParseSheetDate(startRaw);
      const newMonthJobName = sanitizeFormulaInput(
        mStart ? formatVarRetainerMonthJobName(cleanNewSeries, mStart) : cleanNewSeries
      );
      const updatedTag = formatVariableRetainerTag({ ...rMeta, seriesName: cleanNewSeries });

      const nextScalars = { ...(sj.raw_scalars || {}), "1": newMonthJobName, "30": updatedTag };
      const nextFormulas = { ...(sj.custom_formulas || {}) };
      delete nextFormulas["0:1"];
      delete nextFormulas["fg:0:1"];
      delete nextFormulas["0:30"];
      delete nextFormulas["fg:0:30"];

      const nextExtra = sj.extra_fields && typeof sj.extra_fields === "object" ? { ...sj.extra_fields } : {};
      const maxChild = Math.max(0, Number(sj.sheet_child_row_count) || 0);
      for (let off = 1; off <= maxChild; off++) {
        nextExtra[`${off}:1`] = newMonthJobName;
        writesCount++;
      }

      const sp = splitEntityFormulasAndNotes({
        entityType: "job",
        record: { ...sj, job_name: newMonthJobName, uneven_split: updatedTag, raw_scalars: nextScalars, custom_formulas: nextFormulas },
        tabName: "Confirmed",
      });

      writesCount += 2;
      const oldSjKey = buildJobNoteKey({
        client: sj.customer_name || oldClient,
        jobName: sj.job_name || "",
        projectCode: sj.project_code || "",
        rowNumber: sj.sheet_row_num,
      });
      const newSjKey = buildJobNoteKey({
        client: sj.customer_name || oldClient,
        jobName: newMonthJobName,
        projectCode: sj.project_code || "",
        rowNumber: sj.sheet_row_num,
      });

      varRenameTasks.push(async () => {
        const { error: uErr } = await supabase
          .from("pulse_jobs")
          .update({
            job_name: newMonthJobName,
            uneven_split: updatedTag,
            raw_scalars: nextScalars,
            custom_formulas: nextFormulas,
            field_formulas: sp.fieldFormulas,
            field_notes: sp.fieldNotes,
            extra_fields: nextExtra,
          })
          .eq("id", sj.id)
          .eq("client_id", sbCtx.clientId);
        if (uErr) throw new Error(`Failed renaming variable retainer month ${sj.id}: ${uErr.message}`);

        if (oldSjKey !== newSjKey) {
          await relinkNotesForJobChange({
            clientName: sbCtx.clientName,
            oldJobKey: oldSjKey,
            newJobKey: newSjKey,
            newJobLabel: buildJobNoteLabel({
              client: sj.customer_name || oldClient,
              jobName: newMonthJobName,
              projectCode: sj.project_code || "",
            }),
            invoices: (sibInvsByJob.get(sj.id) || []).map((i) => ({ amount: i.amount, ref: i.invoice_ref, sendDate: i.send_date })),
            directExpenses: (sibExpsByJob.get(sj.id) || []).map((e) => ({ desc: e.description, amount: e.amount, recDate: e.received_date, appId: e.external_app_id })),
          }).catch(() => { });
        }
      });
    }

    for (let i = 0; i < varRenameTasks.length; i += 8) {
      await Promise.all(varRenameTasks.slice(i, i + 8).map((fn) => fn()));
    }
    await syncManyJobBridgeLayoutsAfterDirectWrite(supabase, sbCtx, {
      tabName: "Confirmed",
      jobIds: siblingJobs.map((sj) => sj.id),
      repackSlots: false,
    });

    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });
    return {
      handled: true,
      success: true,
      rowsUpdated: writesCount,
      isVariableRetainer: true,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      resolvedClient: job.customer_name || oldClient,
      resolvedOldJobName: vrMeta.seriesName || oldJobName,
    };
  }

  // Fixed Retainer Rename
  const cleanJobName = sanitizeFormulaInput(String(newJobName));
  const nextScalars = { ...(job.raw_scalars || {}), "1": cleanJobName };
  const nextFormulas = { ...(job.custom_formulas || {}) };
  delete nextFormulas["0:1"];
  delete nextFormulas["fg:0:1"];

  const maxChild = Math.max(0, Number(job.sheet_child_row_count) || 0, ctx.periods.length);
  const nextExtra = job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {};
  for (let off = 1; off <= maxChild; off++) {
    nextExtra[`${off}:1`] = cleanJobName;
  }

  const sp = splitEntityFormulasAndNotes({
    entityType: "job",
    record: { ...job, job_name: cleanJobName, raw_scalars: nextScalars, custom_formulas: nextFormulas },
    tabName: "Confirmed",
  });

  const { data: updatedJob, error: updErr } = await supabase
    .from("pulse_jobs")
    .update({
      job_name: cleanJobName,
      raw_scalars: nextScalars,
      custom_formulas: nextFormulas,
      field_formulas: sp.fieldFormulas,
      field_notes: sp.fieldNotes,
      extra_fields: nextExtra,
    })
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId)
    .select("*")
    .single();
  if (updErr) throw new Error(`Failed renaming retainer job: ${updErr.message}`);

  const oldFixedKey = buildJobNoteKey({
    client: job.customer_name || oldClient,
    jobName: job.job_name || oldJobName,
    projectCode: job.project_code || "",
    rowNumber: job.sheet_row_num,
  });
  const newFixedKey = buildJobNoteKey({
    client: job.customer_name || oldClient,
    jobName: cleanJobName,
    projectCode: job.project_code || "",
    rowNumber: job.sheet_row_num,
  });
  if (oldFixedKey !== newFixedKey) {
    await relinkNotesForJobChange({
      clientName: sbCtx.clientName,
      oldJobKey: oldFixedKey,
      newJobKey: newFixedKey,
      newJobLabel: buildJobNoteLabel({
        client: job.customer_name || oldClient,
        jobName: cleanJobName,
        projectCode: job.project_code || "",
      }),
      invoices: (ctx.invoices || []).map((i) => ({ amount: i.amount, ref: i.invoice_ref, sendDate: i.send_date })),
      directExpenses: (ctx.expenses || []).map((e) => ({ desc: e.description, amount: e.amount, recDate: e.received_date, appId: e.external_app_id })),
    }).catch(() => { });
  }

  await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    job: updatedJob,
    invoices: ctx.invoices,
    expenses: ctx.expenses,
  });
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

  return {
    handled: true,
    success: true,
    rowsUpdated: 1 + maxChild,
    isVariableRetainer: false,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    resolvedClient: job.customer_name || oldClient,
    resolvedOldJobName: job.job_name || oldJobName,
  };
  });
}

export async function changeRetainerEndDateDirect({
  clientSheetId,
  masterSheetId = "",
  client = "",
  jobName = "",
  parentRowNum = null,
  newEndDate: rawNewEndDate,
  noEndDate = false,
  clientName = "",
  preloadedTolerances = null,
  previousEndDate = null,
  isAdmin = true,
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
  dryRun = false,
  skipBookingReconcile = false,
  sessionUser = null,
  bookingOptions = null,
}) {
  const newEndDate = noEndDate || isNoEndDateSentinel(rawNewEndDate) ? NO_END_DATE_SHEET_VALUE : rawNewEndDate;
  if (!clientSheetId || !newEndDate) return { handled: false };

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;
  return await withDeferredClientCommit(sbCtx, async () => {
  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  const ctx = await loadConfirmedRetainerContextDirect_(supabase, sbCtx, {
    jobUuid,
    retainerSeriesId,
    retainerPeriodId,
    parentRowNum,
    client,
    jobName,
  });
  if (!ctx?.job?.id) return { handled: false };

  const { job, headerRow, isJobCosting } = ctx;
  const beforeEndBookingSnap = !skipBookingReconcile
    ? await (await import("./bookingAdjustmentsService.js")).captureJobBookingSnapshot(supabase, sbCtx.clientId, job.id, { preloadedJob: job }).catch(() => null)
    : null;
  const proj = projectSingleConfirmedRetainerGrid_(ctx, 2);
  const parentRow = proj.parentRow;
  const childRows = proj.childRows;
  const validRealParent = parseValidRowNum_(job.sheet_row_num);
  const rowDelta = validRealParent !== null ? validRealParent - 2 : 0;

  const startDate = safeDateCell_(retMod, parentRow, 37, 5, isJobCosting);
  const hasPrevEnd = previousEndDate !== undefined && previousEndDate !== null && String(previousEndDate).trim() !== "";
  const oldEndDate = hasPrevEnd
    ? retMod.retParseSheetDate(previousEndDate)
    : safeDateCell_(retMod, parentRow, 38, 6, isJobCosting);
  const newEnd = retMod.retParseSheetDate(newEndDate);
  if (!newEnd) {
    return { handled: true, success: false, error: "Invalid new end date" };
  }
  if (startDate && !isNoEndDateSentinel(newEndDate) && newEnd < startDate) {
    return { handled: true, success: false, error: "End date cannot be earlier than start date." };
  }

  const formattedNewEndDate = isNoEndDateSentinel(newEndDate) ? NO_END_DATE_SHEET_VALUE : retMod.retFmtDate(newEnd);
  const revenue = safeMoneyCell_(retMod, parentRow, 32, 8, isJobCosting);
  const vat = String(parentRow[34] || "").trim();
  const effClient = String(parentRow[0] || client || "").trim();
  const effJobName = String(parentRow[1] || jobName || "").trim();

  const tolerance =
    preloadedTolerances ||
    (await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => ({
      retainerDurationMode: "Raw date rounding",
      retainerInvoiceDay: 28,
      defaultDaysToPay: 30,
    })));

  const childDates = childRows.map((cr) => retMod.retParseSheetDate(cr.row[43])).filter(Boolean);
  const childAmounts = childRows
    .map((cr) => Math.max(0, retMod.retParseMoney(cr.row[41]) - retMod.retParseMoney(cr.row[46])))
    .filter((a) => a > 0);
  const intervalMonthsForOffset = retMod.retDetectIntervalMonths(childDates, parentRow[35], {
    monthlyFee: revenue,
    childAmounts,
  });
  const invoiceTimingOffset = retMod.retDetectInvoiceTimingOffset_(childDates, startDate, intervalMonthsForOffset);
  const timingMonthAdjust = invoiceTimingOffset === "before" ? 1 : invoiceTimingOffset === "after" ? -1 : 0;

  const isNewFiniteEnd = !isNoEndDateSentinel(newEndDate) && newEnd.getFullYear() < 2035;
  const durationMonths =
    isNewFiniteEnd && startDate ? computeInclusiveRetainerMonths(startDate, newEnd, tolerance?.retainerDurationMode) : 1;
  const effectiveEndVal = isNewFiniteEnd
    ? startDate
      ? startDate.getFullYear() * 12 + startDate.getMonth() + durationMonths - 1
      : newEnd.getFullYear() * 12 + newEnd.getMonth()
    : 2050 * 12 + 11;
  const hasChildBeyondNewEnd =
    isNewFiniteEnd &&
    childDates.some((d) => d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust > effectiveEndVal);
  const isGrowing = !hasChildBeyondNewEnd && (!oldEndDate || newEnd > oldEndDate);

  const endDateColIdx = 38;

  if (!isGrowing) {
    const newEndVal = effectiveEndVal;
    let anchorIdx = -1;
    let anchorPeriodMonthVal = null;
    for (let k = 0; k < childRows.length; k++) {
      const d = retMod.retParseSheetDate(childRows[k].row[43]);
      const ref = String(childRows[k].row[42] ?? "").trim();
      if (d && ref && !isPlaceholderInvoice(ref)) {
        anchorIdx = k;
        anchorPeriodMonthVal = d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust;
        break;
      }
    }
    if (anchorIdx === -1 && !startDate) {
      for (let k = 0; k < childRows.length; k++) {
        const d = retMod.retParseSheetDate(childRows[k].row[43]);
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
      const invDate = retMod.retParseSheetDate(cr.row[43]);
      let rowMonthVal = invDate ? invDate.getFullYear() * 12 + invDate.getMonth() + timingMonthAdjust : null;
      if (rowMonthVal === null && !retMod.retRowHasRealData(cr.row)) {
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

    const blockedRow = toTrim.find((cr) => retMod.retRowHasRealData(cr.row));
    if (blockedRow) {
      const realBlockedRowNum = blockedRow.rowNum + rowDelta;
      return {
        handled: true,
        success: false,
        blocked: true,
        blockedReason: "real_data_after_end",
        ...(isAdmin ? { blockedRowNum: realBlockedRowNum } : {}),
        error: isAdmin
          ? `Cannot shorten this retainer - row ${realBlockedRowNum} already has a real invoice or expense recorded.`
          : "Cannot shorten this retainer because a billing period after that end date already has an invoice or expense recorded.",
      };
    }
    if (dryRun) return { handled: true, success: true, validated: true };

    const reconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job,
      normalizeKind: null,
      repackSlots: false,
      skipBridgeSync: true,
      skipCommit: true,
      mutateProjectedGridFn: async ({ valuesGrid, formulasGrid, writeCell }) => {
        writeCell(1, endDateColIdx, formattedNewEndDate);
        for (const cr of toTrim) {
          const r0 = cr.rowNum - 1;
          for (let c = 0; c < Math.max(valuesGrid[r0]?.length || 0, 108); c++) {
            writeCell(r0, c, "");
          }
        }
        return {};
      },
    });
    if (!reconcRes?.handled) return { handled: false };

    const existingDcOverrides = normalizePeriodDirectCostOverridesMap(reconcRes.job?.extra_fields?._periodDirectCostOverrides);
    const existingRevOverrides = normalizePeriodRevenueOverridesMap(reconcRes.job?.extra_fields?._periodRevenueOverrides);
    let endTrimmedJob = reconcRes.job;
    if (Object.keys(existingDcOverrides).length > 0 || Object.keys(existingRevOverrides).length > 0) {
      const keptCount = Math.max(0, childRows.length - toTrim.length);
      const nextExtra = { ...(reconcRes.job.extra_fields || {}) };
      if (Object.keys(existingDcOverrides).length > 0) {
        const nextDcOverrides = {};
        for (const [k, entry] of Object.entries(existingDcOverrides)) {
          const pIdx = parseInt(k, 10);
          if (Number.isInteger(pIdx) && pIdx >= 0 && pIdx < keptCount) nextDcOverrides[k] = entry;
        }
        if (Object.keys(nextDcOverrides).length > 0) nextExtra._periodDirectCostOverrides = nextDcOverrides;
        else delete nextExtra._periodDirectCostOverrides;
      }
      if (Object.keys(existingRevOverrides).length > 0) {
        const nextRevOverrides = {};
        for (const [k, entry] of Object.entries(existingRevOverrides)) {
          const pIdx = parseInt(k, 10);
          if (Number.isInteger(pIdx) && pIdx >= 0 && pIdx < keptCount) nextRevOverrides[k] = entry;
        }
        if (Object.keys(nextRevOverrides).length > 0) nextExtra._periodRevenueOverrides = nextRevOverrides;
        else delete nextExtra._periodRevenueOverrides;
      }
      const { error: endTrimUpdErr } = await supabase
        .from("pulse_jobs")
        .update({ extra_fields: nextExtra })
        .eq("id", job.id)
        .eq("client_id", sbCtx.clientId);
      if (endTrimUpdErr) throw new Error(`Failed updating retainer end-trim overrides (${job.id}): ${endTrimUpdErr.message}`);
      endTrimmedJob = { ...reconcRes.job, extra_fields: nextExtra };
    }

    await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
      tabName: "Confirmed",
      job: endTrimmedJob,
      invoices: reconcRes.persistedInvs,
      expenses: reconcRes.persistedExps,
      billingIntervalMonths: intervalMonthsForOffset,
    });
    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });
    if (beforeEndBookingSnap && !skipBookingReconcile) {
      await (await import("./bookingAdjustmentsService.js")).reconcileJobBookingAfterMutation({
        supabase,
        sbCtx,
        beforeSnapshot: beforeEndBookingSnap,
        afterJobId: job.id,
        sessionUser,
        sourceOrigin: "portal",
        bookingOptions,
        skipCacheAndDirty: true,
      }).catch(() => null);
    }
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

    const trimmedRowNums = toTrim.map((c) => c.rowNum + rowDelta).sort((a, b) => a - b);
    return {
      handled: true,
      success: true,
      trimmed: toTrim.length,
      grown: 0,
      trimmedRowNums,
      addedChildRows: [],
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      resolvedClient: effClient,
      resolvedJobName: effJobName,
      formattedNewEndDate,
      parentRowNum: parseValidRowNum_(reconcRes.job.sheet_row_num),
    };
  }

  // Growing
  if (dryRun) return { handled: true, success: true, validated: true };
  const now = new Date();
  const currentMonthVal = now.getFullYear() * 12 + now.getMonth();
  const pastCount = childDates.filter((d) => d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust <= currentMonthVal).length;
  const maxFuturePeriods = Math.ceil(18 / intervalMonthsForOffset);
  const targetCount = pastCount + maxFuturePeriods;

  const lastChildDate = childDates.length > 0 ? childDates[childDates.length - 1] : null;
  const lastChildVal = lastChildDate
    ? lastChildDate.getFullYear() * 12 + lastChildDate.getMonth() + timingMonthAdjust
    : null;
  const alreadyCoversEnd = lastChildVal !== null && lastChildVal >= effectiveEndVal;

  let rowsNeeded = Math.max(0, targetCount - childRows.length);
  if (isNewFiniteEnd && startDate) {
    const maxTotalRows = Math.max(1, Math.ceil(durationMonths / intervalMonthsForOffset));
    const maxByRowCount = Math.max(0, maxTotalRows - childRows.length);
    const coveredMonths = childRows.reduce((acc, cr) => {
      const net = Math.max(0, retMod.retParseMoney(cr.row[41]) - retMod.retParseMoney(cr.row[46]));
      return acc + (net > 0 && revenue > 0 ? Math.max(1, Math.round(net / revenue)) : intervalMonthsForOffset);
    }, 0);
    const maxByCovered = Math.ceil(Math.max(0, durationMonths - coveredMonths) / intervalMonthsForOffset);
    rowsNeeded = Math.min(rowsNeeded, maxByRowCount, maxByCovered);
  }

  const targetSendDay = parseInt(tolerance?.retainerInvoiceDay, 10) > 0 ? parseInt(tolerance.retainerInvoiceDay, 10) : 28;
  const sendDay = childDates.length > 0 ? childDates[childDates.length - 1].getDate() : targetSendDay;
  let lastDate;
  if (childDates.length > 0) {
    lastDate = childDates[childDates.length - 1];
  } else {
    const baseStart = startDate || newEnd;
    const prevMonth = new Date(baseStart.getFullYear(), baseStart.getMonth() - intervalMonthsForOffset, 1);
    const maxDayPrev = new Date(prevMonth.getFullYear(), prevMonth.getMonth() + 1, 0).getDate();
    lastDate = new Date(prevMonth.getFullYear(), prevMonth.getMonth(), Math.min(sendDay, maxDayPrev));
  }

  const newRowDates = [];
  if (!((childRows.length >= targetCount && alreadyCoversEnd) || rowsNeeded <= 0)) {
    for (let k = 0; k < rowsNeeded; k++) {
      const monthOffset = (k + 1) * intervalMonthsForOffset;
      const targetMonthFirst = new Date(lastDate.getFullYear(), lastDate.getMonth() + monthOffset, 1);
      const testVal = targetMonthFirst.getFullYear() * 12 + targetMonthFirst.getMonth();
      if (testVal + timingMonthAdjust > effectiveEndVal) break;
      const maxDaysInMonth = new Date(targetMonthFirst.getFullYear(), targetMonthFirst.getMonth() + 1, 0).getDate();
      newRowDates.push(new Date(targetMonthFirst.getFullYear(), targetMonthFirst.getMonth(), Math.min(sendDay, maxDaysInMonth)));
    }
  }

  const perInvoiceAmount = Math.round(revenue * intervalMonthsForOffset * 100) / 100;
  const defaultDaysToPay = parseNonNegDays_(tolerance?.defaultDaysToPay, 30);

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    job,
    normalizeKind: null,
    extraChildRows: newRowDates.length,
    repackSlots: false,
    skipBridgeSync: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, writeCell }) => {
      writeCell(1, endDateColIdx, formattedNewEndDate);
      if (isJobCosting) {
        const amF = String(formulasGrid[1]?.[38] ?? "").trim();
        if (amF.startsWith("=")) valuesGrid[1][38] = formattedNewEndDate;
        else writeCell(1, 38, formattedNewEndDate);
      }

      const baseNewVRow = 3 + childRows.length;
      const newChildInfos = [];
      for (let k = 0; k < newRowDates.length; k++) {
        const vRowNum = baseNewVRow + k;
        const r0 = vRowNum - 1;
        const sentStr = retMod.retFmtDate(newRowDates[k]);
        const autoRef = retMod.retGeneratePlaceholderInvoiceRef({ sendDate: sentStr, intervalMonths: intervalMonthsForOffset });
        writeCell(r0, 0, sanitizeFormulaInput(effClient));
        writeCell(r0, 1, sanitizeFormulaInput(effJobName));
        writeCell(r0, 34, sanitizeFormulaInput(vat));
        writeCell(r0, 41, perInvoiceAmount);
        writeCell(r0, 42, autoRef);
        writeCell(r0, 43, sentStr);
        writeCell(r0, 44, defaultDaysToPay);
        newChildInfos.push({ vRowNum, sentStr, ref: autoRef });
      }
      return { newChildInfos, groupAllRows: group.allRowNums.length };
    },
  });
  if (!reconcRes?.handled) return { handled: false };

  await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    job: reconcRes.job,
    invoices: reconcRes.persistedInvs,
    expenses: reconcRes.persistedExps,
    billingIntervalMonths: intervalMonthsForOffset,
    invoiceSendDay: sendDay,
  });
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });

  // Re-fetch sheet_row_num in case collision triggered repackClientBridgeLayoutMap
  const { data: postRepackJob, error: postRepackErr } = await supabase
    .from("pulse_jobs")
    .select("sheet_row_num")
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (postRepackErr) throw new Error(`Failed loading post-repack retainer job ${job.id}: ${postRepackErr.message}`);
  const postParentRow = parseValidRowNum_(postRepackJob?.sheet_row_num ?? reconcRes.job.sheet_row_num);
  const postDelta = postParentRow !== null ? postParentRow - 2 : 0;

  if (beforeEndBookingSnap && !skipBookingReconcile) {
    await (await import("./bookingAdjustmentsService.js")).reconcileJobBookingAfterMutation({
      supabase,
      sbCtx,
      beforeSnapshot: beforeEndBookingSnap,
      afterJobId: job.id,
      sessionUser,
      sourceOrigin: "portal",
      bookingOptions,
      skipCacheAndDirty: true,
    }).catch(() => null);
  }
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

  const addedChildRows = (reconcRes.mutRes?.newChildInfos || []).map((ci) =>
    retMod.buildRetainerUiChildRow_({
      rowNum: ci.vRowNum + postDelta,
      client: effClient,
      jobName: effJobName,
      vat,
      isJobCosting,
      amount: perInvoiceAmount,
      sentDate: ci.sentStr,
      daysToPay: defaultDaysToPay,
      ref: ci.ref,
    })
  );

  return {
    handled: true,
    success: true,
    trimmed: 0,
    grown: newRowDates.length,
    trimmedRowNums: [],
    addedChildRows,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    resolvedClient: effClient,
    resolvedJobName: effJobName,
    formattedNewEndDate,
    parentRowNum: postParentRow,
  };
  });
}

export async function changeRetainerStartDateDirect({
  clientSheetId,
  masterSheetId = "",
  client = "",
  jobName = "",
  parentRowNum = null,
  newStartDate,
  newEndDate = undefined,
  noEndDate = undefined,
  newMonthlyAmount = undefined,
  invoiceSendDay = undefined,
  clientName = "",
  preloadedTolerances = null,
  isAdmin = true,
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
  dryRun = false,
  skipBookingReconcile = false,
  sessionUser = null,
  bookingOptions = null,
}) {
  if (!clientSheetId || !newStartDate) return { handled: false };

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;
  return await withDeferredClientCommit(sbCtx, async () => {
  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  const ctx = await loadConfirmedRetainerContextDirect_(supabase, sbCtx, {
    jobUuid,
    retainerSeriesId,
    retainerPeriodId,
    parentRowNum,
    client,
    jobName,
  });
  if (!ctx?.job?.id) return { handled: false };

  const { job, isJobCosting } = ctx;
  const beforeStartBookingSnap = !skipBookingReconcile && !dryRun
    ? await (await import("./bookingAdjustmentsService.js"))
        .captureJobBookingSnapshot(supabase, sbCtx.clientId, job.id, { preloadedJob: job })
        .catch(() => null)
    : null;
  const proj = projectSingleConfirmedRetainerGrid_(ctx, 2);
  const parentRow = proj.parentRow;
  const childRows = proj.childRows;
  const validRealParent = parseValidRowNum_(job.sheet_row_num);
  const rowDelta = validRealParent !== null ? validRealParent - 2 : 0;

  const newStart = retMod.retParseSheetDate(newStartDate);
  if (!newStart) return { handled: true, success: false, error: "Invalid new start date" };
  const formattedNewStart = retMod.retFmtDate(newStart);

  const oldStartDate = safeDateCell_(retMod, parentRow, 37, 5, isJobCosting);
  const currentEndDateStr = isJobCosting
    ? (nonFormulaStr_(parentRow[6]) || nonFormulaStr_(parentRow[38]))
    : nonFormulaStr_(parentRow[38]);
  const currentEndDate = currentEndDateStr ? retMod.retParseSheetDate(currentEndDateStr) : null;

  const effectiveNoEndDate =
    noEndDate === true || isNoEndDateSentinel(newEndDate)
      ? true
      : newEndDate !== undefined
        ? false
        : !currentEndDate || isNoEndDateSentinel(currentEndDateStr) || currentEndDate.getFullYear() >= 2035;

  const parsedNewEnd = !effectiveNoEndDate && newEndDate !== undefined ? retMod.retParseSheetDate(newEndDate) : null;
  const finalEnd = effectiveNoEndDate ? new Date(2050, 11, 31) : parsedNewEnd || currentEndDate;
  if (!effectiveNoEndDate && finalEnd && newStart > finalEnd) {
    return { handled: true, success: false, error: "Start date cannot be after end date." };
  }
  const formattedFinalEnd = effectiveNoEndDate
    ? NO_END_DATE_SHEET_VALUE
    : finalEnd
      ? retMod.retFmtDate(finalEnd)
      : "";

  const effClient = String(parentRow[0] || client || "").trim();
  const effJobName = String(parentRow[1] || jobName || "").trim();
  const hasExplicitAmount = newMonthlyAmount !== undefined && newMonthlyAmount !== null && newMonthlyAmount !== "";
  const revenue = hasExplicitAmount
    ? parseMoneyStrict_(newMonthlyAmount) || 0
    : safeMoneyCell_(retMod, parentRow, 32, 8, isJobCosting);
  const vat = String(parentRow[34] || "").trim();

  const tolerance =
    preloadedTolerances ||
    (await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => ({
      retainerDurationMode: "Raw date rounding",
      retainerInvoiceDay: 28,
      defaultDaysToPay: 30,
    })));
  const defaultDaysToPay = parseNonNegDays_(tolerance?.defaultDaysToPay, 30);
  const b51TargetDay = parseInt(tolerance?.retainerInvoiceDay, 10) > 0 ? parseInt(tolerance.retainerInvoiceDay, 10) : 28;

  const childDates = childRows.map((cr) => retMod.retParseSheetDate(cr.row[43])).filter(Boolean);
  const allChildAmounts = childRows
    .map((cr) => Math.max(0, retMod.retParseMoney(cr.row[41]) - retMod.retParseMoney(cr.row[46])))
    .filter((a) => a > 0);
  const realChildRows = childRows.filter((cr) => retMod.retRowHasRealData(cr.row));
  const realChildDates = realChildRows
    .map((cr) => retMod.RET_INV_SLOTS.map((s) => retMod.retParseSheetDate(cr.row[s.sent])).find(Boolean))
    .filter(Boolean);
  const realChildAmounts = realChildRows
    .map((cr) => Math.max(0, retMod.retParseMoney(cr.row[41]) - retMod.retParseMoney(cr.row[46])))
    .filter((a) => a > 0);
  const intervalMonths =
    retMod.retDetectIntervalMonths(realChildDates.length > 0 ? realChildDates : childDates, parentRow[35], {
      monthlyFee: revenue,
      childAmounts: realChildAmounts.length > 0 ? realChildAmounts : allChildAmounts,
    }) || 1;

  const explicitSendDay = invoiceSendDay ? parseInt(invoiceSendDay, 10) : NaN;
  const firstChildMatchedStartDay = Boolean(oldStartDate && childDates.length > 0 && childDates[0].getDate() === oldStartDate.getDate());
  const defaultSendDay =
    !Number.isNaN(explicitSendDay) && explicitSendDay >= 1 && explicitSendDay <= 31
      ? explicitSendDay
      : realChildDates.length > 0
        ? realChildDates[realChildDates.length - 1].getDate()
        : !firstChildMatchedStartDay && childDates.length > 0
          ? childDates[childDates.length - 1].getDate()
          : b51TargetDay;

  const perInvoiceAmount = Math.round(revenue * intervalMonths * 100) / 100;
  const timingSampleDates = childDates.length > 0 ? childDates : realChildDates;
  const invoiceTimingOffset = retMod.retDetectInvoiceTimingOffset_(
    timingSampleDates,
    oldStartDate || newStart,
    intervalMonths
  );
  const invToPeriodAdjust = invoiceTimingOffset === "before" ? 1 : invoiceTimingOffset === "after" ? -1 : 0;
  const periodToInvAdjust = -invToPeriodAdjust;

  const startYm = newStart.getFullYear() * 12 + newStart.getMonth();
  const hasFiniteEnd = !effectiveNoEndDate && finalEnd && finalEnd.getFullYear() < 2035;
  const durationMonths = hasFiniteEnd ? computeInclusiveRetainerMonths(newStart, finalEnd, tolerance?.retainerDurationMode) : null;
  const endMonthVal = hasFiniteEnd ? startYm + durationMonths - 1 : 2050 * 12 + 11;

  const now = new Date();
  const currentMonthVal = now.getFullYear() * 12 + now.getMonth();
  const firstTargetYm = startYm;

  const periodMonths = [];
  for (let ym = firstTargetYm; ym <= endMonthVal; ym += intervalMonths) {
    periodMonths.push(ym);
    if (periodMonths.length > 240) break;
  }
  const pastCount = periodMonths.filter((ym) => ym <= currentMonthVal).length;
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
  const startDateColIdx = 37;
  const endDateColIdx = 38;
  const revColIdx = 32;
  const shouldWriteEndCol = newEndDate !== undefined || noEndDate !== undefined || !currentEndDate;

  if (realChildRows.length > 0) {
    const expSentIndices = [78, 85, 92];
    const annotatedChildren = childRows.map((cr) => {
      const hasReal = retMod.retRowHasRealData(cr.row);
      const invSent = retMod.RET_INV_SLOTS.map((s) => retMod.retParseSheetDate(cr.row[s.sent])).find(Boolean);
      const expSent = expSentIndices.map((idx) => retMod.retParseSheetDate(cr.row[idx])).find(Boolean);
      const rowDate = invSent || expSent || null;
      const rawYm = rowDate ? rowDate.getFullYear() * 12 + rowDate.getMonth() + invToPeriodAdjust : null;
      return { ...cr, _hasReal: hasReal, _rawYm: rawYm, _effYm: null };
    });

    const hasDirectFirstYm = annotatedChildren.some((cr) => cr._hasReal && cr._rawYm === firstTargetYm);
    for (const cr of annotatedChildren) {
      if (!cr._hasReal) continue;
      const effYm = cr._rawYm === firstTargetYm - 1 && !hasDirectFirstYm ? firstTargetYm : cr._rawYm;
      if (effYm !== null && effYm < firstTargetYm) {
        return {
          handled: true,
          success: false,
          blocked: true,
          blockedReason: "real_data_before_start",
          ...(isAdmin ? { blockedRowNum: cr.rowNum + rowDelta } : {}),
          error: isAdmin
            ? `Cannot change start date - row ${cr.rowNum + rowDelta} already has a real invoice or expense recorded before ${formattedNewStart}.`
            : `Cannot move start date to ${formattedNewStart} because an earlier billing period already has an invoice or expense recorded.`,
        };
      }
      if (hasFiniteEnd && effYm !== null && effYm > endMonthVal) {
        return {
          handled: true,
          success: false,
          blocked: true,
          blockedReason: "real_data_after_end",
          ...(isAdmin ? { blockedRowNum: cr.rowNum + rowDelta } : {}),
          error: isAdmin
            ? `Cannot shorten this retainer - row ${cr.rowNum + rowDelta} already has a real invoice or expense recorded.`
            : "Cannot shorten this retainer because a billing period after that end date already has an invoice or expense recorded.",
        };
      }
      cr._effYm = effYm;
    }
    if (dryRun) return { handled: true, success: true, validated: true };

    const coveredSet = new Set(annotatedChildren.filter((cr) => cr._hasReal && cr._effYm !== null).map((cr) => cr._effYm));
    for (const cr of annotatedChildren) {
      if (cr._hasReal && cr._effYm === null) {
        const fallbackYm = cappedPeriodMonths.find((ym) => !coveredSet.has(ym));
        if (fallbackYm !== undefined) {
          cr._effYm = fallbackYm;
          coveredSet.add(fallbackYm);
        }
      }
    }

    const firstRealIdx = annotatedChildren.findIndex((cr) => cr._hasReal);
    const lastRealIdx = annotatedChildren.map((cr) => cr._hasReal).lastIndexOf(true);
    const realYms = [...coveredSet].sort((a, b) => a - b);
    const minRealYm = realYms.length > 0 ? realYms[0] : firstTargetYm;
    const maxRealYm = realYms.length > 0 ? realYms[realYms.length - 1] : firstTargetYm;

    const uncoveredPeriods = cappedPeriodMonths.filter((ym) => !coveredSet.has(ym));
    const leadingPeriods = uncoveredPeriods.filter((ym) => ym < minRealYm);
    const middlePeriodsRaw = uncoveredPeriods.filter((ym) => ym >= minRealYm && ym <= maxRealYm);
    const trailingPeriodsRaw = uncoveredPeriods.filter((ym) => ym > maxRealYm);

    const leadingPlaceholders = annotatedChildren.slice(0, firstRealIdx);
    const middlePlaceholders = annotatedChildren.slice(firstRealIdx, lastRealIdx + 1).filter((cr) => !cr._hasReal);
    const trailingPlaceholders = annotatedChildren.slice(lastRealIdx + 1);

    const middlePeriods = middlePeriodsRaw.slice(0, middlePlaceholders.length);
    const trailingPeriods = [...middlePeriodsRaw.slice(middlePeriods.length), ...trailingPeriodsRaw];

    const L_want = leadingPeriods.length;
    const L_have = leadingPlaceholders.length;
    const T_want = trailingPeriods.length;
    const T_have = trailingPlaceholders.length;
    const rowShiftAfterLeading = L_want - L_have;
    const shiftedExistingRows = L_want !== L_have;

    const trimmedRowNums = [];
    let grownCount = 0;
    let trimmedCount = 0;

    if (L_want < L_have) {
      trimmedCount += L_have - L_want;
      for (const lp of leadingPlaceholders.slice(0, L_have - L_want)) trimmedRowNums.push(lp.rowNum + rowDelta);
    } else if (L_want > L_have) {
      grownCount += L_want - L_have;
    }
    if (T_want < T_have) {
      trimmedCount += T_have - T_want;
      for (const tp of trailingPlaceholders.slice(T_want)) trimmedRowNums.push(tp.rowNum + rowDelta);
    } else if (T_want > T_have) {
      grownCount += T_want - T_have;
    }

    const reconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job,
      normalizeKind: null,
      repackSlots: false,
      skipBridgeSync: true,
      skipCommit: true,
      mutateProjectedGridFn: async ({ valuesGrid, formulasGrid, notesGrid, headerRow, writeCell }) => {
        const snapshotNotesForR0_ = (r0) => {
          const out = {};
          const prefix = `${r0}:`;
          for (const [k, v] of Object.entries(notesGrid || {})) {
            if (k.startsWith(prefix)) out[k.slice(prefix.length)] = v;
          }
          return out;
        };

        // Snapshot kept leading placeholders (slice from tail, trimming oldest leading rows)
        const L_keep = Math.min(L_have, L_want);
        const keptLeadingOld = leadingPlaceholders.slice(Math.max(0, L_have - L_keep)).map((lp) => {
          const oldR0 = lp.rowNum - 1;
          return {
            oldR0,
            oldVRow: [...(valuesGrid[oldR0] || [])],
            oldFRow: [...(formulasGrid[oldR0] || [])],
            oldNotes: snapshotNotesForR0_(oldR0),
          };
        });

        // Snapshot the middle block (firstRealIdx .. lastRealIdx) verbatim with values, formulas, and notes!
        const preservedMiddle = [];
        for (let idx = firstRealIdx; idx <= lastRealIdx; idx++) {
          const oldR0 = annotatedChildren[idx].rowNum - 1;
          const oldVRow = [...(valuesGrid[oldR0] || [])];
          const oldFRow = [...(formulasGrid[oldR0] || [])];
          preservedMiddle.push({
            isReal: annotatedChildren[idx]._hasReal,
            oldR0,
            oldVRow,
            oldFRow,
            oldNotes: snapshotNotesForR0_(oldR0),
          });
        }

        // Snapshot kept trailing placeholders before rewriting rows
        const T_keep = Math.min(T_have, T_want);
        const keptTrailingOld = trailingPlaceholders.slice(0, T_keep).map((tp) => {
          const oldR0 = tp.rowNum - 1;
          return {
            oldR0,
            oldVRow: [...(valuesGrid[oldR0] || [])],
            oldFRow: [...(formulasGrid[oldR0] || [])],
            oldNotes: snapshotNotesForR0_(oldR0),
          };
        });

        const makeFreshPlaceholderRow = (ym) => {
          const v = new Array(Math.max(headerRow.length, 108)).fill("");
          const f = new Array(Math.max(headerRow.length, 108)).fill("");
          const sentStr = retMod.retFmtDate(makeInvDateForPeriodYm(ym));
          const autoRef = retMod.retGeneratePlaceholderInvoiceRef({ sendDate: sentStr, periodYm: ym, intervalMonths });
          v[0] = f[0] = sanitizeFormulaInput(effClient);
          v[1] = f[1] = sanitizeFormulaInput(effJobName);
          v[34] = f[34] = sanitizeFormulaInput(vat);
          v[41] = f[41] = perInvoiceAmount;
          v[42] = f[42] = autoRef;
          v[43] = f[43] = sentStr;
          v[44] = f[44] = defaultDaysToPay;
          return { v, f, sentStr, ref: autoRef };
        };

        const finalChildEntries = [];
        const updatedChildSlots = [];
        const newChildVInfos = [];
        const rowOffsetRelocations = [];

        // 1. Leading section (L_want): kept leading rows first, then newly grown leading rows (matching legacy 2356-2364)
        for (let k = 0; k < L_want; k++) {
          const sentStr = retMod.retFmtDate(makeInvDateForPeriodYm(leadingPeriods[k]));
          const vRowNum = 2 + 1 + finalChildEntries.length;
          if (k < keptLeadingOld.length) {
            const kl = keptLeadingOld[k];
            const v = [...kl.oldVRow];
            const f = [...kl.oldFRow];
            const fromOffset = kl.oldR0 - 1;
            const toOffset = vRowNum - 2;
            if (fromOffset !== toOffset) {
              rowOffsetRelocations.push({ fromOffset, toOffset });
              const oldR1 = (validRealParent ?? 2) + fromOffset;
              const newR1 = (validRealParent ?? 2) + toOffset;
              for (let fc = 0; fc < f.length; fc++) {
                if (typeof f[fc] === "string" && f[fc].trim().startsWith("=")) {
                  f[fc] = rewriteSheetFormulaForRowAndSlotShift(f[fc], { oldRow1: oldR1, newRow1: newR1 });
                }
              }
            }
            v[43] = f[43] = sentStr;
            const slotUpd = { rowNum: vRowNum, slotNum: 1, sentDate: sentStr };
            if (!String(f[41] ?? "").trim().startsWith("=") && (hasExplicitAmount || !String(v[41] ?? "").trim())) {
              const effAmt = Math.round((perInvoiceAmount + retMod.retParseMoney(v[46])) * 100) / 100;
              v[41] = f[41] = effAmt;
              slotUpd.amount = String(effAmt);
            }
            finalChildEntries.push({ v, f, notes: kl.oldNotes, vRowNum });
            updatedChildSlots.push(slotUpd);
          } else {
            const fresh = makeFreshPlaceholderRow(leadingPeriods[k]);
            finalChildEntries.push({ v: fresh.v, f: fresh.f, notes: {}, vRowNum });
            newChildVInfos.push({ vRowNum, sentStr: fresh.sentStr, ref: fresh.ref });
          }
        }

        // 2. Middle section (real rows untouched + middle placeholders date-updated)
        let mIdx = 0;
        for (const item of preservedMiddle) {
          const v = [...item.oldVRow];
          const f = [...item.oldFRow];
          const vRowNum = 2 + 1 + finalChildEntries.length;
          const fromOffset = item.oldR0 - 1;
          const toOffset = vRowNum - 2;
          if (fromOffset !== toOffset) {
            rowOffsetRelocations.push({ fromOffset, toOffset });
            const oldR1 = (validRealParent ?? 2) + fromOffset;
            const newR1 = (validRealParent ?? 2) + toOffset;
            for (let fc = 0; fc < f.length; fc++) {
              if (typeof f[fc] === "string" && f[fc].trim().startsWith("=")) {
                f[fc] = rewriteSheetFormulaForRowAndSlotShift(f[fc], { oldRow1: oldR1, newRow1: newR1 });
              }
            }
          }
          if (!item.isReal && mIdx < middlePeriods.length) {
            const sentStr = retMod.retFmtDate(makeInvDateForPeriodYm(middlePeriods[mIdx++]));
            v[43] = f[43] = sentStr;
            const slotUpd = { rowNum: vRowNum, slotNum: 1, sentDate: sentStr };
            if (!String(f[41] ?? "").trim().startsWith("=") && (hasExplicitAmount || !String(v[41] ?? "").trim())) {
              const effAmt = Math.round((perInvoiceAmount + retMod.retParseMoney(v[46])) * 100) / 100;
              v[41] = f[41] = effAmt;
              slotUpd.amount = String(effAmt);
            }
            updatedChildSlots.push(slotUpd);
          }
          finalChildEntries.push({ v, f, notes: item.oldNotes, vRowNum });
        }

        // 3. Trailing section (T_want)
        for (let k = 0; k < T_want; k++) {
          const sentStr = retMod.retFmtDate(makeInvDateForPeriodYm(trailingPeriods[k]));
          const vRowNum = 2 + 1 + finalChildEntries.length;
          if (k < T_keep) {
            const kt = keptTrailingOld[k];
            const v = [...kt.oldVRow];
            const f = [...kt.oldFRow];
            const fromOffset = kt.oldR0 - 1;
            const toOffset = vRowNum - 2;
            if (fromOffset !== toOffset) {
              rowOffsetRelocations.push({ fromOffset, toOffset });
              const oldR1 = (validRealParent ?? 2) + fromOffset;
              const newR1 = (validRealParent ?? 2) + toOffset;
              for (let fc = 0; fc < f.length; fc++) {
                if (typeof f[fc] === "string" && f[fc].trim().startsWith("=")) {
                  f[fc] = rewriteSheetFormulaForRowAndSlotShift(f[fc], { oldRow1: oldR1, newRow1: newR1 });
                }
              }
            }
            v[43] = f[43] = sentStr;
            const slotUpd = { rowNum: vRowNum, slotNum: 1, sentDate: sentStr };
            if (!String(f[41] ?? "").trim().startsWith("=") && (hasExplicitAmount || !String(v[41] ?? "").trim())) {
              const effAmt = Math.round((perInvoiceAmount + retMod.retParseMoney(v[46])) * 100) / 100;
              v[41] = f[41] = effAmt;
              slotUpd.amount = String(effAmt);
            }
            finalChildEntries.push({ v, f, notes: kt.oldNotes, vRowNum });
            updatedChildSlots.push(slotUpd);
          } else {
            const fresh = makeFreshPlaceholderRow(trailingPeriods[k]);
            finalChildEntries.push({ v: fresh.v, f: fresh.f, notes: {}, vRowNum });
            newChildVInfos.push({ vRowNum, sentStr: fresh.sentStr, ref: fresh.ref });
          }
        }

        // Wipe old child area and notes on r0 >= 2, then install finalChildEntries cleanly
        for (const k of Object.keys(notesGrid)) {
          const r0 = parseInt(k.split(":")[0], 10);
          if (r0 >= 2) delete notesGrid[k];
        }
        valuesGrid.length = 2;
        formulasGrid.length = 2;
        for (const entry of finalChildEntries) {
          const r0 = entry.vRowNum - 1;
          while (valuesGrid.length <= r0) valuesGrid.push([]);
          while (formulasGrid.length <= r0) formulasGrid.push([]);
          valuesGrid[r0] = entry.v;
          formulasGrid[r0] = entry.f;
          for (const [colStr, noteVal] of Object.entries(entry.notes)) {
            notesGrid[`${r0}:${colStr}`] = noteVal;
          }
        }

        // Write parent columns
        writeCell(1, startDateColIdx, formattedNewStart);
        if (shouldWriteEndCol) {
          writeCell(1, endDateColIdx, formattedFinalEnd);
        }
        if (hasExplicitAmount) {
          writeCell(1, revColIdx, revenue);
        }

        return { updatedChildSlots, newChildVInfos, rowShiftAfterLeading, rowOffsetRelocations };
      },
    });
    if (!reconcRes?.handled) return { handled: false };

    const existingStartDcOverrides = normalizePeriodDirectCostOverridesMap(reconcRes.job?.extra_fields?._periodDirectCostOverrides);
    const existingStartRevOverrides = normalizePeriodRevenueOverridesMap(reconcRes.job?.extra_fields?._periodRevenueOverrides);
    let startShiftedJob = reconcRes.job;
    if (Object.keys(existingStartDcOverrides).length > 0 || Object.keys(existingStartRevOverrides).length > 0) {
      const relocs = Array.isArray(reconcRes.mutRes?.rowOffsetRelocations) ? reconcRes.mutRes.rowOffsetRelocations : [];
      const toOffByFromOff = new Map(relocs.map((r) => [Number(r.fromOffset), Number(r.toOffset)]));
      const sortedChildInvs = (reconcRes.persistedInvs || [])
        .filter((i) => Number(i.row_offset) >= 1 && Number(i.slot_index) === 0)
        .sort((a, b) => Number(a.row_offset) - Number(b.row_offset));
      const remapOverrideMap_ = (existingMap) => {
        const ovByYm = new Map();
        for (const entry of Object.values(existingMap)) {
          if (entry.ym && /^\d{4}-\d{2}$/.test(entry.ym)) ovByYm.set(entry.ym, entry);
        }
        const nextMap = {};
        for (const ci of sortedChildInvs) {
          const d = retMod.retParseSheetDate(ci.send_date);
          const ym = d && !Number.isNaN(d.getTime()) ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}` : "";
          const off = Number(ci.row_offset);
          if (ym && ovByYm.has(ym)) {
            nextMap[String(off - 1)] = { amount: ovByYm.get(ym).amount, ym, rowOffset: off };
          }
        }
        if (Object.keys(nextMap).length === 0 && toOffByFromOff.size > 0) {
          for (const [k, entry] of Object.entries(existingMap)) {
            const oldOff = parseInt(k, 10) + 1;
            const newOff = toOffByFromOff.has(oldOff) ? toOffByFromOff.get(oldOff) : oldOff;
            if (newOff >= 1) nextMap[String(newOff - 1)] = { ...entry, rowOffset: newOff };
          }
        }
        return nextMap;
      };
      const nextExtra = { ...(reconcRes.job.extra_fields || {}) };
      if (Object.keys(existingStartDcOverrides).length > 0) {
        const nextDcOverrides = remapOverrideMap_(existingStartDcOverrides);
        if (Object.keys(nextDcOverrides).length > 0) nextExtra._periodDirectCostOverrides = nextDcOverrides;
        else delete nextExtra._periodDirectCostOverrides;
      }
      if (Object.keys(existingStartRevOverrides).length > 0) {
        const nextRevOverrides = remapOverrideMap_(existingStartRevOverrides);
        if (Object.keys(nextRevOverrides).length > 0) nextExtra._periodRevenueOverrides = nextRevOverrides;
        else delete nextExtra._periodRevenueOverrides;
      }
      const { error: startShiftUpdErr } = await supabase
        .from("pulse_jobs")
        .update({ extra_fields: nextExtra })
        .eq("id", job.id)
        .eq("client_id", sbCtx.clientId);
      if (startShiftUpdErr) throw new Error(`Failed updating retainer start-shift overrides (${job.id}): ${startShiftUpdErr.message}`);
      startShiftedJob = { ...reconcRes.job, extra_fields: nextExtra };
    }

    await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
      tabName: "Confirmed",
      job: startShiftedJob,
      invoices: reconcRes.persistedInvs,
      expenses: reconcRes.persistedExps,
      billingIntervalMonths: intervalMonths,
      invoiceSendDay: defaultSendDay,
    });
    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });

    const { data: postJob, error: postJobErr } = await supabase
      .from("pulse_jobs")
      .select("sheet_row_num")
      .eq("id", job.id)
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (postJobErr) throw new Error(`Failed loading post-shift retainer job ${job.id}: ${postJobErr.message}`);
    const postParent = parseValidRowNum_(postJob?.sheet_row_num ?? reconcRes.job.sheet_row_num);
    const postDelta = postParent !== null ? postParent - 2 : 0;

    if (beforeStartBookingSnap && !skipBookingReconcile) {
      await (await import("./bookingAdjustmentsService.js")).reconcileJobBookingAfterMutation({
        supabase,
        sbCtx,
        beforeSnapshot: beforeStartBookingSnap,
        afterJobId: job.id,
        sessionUser,
        sourceOrigin: "portal",
        bookingOptions,
        skipCacheAndDirty: true,
      }).catch(() => null);
    }
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

    return {
      handled: true,
      success: true,
      trimmed: trimmedCount,
      grown: grownCount,
      trimmedRowNums,
      addedChildRows: (reconcRes.mutRes?.newChildVInfos || []).map((ci) =>
        retMod.buildRetainerUiChildRow_({
          rowNum: ci.vRowNum + postDelta,
          client: effClient,
          jobName: effJobName,
          vat,
          isJobCosting,
          amount: perInvoiceAmount,
          sentDate: ci.sentStr,
          daysToPay: defaultDaysToPay,
          ref: ci.ref,
        })
      ),
      updatedChildSlots: (reconcRes.mutRes?.updatedChildSlots || []).map((u) => ({
        ...u,
        rowNum: u.rowNum + postDelta,
      })),
      shiftedExistingRows,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      resolvedClient: effClient,
      resolvedJobName: effJobName,
      formattedNewStart,
      formattedFinalEnd,
      hasExplicitAmount,
      revenue,
      parentRowNum: postParent,
    };
  }

  // Branches 2, 3, 4: All-placeholder start date rewrite
  const targetCount = newRowDates.length;
  const currentCount = childRows.length;
  if (targetCount < currentCount) {
    const blocked = childRows.slice(targetCount).find((cr) => retMod.retRowHasRealData(cr.row));
    if (blocked) {
      return {
        handled: true,
        success: false,
        blocked: true,
        blockedReason: "real_data_after_end",
        ...(isAdmin ? { blockedRowNum: blocked.rowNum + rowDelta } : {}),
        error: isAdmin
          ? `Cannot shorten this retainer - row ${blocked.rowNum + rowDelta} already has a real invoice or expense recorded.`
          : "Cannot shorten this retainer because a billing period after that end date already has an invoice or expense recorded.",
      };
    }
  }
  if (dryRun) return { handled: true, success: true, validated: true };

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    job,
    normalizeKind: null,
    extraChildRows: Math.max(0, targetCount - currentCount),
    repackSlots: false,
    skipBridgeSync: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ valuesGrid, formulasGrid, writeCell }) => {
      writeCell(1, startDateColIdx, formattedNewStart);
      if (shouldWriteEndCol) {
        writeCell(1, endDateColIdx, formattedFinalEnd);
      }
      if (hasExplicitAmount) {
        writeCell(1, revColIdx, revenue);
      }

      const updatedChildSlots = [];
      const newChildVInfos = [];
      for (let i = 0; i < targetCount; i++) {
        const vRowNum = 3 + i;
        const r0 = vRowNum - 1;
        const sentStr = retMod.retFmtDate(newRowDates[i]);
        if (i < currentCount) {
          const curRef = String(valuesGrid[r0]?.[42] ?? "").trim();
          const curStatus = String(valuesGrid[r0]?.[45] ?? "").trim();
          const isManualBlank = !curRef && !curStatus;
          writeCell(r0, 43, sentStr);
          if (!isManualBlank) {
            writeCell(r0, 41, perInvoiceAmount);
          }
          updatedChildSlots.push({
            rowNum: vRowNum,
            slotNum: 1,
            ...(isManualBlank ? {} : { amount: String(perInvoiceAmount) }),
            sentDate: sentStr,
          });
        } else {
          const autoRef = retMod.retGeneratePlaceholderInvoiceRef({ sendDate: sentStr, intervalMonths });
          writeCell(r0, 0, sanitizeFormulaInput(effClient));
          writeCell(r0, 1, sanitizeFormulaInput(effJobName));
          writeCell(r0, 34, sanitizeFormulaInput(vat));
          writeCell(r0, 41, perInvoiceAmount);
          writeCell(r0, 42, autoRef);
          writeCell(r0, 43, sentStr);
          writeCell(r0, 44, defaultDaysToPay);
          newChildVInfos.push({ vRowNum, sentStr, ref: autoRef });
        }
      }

      for (let i = targetCount; i < currentCount; i++) {
        const r0 = 2 + i;
        for (let c = 0; c < Math.max(valuesGrid[r0]?.length || 0, 108); c++) {
          writeCell(r0, c, "");
        }
      }
      return { updatedChildSlots, newChildVInfos };
    },
  });
  if (!reconcRes?.handled) return { handled: false };

  await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    job: reconcRes.job,
    invoices: reconcRes.persistedInvs,
    expenses: reconcRes.persistedExps,
    billingIntervalMonths: intervalMonths,
    invoiceSendDay: defaultSendDay,
  });
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });

  const { data: postJob, error: postJobErr } = await supabase
    .from("pulse_jobs")
    .select("sheet_row_num")
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (postJobErr) throw new Error(`Failed loading post-rewrite retainer job ${job.id}: ${postJobErr.message}`);
  const postParent = parseValidRowNum_(postJob?.sheet_row_num ?? reconcRes.job.sheet_row_num);
  const postDelta = postParent !== null ? postParent - 2 : 0;

  if (beforeStartBookingSnap && !skipBookingReconcile) {
    await (await import("./bookingAdjustmentsService.js")).reconcileJobBookingAfterMutation({
      supabase,
      sbCtx,
      beforeSnapshot: beforeStartBookingSnap,
      afterJobId: job.id,
      sessionUser,
      sourceOrigin: "portal",
      bookingOptions,
      skipCacheAndDirty: true,
    }).catch(() => null);
  }
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

  const trimmedRowNums = targetCount < currentCount
    ? childRows.slice(targetCount).map((c) => c.rowNum + rowDelta)
    : [];

  return {
    handled: true,
    success: true,
    trimmed: Math.max(0, currentCount - targetCount),
    grown: Math.max(0, targetCount - currentCount),
    trimmedRowNums,
    addedChildRows: (reconcRes.mutRes?.newChildVInfos || []).map((ci) =>
      retMod.buildRetainerUiChildRow_({
        rowNum: ci.vRowNum + postDelta,
        client: effClient,
        jobName: effJobName,
        vat,
        isJobCosting,
        amount: perInvoiceAmount,
        sentDate: ci.sentStr,
        daysToPay: defaultDaysToPay,
        ref: ci.ref,
      })
    ),
    updatedChildSlots: (reconcRes.mutRes?.updatedChildSlots || []).map((u) => ({
      ...u,
      rowNum: u.rowNum + postDelta,
    })),
    shiftedExistingRows: false,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    resolvedClient: effClient,
    resolvedJobName: effJobName,
    formattedNewStart,
    formattedFinalEnd,
    hasExplicitAmount,
    revenue,
    parentRowNum: postParent,
  };
  });
}

export async function changeRetainerSendDatesDirect({
  clientSheetId,
  masterSheetId = "",
  client = "",
  clientName = "",
  jobName = "",
  parentRowNum = null,
  newSendDay,
  applyTo = "placeholders",
  expectedByDate = null,
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
}) {
  if (!clientSheetId || newSendDay === undefined || newSendDay === null || newSendDay === "") {
    return { handled: false };
  }
  const parsedDay = newSendDay === "end" ? "end" : parseInt(newSendDay, 10);
  if (parsedDay !== "end" && (Number.isNaN(parsedDay) || parsedDay < 1 || parsedDay > 31)) {
    return { handled: true, success: false, statusCode: 400, error: "Invalid send day (must be 1-31 or 'end')" };
  }

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  const ctx = await loadConfirmedRetainerContextDirect_(supabase, sbCtx, {
    jobUuid,
    retainerSeriesId,
    retainerPeriodId,
    parentRowNum,
    client,
    jobName,
  });
  if (!ctx?.job?.id) return { handled: false };

  const { job, isJobCosting } = ctx;
  const proj = projectSingleConfirmedRetainerGrid_(ctx, 2);
  const parentRow = proj.parentRow;
  const childRows = proj.childRows;
  const validRealParent = parseValidRowNum_(job.sheet_row_num);
  const rowDelta = validRealParent !== null ? validRealParent - 2 : 0;

  const startDate = safeDateCell_(retMod, parentRow, 37, 5, isJobCosting);
  const childDates = childRows.map((cr) => retMod.retParseSheetDate(cr.row[43])).filter(Boolean);
  const parentInvDate = retMod.retParseSheetDate(parentRow[43]);
  const allInvoiceDates = (parentInvDate ? [parentInvDate] : []).concat(childDates);
  const rowsToProcess = childRows.length > 0 ? childRows : [{ rowNum: 2, rowOffset: 0, row: parentRow }];
  const childAmounts = rowsToProcess
    .map((cr) => Math.max(0, retMod.retParseMoney(cr.row[41]) - retMod.retParseMoney(cr.row[46])))
    .filter((a) => a > 0);
  const monthlyFee = safeMoneyCell_(retMod, parentRow, 32, 8, isJobCosting);
  const intervalMonths = retMod.retDetectIntervalMonths(allInvoiceDates, parentRow[35], { monthlyFee, childAmounts }) || 1;
  const invoiceTimingOffset = retMod.retDetectInvoiceTimingOffset_(allInvoiceDates, startDate, intervalMonths);
  const timingMonthAdjust = invoiceTimingOffset === "before" ? 1 : invoiceTimingOffset === "after" ? -1 : 0;

  let anchorChildIdx = -1;
  let anchorMonthVal = null;
  for (let k = 0; k < childRows.length; k++) {
    const d = retMod.retParseSheetDate(childRows[k].row[43]);
    const ref = String(childRows[k].row[42] ?? "").trim();
    const st = String(childRows[k].row[45] ?? "").trim();
    const stLow = st.toLowerCase();
    if (d && ((ref && !isPlaceholderInvoice(ref, st)) || stLow.includes("sent") || stLow.includes("paid"))) {
      anchorChildIdx = k;
      anchorMonthVal = d.getFullYear() * 12 + d.getMonth();
      break;
    }
  }
  if (anchorChildIdx === -1 && startDate && childRows.length > 0) {
    anchorChildIdx = 0;
    anchorMonthVal = startDate.getFullYear() * 12 + startDate.getMonth() - timingMonthAdjust;
  }

  const slotUpdates = [];
  const updatedSlotsMeta = [];

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    job,
    normalizeKind: null,
    repackSlots: false,
    skipBridgeSync: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ writeCell }) => {
      for (let i = 0; i < rowsToProcess.length; i++) {
        const cr = rowsToProcess[i];
        const rNum = cr.rowNum;
        const ref1 = String(cr.row[42] ?? "").trim();
        const st1 = String(cr.row[45] ?? "").trim();
        const st1Low = st1.toLowerCase();
        const isPlaceholder = (!ref1 || isPlaceholderInvoice(ref1, st1)) && !st1Low.includes("sent") && !st1Low.includes("paid");
        if (applyTo === "placeholders" && !isPlaceholder) {
          continue;
        }

        const existingDate = retMod.retParseSheetDate(cr.row[43]);

        let baseYear, baseMonth0;
        if (anchorChildIdx !== -1 && anchorMonthVal !== null && childRows.length > 0) {
          const schedMonthVal = anchorMonthVal + (i - anchorChildIdx) * intervalMonths;
          baseYear = Math.floor(schedMonthVal / 12);
          baseMonth0 = ((schedMonthVal % 12) + 12) % 12;
        } else if (existingDate) {
          baseYear = existingDate.getFullYear();
          baseMonth0 = existingDate.getMonth();
        } else if (startDate) {
          const mVal = startDate.getFullYear() * 12 + startDate.getMonth() + i * intervalMonths;
          baseYear = Math.floor(mVal / 12);
          baseMonth0 = ((mVal % 12) + 12) % 12;
        } else {
          continue;
        }

        const maxDays = new Date(baseYear, baseMonth0 + 1, 0).getDate();
        const targetDay = parsedDay === "end" ? maxDays : Math.min(parsedDay, maxDays);
        const newDate = new Date(baseYear, baseMonth0, targetDay);
        const formattedDate = retMod.retFmtDate(newDate);

        writeCell(rNum - 1, 43, formattedDate);
        slotUpdates.push({ rowNum: rNum + rowDelta, slotNum: 1, sentDate: formattedDate });
        updatedSlotsMeta.push({
          rowNum: rNum + rowDelta,
          prevDate: existingDate,
          newDate,
          formattedDate,
          isPlaceholder,
        });
      }
      return {};
    },
  });
  if (!reconcRes?.handled) return { handled: false };

  await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    job: reconcRes.job,
    invoices: reconcRes.persistedInvs,
    expenses: reconcRes.persistedExps,
    billingIntervalMonths: intervalMonths,
    invoiceSendDay: parsedDay === "end" ? 31 : parsedDay,
  });
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

  const { movedIntoFuture, updatedExpectedDate } = retMod.evaluateRetainerSendDatesMovedIntoFuture(
    updatedSlotsMeta,
    expectedByDate,
    new Date()
  );

  return {
    handled: true,
    success: true,
    updatedCount: slotUpdates.length,
    slotUpdates,
    movedIntoFuture,
    updatedExpectedDate,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    resolvedClient: parentRow[0] || client,
    resolvedJobName: parentRow[1] || jobName,
  };
}

export async function changeRetainerMonthlyAmountDirect({
  clientSheetId,
  masterSheetId = "",
  client = "",
  clientName = "",
  jobName = "",
  parentRowNum = null,
  changeMonth, changeYear, newMonthlyAmount, newMonthlyDirectCosts = undefined,
  changeWholeRetainer = false, singleMonthOnly = false,
  sourceInvoiceRef = null, sourceInvoiceSentDate = null, sourceInvoiceDaysToPay = null, sourceInvoiceStatus = null, sourceConfirmedRow = null,
  jobUuid = null, retainerSeriesId = null, retainerPeriodId = null, allowPlacedTargetPeriod = false,
  isAdmin = false, skipBookingReconcile = false, sessionUser = null, bookingOptions = null,
}) {
  if (!clientSheetId || newMonthlyAmount === undefined || newMonthlyAmount === null || newMonthlyAmount === "") return { handled: false };
  const parsedAmount = parseMoneyStrict_(newMonthlyAmount);
  if (Number.isNaN(parsedAmount) || parsedAmount < 0) {
    return { handled: true, success: false, statusCode: 400, error: "Monthly amount must be a valid non-negative number." };
  }
  if (!singleMonthOnly && parsedAmount <= 0) {
    return { handled: true, success: false, statusCode: 400, error: "Monthly amount must be greater than zero." };
  }
  const dcOpt = parseOptionalSplitDirectCosts(newMonthlyDirectCosts);
  if (dcOpt.error) return { handled: true, success: false, statusCode: 400, error: dcOpt.error };
  const hasExplicitNewDc = dcOpt.hasValue;
  const parsedDirectCosts = dcOpt.value ?? 0;

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  const ctx = await loadConfirmedRetainerContextDirect_(supabase, sbCtx, {
    jobUuid,
    retainerSeriesId,
    retainerPeriodId,
    parentRowNum,
    client,
    jobName,
  });
  if (!ctx?.job?.id) return { handled: false };

  const { job, headerRow, isJobCosting } = ctx;
  const beforeEndBookingSnap = !skipBookingReconcile
    ? await (await import("./bookingAdjustmentsService.js")).captureJobBookingSnapshot(supabase, sbCtx.clientId, job.id, { preloadedJob: job }).catch(() => null)
    : null;
  const proj = projectSingleConfirmedRetainerGrid_(ctx, 2);
  const parentRow = proj.parentRow;
  const childRows = proj.childRows;
  const validRealParent = parseValidRowNum_(job.sheet_row_num);
  const realParent = validRealParent ?? 2;
  const rowDelta = validRealParent !== null ? validRealParent - 2 : 0;

  const effClient = String(parentRow[0] || client || "").trim();
  const effJobName = String(parentRow[1] || jobName || "").trim();
  const revColIdx = 32;

  const startDate = safeDateCell_(retMod, parentRow, 37, 5, isJobCosting);
  const oldEndDate = safeDateCell_(retMod, parentRow, 38, 6, isJobCosting);
  const childDates = childRows.map((cr) => retMod.retParseSheetDate(cr.row[43])).filter(Boolean);
  const parentInvDate = retMod.retParseSheetDate(parentRow[43]);
  const allInvoiceDates = (parentInvDate ? [parentInvDate] : []).concat(childDates);
  const currentMonthlyRev = safeMoneyCell_(retMod, parentRow, 32, 8, isJobCosting);
  const childAmounts = childRows
    .map((cr) => Math.max(0, retMod.retParseMoney(cr.row[41]) - retMod.retParseMoney(cr.row[46])))
    .filter((a) => a > 0);
  const intervalMonths =
    retMod.retDetectIntervalMonths(allInvoiceDates, parentRow[35], { monthlyFee: currentMonthlyRev, childAmounts }) || 1;
  const invoiceTimingOffset = retMod.retDetectInvoiceTimingOffset_(allInvoiceDates, startDate, intervalMonths);
  const timingMonthAdjust = invoiceTimingOffset === "before" ? 1 : invoiceTimingOffset === "after" ? -1 : 0;

  const startMonthVal = startDate ? startDate.getFullYear() * 12 + startDate.getMonth() : null;
  const changeMonthVal =
    changeYear !== undefined && changeMonth !== undefined
      ? Number(changeYear) * 12 + Number(changeMonth)
      : null;

  const isWholeRetainerUpdate =
    Boolean(changeWholeRetainer) || (changeMonthVal !== null && startMonthVal !== null && changeMonthVal <= startMonthVal);

  // Mode A: Whole retainer update
  if (isWholeRetainerUpdate) {
    const allRowsForCheck = [{ rowNum: 2, row: parentRow }, ...childRows];
    const blockedRow = allowPlacedTargetPeriod
      ? childRows.find((cr) => {
          if (cr.rowOffset < 2) return false;
          const refStr = String(cr.row?.[42] ?? "").trim();
          const stStr = String(cr.row?.[45] ?? "").trim();
          return Boolean(refStr && !isPlaceholderInvoice(refStr, stStr));
        })
      : allRowsForCheck.find((r) => retMod.retRowHasRealData(r.row));
    if (blockedRow) {
      return {
        handled: true,
        success: false,
        statusCode: 400,
        error: isAdmin
          ? `Cannot change the whole retainer monthly amount because row ${blockedRow.rowNum + rowDelta} already has a real invoice or expense recorded. Please select a future month to split.`
          : "Cannot change the whole retainer monthly amount because a billing period already has a real invoice or expense recorded. Please select a future month to split.",
      };
    }

    const perInvoiceAmount = parsedAmount * intervalMonths;
    const reconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job,
      normalizeKind: null,
      repackSlots: false,
      skipBridgeSync: true,
      skipCommit: true,
      mutateProjectedGridFn: async ({ valuesGrid, formulasGrid, writeCell }) => {
        writeCell(1, revColIdx, parsedAmount);
        if (hasExplicitNewDc) {
          if (isJobCosting) writeCell(1, 10, parsedDirectCosts);
          else writeCell(1, 33, parsedDirectCosts);
        }
        for (const cr of childRows) {
          const refStr = String(cr.row?.[42] ?? "").trim();
          const stStr = String(cr.row?.[45] ?? "").trim();
          const isRealInv = Boolean(refStr && !isPlaceholderInvoice(refStr, stStr));
          if (!(allowPlacedTargetPeriod && isRealInv)) {
            const existingRech = retMod.retParseMoney(cr.row[46]);
            writeCell(cr.rowNum - 1, 41, Math.round((perInvoiceAmount + existingRech) * 100) / 100);
          }
          if (hasExplicitNewDc) {
            applySplitDirectCostsToChildRow({
              srcV: valuesGrid[cr.rowNum - 1] || cr.row, srcF: formulasGrid[cr.rowNum - 1] || [],
              dstR0: cr.rowNum - 1, dirCostVal: parsedDirectCosts, intervalMonths,
              vatFallback: String(parentRow[34] || "Yes"), fallbackDate: String(cr.row?.[43] || ""), writeCell,
            });
          }
        }
        return {};
      },
    });
    if (!reconcRes?.handled) return { handled: false };

    if (
      allowPlacedTargetPeriod &&
      reconcRes.job?.extra_fields &&
      typeof reconcRes.job.extra_fields === "object" &&
      reconcRes.job.extra_fields._periodRevenueOverrides
    ) {
      const nextExtra = { ...reconcRes.job.extra_fields };
      delete nextExtra._periodRevenueOverrides;
      const { error: clrRevOvrErr } = await supabase
        .from("pulse_jobs")
        .update({ extra_fields: nextExtra })
        .eq("id", job.id)
        .eq("client_id", sbCtx.clientId);
      if (clrRevOvrErr) throw new Error(`Failed clearing retainer period revenue overrides (${job.id}): ${clrRevOvrErr.message}`);
      reconcRes.job = { ...reconcRes.job, extra_fields: nextExtra };
    }

    await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
      tabName: "Confirmed",
      job: reconcRes.job,
      invoices: reconcRes.persistedInvs,
      expenses: reconcRes.persistedExps,
      billingIntervalMonths: intervalMonths,
    });
    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });
    if (beforeEndBookingSnap && !skipBookingReconcile) {
      await (await import("./bookingAdjustmentsService.js")).reconcileJobBookingAfterMutation({
        supabase,
        sbCtx,
        beforeSnapshot: beforeEndBookingSnap,
        afterJobId: job.id,
        sessionUser,
        sourceOrigin: "portal",
        bookingOptions,
        skipCacheAndDirty: true,
      }).catch(() => null);
    }
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

    return {
      handled: true,
      success: true,
      updatedInPlace: true,
      rowsUpdated: childRows.length + 1,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  // Mode B: Mid-retainer split at matchedRow
  let anchorChildIdx = -1;
  let anchorPeriodMonthVal = null;
  for (let k = 0; k < childRows.length; k++) {
    const d = retMod.retParseSheetDate(childRows[k].row[43]);
    const ref = String(childRows[k].row[42] ?? "").trim();
    if (d && ref && !isPlaceholderInvoice(ref)) {
      anchorChildIdx = k;
      anchorPeriodMonthVal = d.getFullYear() * 12 + d.getMonth() + timingMonthAdjust;
      break;
    }
  }
  if (anchorChildIdx === -1 && startDate && childRows.length > 0) {
    anchorChildIdx = 0;
    anchorPeriodMonthVal = startDate.getFullYear() * 12 + startDate.getMonth() + timingMonthAdjust;
  }

  const allRowsForMatch = [{ rowNum: 2, rowOffset: 0, row: parentRow, isParent: true }, ...childRows];
  const datedRows = allRowsForMatch
    .map((r, idx) => {
      const rawDate = retMod.retParseSheetDate(r.row[43]);
      let rowMonthVal = rawDate ? rawDate.getFullYear() * 12 + rawDate.getMonth() + timingMonthAdjust : null;
      if (idx > 0 && anchorChildIdx !== -1 && anchorPeriodMonthVal !== null) {
        const childK = idx - 1;
        rowMonthVal = anchorPeriodMonthVal + (childK - anchorChildIdx) * intervalMonths;
      }
      return { ...r, invDate: rawDate, rowMonthVal };
    })
    .filter((r) => r.rowMonthVal !== null || r.invDate);

  let matchedRow = null;
  let matchedRowPeriodStartVal = null;
  for (let i = datedRows.length - 1; i >= 0; i--) {
    const rmv =
      datedRows[i].rowMonthVal !== null
        ? datedRows[i].rowMonthVal
        : datedRows[i].invDate.getFullYear() * 12 + datedRows[i].invDate.getMonth() + timingMonthAdjust;
    if (rmv <= changeMonthVal) {
      matchedRow = datedRows[i];
      matchedRowPeriodStartVal = rmv;
      break;
    }
  }

  if (!matchedRow) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: isAdmin ? "Could not find a row covering that month" : "Could not find a billing period covering that month.",
    };
  }
  if (/** @type {any} */ (matchedRow).isParent || matchedRow.rowOffset === 0) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: isAdmin ? "Change month falls within parent row" : "Change month falls within the initial period.",
    };
  }
  const matchedRowPeriodEndVal = matchedRowPeriodStartVal + intervalMonths - 1;
  if (changeMonthVal > matchedRowPeriodEndVal) {
    return {
      handled: true,
      success: false,
      statusCode: 200,
      blocked: true,
      error: isAdmin
        ? "Requested month doesn't have an invoice row yet."
        : "Requested month doesn't have a scheduled invoice yet.",
    };
  }
  if (intervalMonths > 1 && changeMonthVal !== matchedRowPeriodStartVal) {
    return { handled: true, success: false, statusCode: 200, blocked: true, error: "Change falls in the middle of an invoicing period." };
  }

  const splitOffset = matchedRow.rowOffset; // >= 1
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const changeMonthLabel = `${months[changeMonth]} ${changeYear}`;
  const baseJobName = effJobName.replace(/\s*\(\w{3} \d{4}-?\)\s*$/, "").trim();
  const hasBeforePeriod = splitOffset > 1;
  const hasAfterPeriod = splitOffset < childRows.length;
  const nextPeriodStartVal = matchedRowPeriodStartVal + intervalMonths;
  const nextPeriodYear = Math.floor(nextPeriodStartVal / 12);
  const nextPeriodMonth = ((nextPeriodStartVal % 12) + 12) % 12;

  if (singleMonthOnly) {
    const targetInvRef = String(matchedRow.row[42] ?? "").trim();
    const targetInvSt = String(matchedRow.row[45] ?? "").trim().toLowerCase();
    if (
      !allowPlacedTargetPeriod &&
      ((targetInvRef && !isPlaceholderInvoice(targetInvRef, targetInvSt)) ||
        targetInvSt.includes("sent") ||
        targetInvSt.includes("paid"))
    ) {
      return {
        handled: true,
        success: false,
        statusCode: 400,
        error: "This billing period already has a real invoice recorded. Update the invoice in your accounting software instead.",
      };
    }

    // Single-period retainer: update in place (allows £0.00 pause)
    if (!hasBeforePeriod && !hasAfterPeriod) {
      return await changeRetainerMonthlyAmountDirect({
        clientSheetId,
        masterSheetId,
        client,
        clientName,
        jobName,
        parentRowNum,
        changeMonth,
        changeYear,
        newMonthlyAmount: parsedAmount,
        changeWholeRetainer: true,
        singleMonthOnly: true,
        allowPlacedTargetPeriod,
        jobUuid: job.id,
        retainerSeriesId: job.retainer_series_id || null,
        isAdmin,
        sessionUser,
        bookingOptions,
      });
    }

    // First period of multi-period retainer: peel Periods 2..N off at base fee, then update Period 1 in place
    if (!hasBeforePeriod && hasAfterPeriod) {
      const tailRes = await changeRetainerMonthlyAmountDirect({
        clientSheetId,
        masterSheetId,
        client,
        clientName,
        jobName,
        parentRowNum,
        changeMonth: nextPeriodMonth,
        changeYear: nextPeriodYear,
        newMonthlyAmount: currentMonthlyRev,
        changeWholeRetainer: false,
        singleMonthOnly: false,
        allowPlacedTargetPeriod,
        jobUuid: job.id,
        retainerSeriesId: job.retainer_series_id || null,
        isAdmin,
        sessionUser,
        bookingOptions,
      });
      if (!tailRes?.success) return tailRes;
      const headRes = await changeRetainerMonthlyAmountDirect({
        clientSheetId,
        masterSheetId,
        client,
        clientName,
        jobName,
        parentRowNum: null,
        changeMonth,
        changeYear,
        newMonthlyAmount: parsedAmount,
        changeWholeRetainer: true,
        singleMonthOnly: true,
        allowPlacedTargetPeriod,
        jobUuid: job.id,
        retainerSeriesId: job.retainer_series_id || null,
        isAdmin,
        sessionUser,
        bookingOptions,
      });
      return {
        ...(headRes || tailRes),
        mode: "single_month_split",
        singleMonthOnly: true,
      };
    }
  }

  const newJobName = singleMonthOnly
    ? `${baseJobName} (${changeMonthLabel})`
    : `${baseJobName} (${changeMonthLabel}-)`;

  const oldJobNewEndDate = new Date(changeYear, changeMonth, 0);
  const newJobStartDate = new Date(changeYear, changeMonth, 1);
  const oldJobEndFormatted = retMod.retFmtDate(oldJobNewEndDate);
  const newJobStartFormatted = retMod.retFmtDate(newJobStartDate);
  const newJobEndFormatted = oldEndDate ? retMod.retFmtDate(oldEndDate) : sanitizeFormulaInput(nonFormulaStr_(parentRow[38]));
  const dirCostVal = hasExplicitNewDc ? parsedDirectCosts : safeMoneyCell_(retMod, parentRow, 33, 10, isJobCosting);
  const newPerInvoiceAmount = parsedAmount * intervalMonths;

  const newParentRowNum = validRealParent !== null ? validRealParent + splitOffset : null;
  const relabelCount = childRows.length - (splitOffset - 1);

  // Capture any standalone Confirmed source job BEFORE inserting newJob or shifting rows!
  let sourceJobToDelete = null;
  const parsedSourceConfirmedRow = sourceConfirmedRow ? parseInt(sourceConfirmedRow, 10) : null;
  if (parsedSourceConfirmedRow && !Number.isNaN(parsedSourceConfirmedRow) && parsedSourceConfirmedRow >= 2) {
    let { data: srcJobRow, error: srcLookupErr } = await supabase
      .from("pulse_jobs")
      .select("id, retainer_series_id")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .eq("sheet_row_num", parsedSourceConfirmedRow)
      .neq("id", job.id)
      .maybeSingle();
    if (srcLookupErr) throw new Error(`Failed looking up source confirmed job: ${srcLookupErr.message}`);
    if (!srcJobRow?.id) {
      const placedBundle = await preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: false });
      const placedList = buildPhase8PlacedJobsList_({
        jobs: placedBundle?.jobsByTab?.Confirmed || [],
        invoicesByJobId: placedBundle?.invoicesByJobId,
        expensesByJobId: placedBundle?.expensesByJobId,
        retainerPeriodsByJobId: placedBundle?.retainerPeriodsByJobId,
        seriesById: placedBundle?.relLookup?.seriesById,
        bridgeLayoutByEntityKey: placedBundle?.bridgeLayoutByTab?.Confirmed || null,
        tabName: "Confirmed",
      }) || [];
      const placedMatch = placedList.find(
        (p) => p?.job?.id && p.job.id !== job.id && Number(p.baseRow) === parsedSourceConfirmedRow
      );
      if (placedMatch?.job?.id) srcJobRow = { id: placedMatch.job.id, retainer_series_id: placedMatch.job.retainer_series_id || null };
    }
    if (srcJobRow?.id) sourceJobToDelete = srcJobRow;
  }

  // Build old job & new job via virtual grid projection + parseTabGridToRelationalModel
  const parsedSourceInvSent = sourceInvoiceSentDate ? retMod.retParseSheetDate(sourceInvoiceSentDate) : null;
  const invFkMapRes = await resolveSlotFkMapsDirect_(supabase, sbCtx.clientId, {
    invoiceRefs: sourceInvoiceRef ? [stripSheetTextEscape(sourceInvoiceRef)] : [],
  });
  const sourceAccInvId = sourceInvoiceRef
    ? (invFkMapRes.invFkByRef.get(stripSheetTextEscape(sourceInvoiceRef).toLowerCase()) || null)
    : null;

  // 1. Build NEW retainer job from child rows >= splitOffset, preserving notesGrid entries!
  const splitVGrid = [headerRow];
  const splitFGrid = [headerRow];
  const splitNotesGrid = {};
  for (const [nk, nv] of Object.entries(proj.notesGrid || {})) {
    if (nk.startsWith("1:")) {
      splitNotesGrid[nk] = nv;
    }
  }
  for (let c = 0; c < 5; c++) {
    const val = c === 1 ? newJobName : (parentRow[c] !== undefined ? parentRow[c] : "");
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, c, sanitizeFormulaInput(String(val)));
  }
  const splitTenantKeyInfo = sbCtx?.tenantKeyInfo || (await loadTenantKeyInfo(sbCtx.clientId).catch(() => ({})));
  const splitDcV2Status = await checkDirectCostsV2SchemaStatus({ supabase }).catch(() => ({ jobsReady: false }));
  const splitDcCols = buildChildDirectCostColumnsFromSplit({ parentJob: job, tenantKeyInfo: splitTenantKeyInfo, dirCostVal, isJobCosting });
  const splitIsWave10 = isWave10DirectCostsV2Active(splitTenantKeyInfo);
  if (isJobCosting) {
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 32, parsedAmount);
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 34, sanitizeFormulaInput(String(parentRow[34] ?? "")));
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 35, sanitizeFormulaInput(String(parentRow[35] ?? "Retainer")));
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 36, sanitizeFormulaInput(String(parentRow[36] ?? "")));
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 37, newJobStartFormatted);
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 38, newJobEndFormatted);
    if (splitIsWave10) {
      if (splitDcCols.jc_contractor_costs > 0) writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 10, splitDcCols.jc_contractor_costs);
      if (splitDcCols.jc_external_costs > 0) writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 16, splitDcCols.jc_external_costs);
      const w10f = buildWave10JobRowFormulas(newParentRowNum ?? 2);
      writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 12, "");
      writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 13, w10f.equivContractorFormula);
      writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 14, w10f.contractorCheckFormula);
      writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 33, w10f.totalDirectCostsFormula);
    } else {
      if (splitDcCols.jc_contractor_costs > 0) writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 10, splitDcCols.jc_contractor_costs);
      else if (splitDcCols.jc_external_costs > 0) writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 16, splitDcCols.jc_external_costs);
      const jcFormulas = getJobCostingRowFormulasLetterMap("Confirmed", newParentRowNum ?? 2, { hasExplicitContractorCosts: Boolean(splitDcCols.jc_contractor_costs > 0) });
      for (const [fCol, fStr] of Object.entries(jcFormulas)) writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, colLetterToNum(fCol) - 1, fStr);
    }
  } else {
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 32, parsedAmount);
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 33, dirCostVal);
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 34, sanitizeFormulaInput(String(parentRow[34] ?? "")));
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 35, sanitizeFormulaInput(String(parentRow[35] ?? "Retainer")));
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 36, sanitizeFormulaInput(String(parentRow[36] ?? "")));
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 37, newJobStartFormatted);
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", 1, 38, newJobEndFormatted);
  }

  // Copy child rows `splitOffset..end` to offsets `1..k` on splitVGrid + relocate notesGrid
  const movedOffsets = childRows.filter((cr) => cr.rowOffset >= splitOffset).map((cr) => cr.rowOffset);
  for (let k = 0; k < movedOffsets.length; k++) {
    const srcOff = movedOffsets[k];
    const srcR0 = 1 + srcOff;
    const dstR0 = 2 + k;
    const srcV = [...(proj.valuesGrid[srcR0] || [])];
    const srcF = [...(proj.formulasGrid[srcR0] || [])];
    while (splitVGrid.length <= dstR0) splitVGrid.push([]);
    while (splitFGrid.length <= dstR0) splitFGrid.push([]);
    splitVGrid[dstR0] = srcV;
    splitFGrid[dstR0] = srcF;
    const srcPrefix = `${srcR0}:`;
    for (const [nk, nv] of Object.entries(proj.notesGrid || {})) {
      if (nk.startsWith(srcPrefix)) {
        splitNotesGrid[`${dstR0}:${nk.slice(srcPrefix.length)}`] = nv;
      }
    }
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 0, sanitizeFormulaInput(effClient));
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 1, sanitizeFormulaInput(newJobName));
    writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 34, sanitizeFormulaInput(String(parentRow[34] ?? "")));
    const srcApFormula = String(srcF[41] ?? "").trim().startsWith("=");
    const srcRef1 = String(srcV[42] ?? "").trim();
    const srcSt1 = String(srcV[45] ?? "").trim();
    const srcSt1Low = srcSt1.toLowerCase();
    const srcIsRealInv = (!isPlaceholderInvoice(srcRef1, srcSt1) && srcRef1) || srcSt1Low.includes("sent") || srcSt1Low.includes("paid");
    if (!srcApFormula && !srcIsRealInv) {
      const existingRech = retMod.retParseMoney(srcV[46]);
      writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 41, Math.round((newPerInvoiceAmount + existingRech) * 100) / 100);
    }
    if (hasExplicitNewDc) {
      applySplitDirectCostsToChildRow({
        srcV, srcF, dstR0, dirCostVal, intervalMonths,
        vatFallback: String(parentRow[34] || "Yes"), fallbackDate: newJobStartFormatted,
        writeCell: (r0, c0, val) => writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", r0, c0, val),
      });
    }

    if (k === 0 && (sourceInvoiceRef || sourceInvoiceSentDate)) {
      const validDays = parseNonNegDays_(sourceInvoiceDaysToPay, 30);
      let adoptedAmt = null;
      let adoptedRech = null;
      let adoptedCm = null;
      if (sourceJobToDelete?.id && sourceInvoiceRef) {
        const { data: adoptedInv } = await supabase
          .from("pulse_job_invoices")
          .select("amount, of_which_recharged, cost_month")
          .eq("client_id", sbCtx.clientId)
          .eq("job_id", sourceJobToDelete.id)
          .eq("invoice_ref", stripSheetTextEscape(sourceInvoiceRef))
          .limit(1)
          .maybeSingle();
        if (adoptedInv) {
          adoptedAmt = adoptedInv.amount;
          adoptedRech = adoptedInv.of_which_recharged;
          adoptedCm = adoptedInv.cost_month;
        }
      }
      if (adoptedAmt !== null && adoptedAmt !== undefined && !srcApFormula) {
        writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 41, Number(adoptedAmt) || 0);
      }
      if (adoptedRech !== null && adoptedRech !== undefined && Number(adoptedRech) > 0) {
        writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 46, Number(adoptedRech));
        if (adoptedCm) writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 47, sanitizeFormulaInput(String(adoptedCm)));
      }
      if (sourceInvoiceRef) {
        writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 42, stripSheetTextEscape(sourceInvoiceRef));
      }
      writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 44, validDays);
      if (sourceInvoiceStatus) {
        writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 45, sanitizeFormulaInput(canonicalizeInvoiceStatus(sourceInvoiceStatus)));
      }
      if (parsedSourceInvSent && !Number.isNaN(parsedSourceInvSent.getTime())) {
        writeVirtualGridCell_(splitVGrid, splitFGrid, "Confirmed", dstR0, 43, retMod.retFmtDate(parsedSourceInvSent));
      }
    }
  }

  const parsedNewJobModel = parseTabGridToRelationalModel({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
    tabName: "Confirmed",
    valuesGrid: splitVGrid,
    formulasGrid: splitFGrid,
    notesGrid: splitNotesGrid,
  });
  const parsedNewJob = parsedNewJobModel?.jobs?.[0];
  if (!parsedNewJob) throw new Error("Failed building split retainer new parent job.");

  const newJobSplit = splitEntityFormulasAndNotes({
    entityType: "job",
    record: parsedNewJob,
    tabName: "Confirmed",
  });

  const splitSourceDcOverrides = normalizePeriodDirectCostOverridesMap(job.extra_fields?._periodDirectCostOverrides);
  const splitSourceRevOverrides = normalizePeriodRevenueOverridesMap(job.extra_fields?._periodRevenueOverrides);
  const newJobDcOverrides = {};
  const oldJobDcOverrides = {};
  for (const [k, entry] of Object.entries(splitSourceDcOverrides)) {
    const pIdx = parseInt(k, 10);
    if (!Number.isInteger(pIdx) || pIdx < 0) continue;
    if (pIdx < splitOffset - 1) {
      oldJobDcOverrides[String(pIdx)] = entry;
    } else {
      const shiftedIdx = pIdx - (splitOffset - 1);
      newJobDcOverrides[String(shiftedIdx)] = { ...entry, rowOffset: shiftedIdx + 1 };
    }
  }
  const newJobRevOverrides = {};
  const oldJobRevOverrides = {};
  for (const [k, entry] of Object.entries(splitSourceRevOverrides)) {
    const pIdx = parseInt(k, 10);
    if (!Number.isInteger(pIdx) || pIdx < 0) continue;
    if (pIdx < splitOffset - 1) {
      oldJobRevOverrides[String(pIdx)] = entry;
    } else {
      const shiftedIdx = pIdx - (splitOffset - 1);
      newJobRevOverrides[String(shiftedIdx)] = { ...entry, rowOffset: shiftedIdx + 1 };
    }
  }
  const newJobExtraFields = {
    ...(parsedNewJob.extra_fields || {}),
    ...(Object.keys(newJobDcOverrides).length > 0 ? { _periodDirectCostOverrides: newJobDcOverrides } : {}),
    ...(Object.keys(newJobRevOverrides).length > 0 ? { _periodRevenueOverrides: newJobRevOverrides } : {}),
  };

  // Bug 3 fix: prevent rolling retainer split from double-counting elapsed + N months in Bookings.
  // Split-off segment rows get a locked zero bookings baseline; exact net delta is reconciled on parent.
  const baStatSplit = await (await import("./bookingAdjustmentsSchemaStatus.js")).checkBookingAdjustmentsSchemaStatus({ supabase }).catch(() => ({ jobColsReady: false }));
  const zeroBaselinePatch = (await import("./bookingAdjustmentsSchemaStatus.js")).buildJobBookingsMetaDbPatch(
    { baselineRevenue: 0, baselineIncome: 0, baselineMonths: 0 },
    { jobColsReady: baStatSplit.jobColsReady, existingExtraFields: newJobExtraFields }
  );
  const splitInsertExtra = zeroBaselinePatch.extra_fields || newJobExtraFields;
  const { extra_fields: _ignEx, ...zeroBaselineCols } = zeroBaselinePatch;
  const splitJobBaseInsert = attachJobCostingOptOutPayload(
    {
      ...zeroBaselineCols, client_id: sbCtx.clientId, client_name: sbCtx.clientName, tab_type: "confirmed",
      retainer_series_id: null, retainer_period_ym: parsedNewJob.retainer_period_ym || parseYmKeyFromDateObj_(newJobStartDate),
      sort_order: newParentRowNum ?? ((Number(job.sort_order) || 0) + 1), sheet_row_num: newParentRowNum,
      sheet_child_row_count: movedOffsets.length, customer_name: parsedNewJob.customer_name || effClient,
      job_name: newJobName, project_code: parsedNewJob.project_code || "", lead_owner: "",
      date_confirmed: parsedNewJob.date_confirmed || "", lead_source: parsedNewJob.lead_source || "", uneven_split: "",
      revenue: parsedAmount, direct_costs: dirCostVal, recharged_expenses: parsedNewJob.recharged_expenses ?? 0,
      vat_applicable: parsedNewJob.vat_applicable || String(parentRow[34] || "Yes"),
      job_type: parsedNewJob.job_type || "Retainer", product_line: parsedNewJob.product_line || "",
      start_date: newJobStartFormatted, end_date: newJobEndFormatted,
      no_end_date: Boolean(isNoEndDateSentinel(newJobEndFormatted)), likelihood_pct: parsedNewJob.likelihood_pct ?? null,
      copied_to_confirmed: "", is_job_costing: isJobCosting, jc_start_date: "", jc_end_date: "", jc_job_revenue: null,
      jc_contractor_costs: splitDcCols.jc_contractor_costs, jc_external_costs: splitDcCols.jc_external_costs,
      raw_scalars: parsedNewJob.raw_scalars || {}, custom_formulas: parsedNewJob.custom_formulas || {},
      field_formulas: newJobSplit.fieldFormulas, extra_fields: splitInsertExtra,
      cell_notes: parsedNewJob.cell_notes || {}, field_notes: newJobSplit.fieldNotes,
    },
    Boolean(job?.job_costing_opt_out || job?.extra_fields?.job_costing_opt_out),
    { jobsReady: Boolean(splitDcV2Status?.jobsReady) }
  );

  const { data: insertedNewJob, error: insNewErr } = await supabase.from("pulse_jobs").insert(splitJobBaseInsert).select("*").single();
  if (insNewErr) throw new Error(`Failed inserting split retainer parent job: ${insNewErr.message}`);

  // Move child invoices & expenses for row_offset >= splitOffset to insertedNewJob with re-indexed offsets 1..k,
  // preserving existing IDs / FKs, and applying newJob child 1 amounts/sourceInvoiceRef updates!
  const oldInvsStaying = ctx.invoices.filter((i) => Number(i.row_offset) < splitOffset);
  const oldExpsStaying = ctx.expenses.filter((e) => Number(e.row_offset) < splitOffset);
  const invsMoved = ctx.invoices.filter((i) => Number(i.row_offset) >= splitOffset);
  const expsMoved = ctx.expenses.filter((e) => Number(e.row_offset) >= splitOffset);

  const parsedNewInvs = parsedNewJob.invoices || [];
  const parsedNewExps = parsedNewJob.expenses || [];
  const insertedNewInvs = [];
  const insertedNewExps = [];

    const splitLineAllocStatus = await checkInvoiceLineAllocationsSchemaStatus({ supabase }).catch(() => ({
    lineAllocationsReady: false,
  }));
  const invUpdateTasks = [];
  const invInsertRows = [];
  for (const pInv of parsedNewInvs) {
    const oldOrigOffset = movedOffsets[pInv.row_offset - 1];
    const existingOldInv = invsMoved.find(
      (o) => Number(o.row_offset) === oldOrigOffset && Number(o.slot_index) === Number(pInv.slot_index)
    );
    const mergedInvNotes = { ...(existingOldInv?.cell_notes || {}), ...(pInv.cell_notes || {}) };
    const sp = splitEntityFormulasAndNotes({
      entityType: "job_invoice",
      record: { ...pInv, cell_notes: mergedInvNotes },
      tabName: "Confirmed",
    });
    const nextFieldNotes = { ...(sp.fieldNotes && typeof sp.fieldNotes === "object" ? sp.fieldNotes : {}) };
    if (existingOldInv?.field_notes?._paymentTiming && !nextFieldNotes._paymentTiming) {
      nextFieldNotes._paymentTiming = existingOldInv.field_notes._paymentTiming;
    }
    if (!sourceInvoiceRef && existingOldInv?.is_placeholder && existingOldInv?.field_notes?._sendTiming && !nextFieldNotes._sendTiming) {
      nextFieldNotes._sendTiming = existingOldInv.field_notes._sendTiming;
    }
    const isAdoptingFirst = pInv.row_offset === 1 && pInv.slot_index === 0 && Boolean(sourceInvoiceRef);
    if (isAdoptingFirst) {
      clearOriginalSendDateOnSlot({ field_notes: nextFieldNotes });
    }
    const fkId = isAdoptingFirst ? sourceAccInvId : (existingOldInv?.accounting_invoice_id || null);
    const preservedLineIds = !isAdoptingFirst && existingOldInv ? extractJobInvoiceLineIds(existingOldInv) : [];
    const lineIdPatch =
      preservedLineIds.length > 0
        ? buildJobInvoiceLineIdsDbPatch(
            { accounting_line_ids: preservedLineIds, field_notes: nextFieldNotes },
            { typedReady: Boolean(splitLineAllocStatus?.lineAllocationsReady), existingFieldNotes: nextFieldNotes }
          )
        : {};

    if (existingOldInv) {
      invUpdateTasks.push(() =>
        supabase
          .from("pulse_job_invoices")
          .update({
            job_id: insertedNewJob.id,
            retainer_period_id: null,
            accounting_invoice_id: fkId,
            row_offset: pInv.row_offset,
            slot_index: pInv.slot_index,
            slot_order: pInv.slot_order ?? 0,
            amount: pInv.amount ?? 0,
            of_which_recharged: pInv.of_which_recharged ?? 0,
            invoice_ref: pInv.invoice_ref || "",
            send_date: pInv.send_date || "",
            days_to_pay: pInv.days_to_pay ?? 30,
            status: pInv.status || "",
            cost_month: pInv.cost_month || "",
            is_placeholder: Boolean(pInv.is_placeholder),
            ...(isAdoptingFirst ? { original_send_date: "" } : {}),
            raw_cells: pInv.raw_cells || [],
            custom_formulas: pInv.custom_formulas || {},
            field_formulas: sp.fieldFormulas,
            cell_notes: mergedInvNotes,
            field_notes: nextFieldNotes,
            ...lineIdPatch,
          })
          .eq("id", existingOldInv.id)
          .eq("client_id", sbCtx.clientId)
          .select("*")
          .single()
      );
    } else {
      invInsertRows.push({
        job_id: insertedNewJob.id,
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        retainer_period_id: null,
        accounting_invoice_id: fkId,
        row_offset: pInv.row_offset,
        slot_index: pInv.slot_index,
        slot_order: pInv.slot_order ?? 0,
        amount: pInv.amount ?? 0,
        of_which_recharged: pInv.of_which_recharged ?? 0,
        invoice_ref: pInv.invoice_ref || "",
        send_date: pInv.send_date || "",
        days_to_pay: pInv.days_to_pay ?? 30,
        status: pInv.status || "",
        cost_month: pInv.cost_month || "",
        is_placeholder: Boolean(pInv.is_placeholder),
        ...(isAdoptingFirst ? { original_send_date: "" } : {}),
        raw_cells: pInv.raw_cells || [],
        custom_formulas: pInv.custom_formulas || {},
        field_formulas: sp.fieldFormulas,
        cell_notes: mergedInvNotes,
        field_notes: nextFieldNotes,
      });
    }
  }

  for (let i = 0; i < invUpdateTasks.length; i += 20) {
    const resList = await Promise.all(invUpdateTasks.slice(i, i + 20).map((fn) => fn()));
    for (const r of resList) {
      if (r?.error) throw new Error(`Failed moving split invoice to new retainer: ${r.error.message}`);
      if (r?.data) insertedNewInvs.push(r.data);
    }
  }
  for (let i = 0; i < invInsertRows.length; i += 100) {
    const { data: iInvs, error: iErr } = await supabase
      .from("pulse_job_invoices")
      .insert(invInsertRows.slice(i, i + 100))
      .select("*");
    if (iErr) throw new Error(`Failed inserting split invoice on new retainer: ${iErr.message}`);
    if (Array.isArray(iInvs)) insertedNewInvs.push(...iInvs);
  }

  const expUpdateTasks = [];
  const expInsertRows = [];
  for (const pExp of parsedNewExps) {
    const oldOrigOffset = movedOffsets[pExp.row_offset - 1];
    const existingOldExp = expsMoved.find(
      (o) => Number(o.row_offset) === oldOrigOffset && Number(o.slot_index) === Number(pExp.slot_index)
    );
    const mergedExpNotes = {
      ...(existingOldExp?.field_notes?._paymentTiming ? { _paymentTiming: existingOldExp.field_notes._paymentTiming } : {}),
      ...(existingOldExp?.cell_notes || {}),
      ...(pExp.cell_notes || {}),
    };
    const sp = splitEntityFormulasAndNotes({
      entityType: "job_expense",
      record: { ...pExp, cell_notes: mergedExpNotes },
      tabName: "Confirmed",
    });
    if (existingOldExp?.field_notes?._paymentTiming && !sp.fieldNotes._paymentTiming) {
      sp.fieldNotes._paymentTiming = existingOldExp.field_notes._paymentTiming;
    }
    if (existingOldExp?.is_placeholder && existingOldExp?.field_notes?._receiveTiming && !sp.fieldNotes._receiveTiming) {
      sp.fieldNotes._receiveTiming = existingOldExp.field_notes._receiveTiming;
    }
    if (existingOldExp?.field_notes?._lineAllocations && !sp.fieldNotes._lineAllocations) {
      sp.fieldNotes._lineAllocations = existingOldExp.field_notes._lineAllocations;
    }
    if (existingOldExp) {
      expUpdateTasks.push(() =>
        supabase
          .from("pulse_job_expenses")
          .update({
            job_id: insertedNewJob.id,
            retainer_period_id: null,
            accounting_direct_cost_id: existingOldExp.accounting_direct_cost_id || null,
            ...(Array.isArray(existingOldExp.accounting_line_ids) ? { accounting_line_ids: existingOldExp.accounting_line_ids } : {}),
            ...(existingOldExp.override_payment_date !== undefined ? { override_payment_date: existingOldExp.override_payment_date } : {}),
            ...(existingOldExp.override_status !== undefined ? { override_status: existingOldExp.override_status } : {}),
            ...(existingOldExp.payment_date_source !== undefined ? { payment_date_source: existingOldExp.payment_date_source } : {}),
            row_offset: pExp.row_offset,
            slot_index: pExp.slot_index,
            slot_order: pExp.slot_order ?? 0,
            description: pExp.description || "",
            amount: pExp.amount ?? 0,
            vat_applicable: pExp.vat_applicable || "",
            received_date: pExp.received_date || "",
            days_to_pay: pExp.days_to_pay ?? 30,
            status: pExp.status || "",
            external_app_id: pExp.external_app_id || "",
            is_placeholder: Boolean(pExp.is_placeholder),
            raw_cells: pExp.raw_cells || [],
            custom_formulas: pExp.custom_formulas || {},
            field_formulas: sp.fieldFormulas,
            cell_notes: mergedExpNotes,
            field_notes: sp.fieldNotes,
          })
          .eq("id", existingOldExp.id)
          .eq("client_id", sbCtx.clientId)
          .select("*")
          .single()
      );
    } else {
      expInsertRows.push({
        job_id: insertedNewJob.id,
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        retainer_period_id: null,
        accounting_direct_cost_id: null,
        row_offset: pExp.row_offset,
        slot_index: pExp.slot_index,
        slot_order: pExp.slot_order ?? 0,
        description: pExp.description || "",
        amount: pExp.amount ?? 0,
        vat_applicable: pExp.vat_applicable || "",
        received_date: pExp.received_date || "",
        days_to_pay: pExp.days_to_pay ?? 30,
        status: pExp.status || "",
        external_app_id: pExp.external_app_id || "",
        is_placeholder: Boolean(pExp.is_placeholder),
        raw_cells: pExp.raw_cells || [],
        custom_formulas: pExp.custom_formulas || {},
        field_formulas: sp.fieldFormulas,
        cell_notes: mergedExpNotes,
        field_notes: sp.fieldNotes,
      });
    }
  }

  for (let i = 0; i < expUpdateTasks.length; i += 20) {
    const resList = await Promise.all(expUpdateTasks.slice(i, i + 20).map((fn) => fn()));
    for (const r of resList) {
      if (r?.error) throw new Error(`Failed moving split expense to new retainer: ${r.error.message}`);
      if (r?.data) insertedNewExps.push(r.data);
    }
  }
  for (let i = 0; i < expInsertRows.length; i += 100) {
    const { data: iExps, error: iExpErr } = await supabase
      .from("pulse_job_expenses")
      .insert(expInsertRows.slice(i, i + 100))
      .select("*");
    if (iExpErr) throw new Error(`Failed inserting split expense on new retainer: ${iExpErr.message}`);
    if (Array.isArray(iExps)) insertedNewExps.push(...iExps);
  }

  // Delete moved periods from oldJob, shrink oldJob child_row_count & update end_date
  const { error: delPerSplitErr } = await supabase
    .from("pulse_retainer_periods")
    .delete()
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", job.id)
    .gte("period_index", splitOffset - 1);
  if (delPerSplitErr) throw new Error(`Failed deleting moved retainer periods: ${delPerSplitErr.message}`);

  const { data: oldSplitNotes } = await supabase
    .from("pulse_notes")
    .select("id, entity_type, entity_key, parent_entity_key, context_meta")
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", job.id)
    .in("entity_type", ["invoice", "job_expense"])
    .is("deleted_at", null)
    .limit(1000);
  if (Array.isArray(oldSplitNotes) && oldSplitNotes.length > 0) {
    const oldSplitJobKey = buildJobNoteKey({
      tabName: "Confirmed",
      client: effClient,
      jobName: job.job_name || "",
      projectCode: job.project_code || "",
    });
    const newSplitJobKey = buildJobNoteKey({
      tabName: "Confirmed",
      client: effClient,
      jobName: newJobName,
      projectCode: job.project_code || "",
    });
    const movedInvRefs = new Set((insertedNewInvs || []).map((i) => String(i?.invoice_ref || "").trim().toLowerCase()).filter(Boolean));
    const movedInvDates = new Set((insertedNewInvs || []).map((i) => String(i?.send_date || "").trim()).filter(Boolean));
    const movedExpIds = new Set((insertedNewExps || []).map((e) => String(e?.external_app_id || "").trim().toLowerCase()).filter(Boolean));
    const movedExpDates = new Set((insertedNewExps || []).map((e) => String(e?.received_date || "").trim()).filter(Boolean));
    const matchedNotes = oldSplitNotes.filter((n) => {
      const meta = n?.context_meta && typeof n.context_meta === "object" ? n.context_meta : {};
      if (n.entity_type === "invoice") {
        const refL = String(meta.ref || "").trim().toLowerCase();
        const dt = String(meta.sendDate || "").trim();
        return (refL && movedInvRefs.has(refL)) || (dt && movedInvDates.has(dt)) || Number(meta.slotNum) >= splitOffset;
      }
      if (n.entity_type === "job_expense") {
        const appIdL = String(meta.appId || "").trim().toLowerCase();
        const dt = String(meta.recDate || meta.sendDate || "").trim();
        return (appIdL && movedExpIds.has(appIdL)) || (dt && movedExpDates.has(dt)) || Number(meta.slotNum) >= splitOffset;
      }
      return false;
    });
    if (matchedNotes.length > 0) {
      const noteRelinkRes = await Promise.all(
        matchedNotes.map((n) => {
          let nextKey = String(n.entity_key || "");
          if (nextKey.startsWith(`invoice:job:${oldSplitJobKey}:slot:`)) {
            nextKey = nextKey.replace(`invoice:job:${oldSplitJobKey}:slot:`, `invoice:job:${newSplitJobKey}:slot:`);
          } else if (nextKey.startsWith(`job_expense:job:${oldSplitJobKey}:slot:`)) {
            nextKey = nextKey.replace(`job_expense:job:${oldSplitJobKey}:slot:`, `job_expense:job:${newSplitJobKey}:slot:`);
          }
          return supabase
            .from("pulse_notes")
            .update({
              job_id: insertedNewJob.id,
              parent_entity_key: newSplitJobKey,
              entity_key: nextKey,
            })
            .eq("id", n.id)
            .eq("client_id", sbCtx.clientId);
        })
      );
      const noteRelinkErr = noteRelinkRes.find((r) => r?.error)?.error;
      if (noteRelinkErr) throw new Error(`Failed relinking notes on retainer split: ${noteRelinkErr.message}`);
    }
  }

  const endDateColIdx = 38;
  const oldExtra = job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {};
  for (const k of Object.keys(oldExtra)) {
    if (k.startsWith("_") || PROTOTYPE_KEYS.has(k)) continue;
    const colIdx = k.indexOf(":");
    if (colIdx > 0 && parseInt(k.slice(0, colIdx), 10) >= splitOffset) delete oldExtra[k];
  }
  if (Object.keys(oldJobDcOverrides).length > 0) oldExtra._periodDirectCostOverrides = oldJobDcOverrides;
  else delete oldExtra._periodDirectCostOverrides;
  if (Object.keys(oldJobRevOverrides).length > 0) oldExtra._periodRevenueOverrides = oldJobRevOverrides;
  else delete oldExtra._periodRevenueOverrides;
  const prunedOldNotes = job.cell_notes && typeof job.cell_notes === "object" ? { ...job.cell_notes } : {};
  for (const k of Object.keys(prunedOldNotes)) {
    if (PROTOTYPE_KEYS.has(k)) {
      delete prunedOldNotes[k];
      continue;
    }
    const colonIdx = k.indexOf(":");
    if (colonIdx > 0) {
      const off = parseInt(k.slice(0, colonIdx), 10);
      if (!Number.isNaN(off) && off >= splitOffset) delete prunedOldNotes[k];
    }
  }
  const oldScalars = { ...(job.raw_scalars || {}) };
  const oldFormulas = { ...(job.custom_formulas || {}) };
  for (const k of Object.keys(oldFormulas)) {
    if (PROTOTYPE_KEYS.has(k)) {
      delete oldFormulas[k];
      continue;
    }
    const m = /^(?:fg:)?(\d+):/.exec(k);
    if (m && parseInt(m[1], 10) >= splitOffset) delete oldFormulas[k];
  }
  delete oldFormulas[`0:${endDateColIdx}`];
  delete oldFormulas[`fg:0:${endDateColIdx}`];
  delete oldFormulas["0:38"];
  delete oldFormulas["fg:0:38"];
  applyNormalizedCellWrite_(oldScalars, oldFormulas, String(endDateColIdx), "Confirmed", realParent - 1, endDateColIdx, oldJobEndFormatted);
  oldScalars["38"] = oldJobEndFormatted;

  const oldSp = splitEntityFormulasAndNotes({
    entityType: "job",
    record: {
      ...job,
      end_date: oldJobEndFormatted,
      no_end_date: false,
      raw_scalars: oldScalars,
      custom_formulas: oldFormulas,
      cell_notes: prunedOldNotes,
    },
    tabName: "Confirmed",
  });

  const { data: updatedOldJob, error: oldUpdErr } = await supabase
    .from("pulse_jobs")
    .update({
      end_date: oldJobEndFormatted,
      no_end_date: false,
      sheet_child_row_count: Math.max(0, splitOffset - 1),
      raw_scalars: oldScalars,
      custom_formulas: oldFormulas,
      field_formulas: oldSp.fieldFormulas,
      cell_notes: prunedOldNotes,
      field_notes: oldSp.fieldNotes,
      extra_fields: oldExtra,
    })
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId)
    .select("*")
    .single();
  if (oldUpdErr) throw new Error(`Failed updating old retainer after split: ${oldUpdErr.message}`);

  const [, newSeriesSync] = await Promise.all([
    syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
      tabName: "Confirmed",
      job: updatedOldJob,
      invoices: oldInvsStaying,
      expenses: oldExpsStaying,
      billingIntervalMonths: intervalMonths,
    }),
    syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
      tabName: "Confirmed",
      job: insertedNewJob,
      invoices: insertedNewInvs,
      expenses: insertedNewExps,
      billingIntervalMonths: intervalMonths,
    }),
  ]);
  const newSplitSeriesId = newSeriesSync?.seriesId || insertedNewJob?.retainer_series_id || null;
  if (newSplitSeriesId) {
    await seedBaselineTierForSplitRetainerSeries({
      supabase, sbCtx, seriesId: newSplitSeriesId, sourceSeriesId: job.retainer_series_id || null,
      tenantKeyInfo: splitTenantKeyInfo, parentJob: insertedNewJob, invoiceTimingOffset,
      effectiveFromYm: parseYmKeyFromDateObj_(newJobStartDate),
      monthlyRevenue: parsedAmount, monthlyDirectCosts: dirCostVal, billingIntervalMonths: intervalMonths,
      productLine: String(parsedNewJob.product_line || ""), userEmail: String(sessionUser?.email || ""),
    });
  }

  {
    const { relinkCommissionsForJobTransition, propagateCommissionsForRetainerSplit } = await import("./commissionsService.js");
    // If clearing a source standalone Confirmed job whose invoice was adopted onto child 1 of newJob, relink any commissions first
    if (sourceJobToDelete?.id) {
      await relinkCommissionsForJobTransition({
        supabase,
        clientId: sbCtx.clientId,
        fromJobId: sourceJobToDelete.id,
        fromRetainerSeriesId: sourceJobToDelete.retainer_series_id || null,
        toJobId: insertedNewJob.id,
        toRetainerSeriesId: newSplitSeriesId,
        toTabType: "confirmed",
        clearRetainerSeriesIfAbsent: true,
      }).catch(() => { });
    }
    await propagateCommissionsForRetainerSplit({
      supabase,
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName || "",
      fromJobId: job.id,
      fromRetainerSeriesId: job.retainer_series_id || null,
      toJobId: insertedNewJob.id,
      toRetainerSeriesId: newSplitSeriesId,
      preSplitElapsedMonths: splitOffset * Math.max(1, Number(intervalMonths) || 1),
      isSingleExtraMonthSplit: false,
    }).catch(() => { });
  }

  // If clearing a source standalone Confirmed job whose invoice was adopted onto child 1 of newJob:
  if (sourceJobToDelete?.id) {
    await deleteJobsAndChildrenDirect_(supabase, sbCtx, "Confirmed", [sourceJobToDelete.id]);
    if (sourceJobToDelete.retainer_series_id) {
      const { count } = await supabase
        .from("pulse_jobs")
        .select("id", { count: "exact", head: true })
        .eq("client_id", sbCtx.clientId)
        .eq("retainer_series_id", sourceJobToDelete.retainer_series_id);
      if ((count || 0) === 0) {
        const { error: delSerErr } = await supabase
          .from("pulse_retainer_series")
          .delete()
          .eq("client_id", sbCtx.clientId)
          .eq("id", sourceJobToDelete.retainer_series_id);
        if (delSerErr) throw new Error(`Failed deleting orphan retainer series (${sourceJobToDelete.retainer_series_id}): ${delSerErr.message}`);
      }
    }
  }

  // Repack Confirmed layout map cleanly so oldJob + insertedNewJob + following jobs have zero collisions/formulas drift
  await syncPureRetainerJobSemanticFormulasDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    jobIds: [job.id, insertedNewJob.id],
  });
  const canSurgicalSplitInsert =
    validRealParent !== null && newParentRowNum !== null && Number.isInteger(newParentRowNum) && newParentRowNum >= 3;
  const { data: confirmedTailRows } = canSurgicalSplitInsert && sbCtx?.sheetBridgeMode === "live" ? await supabase.from("pulse_jobs").select("sheet_row_num, sheet_child_row_count").eq("client_id", sbCtx.clientId).eq("tab_type", "confirmed").not("sheet_row_num", "is", null).order("sheet_row_num", { ascending: false }).limit(5) : { data: [] };
  const maxConfirmedRow1 = Math.max(Number(newParentRowNum) || 1, ...(Array.isArray(confirmedTailRows) ? confirmedTailRows : []).map((r) => (Number(r.sheet_row_num) || 0) + (Number(r.sheet_child_row_count) || 0)));
  const splitExtraStructOps =
    canSurgicalSplitInsert && sbCtx?.sheetBridgeMode === "live"
      ? [
          {
            tabName: "Confirmed",
            sheetId: 1,
            req: buildBlankPoolRowMoveRequest({ tabName: "Confirmed", sheetId: 1, destStartIndex0: newParentRowNum - 1, count: 1, maxActiveRow1: maxConfirmedRow1 }),
          },
          {
            tabName: "Confirmed",
            sheetId: 1,
            req: {
              deleteDimensionGroup: {
                range: {
                  sheetId: 1,
                  dimension: "ROWS",
                  startIndex: newParentRowNum - 1,
                  endIndex: newParentRowNum,
                },
              },
            },
          },
          {
            tabName: "Confirmed",
            sheetId: 1,
            req: {
              updateDimensionProperties: {
                range: {
                  sheetId: 1,
                  dimension: "ROWS",
                  startIndex: newParentRowNum - 1,
                  endIndex: newParentRowNum,
                },
                properties: { hiddenByUser: false },
                fields: "hiddenByUser",
              },
            },
          },
        ]
      : null;
  let tailSplitRes = null;
  if (singleMonthOnly && hasBeforePeriod && hasAfterPeriod && insertedNewJob?.id) {
    tailSplitRes = await changeRetainerMonthlyAmountDirect({
      clientSheetId,
      masterSheetId,
      client,
      clientName,
      jobName: newJobName,
      parentRowNum: null,
      changeMonth: nextPeriodMonth,
      changeYear: nextPeriodYear,
      newMonthlyAmount: currentMonthlyRev,
      changeWholeRetainer: false,
      singleMonthOnly: false,
      allowPlacedTargetPeriod,
      jobUuid: insertedNewJob.id,
      retainerSeriesId: insertedNewJob.retainer_series_id || null,
      isAdmin,
      sessionUser,
      bookingOptions,
      skipBookingReconcile: true,
    });
    if (!tailSplitRes?.success) return tailSplitRes;
  }

  if (beforeEndBookingSnap && !skipBookingReconcile && !beforeEndBookingSnap.excludeFromBookings) {
    try {
      const baMod = await import("./bookingAdjustmentsService.js");
      const snapPromises = [
        baMod.captureJobBookingSnapshot(supabase, sbCtx.clientId, job.id).catch(() => null),
        baMod.captureJobBookingSnapshot(supabase, sbCtx.clientId, insertedNewJob.id).catch(() => null),
      ];
      if (tailSplitRes?.newJobUuid && tailSplitRes.newJobUuid !== insertedNewJob.id) {
        snapPromises.push(
          baMod.captureJobBookingSnapshot(supabase, sbCtx.clientId, tailSplitRes.newJobUuid).catch(() => null)
        );
      }
      const [afterOldSnap, afterNewSnap, afterTailSnap] = await Promise.all(snapPromises);
      if (afterOldSnap && afterNewSnap) {
        const extraTail = afterTailSnap || null;
        const combinedAfter = {
          ...afterOldSnap,
          revenue: Math.round((afterOldSnap.revenue + afterNewSnap.revenue + (extraTail?.revenue || 0)) * 100) / 100,
          income: Math.round((afterOldSnap.income + afterNewSnap.income + (extraTail?.income || 0)) * 100) / 100,
          months: (afterOldSnap.months || 0) + (afterNewSnap.months || 0) + (extraTail?.months || 0),
          isNoEnd: Boolean(afterOldSnap.isNoEnd || afterNewSnap.isNoEnd || extraTail?.isNoEnd),
          endDate: extraTail?.endDate || afterNewSnap.endDate || afterOldSnap.endDate,
        };
        // Record net split delta against beforeEndBookingSnap without double-counting the new row's locked 0 baseline
        await baMod.reconcileJobBookingAfterMutation({
          supabase,
          sbCtx,
          beforeSnapshot: beforeEndBookingSnap,
          preloadedAfterSnapshot: combinedAfter,
          sessionUser,
          sourceOrigin: "portal",
          bookingOptions,
          skipCacheAndDirty: true,
        }).catch(() => null);
      }
    } catch (_) {}
  }

  await repackConfirmedAndSyncBridgeSafely_(sbCtx, ["Confirmed"], {
    ...(canSurgicalSplitInsert
      ? { uniformShiftAfterRow: { startRow1: newParentRowNum, delta: 1, excludeJobIds: [insertedNewJob.id] } }
      : {}),
    ...(splitExtraStructOps ? { extraStructuralOps: splitExtraStructOps } : {}),
    bridgeSyncMode: "incremental",
    deferComparisonRecompute: true,
  });

  const { data: finalNewJobRow, error: finalNewErr } = await supabase
    .from("pulse_jobs")
    .select("sheet_row_num")
    .eq("id", insertedNewJob.id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (finalNewErr) throw new Error(`Failed loading split retainer job row: ${finalNewErr.message}`);

  return {
    handled: true,
    success: true,
    newJobUuid: insertedNewJob.id,
    newParentRowNum: parseValidRowNum_(finalNewJobRow?.sheet_row_num ?? newParentRowNum),
    newJobName,
    relabelledRows: relabelCount,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function provisionRetainerChildRowsDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  jobUuid = null,
  parentRowNum = null,
  client = "",
  jobName = "",
  monthlyRevenue = 0,
  vat = "Yes",
  startDate = "",
  endDate = "",
  invoiceFrequency = "monthly",
  invoiceIntervalMonths = null,
  invoiceSendDay = undefined,
  defaultDaysToPay: overrideDaysToPay = undefined,
  initialInvoices = [],
  initialExpenses = [],
  preserveParentPlaceholderExpenses = false,
  skipCommit = false,
}) {
  if (!clientSheetId) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;
  return await withDeferredClientCommit(sbCtx, async () => {
  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  const ctx = await loadConfirmedRetainerContextDirect_(supabase, sbCtx, {
    jobUuid,
    parentRowNum,
    client,
    jobName,
  });
  if (!ctx?.job?.id) return { handled: false };

  const { job } = ctx;
  const proj = projectSingleConfirmedRetainerGrid_(ctx, 2);
  const pRow = proj.parentRow;

  const nonFormulaStr_ = (v) => {
    const s = String(v ?? "").trim();
    return s && !s.startsWith("=") ? s : "";
  };

  const effectiveClient = String(pRow[0] || client || job.customer_name || "").trim();
  const effectiveJobName = String(pRow[1] || jobName || job.job_name || "").trim();
  const effectiveMonthlyRev =
    parseMoneyStrict_(String(monthlyRevenue)) ||
    retMod.retParseMoney(pRow[32]) ||
    Number(job.revenue) ||
    Number(job.jc_job_revenue) ||
    retMod.retParseMoney(pRow[8]) ||
    0;
  const effectiveVat = String(pRow[34] || vat || job.vat_applicable || "Yes").trim() || "Yes";

  let effectiveStartDate = ctx.isJobCosting
    ? nonFormulaStr_(pRow[5]) || nonFormulaStr_(pRow[37]) || nonFormulaStr_(startDate) || nonFormulaStr_(job.jc_start_date) || nonFormulaStr_(job.start_date)
    : nonFormulaStr_(pRow[37]) || nonFormulaStr_(startDate) || nonFormulaStr_(job.start_date);
  let wroteFallbackStart = false;
  if (!retMod.retParseSheetDate(effectiveStartDate)) {
    const fallbackStart = retMod.retParseSheetDate(pRow[3] || job.date_confirmed) || new Date();
    effectiveStartDate = retMod.retFmtDate(fallbackStart);
    wroteFallbackStart = true;
  }

  let effectiveEndDate = ctx.isJobCosting
    ? (job.no_end_date ? NO_END_DATE_SHEET_VALUE : (nonFormulaStr_(pRow[6]) || nonFormulaStr_(pRow[38]) || nonFormulaStr_(endDate) || nonFormulaStr_(job.jc_end_date) || nonFormulaStr_(job.end_date)))
    : (job.no_end_date ? NO_END_DATE_SHEET_VALUE : (nonFormulaStr_(pRow[38]) || nonFormulaStr_(endDate) || nonFormulaStr_(job.end_date)));
  let wroteFallbackEnd = false;
  if (!effectiveEndDate || (!isNoEndDateSentinel(effectiveEndDate) && !retMod.retParseSheetDate(effectiveEndDate))) {
    effectiveEndDate = NO_END_DATE_SHEET_VALUE;
    wroteFallbackEnd = true;
  }

  // Extract real vs placeholder invoices/expenses on parent + existing child rows
  const invsFromParentAndChildren = [];
  const expsFromParentAndChildren = [];
  const allRowsVirtual = [{ rowNum: 2, rowOffset: 0, row: pRow }, ...proj.childRows];

  for (const rItem of allRowsVirtual) {
    for (const base of [41, 48, 55]) {
      const amt = retMod.retParseMoney(rItem.row[base]);
      const ref = String(rItem.row[base + 1] ?? "").trim();
      const sent = String(rItem.row[base + 2] ?? "").trim();
      const days = String(rItem.row[base + 3] ?? "").trim();
      const st = String(rItem.row[base + 4] ?? "").trim();
      const rech = retMod.retParseMoney(rItem.row[base + 5]);
      const cm = String(rItem.row[base + 6] ?? "").trim();
      if (amt !== 0 || ref || sent) {
        if (!isPlaceholderInvoice(ref, st)) {
          invsFromParentAndChildren.push({
            amount: amt,
            invoiceNo: ref,
            ref,
            sentDate: sent,
            daysToPay: days !== "" ? days : 30,
            status: st,
            ofWhichRechgd: rech || "",
            costMonth: cm,
          });
        }
      }
    }
    for (const base of [75, 82, 89]) {
      const desc = String(rItem.row[base] ?? "").trim();
      const amt = retMod.retParseMoney(rItem.row[base + 1]);
      const eVat = String(rItem.row[base + 2] ?? "").trim();
      const dt = String(rItem.row[base + 3] ?? "").trim();
      const dp = String(rItem.row[base + 4] ?? "").trim();
      const st = String(rItem.row[base + 5] ?? "").trim();
      const id = String(rItem.row[base + 6] ?? "").trim();
      if ((desc || amt !== 0 || id) && (!isPlaceholderExpense(id, desc, st) || rItem.rowOffset > 0 || preserveParentPlaceholderExpenses)) {
        expsFromParentAndChildren.push({ desc, amount: amt, vat: eVat, recDate: dt, daysToPay: dp !== "" ? dp : 30, status: st, appId: id });
      }
    }
  }

  const combinedInitialInvoices = [
    ...(Array.isArray(initialInvoices) ? initialInvoices : []),
    ...invsFromParentAndChildren,
  ];
  const seenExpKeys = new Set();
  const combinedInitialExpenses = [];
  for (const exp of [
    ...(Array.isArray(initialExpenses) ? initialExpenses : []),
    ...expsFromParentAndChildren,
  ]) {
    const eId = String(exp?.appId || exp?.transactionId || "").trim().toLowerCase();
    const eDesc = String(exp?.desc || exp?.description || "").trim().toLowerCase();
    const eAmt = retMod.retParseMoney(exp?.amount);
    const eDtObj = retMod.retParseSheetDate(exp?.recDate || exp?.date);
    const eDt = eDtObj ? retMod.retFmtDate(eDtObj) : String(exp?.recDate || exp?.date || "").trim();
    const dedupKey = eId ? `id:${eId}` : `raw:${eDesc}|${eAmt}|${eDt}|${String(exp?.status || "").trim().toLowerCase()}`;
    if (seenExpKeys.has(dedupKey)) continue;
    seenExpKeys.add(dedupKey);
    combinedInitialExpenses.push(exp);
  }

  const tolerances = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const b51TargetDay = parseInt(tolerances?.retainerInvoiceDay, 10) > 0 ? parseInt(tolerances.retainerInvoiceDay, 10) : 28;
  const baseDefaultDaysToPay = parseNonNegDays_(tolerances?.defaultDaysToPay, 30);
  const defaultDaysToPay =
    overrideDaysToPay !== undefined && overrideDaysToPay !== null && overrideDaysToPay !== ""
      ? parseNonNegDays_(overrideDaysToPay, baseDefaultDaysToPay)
      : baseDefaultDaysToPay;
  const effectiveFreq = invoiceIntervalMonths
    ? invoiceIntervalMonths === 3
      ? "quarterly"
      : invoiceIntervalMonths === 6
        ? "semi-annual"
        : invoiceIntervalMonths === 12
          ? "annual"
          : "monthly"
    : invoiceFrequency;

  const plan = retMod.buildRetainerChildRowsWritePlan({
    parentRowNum: 2,
    client: effectiveClient,
    jobName: effectiveJobName,
    monthlyRevenue: effectiveMonthlyRev,
    vat: effectiveVat,
    startDate: effectiveStartDate,
    endDate: effectiveEndDate,
    invoiceFrequency: effectiveFreq,
    invoiceSendDay,
    b51TargetDay,
    defaultDaysToPay,
    retainerDurationMode: tolerances?.retainerDurationMode || "Raw date rounding",
    initialInvoices: combinedInitialInvoices,
    confirmedTabTitle: "Confirmed",
  });

  if (!plan || plan.rowsToCreate <= 0) {
    if (!skipCommit) {
      await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });
      await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });
    }
    const validParentRow =
      job.sheet_row_num !== null && job.sheet_row_num !== undefined && Number.isInteger(Number(job.sheet_row_num)) && Number(job.sheet_row_num) >= 2
        ? Number(job.sheet_row_num)
        : null;
    return {
      handled: true,
      success: true,
      parentRowNum: validParentRow,
      childRowCount: 0,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  const extraNeeded = Math.max(0, plan.rowsToCreate - proj.childRows.length);

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    job,
    normalizeKind: null,
    extraChildRows: extraNeeded,
    repackSlots: false,
    skipBridgeSync: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ valuesGrid, formulasGrid, writeCell }) => {
      // Clear invoices & expenses on parent row (offset 0) since multi-row fixed retainers hold slots on children only
      for (const base of [41, 48, 55]) {
        for (let k = 0; k < 7; k++) writeCell(1, base + k, "");
      }
      for (const base of [75, 82, 89]) {
        for (let k = 0; k < 7; k++) writeCell(1, base + k, "");
      }

      if (wroteFallbackStart) writeCell(1, 37, effectiveStartDate);
      if (wroteFallbackEnd) writeCell(1, 38, effectiveEndDate);

      // Clear all previous child slots (including excess rows when switching Monthly -> Quarterly),
      // then apply plan.writeData mapped onto virtual rows 3..2+plan.rowsToCreate
      const maxChildToClear = Math.max(plan.rowsToCreate, proj.childRows.length);
      for (let off = 1; off <= maxChildToClear; off++) {
        const r0 = 1 + off;
        if (valuesGrid[r0]) {
          for (const base of [41, 48, 55, 75, 82, 89]) {
            for (let k = 0; k < 7; k++) writeCell(r0, base + k, "");
          }
        }
      }
      if (valuesGrid.length > 2 + plan.rowsToCreate) {
        valuesGrid.length = 2 + plan.rowsToCreate;
        formulasGrid.length = 2 + plan.rowsToCreate;
      }
      applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, plan.writeData, "Confirmed");

      // Place expenses onto child rows using 4-tier YM priority
      const expSlotOccupancy = new Map();
      const childYms = (plan.childRowsForUi || []).map((cr, idx) => {
        const d = retMod.retParseSheetDate(cr.invoiceSlots?.[0]?.sentDate);
        return {
          vRowNum: 3 + idx,
          ymVal: d ? d.getFullYear() * 12 + d.getMonth() : null,
        };
      });
      for (const exp of combinedInitialExpenses) {
        const ed = retMod.retParseSheetDate(exp.recDate || exp.date);
        const expYmVal = ed ? ed.getFullYear() * 12 + ed.getMonth() : null;
        let chosenRow = null;
        if (expYmVal !== null) {
          chosenRow = childYms.find((c) => c.ymVal === expYmVal && (expSlotOccupancy.get(c.vRowNum) || 0) < 3) || null;
          if (!chosenRow) {
            const avail = childYms.filter((c) => c.ymVal !== null && (expSlotOccupancy.get(c.vRowNum) || 0) < 3);
            if (avail.length > 0) {
              avail.sort((a, b) => Math.abs(a.ymVal - expYmVal) - Math.abs(b.ymVal - expYmVal));
              chosenRow = avail[0];
            }
          }
        }
        if (!chosenRow) chosenRow = childYms.find((c) => (expSlotOccupancy.get(c.vRowNum) || 0) < 3) || childYms[0];
        if (!chosenRow) continue;

        const curUsed = expSlotOccupancy.get(chosenRow.vRowNum) || 0;
        expSlotOccupancy.set(chosenRow.vRowNum, curUsed + 1);
        const eBase = curUsed === 0 ? 75 : curUsed === 1 ? 82 : 89;
        const r0 = chosenRow.vRowNum - 1;
        const parsedRecDt = retMod.retParseSheetDate(exp.recDate || exp.date);
        const rawDays = exp.days ?? exp.daysToPay;
        const parsedDays = parseInt(String(rawDays ?? "").replace(/[^\d-]/g, ""), 10);
        writeCell(r0, eBase, sanitizeFormulaInput(exp.desc || exp.description || ""));
        writeCell(r0, eBase + 1, retMod.retParseMoney(exp.amount));
        writeCell(r0, eBase + 2, sanitizeFormulaInput(exp.vat || effectiveVat));
        writeCell(r0, eBase + 3, parsedRecDt ? retMod.retFmtDate(parsedRecDt) : (exp.recDate || exp.date || ""));
        writeCell(r0, eBase + 4, !Number.isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365 ? parsedDays : defaultDaysToPay);
        writeCell(r0, eBase + 5, sanitizeFormulaInput(canonicalizeExpenseStatus(exp.status || "")));
        writeCell(r0, eBase + 6, sanitizeFormulaInput(exp.appId || exp.transactionId || ""));
      }
      return {};
    },
  });
  if (!reconcRes?.handled) return { handled: false };

  await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    job: reconcRes.job,
    invoices: reconcRes.persistedInvs,
    expenses: reconcRes.persistedExps,
    billingIntervalMonths: retMod.retDetectIntervalMonths([], effectiveFreq, { monthlyFee: effectiveMonthlyRev }) || 1,
    invoiceSendDay: invoiceSendDay || b51TargetDay,
  });
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });

  const { data: postJob, error: postJobErr } = await supabase
    .from("pulse_jobs")
    .select("sheet_row_num")
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (postJobErr) throw new Error(`Failed loading provisioned retainer job ${job.id}: ${postJobErr.message}`);
  const postParentRow = parseValidRowNum_(postJob?.sheet_row_num ?? reconcRes.job.sheet_row_num);

  if (!skipCommit) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });
  }

  return {
    handled: true,
    success: true,
    parentRowNum: postParentRow,
    childRowCount: plan.rowsToCreate,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
  });
}

export async function createFixedRetainerJobDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  client = "",
  jobName = "",
  projectCode = "",
  leadSource = "",
  productLine = "",
  unevenSplit = "",
  dateConfirmed = null,
  monthlyRevenue = 0,
  monthlyDirectCosts = 0,
  rechargedExpenses = 0,
  vat = "No",
  startDate = "",
  endDate = "",
  noEndDate = false,
  invoiceFrequency = "monthly",
  invoiceSendDay = undefined,
  defaultDaysToPay: overrideDaysToPay = undefined,
  initialInvoices = [],
  initialExpenses = [],
  useJobCostingCols = false,
  fixedVariable = undefined,
  contractorCosts = undefined,
  externalCosts = undefined,
  propSuccFeePct = undefined,
  propSuccFeeRec = undefined,
  invNo = undefined,
  addedSource = "manual",
  skipCommit = false,
  deferComparisonRecompute = true,
}) {
  if (!clientSheetId || !client || !jobName) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  const startD = retMod.retParseSheetDate(startDate);
  if (!startD) return { handled: true, success: false, statusCode: 400, error: "Invalid start date" };

  const hasFiniteEnd = endDate && !noEndDate && !isNoEndDateSentinel(endDate);
  let formattedEnd = NO_END_DATE_SHEET_VALUE;
  let endYearInt = 2050;
  if (hasFiniteEnd) {
    const endD = retMod.retParseSheetDate(endDate);
    if (!endD) return { handled: true, success: false, statusCode: 400, error: "Invalid end date" };
    if (endD < startD) return { handled: true, success: false, statusCode: 400, error: "End date cannot be earlier than start date." };
    formattedEnd = retMod.retFmtDate(endD);
    endYearInt = endD.getFullYear();
  }

  const rawSplitInput = sanitizeFormulaInput(unevenSplit || "");
  const needsSplitGuard = Boolean(rawSplitInput && String(rawSplitInput).trim().toLowerCase().startsWith("[split]"));

  const [tabMetaRes, tolerances] = await Promise.all([
    loadRetainerEntityTabMeta_(supabase, sbCtx, "Confirmed", { isJcHint: Boolean(useJobCostingCols), loadKi: needsSplitGuard }),
    getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
      clientName: sbCtx.clientName,
      clientId: sbCtx.clientId,
    }).catch(() => null),
  ]);
  if (needsSplitGuard) {
    const d16Val = tabMetaRes.isPureEntity
      ? String(tabMetaRes.tenantKeyInfo?.uneven_split ?? "").trim().toLowerCase()
      : String(tabMetaRes.kiRows?.[15]?.[3] ?? "").trim().toLowerCase();
    if (d16Val !== "yes") {
      return {
        handled: true,
        success: false,
        statusCode: 400,
        error: "Uneven revenue splits are not enabled for this client.",
      };
    }
  }

  let headerRow = tabMetaRes.headerRow || [];
  const isJcHint = Boolean(
    useJobCostingCols ||
    tabMetaRes.isJobCosting ||
    sbCtx?.metadata?.jobCosting
  );
  if (headerRow.length === 0 && isPureRelationalCtx_(sbCtx)) {
    headerRow = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: isJcHint });
  }
  if (headerRow.length === 0) return { handled: false };

  const isJobCosting = Boolean((useJobCostingCols || isJcHint) && isJobCostingStyle({ headers: headerRow }));
  const b51TargetDay = parseInt(tolerances?.retainerInvoiceDay, 10) > 0 ? parseInt(tolerances.retainerInvoiceDay, 10) : 28;
  const baseDefaultDaysToPay = parseNonNegDays_(tolerances?.defaultDaysToPay, 30);
  const defaultDaysToPay =
    overrideDaysToPay !== undefined && overrideDaysToPay !== null && overrideDaysToPay !== ""
      ? parseNonNegDays_(overrideDaysToPay, baseDefaultDaysToPay)
      : baseDefaultDaysToPay;
  const revNum = parseMoneyStrict_(String(monthlyRevenue)) || 0;
  const dcNum = parseMoneyStrict_(String(monthlyDirectCosts)) || 0;
  const rechNum = Math.round((parseMoneyStrict_(String(rechargedExpenses)) || 0) * 100) / 100;

  const plan = retMod.buildRetainerChildRowsWritePlan({
    parentRowNum: 2,
    client,
    jobName,
    monthlyRevenue: revNum,
    vat,
    startDate: retMod.retFmtDate(startD),
    endDate: formattedEnd,
    invoiceFrequency,
    invoiceSendDay,
    b51TargetDay,
    defaultDaysToPay,
    retainerDurationMode: tolerances?.retainerDurationMode || "Raw date rounding",
    initialInvoices,
    confirmedTabTitle: "Confirmed",
  });

  const rowsToCreate = plan?.rowsToCreate || 0;
  const allocatedRows = await allocateSheetRowsAtomic(sbCtx, "confirmed", 1 + rowsToCreate, 2, 500000);
  const newParentRowNum = allocatedRows[0];

  const todayFormatted = toSheetDateFormat(dateConfirmed || new Date());
  const startFormatted = retMod.retFmtDate(startD);

  // Project parent & child rows via parseTabGridToRelationalModel for exact fidelity
  const vGrid = [headerRow];
  const fGrid = [headerRow];
  const wOpts = { preserveFormulaEscape: true };
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 0, sanitizeFormulaInput(client), wOpts);
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 1, sanitizeFormulaInput(jobName), wOpts);
  if (projectCode) writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 2, sanitizeFormulaInput(projectCode), wOpts);
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 3, todayFormatted, wOpts);
  if (leadSource) writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 4, sanitizeFormulaInput(leadSource), wOpts);
  if (rechNum > 0) writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 17, rechNum, wOpts);
  if (rawSplitInput) writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 30, rawSplitInput, wOpts);
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 34, sanitizeFormulaInput(vat || "No"), wOpts);
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 35, "Retainer", wOpts);
  if (productLine) writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 36, sanitizeFormulaInput(productLine), wOpts);

  let jcFixedVar = "";
  let jcContractor = null;
  let jcExt = null;
  let jcPct = null;
  let jcRec = "";
  let jcInvNo = "";

  const v10Create = isWave10DirectCostsV2Active(tabMetaRes?.tenantKeyInfo);
  if (isJobCosting || v10Create) {
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 32, revNum, wOpts);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 37, startFormatted, wOpts);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 38, formattedEnd, wOpts);
    const hasExplicitContractor = (contractorCosts !== undefined && String(contractorCosts).trim() !== "") || (contractorCosts === undefined && dcNum > 0);
    if (hasExplicitContractor) {
      jcContractor = contractorCosts !== undefined ? (parseMoneyStrict_(contractorCosts) || 0) : dcNum;
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 10, jcContractor, wOpts);
    }
    if (externalCosts !== undefined && String(externalCosts).trim() !== "") {
      jcExt = parseMoneyStrict_(externalCosts) || 0;
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 16, jcExt, wOpts);
    }
    if (v10Create) {
      const w10f = buildWave10JobRowFormulas(newParentRowNum ?? 2);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 12, "", wOpts);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 13, w10f.equivContractorFormula, wOpts);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 14, w10f.contractorCheckFormula, wOpts);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 33, w10f.totalDirectCostsFormula, wOpts);
    } else {
      const jcFormulas = getJobCostingRowFormulasLetterMap("Confirmed", newParentRowNum, { hasExplicitContractorCosts: hasExplicitContractor });
      for (const [fCol, fStr] of Object.entries(jcFormulas)) writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, colLetterToNum(fCol) - 1, fStr, wOpts);
    }
    vGrid[1][33] = dcNum;
  } else {
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 32, revNum, wOpts);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 33, dcNum, wOpts);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 37, startFormatted, wOpts);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 38, formattedEnd, wOpts);
  }

  if (plan?.writeData?.length > 0) {
    applyA1BatchToVirtualGrid_(vGrid, fGrid, plan.writeData, "Confirmed", wOpts);
  }

  // Also map initialExpenses if any (4-tier YM match across created child rows)
  if (Array.isArray(initialExpenses) && initialExpenses.length > 0 && rowsToCreate > 0) {
    const childYms = (plan.childRowsForUi || []).map((cr, idx) => {
      const d = retMod.retParseSheetDate(cr.invoiceSlots?.[0]?.sentDate);
      return { vRowNum: 3 + idx, ymVal: d ? d.getFullYear() * 12 + d.getMonth() : null };
    });
    const occ = new Map();
    for (const exp of initialExpenses) {
      const ed = retMod.retParseSheetDate(exp.recDate || exp.date);
      const eYm = ed ? ed.getFullYear() * 12 + ed.getMonth() : null;
      let target = null;
      if (eYm !== null) {
        target = childYms.find((c) => c.ymVal === eYm && (occ.get(c.vRowNum) || 0) < 3) || null;
        if (!target) {
          const avail = childYms.filter((c) => c.ymVal !== null && (occ.get(c.vRowNum) || 0) < 3);
          if (avail.length > 0) {
            avail.sort((a, b) => Math.abs(a.ymVal - eYm) - Math.abs(b.ymVal - eYm));
            target = avail[0];
          }
        }
      }
      if (!target) target = childYms.find((c) => (occ.get(c.vRowNum) || 0) < 3) || childYms[0];
      if (!target) continue;
      const used = occ.get(target.vRowNum) || 0;
      occ.set(target.vRowNum, used + 1);
      const eBase = used === 0 ? 75 : used === 1 ? 82 : 89;
      const r0 = target.vRowNum - 1;
      const rawDays = exp.days ?? exp.daysToPay;
      const parsedDays = parseInt(String(rawDays ?? "").replace(/[^\d-]/g, ""), 10);
      const finalExpDays = !Number.isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365 ? parsedDays : defaultDaysToPay;
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", r0, eBase, sanitizeFormulaInput(exp.desc || exp.description || ""), wOpts);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", r0, eBase + 1, parseMoneyStrict_(exp.amount) || 0, wOpts);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", r0, eBase + 2, sanitizeFormulaInput(exp.vat || vat || "No"), wOpts);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", r0, eBase + 3, toSheetDateFormat(exp.recDate || exp.date), wOpts);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", r0, eBase + 4, finalExpDays, wOpts);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", r0, eBase + 5, sanitizeFormulaInput(canonicalizeExpenseStatus(exp.status || "")), wOpts);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", r0, eBase + 6, sanitizeFormulaInput(exp.appId || exp.transactionId || ""), wOpts);
    }
  }

  const parsed = parseTabGridToRelationalModel({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
    tabName: "Confirmed",
    valuesGrid: vGrid,
    formulasGrid: fGrid,
    notesGrid: {},
  });
  const pj = parsed?.jobs?.[0];
  if (!pj) throw new Error("Failed parsing new fixed retainer job model.");

  const safeFixedAddedSource = ALLOWED_JOB_ADDED_SOURCES.has(String(addedSource || "").trim().toLowerCase())
    ? String(addedSource).trim().toLowerCase()
    : "manual";
  const fixedAddedMeta = buildJobAddedMeta(safeFixedAddedSource);

  const jobSplit = splitEntityFormulasAndNotes({ entityType: "job", record: pj, tabName: "Confirmed" });
  const { data: insertedJob, error: insJobErr } = await supabase
    .from("pulse_jobs")
    .insert({
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      tab_type: "confirmed",
      retainer_series_id: null,
      retainer_period_ym: parseYmKeyFromDateObj_(startD),
      sort_order: newParentRowNum,
      sheet_row_num: newParentRowNum,
      sheet_child_row_count: rowsToCreate,
      customer_name: pj.customer_name || sanitizeFormulaInput(String(client).trim()),
      job_name: pj.job_name || sanitizeFormulaInput(String(jobName).trim()),
      project_code: pj.project_code || (projectCode ? sanitizeFormulaInput(String(projectCode).trim()) : ""),
      lead_owner: "",
      date_confirmed: pj.date_confirmed || todayFormatted,
      lead_source: pj.lead_source || (leadSource ? sanitizeFormulaInput(String(leadSource).trim()) : ""),
      uneven_split: String(rawSplitInput || pj.uneven_split || "").trim(),
      revenue: revNum,
      direct_costs: dcNum,
      recharged_expenses: rechNum,
      vat_applicable: pj.vat_applicable || sanitizeFormulaInput(vat || "No"),
      job_type: "Retainer",
      product_line: pj.product_line || (productLine ? sanitizeFormulaInput(String(productLine).trim()) : ""),
      start_date: startFormatted,
      end_date: formattedEnd,
      no_end_date: !hasFiniteEnd || endYearInt >= 2035 || isNoEndDateSentinel(formattedEnd),
      likelihood_pct: pj.likelihood_pct ?? null,
      copied_to_confirmed: "",
      is_job_costing: isJobCosting,
      jc_start_date: "",
      jc_end_date: "",
      jc_fixed_variable: "",
      jc_job_revenue: null,
      jc_contractor_costs: jcContractor,
      jc_external_costs: jcExt,
      jc_prop_succ_fee_pct: null,
      jc_prop_succ_fee_rec: "",
      jc_inv_no: "",
      raw_scalars: pj.raw_scalars || {},
      custom_formulas: pj.custom_formulas || {},
      field_formulas: jobSplit.fieldFormulas,
      extra_fields: { ...(pj.extra_fields || {}), _addedMeta: fixedAddedMeta },
      cell_notes: {},
      field_notes: jobSplit.fieldNotes,
    })
    .select("*")
    .single();
  if (insJobErr) throw new Error(`Failed inserting fixed retainer job: ${insJobErr.message}`);

  const { invFkByRef, expFkByExtId } = await resolveSlotFkMapsDirect_(supabase, sbCtx.clientId, {
    invoiceRefs: (pj.invoices || []).filter((i) => !i.is_placeholder && i.invoice_ref).map((i) => i.invoice_ref),
    expenseIds: (pj.expenses || []).filter((e) => !e.is_placeholder && e.external_app_id).map((e) => e.external_app_id),
  });

  const invPayloads = (pj.invoices || []).map((inv, idx) => {
    const sp = splitEntityFormulasAndNotes({ entityType: "job_invoice", record: inv, tabName: "Confirmed" });
    const rl = String(inv.invoice_ref || "").trim().toLowerCase();
    return {
      job_id: insertedJob.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      accounting_invoice_id: !inv.is_placeholder && rl ? (invFkByRef.get(rl) || null) : null,
      row_offset: inv.row_offset,
      slot_index: inv.slot_index,
      slot_order: inv.slot_order ?? idx,
      amount: inv.amount ?? 0,
      of_which_recharged: inv.of_which_recharged ?? 0,
      invoice_ref: inv.invoice_ref || "",
      send_date: inv.send_date || "",
      days_to_pay: inv.days_to_pay ?? defaultDaysToPay,
      status: inv.status || "",
      cost_month: inv.cost_month || "",
      description: "",
      is_placeholder: Boolean(inv.is_placeholder),
      raw_cells: inv.raw_cells || [],
      custom_formulas: inv.custom_formulas || {},
      field_formulas: sp.fieldFormulas,
      cell_notes: {},
      field_notes: sp.fieldNotes,
    };
  });
  let persistedInvs = [];
  if (invPayloads.length > 0) {
    const { data, error } = await supabase.from("pulse_job_invoices").insert(invPayloads).select("*");
    if (error) throw new Error(`Failed inserting fixed retainer invoices: ${error.message}`);
    persistedInvs = data || [];
  }

  const expPayloads = (pj.expenses || []).map((exp, idx) => {
    const sp = splitEntityFormulasAndNotes({ entityType: "job_expense", record: exp, tabName: "Confirmed" });
    const el = String(exp.external_app_id || "").trim().toLowerCase();
    return {
      job_id: insertedJob.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      accounting_direct_cost_id: !exp.is_placeholder && el ? (expFkByExtId.get(el) || null) : null,
      row_offset: exp.row_offset,
      slot_index: exp.slot_index,
      slot_order: exp.slot_order ?? idx,
      description: exp.description || "",
      amount: exp.amount ?? 0,
      vat_applicable: exp.vat_applicable || "",
      received_date: exp.received_date || "",
      days_to_pay: exp.days_to_pay ?? defaultDaysToPay,
      status: exp.status || "",
      external_app_id: exp.external_app_id || "",
      is_placeholder: Boolean(exp.is_placeholder),
      raw_cells: exp.raw_cells || [],
      custom_formulas: exp.custom_formulas || {},
      field_formulas: sp.fieldFormulas,
      cell_notes: {},
      field_notes: sp.fieldNotes,
    };
  });
  let persistedExps = [];
  if (expPayloads.length > 0) {
    const { data, error } = await supabase.from("pulse_job_expenses").insert(expPayloads).select("*");
    if (error) throw new Error(`Failed inserting fixed retainer expenses: ${error.message}`);
    persistedExps = data || [];
  }

  const intervalMonths =
    retMod.retDetectIntervalMonths([], invoiceFrequency, { monthlyFee: revNum }) || 1;
  await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    job: insertedJob,
    invoices: persistedInvs,
    expenses: persistedExps,
    billingIntervalMonths: intervalMonths,
    invoiceSendDay: invoiceSendDay || b51TargetDay,
  });
  await syncPureRetainerJobSemanticFormulasDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    jobIds: [insertedJob.id],
    tenantKeyInfo: tabMetaRes.isPureEntity ? tabMetaRes.tenantKeyInfo : null,
  });
  const { initializeConfirmedJobBookingsBaseline: initFixedBaseline } = await import("./bookingAdjustmentsService.js");
  await initFixedBaseline({
    supabase,
    sbCtx,
    jobId: insertedJob.id,
    tenantKeyInfo: tabMetaRes.isPureEntity ? (tabMetaRes.tenantKeyInfo || {}) : {},
  }).catch((bErr) => console.warn("[relationalRetainersService] fixed retainer booking baseline init warning:", bErr?.message || bErr));
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: insertedJob.id, repackSlots: false });
  if (!skipCommit) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute });
  }

  // Re-map childRowsForUi real row numbers cleanly relative to final newParentRowNum
  const childRowsForUi = (plan?.childRowsForUi || []).map((cr, idx) => ({
    ...cr,
    rowNum: newParentRowNum + 1 + idx,
  }));

  return {
    handled: true,
    success: true,
    parentRowNum: newParentRowNum,
    jobUuid: insertedJob.id,
    childRowCount: rowsToCreate,
    backgroundProvisioning: false,
    childRowsForUi,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
  };
}

export async function computeRetainerAlertResolutionDirect({
  clientSheetId = "",
  clientName = "",
  client = "",
  jobName = "",
  parentRowNum = null,
  resolutionType,
  lastInvoiceDate = "",
  possibleMatchSentDate = "",
  possibleMatchAmount = 0,
  possibleMatchInvoiceNo = "",
  possibleMatchConfirmedRow = null,
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const retMod = await import("./retainers.js");

  const bundle = await preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: true });
  if (!bundle) return { handled: false };
  const rows = resolveStage2WriteMode_(sbCtx) === "pure_entity"
    ? buildCompatRowArrayFromTypedRecords(buildTypedJobReadRecordsFromBundle(bundle, "Confirmed"))
    : (buildRelationalFormattedTabRowsFromBundle(bundle, "Confirmed")?.rows || []);
  if (rows.length === 0) return { handled: false };

  const findPlacedRowForJobId_ = (jId) => {
    if (!jId || !bundle.relLookup?.jobsByTabAndRow) return null;
    for (const [k, j] of bundle.relLookup.jobsByTabAndRow.entries()) {
      if (k.startsWith("confirmed:") && j?.id === jId) {
        const rn = parseInt(k.slice("confirmed:".length), 10);
        if (Number.isInteger(rn) && rn >= 2) return rn;
      }
    }
    return null;
  };

  let effectiveParentRow = parentRowNum ? parseInt(parentRowNum, 10) : null;
  let matchedRelJob = null;
  if (jobUuid) {
    matchedRelJob = bundle.relLookup?.jobsByUuid?.get(jobUuid) || (bundle.jobsByTab?.Confirmed || []).find((j) => j.id === jobUuid) || null;
  } else if (retainerPeriodId && bundle.retainerPeriodsByJobId) {
    for (const [jId, pList] of bundle.retainerPeriodsByJobId.entries()) {
      if ((pList || []).some((p) => p.id === retainerPeriodId)) {
        matchedRelJob = bundle.relLookup?.jobsByUuid?.get(jId) || (bundle.jobsByTab?.Confirmed || []).find((j) => j.id === jId) || null;
        break;
      }
    }
  } else if (!effectiveParentRow && retainerSeriesId) {
    matchedRelJob = (bundle.jobsByTab?.Confirmed || []).find((j) => j.retainer_series_id === retainerSeriesId) || null;
  }
  if (matchedRelJob?.id) {
    effectiveParentRow = findPlacedRowForJobId_(matchedRelJob.id) || parseValidRowNum_(matchedRelJob.sheet_row_num) || effectiveParentRow;
  }

  const matched = retMod.resolveRetainerParentRow_(
    rows,
    effectiveParentRow,
    client || matchedRelJob?.customer_name || "",
    jobName || matchedRelJob?.job_name || ""
  );
  if (!matched) {
    return { handled: true, success: false, statusCode: 400, error: "Could not find this retainer on Confirmed tab." };
  }

  const resolvedParentRowNum = matched.rowNum;
  const parentRow = matched.row;
  if (!matchedRelJob) {
    matchedRelJob = bundle.relLookup?.jobsByTabAndRow?.get(`confirmed:${resolvedParentRowNum}`) || null;
  }
  const isJobCosting = Boolean(matchedRelJob?.is_job_costing) || isJobCostingStyle({ headers: rows[0] || [] });
  const effectiveClient = String(parentRow[0] || client || "").trim();
  const effectiveJobName = String(parentRow[1] || jobName || "").trim();
  const revenue = safeMoneyCell_(retMod, parentRow, 32, 8, isJobCosting);
  const startDate = safeDateCell_(retMod, parentRow, 37, 5, isJobCosting);

  const childRows = [];
  let cj = resolvedParentRowNum;
  while (cj < rows.length) {
    const next = rows[cj];
    if (!next) break;
    if (
      String(next[0] || "").trim() === effectiveClient &&
      String(next[1] || "").trim() === effectiveJobName &&
      !String(next[32] ?? "").trim() &&
      !String(next[17] ?? "").trim() &&
      !String(next[37] ?? "").trim()
    ) {
      childRows.push({ rowNum: cj + 1, row: next });
      cj++;
    } else break;
  }

  const parentInvDate = retMod.retParseSheetDate(parentRow[43]);
  const childDates = childRows.map((cr) => retMod.retParseSheetDate(cr.row[43])).filter(Boolean);
  const allInvoiceDates = (parentInvDate ? [parentInvDate] : []).concat(childDates);
  const childAmounts = childRows
    .map((cr) => Math.max(0, retMod.retParseMoney(cr.row[41]) - retMod.retParseMoney(cr.row[46])))
    .filter((a) => a > 0);
  const intervalMonths = retMod.retDetectIntervalMonths(allInvoiceDates, parentRow[35], { monthlyFee: revenue, childAmounts }) || 1;
  const invoiceTimingOffset = retMod.retDetectInvoiceTimingOffset_(allInvoiceDates, startDate, intervalMonths);
  const timingMonthAdjust = invoiceTimingOffset === "before" ? 1 : invoiceTimingOffset === "after" ? -1 : 0;

  let sheetLastSent = null;
  for (const rItem of [{ row: parentRow }, ...childRows]) {
    for (const sc of retMod.RET_INV_SLOTS) {
      const ref = String(rItem.row[sc.ref] ?? "").trim();
      const st = String(rItem.row[sc.status] ?? "").trim().toLowerCase();
      if (ref && !isPlaceholderInvoice(ref) && (st.includes("sent") || st.includes("paid"))) {
        const d = retMod.retParseSheetDate(rItem.row[sc.sent]);
        if (d && (!sheetLastSent || d > sheetLastSent)) sheetLastSent = d;
      }
    }
  }
  const effectiveLastSent = sheetLastSent || retMod.retParseSheetDate(lastInvoiceDate);
  const shortMonthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  if (resolutionType === "end") {
    if (!effectiveLastSent) {
      return { handled: true, success: false, statusCode: 400, error: "Could not determine the last invoice date for this retainer." };
    }
    const lastInvPeriodStartVal = effectiveLastSent.getFullYear() * 12 + effectiveLastSent.getMonth() + timingMonthAdjust;
    const periodEndMonthVal = lastInvPeriodStartVal + intervalMonths - 1;
    const pEndYear = Math.floor(periodEndMonthVal / 12);
    const pEndMonth0 = ((periodEndMonthVal % 12) + 12) % 12;
    const computedEnd = new Date(pEndYear, pEndMonth0 + 1, 0);
    const pStartYear = Math.floor(lastInvPeriodStartVal / 12);
    const pStartMonth0 = ((lastInvPeriodStartVal % 12) + 12) % 12;

    return {
      handled: true,
      success: true,
      resolutionType: "end",
      computedEndDate: retMod.retFmtDate(computedEnd),
      computedEndDateLabel: `${computedEnd.getDate()}-${shortMonthNames[pEndMonth0]}-${pEndYear}`,
      coveredPeriodLabel:
        intervalMonths > 1
          ? `${shortMonthNames[pStartMonth0]} ${pStartYear} to ${shortMonthNames[pEndMonth0]} ${pEndYear}`
          : `${shortMonthNames[pEndMonth0]} ${pEndYear}`,
      lastInvoiceSentDate: retMod.retFmtDate(effectiveLastSent),
    };
  }

  if (resolutionType === "changeAmount") {
    const matchSent = retMod.retParseSheetDate(possibleMatchSentDate);
    if (!matchSent) {
      return { handled: true, success: false, statusCode: 400, error: "Could not parse the detected invoice sent date." };
    }
    const newPerInvoice = parseMoneyStrict_(String(possibleMatchAmount));
    if (Number.isNaN(newPerInvoice) || newPerInvoice <= 0) {
      return { handled: true, success: false, statusCode: 400, error: "Invalid matched invoice amount." };
    }
    const changePeriodMonthVal = matchSent.getFullYear() * 12 + matchSent.getMonth() + timingMonthAdjust;
    const changeYear = Math.floor(changePeriodMonthVal / 12);
    const changeMonth = ((changePeriodMonthVal % 12) + 12) % 12;
    const newMonthlyAmount = Math.round((newPerInvoice / intervalMonths) * 100) / 100;

    let sourceRowInfo = null;
    if (possibleMatchConfirmedRow) {
      const srcRowNum = parseInt(possibleMatchConfirmedRow, 10);
      const srcRow = srcRowNum > 0 && rows[srcRowNum - 1] ? rows[srcRowNum - 1] : null;
      if (srcRow) {
        const slotDefs = [
          { amt: 41, ref: 42, sent: 43, days: 44, status: 45 },
          { amt: 48, ref: 49, sent: 50, days: 51, status: 52 },
          { amt: 55, ref: 56, sent: 57, days: 58, status: 59 },
        ];
        const matchedSlot = slotDefs.find(
          (s) => stripSheetTextEscape(srcRow[s.ref] || "") === stripSheetTextEscape(possibleMatchInvoiceNo || "")
        );
        if (matchedSlot) {
          let srcChildCount = 0;
          let sc = srcRowNum;
          while (sc < rows.length) {
            const n = rows[sc];
            if (
              n &&
              String(n[0] || "").trim() === String(srcRow[0] || "").trim() &&
              String(n[1] || "").trim() === String(srcRow[1] || "").trim() &&
              !String(n[32] ?? "").trim() &&
              !String(n[37] ?? "").trim()
            ) {
              srcChildCount++;
              sc++;
            } else break;
          }
          sourceRowInfo = {
            confirmedRow: srcRowNum,
            client: String(srcRow[0] || "").trim(),
            jobName: String(srcRow[1] || "").trim(),
            ref: stripSheetTextEscape(srcRow[matchedSlot.ref] || ""),
            sentDate: String(srcRow[matchedSlot.sent] || "").trim(),
            daysToPay: String(srcRow[matchedSlot.days] ?? "").trim(),
            status: String(srcRow[matchedSlot.status] || "").trim(),
            totalRowsToClear: 1 + srcChildCount,
          };
        }
      }
    }

    return {
      handled: true,
      success: true,
      resolutionType: "changeAmount",
      changeMonth,
      changeYear,
      changeMonthLabel: `${shortMonthNames[changeMonth]} ${changeYear}`,
      newMonthlyAmount,
      newPerInvoiceAmount: newPerInvoice,
      intervalMonths,
      sourceInvoiceRef: stripSheetTextEscape(possibleMatchInvoiceNo || ""),
      sourceInvoiceSentDate: possibleMatchSentDate || "",
      sourceRowInfo,
    };
  }

  return { handled: true, success: false, statusCode: 400, error: "Invalid resolutionType" };
}

export async function computeRetainerSplitInvoicePreviewDirect({
  clientSheetId = "",
  clientName = "",
  client = "",
  jobName = "",
  parentRowNum = null,
  lastInvoiceDate = "",
  possibleMatchSentDate = "",
  possibleMatchAmount = 0,
  possibleMatchInvoiceNo = "",
  possibleMatchVatAmount = 0,
  possibleMatchStatus = "",
  possibleMatchConfirmedRow = null,
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const retMod = await import("./retainers.js");
  const bundle = await preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: true });
  if (!bundle) return { handled: false };
  const rows = resolveStage2WriteMode_(sbCtx) === "pure_entity"
    ? buildCompatRowArrayFromTypedRecords(buildTypedJobReadRecordsFromBundle(bundle, "Confirmed"))
    : (buildRelationalFormattedTabRowsFromBundle(bundle, "Confirmed")?.rows || []);
  if (rows.length === 0) return { handled: false };

  const findPlacedRowForJobId_ = (jId) => {
    if (!jId || !bundle.relLookup?.jobsByTabAndRow) return null;
    for (const [k, j] of bundle.relLookup.jobsByTabAndRow.entries()) {
      if (k.startsWith("confirmed:") && j?.id === jId) {
        const rn = parseInt(k.slice("confirmed:".length), 10);
        if (Number.isInteger(rn) && rn >= 2) return rn;
      }
    }
    return null;
  };

  let effectiveParentRow = parentRowNum ? parseInt(parentRowNum, 10) : null;
  let matchedRelJob = null;
  if (jobUuid) {
    matchedRelJob = bundle.relLookup?.jobsByUuid?.get(jobUuid) || (bundle.jobsByTab?.Confirmed || []).find((j) => j.id === jobUuid) || null;
  } else if (retainerPeriodId && bundle.retainerPeriodsByJobId) {
    for (const [jId, pList] of bundle.retainerPeriodsByJobId.entries()) {
      if ((pList || []).some((p) => p.id === retainerPeriodId)) {
        matchedRelJob = bundle.relLookup?.jobsByUuid?.get(jId) || (bundle.jobsByTab?.Confirmed || []).find((j) => j.id === jId) || null;
        break;
      }
    }
  } else if (!effectiveParentRow && retainerSeriesId) {
    matchedRelJob = (bundle.jobsByTab?.Confirmed || []).find((j) => j.retainer_series_id === retainerSeriesId) || null;
  }
  if (matchedRelJob?.id) {
    effectiveParentRow = findPlacedRowForJobId_(matchedRelJob.id) || parseValidRowNum_(matchedRelJob.sheet_row_num) || effectiveParentRow;
  }

  const matched = retMod.resolveRetainerParentRow_(
    rows,
    effectiveParentRow,
    client || matchedRelJob?.customer_name || "",
    jobName || matchedRelJob?.job_name || ""
  );
  if (!matched) {
    return { handled: true, success: false, statusCode: 400, error: "Could not find this retainer on Confirmed tab." };
  }

  const resolvedParentRowNum = matched.rowNum;
  const parentRow = matched.row;
  if (!matchedRelJob) {
    matchedRelJob = bundle.relLookup?.jobsByTabAndRow?.get(`confirmed:${resolvedParentRowNum}`) || null;
  }
  const isJobCosting = Boolean(matchedRelJob?.is_job_costing) || isJobCostingStyle({ headers: rows[0] || [] });
  const effectiveClient = String(parentRow[0] || client || "").trim();
  const effectiveJobName = String(parentRow[1] || jobName || "").trim();
  const monthlyRevenue = safeMoneyCell_(retMod, parentRow, 32, 8, isJobCosting);

  const childRows = [];
  let cj = resolvedParentRowNum;
  while (cj < rows.length) {
    const next = rows[cj];
    if (!next) break;
    if (
      String(next[0] || "").trim() === effectiveClient &&
      String(next[1] || "").trim() === effectiveJobName &&
      !String(next[32] ?? "").trim() &&
      !String(next[17] ?? "").trim() &&
      !String(next[37] ?? "").trim()
    ) {
      childRows.push({ rowNum: cj + 1, row: next });
      cj++;
    } else break;
  }

  let sheetLastSent = null;
  for (const rItem of [{ row: parentRow }, ...childRows]) {
    for (const sc of retMod.RET_INV_SLOTS) {
      const ref = String(rItem.row[sc.ref] ?? "").trim();
      const st = String(rItem.row[sc.status] ?? "").trim().toLowerCase();
      if (ref && !isPlaceholderInvoice(ref) && (st.includes("sent") || st.includes("paid"))) {
        const d = retMod.retParseSheetDate(rItem.row[sc.sent]);
        if (d && (!sheetLastSent || d > sheetLastSent)) sheetLastSent = d;
      }
    }
  }
  const effectiveLastSent = sheetLastSent || retMod.retParseSheetDate(lastInvoiceDate);
  const altSent = retMod.retParseSheetDate(possibleMatchSentDate);
  const altAmt = parseMoneyStrict_(String(possibleMatchAmount));
  if (!effectiveLastSent || !altSent || Number.isNaN(altAmt)) {
    return { handled: true, success: false, statusCode: 400, error: "Could not parse the invoice dates or amount." };
  }

  const missingRow = childRows
    .map((cr) => ({ ...cr, invDate: retMod.retParseSheetDate(cr.row[43]) }))
    .filter((cr) => cr.invDate && cr.invDate.getTime() > effectiveLastSent.getTime())
    .sort((a, b) => a.invDate.getTime() - b.invDate.getTime())[0];
  if (!missingRow) {
    return { handled: true, success: false, statusCode: 400, error: "Could not find the expected missing retainer child row after the last invoice date." };
  }

  const standardMonthlyAmount = monthlyRevenue;
  const difference = Math.round((altAmt - standardMonthlyAmount) * 100) / 100;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const missingDate = missingRow.invDate;
  const missingYear = missingDate ? missingDate.getFullYear() : altSent.getFullYear();
  const missingMonth = missingDate ? missingDate.getMonth() : altSent.getMonth();
  const extraJobName = `${months[altSent.getMonth()]} ${String(altSent.getFullYear()).slice(-2)} retainer extra revenue`;

  let existingJobInfo = null;
  if (possibleMatchConfirmedRow) {
    const srcRowNum = parseInt(possibleMatchConfirmedRow, 10);
    const srcRow = srcRowNum > 0 && rows[srcRowNum - 1] ? rows[srcRowNum - 1] : null;
    if (srcRow) {
      const rawRev = String(srcRow[32] || "").trim();
      const revDisplay = rawRev && !rawRev.startsWith("=") ? rawRev : String(srcRow[8] || "").trim();
      existingJobInfo = {
        confirmedRow: srcRowNum,
        client: String(srcRow[0] || "").trim(),
        jobName: String(srcRow[1] || "").trim(),
        currentRevenue: revDisplay,
      };
    }
  }

  return {
    handled: true,
    success: true,
    missingRowNum: missingRow.rowNum,
    missingRowPeriodLabel: `${months[missingMonth]} ${missingYear}`,
    standardMonthlyAmount,
    altAmount: altAmt,
    altSentDate: possibleMatchSentDate,
    altInvoiceNo: stripSheetTextEscape(possibleMatchInvoiceNo || ""),
    altStatus: possibleMatchStatus || "",
    vatAmount: parseMoneyStrict_(String(possibleMatchVatAmount)) || 0,
    difference,
    extraJobName,
    extraJobMonth: altSent.getMonth(),
    extraJobYear: altSent.getFullYear(),
    existingJobInfo,
    currentParentRecharged: retMod.retParseMoney(parentRow[17]),
    defaultCostMonth: `${months[altSent.getMonth()]}-${String(altSent.getFullYear()).slice(-2)}`,
  };
}

export async function applyRetainerSplitInvoiceDirect({
  clientSheetId,
  masterSheetId = "",
  client = "",
  clientName = "",
  jobName = "",
  parentRowNum = null,
  missingRowNum = null,
  standardMonthlyAmount = 0,
  altAmount = 0,
  altSentDate = "",
  altInvoiceNo = "",
  altStatus = "",
  vatAmount = 0,
  difference,
  extraJobName = "",
  extraJobMonth,
  extraJobYear,
  existingConfirmedRow = null,
  splitMode = "extra_revenue",
  costMonth = "",
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
  sessionUser = null,
  sourceOrigin = "pma",
  bookingOptions = null,
}) {
  const parsedMissingRow = missingRowNum !== null && missingRowNum !== undefined && missingRowNum !== "" ? parseInt(missingRowNum, 10) : null;
  if (!clientSheetId || difference === undefined) {
    return { handled: false };
  }
  if (parsedMissingRow !== null && (Number.isNaN(parsedMissingRow) || parsedMissingRow < 2 || parsedMissingRow > 1000000)) {
    return { handled: true, success: false, statusCode: 400, error: "Invalid missingRowNum parameter." };
  }
  if (!jobUuid && !retainerSeriesId && !retainerPeriodId && (!jobName || !parentRowNum || !parsedMissingRow)) {
    return { handled: false };
  }
  const parsedExistingRow = existingConfirmedRow ? parseInt(existingConfirmedRow, 10) : null;
  if (existingConfirmedRow && (Number.isNaN(parsedExistingRow) || parsedExistingRow < 2 || parsedExistingRow > 1000000)) {
    return { handled: true, success: false, statusCode: 400, error: "Invalid existingConfirmedRow" };
  }

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;
  return await withDeferredClientCommit(sbCtx, async () => {
  const supabase = getSupabaseAdmin();
  const retMod = await import("./retainers.js");

  const ctx = await loadConfirmedRetainerContextDirect_(supabase, sbCtx, {
    jobUuid,
    retainerSeriesId,
    retainerPeriodId,
    parentRowNum,
    client,
    jobName,
  });
  if (!ctx?.job?.id) return { handled: false };

  const { job } = ctx;
  const validRealParent = parseValidRowNum_(job.sheet_row_num);
  const effParentRow = validRealParent ?? parseValidRowNum_(parentRowNum) ?? 2;

  let targetOffset = null;
  if (parsedMissingRow !== null) {
    if (parsedMissingRow <= effParentRow) {
      return { handled: true, success: false, statusCode: 400, error: "Missing row must be below the parent row." };
    }
    targetOffset = parsedMissingRow - effParentRow;
  } else if (retainerPeriodId) {
    const matchedPeriod = (ctx.periods || []).find((p) => p.id === retainerPeriodId);
    if (matchedPeriod) {
      targetOffset = Number(matchedPeriod.period_index) + 1;
    }
  }
  if (!targetOffset || targetOffset < 1) {
    return { handled: false };
  }

  const tolerances = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const defaultDaysToPay = parseNonNegDays_(tolerances?.defaultDaysToPay, 30);

  const effClient = String(job.customer_name || client || "").trim();
  const parsedAltSentDate = retMod.retParseSheetDate(altSentDate);
  const diffNum = Math.round((parseMoneyStrict_(difference) || 0) * 100) / 100;
  const standardMonthlyNum = parseMoneyStrict_(String(standardMonthlyAmount)) || 0;
  const cleanRef = stripSheetTextEscape(altInvoiceNo || "");
  const cleanStatus = sanitizeFormulaInput(canonicalizeInvoiceStatus(altStatus || "") || altStatus || "");
  const formattedSent = parsedAltSentDate ? retMod.retFmtDate(parsedAltSentDate) : null;

  // Mode 1: Recharged expense
  if (splitMode === "recharged_expense" && diffNum > 0) {
    const fullInvoiceAmt = Math.round((parseMoneyStrict_(String(altAmount)) || standardMonthlyNum + diffNum) * 100) / 100;
    const cleanCostMonth = String(costMonth || "").trim();
    const beforeSplitOrig = await captureConfirmedJobBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, job, tabName: "Confirmed" });

    const reconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job,
      normalizeKind: null,
      extraChildRows: Math.max(0, targetOffset - Math.max(0, Number(job.sheet_child_row_count) || 0)),
      repackSlots: false,
      skipBridgeSync: true,
      skipCommit: true,
      mutateProjectedGridFn: async ({ valuesGrid, writeCell }) => {
        const vRowIdx0 = 1 + targetOffset;
        const curParentRech = retMod.retParseMoney(valuesGrid[1]?.[17]);
        const updatedParentRech = Math.round((curParentRech + diffNum) * 100) / 100;
        writeCell(1, 17, updatedParentRech);
        writeCell(vRowIdx0, 41, fullInvoiceAmt);
        writeCell(vRowIdx0, 42, cleanRef);
        if (formattedSent) writeCell(vRowIdx0, 43, formattedSent);
        writeCell(vRowIdx0, 44, defaultDaysToPay);
        writeCell(vRowIdx0, 45, cleanStatus);
        writeCell(vRowIdx0, 46, diffNum);
        if (cleanCostMonth) writeCell(vRowIdx0, 47, sanitizeFormulaInput(cleanCostMonth));
        return {};
      },
    });
    if (!reconcRes?.handled) return { handled: false };

    await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
      tabName: "Confirmed",
      job: reconcRes.job,
      invoices: reconcRes.persistedInvs,
      expenses: reconcRes.persistedExps,
    });
    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });
    await reconcileConfirmedJobBookingsAfterSafe({
      supabase,
      sbCtx,
      jobId: job.id,
      captured: beforeSplitOrig,
      sessionUser,
      sourceOrigin,
      bookingOptions,
      skipCacheAndDirty: true,
    });
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

    return {
      handled: true,
      success: true,
      mode: "recharged_expense",
      parentRowNum: validRealParent,
      missingRowNum: validRealParent !== null ? validRealParent + targetOffset : parsedMissingRow,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      effClient,
      effJobName: job.job_name || jobName,
    };
  }

  // Mode 2 & Mode 3: Extra Revenue (record monthly fee on missing child row + update/create standalone Retainer row)
  let preResolvedExJob = null;
  if (parsedExistingRow) {
    const { data: exJobByRow, error: exJobErr } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .eq("sheet_row_num", parsedExistingRow)
      .maybeSingle();
    if (exJobErr) throw new Error(`Failed loading existing extra revenue job: ${exJobErr.message}`);
    preResolvedExJob = exJobByRow || null;
    if (!preResolvedExJob?.id) {
      const placedBundle = await preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: false });
      const placedList = buildPhase8PlacedJobsList_({
        jobs: placedBundle?.jobsByTab?.Confirmed || [],
        invoicesByJobId: placedBundle?.invoicesByJobId,
        expensesByJobId: placedBundle?.expensesByJobId,
        retainerPeriodsByJobId: placedBundle?.retainerPeriodsByJobId,
        seriesById: placedBundle?.relLookup?.seriesById,
        bridgeLayoutByEntityKey: placedBundle?.bridgeLayoutByTab?.Confirmed || null,
        tabName: "Confirmed",
      }) || [];
      const placedMatch = placedList.find(
        (p) => p?.job?.id && p.job.id !== job.id && Number(p.baseRow) === parsedExistingRow
      );
      if (placedMatch?.job?.id) preResolvedExJob = placedMatch.job;
    }
  }

  const beforeSplitOrig = await captureConfirmedJobBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, job, tabName: "Confirmed" });
  const reconcMissingRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: "Confirmed",
    job,
    normalizeKind: null,
    extraChildRows: Math.max(0, targetOffset - Math.max(0, Number(job.sheet_child_row_count) || 0)),
    repackSlots: false,
    skipBridgeSync: true,
    skipCommit: true,
    mutateProjectedGridFn: async ({ writeCell }) => {
      const vRowIdx0 = 1 + targetOffset;
      writeCell(vRowIdx0, 41, standardMonthlyNum);
      writeCell(vRowIdx0, 42, cleanRef);
      if (formattedSent) writeCell(vRowIdx0, 43, formattedSent);
      writeCell(vRowIdx0, 44, defaultDaysToPay);
      writeCell(vRowIdx0, 45, cleanStatus);
      return {};
    },
  });
  if (!reconcMissingRes?.handled) return { handled: false };
  const splitTokenBase = String(
    (reconcMissingRes.persistedInvs || []).find((i) => !i.is_placeholder && Number(i.row_offset) === targetOffset)?.accounting_invoice_id ||
      cleanRef
  ).trim();
  if (splitTokenBase) {
    const { applyMovedInvoiceSlotMetadataDirect } = await import("./invoiceLineAllocationsSchemaStatus.js");
    await applyMovedInvoiceSlotMetadataDirect(supabase, sbCtx.clientId, job.id, [
      {
        rowOffset: targetOffset,
        slotIndex: 0,
        invoiceRef: cleanRef,
        accountingLineIds: [`${splitTokenBase}:retainer`],
      },
    ]);
  }
  await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    job: reconcMissingRes.job,
    invoices: reconcMissingRes.persistedInvs,
    expenses: reconcMissingRes.persistedExps,
  });
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });
  await reconcileConfirmedJobBookingsAfterSafe({
    supabase,
    sbCtx,
    jobId: job.id,
    captured: beforeSplitOrig,
    sessionUser,
    sourceOrigin,
    bookingOptions,
    skipCacheAndDirty: true,
  });

  if (parsedExistingRow) {
    let exJob = preResolvedExJob;
    if (exJob?.id) {
      const { data: freshEx } = await supabase
        .from("pulse_jobs")
        .select("*")
        .eq("id", exJob.id)
        .eq("client_id", sbCtx.clientId)
        .maybeSingle();
      if (freshEx?.id) exJob = freshEx;
    }
    if (exJob?.id) {
      const exIsJc = Boolean(exJob.is_job_costing) || ctx.isJobCosting;
      const beforeExBooking = await captureConfirmedJobBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, job: exJob, tabName: "Confirmed" });
      const reconcExRes = await reconcileAndPersistJobSlotsDirect_({
        sbCtx,
        supabase,
        tabName: "Confirmed",
        job: exJob,
        normalizeKind: null,
        repackSlots: false,
        skipBridgeSync: true,
        skipCommit: true,
        mutateProjectedGridFn: async ({ valuesGrid, formulasGrid, writeCell }) => {
          writeCell(1, 1, sanitizeFormulaInput(extraJobName));
          writeCell(1, 3, sanitizeFormulaInput(job.date_confirmed || ""));
          writeCell(1, 4, sanitizeFormulaInput(job.lead_source || ""));
          if (exIsJc) {
            writeCell(1, 8, diffNum);
            const agF = String(formulasGrid[1]?.[32] ?? "").trim();
            if (agF.startsWith("=")) valuesGrid[1][32] = diffNum;
            else writeCell(1, 32, diffNum);
          } else {
            writeCell(1, 32, diffNum);
          }
          writeCell(1, 35, "Retainer");
          writeCell(1, 36, sanitizeFormulaInput(job.product_line || ""));
          let targetInvCol = 41;
          let targetInvVRow = 1;
          let foundSlot = false;
          const cleanRefLower = String(cleanRef || "").replace(/^#/, "").trim().toLowerCase();
          for (let r = 1; r < valuesGrid.length && !foundSlot; r++) {
            const rowArr = valuesGrid[r] || [];
            for (const baseC of [41, 48, 55]) {
              const refC = String(rowArr[baseC + 1] ?? "").replace(/^#/, "").trim().toLowerCase();
              if (cleanRefLower && refC === cleanRefLower) {
                targetInvCol = baseC;
                targetInvVRow = r;
                foundSlot = true;
                break;
              }
            }
          }
          writeCell(targetInvVRow, targetInvCol, diffNum);
          return { targetInvRowOffset: Math.max(0, targetInvVRow - 1), targetInvSlotIndex: targetInvCol === 41 ? 0 : targetInvCol === 48 ? 1 : 2 };
        },
      });
      if (!reconcExRes?.handled) return { handled: false };
      if ((Number(reconcExRes.job?.sheet_child_row_count) || 0) > 0) {
        await syncFixedRetainerPeriodsAndSeriesDirect_(supabase, sbCtx, {
          tabName: "Confirmed",
          job: reconcExRes.job,
          invoices: reconcExRes.persistedInvs,
          expenses: reconcExRes.persistedExps,
        });
      }
      if (splitTokenBase) {
        const { applyMovedInvoiceSlotMetadataDirect } = await import("./invoiceLineAllocationsSchemaStatus.js");
        await applyMovedInvoiceSlotMetadataDirect(supabase, sbCtx.clientId, exJob.id, [
          {
            rowOffset: reconcExRes.mutRes?.targetInvRowOffset ?? 0,
            slotIndex: reconcExRes.mutRes?.targetInvSlotIndex ?? 0,
            invoiceRef: cleanRef,
            accountingLineIds: [`${splitTokenBase}:extra_retainer`],
          },
        ]);
      }
      await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: exJob.id, repackSlots: false });
      await reconcileConfirmedJobBookingsAfterSafe({
        supabase,
        sbCtx,
        jobId: exJob.id,
        captured: beforeExBooking,
        sessionUser,
        sourceOrigin,
        bookingOptions,
        skipCacheAndDirty: true,
      });
      const { propagateCommissionsForRetainerSplit } = await import("./commissionsService.js");
      await propagateCommissionsForRetainerSplit({
        supabase,
        clientId: sbCtx.clientId,
        clientName: sbCtx.clientName || "",
        fromJobId: job.id,
        fromRetainerSeriesId: job.retainer_series_id || null,
        toJobId: exJob.id,
        toRetainerSeriesId: exJob.retainer_series_id || null,
        preSplitElapsedMonths: Math.max(0, targetOffset - 1),
        isSingleExtraMonthSplit: true,
      }).catch(() => { });
    }
    await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });
    return {
      handled: true,
      success: true,
      mode: "converted",
      extraJobRow: parsedExistingRow,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
      effClient,
      effJobName: job.job_name || jobName,
    };
  }

  // Mode 3: Create standalone 1-row Retainer job for extra revenue
  const monthStart = new Date(extraJobYear, extraJobMonth, 1);
  const monthEnd = new Date(extraJobYear, extraJobMonth + 1, 0);
  const monthStartStr = retMod.retFmtDate(monthStart);
  const monthEndStr = retMod.retFmtDate(monthEnd);
  const vatYesNo = (parseMoneyStrict_(String(vatAmount)) || 0) > 0 ? "Yes" : "No";
  const bridgeOffMode3 = isClientSheetBridgeOff(sbCtx);
  const newRowNum = bridgeOffMode3
    ? null
    : (await allocateSheetRowsAtomic(sbCtx, "confirmed", 1, 2, 500000))[0];

  const vGrid = [ctx.headerRow];
  const fGrid = [ctx.headerRow];
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 0, sanitizeFormulaInput(effClient));
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 1, sanitizeFormulaInput(extraJobName));
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 3, sanitizeFormulaInput(job.date_confirmed || ""));
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 4, sanitizeFormulaInput(job.lead_source || ""));
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 34, vatYesNo);
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 35, "Retainer");
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 36, sanitizeFormulaInput(job.product_line || ""));
  const v10Mode3 = isWave10DirectCostsV2Active(sbCtx?.tenantKeyInfo);
  if (ctx.isJobCosting || v10Mode3) {
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 32, diffNum);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 37, monthStartStr);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 38, monthEndStr);
    if (v10Mode3) {
      const w10f = buildWave10JobRowFormulas(newRowNum || 2);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 12, "");
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 13, w10f.equivContractorFormula);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 14, w10f.contractorCheckFormula);
      writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 33, w10f.totalDirectCostsFormula);
    } else {
      const jcMap = getJobCostingRowFormulasLetterMap("Confirmed", newRowNum || 2, { hasExplicitContractorCosts: false });
      for (const [fCol, fStr] of Object.entries(jcMap)) writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, colLetterToNum(fCol) - 1, fStr);
    }
  } else {
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 32, diffNum);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 37, monthStartStr);
    writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 38, monthEndStr);
  }
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 41, diffNum);
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 42, cleanRef);
  if (formattedSent) writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 43, formattedSent);
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 44, defaultDaysToPay);
  writeVirtualGridCell_(vGrid, fGrid, "Confirmed", 1, 45, cleanStatus);

  const parsedStandalone = parseTabGridToRelationalModel({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
    tabName: "Confirmed",
    valuesGrid: vGrid,
    formulasGrid: fGrid,
    notesGrid: {},
  });
  const pj = parsedStandalone?.jobs?.[0];
  if (!pj) throw new Error("Failed parsing extra retainer split job.");

  const jobSplit = splitEntityFormulasAndNotes({ entityType: "job", record: pj, tabName: "Confirmed" });
  const { data: insertedExtraJob, error: insExErr } = await supabase
    .from("pulse_jobs")
    .insert({
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      tab_type: "confirmed",
      retainer_series_id: null,
      retainer_period_ym: parseYmKeyFromDateObj_(monthStart),
      sort_order: newRowNum ?? ((Number(job.sort_order ?? job.sheet_row_num) || 1) + 1),
      sheet_row_num: newRowNum,
      sheet_child_row_count: 0,
      customer_name: effClient,
      job_name: extraJobName,
      project_code: "",
      lead_owner: "",
      date_confirmed: pj.date_confirmed || "",
      lead_source: pj.lead_source || "",
      uneven_split: "",
      revenue: diffNum,
      direct_costs: 0,
      recharged_expenses: 0,
      vat_applicable: vatYesNo,
      job_type: "Retainer",
      product_line: pj.product_line || "",
      start_date: monthStartStr,
      end_date: monthEndStr,
      no_end_date: false,
      likelihood_pct: pj.likelihood_pct ?? null,
      copied_to_confirmed: "",
      is_job_costing: ctx.isJobCosting,
      ...(ctx.isJobCosting || v10Mode3
        ? { jc_start_date: "", jc_end_date: "", jc_job_revenue: null, jc_contractor_costs: null, jc_external_costs: null }
        : {}),
      raw_scalars: pj.raw_scalars || {},
      custom_formulas: pj.custom_formulas || {},
      field_formulas: jobSplit.fieldFormulas,
      extra_fields: {},
      cell_notes: {},
      field_notes: jobSplit.fieldNotes,
    })
    .select("*")
    .single();
  if (insExErr) throw new Error(`Failed inserting extra retainer job: ${insExErr.message}`);

  const { invFkByRef } = await resolveSlotFkMapsDirect_(supabase, sbCtx.clientId, {
    invoiceRefs: !isPlaceholderInvoice(cleanRef, cleanStatus) && cleanRef ? [cleanRef] : [],
  });
  const pInv = (pj.invoices || [])[0];
  if (pInv) {
    const sp = splitEntityFormulasAndNotes({ entityType: "job_invoice", record: pInv, tabName: "Confirmed" });
    const { error: insExInvErr } = await supabase.from("pulse_job_invoices").insert({
      job_id: insertedExtraJob.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      accounting_invoice_id: !pInv.is_placeholder && cleanRef ? (invFkByRef.get(cleanRef.toLowerCase()) || null) : null,
      row_offset: 0,
      slot_index: 0,
      slot_order: 0,
      amount: diffNum,
      of_which_recharged: 0,
      invoice_ref: cleanRef,
      send_date: formattedSent || "",
      days_to_pay: defaultDaysToPay,
      status: cleanStatus,
      cost_month: "",
      description: "",
      is_placeholder: Boolean(pInv.is_placeholder),
      raw_cells: pInv.raw_cells || [],
      custom_formulas: {},
      field_formulas: sp.fieldFormulas,
      cell_notes: {},
      field_notes: sp.fieldNotes,
    });
    if (insExInvErr) throw new Error(`Failed inserting extra retainer split invoice: ${insExInvErr.message}`);
    if (splitTokenBase) {
      const { applyMovedInvoiceSlotMetadataDirect } = await import("./invoiceLineAllocationsSchemaStatus.js");
      await applyMovedInvoiceSlotMetadataDirect(supabase, sbCtx.clientId, insertedExtraJob.id, [
        {
          rowOffset: 0,
          slotIndex: 0,
          invoiceRef: cleanRef,
          accountingInvoiceId: invFkByRef.get(cleanRef.toLowerCase()) || null,
          accountingLineIds: [`${splitTokenBase}:extra_retainer`],
        },
      ]);
    }
  }

  await syncPureRetainerJobSemanticFormulasDirect_(supabase, sbCtx, {
    tabName: "Confirmed",
    jobIds: [insertedExtraJob.id],
  });
  await initConfirmedJobBookingsSafe({
    supabase,
    sbCtx,
    jobId: insertedExtraJob.id,
    preloadedJob: insertedExtraJob,
    sessionUser,
    sourceOrigin,
    bookingOptions,
  });
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: insertedExtraJob.id, repackSlots: false });
  {
    const { propagateCommissionsForRetainerSplit } = await import("./commissionsService.js");
    await propagateCommissionsForRetainerSplit({
      supabase,
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName || "",
      fromJobId: job.id,
      fromRetainerSeriesId: job.retainer_series_id || null,
      toJobId: insertedExtraJob.id,
      toRetainerSeriesId: insertedExtraJob.retainer_series_id || null,
      preSplitElapsedMonths: Math.max(0, targetOffset - 1),
      isSingleExtraMonthSplit: true,
    }).catch(() => { });
  }
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });

  return {
    handled: true,
    success: true,
    mode: "created",
    extraJobRow: newRowNum,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    effClient,
    effJobName: job.job_name || jobName,
  };
  });
}

export {
  syncFixedRetainerPeriodsAndSeriesDirect_,
  tidyUpRetainersDirect,
} from "./relationalRetainersShared.js";

export {
  applyFixedRetainerPlacementFollowUpDirect,
  convertJobToVariableRetainerDirect,
  createVariableRetainerSeriesDirect,
  saveVariableRetainerSeriesDirect,
  updateFixedRetainerPeriodDirectCostDirect,
  updateFixedRetainerPeriodRevenueDirect,
  updateVariableRetainerBaseDirect,
  updateVariableRetainerMonthDirect,
} from "./relationalVariableRetainersService.js";
