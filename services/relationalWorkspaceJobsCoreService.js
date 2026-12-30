import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import {
  buildJobInvoiceLineIdsDbPatch,
  checkInvoiceLineAllocationsSchemaStatus,
  computeVarRetainerDcAutoBump,
  extractJobInvoiceLineIds,
} from "./invoiceLineAllocationsSchemaStatus.js";
import { colLetterToNum } from "./sheetUtils.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { normalizeCellForStorage } from "./utils/sheetValueUtils.js";
import {
  isJobCostingStyle,
  isJobCostingColJLikelihoodFormula,
  isDraftExpense,
  toSheetDateFormat,
  isNoEndDateSentinel,
  NO_END_DATE_SHEET_VALUE,
  normalizeLikelihoodInput,
  canonicalizeInvoiceStatus,
  canonicalizeExpenseStatus,
  stripSheetTextEscape,
  isPlaceholderInvoice,
  classifyRevenueMismatchInvoiceSlot,
  isPlaceholderExpense,
  parseVariableRetainerTag,
  isFixedScheduleRetainer,
  isVariableRetainerRow,
  parseSheetDate,
  validateDateRange,
  getJobCostingRowFormulasLetterMap,
  buildJobAddedMeta,
  normalizeClientJobCreationOrigin,
  hasActiveCrmIntegration,
  isCrmDrivenTab,
  getCrmDisplayName,
  stripCurrency,
  formatInvoiceNumber,
  sanitizeInheritedPlaceholderDefaults,
  resolveDirectCostPlaceholderVat,
} from "../utils/helpers.js";
import {
  sumRealInvoicesFromGridRows,
  reconcileIncreasedJobBillableTarget,
  sumRealExpensesFromGridRows,
  reconcileIncreasedJobDirectCostsTarget,
  computeJobCostingContractorFromBills,
} from "../utils/jobItemsHelpers.js";
import { relinkNotesForJobChange } from "./pulseNotesService.js";
import { buildJobNoteKey, buildJobNoteLabel } from "../utils/pulseNotesKeys.js";
import {
  resolveAuthoritativeJobAnchor,
  parseTabGridToRelationalModel,
  projectPhase8ModelToTabGrid,
} from "./relationalJobsService.js";
import { buildCanonicalJobTabHeaderRow } from "./relationalJobsService.js";
import { getToleranceValues } from "./sharedHelpers.js";
import { splitEntityFormulasAndNotes, syncJobBridgeLayoutAfterDirectWrite } from "./phase8BridgeLayoutService.js";
import { commitDirectRelationalProjectionToEngine_, resolveStage2WriteMode_ } from "./masterEngineService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { recordCrmFieldOverrides } from "./crmOverridesService.js";
import {
  initConfirmedJobBookingsSafe,
  captureConfirmedJobBookingsBeforeSafe,
  reconcileConfirmedJobBookingsAfterSafe,
} from "./utils/jobSlotMoveMetaHelpers.js";
import { extractCrmFieldMappingsFromTki, resolveCrmFieldKeyForCol, resolveCrmTabFieldLocks } from "../utils/crmSyncPermissions.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import {
  applyPureEntityFormulaAwareValue_,
  executePureJobMutationDirect_,
  reconcileJobPureEntityAdapter_,
  syncAndEvaluatePureJobFormulas_,
  syncRetainerPeriodsFromJobSave_,
} from "./relationalJobWriteEngine.js";
import {
  getCompilerJobColToFieldMap,
} from "./sheetBridge/sheetBridgeFormulaCompiler.js";
import {
  detectJobFormulaConflicts_,
  buildFormulaOverrideWarningResponse,
  resolveEffectiveJobWriteCol_,
  shouldStampJobCostingFormulaCol_,
} from "./formulaOverrideHelper.js";
import {
  DANGEROUS_FORMULA_FN_RE,
  EXPENSE_SLOT_DEFS,
  FULL_JOB_COSTING_EDITABLE_COLS,
  INVOICE_SLOT_DEFS,
  SIMPLE_JOB_SCALAR_COLS,
  UUID_REGEX,
  allocateSheetRowsAtomic,
  applyNormalizedCellWrite_,
  formatTableDateCellText_,
  getLiveClientTabGrid_,
  isClientSheetBridgeOff,
  isDirectRelationalWriteEnabled,
  parseNullableLikelihood_,
  parseNumericOrDefault_,
  parseValidSheetRow_,
  resolveDirectWriteContext_,
  shiftFormulaRowsForIsolatedJob_,
  shiftIsolatedGridFormulas_,
} from "./relationalWorkspaceCore.js";

export { shiftIsolatedGridFormulas_ };

function isProtectedJobFieldColDirect_(tabName, colIdx0) {
  if (!Number.isInteger(colIdx0) || colIdx0 < 0 || colIdx0 > 130) return true;
  const invProtectedStart = tabName === "Confirmed" ? 62 : 60;
  return (
    (colIdx0 >= 5 && colIdx0 <= 29 && !FULL_JOB_COSTING_EDITABLE_COLS.has(colIdx0)) ||
    colIdx0 === 31 ||
    colIdx0 === 40 ||
    (colIdx0 >= invProtectedStart && colIdx0 <= 74) ||
    (colIdx0 >= 96 && colIdx0 <= 106)
  );
}

async function resolveJobByUuidOrRowDirect_({ sbCtx, supabase, tabName, jobUuid = null, rowNum = null }) {
  const tabType = tabName === "Pipeline" ? "pipeline" : "confirmed";
  let anchor = null;
  if (jobUuid) {
    anchor = await resolveAuthoritativeJobAnchor({
      spreadsheetId: sbCtx.clientSheetId || "",
      clientName: sbCtx.clientName,
      jobUuid,
      expectedTabName: tabName,
      fallbackRowNum: rowNum,
    });
  }
  if (anchor?.resolved && anchor.jobUuid) {
    const { data } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("id", anchor.jobUuid)
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (data?.id) return data;
  }
  const parsedRow = parseInt(rowNum, 10);
  if (Number.isInteger(parsedRow) && parsedRow >= 2) {
    const { data: candidates } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", tabType)
      .lte("sheet_row_num", parsedRow)
      .order("sheet_row_num", { ascending: false })
      .limit(1);
    const cand = candidates?.[0];
    if (cand && parsedRow <= cand.sheet_row_num + Math.max(0, cand.sheet_child_row_count || 0)) {
      return cand;
    }
  }
  return null;
}

async function syncRetainerPeriodMetadataOnParentEdit_(supabase, sbCtx, jobId, mergedPatch) {
  const hasCust = Object.prototype.hasOwnProperty.call(mergedPatch, "customer_name");
  const hasName = Object.prototype.hasOwnProperty.call(mergedPatch, "job_name");
  const hasVat = Object.prototype.hasOwnProperty.call(mergedPatch, "vat_applicable");
  if (!hasCust && !hasName && !hasVat) return;

  const { data: retPeriods, error: rpFetchErr } = await supabase
    .from("pulse_retainer_periods")
    .select("id, metadata")
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", jobId);
  if (rpFetchErr || !Array.isArray(retPeriods) || retPeriods.length === 0) return;

  await Promise.all(
    retPeriods.map((rp) => {
      const patch = {};
      const nextChildCols = { ...(rp.metadata?.childCols || {}) };
      if (hasCust) {
        patch.customer_name = mergedPatch.customer_name;
        if (mergedPatch.customer_name === "") delete nextChildCols["0"];
        else nextChildCols["0"] = mergedPatch.customer_name;
      }
      if (hasName) {
        patch.job_name = mergedPatch.job_name;
        if (mergedPatch.job_name === "") delete nextChildCols["1"];
        else nextChildCols["1"] = mergedPatch.job_name;
      }
      if (hasVat) {
        patch.vat_applicable = mergedPatch.vat_applicable;
        if (mergedPatch.vat_applicable === "") delete nextChildCols["34"];
        else nextChildCols["34"] = mergedPatch.vat_applicable;
      }
      patch.metadata = { ...(rp.metadata || {}), childCols: nextChildCols };
      return supabase
        .from("pulse_retainer_periods")
        .update(patch)
        .eq("id", rp.id)
        .eq("client_id", sbCtx.clientId)
        .then((res) => {
          if (res?.error) throw new Error(`Failed syncing pulse_retainer_periods parent metadata (${rp.id}): ${res.error.message}`);
          return res;
        });
    })
  );
}

const RETAINER_CHILD_COL_TO_FIELD = {
  0: { field: "customer_name", kind: "str" },
  1: { field: "job_name", kind: "str" },
  2: { field: "project_code", kind: "str" },
  32: { field: "revenue", kind: "num" },
  33: { field: "direct_costs", kind: "num" },
  34: { field: "vat_applicable", kind: "str" },
  35: { field: "job_type", kind: "str" },
  36: { field: "product_line", kind: "str" },
  39: { field: "likelihood_pct", kind: "likelihood" },
};

async function syncRetainerPeriodChildEdits_(supabase, sbCtx, jobId, childEdits = []) {
  if (!Array.isArray(childEdits) || childEdits.length === 0) return;
  const { data: retPeriods, error: rpErr } = await supabase
    .from("pulse_retainer_periods")
    .select("id, period_index, metadata")
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", jobId);
  if (rpErr || !Array.isArray(retPeriods) || retPeriods.length === 0) return;

  const rpByOffset = new Map();
  for (const rp of retPeriods) {
    const metaOff = Number(rp?.metadata?.sourceRowOffset);
    const off = Number.isInteger(metaOff) && metaOff >= 1 ? metaOff : (Number(rp.period_index) || 0) + 1;
    rpByOffset.set(off, rp);
  }

  const updatesByRpId = new Map();
  for (const edit of childEdits) {
    const off = Number(edit?.rowOffset);
    const cIdx = Number(edit?.colIdx);
    const rp = rpByOffset.get(off);
    if (!rp?.id) continue;
    let entry = updatesByRpId.get(rp.id);
    if (!entry) {
      entry = { rp, patch: {}, nextChildCols: { ...(rp.metadata?.childCols || {}) }, touched: false };
      updatesByRpId.set(rp.id, entry);
    }
    const cKey = String(cIdx);
    const stored = edit?.storedVal;
    if (stored === "" || stored === null || stored === undefined) {
      delete entry.nextChildCols[cKey];
    } else {
      entry.nextChildCols[cKey] = stored;
    }
    const spec = RETAINER_CHILD_COL_TO_FIELD[cIdx];
    if (spec) {
      if (spec.kind === "str") {
        entry.patch[spec.field] = String(stored ?? "").trim();
      } else if (spec.kind === "num") {
        entry.patch[spec.field] = parseNumericOrDefault_(stored, 0);
      } else if (spec.kind === "likelihood") {
        entry.patch[spec.field] = parseNullableLikelihood_(stored);
      }
    }
    entry.touched = true;
  }

  if (updatesByRpId.size === 0) return;
  const rpResults = await Promise.all(
    [...updatesByRpId.values()]
      .filter((e) => e.touched)
      .map((e) =>
        supabase
          .from("pulse_retainer_periods")
          .update({
            ...e.patch,
            metadata: { ...(e.rp.metadata || {}), childCols: e.nextChildCols },
          })
          .eq("id", e.rp.id)
          .eq("client_id", sbCtx.clientId)
      )
  );
  const rpUpdErr = rpResults.find((r) => r?.error)?.error;
  if (rpUpdErr) throw new Error(`Failed syncing pulse_retainer_periods child edits: ${rpUpdErr.message}`);
}

async function syncRetainerSeriesOnParentEdit_(supabase, sbCtx, job, mergedPatch) {
  if (!job?.retainer_series_id || !mergedPatch || typeof mergedPatch !== "object") return;
  const seriesPatch = {};
  if (Object.prototype.hasOwnProperty.call(mergedPatch, "customer_name")) seriesPatch.customer_name = mergedPatch.customer_name;
  if (Object.prototype.hasOwnProperty.call(mergedPatch, "job_name")) seriesPatch.series_name = mergedPatch.job_name;
  if (Object.prototype.hasOwnProperty.call(mergedPatch, "project_code")) seriesPatch.project_code = mergedPatch.project_code;
  if (Object.prototype.hasOwnProperty.call(mergedPatch, "lead_source")) seriesPatch.lead_source = mergedPatch.lead_source;
  if (Object.prototype.hasOwnProperty.call(mergedPatch, "product_line")) seriesPatch.product_line = mergedPatch.product_line;
  if (Object.prototype.hasOwnProperty.call(mergedPatch, "vat_applicable")) seriesPatch.vat_applicable = mergedPatch.vat_applicable;
  if (Object.prototype.hasOwnProperty.call(mergedPatch, "revenue")) seriesPatch.base_revenue = mergedPatch.revenue ?? 0;
  if (Object.prototype.hasOwnProperty.call(mergedPatch, "direct_costs")) seriesPatch.base_direct_costs = mergedPatch.direct_costs ?? 0;
  if (Object.keys(seriesPatch).length === 0) return;

  const { data: ser, error: serErr } = await supabase
    .from("pulse_retainer_series")
    .select("id, series_type")
    .eq("id", job.retainer_series_id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (serErr || !ser?.id) return;
  if (String(ser.series_type || "").trim().toLowerCase() !== "fixed") return;

  const { error: serUpdErr } = await supabase
    .from("pulse_retainer_series")
    .update(seriesPatch)
    .eq("id", job.retainer_series_id)
    .eq("client_id", sbCtx.clientId);
  if (serUpdErr) throw new Error(`Failed updating pulse_retainer_series (${job.retainer_series_id}): ${serUpdErr.message}`);
}

function applySimpleJobScalarField_({ job, tabName, colLetters, colIdx, safeValue, rowOffset }) {
  const customFormulas = job.custom_formulas && typeof job.custom_formulas === "object" ? { ...job.custom_formulas } : {};
  const rawScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? { ...job.raw_scalars } : {};
  const extraFields = job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {};

  let effColLetters = colLetters;
  let effColIdx = colIdx;
  if (
    tabName === "Pipeline" &&
    colLetters === "AN" &&
    rowOffset === 0 &&
    job.is_job_costing &&
    isJobCostingColJLikelihoodFormula(customFormulas["0:39"])
  ) {
    effColLetters = "J";
    effColIdx = 9;
  }

  let normalizedInput = safeValue;
  if (effColLetters === "AN" || effColLetters === "J") {
    normalizedInput = normalizeLikelihoodInput(safeValue);
  }
  const tmpTarget = {};
  const tmpForm = { ...customFormulas };
  const baseRow1 = parseValidSheetRow_(job.sheet_row_num) ?? 2;
  applyNormalizedCellWrite_(tmpTarget, tmpForm, `${rowOffset}:${effColIdx}`, tabName, baseRow1 - 1 + rowOffset, effColIdx, normalizedInput);
  const key = `${rowOffset}:${effColIdx}`;
  const hasFormula = Boolean(tmpForm[key]);
  const storedVal = Object.prototype.hasOwnProperty.call(tmpTarget, key) ? tmpTarget[key] : "";

  if (rowOffset === 0) {
    if (storedVal === "" || hasFormula) delete rawScalars[String(effColIdx)];
    else rawScalars[String(effColIdx)] = storedVal;
  } else {
    if (storedVal === "" || hasFormula) delete extraFields[key];
    else extraFields[key] = storedVal;
  }

  const patch = { raw_scalars: rawScalars, extra_fields: extraFields, custom_formulas: tmpForm };
  if (rowOffset === 0 && job.semantic_formulas && typeof job.semantic_formulas === "object") {
    const colMap = getCompilerJobColToFieldMap(Boolean(job.is_job_costing));
    const effSemField = colMap[effColIdx];
    if (effSemField && !hasFormula && Object.prototype.hasOwnProperty.call(job.semantic_formulas, effSemField)) {
      const nextSf = { ...job.semantic_formulas };
      delete nextSf[effSemField];
      if (nextSf._exact && Object.prototype.hasOwnProperty.call(nextSf._exact, effSemField)) {
        nextSf._exact = { ...nextSf._exact };
        delete nextSf._exact[effSemField];
        if (Object.keys(nextSf._exact).length === 0) delete nextSf._exact;
      }
      patch.semantic_formulas = nextSf;
    }
  }
  if (rowOffset === 0 && !hasFormula) {
    if (effColLetters === "A") patch.customer_name = String(storedVal ?? "").trim();
    else if (effColLetters === "B") patch.job_name = String(storedVal ?? "").trim();
    else if (effColLetters === "C") patch.project_code = String(storedVal ?? "").trim();
    else if (effColLetters === "D") patch.date_confirmed = formatTableDateCellText_(storedVal);
    else if (effColLetters === "E") patch.lead_source = String(storedVal ?? "").trim();
    else if (effColLetters === "AI") patch.vat_applicable = String(storedVal ?? "").trim();
    else if (effColLetters === "AK") patch.product_line = String(storedVal ?? "").trim();
    else if (effColLetters === "AN") patch.likelihood_pct = parseNullableLikelihood_(storedVal);
    else if (effColLetters === "J") {
      const parsedLk = parseNullableLikelihood_(storedVal);
      patch.jc_likelihood_input = parsedLk;
      patch.likelihood_pct = parsedLk;
      if (parsedLk === null) delete rawScalars["39"];
      else rawScalars["39"] = parsedLk;
    } else if (effColLetters === "DD") patch.copied_to_confirmed = String(storedVal ?? "").trim();
  }

  return { canApply: true, patch, storedVal, effColLetters };
}

export async function resolveCrmSyncLockStateDirect_(sbCtx, tabName, job) {
  const projectCode = String(job?.project_code ?? job?.raw_scalars?.["2"] ?? "").trim();
  if (!projectCode) {
    return { isCrmSynced: false, crmTool: "None", crmDrives: "NA", lockedFields: {} };
  }
  const tki = sbCtx?.clientId ? await loadTenantKeyInfo(sbCtx.clientId).catch(() => null) : null;
  let crmTool = String(tki?.crm_tool || "").trim();
  let crmDrives = String(tki?.crm_drives || "").trim();
  if (!crmTool) {
    const { data: kiGrid } = await getLiveClientTabGrid_(sbCtx, "KeyInfo").catch(() => ({ data: null }));
    const kiRows = kiGrid?.values_grid || [];
    crmTool = String(kiRows[7]?.[16] ?? "None").trim() || "None";
    crmDrives = String(kiRows[8]?.[16] ?? "NA").trim() || "NA";
  } else if (!crmDrives) {
    crmDrives = "NA";
  }
  const isJobCosting =
    Boolean(job?.is_job_costing) ||
    String(tki?.job_costing_style || "").trim().toLowerCase() === "jobcosting";
  const resolved = resolveCrmTabFieldLocks({
    crmTool,
    crmDrives,
    crmFieldMappings: extractCrmFieldMappingsFromTki(tki),
    crmRules: tki?.automation_config?.crm?.rules || null,
    tabName,
    isJobCosting,
  });
  return {
    isCrmSynced: resolved.isCrmDrivenTab,
    crmTool,
    crmDrives,
    lockedFields: resolved.lockedFields,
  };
}

function isColumnLockedByCrm_(crmLock, tabName, colLetters) {
  if (!crmLock?.isCrmSynced) return false;
  const fieldKey = resolveCrmFieldKeyForCol(tabName, colLetters);
  if (fieldKey === "other") return !(tabName === "Confirmed" && colLetters === "R");
  return crmLock.lockedFields?.[fieldKey] !== false;
}

export function hasLockedInvoiceChangesForCrmDirect_(existingInvoices = [], submittedInvoices = []) {
  const normInvSig_ = (amt, ref, sentDate, daysToPay, status) => {
    const cleanRef = String(ref || "").trim();
    const cleanStatus = canonicalizeInvoiceStatus(status || "").toLowerCase();
    const normRef = !cleanRef || isPlaceholderInvoice(cleanRef, status) ? "" : cleanRef.toLowerCase();
    const amtCents = Math.round((parseFloat(stripCurrency(amt)) || 0) * 100);
    const normSent = toSheetDateFormat(sentDate || "") || "";
    const normDays = parseInt(String(daysToPay ?? "").replace(/[^\d-]/g, ""), 10) || 30;
    return `${normRef}|${amtCents}|${normSent}|${normDays}|${cleanStatus}`;
  };

  const existingSigs = (existingInvoices || [])
    .filter((r) => {
      const refStr = String(r?.invoice_ref || "").trim();
      if (refStr.toUpperCase().startsWith("PLACE-INV-")) return false;
      const amt = Math.abs(Number(r?.amount) || 0);
      const rech = Math.abs(Number(r?.of_which_recharged) || 0);
      return Boolean(refStr || amt > 0.005 || rech > 0.005);
    })
    .map((r) => normInvSig_(r.amount, r.invoice_ref, r.send_date, r.days_to_pay, r.status))
    .sort();

  const submittedSigs = (submittedInvoices || [])
    .filter((inv) => {
      if (!inv || inv.isDeleted) return false;
      const refStr = String(inv.ref || "").trim();
      if (refStr.toUpperCase().startsWith("PLACE-INV-")) return false;
      const amt = Math.abs(parseFloat(stripCurrency(inv.amount)) || 0);
      const rech = Math.abs(parseFloat(stripCurrency(inv.ofWhichRechgd)) || 0);
      return Boolean(refStr || amt > 0.005 || rech > 0.005 || inv.sentDate);
    })
    .map((inv) => normInvSig_(inv.amount, inv.ref, inv.sentDate, inv.daysToPay, inv.status))
    .sort();

  if (existingSigs.length !== submittedSigs.length) return true;
  for (let i = 0; i < existingSigs.length; i++) {
    if (existingSigs[i] !== submittedSigs[i]) return true;
  }
  return false;
}

export async function updateJobFieldDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  tabName,
  targetCol,
  targetRow,
  jobUuid = null,
  rowOffset: explicitRowOffset = null,
  safeValue,
  endClientName = "",
  jobName = "",
  confirmFormulaOverride = false,
  isSysAdmin = false,
  canOverrideCrm = false,
  crmOverride = false,
  crmOverrideNote = "",
  userEmail = "",
  userRole = "",
  skipRecordFieldOverride = false,
  sessionUser = null,
  sourceOrigin = "pma",
  bookingOptions = null,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const colIdx0 = colLetterToNum(targetCol) - 1;
  if ((!targetRow && !jobUuid) || isProtectedJobFieldColDirect_(tabName, colIdx0)) return { handled: false };

  const tabType = tabName === "Pipeline" ? "pipeline" : "confirmed";
  const supabase = getSupabaseAdmin();
  const job = await resolveJobByUuidOrRowDirect_({ sbCtx, supabase, tabName, jobUuid, rowNum: targetRow });
  if (!job?.id) return { handled: false };

  let crmOverrideUsed = false;
  const allowOverride = Boolean(canOverrideCrm || isSysAdmin);
  const crmLock = await resolveCrmSyncLockStateDirect_(sbCtx, tabName, job);
  const singleColFieldKey = resolveCrmFieldKeyForCol(tabName, targetCol);
  if (isColumnLockedByCrm_(crmLock, tabName, targetCol)) {
    if (allowOverride && crmOverride) {
      crmOverrideUsed = true;
    } else {
      const crmLabel = getCrmDisplayName(crmLock.crmTool);
      return {
        handled: true,
        statusCode: allowOverride ? 400 : 403,
        success: false,
        ...(allowOverride ? { requiresCrmOverride: true } : {}),
        error: allowOverride
          ? `This field is synced with ${crmLabel}. Unlock the job to override and save changes.`
          : `This field is synced with ${crmLabel} and cannot be edited here.`,
      };
    }
  }

  const parentRow = parseValidSheetRow_(job.sheet_row_num);
  const parsedExplicitOff =
    explicitRowOffset !== null && explicitRowOffset !== undefined && Number.isInteger(Number(explicitRowOffset))
      ? Number(explicitRowOffset)
      : null;
  const rowOffset =
    parsedExplicitOff !== null && parsedExplicitOff >= 0
      ? parsedExplicitOff
      : parentRow !== null && targetRow
        ? Number(targetRow) - parentRow
        : !targetRow && jobUuid
          ? 0
          : parentRow === null && Number(job.sheet_child_row_count || 0) === 0
            ? 0
            : -1;
  if (rowOffset < 0 || rowOffset > Math.max(0, Number(job.sheet_child_row_count) || 0)) {
    return { handled: false };
  }

  const extLinks = job.extra_fields?._externalLinks || null;
  if (rowOffset === 0 && extLinks) {
    if (extLinks.revenue && (targetCol === "AG" || targetCol === "I")) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: "Revenue is synced with an external link. Update or remove the link to edit it manually.",
      };
    }
    if (extLinks.directCosts && (targetCol === "AH" || targetCol === "K")) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: "Direct costs is synced with an external link. Update or remove the link to edit it manually.",
      };
    }
    if (
      targetCol === "AE" &&
      String(safeValue || "").trim().toLowerCase().startsWith("[split]") &&
      (extLinks.revenue || extLinks.directCosts)
    ) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: "Remove external revenue or direct cost links before enabling an uneven revenue split.",
      };
    }
  }

  if (rowOffset === 0 && targetCol === "AE" && String(safeValue || "").trim().toLowerCase().startsWith("[split]")) {
    const tkiSplit = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
    if (String(tkiSplit?.uneven_split || "").trim().toLowerCase() !== "yes") {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: "Uneven revenue splits are not enabled for this client.",
      };
    }
  }

  const isJobCostingCtx = Boolean(job?.is_job_costing || sbCtx?.metadata?.jobCosting);
  const tkiForJcField = isJobCostingCtx
    ? await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null)
    : null;
  const commissionsEnabledField = Boolean(tkiForJcField?.key_info_extra?.commissions?.enabled);
  const { conflicts: formulaConflicts, overridesToRecord } = detectJobFormulaConflicts_({
    job,
    tabName,
    updates: [
      {
        colLetters: targetCol,
        rowOffset,
        rowNum: targetRow,
        value: safeValue,
      },
    ],
    isJobCosting: isJobCostingCtx,
  });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return buildFormulaOverrideWarningResponse({
      conflicts: formulaConflicts,
      isSysAdmin: Boolean(isSysAdmin),
    });
  }
  const hasFormulaOverridesToAdd = Boolean(confirmFormulaOverride && Object.keys(overridesToRecord).length > 0);

  // Validate date order directly on parent/child dates
  const isFormulaDateStr_ = (v) => typeof v === "string" && v.trim().startsWith("=");
  const isRetainerForDate = String(job.job_type || job.raw_scalars?.["35"] || "").trim().toLowerCase().includes("retainer");
  if (["AL", "AM", "F", "G"].includes(targetCol) && !isFormulaDateStr_(safeValue) && rowOffset === 0) {
    const existingStart = String(
      (job.raw_scalars?.["37"] ?? "") !== "" ? job.raw_scalars["37"] : (job.start_date || job.jc_start_date || "")
    ).trim();
    const existingEnd = String(
      (job.raw_scalars?.["38"] ?? "") !== "" ? job.raw_scalars["38"] : (job.end_date || job.jc_end_date || "")
    ).trim();
    const effStart = targetCol === "AL" || targetCol === "F" ? safeValue : existingStart;
    const effEnd = targetCol === "AM" || targetCol === "G" ? safeValue : existingEnd;
    if (!isFormulaDateStr_(effStart) && !isFormulaDateStr_(effEnd)) {
      const dateCheck = validateDateRange(effStart, effEnd, {
        allowNoEndDate: isRetainerForDate && isNoEndDateSentinel(effEnd),
        requireStart: false,
        requireEnd: false,
      });
      if (!dateCheck.valid) {
        return {
          handled: true,
          statusCode: 400,
          success: false,
          error: dateCheck.error || "End date cannot be earlier than start date.",
        };
      }
    }
  }

  // Fast scalar path for simple metadata fields (formulas route through full path for in-memory evaluation)
  const isSafeValueFormula =
    typeof safeValue === "string" && !safeValue.startsWith("'") && safeValue.trim().startsWith("=");
  const colDef = !isSafeValueFormula ? SIMPLE_JOB_SCALAR_COLS.get(targetCol) : null;
  if (colDef) {
    const applied = applySimpleJobScalarField_({
      job,
      tabName,
      colLetters: targetCol,
      colIdx: colDef.colIdx,
      safeValue,
      rowOffset,
    });
    if (!applied.canApply) return { handled: false };

    if (rowOffset === 0 && ["A", "B", "AI"].includes(targetCol) && (Number(job.sheet_child_row_count) || 0) > 0) {
      const nextExtra = { ...(applied.patch.extra_fields || {}) };
      const nextForms = { ...(applied.patch.custom_formulas || {}) };
      const cIdx = colDef.colIdx;
      for (let off = 1; off <= Number(job.sheet_child_row_count); off++) {
        delete nextForms[`${off}:${cIdx}`];
        delete nextForms[`fg:${off}:${cIdx}`];
        if (applied.storedVal === "") delete nextExtra[`${off}:${cIdx}`];
        else nextExtra[`${off}:${cIdx}`] = applied.storedVal;
      }
      applied.patch.extra_fields = nextExtra;
      applied.patch.custom_formulas = nextForms;
    }

    const jobSplit = splitEntityFormulasAndNotes({
      entityType: "job",
      record: { ...job, ...applied.patch },
      tabName,
    });
    applied.patch.field_formulas = jobSplit.fieldFormulas;
    applied.patch.field_notes = jobSplit.fieldNotes;
    if (hasFormulaOverridesToAdd) {
      applied.patch.extra_fields = mergePreservedJobExtraFields_(job.extra_fields, applied.patch.extra_fields, {
        formulaOverridesToAdd: overridesToRecord,
      });
    }

    const { error } = await supabase
      .from("pulse_jobs")
      .update(applied.patch)
      .eq("id", job.id)
      .eq("client_id", sbCtx.clientId);
    if (error) throw new Error(`Failed updating job field ${targetCol}: ${error.message}`);

    if (rowOffset === 0 && (targetCol === "A" || targetCol === "B" || targetCol === "AI" || targetCol === "C" || targetCol === "E" || targetCol === "AK")) {
      await syncRetainerPeriodMetadataOnParentEdit_(supabase, sbCtx, job.id, applied.patch);
      await syncRetainerSeriesOnParentEdit_(supabase, sbCtx, job, applied.patch);
      if (targetCol === "A" || targetCol === "B" || targetCol === "C") {
        const nextClient = applied.patch.customer_name ?? job.customer_name ?? "";
        const nextJobName = applied.patch.job_name ?? job.job_name ?? "";
        const nextCode = applied.patch.project_code ?? job.project_code ?? "";
        const oldKey = buildJobNoteKey({ client: job.customer_name || "", jobName: job.job_name || "", projectCode: job.project_code || "", rowNumber: parentRow ?? 2 });
        const newKey = buildJobNoteKey({ client: nextClient, jobName: nextJobName, projectCode: nextCode, rowNumber: parentRow ?? 2 });
        await relinkNotesForJobChange({
          clientName: sbCtx.clientName,
          oldJobKey: oldKey,
          newJobKey: newKey,
          newJobLabel: buildJobNoteLabel({ client: nextClient, jobName: nextJobName }),
        }).catch((err) => {
          console.warn("[relationalWorkspaceJobsCoreService] relinkNotesForJobChange warning:", err?.message || err);
        });
      }
    } else if (rowOffset > 0) {
      await syncRetainerPeriodChildEdits_(supabase, sbCtx, job.id, [
        { rowOffset, colIdx: colDef.colIdx, storedVal: applied.storedVal },
      ]);
    }

    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName, jobId: job.id, repackSlots: false });
    await commitDirectRelationalProjectionToEngine_(sbCtx, [tabName], { deferComparisonRecompute: true });
    if (crmOverrideUsed && !skipRecordFieldOverride && sbCtx.clientId && singleColFieldKey !== "other") {
      await recordCrmFieldOverrides({
        clientId: sbCtx.clientId,
        clientName: sbCtx.clientName,
        job,
        tabName,
        fieldValues: { [singleColFieldKey]: safeValue },
        crmTool: crmLock.crmTool,
        userEmail,
        userRole,
        note: crmOverrideNote,
        supabase,
      }).catch(() => {});
    }
    return {
      handled: true,
      success: true,
      backgroundProvisioning: false,
      invoiceSlotUpdates: [],
      expenseSlotUpdates: [],
      resolvedClient: sbCtx.clientName,
      resolvedEndClient: applied.patch.customer_name ?? job.customer_name ?? "",
      resolvedJobName: applied.patch.job_name ?? job.job_name ?? "",
      normalizedVal: safeValue,
      ...(crmOverrideUsed ? { crmOverrideUsed: true } : {}),
    };
  }

  // Provisioning Confirmed Fixed Retainer on Type -> "Retainer"
  const isProvisioningRetainer =
    tabName === "Confirmed" && rowOffset === 0 && targetCol === "AJ" && String(safeValue || "").trim().toLowerCase() === "retainer";
  if (isProvisioningRetainer) {
    const reconcAj = await executePureJobMutationDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job,
      normalizeKind: null,
      repackSlots: false,
      skipCommit: Boolean(!parseVariableRetainerTag(job.uneven_split || job.raw_scalars?.["30"])),
      mutateEntitiesFn: async ({ job: stateJob, isJobCosting }) => {
        applyPureEntityFormulaAwareValue_({
          entityKind: "job",
          entity: stateJob,
          fieldName: "job_type",
          coordKey: "35",
          rawInput: safeValue,
          parsedValue: safeValue,
          tabName: "Confirmed",
          isJobCosting,
          parentRow1: parseValidSheetRow_(stateJob.sheet_row_num) ?? 2,
        });
        return {
          ...(hasFormulaOverridesToAdd ? { formulaOverridesToAdd: overridesToRecord } : {}),
        };
      },
    });
    if (!parseVariableRetainerTag(job.uneven_split || job.raw_scalars?.["30"])) {
      const retSvc = await import("./relationalRetainersService.js");
      const provRes = await retSvc.provisionRetainerChildRowsDirect({
        clientSheetId: sbCtx.clientSheetId || clientSheetId,
        masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
        clientName: sbCtx.clientName,
        jobUuid: job.id,
        parentRowNum: reconcAj.job?.sheet_row_num ?? job.sheet_row_num,
        client: reconcAj.job?.customer_name || job.customer_name || endClientName || "",
        jobName: reconcAj.job?.job_name || job.job_name || jobName || "",
      });
      if (!provRes?.handled || !provRes.success || (provRes.childRowCount || 0) <= 0) {
        await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferComparisonRecompute: true });
      }
      if (provRes?.handled && !provRes.success) {
        return {
          handled: true,
          success: false,
          statusCode: 400,
          error: "Failed provisioning retainer child rows.",
        };
      }
    }
    return {
      handled: true,
      success: true,
      backgroundProvisioning: false,
      invoiceSlotUpdates: [],
      expenseSlotUpdates: [],
      resolvedClient: sbCtx.clientName,
      resolvedEndClient: reconcAj.job?.customer_name || job.customer_name || "",
      resolvedJobName: reconcAj.job?.job_name || job.job_name || "",
      normalizedVal: safeValue,
      ...(crmOverrideUsed ? { crmOverrideUsed: true } : {}),
    };
  }

  // Full path for AG/I, AH/K, R, AL/F, AM/G, AJ, AE, formulas, and all editable JobCosting columns
  const tolerances = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const needsInvoiceAdj =
    (tabName === "Confirmed" || tabName === "Pipeline") &&
    rowOffset === 0 &&
    (["AG", "I", "AL", "AM", "F", "G"].includes(targetCol) || (tabName === "Confirmed" && targetCol === "R"));
  const needsExpenseAdj =
    (tabName === "Confirmed" || tabName === "Pipeline") &&
    rowOffset === 0 &&
    (["AH", "K", "Q", "T", "AL", "AM", "F", "G"].includes(targetCol) ||
      (isJobCostingCtx && ["AG", "I"].includes(targetCol)));
  const normalizeKind =
    needsInvoiceAdj && needsExpenseAdj
      ? "both"
      : needsInvoiceAdj
        ? "invoice"
        : needsExpenseAdj
          ? "expense"
          : null;

  const parseNumField_ = (v) => parseFloat(String(v ?? "").replace(/[£$€,\s]/g, "")) || 0;
  let jobBudgetOrRevenue;
  if (!isJobCostingCtx && (targetCol === "AG" || targetCol === "I")) {
    jobBudgetOrRevenue = isSafeValueFormula ? undefined : parseNumField_(safeValue);
  } else if (!isJobCostingCtx && (targetCol === "AH" || targetCol === "K")) {
    jobBudgetOrRevenue = isSafeValueFormula ? undefined : parseNumField_(safeValue);
  } else if (isJobCostingCtx && (targetCol === "AG" || targetCol === "I")) {
    jobBudgetOrRevenue = isSafeValueFormula
      ? undefined
      : { invoice: parseNumField_(safeValue), expense: undefined };
  } else if (tabName === "Confirmed" && targetCol === "R") {
    jobBudgetOrRevenue = undefined;
  }

  const rowDelta = Number(job.sheet_row_num);
  const effectiveParentRow =
    job.sheet_row_num !== null && job.sheet_row_num !== undefined && Number.isInteger(rowDelta) && rowDelta >= 2
      ? rowDelta
      : null;
  const beforeFieldBooking = await captureConfirmedJobBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, job, tabName });
  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName,
    job,
    normalizeKind,
    jobBudgetOrRevenue,
    tolerances,
    repackSlots: false,
    mutateProjectedGridFn: async ({ writeCell, valuesGrid, formulasGrid }) => {
      const isJobCosting = Boolean(job.is_job_costing) || isJobCostingStyle({ headers: valuesGrid?.[0] || [] });
      const preEditValuesRow = Array.isArray(valuesGrid?.[1]) ? [...valuesGrid[1]] : [];
      const preEditFormulasRow = Array.isArray(formulasGrid?.[1]) ? [...formulasGrid[1]] : [];
      const isBlankNewRow = [32, 33, 37, 38].every((idx) => {
        const fv = preEditFormulasRow[idx];
        const vv = preEditValuesRow[idx];
        return (
          (fv === undefined || fv === null || String(fv).trim() === "") &&
          (vv === undefined || vv === null || String(vv).trim() === "")
        );
      });
      const { writeCol } = resolveEffectiveJobWriteCol_({
        tabName,
        colLetters: targetCol,
        rowOffset,
        job,
        valuesRow: preEditValuesRow,
        formulasRow: preEditFormulasRow,
        isJobCosting,
      });
      let writeVal = writeCol === "AN" || writeCol === "J" ? normalizeLikelihoodInput(safeValue) : safeValue;
      if ((writeCol === "AM" || writeCol === "G") && isRetainerForDate && isNoEndDateSentinel(writeVal)) {
        writeVal = NO_END_DATE_SHEET_VALUE;
      } else if (isJobCosting && writeCol === "T") {
        const rawPct = String(writeVal ?? "").replace(/[%\s]/g, "");
        if (rawPct === "") {
          writeVal = "";
        } else {
          const n = parseFloat(rawPct);
          if (!Number.isNaN(n)) writeVal = n > 1 ? n / 100 : n;
        }
      } else if (isJobCosting && writeCol === "K" && String(writeVal ?? "").trim() === "") {
        writeVal = `=M${2 + rowOffset}*KeyInfo!$D$13`;
      }
      let hadExistingExplicitContractor =
        String(preEditValuesRow[10] ?? "").trim() !== "" &&
        !(typeof preEditFormulasRow[10] === "string" && preEditFormulasRow[10].trim().startsWith("="));
      if (
        isJobCosting &&
        tabName === "Pipeline" &&
        hadExistingExplicitContractor &&
        writeCol === "I" &&
        tkiForJcField &&
        Number(tkiForJcField.standard_charge_out_rate) > 0 &&
        Number(tkiForJcField.contractor_day_rate) > 0
      ) {
        const preRevNum = parseFloat(String(preEditValuesRow[8] ?? "").replace(/[£$€,\s]/g, "")) || 0;
        const preKNum = parseFloat(String(preEditValuesRow[10] ?? "").replace(/[£$€,\s]/g, ""));
        const autoK = (preRevNum / Number(tkiForJcField.standard_charge_out_rate)) * Number(tkiForJcField.contractor_day_rate);
        if (Number.isFinite(preKNum) && (preKNum === 0 || Math.abs(preKNum - autoK) <= 0.05)) {
          hadExistingExplicitContractor = false;
          preEditValuesRow[10] = "";
        }
      }
      const hasExplicitContractorCosts = writeCol === "K"
        ? (String(safeValue || "").trim() !== "" && !isSafeValueFormula)
        : hadExistingExplicitContractor;

      const writeColIdx0 = colLetterToNum(writeCol) - 1;
      const vRowIdx = 1 + rowOffset;
      writeCell(vRowIdx, writeColIdx0, writeVal);
      if (rowOffset === 0 && ["A", "B", "AI"].includes(writeCol) && (Number(job.sheet_child_row_count) || 0) > 0) {
        for (let off = 1; off <= Number(job.sheet_child_row_count); off++) {
          writeCell(1 + off, writeColIdx0, writeVal);
        }
      }

      if (isJobCosting && rowOffset === 0) {
        const writtenColsParent = new Set([writeCol]);
        const jcFormulas = getJobCostingRowFormulasLetterMap(tabName, 2, {
          hasExplicitContractorCosts,
          commissionsEnabled: commissionsEnabledField,
        });
        for (const [fCol, fStr] of Object.entries(jcFormulas)) {
          if (["K", "AH", "M", "N", "O", "AO"].includes(fCol)) {
            const fIdx = colLetterToNum(fCol) - 1;
            if (
              fIdx >= 0 &&
              shouldStampJobCostingFormulaCol_({
                tabName,
                fCol,
                fIdx,
                writtenColsParent,
                valuesRow: preEditValuesRow,
                formulasRow: preEditFormulasRow,
                isBlankNewRow,
              })
            ) {
              writeCell(1, fIdx, fStr);
            }
          }
        }
      }
      return {
        ...(hasFormulaOverridesToAdd ? { formulaOverridesToAdd: overridesToRecord } : {}),
        ...(writeCol === "K" && rowOffset === 0 ? { explicitColKWritten: true } : {}),
      };
    },
  });

  const respParentRow =
    reconcRes.job?.sheet_row_num !== null && reconcRes.job?.sheet_row_num !== undefined && Number(reconcRes.job.sheet_row_num) >= 2
      ? Number(reconcRes.job.sheet_row_num)
      : (effectiveParentRow ?? 2);
  if (rowOffset === 0 && (targetCol === "A" || targetCol === "B" || targetCol === "C")) {
    const nextClient = reconcRes.job?.customer_name || job.customer_name || "";
    const nextJobName = reconcRes.job?.job_name || job.job_name || "";
    const nextCode = reconcRes.job?.project_code || job.project_code || "";
    const oldKey = buildJobNoteKey({ client: job.customer_name || "", jobName: job.job_name || "", projectCode: job.project_code || "", rowNumber: parentRow ?? respParentRow });
    const newKey = buildJobNoteKey({ client: nextClient, jobName: nextJobName, projectCode: nextCode, rowNumber: respParentRow });
    await relinkNotesForJobChange({
      clientName: sbCtx.clientName,
      oldJobKey: oldKey,
      newJobKey: newKey,
      newJobLabel: buildJobNoteLabel({ client: nextClient, jobName: nextJobName }),
    }).catch((err) => {
      console.warn("[relationalWorkspaceJobsCoreService] relinkNotesForJobChange warning:", err?.message || err);
    });
  }
  const invNorm = reconcRes.normRes?.byKind?.invoice
    ? remapNormResForResponse_(reconcRes.normRes.byKind.invoice, respParentRow, 2)
    : null;
  const expNorm = reconcRes.normRes?.byKind?.expense
    ? remapNormResForResponse_(reconcRes.normRes.byKind.expense, respParentRow, 2)
    : null;
  await reconcileConfirmedJobBookingsAfterSafe({ supabase, sbCtx, jobId: reconcRes.job?.id || job.id, captured: beforeFieldBooking, sessionUser, sourceOrigin, bookingOptions });

  if (crmOverrideUsed && !skipRecordFieldOverride && sbCtx.clientId && singleColFieldKey !== "other") {
    await recordCrmFieldOverrides({
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
      job: reconcRes.job || job,
      tabName,
      fieldValues: { [singleColFieldKey]: safeValue },
      crmTool: crmLock.crmTool,
      userEmail,
      userRole,
      note: crmOverrideNote,
      supabase,
    }).catch(() => {});
  }

  return {
    handled: true,
    success: true,
    backgroundProvisioning: false,
    invoiceSlotUpdates: invNorm?.placeholderAdjustment?.slotUpdates || [],
    expenseSlotUpdates: expNorm?.placeholderAdjustment?.slotUpdates || [],
    resolvedClient: sbCtx.clientName,
    resolvedEndClient: reconcRes.job?.customer_name || job.customer_name || "",
    resolvedJobName: reconcRes.job?.job_name || job.job_name || "",
    normalizedVal: safeValue,
    didInvalidateCache: true,
    ...(crmOverrideUsed ? { crmOverrideUsed: true } : {}),
  };
}

export async function updateJobFieldsDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  tabName,
  rowNum = null,
  jobUuid = null,
  normalizedUpdates = [],
  hasInvoices = false,
  invoices = [],
  isRetainer = undefined,
  endClientName = "",
  jobName = "",
  isSysAdmin = false,
  canOverrideCrm = false,
  confirmFormulaOverride = false,
  crmOverride = false,
  crmOverrideNote = "",
  userEmail = "",
  userRole = "",
  skipRecordFieldOverride = false,
  matchContractorToBills = undefined,
  sessionUser = null,
  sourceOrigin = "pma",
  bookingOptions = null,
}) {
  if (!hasInvoices && typeof matchContractorToBills !== "boolean" && (!Array.isArray(normalizedUpdates) || normalizedUpdates.length === 0)) {
    return { handled: false };
  }
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  if (hasInvoices && (!Array.isArray(invoices) || invoices.length > 500)) {
    return {
      handled: true,
      statusCode: 400,
      success: false,
      error: "Batch invoice update exceeds maximum of 500 invoices.",
    };
  }

  for (const u of normalizedUpdates) {
    const colIdx0 = colLetterToNum(u?._coord?.colLetters || "") - 1;
    if (!u?._coord?.colLetters || isProtectedJobFieldColDirect_(tabName, colIdx0)) {
      return { handled: false };
    }
  }

  const targetRowLookup = rowNum || normalizedUpdates[0]?._coord?.rowNum;
  const supabase = getSupabaseAdmin();
  const job = await resolveJobByUuidOrRowDirect_({
    sbCtx,
    supabase,
    tabName,
    jobUuid,
    rowNum: targetRowLookup,
  });
  if (!job?.id) return { handled: false };

  // Align relative row offsets if caller row shifted since UI loaded
  let workingUpdates = normalizedUpdates.map((u) => ({
    ...u,
    _coord: { ...u._coord },
  }));
  const realParentRow = parseValidSheetRow_(job.sheet_row_num);
  if (realParentRow !== null && targetRowLookup && Number(targetRowLookup) !== realParentRow && jobUuid) {
    const shiftDelta = realParentRow - Number(targetRowLookup);
    for (const u of workingUpdates) {
      u._coord.rowNum += shiftDelta;
      u._coord.cellRef = `${u._coord.colLetters}${u._coord.rowNum}`;
    }
  }

  const extLinksBatch = job.extra_fields?._externalLinks || null;
  if (extLinksBatch) {
    if (extLinksBatch.revenue && workingUpdates.some((u) => ["AG", "I"].includes(u?._coord?.colLetters))) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: "Revenue is synced with an external link. Update or remove the link to edit it manually.",
      };
    }
    if (extLinksBatch.directCosts && workingUpdates.some((u) => ["AH", "K"].includes(u?._coord?.colLetters))) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: "Direct costs is synced with an external link. Update or remove the link to edit it manually.",
      };
    }
    if (
      workingUpdates.some((u) => u?._coord?.colLetters === "AE" && String(u.value || "").trim().toLowerCase().startsWith("[split]")) &&
      (extLinksBatch.revenue || extLinksBatch.directCosts)
    ) {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: "Remove external revenue or direct cost links before enabling an uneven revenue split.",
      };
    }
  }
  if (workingUpdates.some((u) => u?._coord?.colLetters === "AE" && String(u.value || "").trim().toLowerCase().startsWith("[split]"))) {
    const tkiSplitBatch = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
    if (String(tkiSplitBatch?.uneven_split || "").trim().toLowerCase() !== "yes") {
      return {
        handled: true,
        statusCode: 400,
        success: false,
        error: "Uneven revenue splits are not enabled for this client.",
      };
    }
  }

  let crmOverrideUsed = false;
  const allowBatchCrmOverride = Boolean(canOverrideCrm || isSysAdmin);
  const crmLock = await resolveCrmSyncLockStateDirect_(sbCtx, tabName, job);
  if (crmLock.isCrmSynced) {
    const touchesLockedCol = workingUpdates.some(
      (u) => isColumnLockedByCrm_(crmLock, tabName, u?._coord?.colLetters)
    );
    let touchesLockedInvoices = false;
    if (!touchesLockedCol && hasInvoices && crmLock.lockedFields?.revenue !== false) {
      if (tabName !== "Confirmed") {
        touchesLockedInvoices = true;
      } else {
        const { data: existingInvs } = await fetchAllPagedRows(() =>
          supabase
            .from("pulse_job_invoices")
            .select("invoice_ref, amount, of_which_recharged, send_date, days_to_pay, status")
            .eq("client_id", sbCtx.clientId)
            .eq("job_id", job.id)
            .order("slot_order", { ascending: true })
        ).catch(() => ({ data: [] }));
        touchesLockedInvoices = hasLockedInvoiceChangesForCrmDirect_(existingInvs || [], invoices);
      }
    }
    if (touchesLockedCol || touchesLockedInvoices) {
      if (allowBatchCrmOverride && crmOverride) {
        crmOverrideUsed = true;
      } else {
        const crmLabel = getCrmDisplayName(crmLock.crmTool);
        return {
          handled: true,
          statusCode: allowBatchCrmOverride ? 400 : 403,
          success: false,
          ...(allowBatchCrmOverride ? { requiresCrmOverride: true } : {}),
          error: allowBatchCrmOverride
            ? `This job is synced with ${crmLabel}. Unlock the job to override and save changes.`
            : `This job is synced with ${crmLabel} and cannot be edited here.`,
        };
      }
    }
  }

  const findUpdateByCol_ = (cols) => workingUpdates.find((u) => cols.includes(u._coord.colLetters));
  const typeUpdate = findUpdateByCol_(["AJ"]);
  const revUpdate = findUpdateByCol_(["AG", "I"]);
  const rechUpdate = tabName === "Confirmed" ? findUpdateByCol_(["R"]) : null;
  const costUpdate = findUpdateByCol_(["AH", "K"]);
  let startDateUpdate = findUpdateByCol_(["AL", "F"]);
  let endDateUpdate = findUpdateByCol_(["AM", "G"]);
  let dateUpdate = startDateUpdate || endDateUpdate;

  let isRetainerJob = false;
  if (tabName === "Confirmed") {
    if (isRetainer !== undefined) isRetainerJob = Boolean(isRetainer);
    else if (typeUpdate) isRetainerJob = String(typeUpdate.value || "").trim().toLowerCase() === "retainer";
    else isRetainerJob = String(job.job_type || job.raw_scalars?.["35"] || "").trim().toLowerCase().includes("retainer");
  }

  const isVarRetainerRow = Boolean(parseVariableRetainerTag(job.uneven_split || job.raw_scalars?.["30"]));
  const isFixedRetainerJob = isRetainerJob && !isVarRetainerRow;
  const isChangingToRetainer =
    tabName === "Confirmed" &&
    typeUpdate &&
    String(typeUpdate.value || "").trim().toLowerCase() === "retainer" &&
    !isVarRetainerRow;
  const isExistingRetainer = isFixedRetainerJob && !isChangingToRetainer;
  const isSettingRetainer =
    workingUpdates.some((u) => u._coord.colLetters === "AJ" && String(u.value || "").trim().toLowerCase() === "retainer") &&
    !isVarRetainerRow;

  // Date no-op stripping & start/end order validation (verbatim handleUpdateJobFields)
  if (startDateUpdate || endDateUpdate) {
    const isFormulaDateStr_ = (v) => typeof v === "string" && v.trim().startsWith("=");
    const existingStart = String(
      (job.raw_scalars?.["37"] ?? "") !== "" ? job.raw_scalars["37"] : (job.start_date || job.jc_start_date || "")
    ).trim();
    const existingEnd = String(
      (job.raw_scalars?.["38"] ?? "") !== "" ? job.raw_scalars["38"] : (job.end_date || job.jc_end_date || "")
    ).trim();

    if (startDateUpdate && !isFormulaDateStr_(startDateUpdate.value) && !isFormulaDateStr_(existingStart)) {
      const dNewStart = parseSheetDate(startDateUpdate.value);
      const dOldStart = parseSheetDate(existingStart);
      if (dNewStart && dOldStart && dNewStart.getTime() === dOldStart.getTime()) {
        workingUpdates = workingUpdates.filter((u) => u !== startDateUpdate);
        startDateUpdate = null;
      }
    }
    if (endDateUpdate && !isFormulaDateStr_(endDateUpdate.value) && !isFormulaDateStr_(existingEnd)) {
      const nextNoEnd = isNoEndDateSentinel(endDateUpdate.value);
      const prevNoEnd = isNoEndDateSentinel(existingEnd);
      const dNewEnd = nextNoEnd ? null : parseSheetDate(endDateUpdate.value);
      const dOldEnd = prevNoEnd ? null : parseSheetDate(existingEnd);
      if ((nextNoEnd && prevNoEnd) || (!nextNoEnd && !prevNoEnd && dNewEnd && dOldEnd && dNewEnd.getTime() === dOldEnd.getTime())) {
        workingUpdates = workingUpdates.filter((u) => u !== endDateUpdate);
        endDateUpdate = null;
      }
    }
    dateUpdate = startDateUpdate || endDateUpdate;
    if (workingUpdates.length === 0 && !hasInvoices) {
      return {
        handled: true,
        success: true,
        noOp: true,
        invoiceSlotUpdates: [],
        expenseSlotUpdates: [],
        trimmed: 0,
        grown: 0,
        trimmedRowNums: [],
        addedChildRows: [],
        shiftedExistingRows: false,
        isRetainer: isRetainerJob,
        resolvedClient: sbCtx.clientName,
        effectiveClient: job.customer_name || endClientName || "",
        effectiveJobName: job.job_name || jobName || "",
      };
    }

    const effStart = startDateUpdate ? startDateUpdate.value : existingStart;
    const effEnd = endDateUpdate ? endDateUpdate.value : existingEnd;
    const isRetainerForDate =
      isRetainerJob || String(typeUpdate?.value || job.job_type || "").trim().toLowerCase().includes("retainer");
    if (!isFormulaDateStr_(effStart) && !isFormulaDateStr_(effEnd)) {
      const dateCheck = validateDateRange(effStart, effEnd, {
        allowNoEndDate: isRetainerForDate && isNoEndDateSentinel(effEnd),
        requireStart: false,
        requireEnd: false,
      });
      if (!dateCheck.valid) {
        return {
          handled: true,
          statusCode: 400,
          success: false,
          error: dateCheck.error || "End date cannot be earlier than start date.",
        };
      }
    }
  }

  const clientUpdate = findUpdateByCol_(["A"]);
  const jobNameUpdate = findUpdateByCol_(["B"]);
  const effectiveClient = clientUpdate ? String(clientUpdate.value || "") : (job.customer_name || endClientName || "");
  const effectiveJobName = jobNameUpdate ? String(jobNameUpdate.value || "") : (job.job_name || jobName || "");

  const isRetainerStructuralOp =
    (tabName === "Confirmed" || tabName === "Pipeline") &&
    (isChangingToRetainer || (isExistingRetainer && (startDateUpdate || endDateUpdate)));

  const isJobCostingCtx = Boolean(job?.is_job_costing || sbCtx?.metadata?.jobCosting);
  const tkiForJcBatch = isJobCostingCtx
    ? await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null)
    : null;
  const commissionsEnabledBatch = Boolean(tkiForJcBatch?.key_info_extra?.commissions?.enabled);
  const childCountForConflict = Math.max(0, Number(job.sheet_child_row_count) || 0);
  const conflictCandidates = workingUpdates.map((u) => {
    const uRowNum = u?._coord?.rowNum;
    const rowOffset = Number.isInteger(u?._coord?.rowOffset)
      ? u._coord.rowOffset
      : realParentRow !== null && uRowNum
        ? Number(uRowNum) - realParentRow
        : !uRowNum || childCountForConflict === 0
          ? 0
          : -1;
    return {
      colLetters: u?._coord?.colLetters,
      rowOffset,
      rowNum: uRowNum ?? (realParentRow !== null && rowOffset >= 0 ? realParentRow + rowOffset : null),
      value: u?.value,
      fieldName: u?.fieldName,
    };
  });
  const { conflicts: formulaConflicts, overridesToRecord } = detectJobFormulaConflicts_({
    job,
    tabName,
    updates: conflictCandidates,
    isJobCosting: isJobCostingCtx,
  });
  if (formulaConflicts.length > 0 && !confirmFormulaOverride) {
    return buildFormulaOverrideWarningResponse({
      conflicts: formulaConflicts,
      isSysAdmin: Boolean(isSysAdmin),
    });
  }
  const hasFormulaOverridesToAdd = Boolean(confirmFormulaOverride && Object.keys(overridesToRecord).length > 0);

  // Fast pure scalar path (when no invoices, no retainer structural op, no formula writes, and all columns are simple scalars)
  const isPureSimpleScalars =
    !hasInvoices &&
    !isRetainerStructuralOp &&
    typeof matchContractorToBills !== "boolean" &&
    workingUpdates.every((u) => {
      const colL = u?._coord?.colLetters;
      const v = u?.value;
      const isF = typeof v === "string" && !v.startsWith("'") && v.trim().startsWith("=");
      return !isF && SIMPLE_JOB_SCALAR_COLS.has(colL);
    });

  if (isPureSimpleScalars) {
    let mutableJob = {
      ...job,
      raw_scalars: job.raw_scalars && typeof job.raw_scalars === "object" ? { ...job.raw_scalars } : {},
      extra_fields: job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {},
      custom_formulas: job.custom_formulas && typeof job.custom_formulas === "object" ? { ...job.custom_formulas } : {},
    };
    let mergedPatch = {};
    const mutParentRow = parseValidSheetRow_(mutableJob.sheet_row_num);
    const resolveFastRowOffset_ = (u) =>
      Number.isInteger(u?._coord?.rowOffset)
        ? u._coord.rowOffset
        : mutParentRow !== null && u._coord.rowNum
          ? Number(u._coord.rowNum) - mutParentRow
          : !u._coord.rowNum || Number(mutableJob.sheet_child_row_count || 0) === 0
            ? 0
            : -1;
    const explicitChildColsFast = new Set(
      workingUpdates
        .filter((u) => resolveFastRowOffset_(u) > 0 && u?._coord?.colLetters)
        .map((u) => u._coord.colLetters)
    );
    const childCellEditsFast = [];
    for (const u of workingUpdates) {
      const rowOffset = resolveFastRowOffset_(u);
      if (rowOffset < 0 || rowOffset > Math.max(0, Number(mutableJob.sheet_child_row_count) || 0)) {
        return { handled: false };
      }
      const colDef = SIMPLE_JOB_SCALAR_COLS.get(u._coord.colLetters);
      const applied = applySimpleJobScalarField_({
        job: mutableJob,
        tabName,
        colLetters: u._coord.colLetters,
        colIdx: colDef.colIdx,
        safeValue: sanitizeFormulaInput(u.value),
        rowOffset,
      });
      if (!applied.canApply) return { handled: false };
      if (rowOffset > 0) {
        childCellEditsFast.push({ rowOffset, colIdx: colDef.colIdx, storedVal: applied.storedVal });
      }
      if (
        rowOffset === 0 &&
        ["A", "B", "AI"].includes(u._coord.colLetters) &&
        !explicitChildColsFast.has(u._coord.colLetters) &&
        (Number(mutableJob.sheet_child_row_count) || 0) > 0
      ) {
        const nextExtra = { ...(applied.patch.extra_fields || {}) };
        const nextForms = { ...(applied.patch.custom_formulas || {}) };
        const cIdx = colDef.colIdx;
        for (let off = 1; off <= Number(mutableJob.sheet_child_row_count); off++) {
          delete nextForms[`${off}:${cIdx}`];
          delete nextForms[`fg:${off}:${cIdx}`];
          if (applied.storedVal === "") delete nextExtra[`${off}:${cIdx}`];
          else nextExtra[`${off}:${cIdx}`] = applied.storedVal;
        }
        applied.patch.extra_fields = nextExtra;
        applied.patch.custom_formulas = nextForms;
      }
      mutableJob = { ...mutableJob, ...applied.patch };
      mergedPatch = { ...mergedPatch, ...applied.patch };
    }

    const jobSplit = splitEntityFormulasAndNotes({
      entityType: "job",
      record: { ...mutableJob, ...mergedPatch },
      tabName,
    });
    mergedPatch.field_formulas = jobSplit.fieldFormulas;
    mergedPatch.field_notes = jobSplit.fieldNotes;
    if (hasFormulaOverridesToAdd) {
      mergedPatch.extra_fields = mergePreservedJobExtraFields_(mutableJob.extra_fields, mergedPatch.extra_fields, {
        formulaOverridesToAdd: overridesToRecord,
      });
    }

    const { error } = await supabase
      .from("pulse_jobs")
      .update(mergedPatch)
      .eq("id", job.id)
      .eq("client_id", sbCtx.clientId);
    if (error) throw new Error(`Failed updating job fields directly: ${error.message}`);

    /** @type {Record<string, any>} */
    const parentOnlyPeriodPatch = { ...mergedPatch };
    if (explicitChildColsFast.has("A")) delete parentOnlyPeriodPatch.customer_name;
    if (explicitChildColsFast.has("B")) delete parentOnlyPeriodPatch.job_name;
    if (explicitChildColsFast.has("AI")) delete parentOnlyPeriodPatch.vat_applicable;
    await syncRetainerPeriodMetadataOnParentEdit_(supabase, sbCtx, job.id, parentOnlyPeriodPatch);
    await syncRetainerPeriodChildEdits_(supabase, sbCtx, job.id, childCellEditsFast);
    await syncRetainerSeriesOnParentEdit_(supabase, sbCtx, job, mergedPatch);
    if (
      Object.prototype.hasOwnProperty.call(mergedPatch, "customer_name") ||
      Object.prototype.hasOwnProperty.call(mergedPatch, "job_name") ||
      Object.prototype.hasOwnProperty.call(mergedPatch, "project_code")
    ) {
      const nextClient = mergedPatch.customer_name ?? mutableJob.customer_name ?? "";
      const nextJobName = mergedPatch.job_name ?? mutableJob.job_name ?? "";
      const nextCode = mergedPatch.project_code ?? mutableJob.project_code ?? "";
      const oldKey = buildJobNoteKey({ client: job.customer_name || "", jobName: job.job_name || "", projectCode: job.project_code || "", rowNumber: realParentRow ?? 2 });
      const newKey = buildJobNoteKey({ client: nextClient, jobName: nextJobName, projectCode: nextCode, rowNumber: realParentRow ?? 2 });
      await relinkNotesForJobChange({
        clientName: sbCtx.clientName,
        oldJobKey: oldKey,
        newJobKey: newKey,
        newJobLabel: buildJobNoteLabel({ client: nextClient, jobName: nextJobName }),
      }).catch((err) => {
        console.warn("[relationalWorkspaceJobsCoreService] relinkNotesForJobChange warning:", err?.message || err);
      });
    }
    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName, jobId: job.id, repackSlots: false });
    await commitDirectRelationalProjectionToEngine_(sbCtx, [tabName], { deferComparisonRecompute: true });
    return {
      handled: true,
      success: true,
      invoiceSlotUpdates: [],
      expenseSlotUpdates: [],
      trimmed: 0,
      grown: 0,
      trimmedRowNums: [],
      addedChildRows: [],
      shiftedExistingRows: false,
      isRetainer: isRetainerJob,
      resolvedClient: sbCtx.clientName,
      effectiveClient: mutableJob.customer_name || "",
      effectiveJobName: mutableJob.job_name || "",
      ...(crmOverrideUsed ? { crmOverrideUsed: true } : {}),
    };
  }

  // Exclude start/end date writes on existing fixed retainer before calling structural retainer handler
  const initialUpdates = workingUpdates.filter((u) => {
    const colUp = u._coord.colLetters;
    if (isExistingRetainer) {
      if (startDateUpdate && (colUp === "AL" || colUp === "AM" || colUp === "F" || colUp === "G")) return false;
      if (endDateUpdate && (colUp === "AM" || colUp === "G")) return false;
    }
    return true;
  });

  const tolerances = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);

  // Apply non-invoice updates onto projected job grid
  const applyInitialUpdatesOnGrid_ = (writeCell, valuesGrid, formulasGrid) => {
    const isJobCosting = Boolean(job.is_job_costing) || isJobCostingStyle({ headers: valuesGrid?.[0] || [] });
    const preEditValuesRow = Array.isArray(valuesGrid?.[1]) ? [...valuesGrid[1]] : [];
    const preEditFormulasRow = Array.isArray(formulasGrid?.[1]) ? [...formulasGrid[1]] : [];
    const isBlankNewRow = [32, 33, 37, 38].every((idx) => {
      const fv = preEditFormulasRow[idx];
      const vv = preEditValuesRow[idx];
      return (
        (fv === undefined || fv === null || String(fv).trim() === "") &&
        (vv === undefined || vv === null || String(vv).trim() === "")
      );
    });
    const touchedAnyParentMeta = { a: false, b: false, ai: false, k: false };
    const writtenColsParent = new Set();
    const childCount = Math.max(0, Number(job.sheet_child_row_count) || 0);
    const explicitChildColsOnGrid = new Set(
      initialUpdates
        .filter((u) => {
          const rOff = Number.isInteger(u?._coord?.rowOffset)
            ? u._coord.rowOffset
            : realParentRow !== null && u?._coord?.rowNum
              ? Number(u._coord.rowNum) - realParentRow
              : 0;
          return rOff > 0 && u?._coord?.colLetters;
        })
        .map((u) => u._coord.colLetters)
    );
    let hadExistingExplicitContractor =
      String(preEditValuesRow[10] ?? "").trim() !== "" &&
      !(typeof preEditFormulasRow[10] === "string" && preEditFormulasRow[10].trim().startsWith("="));

    for (const u of initialUpdates) {
      const colUp = u._coord.colLetters;
      const uRowNum = u._coord.rowNum;
      const rowOff = Number.isInteger(u?._coord?.rowOffset)
        ? u._coord.rowOffset
        : realParentRow !== null && uRowNum
          ? Number(uRowNum) - realParentRow
          : !uRowNum || childCount === 0
            ? 0
            : -1;
      if (rowOff < 0 || rowOff > childCount) {
        throw new Error(`Update row ${uRowNum} out of job range`);
      }
      let v = u.value;
      if ((colUp === "AM" || colUp === "G") && (isNoEndDateSentinel(v) || (isSettingRetainer && !String(v || "").trim()))) {
        v = NO_END_DATE_SHEET_VALUE;
      } else if (colUp === "AN") {
        v = normalizeLikelihoodInput(v);
      }
      const { writeCol } = resolveEffectiveJobWriteCol_({
        tabName,
        colLetters: colUp,
        rowOffset: rowOff,
        job,
        valuesRow: rowOff === 0 ? preEditValuesRow : null,
        formulasRow: rowOff === 0 ? preEditFormulasRow : null,
        isJobCosting,
      });
      if (isJobCosting && writeCol === "T") {
        const rawPct = String(v ?? "").replace(/[%\s]/g, "");
        if (rawPct === "") {
          v = "";
        } else {
          const n = parseFloat(rawPct);
          if (!Number.isNaN(n)) v = n > 1 ? n / 100 : n;
        }
      } else if (isJobCosting && writeCol === "K" && String(v ?? "").trim() === "") {
        v = `=M${2 + rowOff}*KeyInfo!$D$13`;
      }
      const writeColIdx0 = colLetterToNum(writeCol) - 1;
      const safeVal = sanitizeFormulaInput(v);
      writeCell(1 + rowOff, writeColIdx0, safeVal);

      if (rowOff === 0) {
        writtenColsParent.add(writeCol);
        if (writeCol === "A") touchedAnyParentMeta.a = true;
        if (writeCol === "B") touchedAnyParentMeta.b = true;
        if (writeCol === "AI") touchedAnyParentMeta.ai = true;
        if (writeCol === "K") touchedAnyParentMeta.k = true;
        if ((writeCol === "A" || writeCol === "B" || writeCol === "AI") && !explicitChildColsOnGrid.has(writeCol) && childCount > 0) {
          for (let off = 1; off <= childCount; off++) {
            writeCell(1 + off, writeColIdx0, safeVal);
          }
        }
      }
    }

    if (isJobCosting) {
      if (
        tabName === "Pipeline" &&
        hadExistingExplicitContractor &&
        writtenColsParent.has("I") &&
        !writtenColsParent.has("K") &&
        tkiForJcBatch &&
        Number(tkiForJcBatch.standard_charge_out_rate) > 0 &&
        Number(tkiForJcBatch.contractor_day_rate) > 0
      ) {
        const preRevNum = parseFloat(String(preEditValuesRow[8] ?? "").replace(/[£$€,\s]/g, "")) || 0;
        const preKNum = parseFloat(String(preEditValuesRow[10] ?? "").replace(/[£$€,\s]/g, ""));
        const autoK = (preRevNum / Number(tkiForJcBatch.standard_charge_out_rate)) * Number(tkiForJcBatch.contractor_day_rate);
        if (Number.isFinite(preKNum) && (preKNum === 0 || Math.abs(preKNum - autoK) <= 0.05)) {
          hadExistingExplicitContractor = false;
          preEditValuesRow[10] = "";
        }
      }
      const hasExplicitContractorCosts = matchContractorToBills === true
        ? true
        : writtenColsParent.has("K")
          ? (String(costUpdate?.value ?? "").trim() !== "" && !(typeof costUpdate?.value === "string" && costUpdate.value.trim().startsWith("=")))
          : hadExistingExplicitContractor;
      const jcFormulas = getJobCostingRowFormulasLetterMap(tabName, 2, {
        hasExplicitContractorCosts,
        commissionsEnabled: commissionsEnabledBatch,
      });
      for (const [fCol, fStr] of Object.entries(jcFormulas)) {
        if (["K", "AH", "M", "N", "O", "AO"].includes(fCol)) {
          const fIdx = colLetterToNum(fCol) - 1;
          if (
            fIdx >= 0 &&
            shouldStampJobCostingFormulaCol_({
              tabName,
              fCol,
              fIdx,
              writtenColsParent,
              valuesRow: preEditValuesRow,
              formulasRow: preEditFormulasRow,
              isBlankNewRow,
            })
          ) {
            writeCell(1, fIdx, fStr);
          }
        }
      }
    }
    return touchedAnyParentMeta;
  };

  if (isRetainerStructuralOp) {
    let curJobForRet = job;
    const beforeRetStructBooking =
      initialUpdates.length > 0 && (startDateUpdate || endDateUpdate)
        ? await captureConfirmedJobBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, job, tabName })
        : null;
    if (initialUpdates.length > 0) {
      const preReconc = await reconcileAndPersistJobSlotsDirect_({
        sbCtx,
        supabase,
        tabName,
        job,
        normalizeKind: null,
        repackSlots: false,
        skipBridgeSync: true,
        skipCommit: true,
        mutateProjectedGridFn: async ({ writeCell, valuesGrid, formulasGrid }) => {
          applyInitialUpdatesOnGrid_(writeCell, valuesGrid, formulasGrid);
          return {
            ...(hasFormulaOverridesToAdd ? { formulaOverridesToAdd: overridesToRecord } : {}),
          };
        },
      });
      if (preReconc?.job?.id) curJobForRet = preReconc.job;
    }

    const ensurePreReconcCommitted_ = async () => {
      if (initialUpdates.length > 0) {
        await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName, jobId: curJobForRet.id, repackSlots: false });
        await commitDirectRelationalProjectionToEngine_(sbCtx, [tabName], { deferComparisonRecompute: true });
      }
    };

    const retSvc = await import("./relationalRetainersService.js");
    if (isChangingToRetainer) {
      const provRes = await retSvc.provisionRetainerChildRowsDirect({
        clientSheetId: sbCtx.clientSheetId || clientSheetId,
        masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
        clientName: sbCtx.clientName,
        jobUuid: curJobForRet.id,
        parentRowNum: curJobForRet.sheet_row_num,
        client: effectiveClient,
        jobName: effectiveJobName,
      });
      if (!provRes?.handled || !provRes.success || (provRes.childRowCount || 0) <= 0) {
        await ensurePreReconcCommitted_();
      }
      if (provRes?.handled && !provRes.success) {
        return {
          handled: true,
          statusCode: 400,
          success: false,
          error: "Failed provisioning retainer child rows.",
          resolvedClient: sbCtx.clientName,
          effectiveClient,
          effectiveJobName,
        };
      }
      return {
        handled: true,
        success: true,
        invoiceSlotUpdates: [],
        expenseSlotUpdates: [],
        trimmed: 0,
        grown: 0,
        trimmedRowNums: [],
        addedChildRows: [],
        shiftedExistingRows: false,
        isRetainer: isRetainerJob,
        resolvedClient: sbCtx.clientName,
        effectiveClient: curJobForRet.customer_name || effectiveClient,
        effectiveJobName: curJobForRet.job_name || effectiveJobName,
        ...(crmOverrideUsed ? { crmOverrideUsed: true } : {}),
      };
    }

    if (startDateUpdate) {
      /** @type {any} */
      const retStartResult = await retSvc.changeRetainerStartDateDirect({
        clientSheetId: sbCtx.clientSheetId || clientSheetId,
        masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
        client: effectiveClient,
        jobName: effectiveJobName,
        parentRowNum: curJobForRet.sheet_row_num,
        newStartDate: startDateUpdate.value,
        newEndDate: endDateUpdate ? endDateUpdate.value : undefined,
        noEndDate: endDateUpdate ? isNoEndDateSentinel(endDateUpdate.value) : undefined,
        newMonthlyAmount: revUpdate ? revUpdate.value : undefined,
        clientName: sbCtx.clientName,
        preloadedTolerances: tolerances,
        isAdmin: isSysAdmin,
        jobUuid: curJobForRet.id,
        retainerSeriesId: curJobForRet.retainer_series_id || null,
        skipBookingReconcile: Boolean(beforeRetStructBooking),
        sessionUser,
        bookingOptions,
      });
      if (!retStartResult?.handled || !retStartResult.success) {
        await ensurePreReconcCommitted_();
        if (!retStartResult?.handled) return { handled: false };
        return {
          handled: true,
          statusCode: 200,
          success: false,
          blocked: retStartResult.blocked,
          ...(retStartResult.blockedRowNum !== undefined ? { blockedRowNum: retStartResult.blockedRowNum } : {}),
          ...(retStartResult.blockedInvoiceRef ? { blockedInvoiceRef: retStartResult.blockedInvoiceRef } : {}),
          ...(retStartResult.blockedReason ? { blockedReason: retStartResult.blockedReason } : {}),
          error: retStartResult.error,
          resolvedClient: sbCtx.clientName,
          effectiveClient,
          effectiveJobName,
        };
      }
      if (beforeRetStructBooking) {
        await reconcileConfirmedJobBookingsAfterSafe({ supabase, sbCtx, jobId: curJobForRet.id, captured: beforeRetStructBooking, sessionUser, sourceOrigin, bookingOptions });
      }
      return {
        handled: true,
        success: true,
        invoiceSlotUpdates: Array.isArray(retStartResult?.updatedChildSlots) ? retStartResult.updatedChildSlots : [],
        expenseSlotUpdates: [],
        trimmed: retStartResult?.trimmed || 0,
        grown: retStartResult?.grown || 0,
        trimmedRowNums: retStartResult?.trimmedRowNums || [],
        addedChildRows: retStartResult?.addedChildRows || [],
        shiftedExistingRows: Boolean(retStartResult?.shiftedExistingRows),
        isRetainer: isRetainerJob,
        resolvedClient: sbCtx.clientName,
        effectiveClient,
        effectiveJobName,
        didInvalidateCache: true,
        ...(crmOverrideUsed ? { crmOverrideUsed: true } : {}),
      };
    }

    if (endDateUpdate) {
      /** @type {any} */
      const retEndResult = await retSvc.changeRetainerEndDateDirect({
        clientSheetId: sbCtx.clientSheetId || clientSheetId,
        masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
        client: effectiveClient,
        jobName: effectiveJobName,
        parentRowNum: curJobForRet.sheet_row_num,
        newEndDate: endDateUpdate.value,
        noEndDate: isNoEndDateSentinel(endDateUpdate.value),
        clientName: sbCtx.clientName,
        preloadedTolerances: tolerances,
        isAdmin: isSysAdmin,
        jobUuid: curJobForRet.id,
        retainerSeriesId: curJobForRet.retainer_series_id || null,
        skipBookingReconcile: Boolean(beforeRetStructBooking),
        sessionUser,
        bookingOptions,
      });
      if (!retEndResult?.handled || !retEndResult.success) {
        await ensurePreReconcCommitted_();
        if (!retEndResult?.handled) return { handled: false };
        return {
          handled: true,
          statusCode: 200,
          success: false,
          blocked: retEndResult.blocked,
          ...(retEndResult.blockedRowNum !== undefined ? { blockedRowNum: retEndResult.blockedRowNum } : {}),
          ...(retEndResult.blockedInvoiceRef ? { blockedInvoiceRef: retEndResult.blockedInvoiceRef } : {}),
          ...(retEndResult.blockedReason ? { blockedReason: retEndResult.blockedReason } : {}),
          error: retEndResult.error,
          resolvedClient: sbCtx.clientName,
          effectiveClient,
          effectiveJobName,
        };
      }
      if (beforeRetStructBooking) {
        await reconcileConfirmedJobBookingsAfterSafe({ supabase, sbCtx, jobId: curJobForRet.id, captured: beforeRetStructBooking, sessionUser, sourceOrigin, bookingOptions });
      }
      return {
        handled: true,
        success: true,
        invoiceSlotUpdates: [],
        expenseSlotUpdates: [],
        trimmed: retEndResult?.trimmed || 0,
        grown: retEndResult?.grown || 0,
        trimmedRowNums: retEndResult?.trimmedRowNums || [],
        addedChildRows: retEndResult?.addedChildRows || [],
        shiftedExistingRows: false,
        isRetainer: isRetainerJob,
        resolvedClient: sbCtx.clientName,
        effectiveClient,
        effectiveJobName,
        didInvalidateCache: true,
        ...(crmOverrideUsed ? { crmOverrideUsed: true } : {}),
      };
    }
  }

  // Full batch: revenue/cost/dates/JobCosting/hasInvoices
  const jcSubCostUpdate = findUpdateByCol_(["Q", "T"]);
  const togglingMatchContractor =
    isJobCostingCtx && tabName === "Confirmed" && !isExistingRetainer && typeof matchContractorToBills === "boolean";
  const needInvNorm = !hasInvoices && Boolean(revUpdate || rechUpdate || (!isExistingRetainer && dateUpdate));
  const needExpNorm = Boolean(
    costUpdate || jcSubCostUpdate || (isJobCostingCtx && revUpdate) || (!isExistingRetainer && dateUpdate) || togglingMatchContractor
  );
  const normalizeKind = needInvNorm && needExpNorm ? "both" : needInvNorm ? "invoice" : needExpNorm ? "expense" : null;

  const parseMoneyField_ = (v) => parseFloat(String(v ?? "").replace(/[£$€,\s]/g, "")) || 0;
  const revIsFormula = Boolean(revUpdate && typeof revUpdate.value === "string" && !revUpdate.value.startsWith("'") && revUpdate.value.trim().startsWith("="));
  const costIsFormula = Boolean(costUpdate && typeof costUpdate.value === "string" && !costUpdate.value.startsWith("'") && costUpdate.value.trim().startsWith("="));
  const expBudgetOverride = !isJobCostingCtx && costUpdate && !costIsFormula ? parseMoneyField_(costUpdate.value) : undefined;
  let jobBudgetOrRevenue;
  if (needInvNorm && !needExpNorm) {
    jobBudgetOrRevenue = revUpdate && !revIsFormula ? parseMoneyField_(revUpdate.value) : undefined;
  } else if (needExpNorm && !needInvNorm) {
    jobBudgetOrRevenue = expBudgetOverride;
  } else if (needInvNorm && needExpNorm) {
    jobBudgetOrRevenue = {
      invoice: revUpdate && !revIsFormula ? parseMoneyField_(revUpdate.value) : undefined,
      expense: expBudgetOverride,
    };
  }

  let autoPlaceholderRefGen = null;
  if (hasInvoices) {
    const wsMod = await import("./workspaces.js");
    autoPlaceholderRefGen = wsMod.generateAutoPlaceholderRef_;
  }
  const beforeFieldsBooking = await captureConfirmedJobBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, job, tabName });
  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName,
    job,
    normalizeKind,
    jobBudgetOrRevenue,
    tolerances,
    repackSlots: hasInvoices,
    mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, existingInvs, writeCell, appendVirtualChildRow }) => {
      const touched = applyInitialUpdatesOnGrid_(writeCell, valuesGrid, formulasGrid);
      const removedInvoiceNos = [];

      if (hasInvoices) {
        const activeInvoices = invoices.filter(
          (inv) =>
            !inv?.isDeleted &&
            ((inv.amount !== "" && parseMoneyField_(inv.amount) > 0) ||
              (inv.ofWhichRechgd !== "" && parseMoneyField_(inv.ofWhichRechgd) > 0) ||
              (inv.ref && String(inv.ref).trim() !== "") ||
              inv.sentDate)
        );
        if (tabName === "Confirmed") {
          const keptInvRefsLower = new Set(
            activeInvoices
              .filter((inv) => inv.ref && !isPlaceholderInvoice(inv.ref, inv.status))
              .map((inv) => String(inv.ref).trim().replace(/^#/, "").toLowerCase())
          );
          for (const prevInv of existingInvs || []) {
            const prevRef = String(prevInv?.invoice_ref || "").trim();
            const prevSt = String(prevInv?.status || "").trim();
            if (prevRef && !isPlaceholderInvoice(prevRef, prevSt)) {
              const normPrev = prevRef.replace(/^#/, "").toLowerCase();
              if (!keptInvRefsLower.has(normPrev)) {
                removedInvoiceNos.push(prevRef);
              }
            }
          }
        }
        const effectiveRev = revUpdate && !revIsFormula
          ? parseMoneyField_(revUpdate.value)
          : parseMoneyField_(valuesGrid[1]?.[32] ?? job.revenue);
        const effectiveRechgd =
          tabName === "Confirmed"
            ? rechUpdate
              ? parseMoneyField_(rechUpdate.value)
              : parseMoneyField_(valuesGrid[1]?.[17] ?? job.recharged_expenses)
            : 0;
        const effectiveBillable = Math.round((effectiveRev + effectiveRechgd) * 100) / 100;
        const totalInvoiced = activeInvoices.reduce((sum, inv) => sum + parseMoneyField_(inv.amount), 0);
        const remainingUninvoiced = Math.max(0, Math.round((effectiveBillable - totalInvoiced) * 100) / 100);
        const needsAutoPlaceholder = !isExistingRetainer && remainingUninvoiced > 0.01 && effectiveBillable > 0;
        const totalManualRechgd = activeInvoices.reduce((sum, inv) => sum + parseMoneyField_(inv.ofWhichRechgd), 0);
        const remainingRechgd =
          tabName === "Confirmed"
            ? Math.max(0, Math.min(remainingUninvoiced, Math.round((effectiveRechgd - totalManualRechgd) * 100) / 100))
            : 0;

        const totalSlotsNeeded = activeInvoices.length + (needsAutoPlaceholder ? 1 : 0);
        const rowsNeeded = Math.max(1, Math.ceil(totalSlotsNeeded / 3));
        while (group.allRowNums.length < rowsNeeded && !isExistingRetainer) {
          appendVirtualChildRow();
        }

        const isConfTab = tabName === "Confirmed";
        const slotColsIdx = [41, 48, 55];
        const b52Int = parseInt(tolerances?.defaultDaysToPay, 10);
        const daysToPayDefault = !Number.isNaN(b52Int) && b52Int >= 0 && b52Int <= 365 ? b52Int : 30;
        const jobStartDate = valuesGrid[1]?.[37] ? parseSheetDate(valuesGrid[1][37]) : new Date();

        group.allRowNums.forEach((vRowNum, rowIdx) => {
          const r0 = vRowNum - 1;
          for (let s = 0; s < 3; s++) {
            const slotGlobalIdx = rowIdx * 3 + s;
            const cStart = slotColsIdx[s];
            const width = isConfTab || s < 2 ? 7 : 5;
            if (slotGlobalIdx < activeInvoices.length) {
              const inv = activeInvoices[slotGlobalIdx];
              const amt = parseMoneyField_(inv.amount);
              const ref = sanitizeFormulaInput(stripSheetTextEscape(inv.ref || ""));
              const sent = toSheetDateFormat(inv.sentDate) || "";
              const parsedDays = parseInt(String(inv.daysToPay ?? "").replace(/[^\d-]/g, ""), 10);
              const days = !Number.isNaN(parsedDays) && parsedDays >= 0 && parsedDays <= 365 ? parsedDays : daysToPayDefault;
              const st = sanitizeFormulaInput(canonicalizeInvoiceStatus(inv.status) || "");
              writeCell(r0, cStart, amt);
              writeCell(r0, cStart + 1, ref);
              writeCell(r0, cStart + 2, sent);
              writeCell(r0, cStart + 3, days);
              writeCell(r0, cStart + 4, st);
              if (isConfTab) {
                const rechAmtNum = Math.round(parseMoneyField_(inv.ofWhichRechgd) * 100) / 100;
                writeCell(r0, cStart + 5, rechAmtNum > 0 ? rechAmtNum : "");
                writeCell(r0, cStart + 6, rechAmtNum > 0 ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "");
              }
            } else if (needsAutoPlaceholder && slotGlobalIdx === activeInvoices.length) {
              const autoRef = autoPlaceholderRefGen ? autoPlaceholderRefGen("PLACE-INV") : `PLACE-INV-${Date.now()}`;
              const sent = toSheetDateFormat(jobStartDate || new Date());
              writeCell(r0, cStart, remainingUninvoiced);
              writeCell(r0, cStart + 1, autoRef);
              writeCell(r0, cStart + 2, sent);
              writeCell(r0, cStart + 3, daysToPayDefault);
              writeCell(r0, cStart + 4, "");
              if (isConfTab) {
                writeCell(r0, cStart + 5, remainingRechgd > 0 ? remainingRechgd : "");
                writeCell(r0, cStart + 6, "");
              }
            } else {
              for (let k = 0; k < width; k++) writeCell(r0, cStart + k, "");
            }
          }
        });
      }

      return {
        touched,
        removedInvoiceNos,
        pruneEmptyChildRows: Boolean(hasInvoices && !isExistingRetainer),
        ...(hasFormulaOverridesToAdd ? { formulaOverridesToAdd: overridesToRecord } : {}),
        ...(typeof matchContractorToBills === "boolean" ? { matchContractorToBills } : {}),
        ...(touched?.k && matchContractorToBills !== true ? { explicitColKWritten: true } : {}),
      };
    },
  });

  const respParentRow = parseValidSheetRow_(reconcRes.job?.sheet_row_num) ?? realParentRow ?? 2;
  if (
    reconcRes.mutRes?.touched &&
    (reconcRes.mutRes.touched.a || reconcRes.mutRes.touched.b || workingUpdates.some((u) => u?._coord?.colLetters === "C"))
  ) {
    const nextClient = reconcRes.job?.customer_name || effectiveClient;
    const nextJobName = reconcRes.job?.job_name || effectiveJobName;
    const nextCode = reconcRes.job?.project_code ?? job.project_code ?? "";
    const oldKey = buildJobNoteKey({ client: job.customer_name || "", jobName: job.job_name || "", projectCode: job.project_code || "", rowNumber: realParentRow ?? respParentRow });
    const newKey = buildJobNoteKey({ client: nextClient, jobName: nextJobName, projectCode: nextCode, rowNumber: respParentRow });
    await relinkNotesForJobChange({
      clientName: sbCtx.clientName,
      oldJobKey: oldKey,
      newJobKey: newKey,
      newJobLabel: buildJobNoteLabel({ client: nextClient, jobName: nextJobName }),
    }).catch((err) => {
      console.warn("[relationalWorkspaceJobsCoreService] relinkNotesForJobChange warning:", err?.message || err);
    });
  }
  const invNorm = reconcRes.normRes?.byKind?.invoice
    ? remapNormResForResponse_(reconcRes.normRes.byKind.invoice, respParentRow, 2)
    : null;
  const expNorm = reconcRes.normRes?.byKind?.expense
    ? remapNormResForResponse_(reconcRes.normRes.byKind.expense, respParentRow, 2)
    : null;
  await reconcileConfirmedJobBookingsAfterSafe({ supabase, sbCtx, jobId: reconcRes.job?.id || job.id, captured: beforeFieldsBooking, sessionUser, sourceOrigin, bookingOptions });

  if (crmOverrideUsed && !skipRecordFieldOverride && sbCtx.clientId) {
    const lockedFieldValues = {};
    for (const u of workingUpdates) {
      const colUp = u?._coord?.colLetters;
      if (!colUp || !isColumnLockedByCrm_(crmLock, tabName, colUp)) continue;
      const fk = resolveCrmFieldKeyForCol(tabName, colUp);
      if (fk && fk !== "other") {
        lockedFieldValues[fk] = u.value;
      }
    }
    if (Object.keys(lockedFieldValues).length > 0) {
      await recordCrmFieldOverrides({
        clientId: sbCtx.clientId,
        clientName: sbCtx.clientName,
        job: reconcRes.job || job,
        tabName,
        fieldValues: lockedFieldValues,
        crmTool: crmLock.crmTool,
        userEmail,
        userRole,
        note: crmOverrideNote,
        supabase,
      }).catch(() => {});
    }
  }

  return {
    handled: true,
    success: true,
    invoiceSlotUpdates: invNorm?.placeholderAdjustment?.slotUpdates || [],
    expenseSlotUpdates: expNorm?.placeholderAdjustment?.slotUpdates || [],
    removedInvoiceNos: reconcRes.mutRes?.removedInvoiceNos || [],
    trimmed: 0,
    grown: 0,
    trimmedRowNums: [],
    addedChildRows: [],
    shiftedExistingRows: false,
    isRetainer: isRetainerJob,
    resolvedClient: sbCtx.clientName,
    effectiveClient: reconcRes.job?.customer_name || effectiveClient,
    effectiveJobName: reconcRes.job?.job_name || effectiveJobName,
    didInvalidateCache: true,
    ...(crmOverrideUsed ? { crmOverrideUsed: true } : {}),
  };
}

// ============================================================================
// PHASE 8C: IN-MEMORY JOB SLOT RECONCILER & SHARED HELPERS
// ============================================================================

export function writeVirtualGridCell_(valuesGrid, formulasGrid, tabName, r0, c0, rawInput, { preserveFormulaEscape = false } = {}) {
  while (valuesGrid.length <= r0) valuesGrid.push([]);
  while (formulasGrid.length <= r0) formulasGrid.push([]);
  if (!Array.isArray(valuesGrid[r0])) valuesGrid[r0] = [];
  if (!Array.isArray(formulasGrid[r0])) formulasGrid[r0] = [];
  while (valuesGrid[r0].length <= c0) valuesGrid[r0].push("");
  while (formulasGrid[r0].length <= c0) formulasGrid[r0].push("");

  const strRaw = rawInput === null || rawInput === undefined ? "" : rawInput;
  const isEscapedText = typeof strRaw === "string" && strRaw.startsWith("'");
  if (!isEscapedText && typeof strRaw === "string" && strRaw.trim().startsWith("=")) {
    const cleanF = strRaw.trim();
    if (DANGEROUS_FORMULA_FN_RE.test(cleanF)) {
      valuesGrid[r0][c0] = cleanF;
      formulasGrid[r0][c0] = `'${cleanF}`;
      return;
    }
    formulasGrid[r0][c0] = cleanF;
    if (valuesGrid[r0][c0] === undefined || valuesGrid[r0][c0] === null) {
      valuesGrid[r0][c0] = "";
    }
    return;
  }
  const stored = normalizeCellForStorage("client", tabName, r0, c0, strRaw, "USER_ENTERED", null, null);
  if (isEscapedText) {
    let lit = stored === null || stored === undefined ? "" : stored;
    if (preserveFormulaEscape && typeof lit === "string" && /^[\s'’]*[=+\-@]/.test(lit) && isNaN(Number(lit.trim()))) {
      lit = sanitizeFormulaInput(lit);
    }
    valuesGrid[r0][c0] = lit;
    formulasGrid[r0][c0] = typeof lit === "string" && lit.startsWith("=") ? strRaw : lit;
    return;
  }
  const finalVal =
    stored === null || stored === undefined
      ? ""
      : typeof stored === "string" && stored.startsWith("=")
        ? ""
        : stored;
  valuesGrid[r0][c0] = finalVal;
  formulasGrid[r0][c0] = finalVal;
}

const SHEET_ERROR_CELL_RE_ = /^#(REF!|ERROR!|NAME\?|VALUE!|DIV\/0!|N\/A|NUM!|NULL!)/i;

export function isSheetErrorCellVal_(v) {
  if (typeof v === "number") return !Number.isFinite(v);
  if (typeof v !== "string") return false;
  const s = v.trim();
  if (!s) return false;
  return SHEET_ERROR_CELL_RE_.test(s) || s.toUpperCase() === "NAN";
}

export function applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, batchData, tabName, { preserveFormulaEscape = false } = {}) {
  if (!Array.isArray(batchData) || batchData.length === 0) return;
  for (const item of batchData) {
    const rangeStr = String(item?.range || "").trim();
    const m = rangeStr.match(/^(?:[^!]+!)?([A-Z]{1,3})(\d+)(?::([A-Z]{1,3})(\d+))?$/i);
    if (!m) continue;
    const c1 = colLetterToNum(m[1]) - 1;
    const r1 = parseInt(m[2], 10) - 1;
    const c2 = m[3] ? colLetterToNum(m[3]) - 1 : c1;
    const r2 = m[4] ? parseInt(m[4], 10) - 1 : r1;
    if (!Number.isInteger(c1) || !Number.isInteger(r1) || r1 < 0 || c1 < 0) continue;
    const rows = Array.isArray(item.values) ? item.values : [];
    for (let r = r1; r <= r2; r++) {
      const rowVals = Array.isArray(rows[r - r1]) ? rows[r - r1] : [];
      for (let c = c1; c <= c2; c++) {
        writeVirtualGridCell_(valuesGrid, formulasGrid, tabName, r, c, rowVals[c - c1] ?? "", { preserveFormulaEscape });
      }
    }
  }
}

function relocateVirtualGridNotes_(notesGrid, relocations, slotKind, tabName) {
  if (!notesGrid || !Array.isArray(relocations) || relocations.length === 0) return false;
  const width = slotKind === "invoice" ? (tabName === "Confirmed" ? 7 : 5) : 7;
  const getBaseCol = (slotNum) => {
    if (slotKind === "invoice") return slotNum === 1 ? 41 : slotNum === 2 ? 48 : 55;
    return slotNum === 1 ? 75 : slotNum === 2 ? 82 : 89;
  };
  let didMutateNotes = false;
  const emptyClears = [];
  const captured = [];
  for (const rel of relocations) {
    if (!rel?.toRow || !rel?.toSlot) continue;
    if (rel.isEmpty || !rel.fromRow || !rel.fromSlot) {
      emptyClears.push({ toRow: rel.toRow, toSlot: rel.toSlot });
      continue;
    }
    if (rel.fromRow === rel.toRow && rel.fromSlot === rel.toSlot) continue;
    const srcR0 = rel.fromRow - 1;
    const srcBase = getBaseCol(rel.fromSlot);
    const cellNotes = [];
    for (let k = 0; k < width; k++) {
      const key = `${srcR0}:${srcBase + k}`;
      const existing = notesGrid[key] || "";
      if (existing) didMutateNotes = true;
      cellNotes.push(existing);
      delete notesGrid[key];
    }
    captured.push({ toRow: rel.toRow, toSlot: rel.toSlot, cellNotes });
  }
  for (const clr of emptyClears) {
    const dstR0 = clr.toRow - 1;
    const dstBase = getBaseCol(clr.toSlot);
    for (let k = 0; k < width; k++) {
      const key = `${dstR0}:${dstBase + k}`;
      if (Object.prototype.hasOwnProperty.call(notesGrid, key)) {
        delete notesGrid[key];
        didMutateNotes = true;
      }
    }
  }
  for (const entry of captured) {
    const dstR0 = entry.toRow - 1;
    const dstBase = getBaseCol(entry.toSlot);
    for (let k = 0; k < width; k++) {
      const key = `${dstR0}:${dstBase + k}`;
      if (entry.cellNotes[k]) {
        notesGrid[key] = entry.cellNotes[k];
        didMutateNotes = true;
      } else if (Object.prototype.hasOwnProperty.call(notesGrid, key)) {
        delete notesGrid[key];
        didMutateNotes = true;
      }
    }
  }
  return didMutateNotes;
}

export function clearSlotNotesInVirtualGrid_(notesGrid, r0, baseCol, width) {
  if (!notesGrid || !Number.isInteger(r0) || r0 < 0 || !Number.isInteger(baseCol)) return false;
  let didClear = false;
  for (let k = 0; k < width; k++) {
    const key = `${r0}:${baseCol + k}`;
    if (Object.prototype.hasOwnProperty.call(notesGrid, key)) {
      delete notesGrid[key];
      didClear = true;
    }
  }
  return didClear;
}

export async function resolveSlotFkMapsDirect_(supabase, clientId, { invoiceRefs = [], expenseIds = [] } = {}) {
  const { resolveSlotFkMapsEngine_ } = await import("./relationalJobWriteEngine.js");
  return resolveSlotFkMapsEngine_(supabase, clientId, { invoiceRefs, expenseIds });
}

export async function resolveJobAndSlotDirect_({
  sbCtx,
  supabase,
  tabName = "Confirmed",
  jobUuid = null,
  itemUuid = null,
  entityTable = "pulse_job_invoices",
  rowNum = null,
  slotNum = null,
  jobClient = "",
  jobName = "",
  expectedProjectCode = "",
  allowFallbackByNames = true,
}) {
  let effectiveTab = tabName === "Pipeline" ? "Pipeline" : "Confirmed";
  let parsedRow = parseInt(rowNum, 10);
  let parsedSlot = parseInt(slotNum, 10);
  let job = null;
  let existingSlot = null;

  if (itemUuid && UUID_REGEX.test(String(itemUuid))) {
    const { data: directSlot } = await supabase
      .from(entityTable)
      .select("*")
      .eq("id", itemUuid)
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (directSlot?.id && directSlot.job_id) {
      if (jobUuid && UUID_REGEX.test(String(jobUuid)) && String(directSlot.job_id) !== String(jobUuid)) {
        // Do not adopt a slot row from a different job when the caller explicitly scoped jobUuid.
      } else {
        const { data: directJob } = await supabase
          .from("pulse_jobs")
          .select("*")
          .eq("id", directSlot.job_id)
          .eq("client_id", sbCtx.clientId)
          .maybeSingle();
        if (directJob?.id) {
          existingSlot = directSlot;
          job = directJob;
          effectiveTab = directJob.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
          parsedSlot = Number(directSlot.slot_index) + 1;
          const dParentRow = parseValidSheetRow_(directJob.sheet_row_num);
          parsedRow = dParentRow !== null ? dParentRow + Number(directSlot.row_offset || 0) : NaN;
        }
      }
    }
  }

  const tabType = effectiveTab === "Pipeline" ? "pipeline" : "confirmed";
  if (!job?.id && jobUuid && UUID_REGEX.test(String(jobUuid))) {
    const { data } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("id", jobUuid)
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (data?.id) {
      job = data;
      effectiveTab = data.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
    }
  }

  if (!job?.id && !Number.isNaN(parsedRow) && parsedRow >= 2) {
    const { data: candidates } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", tabType)
      .lte("sheet_row_num", parsedRow)
      .order("sheet_row_num", { ascending: false })
      .limit(1);
    const cand = candidates?.[0];
    if (cand && parsedRow <= Number(cand.sheet_row_num) + Math.max(0, Number(cand.sheet_child_row_count) || 0)) {
      job = cand;
    }
  }

  if (!job?.id && allowFallbackByNames && (expectedProjectCode || jobName || jobClient)) {
    const { data: tabJobs } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", tabType)
        .order("sheet_row_num", { ascending: true })
        .order("id", { ascending: true })
    );
    const norm = (v) => String(v ?? "").trim().toLowerCase();
    const cleanCode = norm(expectedProjectCode);
    const nc = norm(jobClient);
    const nj = norm(jobName);
    if (cleanCode && !["-", "n/a", "none"].includes(cleanCode)) {
      const codeMatches = (tabJobs || []).filter((j) => norm(j.project_code) === cleanCode);
      if (codeMatches.length === 1) {
        job = codeMatches[0];
      } else if (codeMatches.length > 1) {
        job =
          codeMatches.find((j) => (!nc || norm(j.customer_name) === nc) && (!nj || norm(j.job_name) === nj)) ||
          (nj ? codeMatches.find((j) => norm(j.job_name) === nj) : null) ||
          codeMatches[0];
      }
    }
    if (!job && (nc || nj)) {
      job =
        (tabJobs || []).find((j) => (!nc || norm(j.customer_name) === nc) && (!nj || norm(j.job_name) === nj)) ||
        (!nc && nj ? ((tabJobs || []).filter((j) => norm(j.job_name) === nj).length === 1 ? (tabJobs || []).find((j) => norm(j.job_name) === nj) : null) : null);
    }
  }

  return { effectiveTab, parsedRow, parsedSlot, job, existingSlot };
}

function remapVirtualRowInObject_(obj, rowDelta) {
  if (!obj || typeof obj !== "object" || !rowDelta) return obj;
  const next = { ...obj };
  if (Number.isInteger(next.rowNum)) next.rowNum += rowDelta;
  if (Array.isArray(next.slotUpdates)) {
    next.slotUpdates = next.slotUpdates.map((u) => (
      u && typeof u === "object" && Number.isInteger(u.rowNum)
        ? { ...u, rowNum: u.rowNum + rowDelta }
        : u
    ));
  }
  return next;
}

export function remapNormResForResponse_(normRes, realParentRowNum, virtualParentRowNum = 2) {
  const rowDelta = Number(realParentRowNum) - Number(virtualParentRowNum);
  const placeholderAdjustment = normRes?.placeholderAdjustment
    ? remapVirtualRowInObject_(normRes.placeholderAdjustment, rowDelta)
    : null;
  const normalizedSlots = Array.isArray(normRes?.normalizedSlots)
    ? normRes.normalizedSlots.map((u) => remapVirtualRowInObject_(u, rowDelta))
    : [];
  return { placeholderAdjustment, normalizedSlots };
}

export function mergePreservedJobExtraFields_(
  existingExtra,
  parsedExtra,
  {
    unlinkExternalRevenue = false,
    formulaOverridesToAdd = null,
    matchContractorToBills = undefined,
    explicitColKWritten = false,
  } = {}
) {
  const next = { ...(parsedExtra && typeof parsedExtra === "object" ? parsedExtra : {}) };
  if (existingExtra && typeof existingExtra === "object") {
    for (const [k, v] of Object.entries(existingExtra)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      if (k === "_externalLinks" || k === "_formulaOverrides" || !k.startsWith("_")) continue;
      if (k === "_matchContractorToBills") continue;
      if (next[k] === undefined && v !== undefined) {
        next[k] = v;
      }
    }
    if (matchContractorToBills === true) {
      next._matchContractorToBills = true;
    } else if (matchContractorToBills === false) {
      delete next._matchContractorToBills;
    } else if (explicitColKWritten) {
      delete next._matchContractorToBills;
    } else if (existingExtra._matchContractorToBills === true && next._matchContractorToBills === undefined) {
      next._matchContractorToBills = true;
    }
    if (existingExtra._externalLinks && typeof existingExtra._externalLinks === "object") {
      const nextLinks = {};
      for (const [lk, lv] of Object.entries(existingExtra._externalLinks)) {
        if (lk === "__proto__" || lk === "constructor" || lk === "prototype") continue;
        if (unlinkExternalRevenue && lk === "revenue") continue;
        nextLinks[lk] = lv;
      }
      if (Object.keys(nextLinks).length > 0) {
        next._externalLinks = nextLinks;
      } else {
        delete next._externalLinks;
      }
    }
  }
  const hasNewOverrides =
    formulaOverridesToAdd && typeof formulaOverridesToAdd === "object" && Object.keys(formulaOverridesToAdd).length > 0;
  const existingOverrides =
    existingExtra?._formulaOverrides && typeof existingExtra._formulaOverrides === "object"
      ? existingExtra._formulaOverrides
      : null;
  if (existingOverrides || hasNewOverrides) {
    const mergedOverrides = {};
    for (const [ok, ov] of Object.entries(existingOverrides || {})) {
      if (ok === "__proto__" || ok === "constructor" || ok === "prototype") continue;
      mergedOverrides[ok] = ov;
    }
    for (const [ok, ov] of Object.entries(formulaOverridesToAdd || {})) {
      if (ok === "__proto__" || ok === "constructor" || ok === "prototype") continue;
      mergedOverrides[ok] = ov;
    }
    if (Object.keys(mergedOverrides).length > 0) {
      next._formulaOverrides = mergedOverrides;
    } else {
      delete next._formulaOverrides;
    }
  }
  return next;
}

export async function reconcileAndPersistJobSlotsDirect_({
  sbCtx,
  supabase,
  tabName = "Confirmed",
  job,
  normalizeKind = "invoice",
  extraChildRows = 0,
  jobBudgetOrRevenue = undefined,
  tolerances = null,
  repackSlots = true,
  skipCommit = false,
  skipBridgeSync = false,
  deferComparisonRecompute = true,
  mutateProjectedGridFn,
}) {
  if (resolveStage2WriteMode_(sbCtx) === "pure_entity") {
    return reconcileJobPureEntityAdapter_({
      sbCtx,
      supabase,
      tabName,
      job,
      normalizeKind,
      extraChildRows,
      jobBudgetOrRevenue,
      tolerances,
      repackSlots,
      skipCommit,
      skipBridgeSync,
      deferComparisonRecompute,
      mutateProjectedGridFn,
    });
  }

  const { data: bp } = await getLiveClientTabGrid_(sbCtx, tabName);
  let headerRow = Array.isArray(bp?.values_grid?.[0]) ? [...bp.values_grid[0]] : [];
  if (
    headerRow.length === 0 &&
    (sbCtx?.phase8Mode === "pure_relational" || sbCtx?.phase9CalcMode === "pure_relational" || sbCtx?.gridStorageRetired)
  ) {
    headerRow = buildCanonicalJobTabHeaderRow(tabName, {
      isJobCosting: Boolean(job?.is_job_costing || sbCtx?.metadata?.jobCosting),
    });
  }
  if (headerRow.length === 0) return { handled: false };

  const layoutSelectCols =
    "entity_type, entity_id, parent_entity_id, sheet_row_num, child_row_count, row_offset, slot_index, sheet_cell_formulas, sheet_cell_notes, layout_metadata";
  const fetchJobLayoutRows = async () => {
    try {
      const byEntity = [];
      const byParent = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase
          .from("pulse_sheet_bridge_layout_map")
          .select(layoutSelectCols)
          .eq("client_id", sbCtx.clientId)
          .eq("tab_name", tabName)
          .eq("entity_id", job.id)
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (error || !Array.isArray(data) || data.length === 0) break;
        byEntity.push(...data);
        if (data.length < 1000) break;
      }
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase
          .from("pulse_sheet_bridge_layout_map")
          .select(layoutSelectCols)
          .eq("client_id", sbCtx.clientId)
          .eq("tab_name", tabName)
          .eq("parent_entity_id", job.id)
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (error || !Array.isArray(data) || data.length === 0) break;
        byParent.push(...data);
        if (data.length < 1000) break;
      }
      const map = new Map();
      for (const row of [...byEntity, ...byParent]) {
        if (row?.entity_type && row?.entity_id) {
          map.set(`${row.entity_type}:${row.entity_id}`, row);
        }
      }
      return map;
    } catch {
      return new Map();
    }
  };

  const [invRes, expRes, retRes, bridgeLayoutByEntityKey, seriesRow] = await Promise.all([
    supabase
      .from("pulse_job_invoices")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("row_offset", { ascending: true })
      .order("slot_index", { ascending: true }),
    supabase
      .from("pulse_job_expenses")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("row_offset", { ascending: true })
      .order("slot_index", { ascending: true }),
    supabase
      .from("pulse_retainer_periods")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", job.id)
      .order("period_index", { ascending: true }),
    fetchJobLayoutRows(),
    job.retainer_series_id
      ? (async () => {
        try {
          const { data } = await supabase
            .from("pulse_retainer_series")
            .select("id, series_type")
            .eq("id", job.retainer_series_id)
            .eq("client_id", sbCtx.clientId)
            .maybeSingle();
          return data || null;
        } catch {
          return null;
        }
      })()
      : Promise.resolve(null),
  ]);

  if (invRes.error) throw new Error(`Failed loading invoices for job ${job.id}: ${invRes.error.message}`);
  if (expRes.error) throw new Error(`Failed loading expenses for job ${job.id}: ${expRes.error.message}`);

  const existingInvs = invRes.data || [];
  const existingExps = expRes.data || [];
  const existingRetPeriods = retRes.data || [];

  const jobPinLayout = bridgeLayoutByEntityKey.get(`job:${job.id}`);
  const jobPinRow = parseValidSheetRow_(jobPinLayout?.sheet_row_num);
  const jobPinChild = Number(jobPinLayout?.child_row_count) || 0;
  const maxExistingOffset = Math.max(
    0,
    Number(job.sheet_child_row_count) || 0,
    jobPinChild,
    existingRetPeriods.length,
    ...existingInvs.map((i) => Number(i.row_offset) || 0),
    ...existingExps.map((e) => Number(e.row_offset) || 0)
  );
  const isolatedChildCount = maxExistingOffset + Math.max(0, extraChildRows);
  const realParentRow = jobPinRow ?? parseValidSheetRow_(job.sheet_row_num) ?? 2;
  const isoRowDelta = realParentRow - 2;
  const isolatedBridgeLayoutByEntityKey = new Map();
  for (const [lk, lv] of bridgeLayoutByEntityKey.entries()) {
    if (!lv || typeof lv !== "object") continue;
    if (lv.entity_type === "job" && lv.entity_id === job.id) {
      isolatedBridgeLayoutByEntityKey.set(lk, {
        ...lv,
        sheet_row_num: 2,
        child_row_count: maxExistingOffset,
      });
    } else {
      const lvRow = parseValidSheetRow_(lv.sheet_row_num);
      isolatedBridgeLayoutByEntityKey.set(lk, {
        ...lv,
        ...(lvRow !== null ? { sheet_row_num: Math.max(2, lvRow - isoRowDelta) } : {}),
      });
    }
  }
  const isolatedJob = {
    ...job,
    sheet_row_num: 2,
    sheet_child_row_count: maxExistingOffset,
  };

  const projected = projectPhase8ModelToTabGrid({
    tabName,
    jobs: [isolatedJob],
    invoicesByJobId: new Map([[job.id, existingInvs]]),
    expensesByJobId: new Map([[job.id, existingExps]]),
    retainerPeriodsByJobId: new Map([[job.id, existingRetPeriods]]),
    seriesById: seriesRow?.id ? new Map([[seriesRow.id, seriesRow]]) : null,
    bridgeLayoutByEntityKey: isolatedBridgeLayoutByEntityKey,
    baseValuesGrid: [[...headerRow]],
    baseFormulasGrid: [[...headerRow]],
    baseNotesGrid: {},
  });

  const valuesGrid = projected.valuesGrid;
  const formulasGrid = projected.formulasGrid;
  const notesGrid = projected.notesGrid;

  if (isoRowDelta !== 0) {
    shiftIsolatedGridFormulas_(formulasGrid, realParentRow, realParentRow + isolatedChildCount + 5, -isoRowDelta);
  }

  const ensureRowLen = (r0) => {
    while (valuesGrid.length <= r0) valuesGrid.push([]);
    while (formulasGrid.length <= r0) formulasGrid.push([]);
    if (!Array.isArray(valuesGrid[r0])) valuesGrid[r0] = [];
    if (!Array.isArray(formulasGrid[r0])) formulasGrid[r0] = [];
    while (valuesGrid[r0].length < Math.max(headerRow.length, 108)) valuesGrid[r0].push("");
    while (formulasGrid[r0].length < Math.max(headerRow.length, 108)) formulasGrid[r0].push("");
  };
  for (let r0 = 0; r0 <= 1 + isolatedChildCount; r0++) {
    ensureRowLen(r0);
    if (r0 > 1 + maxExistingOffset) {
      const curVat = job.vat_applicable || "";
      valuesGrid[r0][0] = job.customer_name || "";
      valuesGrid[r0][1] = job.job_name || "";
      valuesGrid[r0][34] = curVat;
      formulasGrid[r0][0] = job.customer_name || "";
      formulasGrid[r0][1] = job.job_name || "";
      formulasGrid[r0][34] = curVat;
    }
  }

  const group = {
    parentRowNum: 2,
    lastRowNum: 2 + isolatedChildCount,
    allRowNums: Array.from({ length: 1 + isolatedChildCount }, (_, idx) => 2 + idx),
    parentRow: valuesGrid[1],
    allRows: valuesGrid,
  };

  const appendVirtualChildRow = () => {
    const newVRowNum = (group.allRowNums[group.allRowNums.length - 1] || 2) + 1;
    const r0 = newVRowNum - 1;
    ensureRowLen(r0);
    const curClient = String(valuesGrid[1]?.[0] ?? job.customer_name ?? "");
    const curJob = String(valuesGrid[1]?.[1] ?? job.job_name ?? "");
    const curVat = String(valuesGrid[1]?.[34] ?? job.vat_applicable ?? "");
    valuesGrid[r0][0] = curClient;
    valuesGrid[r0][1] = curJob;
    valuesGrid[r0][34] = curVat;
    formulasGrid[r0][0] = curClient;
    formulasGrid[r0][1] = curJob;
    formulasGrid[r0][34] = curVat;
    group.allRowNums.push(newVRowNum);
    group.lastRowNum = newVRowNum;
    return newVRowNum;
  };

  const writeCell = (r0, c0, rawInput, cellOpts) =>
    writeVirtualGridCell_(valuesGrid, formulasGrid, tabName, r0, c0, rawInput, cellOpts);

  const mutRes = await mutateProjectedGridFn({
    group,
    valuesGrid,
    formulasGrid,
    notesGrid,
    headerRow,
    existingInvs,
    existingExps,
    existingRetPeriods,
    writeCell,
    appendVirtualChildRow,
  });
  if (mutRes?.abortHandledFalse) return { handled: false };
  if (mutRes?.shortCircuitResult) return mutRes.shortCircuitResult;

  const kindsToNorm =
    normalizeKind === "both"
      ? ["invoice", "expense"]
      : normalizeKind
        ? [normalizeKind]
        : [];

  let combinedNormRes = {
    placeholderAdjustment: null,
    batchData: [],
    relocations: [],
    normalizedSlots: [],
    clearedEmptyChildRows: [],
  };
  let notesDidChange = Boolean(mutRes?.notesChanged);
  const invRelocMap = new Map();
  const expRelocMap = new Map();

  if (kindsToNorm.length > 0) {
    const { runAdjustAndNormalizeJobSlots_ } = await import("./workspaces.js");
    for (const k of kindsToNorm) {
      const budgetArg =
        typeof jobBudgetOrRevenue === "object" && jobBudgetOrRevenue !== null
          ? jobBudgetOrRevenue[k]
          : k === (mutRes?.budgetKind || kindsToNorm[0])
            ? jobBudgetOrRevenue
            : undefined;
      const nRes = await runAdjustAndNormalizeJobSlots_(
        null,
        sbCtx.clientSheetId || "",
        tabName,
        group,
        k,
        {
          jobBudgetOrRevenue: mutRes?.effectiveBudgetOrRevenue?.[k] ?? budgetArg,
          masterSheetId: sbCtx.masterSheetId || "",
          preloadedTolerances: tolerances,
          skipUngroup: true,
          inMemoryOnly: true,
        }
      );
      applyA1BatchToVirtualGrid_(valuesGrid, formulasGrid, nRes?.batchData, tabName);
      group.allRows = valuesGrid;
      group.lastRowNum = group.allRowNums.length > 0 ? Math.max(...group.allRowNums) : 2;
      if (relocateVirtualGridNotes_(notesGrid, nRes?.relocations, k, tabName)) {
        notesDidChange = true;
      }
      for (const rel of nRes?.relocations || []) {
        if (!rel?.fromRow || !rel?.fromSlot || !rel?.toRow || !rel?.toSlot) continue;
        const fromKey = `${rel.fromRow - 2}:${rel.fromSlot - 1}`;
        const toKey = `${rel.toRow - 2}:${rel.toSlot - 1}`;
        if (k === "invoice") invRelocMap.set(toKey, fromKey);
        else expRelocMap.set(toKey, fromKey);
      }
      if (k === kindsToNorm[0]) {
        combinedNormRes = {
          placeholderAdjustment: nRes?.placeholderAdjustment || null,
          batchData: [...(nRes?.batchData || [])],
          relocations: [...(nRes?.relocations || [])],
          normalizedSlots: [...(nRes?.normalizedSlots || [])],
          clearedEmptyChildRows: [...(nRes?.clearedEmptyChildRows || [])],
          byKind: { [k]: nRes },
        };
      } else {
        combinedNormRes.batchData.push(...(nRes?.batchData || []));
        combinedNormRes.relocations.push(...(nRes?.relocations || []));
        combinedNormRes.normalizedSlots.push(...(nRes?.normalizedSlots || []));
        if (Array.isArray(nRes?.clearedEmptyChildRows) && nRes.clearedEmptyChildRows.length > 0) {
          combinedNormRes.clearedEmptyChildRows = Array.from(
            new Set([...(combinedNormRes.clearedEmptyChildRows || []), ...nRes.clearedEmptyChildRows])
          );
        }
        combinedNormRes.byKind[k] = nRes;
      }
    }
  }

  if (Array.isArray(mutRes?.rowOffsetRelocations)) {
    for (const rel of mutRes.rowOffsetRelocations) {
      const fromOff = Number(rel?.fromOffset);
      const toOff = Number(rel?.toOffset);
      if (!Number.isInteger(fromOff) || !Number.isInteger(toOff) || fromOff < 0 || toOff < 0) continue;
      for (let s = 0; s < 3; s++) {
        invRelocMap.set(`${toOff}:${s}`, `${fromOff}:${s}`);
        expRelocMap.set(`${toOff}:${s}`, `${fromOff}:${s}`);
      }
    }
  }

  // Also clear A:B:AI on any newly appended extra child row left completely empty after normalization,
  // and prune trailing empty child rows when bulk-rewriting/shrinking slots (e.g. hasInvoices: true)
  const hasRowOtherData_ = (r0) => {
    const vRow = valuesGrid[r0] || [];
    const fRow = formulasGrid[r0] || [];
    return (
      vRow.some((val, idx) => idx > 1 && idx !== 34 && String(val ?? "").trim() !== "") ||
      fRow.some((val, idx) => idx > 1 && idx !== 34 && typeof val === "string" && val.startsWith("="))
    );
  };
  const clearChildMetaCols_ = (r0) => {
    valuesGrid[r0][0] = "";
    valuesGrid[r0][1] = "";
    valuesGrid[r0][34] = "";
    formulasGrid[r0][0] = "";
    formulasGrid[r0][1] = "";
    formulasGrid[r0][34] = "";
  };
  for (let r0 = 2; r0 < valuesGrid.length; r0++) {
    if (!hasRowOtherData_(r0) && r0 > 1 + maxExistingOffset) {
      clearChildMetaCols_(r0);
    }
  }
  if (mutRes?.pruneEmptyChildRows && existingRetPeriods.length === 0) {
    for (let r0 = valuesGrid.length - 1; r0 >= 2; r0--) {
      if (hasRowOtherData_(r0)) break;
      clearChildMetaCols_(r0);
    }
  }

  if (isoRowDelta !== 0) {
    shiftIsolatedGridFormulas_(formulasGrid, 2, valuesGrid.length + 2, isoRowDelta);
  }

  const parsed = parseTabGridToRelationalModel({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
    tabName,
    valuesGrid,
    formulasGrid,
    notesGrid,
  });
  const parsedJob = parsed?.jobs?.[0];
  if (!parsedJob) {
    throw new Error(`Failed parsing reconciled ${tabName} job ${job.id}`);
  }

  const jobSplit = splitEntityFormulasAndNotes({
    entityType: "job",
    record: parsedJob,
    tabName,
  });

  const jobUpdatePayload = {
    sheet_child_row_count: Math.max(0, Number(parsedJob.sheet_child_row_count) || 0),
    customer_name: parsedJob.customer_name || "",
    job_name: parsedJob.job_name || "",
    project_code: parsedJob.project_code || "",
    date_confirmed: parsedJob.date_confirmed || "",
    lead_source: parsedJob.lead_source || "",
    uneven_split: parsedJob.uneven_split || "",
    revenue: parsedJob.revenue ?? 0,
    direct_costs: parsedJob.direct_costs ?? 0,
    recharged_expenses: parsedJob.recharged_expenses ?? 0,
    vat_applicable: parsedJob.vat_applicable || "",
    job_type: parsedJob.job_type || "",
    product_line: parsedJob.product_line || "",
    start_date: parsedJob.start_date || "",
    end_date: parsedJob.end_date || "",
    no_end_date: Boolean(parsedJob.no_end_date),
    likelihood_pct: parsedJob.likelihood_pct ?? null,
    copied_to_confirmed: parsedJob.copied_to_confirmed || "",
    is_job_costing: Boolean(parsedJob.is_job_costing),
    jc_start_date: parsedJob.jc_start_date || "",
    jc_end_date: parsedJob.jc_end_date || "",
    jc_fixed_variable: parsedJob.jc_fixed_variable || "",
    jc_job_revenue: parsedJob.jc_job_revenue ?? null,
    jc_likelihood_input: parsedJob.jc_likelihood_input ?? null,
    jc_contractor_costs: parsedJob.jc_contractor_costs ?? null,
    jc_external_costs: parsedJob.jc_external_costs ?? null,
    jc_prop_succ_fee_pct: parsedJob.jc_prop_succ_fee_pct ?? null,
    jc_prop_succ_fee_rec: parsedJob.jc_prop_succ_fee_rec || "",
    jc_inv_no: parsedJob.jc_inv_no || "",
    raw_scalars: parsedJob.raw_scalars || {},
    custom_formulas: parsedJob.custom_formulas || {},
    field_formulas: jobSplit.fieldFormulas,
    extra_fields: mergePreservedJobExtraFields_(job.extra_fields, parsedJob.extra_fields, {
      unlinkExternalRevenue: Boolean(mutRes?.unlinkExternalRevenue),
      formulaOverridesToAdd: mutRes?.formulaOverridesToAdd || null,
      matchContractorToBills:
        typeof mutRes?.matchContractorToBills === "boolean" ? mutRes.matchContractorToBills : undefined,
      explicitColKWritten: Boolean(mutRes?.explicitColKWritten),
    }),
    cell_notes: parsedJob.cell_notes || {},
    field_notes: jobSplit.fieldNotes,
  };

  const { data: savedJobRow, error: jobUpdErr } = await supabase
    .from("pulse_jobs")
    .update(jobUpdatePayload)
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId)
    .select("*")
    .single();
  if (jobUpdErr) throw new Error(`Failed updating reconciled job ${job.id}: ${jobUpdErr.message}`);

  await syncRetainerPeriodsFromJobSave_(supabase, sbCtx, job, jobUpdatePayload, existingRetPeriods, {
    hasMutatedChildGrid: true,
  });

  await syncRetainerSeriesOnParentEdit_(supabase, sbCtx, job, jobUpdatePayload);

  // Batch lookup FKs for any parsed invoice refs / expense external IDs
  const periodIdByIdx = new Map(existingRetPeriods.map((p) => [Number(p.period_index), p.id]));
  const parsedInvs = Array.isArray(parsedJob.invoices) ? parsedJob.invoices : [];
  const parsedExps = Array.isArray(parsedJob.expenses) ? parsedJob.expenses : [];
  const { invFkByRef, expFkByExtId } = await resolveSlotFkMapsDirect_(supabase, sbCtx.clientId, {
    invoiceRefs: parsedInvs.filter((i) => !i.is_placeholder && i.invoice_ref).map((i) => i.invoice_ref),
    expenseIds: parsedExps.filter((e) => !e.is_placeholder && e.external_app_id).map((e) => e.external_app_id),
  });

  // Match & diff-persist pulse_job_invoices
  const usedInvIds = new Set();
  const invByCoord = new Map(existingInvs.map((e) => [`${e.row_offset}:${e.slot_index}`, e]));
  const relocatedInvSources = new Set(invRelocMap.values());
  const invsToUpdate = [];
  const invsToInsert = [];
  const coreLineAllocStatus = await checkInvoiceLineAllocationsSchemaStatus({ supabase }).catch(() => ({
    lineAllocationsReady: false,
  }));

  parsedInvs.forEach((pInv, idx) => {
    const refLow = String(pInv.invoice_ref || "").trim().toLowerCase();
    const coordKey = `${pInv.row_offset}:${pInv.slot_index}`;
    let matchedPre = null;
    if (!pInv.is_placeholder && refLow) {
      matchedPre =
        existingInvs.find(
          (e) =>
            !usedInvIds.has(e.id) &&
            !e.is_placeholder &&
            Number(e.row_offset) === Number(pInv.row_offset) &&
            Number(e.slot_index) === Number(pInv.slot_index) &&
            String(e.invoice_ref || "").trim().toLowerCase() === refLow
        ) ||
        null;
      if (!matchedPre && invRelocMap.has(coordKey)) {
        const candidate = invByCoord.get(invRelocMap.get(coordKey));
        if (candidate && !usedInvIds.has(candidate.id) && String(candidate.invoice_ref || "").trim().toLowerCase() === refLow) {
          matchedPre = candidate;
        }
      }
      if (!matchedPre) {
        matchedPre =
          existingInvs.find(
            (e) => !usedInvIds.has(e.id) && !e.is_placeholder && String(e.invoice_ref || "").trim().toLowerCase() === refLow
          ) || null;
      }
    }
    if (!matchedPre && invRelocMap.has(coordKey)) {
      const candidate = invByCoord.get(invRelocMap.get(coordKey));
      if (candidate && !usedInvIds.has(candidate.id)) matchedPre = candidate;
    }
    if (!matchedPre && !relocatedInvSources.has(coordKey)) {
      const candidate = invByCoord.get(coordKey);
      if (candidate && !usedInvIds.has(candidate.id)) matchedPre = candidate;
    }
    if (matchedPre) usedInvIds.add(matchedPre.id);

    const invSplit = splitEntityFormulasAndNotes({
      entityType: "job_invoice",
      record: pInv,
      tabName,
    });
    const stInvLow = String(pInv.status || "").trim().toLowerCase();
    const isRealInvNoRef = Boolean(
      !refLow &&
      matchedPre &&
      !matchedPre.is_placeholder &&
      (stInvLow.includes("sent") || stInvLow.includes("paid"))
    );
    const effectiveInvIsPlaceholder = isRealInvNoRef ? false : Boolean(pInv.is_placeholder);
    const sameRefMatchedPre = Boolean(
      !effectiveInvIsPlaceholder &&
        matchedPre &&
        !matchedPre.is_placeholder &&
        ((refLow && String(matchedPre.invoice_ref || "").trim().toLowerCase() === refLow) || isRealInvNoRef)
    );
    const preservedCoreLineIds = sameRefMatchedPre ? extractJobInvoiceLineIds(matchedPre) : [];
    const nextCoreFieldNotes =
      sameRefMatchedPre && matchedPre?.field_notes && typeof matchedPre.field_notes === "object"
        ? {
            ...(invSplit.fieldNotes || {}),
            ...(matchedPre.field_notes._paymentTiming !== undefined && invSplit.fieldNotes?._paymentTiming === undefined
              ? { _paymentTiming: matchedPre.field_notes._paymentTiming }
              : {}),
          }
        : invSplit.fieldNotes;
    const coreLineIdPatch = buildJobInvoiceLineIdsDbPatch(
      { accounting_line_ids: preservedCoreLineIds, field_notes: nextCoreFieldNotes },
      { typedReady: Boolean(coreLineAllocStatus?.lineAllocationsReady), existingFieldNotes: nextCoreFieldNotes }
    );
    const resolvedAccInvId = !effectiveInvIsPlaceholder
      ? (refLow
        ? (invFkByRef.get(refLow) ?? (matchedPre && String(matchedPre.invoice_ref || "").trim().toLowerCase() === refLow ? matchedPre.accounting_invoice_id : null) ?? null)
        : (matchedPre && !matchedPre.is_placeholder ? (matchedPre.accounting_invoice_id ?? null) : null))
      : null;

    const payload = {
      job_id: job.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      retainer_period_id: Number(pInv.row_offset) >= 1 ? (periodIdByIdx.get(Number(pInv.row_offset) - 1) || null) : null,
      accounting_invoice_id: resolvedAccInvId,
      row_offset: pInv.row_offset,
      slot_index: pInv.slot_index,
      slot_order: pInv.slot_order ?? idx,
      amount: pInv.amount ?? 0,
      of_which_recharged: pInv.of_which_recharged ?? 0,
      invoice_ref: pInv.invoice_ref || "",
      send_date: pInv.send_date || "",
      days_to_pay: pInv.days_to_pay ?? null,
      status: pInv.status || "",
      cost_month: pInv.cost_month || "",
      description: matchedPre?.description || pInv.description || "",
      is_placeholder: effectiveInvIsPlaceholder,
      raw_cells: Array.isArray(pInv.raw_cells) ? pInv.raw_cells : [],
      custom_formulas: pInv.custom_formulas || {},
      field_formulas: invSplit.fieldFormulas,
      cell_notes: pInv.cell_notes || {},
      field_notes: nextCoreFieldNotes,
      ...coreLineIdPatch,
    };

    if (matchedPre) invsToUpdate.push({ id: matchedPre.id, payload });
    else invsToInsert.push(payload);
  });

  const invIdsToDelete = existingInvs.filter((e) => !usedInvIds.has(e.id)).map((e) => e.id);
  const persistedInvs = [];

  if (invIdsToDelete.length > 0) {
    const { error: delInvErr } = await supabase
      .from("pulse_job_invoices")
      .delete()
      .in("id", invIdsToDelete)
      .eq("client_id", sbCtx.clientId);
    if (delInvErr) throw new Error(`Failed pruning removed job invoices: ${delInvErr.message}`);
  }
  if (invsToUpdate.length > 0) {
    const updResults = await Promise.all(
      invsToUpdate.map(({ id, payload }) =>
        supabase.from("pulse_job_invoices").update(payload).eq("id", id).eq("client_id", sbCtx.clientId).select("*").single()
      )
    );
    for (const r of updResults) {
      if (r.error) throw new Error(`Failed updating job invoice: ${r.error.message}`);
      if (r.data) persistedInvs.push(r.data);
    }
  }
  if (invsToInsert.length > 0) {
    const { data: insData, error: insInvErr } = await supabase
      .from("pulse_job_invoices")
      .insert(invsToInsert)
      .select("*");
    if (insInvErr) throw new Error(`Failed inserting job invoices: ${insInvErr.message}`);
    if (Array.isArray(insData)) persistedInvs.push(...insData);
  }

  // Match & diff-persist pulse_job_expenses
  const usedExpIds = new Set();
  const expByCoord = new Map(existingExps.map((e) => [`${e.row_offset}:${e.slot_index}`, e]));
  const relocatedExpSources = new Set(expRelocMap.values());
  const expsToUpdate = [];
  const expsToInsert = [];

  parsedExps.forEach((pExp, idx) => {
    const extLow = String(pExp.external_app_id || "").trim().toLowerCase();
    const coordKey = `${pExp.row_offset}:${pExp.slot_index}`;
    let matchedPre = null;
    if (!pExp.is_placeholder && extLow) {
      matchedPre = existingExps.find(
        (e) => !usedExpIds.has(e.id) && !e.is_placeholder && String(e.external_app_id || "").trim().toLowerCase() === extLow
      ) || null;
    }
    if (!matchedPre && expRelocMap.has(coordKey)) {
      const candidate = expByCoord.get(expRelocMap.get(coordKey));
      if (candidate && !usedExpIds.has(candidate.id)) matchedPre = candidate;
    }
    if (!matchedPre && !relocatedExpSources.has(coordKey)) {
      const candidate = expByCoord.get(coordKey);
      if (candidate && !usedExpIds.has(candidate.id)) matchedPre = candidate;
    }
    if (matchedPre) usedExpIds.add(matchedPre.id);

    const expSplit = splitEntityFormulasAndNotes({
      entityType: "job_expense",
      record: pExp,
      tabName,
    });
    if (matchedPre?.field_notes && typeof matchedPre.field_notes === "object") {
      const nextExpFn = expSplit.fieldNotes && typeof expSplit.fieldNotes === "object" ? { ...expSplit.fieldNotes } : {};
      if (matchedPre.field_notes._paymentTiming && !nextExpFn._paymentTiming) {
        nextExpFn._paymentTiming = matchedPre.field_notes._paymentTiming;
      }
      if (matchedPre.field_notes._lineAllocations && !nextExpFn._lineAllocations) {
        nextExpFn._lineAllocations = matchedPre.field_notes._lineAllocations;
      }
      expSplit.fieldNotes = nextExpFn;
    }
    const stExpLow = String(pExp.status || "").trim().toLowerCase();
    const isRealExpNoId = Boolean(
      !extLow &&
      matchedPre &&
      !matchedPre.is_placeholder &&
      (stExpLow.includes("received") || stExpLow.includes("paid") || stExpLow.includes("approved") || stExpLow.includes("bill"))
    );
    const effectiveExpIsPlaceholder = isRealExpNoId ? false : Boolean(pExp.is_placeholder);
    const resolvedAccDcId = !effectiveExpIsPlaceholder
      ? (extLow
        ? (expFkByExtId.get(extLow) ?? (matchedPre && String(matchedPre.external_app_id || "").trim().toLowerCase() === extLow ? matchedPre.accounting_direct_cost_id : null) ?? null)
        : (matchedPre && !matchedPre.is_placeholder ? (matchedPre.accounting_direct_cost_id ?? null) : null))
      : null;

    const payload = {
      job_id: job.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      retainer_period_id: Number(pExp.row_offset) >= 1 ? (periodIdByIdx.get(Number(pExp.row_offset) - 1) || null) : null,
      accounting_direct_cost_id: resolvedAccDcId,
      ...(Array.isArray(pExp.accounting_line_ids)
        ? { accounting_line_ids: pExp.accounting_line_ids }
        : (matchedPre && !effectiveExpIsPlaceholder && Array.isArray(matchedPre.accounting_line_ids)
            ? { accounting_line_ids: matchedPre.accounting_line_ids }
            : {})),
      row_offset: pExp.row_offset,
      slot_index: pExp.slot_index,
      slot_order: pExp.slot_order ?? idx,
      description: pExp.description || "",
      amount: pExp.amount ?? 0,
      vat_applicable: pExp.vat_applicable || "",
      received_date: pExp.received_date || "",
      days_to_pay: pExp.days_to_pay ?? null,
      status: pExp.status || "",
      external_app_id: pExp.external_app_id || "",
      is_placeholder: effectiveExpIsPlaceholder,
      raw_cells: Array.isArray(pExp.raw_cells) ? pExp.raw_cells : [],
      custom_formulas: pExp.custom_formulas || {},
      field_formulas: expSplit.fieldFormulas,
      cell_notes: pExp.cell_notes || {},
      field_notes: expSplit.fieldNotes,
    };

    if (matchedPre) expsToUpdate.push({ id: matchedPre.id, payload });
    else expsToInsert.push(payload);
  });

  const expIdsToDelete = existingExps.filter((e) => !usedExpIds.has(e.id)).map((e) => e.id);
  const persistedExps = [];

  if (expIdsToDelete.length > 0) {
    const { error: delExpErr } = await supabase
      .from("pulse_job_expenses")
      .delete()
      .in("id", expIdsToDelete)
      .eq("client_id", sbCtx.clientId);
    if (delExpErr) throw new Error(`Failed pruning removed job expenses: ${delExpErr.message}`);
  }
  if (expsToUpdate.length > 0) {
    const updResults = await Promise.all(
      expsToUpdate.map(({ id, payload }) =>
        supabase.from("pulse_job_expenses").update(payload).eq("id", id).eq("client_id", sbCtx.clientId).select("*").single()
      )
    );
    for (const r of updResults) {
      if (r.error) throw new Error(`Failed updating job expense: ${r.error.message}`);
      if (r.data) persistedExps.push(r.data);
    }
  }
  if (expsToInsert.length > 0) {
    const { data: insData, error: insExpErr } = await supabase
      .from("pulse_job_expenses")
      .insert(expsToInsert)
      .select("*");
    if (insExpErr) throw new Error(`Failed inserting job expenses: ${insExpErr.message}`);
    if (Array.isArray(insData)) persistedExps.push(...insData);
  }

  if (!skipBridgeSync) {
    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName, jobId: job.id, repackSlots });
  }
  const { data: refreshedJob } = await supabase
    .from("pulse_jobs")
    .select("*")
    .eq("id", job.id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();

  if (!skipCommit) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, [tabName], {
      deferComparisonRecompute,
      ...(notesDidChange ? { notesChangedTabs: [tabName], allowClearAllNotesTabs: [tabName] } : {}),
    });
  }

  return {
    handled: true,
    job: refreshedJob || savedJobRow,
    parsedJob,
    persistedInvs,
    persistedExps,
    normRes: combinedNormRes,
    mutRes,
    notesDidChange,
  };
}

export async function addNewJobDirect({
  clientSheetId,
  clientName,
  targetTab,
  jobData,
  defaultDaysToPay = 30,
  tolerances = null,
  addedSource = "",
  skipCommit = false,
  deferComparisonRecompute = true,
  sessionUser = null,
  sourceOrigin = "pma",
  bookingOptions = null,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const effectiveTab = targetTab === "Pipeline" ? "Pipeline" : "Confirmed";
  const isConfTarget = effectiveTab === "Confirmed";
  const isRetainerJob = String(jobData?.projectRetainer || "").trim().toLowerCase() === "retainer";
  const isConfirmedRetainer = isConfTarget && isRetainerJob;
  if (isConfirmedRetainer) {
    return { handled: false };
  }

  const supabase = getSupabaseAdmin();
  const isStage2Pure = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  const [{ data: bp }, kiRes, tkiDirect, effectiveTols] = await Promise.all([
    isStage2Pure ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, effectiveTab),
    isStage2Pure ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "KeyInfo").catch(() => ({ data: null })),
    isStage2Pure ? loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null) : Promise.resolve(null),
    tolerances
      ? Promise.resolve(tolerances)
      : getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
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
    headerRow = buildCanonicalJobTabHeaderRow(effectiveTab, { isJobCosting: jcFlag });
  }
  if (headerRow.length === 0) return { handled: false };
  const isJobCosting = isJobCostingStyle({ headers: headerRow });

  // Guard: verify KeyInfo!D16 uneven split permission before mutating
  const rawSplitInput = sanitizeFormulaInput(jobData?.unevenSplit || jobData?.splitStr || "");
  if (rawSplitInput && String(rawSplitInput).trim().toLowerCase().startsWith("[split]")) {
    const d16Val = String(
      (isStage2Pure ? tkiDirect?.uneven_split : kiRes?.data?.values_grid?.[15]?.[3]) ?? ""
    )
      .trim()
      .toLowerCase();
    if (d16Val !== "yes") {
      throw Object.assign(
        new Error("Uneven revenue splits are not enabled for this client."),
        { statusCode: 400 }
      );
    }
  }

  let clientDefaultDays = Number.isInteger(defaultDaysToPay) && defaultDaysToPay >= 0 && defaultDaysToPay <= 365
    ? defaultDaysToPay
    : 30;
  const b52Val = parseInt(effectiveTols?.defaultDaysToPay, 10);
  if (!Number.isNaN(b52Val) && b52Val >= 0 && b52Val <= 365) {
    clientDefaultDays = b52Val;
  }

  const formattedDateConf = toSheetDateFormat(jobData.dateConfirmed || jobData.dateAdded || new Date());
  const resolvedStartStr = toSheetDateFormat(jobData.startDate);
  const resolvedEndDate = isRetainerJob
    ? ((jobData.endDate && !jobData.noEndDate && !isNoEndDateSentinel(jobData.endDate)) ? toSheetDateFormat(jobData.endDate) : NO_END_DATE_SHEET_VALUE)
    : (isNoEndDateSentinel(jobData.endDate) ? NO_END_DATE_SHEET_VALUE : toSheetDateFormat(jobData.endDate));
  let parsedRev = parseFloat(String(jobData.jobRevenue ?? jobData.revenue ?? "").replace(/[£$€,\s]/g, "")) || 0;
  let parsedDir = parseFloat(String(jobData.directCosts ?? "").replace(/[£$€,\s]/g, "")) || 0;
  const parsedRechgd = isConfTarget ? Math.round((parseFloat(jobData.rechargedExpenses) || 0) * 100) / 100 : 0;
  const hasExplicitLikelihood =
    effectiveTab === "Pipeline" &&
    jobData.likelihood !== undefined &&
    jobData.likelihood !== null &&
    String(jobData.likelihood).trim() !== "";
  const formattedLikelihood =
    effectiveTab === "Pipeline"
      ? (hasExplicitLikelihood ? (normalizeLikelihoodInput(jobData.likelihood) || "") : "")
      : "100%";

  const tkiForJc = tkiDirect || (isJobCosting ? await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null) : null);
  let preEvalJcJob = null;
  if (isJobCosting) {
    const preRawScalars = {};
    const preTmpF = {};
    const preScalarEntries = [
      [32, parsedRev],
      [37, resolvedStartStr],
      [38, resolvedEndDate],
    ];
    const preHasExplicitContractor =
      (jobData.contractorCosts !== undefined && String(jobData.contractorCosts).trim() !== "") ||
      (jobData.contractorCosts === undefined && parsedDir > 0);
    const preContractorVal = preHasExplicitContractor
      ? (jobData.contractorCosts !== undefined
        ? (parseFloat(String(jobData.contractorCosts).replace(/[£$€,\s]/g, "")) || 0)
        : parsedDir)
      : null;
    if (preHasExplicitContractor) {
      preScalarEntries.push([10, preContractorVal]);
    }
    const preExternalVal =
      jobData.externalCosts !== undefined && String(jobData.externalCosts).trim() !== ""
        ? (parseFloat(String(jobData.externalCosts).replace(/[£$€,\s]/g, "")) || 0)
        : null;
    if (preExternalVal !== null) {
      preScalarEntries.push([16, preExternalVal]);
    }
    const preJcFormulas = getJobCostingRowFormulasLetterMap(effectiveTab, 2, {
      hasExplicitContractorCosts: preHasExplicitContractor,
      commissionsEnabled: Boolean(tkiForJc?.key_info_extra?.commissions?.enabled),
    });
    for (const [fCol, fStr] of Object.entries(preJcFormulas)) {
      preScalarEntries.push([colLetterToNum(fCol) - 1, fStr]);
    }
    const prePrefixedF = {};
    for (const [cIdx, val] of preScalarEntries) {
      applyNormalizedCellWrite_(preRawScalars, preTmpF, String(cIdx), effectiveTab, 1, cIdx, val);
    }
    for (const [fk, fv] of Object.entries(preTmpF)) {
      if (!fk || fk.startsWith("fg:")) continue;
      prePrefixedF[fk.includes(":") ? fk : `0:${fk}`] = fv;
    }
    const preJobSplit = splitEntityFormulasAndNotes({
      entityType: "job",
      record: { custom_formulas: prePrefixedF, cell_notes: {} },
      tabName: effectiveTab,
    });
    const preEval = syncAndEvaluatePureJobFormulas_({
      tabName: effectiveTab,
      job: {
        is_job_costing: true,
        revenue: parsedRev,
        start_date: resolvedStartStr,
        end_date: resolvedEndDate,
        jc_start_date: "",
        jc_end_date: "",
        jc_fixed_variable: "",
        jc_job_revenue: null,
        jc_contractor_costs: preContractorVal,
        jc_external_costs: preExternalVal,
        jc_prop_succ_fee_pct: null,
        jc_prop_succ_fee_rec: "",
        raw_scalars: preRawScalars,
        custom_formulas: prePrefixedF,
        field_formulas: preJobSplit.fieldFormulas,
      },
      tenantKeyInfo: tkiForJc || {},
      realParentRow1: 2,
    });
    preEvalJcJob = preEval?.job || null;
    if (preEvalJcJob) {
      if (typeof preEvalJcJob.revenue === "number" && Number.isFinite(preEvalJcJob.revenue)) parsedRev = preEvalJcJob.revenue;
      if (typeof preEvalJcJob.direct_costs === "number" && Number.isFinite(preEvalJcJob.direct_costs)) parsedDir = preEvalJcJob.direct_costs;
    }
  }

  const invArrRaw = Array.isArray(jobData?.invoices) ? jobData.invoices : [];
  const finalInvoicesList = [];
  invArrRaw.forEach((inv, idx) => {
    const amt = parseFloat(inv.amount) || 0;
    const rechAmt = isConfTarget ? Math.round((parseFloat(inv.ofWhichRechgd) || 0) * 100) / 100 : 0;
    const costMonth = isConfTarget && rechAmt > 0 ? sanitizeFormulaInput(String(inv.costMonth || "").trim()) : "";
    const ref = sanitizeFormulaInput(stripSheetTextEscape(inv.invoiceNo || ""));
    const sent = toSheetDateFormat(inv.sentDate);
    let days = clientDefaultDays;
    if (inv.daysToPay !== undefined && inv.daysToPay !== null && inv.daysToPay !== "") {
      const sDays = String(inv.daysToPay).trim();
      if (!/^[0-9]{4}[-/]/.test(sDays) && !/[A-Za-z]{3}/.test(sDays)) {
        const p = parseInt(sDays.replace(/[^\d-]/g, ""), 10);
        if (!Number.isNaN(p) && p >= 0 && p <= 365) days = p;
      }
    }
    const st = sanitizeFormulaInput(canonicalizeInvoiceStatus(inv.status) || "");
    if (amt > 0 || rechAmt > 0 || ref || sent || st) {
      const rowOffset = inv.rowOffset !== undefined ? inv.rowOffset : Math.floor(idx / 3);
      const slotNum = inv.slotNum || ((idx % 3) + 1);
      finalInvoicesList.push({ rowOffset, slotNum, amt, ref, sent, days, st, ofWhichRechgd: rechAmt, costMonth });
    }
  });

  const expArrRaw = Array.isArray(jobData?.expenses) ? jobData.expenses : [];
  const finalExpensesList = [];
  expArrRaw.forEach((exp, idx) => {
    const desc = sanitizeFormulaInput(exp.description || "");
    const amt = parseFloat(exp.amount) || 0;
    const vatVal = sanitizeFormulaInput(exp.vat || "No");
    const dt = toSheetDateFormat(exp.date);
    let dp = clientDefaultDays;
    if (exp.daysToPay !== undefined && exp.daysToPay !== null && exp.daysToPay !== "") {
      const sDp = String(exp.daysToPay).trim();
      if (!/^[0-9]{4}[-/]/.test(sDp) && !/[A-Za-z]{3}/.test(sDp)) {
        const p = parseInt(sDp.replace(/[^\d-]/g, ""), 10);
        if (!Number.isNaN(p) && p >= 0 && p <= 365) dp = p;
      }
    }
    const st = sanitizeFormulaInput(canonicalizeExpenseStatus(exp.status) || "");
    const txId = sanitizeFormulaInput(exp.transactionId || "");
    if (amt > 0 || desc || dt || txId) {
      const rowOffset = exp.rowOffset !== undefined ? exp.rowOffset : Math.floor(idx / 3);
      const slotNum = exp.slotNum || ((idx % 3) + 1);
      finalExpensesList.push({ rowOffset, slotNum, desc, amt, vatVal, dt, dp, st, txId });
    }
  });

  const isPipelineFixedRetainer =
    !isConfTarget &&
    isRetainerJob &&
    !parseVariableRetainerTag(jobData.unevenSplit || jobData.splitStr);
  const inherited = sanitizeInheritedPlaceholderDefaults(jobData?.inheritedPlaceholderDefaults);

  const billableRev = Math.round((parsedRev + parsedRechgd) * 100) / 100;
  if (
    (finalInvoicesList.length === 0 && billableRev > 0) ||
    (finalExpensesList.length === 0 && parsedDir > 0)
  ) {
    const { calculateRevenueSplit, generateAutoPlaceholderRef_ } = await import("./workspaces.js");
    if (finalInvoicesList.length === 0 && billableRev > 0) {
      const startDate = jobData.startDate ? parseSheetDate(jobData.startDate) : new Date();
      const endDate = jobData.endDate ? parseSheetDate(jobData.endDate) : startDate;
      let allocations;
      if (isPipelineFixedRetainer) {
        const defaultInvDay = parseInt(effectiveTols?.retainerInvoiceDay, 10) > 0 ? parseInt(effectiveTols.retainerInvoiceDay, 10) : 28;
        const retInvDay = inherited?.invoiceSendDay || defaultInvDay;
        const baseD = startDate instanceof Date && !Number.isNaN(startDate.getTime()) ? startDate : new Date();
        const maxD = new Date(baseD.getFullYear(), baseD.getMonth() + 1, 0).getDate();
        let invDate = new Date(baseD.getFullYear(), baseD.getMonth(), Math.min(retInvDay, maxD));
        const now = new Date();
        const curMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        if (invDate < curMonthStart) invDate = new Date(now.getFullYear(), now.getMonth(), 5);
        allocations = [{ date: invDate, amt: parsedRev }];
      } else {
        allocations = parsedRev > 0
          ? calculateRevenueSplit(parsedRev, effectiveTols?.invoiceLogicMode || "50-50", startDate, endDate, effectiveTols?.retainerInvoiceDay || 28, 0)
          : [{ date: endDate || startDate, amt: 0 }];
      }
      if (parsedRechgd > 0 && allocations.length > 0) {
        allocations[allocations.length - 1].amt = Math.round(((allocations[allocations.length - 1].amt || 0) + parsedRechgd) * 100) / 100;
      }
      const invDaysDefault = inherited?.invoiceDaysToPay ?? clientDefaultDays;
      allocations.forEach((alloc, idx) => {
        const isLast = idx === allocations.length - 1;
        finalInvoicesList.push({
          rowOffset: Math.floor(idx / 3),
          slotNum: (idx % 3) + 1,
          amt: alloc.amt,
          ref: generateAutoPlaceholderRef_("PLACE-INV"),
          sent: toSheetDateFormat(alloc.date),
          days: invDaysDefault,
          st: "",
          ofWhichRechgd: isConfTarget && isLast && parsedRechgd > 0 ? parsedRechgd : 0,
          costMonth: "",
        });
      });
    }

    if (finalExpensesList.length === 0 && parsedDir > 0) {
      const startDate = jobData.startDate ? parseSheetDate(jobData.startDate) : new Date();
      const endDate = jobData.endDate ? parseSheetDate(jobData.endDate) : startDate;
      let allocations;
      let placeholderDesc = "Placeholder - Direct cost";
      if (isPipelineFixedRetainer) {
        const defaultExpDay = parseInt(effectiveTols?.retainerExpenseDay, 10) > 0 ? parseInt(effectiveTols.retainerExpenseDay, 10) : 28;
        const retExpDay = inherited?.expenseRecDay || defaultExpDay;
        const baseD = startDate instanceof Date && !Number.isNaN(startDate.getTime()) ? startDate : new Date();
        const maxD = new Date(baseD.getFullYear(), baseD.getMonth() + 1, 0).getDate();
        let expDate = new Date(baseD.getFullYear(), baseD.getMonth(), Math.min(retExpDay, maxD));
        const now = new Date();
        const curMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
        if (expDate < curMonthStart) expDate = new Date(now.getFullYear(), now.getMonth(), 5);
        allocations = [{ date: expDate, amt: parsedDir }];
        placeholderDesc = "Placeholder Entry - Retainer Direct Cost";
      } else {
        allocations = calculateRevenueSplit(parsedDir, effectiveTols?.expenseLogicMode || "100 at start", startDate, endDate, effectiveTols?.retainerExpenseDay || 28, 0);
      }
      const expVatResolved = resolveDirectCostPlaceholderVat({
        directCostVatOverride: inherited?.directCostVat || "",
        defaultDirectCostVat: effectiveTols?.defaultDirectCostVat,
        jobVat: jobData.vat || "Yes",
      });
      const expDaysDefault = inherited?.expenseDaysToPay ?? clientDefaultDays;
      allocations.forEach((alloc, idx) => {
        finalExpensesList.push({
          rowOffset: Math.floor(idx / 3),
          slotNum: (idx % 3) + 1,
          desc: placeholderDesc,
          amt: alloc.amt,
          vatVal: sanitizeFormulaInput(expVatResolved),
          dt: toSheetDateFormat(alloc.date),
          dp: expDaysDefault,
          st: "",
          txId: generateAutoPlaceholderRef_("PLACE-EXP"),
        });
      });
    }
  }

  // Pack invoices and expenses slot indices 0..2 per rowOffset respecting non-empty ordering
  const maxInvRowOffset = finalInvoicesList.reduce((max, i) => Math.max(max, i.rowOffset), 0);
  const maxExpRowOffset = finalExpensesList.reduce((max, e) => Math.max(max, e.rowOffset), 0);
  const childRowCount = Math.max(maxInvRowOffset, maxExpRowOffset, 0);

  const tabType = effectiveTab === "Pipeline" ? "pipeline" : "confirmed";
  const bridgeOff = isClientSheetBridgeOff(sbCtx);
  const minTabRow = tabType === "pipeline" ? 6 : 2;
  let allocatedRows;
  if (bridgeOff) {
    allocatedRows = [minTabRow];
  } else {
    allocatedRows = await allocateSheetRowsAtomic(sbCtx, tabType, 1 + childRowCount, minTabRow, 500000);
  }
  const targetRow = allocatedRows[0];
  const r0Parent = targetRow - 1;
  let dbSheetRowNum = bridgeOff ? null : targetRow;
  let nextSortOrder = targetRow;
  if (bridgeOff) {
    const { data: maxSortRec } = await supabase
      .from("pulse_jobs")
      .select("sort_order")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", tabType)
      .order("sort_order", { ascending: false })
      .limit(1)
      .maybeSingle();
    nextSortOrder = (Number(maxSortRec?.sort_order) || 0) + 1;
  }

  const formattedClient = sanitizeFormulaInput(jobData.client || "");
  const formattedJobName = sanitizeFormulaInput(jobData.jobName || "");
  const formattedCode = sanitizeFormulaInput(jobData.projectCode || "");
  const formattedLeadSrc = sanitizeFormulaInput(jobData.leadSource || "");
  const formattedVat = sanitizeFormulaInput(jobData.vat || "Yes");
  const formattedType = sanitizeFormulaInput(jobData.projectRetainer || "Project");
  const formattedProdLine = sanitizeFormulaInput(jobData.productLine || "");

  const rawScalars = {};
  const tmpF = {};
  const extraFields = {};
  const scalarEntries = [
    [0, formattedClient],
    [1, formattedJobName],
    [2, formattedCode],
    [3, formattedDateConf],
    [4, formattedLeadSrc],
    [34, formattedVat],
    [35, formattedType],
    [36, formattedProdLine],
  ];
  if (isConfTarget && jobData.rechargedExpenses !== undefined && String(jobData.rechargedExpenses).trim() !== "") {
    scalarEntries.push([17, parsedRechgd]);
  }
  if (rawSplitInput) {
    scalarEntries.push([30, rawSplitInput]);
  }
  const formattedLikeColJ = isJobCosting && effectiveTab === "Pipeline" && formattedLikelihood &&
    isJobCostingColJLikelihoodFormula(bp?.formulas_grid?.[1]?.[39] || "");
  if (effectiveTab === "Pipeline" && formattedLikelihood) {
    if (formattedLikeColJ) {
      scalarEntries.push([9, formattedLikelihood], [39, `=J${targetRow}`]);
    } else {
      scalarEntries.push([39, formattedLikelihood]);
    }
  }

  let jcStart = "";
  let jcEnd = "";
  let jcFixedVar = "";
  let jcRev = null;
  let jcLikel = formattedLikeColJ ? parseNullableLikelihood_(formattedLikelihood) : null;
  let jcContractor = null;
  let jcExt = null;
  let jcPct = null;
  let jcRec = "";
  let jcInvNo = "";

  if (isJobCosting) {
    scalarEntries.push(
      [32, parsedRev],
      [37, resolvedStartStr],
      [38, resolvedEndDate]
    );
    const hasExplicitContractor =
      (jobData.contractorCosts !== undefined && String(jobData.contractorCosts).trim() !== "") ||
      (jobData.contractorCosts === undefined && parsedDir > 0);
    if (hasExplicitContractor) {
      const cVal = jobData.contractorCosts !== undefined
        ? (parseFloat(String(jobData.contractorCosts).replace(/[£$€,\s]/g, "")) || 0)
        : parsedDir;
      jcContractor = cVal;
      scalarEntries.push([10, cVal]);
    }
    if (jobData.externalCosts !== undefined && String(jobData.externalCosts).trim() !== "") {
      jcExt = parseFloat(String(jobData.externalCosts).replace(/[£$€,\s]/g, "")) || 0;
      scalarEntries.push([16, jcExt]);
    }
    const jcFormulas = getJobCostingRowFormulasLetterMap(effectiveTab, targetRow, {
      hasExplicitContractorCosts: hasExplicitContractor,
      commissionsEnabled: Boolean(tkiForJc?.key_info_extra?.commissions?.enabled),
    });
    for (const [fCol, fStr] of Object.entries(jcFormulas)) {
      const cIdx = colLetterToNum(fCol) - 1;
      scalarEntries.push([cIdx, fStr]);
    }
  } else {
    scalarEntries.push(
      [32, parsedRev],
      [33, parsedDir],
      [37, resolvedStartStr],
      [38, resolvedEndDate]
    );
  }

  const prefixedF = {};
  for (const [colIdx, val] of scalarEntries) {
    applyNormalizedCellWrite_(rawScalars, tmpF, String(colIdx), effectiveTab, r0Parent, colIdx, val);
  }
  for (const [fk, fv] of Object.entries(tmpF)) {
    if (!fk || fk.startsWith("fg:")) continue;
    prefixedF[fk.includes(":") ? fk : `0:${fk}`] = fv;
  }

  if (childRowCount > 0) {
    for (let c = 1; c <= childRowCount; c++) {
      extraFields[`${c}:0`] = formattedClient;
      extraFields[`${c}:1`] = formattedJobName;
      extraFields[`${c}:34`] = formattedVat;
    }
  }

  const safeAddedSource = normalizeClientJobCreationOrigin(addedSource || jobData?.creationOrigin, "manual");
  const addedMeta = buildJobAddedMeta(safeAddedSource);
  extraFields._addedMeta = addedMeta;

  const jobSplit = splitEntityFormulasAndNotes({
    entityType: "job",
    record: { custom_formulas: prefixedF, cell_notes: {} },
    tabName: effectiveTab,
  });

  const finalEvalRes = isJobCosting || isStage2Pure
    ? syncAndEvaluatePureJobFormulas_({
        tabName: effectiveTab,
        job: {
          is_job_costing: isJobCosting,
          customer_name: String(jobData.client || "").trim(),
          job_name: String(jobData.jobName || "").trim(),
          project_code: String(jobData.projectCode || "").trim(),
          date_confirmed: formattedDateConf,
          vat_applicable: formattedVat,
          job_type: formattedType,
          start_date: resolvedStartStr,
          end_date: resolvedEndDate,
          revenue: parsedRev,
          direct_costs: parsedDir,
          recharged_expenses: parsedRechgd,
          jc_start_date: jcStart,
          jc_end_date: jcEnd,
          jc_fixed_variable: jcFixedVar,
          jc_job_revenue: jcRev,
          jc_likelihood_input: jcLikel,
          jc_contractor_costs: jcContractor,
          jc_external_costs: jcExt,
          jc_prop_succ_fee_pct: jcPct,
          jc_prop_succ_fee_rec: jcRec,
          jc_inv_no: jcInvNo,
          raw_scalars: rawScalars,
          custom_formulas: prefixedF,
          field_formulas: jobSplit.fieldFormulas,
        },
        tenantKeyInfo: tkiForJc || tkiDirect || {},
        realParentRow1: targetRow,
      })
    : null;
  const evalJobOut = finalEvalRes?.job || null;
  if (evalJobOut) {
    if (typeof evalJobOut.revenue === "number" && Number.isFinite(evalJobOut.revenue)) parsedRev = evalJobOut.revenue;
    if (typeof evalJobOut.direct_costs === "number" && Number.isFinite(evalJobOut.direct_costs)) parsedDir = evalJobOut.direct_costs;
    if (evalJobOut.jc_contractor_costs !== undefined && evalJobOut.jc_contractor_costs !== null) {
      jcContractor = evalJobOut.jc_contractor_costs;
    }
  }

  const jobPayload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    tab_type: tabType,
    retainer_series_id: null,
    retainer_period_ym: "",
    sort_order: nextSortOrder,
    sheet_row_num: dbSheetRowNum,
    sheet_child_row_count: childRowCount,
    customer_name: String(jobData.client || "").trim(),
    job_name: String(jobData.jobName || "").trim(),
    project_code: String(jobData.projectCode || "").trim(),
    lead_owner: "",
    date_confirmed: formattedDateConf,
    lead_source: String(jobData.leadSource || "").trim(),
    uneven_split: String(rawSplitInput || "").trim(),
    revenue: parsedRev,
    direct_costs: parsedDir,
    recharged_expenses: parsedRechgd,
    vat_applicable: formattedVat,
    job_type: formattedType,
    product_line: formattedProdLine,
    start_date: evalJobOut?.start_date || resolvedStartStr,
    end_date: evalJobOut?.end_date || resolvedEndDate,
    no_end_date: isNoEndDateSentinel(evalJobOut?.end_date || resolvedEndDate),
    likelihood_pct: effectiveTab === "Pipeline" ? (formattedLikelihood ? parseNullableLikelihood_(formattedLikelihood) : null) : null,
    copied_to_confirmed: "",
    is_job_costing: isJobCosting,
    jc_start_date: jcStart,
    jc_end_date: jcEnd,
    jc_fixed_variable: jcFixedVar,
    jc_job_revenue: jcRev,
    jc_likelihood_input: jcLikel,
    jc_contractor_costs: jcContractor,
    jc_external_costs: jcExt,
    jc_prop_succ_fee_pct: jcPct,
    jc_prop_succ_fee_rec: jcRec,
    jc_inv_no: jcInvNo,
    raw_scalars: evalJobOut?.raw_scalars || rawScalars,
    custom_formulas: prefixedF,
    field_formulas: jobSplit.fieldFormulas,
    ...(isStage2Pure && evalJobOut ? { semantic_formulas: evalJobOut.semantic_formulas } : {}),
    extra_fields: extraFields,
    cell_notes: {},
    field_notes: jobSplit.fieldNotes,
  };

  const { data: insertedJob, error: insJobErr } = await supabase
    .from("pulse_jobs")
    .insert(jobPayload)
    .select("*")
    .single();
  if (insJobErr) throw new Error(`Failed inserting new job: ${insJobErr.message}`);

  const { invFkByRef, expFkByExtId } = await resolveSlotFkMapsDirect_(supabase, sbCtx.clientId, {
    invoiceRefs: finalInvoicesList.filter((i) => !isPlaceholderInvoice(i.ref, i.st)).map((i) => i.ref),
    expenseIds: finalExpensesList.filter((e) => !isPlaceholderExpense(e.txId, e.desc, e.st)).map((e) => e.txId),
  });

  const invDefs = INVOICE_SLOT_DEFS[effectiveTab] || INVOICE_SLOT_DEFS.Confirmed;
  const invoiceRows = [];
  finalInvoicesList.forEach((inv, idx) => {
    const slotIndex = Math.max(0, Math.min(2, (Number(inv.slotNum) || 1) - 1));
    const def = invDefs[slotIndex];
    if (!def) return;
    const isPhInv = isPlaceholderInvoice(inv.ref, inv.st);
    const cellArr = isConfTarget
      ? [inv.amt, inv.ref, inv.sent, inv.days, inv.st, inv.ofWhichRechgd > 0 ? inv.ofWhichRechgd : "", inv.costMonth]
      : def.colCount === 7
        ? [inv.amt, inv.ref, inv.sent, inv.days, inv.st, "", ""]
        : [inv.amt, inv.ref, inv.sent, inv.days, inv.st];
    const rawCells = [];
    const tmpObj = {};
    const tmpInvF = {};
    cellArr.forEach((cv, rel) => {
      const n = applyNormalizedCellWrite_(tmpObj, tmpInvF, String(rel), effectiveTab, r0Parent + inv.rowOffset, def.startCol + rel, cv);
      rawCells.push(n.value);
    });
    const invSplit = splitEntityFormulasAndNotes({
      entityType: "job_invoice",
      record: { custom_formulas: tmpInvF, cell_notes: {} },
      tabName: effectiveTab,
    });
    const refLow = String(inv.ref || "").trim().toLowerCase();
    invoiceRows.push({
      job_id: insertedJob.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      accounting_invoice_id: !isPhInv && refLow ? (invFkByRef.get(refLow) || null) : null,
      row_offset: inv.rowOffset,
      slot_index: slotIndex,
      slot_order: idx,
      amount: inv.amt,
      invoice_ref: inv.ref,
      send_date: inv.sent,
      days_to_pay: inv.days,
      status: inv.st,
      of_which_recharged: inv.ofWhichRechgd,
      cost_month: inv.costMonth,
      description: "",
      is_placeholder: isPhInv,
      raw_cells: rawCells,
      custom_formulas: tmpInvF,
      field_formulas: invSplit.fieldFormulas,
      cell_notes: {},
      field_notes: invSplit.fieldNotes,
    });
  });

  if (invoiceRows.length > 0) {
    const { error: invErr } = await supabase.from("pulse_job_invoices").insert(invoiceRows);
    if (invErr) throw new Error(`Failed inserting job invoices: ${invErr.message}`);
  }

  const expenseRows = [];
  finalExpensesList.forEach((exp, idx) => {
    const slotIndex = Math.max(0, Math.min(2, (Number(exp.slotNum) || 1) - 1));
    const def = EXPENSE_SLOT_DEFS[slotIndex];
    if (!def) return;
    const isPhExp = isPlaceholderExpense(exp.txId, exp.desc, exp.st);
    const rawCells = [];
    const tmpObj = {};
    const tmpExpF = {};
    [exp.desc, exp.amt, exp.vatVal, exp.dt, exp.dp, exp.st, exp.txId].forEach((cv, rel) => {
      const n = applyNormalizedCellWrite_(tmpObj, tmpExpF, String(rel), effectiveTab, r0Parent + exp.rowOffset, def.startCol + rel, cv);
      rawCells.push(n.value);
    });
    const expSplit = splitEntityFormulasAndNotes({
      entityType: "job_expense",
      record: { custom_formulas: tmpExpF, cell_notes: {} },
      tabName: effectiveTab,
    });
    const extLow = String(exp.txId || "").trim().toLowerCase();
    expenseRows.push({
      job_id: insertedJob.id,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      accounting_direct_cost_id: !isPhExp && extLow ? (expFkByExtId.get(extLow) || null) : null,
      row_offset: exp.rowOffset,
      slot_index: slotIndex,
      slot_order: idx,
      description: exp.desc,
      amount: exp.amt,
      vat_applicable: exp.vatVal,
      received_date: exp.dt,
      days_to_pay: exp.dp,
      status: exp.st,
      external_app_id: exp.txId,
      is_placeholder: isPhExp,
      raw_cells: rawCells,
      custom_formulas: tmpExpF,
      field_formulas: expSplit.fieldFormulas,
      cell_notes: {},
      field_notes: expSplit.fieldNotes,
    });
  });

  if (expenseRows.length > 0) {
    const { error: expErr } = await supabase.from("pulse_job_expenses").insert(expenseRows);
    if (expErr) throw new Error(`Failed inserting job expenses: ${expErr.message}`);
  }
  if (effectiveTab === "Confirmed") {
    await initConfirmedJobBookingsSafe({ supabase, sbCtx, jobId: insertedJob.id, preloadedJob: insertedJob, sessionUser, sourceOrigin, bookingOptions });
  }
  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: effectiveTab, jobId: insertedJob.id, repackSlots: true });
  if (!skipCommit) {
    await commitDirectRelationalProjectionToEngine_(sbCtx, [effectiveTab], { deferComparisonRecompute, ...(isStage2Pure ? { onlyCrossJobFormulas: true, editedJobId: insertedJob.id } : {}) });
  }

  const totalInvoicedAmt = finalInvoicesList.reduce((sum, i) => sum + (parseFloat(i.amt) || 0), 0);
  const totalExpensesAmt = finalExpensesList.reduce((sum, e) => sum + (parseFloat(e.amt) || 0), 0);

  const nonRetainerRows = [];
  for (let rIdx = 0; rIdx <= childRowCount; rIdx++) {
    const thisRowNum = targetRow + rIdx;
    const isParent = rIdx === 0;
    const rowInvoices = finalInvoicesList.filter((i) => i.rowOffset === rIdx);
    const rowExpenses = finalExpensesList.filter((e) => e.rowOffset === rIdx);

    const invoiceSlots = [1, 2, 3].map((n) => {
      const inv = rowInvoices.find((i) => i.slotNum === n) || null;
      return {
        slotNum: n,
        rowOffset: rIdx,
        amount: inv?.amt ? `£${parseFloat(inv.amt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
        ref: inv?.ref || "",
        sentDate: inv?.sent || "",
        daysToPay: inv?.days !== undefined ? String(inv.days) : "",
        status: inv?.st ? canonicalizeInvoiceStatus(inv.st) : "",
        ofWhichRechgd:
          isConfTarget && inv?.ofWhichRechgd > 0
            ? `£${parseFloat(inv.ofWhichRechgd).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
            : "",
        costMonth: isConfTarget && inv?.ofWhichRechgd > 0 ? inv?.costMonth || "" : "",
        highlighted: false,
        note: "",
      };
    });

    const expenseSlots = [1, 2, 3].map((n) => {
      const exp = rowExpenses.find((e) => e.slotNum === n) || null;
      return {
        slotNum: n,
        rowOffset: rIdx,
        description: exp?.desc || "",
        amount: exp?.amt ? `£${parseFloat(exp.amt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "",
        vat: exp?.vatVal || "",
        date: exp?.dt || "",
        daysToPay: exp?.dp !== undefined ? String(exp.dp) : "",
        status: exp?.st ? canonicalizeExpenseStatus(exp.st) : "",
        transactionId: exp?.txId || "",
        highlighted: false,
        note: "",
      };
    });

    if (isParent) {
      nonRetainerRows.push({
        rowNum: thisRowNum,
        isParent: true,
        tabName: effectiveTab,
        note: "",
        client: formattedClient,
        jobName: formattedJobName,
        projectCode: formattedCode,
        dateConf: formattedDateConf,
        leadSrc: formattedLeadSrc,
        unevenSplit: rawSplitInput,
        rechargedExpenses:
          isConfTarget && parsedRechgd > 0
            ? `£${parsedRechgd.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
            : "",
        revenue: `£${parsedRev.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        directCosts: `£${parsedDir.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        vat: formattedVat,
        projectRetainer: formattedType,
        prodLine: formattedProdLine,
        startDate: resolvedStartStr,
        endDate: resolvedEndDate,
        likelihood: formattedLikelihood,
        copiedToConf: effectiveTab === "Pipeline" ? "" : null,
        leftToInvoice: `£${Math.max(0, parsedRev + parsedRechgd - totalInvoicedAmt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        costsOutstanding: `£${Math.max(0, parsedDir - totalExpensesAmt).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
        invoiceSlots,
        expenseSlots,
      });
    } else {
      nonRetainerRows.push({
        rowNum: thisRowNum,
        isParent: false,
        tabName: effectiveTab,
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

  return {
    handled: true,
    success: true,
    targetRow,
    targetTab: effectiveTab,
    childRowCount,
    jobUuid: insertedJob.id,
    backgroundProvisioning: false,
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    writtenInvoicesCount: finalInvoicesList.length,
    writtenExpensesCount: finalExpensesList.length,
    newJob: {
      id: `${effectiveTab.toLowerCase()}_${targetRow}`,
      jobUuid: insertedJob.id,
      tabName: effectiveTab,
      status: effectiveTab,
      client: formattedClient,
      jobName: formattedJobName,
      projectCode: formattedCode,
      addedAt: addedMeta.at,
      addedSource: addedMeta.source,
      createdAt: insertedJob.created_at || addedMeta.at,
      copiedToConf: effectiveTab === "Pipeline" ? "" : null,
      note: "",
      rows: nonRetainerRows,
    },
  };
}

export async function updateInvoiceSlotDirect({
  clientSheetId,
  clientName,
  targetTab = "Confirmed",
  rowNum,
  slotNum,
  jobUuid = null,
  invoiceUuid = null,
  invoice,
  deleteSlot = false,
  createNewRow = false,
  updateJobRevenue = false,
  newJobRevenue = undefined,
  keepJobRevenue = false,
  unlinkExternalRevenue = false,
  updateJobRecharged = false,
  newJobRecharged = undefined,
  updateClientName = false,
  newClientName = "",
  invoiceRef = "",
  jobClient = "",
  jobName = "",
  fromTriage = false,
  masterSheetId = "",
  sessionUser = null,
  sourceOrigin = "pma",
  bookingOptions = null,
}) {
  if (!deleteSlot && !invoice) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const resolved = await resolveJobAndSlotDirect_({
    sbCtx,
    supabase,
    tabName: targetTab,
    jobUuid,
    itemUuid: invoiceUuid,
    entityTable: "pulse_job_invoices",
    rowNum,
    slotNum,
    jobClient,
    jobName,
    allowFallbackByNames: Boolean(jobClient || jobName),
  });

  let { effectiveTab, parsedRow, parsedSlot, job, existingSlot } = resolved;

  // If invoiceRef provided, scan across tenant jobs on effectiveTab with local row/job priority
  const cleanTargetRef = String(invoiceRef || "").trim().toLowerCase();
  let refMatchOverride = null;
  if (cleanTargetRef && !createNewRow) {
    const tabType = effectiveTab === "Pipeline" ? "pipeline" : "confirmed";
    const { data: allInvRows } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("*, pulse_jobs!inner(id, tab_type, sheet_row_num)")
        .eq("client_id", sbCtx.clientId)
        .eq("pulse_jobs.tab_type", tabType)
        .order("id", { ascending: true })
    );
    const rowOfInv = (r) => {
      const pRow = parseValidSheetRow_(r?.pulse_jobs?.sheet_row_num);
      return pRow !== null ? pRow + Number(r.row_offset || 0) : null;
    };
    const refMatches = (allInvRows || [])
      .filter((r) => String(r.invoice_ref || "").trim().toLowerCase() === cleanTargetRef)
      .sort((a, b) => {
        const ra = rowOfInv(a) ?? 999999;
        const rb = rowOfInv(b) ?? 999999;
        if (ra !== rb) return ra - rb;
        return Number(a.slot_index || 0) - Number(b.slot_index || 0);
      });
    const targetInvId = existingSlot?.id || (invoiceUuid && UUID_REGEX.test(String(invoiceUuid)) ? String(invoiceUuid) : null);
    const hasParsedRow = !Number.isNaN(parsedRow) && parsedRow >= 2;
    const hasParsedSlot = !Number.isNaN(parsedSlot) && parsedSlot >= 1 && parsedSlot <= 3;
    let matchingInv = null;
    if (targetInvId) {
      matchingInv = refMatches.find((r) => r.id === targetInvId) || null;
    }
    if (!matchingInv && job?.id) {
      const sameJobMatches = refMatches.filter((r) => r.job_id === job.id);
      if (sameJobMatches.length > 0) {
        if (hasParsedRow) {
          matchingInv =
            sameJobMatches.find((r) => rowOfInv(r) === parsedRow && (!hasParsedSlot || Number(r.slot_index) + 1 === parsedSlot)) ||
            sameJobMatches.find((r) => rowOfInv(r) === parsedRow) ||
            null;
        }
        if (!matchingInv && hasParsedSlot) {
          matchingInv = sameJobMatches.find((r) => Number(r.slot_index) + 1 === parsedSlot) || null;
        }
        if (!matchingInv && hasParsedRow) {
          let bestDist = Infinity;
          for (const r of sameJobMatches) {
            const rr = rowOfInv(r);
            if (rr === null) continue;
            const d = Math.abs(rr - parsedRow);
            if (d < bestDist) {
              bestDist = d;
              matchingInv = r;
            }
          }
        }
        if (!matchingInv) matchingInv = sameJobMatches[0];
      }
    }
    const hasExplicitJobTarget = Boolean(
      job?.id || String(jobUuid || "").trim()
    );
    if (!matchingInv && !hasExplicitJobTarget && hasParsedRow) {
      matchingInv = refMatches.find((r) => rowOfInv(r) === parsedRow) || null;
      if (!matchingInv) {
        let bestDist = Infinity;
        for (const r of refMatches) {
          const rr = rowOfInv(r);
          if (rr === null) continue;
          const d = Math.abs(rr - parsedRow);
          if (d <= 35 && d < bestDist) {
            bestDist = d;
            matchingInv = r;
          }
        }
      }
    }
    if (!matchingInv && !hasExplicitJobTarget) matchingInv = refMatches[0] || null;
    if (matchingInv && job?.id && matchingInv.job_id !== job.id) {
      matchingInv = null;
    }
    if (matchingInv) {
      if (!job?.id) {
        const { data: matchedJob } = await supabase
          .from("pulse_jobs")
          .select("*")
          .eq("id", matchingInv.job_id)
          .eq("client_id", sbCtx.clientId)
          .maybeSingle();
        if (matchedJob?.id) job = matchedJob;
      }
      refMatchOverride = {
        rowOffset: Number(matchingInv.row_offset) || 0,
        slotNum: Number(matchingInv.slot_index) + 1,
        invoiceId: matchingInv.id,
      };
    } else if (deleteSlot) {
      return {
        handled: true,
        success: true,
        alreadyDeleted: true,
        message: "Invoice reference was not found on this job. It appears to have already been removed.",
      };
    }
  }

  if (!job?.id) return { handled: false };
  if (!parsedSlot || parsedSlot < 1 || parsedSlot > 3) parsedSlot = 1;
  const singleInvParentRow = parseValidSheetRow_(job.sheet_row_num);
  const singleInvOffset = existingSlot ? Number(existingSlot.row_offset || 0) : (singleInvParentRow !== null && parsedRow >= singleInvParentRow ? parsedRow - singleInvParentRow : 0);

  const tolerRes = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const { resolveLiveInvoiceSlot_ } = await import("./workspaces.js");
  const beforeInvSlotBooking = await captureConfirmedJobBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, job, tabName: effectiveTab });

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: effectiveTab,
    job,
    normalizeKind: "invoice",
    extraChildRows: createNewRow ? 1 : 0,
    tolerances: tolerRes,
    repackSlots: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, notesGrid, headerRow, writeCell, appendVirtualChildRow }) => {
      const isConfTab = effectiveTab === "Confirmed";
      let vTargetRowNum = createNewRow
        ? group.lastRowNum
        : Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, singleInvOffset)));
      let vTargetSlotNum = createNewRow ? 1 : parsedSlot;

      if (refMatchOverride) {
        vTargetRowNum = 2 + refMatchOverride.rowOffset;
        vTargetSlotNum = refMatchOverride.slotNum;
      } else if (!deleteSlot && !createNewRow && invoice) {
        const liveResolved = await resolveLiveInvoiceSlot_(
          null,
          sbCtx.clientSheetId || "",
          effectiveTab,
          group.allRowNums,
          vTargetRowNum,
          vTargetSlotNum,
          invoice,
          {
            preferRequestedIfValid: !fromTriage,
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
          vTargetRowNum = liveResolved.rowNum;
          vTargetSlotNum = liveResolved.slotNum;
        }
      }

      const deletedRowSnapshot = valuesGrid[vTargetRowNum - 1]
        ? [...valuesGrid[vTargetRowNum - 1]]
        : null;
      const baseCol = vTargetSlotNum === 1 ? 41 : vTargetSlotNum === 2 ? 48 : 55;
      const deletedSlotRef = deletedRowSnapshot
        ? String(deletedRowSnapshot[baseCol + 1] ?? "").trim()
        : "";

      const isInvPlaceholder = !deleteSlot && invoice && (
        isPlaceholderInvoice(invoice.invoiceNo, invoice.status) ||
        !String(invoice.invoiceNo || "").trim()
      );
      const sanitizedInvStatus = (!deleteSlot && invoice)
        ? (isInvPlaceholder || String(invoice.status || "").trim().toLowerCase() === "placeholder"
          ? ""
          : (canonicalizeInvoiceStatus(invoice.status) || ""))
        : "";
      const formattedSentDate = (!deleteSlot && invoice?.sentDate)
        ? (toSheetDateFormat(invoice.sentDate) || invoice.sentDate)
        : "";
      const hasRechFieldsUpdate = isConfTab && !deleteSlot && invoice && (invoice.ofWhichRechgd !== undefined || invoice.costMonth !== undefined);
      const writeFull7Cols = isConfTab && (deleteSlot || hasRechFieldsUpdate);
      const cleanInvAmt = !deleteSlot ? (parseFloat(String(invoice?.amount ?? "0").replace(/[£$€,\s]/g, "")) || 0) : 0;
      const rawRechNum = (!deleteSlot && hasRechFieldsUpdate)
        ? Math.round((parseFloat(String(invoice.ofWhichRechgd ?? "").replace(/[£$€,\s]/g, "")) || 0) * 100) / 100
        : 0;
      const parsedRechNum = cleanInvAmt < -0.005 ? rawRechNum : Math.max(0, rawRechNum);
      const rechCellVal = Math.abs(parsedRechNum) > 0.004 ? parsedRechNum : "";
      const existingCmVal = valuesGrid[vTargetRowNum - 1]?.[baseCol + 6] ?? "";
      const cmCellVal = (hasRechFieldsUpdate && Math.abs(parsedRechNum) > 0.004 && invoice.costMonth !== undefined)
        ? sanitizeFormulaInput(String(invoice.costMonth || "").trim())
        : (hasRechFieldsUpdate && Math.abs(parsedRechNum) > 0.004 && invoice.costMonth === undefined
          ? existingCmVal
          : "");
      const rawDaysToPay = invoice?.daysToPay;
      const parsedDaysToPay =
        rawDaysToPay !== undefined && rawDaysToPay !== null && String(rawDaysToPay).trim() !== ""
          ? Number(rawDaysToPay)
          : NaN;
      const effectiveDaysToPay = Number.isFinite(parsedDaysToPay) ? parsedDaysToPay : 30;
      const values = deleteSlot
        ? (isConfTab ? ["", "", "", "", "", "", ""] : ["", "", "", "", ""])
        : [
          cleanInvAmt,
          stripSheetTextEscape(invoice.invoiceNo || ""),
          formattedSentDate,
          effectiveDaysToPay,
          sanitizeFormulaInput(sanitizedInvStatus),
          ...(writeFull7Cols ? [rechCellVal, cmCellVal] : []),
        ];

      for (let k = 0; k < values.length; k++) {
        writeCell(vTargetRowNum - 1, baseCol + k, values[k]);
      }
      const notesChanged = deleteSlot
        ? clearSlotNotesInVirtualGrid_(notesGrid, vTargetRowNum - 1, baseCol, values.length)
        : false;

      const cleanNewClientName = String(newClientName || "").trim();
      if (!deleteSlot && updateClientName && cleanNewClientName) {
        for (const r of group.allRowNums) {
          const existingA = String(valuesGrid?.[r - 1]?.[0] || "").trim();
          if (r === 2 || (createNewRow && r === vTargetRowNum) || existingA !== "") {
            writeCell(r - 1, 0, sanitizeFormulaInput(cleanNewClientName));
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
      if (updateJobRevenue && newJobRevenue !== undefined) {
        const rawRequestedBillable = parseFloat(String(newJobRevenue ?? "0").replace(/[£$€,\s]/g, "")) || 0;
        const isJobCosting = isJobCostingStyle({ headers: headerRow });
        const rechargedExp = isConfTab
          ? (parseFloat(String(valuesGrid?.[1]?.[17] || "0").replace(/[£$€,\s]/g, "")) || 0)
          : 0;
        let requestedBillable = rawRequestedBillable;
        if (!deleteSlot && !isInvPlaceholder) {
          const { realInvoiced, realFeeInvoiced } = sumRealInvoicesFromGridRows(valuesGrid, group.allRowNums);
          requestedBillable = reconcileIncreasedJobBillableTarget({
            requestedBillable: rawRequestedBillable,
            postPlacementRealInvoiced: realInvoiced,
            postPlacementRealFeeInvoiced: realFeeInvoiced,
            rechargedExpenses: rechargedExp,
            isVariableRetainer: isConfTab && isVariableRetainerRow(valuesGrid[1]),
            isFixedRetainer: isConfTab && isFixedScheduleRetainer(valuesGrid[1]),
            isCreditNotePlacement: Boolean(invoice?.isCreditNote || cleanInvAmt < -0.005),
          });
        }
        const pureFeeRevenue = Math.max(0, Math.round((requestedBillable - rechargedExp) * 100) / 100);
        if (isJobCosting) {
          writeCell(1, 8, pureFeeRevenue);
          writeCell(1, 32, `=if(I2=0,"",I2)`);
        } else {
          writeCell(1, 32, pureFeeRevenue);
        }
        effectiveRevenue = pureFeeRevenue;
      }

      let restoredPlaceholderSlot = null;
      if (deleteSlot && isConfTab && vTargetRowNum !== 2) {
        const parentRow = valuesGrid[1] || [];
        const isRetainerParent = isFixedScheduleRetainer(parentRow);
        const rowAfterDelete = valuesGrid[vTargetRowNum - 1] || [];
        const rowStillHasInvoice = [41, 48, 55].some((col) => {
          const a = parseFloat(String(rowAfterDelete[col] ?? "0").replace(/[£$€,\s]/g, "")) || 0;
          const rf = String(rowAfterDelete[col + 1] ?? "").trim();
          const snt = String(rowAfterDelete[col + 2] ?? "").trim();
          const st = String(rowAfterDelete[col + 4] ?? "").trim();
          return a > 0 || rf !== "" || snt !== "" || st !== "";
        });
        if (isRetainerParent && !rowStillHasInvoice) {
          const { buildRetainerChildPlaceholderSlot } = await import("./retainers.js");
          const retChildRows = group.allRowNums
            .filter((rn) => rn !== 2)
            .map((rn) => ({ rowNum: rn, row: valuesGrid[rn - 1] || [] }));
          const restored = buildRetainerChildPlaceholderSlot({
            parentRow,
            childRows: retChildRows,
            targetRowNum: vTargetRowNum,
            deletedRowSnapshot,
            tolerance: tolerRes,
            overrideMonthlyRevenue: effectiveRevenue,
          });
          if (restored) {
            restoredPlaceholderSlot = { rowNum: vTargetRowNum, ...restored.slot };
            for (let k = 0; k < restored.values.length; k++) {
              writeCell(vTargetRowNum - 1, 41 + k, restored.values[k]);
            }
          }
        }
      }

      const hasExtRevLink = Boolean(job?.extra_fields?._externalLinks?.revenue?.spreadsheetId);
      const shouldUnlinkExternalRevenue = Boolean(
        updateJobRevenue && (unlinkExternalRevenue || (isConfTab && isVariableRetainerRow(valuesGrid[1]) && hasExtRevLink))
      );

      let varRetUpdatedRev = undefined;
      if (isConfTab && !deleteSlot && !isInvPlaceholder && !updateJobRevenue && !keepJobRevenue && !hasExtRevLink && isVariableRetainerRow(valuesGrid[1])) {
        let realFeeTotal = 0;
        for (const rn of group.allRowNums) {
          const rArr = valuesGrid[rn - 1] || [];
          for (const bCol of [41, 48, 55]) {
            const amt = parseFloat(String(rArr[bCol] ?? "").replace(/[£$€,\s]/g, "")) || 0;
            const refStr = String(rArr[bCol + 1] ?? "").trim();
            const stStr = String(rArr[bCol + 4] ?? "").trim().toLowerCase();
            const rechAmt = parseFloat(String(rArr[bCol + 5] ?? "").replace(/[£$€,\s]/g, "")) || 0;
            if (amt !== 0 && !isPlaceholderInvoice(refStr, stStr) && stStr !== "draft") {
              realFeeTotal += amt < 0 ? amt - rechAmt : Math.max(0, amt - rechAmt);
            }
          }
        }
        realFeeTotal = Math.round(realFeeTotal * 100) / 100;
        const curRev = parseFloat(String(valuesGrid[1]?.[32] ?? "").replace(/[£$€,\s]/g, "")) || 0;
        if (realFeeTotal > 0 && Math.abs(realFeeTotal - curRev) > 0.01) {
          const isJC = isJobCostingStyle({ headers: headerRow });
          const revCol = isJC ? 8 : 32;
          const existingF = String(formulasGrid[1]?.[revCol] ?? "").trim();
          if (!existingF.startsWith("=")) {
            varRetUpdatedRev = realFeeTotal;
            effectiveRevenue = realFeeTotal;
            writeCell(1, revCol, realFeeTotal);
            if (isJC) {
              writeCell(1, 32, `=if(I2=0,"",I2)`);
              valuesGrid[1][32] = realFeeTotal;
            }
          }
        }
      }

      return {
        vTargetRowNum,
        vTargetSlotNum,
        deletedSlotRef,
        restoredPlaceholderSlot,
        effectiveRecharged,
        effectiveRevenue,
        varRetUpdatedRev,
        notesChanged,
        unlinkExternalRevenue: shouldUnlinkExternalRevenue,
        invRefWritten: !deleteSlot ? stripSheetTextEscape(invoice.invoiceNo || "") : "",
        effectiveBudgetOrRevenue: { invoice: effectiveRevenue },
      };
    },
  });

  if (!reconcRes?.handled) return { handled: false };
  await reconcileConfirmedJobBookingsAfterSafe({ supabase, sbCtx, jobId: reconcRes.job?.id || job.id, captured: beforeInvSlotBooking, sessionUser, sourceOrigin, bookingOptions });

  const m = reconcRes.mutRes || {};
  const realParentRow = parseValidSheetRow_(reconcRes.job.sheet_row_num);
  const rowDelta = realParentRow !== null ? realParentRow - 2 : 0;
  const realRowNum = realParentRow !== null ? Number(m.vTargetRowNum) + rowDelta : null;
  const { placeholderAdjustment, normalizedSlots } = remapNormResForResponse_(reconcRes.normRes, realParentRow || 2, 2);
  const remappedRestored = m.restoredPlaceholderSlot
    ? { ...m.restoredPlaceholderSlot, rowNum: realParentRow !== null ? Number(m.restoredPlaceholderSlot.rowNum) + rowDelta : null }
    : null;

  let finalInvUuid = existingSlot?.id || refMatchOverride?.invoiceId || null;
  if (!deleteSlot) {
    const relocTarget = (reconcRes.normRes?.relocations || []).find(
      (r) => !r.isEmpty && Number(r.fromRow) === Number(m.vTargetRowNum) && Number(r.fromSlot) === Number(m.vTargetSlotNum)
    );
    const lookupVRow = relocTarget ? Number(relocTarget.toRow) : Number(m.vTargetRowNum);
    const lookupVSlot = relocTarget ? Number(relocTarget.toSlot) : Number(m.vTargetSlotNum);
    const matchedPersisted =
      (reconcRes.persistedInvs || []).find(
        (i) => !i.is_placeholder && m.invRefWritten && String(i.invoice_ref || "").trim().toLowerCase() === m.invRefWritten.toLowerCase()
      ) ||
      (reconcRes.persistedInvs || []).find(
        (i) => Number(i.row_offset) === lookupVRow - 2 && Number(i.slot_index) === lookupVSlot - 1
      );
    if (matchedPersisted?.id) finalInvUuid = matchedPersisted.id;
  }

  return {
    handled: true,
    success: true,
    deleted: Boolean(deleteSlot),
    ...(deleteSlot ? { deletedRowNum: realRowNum, deletedSlotNum: m.vTargetSlotNum } : {}),
    rowNum: realRowNum,
    slotNum: m.vTargetSlotNum,
    jobUuid: reconcRes.job.id,
    invoiceUuid: finalInvUuid,
    deletedSlotRef: m.deletedSlotRef || "",
    restoredPlaceholderSlot: remappedRestored,
    placeholderAdjustment,
    normalizedSlots,
    updatedRevenue: (updateJobRevenue || m.varRetUpdatedRev !== undefined) ? m.effectiveRevenue : undefined,
    updatedRechargedExpenses: updateJobRecharged ? m.effectiveRecharged : undefined,
    unlinkedExternalRevenue: Boolean(m.unlinkExternalRevenue),
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    endClient: reconcRes.job.customer_name || "",
    jobName: reconcRes.job.job_name || "",
    didInvalidateCache: true,
  };
}

export async function updateExpenseSlotDirect({
  clientSheetId,
  clientName,
  targetTab = "Confirmed",
  rowNum,
  slotNum,
  jobUuid = null,
  expenseUuid = null,
  expense,
  deleteSlot = false,
  createNewRow = false,
  expenseRef = "",
  clearAllSiblingTranches = false,
  jobClient = "",
  jobName = "",
  jobBudget = undefined,
  updateJobBudget = false,
  newJobBudget = undefined,
  keepJobBudget = false,
  fromTriage = false,
  masterSheetId = "",
  sessionUser = null,
  sourceOrigin = "pma",
  bookingOptions = null,
}) {
  if (!deleteSlot && !expense) return { handled: false };
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const resolved = await resolveJobAndSlotDirect_({
    sbCtx,
    supabase,
    tabName: targetTab,
    jobUuid,
    itemUuid: expenseUuid,
    entityTable: "pulse_job_expenses",
    rowNum,
    slotNum,
    jobClient,
    jobName,
    allowFallbackByNames: Boolean(jobClient || jobName),
  });

  let { effectiveTab, parsedRow, parsedSlot, job, existingSlot } = resolved;

  const cleanTargetRef = String(expenseRef || "").trim().toLowerCase();
  let refMatchOverride = null;
  if (deleteSlot && cleanTargetRef && !createNewRow) {
    const existingAppIdNorm = String(existingSlot?.external_app_id || "").trim().toLowerCase();
    if (!existingSlot || existingAppIdNorm !== cleanTargetRef) {
      const tabType = effectiveTab === "Pipeline" ? "pipeline" : "confirmed";
      const { data: allExpRows } = await fetchAllPagedRows(() =>
        supabase
          .from("pulse_job_expenses")
          .select("*, pulse_jobs!inner(id, tab_type, sheet_row_num)")
          .eq("client_id", sbCtx.clientId)
          .eq("pulse_jobs.tab_type", tabType)
          .order("id", { ascending: true })
      );
      const matchingExps = (allExpRows || []).filter(
        (r) => String(r.external_app_id || "").trim().toLowerCase() === cleanTargetRef
      );
      const hasExplicitExpJobTarget = Boolean(
        job?.id || String(jobUuid || "").trim()
      );
      const preferredExp = job?.id
        ? (matchingExps.find((r) => r.job_id === job.id) || null)
        : !hasExplicitExpJobTarget
          ? (matchingExps[0] || null)
          : null;
      if (preferredExp) {
        if (!job?.id) {
          const { data: matchedJob } = await supabase
            .from("pulse_jobs")
            .select("*")
            .eq("id", preferredExp.job_id)
            .eq("client_id", sbCtx.clientId)
            .maybeSingle();
          if (matchedJob?.id) job = matchedJob;
        }
        existingSlot = preferredExp;
        refMatchOverride = {
          rowOffset: Number(preferredExp.row_offset) || 0,
          slotNum: Number(preferredExp.slot_index) + 1,
          expenseId: preferredExp.id,
        };
      } else {
        return {
          handled: true,
          success: true,
          alreadyDeleted: true,
          message: "Expense was not found on this job. It appears to have already been removed.",
        };
      }
    }
  }

  if (!job?.id) return { handled: false };
  const prevExpAppId = existingSlot?.external_app_id ? String(existingSlot.external_app_id).trim() : "";
  const initialDeletedSlotAppId = (
    prevExpAppId &&
    !isPlaceholderExpense(prevExpAppId, existingSlot?.description || "", existingSlot?.status || "")
  ) ? prevExpAppId : "";
  const effectiveSlotNum = refMatchOverride?.slotNum || (parsedSlot >= 1 && parsedSlot <= 3 ? parsedSlot : 1);
  const singleExpParentRow = parseValidSheetRow_(job.sheet_row_num);
  const singleExpOffset = refMatchOverride
    ? refMatchOverride.rowOffset
    : (existingSlot ? Number(existingSlot.row_offset || 0) : (singleExpParentRow !== null && parsedRow >= singleExpParentRow ? parsedRow - singleExpParentRow : 0));

  const tolerRes = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);
  const { resolveLiveExpenseSlot_ } = await import("./workspaces.js");
  const beforeExpSlotBooking = await captureConfirmedJobBookingsBeforeSafe({ supabase, clientId: sbCtx.clientId, job, tabName: effectiveTab });

  const reconcRes = await reconcileAndPersistJobSlotsDirect_({
    sbCtx,
    supabase,
    tabName: effectiveTab,
    job,
    normalizeKind: "expense",
    extraChildRows: createNewRow ? 1 : 0,
    tolerances: tolerRes,
    repackSlots: true,
    mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, notesGrid, headerRow, writeCell, appendVirtualChildRow }) => {
      let vTargetRowNum = createNewRow
        ? group.lastRowNum
        : Math.max(2, Math.min(group.lastRowNum, 2 + Math.max(0, singleExpOffset)));
      let vTargetSlotNum = createNewRow ? 1 : effectiveSlotNum;

      if (refMatchOverride) {
        vTargetRowNum = Math.max(2, Math.min(group.lastRowNum, 2 + refMatchOverride.rowOffset));
        vTargetSlotNum = refMatchOverride.slotNum;
      } else if (!deleteSlot && !createNewRow && expense) {
        const liveResolved = await resolveLiveExpenseSlot_(
          null,
          sbCtx.clientSheetId || "",
          effectiveTab,
          group.allRowNums,
          vTargetRowNum,
          vTargetSlotNum,
          expense,
          {
            preferRequestedIfValid: !fromTriage,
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
          vTargetRowNum = liveResolved.rowNum;
          vTargetSlotNum = liveResolved.slotNum;
        }
      }

      const baseCol = vTargetSlotNum === 1 ? 75 : vTargetSlotNum === 2 ? 82 : 89;
      const targetRowBefore = valuesGrid[vTargetRowNum - 1] || [];
      const liveAppIdRaw = String(targetRowBefore[baseCol + 6] ?? "").trim();
      const liveRealAppId = (
        liveAppIdRaw &&
        !isPlaceholderExpense(liveAppIdRaw, String(targetRowBefore[baseCol] ?? ""), String(targetRowBefore[baseCol + 5] ?? ""))
      ) ? liveAppIdRaw : "";
      const resolvedDeletedSlotAppId = liveRealAppId || initialDeletedSlotAppId;

      const isExpPlaceholder = !deleteSlot && expense && isPlaceholderExpense(
        expense.transactionId,
        expense.description,
        expense.status
      );
      const sanitizedExpStatus = (!deleteSlot && expense)
        ? (isExpPlaceholder || String(expense.status || "").trim().toLowerCase() === "placeholder"
          ? ""
          : (canonicalizeExpenseStatus(expense.status) || ""))
        : "";
      const formattedDate = (!deleteSlot && expense?.date) ? (toSheetDateFormat(expense.date) || expense.date) : "";
      const values = deleteSlot
        ? ["", "", "", "", "", "", ""]
        : [
          sanitizeFormulaInput(expense.description || ""),
          expense.amount || 0,
          sanitizeFormulaInput(expense.vat || "No"),
          formattedDate,
          expense.daysToPay || 30,
          sanitizeFormulaInput(sanitizedExpStatus),
          sanitizeFormulaInput(expense.transactionId || ""),
        ];

      for (let k = 0; k < 7; k++) {
        writeCell(vTargetRowNum - 1, baseCol + k, values[k]);
      }
      let notesChanged = deleteSlot
        ? clearSlotNotesInVirtualGrid_(notesGrid, vTargetRowNum - 1, baseCol, 7)
        : false;

      let clearedTrancheCount = deleteSlot ? 1 : 0;
      if (deleteSlot && clearAllSiblingTranches && resolvedDeletedSlotAppId) {
        const targetIdLower = resolvedDeletedSlotAppId.toLowerCase();
        for (const rn of group.allRowNums) {
          const rArr = valuesGrid[rn - 1] || [];
          for (const bCol of [75, 82, 89]) {
            if (rn === vTargetRowNum && bCol === baseCol) continue;
            const idStr = String(rArr[bCol + 6] ?? "").trim();
            if (idStr && idStr.toLowerCase() === targetIdLower) {
              for (let k = 0; k < 7; k++) {
                writeCell(rn - 1, bCol + k, "");
              }
              if (clearSlotNotesInVirtualGrid_(notesGrid, rn - 1, bCol, 7)) {
                notesChanged = true;
              }
              clearedTrancheCount++;
            }
          }
        }
      }

      let varRetAutoBumpedDc = null;
      if (effectiveTab === "Confirmed" && !deleteSlot && !isExpPlaceholder) {
        const isJC = isJobCostingStyle({ headers: headerRow });
        const dcCol = isJC ? 10 : 33;
        const existingF = String(formulasGrid[1]?.[dcCol] ?? "").trim();
        const isVarRet = isVariableRetainerRow(valuesGrid[1]);
        if (updateJobBudget && newJobBudget !== undefined && (!isJC || !existingF.startsWith("="))) {
          const rawBudget = Math.max(0, Math.round((parseFloat(String(newJobBudget).replace(/[£$€,\s]/g, "")) || 0) * 100) / 100);
          const parsedNewBudget = reconcileIncreasedJobDirectCostsTarget({
            requestedBudget: rawBudget,
            postPlacementRealDirectCosts: sumRealExpensesFromGridRows(valuesGrid, group.allRowNums),
            isFixedRetainer: isFixedScheduleRetainer(valuesGrid[1]),
            isJobCosting: isJC,
          });
          if (!existingF.startsWith("=")) {
            varRetAutoBumpedDc = parsedNewBudget;
            writeCell(1, dcCol, varRetAutoBumpedDc);
            if (isJC) valuesGrid[1][33] = varRetAutoBumpedDc;
          }
        } else if (!keepJobBudget && isVarRet) {
          const bumpRes = computeVarRetainerDcAutoBump({
            allRowNums: group.allRowNums,
            valuesGrid,
            formulasGrid,
            headerRow: valuesGrid[0] || [],
            isJC,
            isDraftExpenseFn: isDraftExpense,
            isAutoExpensePhFn: (id) => /^PLACE-EXP/i.test(String(id || "").trim()),
            isPlaceholderExpenseFn: isPlaceholderExpense,
            computeJcContractorFn: computeJobCostingContractorFromBills,
          });
          if (bumpRes) {
            varRetAutoBumpedDc = bumpRes.value;
            writeCell(1, bumpRes.dcCol, bumpRes.value);
            if (bumpRes.syncCol33 !== null) valuesGrid[1][33] = bumpRes.syncCol33;
          }
        }
      }

      return {
        vTargetRowNum,
        vTargetSlotNum,
        varRetAutoBumpedDc,
        resolvedDeletedSlotAppId,
        clearedTrancheCount,
        notesChanged,
        txIdWritten: !deleteSlot ? sanitizeFormulaInput(expense.transactionId || "") : "",
        effectiveBudgetOrRevenue: {
          expense: varRetAutoBumpedDc !== null ? varRetAutoBumpedDc : jobBudget,
        },
      };
    },
  });

  if (!reconcRes?.handled) return { handled: false };
  await reconcileConfirmedJobBookingsAfterSafe({ supabase, sbCtx, jobId: reconcRes.job?.id || job.id, captured: beforeExpSlotBooking, sessionUser, sourceOrigin, bookingOptions });

  const m = reconcRes.mutRes || {};
  const realParentRow = parseValidSheetRow_(reconcRes.job.sheet_row_num);
  const realRowNum = realParentRow !== null ? Number(m.vTargetRowNum) + (realParentRow - 2) : null;
  const { placeholderAdjustment, normalizedSlots } = remapNormResForResponse_(reconcRes.normRes, realParentRow || 2, 2);
  const deletedSlotAppId = m.resolvedDeletedSlotAppId || initialDeletedSlotAppId;

  let finalExpUuid = existingSlot?.id || null;
  if (!deleteSlot) {
    const relocTarget = (reconcRes.normRes?.relocations || []).find(
      (r) => !r.isEmpty && Number(r.fromRow) === Number(m.vTargetRowNum) && Number(r.fromSlot) === Number(m.vTargetSlotNum)
    );
    const lookupVRow = relocTarget ? Number(relocTarget.toRow) : Number(m.vTargetRowNum);
    const lookupVSlot = relocTarget ? Number(relocTarget.toSlot) : Number(m.vTargetSlotNum);
    const matchedPersisted =
      (reconcRes.persistedExps || []).find(
        (e) => !e.is_placeholder && m.txIdWritten && String(e.external_app_id || "").trim().toLowerCase() === m.txIdWritten.toLowerCase()
      ) ||
      (reconcRes.persistedExps || []).find(
        (e) => Number(e.row_offset) === lookupVRow - 2 && Number(e.slot_index) === lookupVSlot - 1
      );
    if (matchedPersisted?.id) finalExpUuid = matchedPersisted.id;
  }

  return {
    handled: true,
    success: true,
    deleted: Boolean(deleteSlot),
    ...(deleteSlot ? { deletedRowNum: realRowNum, deletedSlotNum: m.vTargetSlotNum, clearedTrancheCount: m.clearedTrancheCount || 1 } : {}),
    ...(deletedSlotAppId ? { deletedSlotAppId } : {}),
    rowNum: realRowNum,
    slotNum: m.vTargetSlotNum,
    jobUuid: reconcRes.job.id,
    expenseUuid: finalExpUuid,
    placeholderAdjustment,
    normalizedSlots,
    ...(m.varRetAutoBumpedDc !== null && m.varRetAutoBumpedDc !== undefined ? { updatedDirectCosts: m.varRetAutoBumpedDc } : {}),
    clientName: sbCtx.clientName,
    masterSheetId: sbCtx.masterSheetId,
    endClient: reconcRes.job.customer_name || "",
    jobName: reconcRes.job.job_name || "",
    didInvalidateCache: true,
  };
}

/**
 * Removes all placeholder invoice slots (manual placeholders and stale auto placeholders)
 * from a Confirmed or Pipeline job, repacks remaining real invoices, syncs Supabase +
 * live Google Sheet Bridge, and leaves zero placeholders when job revenue matches actuals.
 */
export async function removePlaceholderInvoicesFromJobDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  tabName = "Confirmed",
  jobUuid = null,
  rowNum = null,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const job = await resolveJobByUuidOrRowDirect_({
    sbCtx,
    supabase,
    tabName,
    jobUuid,
    rowNum,
  });
  if (!job?.id) return { handled: false };

  const isRetainerJob = Boolean(
    job.retainer_series_id || String(job.job_type || "").toLowerCase().includes("retainer")
  );
  if (isRetainerJob) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: "Placeholder removal is not supported for retainers.",
    };
  }

  const tolerances = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId, {
    clientName: sbCtx.clientName,
    clientId: sbCtx.clientId,
  }).catch(() => null);

  const reconcRes = await executePureJobMutationDirect_({
    sbCtx,
    supabase,
    tabName,
    job,
    normalizeKind: "invoice",
    tolerances,
    repackSlots: true,
    mutateEntitiesFn: async ({ invoices }) => {
      let removedManualCount = 0;
      let removedAutoCount = 0;
      let removedTotalCount = 0;
      let notesChanged = false;

      for (let idx = invoices.length - 1; idx >= 0; idx--) {
        const inv = invoices[idx];
        const amt = Number(inv?.amount) || 0;
        const ref = String(inv?.invoice_ref ?? "").trim();
        const sent = String(inv?.send_date ?? "").trim();
        const status = String(inv?.status ?? "").trim();
        const rech = tabName === "Confirmed" ? (Number(inv?.of_which_recharged) || 0) : 0;

        if (!ref && Math.abs(amt) < 0.005 && Math.abs(rech) < 0.005 && !sent && !status) {
          continue;
        }

        const cls = classifyRevenueMismatchInvoiceSlot(ref, status);
        if (cls.isPlaceholder || Boolean(inv?.is_placeholder && !ref)) {
          const hadNotes =
            (inv?.cell_notes && Object.values(inv.cell_notes).some((v) => String(v || "").trim() !== "")) ||
            (inv?.field_notes && Object.values(inv.field_notes).some((v) => String(v || "").trim() !== ""));
          if (hadNotes) notesChanged = true;
          invoices.splice(idx, 1);
          removedTotalCount++;
          if (cls.isManualPlaceholder) removedManualCount++;
          else removedAutoCount++;
        }
      }

      if (removedTotalCount === 0) {
        return {
          shortCircuitResult: {
            handled: true,
            success: true,
            noOp: true,
            jobUuid: job.id,
            removedManualCount: 0,
            removedAutoCount: 0,
            removedTotalCount: 0,
          },
        };
      }

      return {
        removedManualCount,
        removedAutoCount,
        removedTotalCount,
        notesChanged,
      };
    },
  });

  if (!reconcRes?.handled) return { handled: false };
  if (reconcRes.noOp) return reconcRes;

  return {
    handled: true,
    success: true,
    jobUuid: reconcRes.job?.id || job.id,
    removedManualCount: reconcRes.mutRes?.removedManualCount || 0,
    removedAutoCount: reconcRes.mutRes?.removedAutoCount || 0,
    removedTotalCount: reconcRes.mutRes?.removedTotalCount || 0,
  };
}
