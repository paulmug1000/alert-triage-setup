/**
 * ============================================================================
 * RELATIONAL TRIAGE QUICK-FIXES DIRECT SQL SERVICE (Stage 8C-2c)
 * ============================================================================
 * Executes direct Postgres mutations for Triage `handleAcceptOption` quick-fix
 * branches (Branch 3 `delete_and_update`, Branch 5 `create_new`, and Branch 6
 * generic Confirmed/Pipeline/Outgoings cell updates + formula preservation).
 *
 * Security / Circular-Import Guardrail:
 *   NEVER add top-level static imports from `./triageEngine.js`, `./workspaces.js`,
 *   `./retainers.js`, or `./proactiveChecks.js`. Use lazy `await import(...)`.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { withDeferredClientCommit } from "./deferredCommitAndRecalcCoordinator.js";
import { colLetterToNum } from "./sheetUtils.js";
import { getToleranceValues, resolveCanonicalInvoiceMatch } from "./sharedHelpers.js";
import {
  applyJobInvoiceLineIdsToMemory,
  applyMovedInvoiceSlotMetadataDirect,
  buildJobInvoiceLineIdsDbPatch,
  checkInvoiceLineAllocationsSchemaStatus,
  extractJobInvoiceLineIds,
} from "./invoiceLineAllocationsSchemaStatus.js";
import { normalizeInvoiceLineItems_ } from "./invoiceMatchingHelpers.js";
import { toSerialOrNull } from "./utils/sheetPrimitives.js";
import { canViewSalariesAndDividends, isReadOnlySession, stripSheetTextEscape } from "./userPermissions.js";
import {
  applyNormalizedCellWrite_,
  allocateSheetRowsAtomic,
  colIdxToLetter_,
  getLiveClientTabGrid_,
  hydrateEntityFormulasAndNotes_,
  isDirectRelationalWriteEnabled,
  loadClientYmLookups_,
  mergePreservedOutOfWindowYmMap_,
  OUTGOINGS_MONTHLY_COL_SET,
  parseHeaderYearMonth_,
  parseNullableLikelihood_,
  parseNumericOrDefault_,
  recomputeMakingUpCosNotesForCols_,
  resolveDirectWriteContext_,
  resolveSemanticMonthlyColMap_,
  resolveSlotFkMapsDirect_,
  syncOutgoingsContractorEntriesForCells_,
} from "./relationalWorkspaceService.js";
import {
  buildCanonicalJobTabHeaderRow,
  buildPhase8PlacedJobsList_,
  preloadClientRelationalJobsBundle,
} from "./relationalJobsService.js";
import {
  buildCompatRawCellsForExpense,
  buildCompatRawCellsForInvoice,
  isFixedScheduleRetainerEntity,
} from "./domain/jobItemsDomainService.js";
import { getCompilerJobColToFieldMap } from "./sheetBridge/sheetBridgeFormulaCompiler.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import {
  convertColMapToYmMap,
  splitEntityFormulasAndNotes,
  syncJobBridgeLayoutAfterDirectWrite,
} from "./phase8BridgeLayoutService.js";
import {
  bumpCrossInstanceTabRevision_,
  commitDirectRelationalProjectionToEngine_,
  flushImmediateAndScheduleBackgroundClientRecomputes,
  resolveStage2WriteMode_,
} from "./masterEngineService.js";
import {
  applyPureEntityFormulaAwareValue_,
  buildEvaluatedPureJobUpdatePayloads_,
  executePureJobMutationDirect_,
  syncAndEvaluatePureJobFormulas_,
} from "./relationalJobWriteEngine.js";
import {
  canonicalizeInvoiceStatus,
  formatTextForSheetUserEntered,
  getCrmDisplayName,
  getJobCostingRowFormulasMap,
  hasActiveCrmIntegration,
  isCrmDrivenTab,
  isDraftExpense,
  isDraftInvoice,
  isFixedScheduleRetainer,
  isJobCostingStyle,
  isNoEndDateSentinel,
  isPlaceholderExpense,
  isPlaceholderInvoice,
  isVariableRetainerRow,
  parseFormattedNumericInput,
  sanitizeFormulaInput,
  toSheetDateFormat,
  validateDateRange,
} from "../utils/helpers.js";
import {
  computeJobCostingContractorFromBills,
  sumRealInvoicesFromEntities,
  reconcileIncreasedJobBillableTarget,
} from "../utils/jobItemsHelpers.js";

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONTHS_3 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const RELATIONAL_TRIAGE_TEXT_ONLY_COLS = new Set([
  "A", "B", "C", "E", "H", "AB", "AE", "AI", "AJ", "AK",
  "AQ", "AT", "AX", "BA", "BE", "BH",
  "BX", "BZ", "CC", "CD", "CE", "CG", "CJ", "CK", "CL", "CN", "CQ", "CR",
]);
const TEXT_ONLY_COLS = RELATIONAL_TRIAGE_TEXT_ONLY_COLS;
const OUTGOINGS_TEXT_ONLY_COLS = new Set(["A", "B", "C", "D"]);
const FORMULA_MONEY_COLS = new Set(["R", "AP", "AW", "BD", "AU", "BB", "BI"]);
const INVOICE_MONEY_COLS = new Set(["AP", "AW", "BD", "AU", "BB", "BI"]);
const DAYS_TO_PAY_COLS = new Set(["AS", "AZ", "BG", "CB", "CI", "CP"]);
const ALLOWED_WRITE_TABS = new Set(["Confirmed", "Pipeline", "Outgoings"]);

function isOutgoingsEditableColIdx_(colIdx0) {
  return (
    (colIdx0 >= 0 && colIdx0 <= 5) ||
    (colIdx0 >= 6 && colIdx0 <= 17) ||
    (colIdx0 >= 21 && colIdx0 <= 32) ||
    (colIdx0 >= 36 && colIdx0 <= 47)
  );
}

/**
 * Checks whether a spreadsheet formula includes the given A1 cell reference
 * strictly as a positive additive term (e.g. "=55000+R144").
 */
export function formulaAddsCellRef_(formulaStr, targetCellA1) {
  if (typeof formulaStr !== "string" || typeof targetCellA1 !== "string") return false;
  const f = formulaStr.trim();
  if (!f.startsWith("=")) return false;
  const cellMatch = targetCellA1.trim().toUpperCase().match(/^([A-Z]{1,3})(\d+)$/);
  if (!cellMatch) return false;
  const [, col, row] = cellMatch;
  const stripped = f.replace(/"(?:""|[^"])*"/g, "").replace(/\s+/g, "");
  const refRe = new RegExp(`\\$?${col}\\$?${row}(?![0-9A-Za-z_:])`, "gi");
  let match;
  let foundAdditive = false;
  while ((match = refRe.exec(stripped)) !== null) {
    const idx = match.index;
    const prevChar = idx > 0 ? stripped[idx - 1] : "";
    const afterIdx = idx + match[0].length;
    const nextChar = afterIdx < stripped.length ? stripped[afterIdx] : "";
    if (!/[=+(,]/.test(prevChar)) return false;
    if (/[*/^><=]/.test(nextChar)) return false;
    foundAdditive = true;
  }
  return foundAdditive;
}

/**
 * Transforms cell updates targeting Confirmed recharged/invoice money columns so
 * existing user-entered arithmetic formulas preserve their formula structure.
 */
export function applyFormulaPreservingUpdates_({ updates, liveFormulasByCell = {}, liveValuesByCell = {} }) {
  const parseNum = (v) => {
    const s = String(v ?? "").replace(/[£$€,\s]/g, "").trim();
    if (!s) return NaN;
    return parseFloat(s);
  };
  const formatDelta = (absVal) => absVal.toFixed(2).replace(/\.00$/, "");

  let updatedRInfo = null;
  for (const u of updates || []) {
    const cellUpper = String(u?.cell || "").trim().toUpperCase();
    const rMatch = cellUpper.match(/^R(\d+)$/);
    if (!rMatch) continue;
    const targetNum = parseNum(u.sanitisedValue ?? u.value);
    const oldRVal = parseNum(liveValuesByCell[cellUpper]);
    if (Number.isFinite(targetNum) && Number.isFinite(oldRVal)) {
      updatedRInfo = {
        rCell: cellUpper,
        rRowNum: parseInt(rMatch[1], 10),
        oldRVal,
        newRVal: targetNum,
        rDelta: round2(targetNum - oldRVal),
      };
      break;
    }
  }

  return (updates || []).map((u) => {
    const cellUpper = String(u?.cell || "").trim().toUpperCase();
    const colMatch = cellUpper.match(/^([A-Z]{1,3})(\d+)$/);
    const colLetters = colMatch ? colMatch[1] : "";
    const fallbackVal = u.sanitisedValue ?? u.value;
    const targetNum = parseNum(fallbackVal);
    const numericValue = Number.isFinite(targetNum) ? targetNum : null;

    if (!FORMULA_MONEY_COLS.has(colLetters)) {
      return { ...u, writeValue: fallbackVal, numericValue, isFormulaWrite: false, skipWrite: false };
    }

    const existingFormula = String(liveFormulasByCell[cellUpper] ?? "").trim();
    const existingVal = parseNum(liveValuesByCell[cellUpper]);
    if (!existingFormula.startsWith("=") || !Number.isFinite(targetNum) || !Number.isFinite(existingVal)) {
      return { ...u, writeValue: fallbackVal, numericValue, isFormulaWrite: false, skipWrite: false };
    }

    const delta = round2(targetNum - existingVal);
    if (INVOICE_MONEY_COLS.has(colLetters) && updatedRInfo && formulaAddsCellRef_(existingFormula, updatedRInfo.rCell)) {
      const residualDelta = round2(delta - updatedRInfo.rDelta);
      if (Math.abs(residualDelta) < 0.005) {
        return {
          ...u,
          writeValue: existingFormula,
          numericValue: targetNum,
          isFormulaWrite: false,
          skipWrite: true,
          preservedReason: "recalculates_via_R",
        };
      }
      const sign = residualDelta >= 0 ? "+" : "-";
      return {
        ...u,
        writeValue: `${existingFormula}${sign}${formatDelta(Math.abs(residualDelta))}`,
        numericValue: targetNum,
        isFormulaWrite: true,
        skipWrite: false,
      };
    }

    if (Math.abs(delta) < 0.005) {
      return {
        ...u,
        writeValue: existingFormula,
        numericValue: targetNum,
        isFormulaWrite: false,
        skipWrite: true,
        preservedReason: "already_matches",
      };
    }

    const sign = delta >= 0 ? "+" : "-";
    return {
      ...u,
      writeValue: `${existingFormula}${sign}${formatDelta(Math.abs(delta))}`,
      numericValue: targetNum,
      isFormulaWrite: true,
      skipWrite: false,
    };
  });
}

/**
 * Pure protected-column guard matching `triageEngine.js` Branches 5 and 6 verbatim.
 */
export function parseRecommendedActionCellUpdates_(recommendedActions = []) {
  const parsed = [];
  if (!Array.isArray(recommendedActions)) return parsed;
  const pushUnique = (cell, value) => {
    const cleanCell = String(cell || "").trim().toUpperCase();
    if (!cleanCell || value === undefined || parsed.some((x) => x.cell === cleanCell)) return;
    parsed.push({ cell: cleanCell, value });
  };
  for (const actionString of recommendedActions) {
    const line = String(actionString || "");
    if (!/\bwrite\b/i.test(line)) continue;
    const regex = /\bwrite\s+(?:"([^"]*)"|'([^']*)'|([^\s"',()][^"']*?))\s+to\s+([A-Z]{1,3}\d+)(?=\s*(?:[,()]|$))/gi;
    let match;
    while ((match = regex.exec(line)) !== null) {
      const cell = match[4];
      if (match[1] !== undefined) {
        pushUnique(cell, match[1].trim());
        continue;
      }
      if (match[2] !== undefined) {
        pushUnique(cell, match[2].trim());
        continue;
      }
      const rawUnquoted = String(match[3] ?? "").trim();
      if (/\bto\s+[A-Z]{1,3}\d+/i.test(rawUnquoted)) continue;
      if (/[A-Z]{1,3}\d+/.test(rawUnquoted) && rawUnquoted.includes(",")) continue;
      pushUnique(cell, rawUnquoted);
    }
  }
  return parsed;
}

export function isProtectedTriageJobCol_(colLetters, writeTab, isJobCostingTab) {
  const colIdx0 = String(colLetters || "").toUpperCase().split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
  const revFormulaProtected = colIdx0 >= (writeTab === "Confirmed" ? 62 : 60) && colIdx0 <= 74;
  const dirCostTotalProtected = (colIdx0 >= 96 && colIdx0 <= 106) || colIdx0 === 40;
  if (revFormulaProtected || dirCostTotalProtected) return true;
  if (isJobCostingTab) {
    return (
      (colIdx0 >= 5 && colIdx0 <= 15) ||
      (colIdx0 >= 18 && colIdx0 <= 29 && !(writeTab === "Confirmed" && colIdx0 === 17)) ||
      colIdx0 === 31 ||
      colIdx0 === 33
    );
  }
  return (colIdx0 >= 5 && colIdx0 <= 29 && !(writeTab === "Confirmed" && colIdx0 === 17)) || colIdx0 === 31;
}

/**
 * Pure Outgoings triage filter enforcing protected recharged rows and salary/dividend ACL.
 */
export function filterOutgoingsTriageUpdates_(cellUpdates, { protectedOutgoingsRows = new Set(), callerCanViewSalaries = false, allowUuidRows = true } = {}) {
  return (cellUpdates || []).filter((u) => {
    const cell = u?.cell;
    if (allowUuidRows && u?.outgoingItemUuid && !cell) {
      return true;
    }
    const m = String(cell || "").match(/^([A-Z]{1,3})(\d+)$/);
    if (!m) return Boolean(allowUuidRows && u?.outgoingItemUuid);
    const rowNum = parseInt(m[2], 10);
    const colIdx0 = m[1].split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
    if (colIdx0 < 0 || colIdx0 >= 200) return false;
    if (protectedOutgoingsRows.has(rowNum)) return false;
    if (!isOutgoingsEditableColIdx_(colIdx0)) return false;
    if (allowUuidRows && u?.outgoingItemUuid) {
      return rowNum >= 13;
    }
    if (rowNum < 13 || rowNum > 238) return false;
    const isAllowedRow =
      (rowNum >= 13 && rowNum <= 110) ||
      (rowNum >= 126 && rowNum <= 224) ||
      (callerCanViewSalaries && ((rowNum >= 115 && rowNum <= 123) || (rowNum >= 230 && rowNum <= 238)));
    return isAllowedRow;
  });
}

function isVariableRetainerEntity_(job = {}) {
  const jt = String(job?.job_type || "").trim().toLowerCase();
  const uneven = String(job?.uneven_split || "").trim().toLowerCase();
  return jt.includes("variable") || uneven.startsWith("[varret");
}

function findNextFreeSlotCoord_(items = [], startOff = 0) {
  const occupied = new Set();
  for (const it of items || []) {
    occupied.add(`${Math.max(0, Number(it.row_offset) || 0)}:${Math.max(0, Number(it.slot_index) || 0)}`);
  }
  for (let off = Math.max(0, startOff); off < 500; off++) {
    for (let s = 0; s < 3; s++) {
      if (!occupied.has(`${off}:${s}`)) return { row_offset: off, slot_index: s };
    }
  }
  return { row_offset: Math.max(0, startOff), slot_index: 0 };
}

function resolveEntitySlotTarget_(items = [], {
  kind = "invoice",
  requestedOffset = 0,
  requestedSlot0 = 0,
  minRowOffset = 0,
  explicitEntityId = null,
  targetRefOrId = "",
  targetAmount = 0,
  amountTolerance = 5,
  writesRef = false,
  isAutoPlaceholderFn = /** @type {(...args: any[]) => boolean} */ (() => false),
  isPlaceholderFn = /** @type {(...args: any[]) => boolean} */ (() => false),
} = {}) {
  const safeMinOff = Math.max(0, Number(minRowOffset) || 0);
  const effRequestedOffset = Math.max(safeMinOff, Math.max(0, Number(requestedOffset) || 0));
  const normRef = (v) => String(v || "").replace(/^#/, "").trim().toLowerCase();
  const refField = kind === "invoice" ? "invoice_ref" : "external_app_id";
  const targetNorm = normRef(targetRefOrId);
  const amtTol = Number(amountTolerance) || 5;

  if (explicitEntityId) {
    const byId = items.find((it) => it?.id === explicitEntityId);
    if (byId) return { item: byId, row_offset: Number(byId.row_offset) || 0, slot_index: Number(byId.slot_index) || 0, created: false };
  }

  if (targetNorm && !isPlaceholderFn(targetRefOrId)) {
    const sameRef = items.find((it) => normRef(it?.[refField]) === targetNorm);
    if (sameRef) return { item: sameRef, row_offset: Number(sameRef.row_offset) || 0, slot_index: Number(sameRef.slot_index) || 0, created: false };
  }

  if (!writesRef) {
    const exactOff = Math.max(0, Number(requestedOffset) || 0);
    const exactRequested = items.find(
      (it) => Number(it.row_offset || 0) === exactOff && Number(it.slot_index || 0) === requestedSlot0
    );
    if (exactRequested) {
      return { item: exactRequested, row_offset: exactOff, slot_index: requestedSlot0, created: false };
    }
  }

  const atRequested = items.find(
    (it) => Number(it.row_offset || 0) === effRequestedOffset && Number(it.slot_index || 0) === requestedSlot0
  );
  if (atRequested) {
    const rRef = String(atRequested[refField] || "").trim();
    const rAmt = Math.abs(parseNumericOrDefault_(atRequested.amount, 0));
    const rHasRealStatusOrDesc = kind === "invoice"
      ? Boolean(String(atRequested.status || "").trim())
      : Boolean(String(atRequested.description || "").trim() || String(atRequested.status || "").trim());
    const isTrulyEmpty = !rRef && rAmt < 0.005 && !rHasRealStatusOrDesc;
    const isPh = kind === "invoice"
      ? isPlaceholderFn(rRef, atRequested.status) || isAutoPlaceholderFn(rRef)
      : isPlaceholderFn(rRef, atRequested.description, atRequested.status) || isAutoPlaceholderFn(rRef);
    if (isTrulyEmpty || isPh || (!writesRef && (!targetNorm || normRef(rRef) === targetNorm))) {
      return { item: atRequested, row_offset: effRequestedOffset, slot_index: requestedSlot0, created: false };
    }
  } else if (!writesRef) {
    return { item: null, row_offset: effRequestedOffset, slot_index: requestedSlot0, created: true };
  }

  // Priority: (1) manual placeholder matching amt, (2) auto placeholder, (3) any manual placeholder, (4) free slot
  const tgtAmtNum = Math.abs(parseNumericOrDefault_(targetAmount, 0));
  const isManualPhSlot_ = (it) => {
    const rRef = String(it[refField] || "").trim();
    if (isAutoPlaceholderFn(rRef)) return false;
    return kind === "invoice"
      ? isPlaceholderFn(rRef, it.status)
      : isPlaceholderFn(rRef, it.description, it.status);
  };
  const manualMatch = items.find((it) => {
    if (Number(it.row_offset || 0) < safeMinOff) return false;
    return isManualPhSlot_(it) && tgtAmtNum > 0 && Math.abs(Math.abs(parseNumericOrDefault_(it.amount, 0)) - tgtAmtNum) <= amtTol;
  });
  if (manualMatch) return { item: manualMatch, row_offset: Number(manualMatch.row_offset) || 0, slot_index: Number(manualMatch.slot_index) || 0, created: false };

  const autoMatch = items.find((it) => Number(it.row_offset || 0) >= safeMinOff && isAutoPlaceholderFn(String(it[refField] || "").trim()));
  if (autoMatch) return { item: autoMatch, row_offset: Number(autoMatch.row_offset) || 0, slot_index: Number(autoMatch.slot_index) || 0, created: false };

  const anyManual = items.find((it) => {
    if (Number(it.row_offset || 0) < safeMinOff) return false;
    return isManualPhSlot_(it) && Math.abs(parseNumericOrDefault_(it.amount, 0)) > 0;
  });
  if (anyManual) return { item: anyManual, row_offset: Number(anyManual.row_offset) || 0, slot_index: Number(anyManual.slot_index) || 0, created: false };

  if (!atRequested) {
    return { item: null, row_offset: effRequestedOffset, slot_index: requestedSlot0, created: true };
  }
  const free = findNextFreeSlotCoord_(items, effRequestedOffset);
  return { item: null, row_offset: free.row_offset, slot_index: free.slot_index, created: true };
}

function getJobFieldNameForCol_(colIdx0, isJobCosting = false) {
  const m = getCompilerJobColToFieldMap(Boolean(isJobCosting));
  return m instanceof Map ? m.get(colIdx0) : m?.[colIdx0];
}

const JOB_NUMERIC_FIELDS_TRIAGE = new Set([
  "revenue", "direct_costs", "recharged_expenses",
  "jc_job_revenue", "jc_likelihood_input", "jc_contractor_costs", "jc_external_costs",
  "jc_prop_succ_fee_pct", "jc_equiv_days", "jc_equiv_contractor_costs",
  "jc_contractor_costs_check", "jc_prop_succ_fee_amt", "jc_col_x", "jc_col_y",
]);

function stripTriageSheetEscape_(val) {
  if (typeof val !== "string" || val.startsWith("=")) return val;
  const isFormulaTriggerEscape =
    /^'[\s'’]*[=+\-@]/.test(val) &&
    isNaN(Number(val.replace(/^[\s'’]+/, "").trim()));
  return isFormulaTriggerEscape ? sanitizeFormulaInput(val) : stripSheetTextEscape(val);
}

function applyTypedJobFieldWrite_(jobObj, fieldName, rawVal, { colIdx0 = null, tabName = "Confirmed", isJobCosting = false, parentRow1 = 2 } = {}) {
  if (!fieldName) return;
  let parsed = rawVal;
  if (fieldName === "likelihood_pct") {
    parsed = parseNullableLikelihood_(rawVal);
  } else if (JOB_NUMERIC_FIELDS_TRIAGE.has(fieldName)) {
    const num = parseNumericOrDefault_(rawVal, NaN);
    if (Number.isFinite(num)) parsed = round2(num);
    else if (String(rawVal ?? "").trim() === "") {
      parsed = (fieldName === "revenue" || fieldName === "direct_costs" || fieldName === "recharged_expenses") ? 0 : null;
    }
  } else if (typeof rawVal === "string") {
    parsed = stripTriageSheetEscape_(rawVal).trim();
  }
  applyPureEntityFormulaAwareValue_({
    entityKind: "job",
    entity: jobObj,
    fieldName,
    coordKey: colIdx0 !== null ? String(colIdx0) : null,
    rawInput: typeof rawVal === "string" && !rawVal.startsWith("=") ? stripTriageSheetEscape_(rawVal) : rawVal,
    parsedValue: parsed,
    tabName,
    isJobCosting,
    parentRow1,
    itemRow1: parentRow1,
    slotIndex: 0,
  });
}

function applyTypedChildFieldWrite_(entity, kind, fieldName, rawVal, { tabName = "Confirmed", isJobCosting = false, parentRow1 = 2, itemRow1 = 2, slotIndex = 0, coordKey = null } = {}) {
  if (!fieldName) return;
  let parsed = rawVal;
  if (fieldName === "amount" || fieldName === "of_which_recharged") {
    const num = parseNumericOrDefault_(rawVal, 0);
    parsed = round2(num);
  } else if (fieldName === "days_to_pay") {
    const s = String(rawVal ?? "").trim();
    const p = parseInt(s.replace(/[^\d-]/g, ""), 10);
    parsed = Number.isNaN(p) ? null : Math.max(0, p);
  } else if (fieldName === "status" && kind === "invoice") {
    const cleanSt = stripTriageSheetEscape_(String(rawVal ?? "")).trim();
    parsed = canonicalizeInvoiceStatus(cleanSt) || cleanSt;
  } else if (typeof rawVal === "string") {
    parsed = stripTriageSheetEscape_(rawVal).trim();
  }
  applyPureEntityFormulaAwareValue_({
    entityKind: kind === "invoice" ? "job_invoice" : "job_expense",
    entity,
    fieldName,
    coordKey,
    rawInput: typeof rawVal === "string" && !rawVal.startsWith("=") ? stripTriageSheetEscape_(rawVal) : rawVal,
    parsedValue: parsed,
    tabName,
    isJobCosting,
    parentRow1,
    itemRow1,
    slotIndex,
  });
  if (kind === "invoice") {
    entity.is_placeholder = Boolean(isPlaceholderInvoice(entity.invoice_ref, entity.status));
  } else {
    entity.is_placeholder = Boolean(isPlaceholderExpense(entity.external_app_id, entity.description, entity.status));
  }
}

/**
 * Pure verification helper ensuring kept invoice is outside the extra deleted job.
 */
export function verifyKeptInvoiceOutsideDeletedJob_(invoices = [], extraJobId, keepInv = {}) {
  const normRef = (v) => String(v || "").replace(/^#/, "").trim().toLowerCase();
  const targetRef = normRef(keepInv.invoiceNo);
  const outside = (invoices || []).filter((inv) => inv.job_id && inv.job_id !== extraJobId);
  if (keepInv.invoiceUuid && UUID_REGEX.test(String(keepInv.invoiceUuid))) {
    const byId = outside.find((inv) => inv.id === keepInv.invoiceUuid);
    if (byId && (!targetRef || normRef(byId.invoice_ref) === targetRef)) return byId;
  }
  if (!targetRef) return null;
  const prefRow = parseInt(keepInv.rowNum, 10);
  const prefSlot = parseInt(keepInv.slotNum, 10);
  if (Number.isInteger(prefRow) && Number.isInteger(prefSlot) && prefSlot >= 1 && prefSlot <= 3) {
    const exactPos = outside.find(
      (inv) =>
        normRef(inv.invoice_ref) === targetRef &&
        Number(inv.slot_index) === prefSlot - 1 &&
        Number(inv._jobSheetRowNum || 0) + Number(inv.row_offset || 0) === prefRow
    );
    if (exactPos) return exactPos;
  }
  return outside.find((inv) => normRef(inv.invoice_ref) === targetRef) || null;
}

export function formatTriageCellValue_(val, colLetters = "", tabName = "Confirmed") {
  let v = String(val ?? "");
  if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
  const isTextCol = tabName === "Outgoings" ? OUTGOINGS_TEXT_ONLY_COLS.has(colLetters) : TEXT_ONLY_COLS.has(colLetters);
  if (isTextCol) {
    return sanitizeFormulaInput(v);
  }
  const formattedNum = parseFormattedNumericInput(v, { allowPlain: false, allowParens: true });
  if (formattedNum !== null) {
    return String(formattedNum);
  }
  v = v.replace(/^[£$€]/, "");
  const jsDateMatch = v.match(/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+(\w{3})\s+(\d{1,2})\s+(\d{4})/);
  if (jsDateMatch) {
    return `${jsDateMatch[2].padStart(2, "0")}-${jsDateMatch[1]}-${jsDateMatch[3].slice(-2)}`;
  }
  const isoDateMatch = v.match(/^(\d{4})-(\d{2})-(\d{2})(?:T|$)/);
  if (isoDateMatch) {
    const month = MONTHS_3[parseInt(isoDateMatch[2], 10) - 1] || isoDateMatch[2];
    return `${isoDateMatch[3]}-${month}-${isoDateMatch[1].slice(-2)}`;
  }
  return sanitizeFormulaInput(v);
}

export function forceTextForTriageCol_(colLetters, val, tabName = "Confirmed") {
  const isTextCol = tabName === "Outgoings" ? OUTGOINGS_TEXT_ONLY_COLS.has(colLetters) : TEXT_ONLY_COLS.has(colLetters);
  if (isTextCol) {
    return formatTextForSheetUserEntered(String(val ?? ""));
  }
  return sanitizeFormulaInput(String(val ?? ""));
}

/**
 * Direct SQL implementation of `handleAcceptOption` Branch 3 (`delete_and_update`).
 */
export async function deleteExtraJobAndAdjustInvoiceDirect({
  clientSheetId,
  clientName = "",
  delExtra,
  keepInv,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };

  const supabase = getSupabaseAdmin();
  const [{ data: jobs, error: jErr }, { data: invoices, error: iErr }] = await Promise.all([
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", "confirmed")
        .order("sheet_row_num", { ascending: true })
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .order("id", { ascending: true })
    ),
  ]);
  if (jErr) throw new Error(`Failed loading Confirmed jobs: ${jErr.message}`);
  if (iErr) throw new Error(`Failed loading job invoices: ${iErr.message}`);

  const norm = (v) => String(v ?? "").trim().toLowerCase();
  const cleanCodeRaw = norm(delExtra?.projectCode);
  const targetCode = ["-", "n/a", "none"].includes(cleanCodeRaw) ? "" : cleanCodeRaw;
  const targetClient = norm(delExtra?.clientName);
  const targetJob = norm(delExtra?.jobName);
  const optRow = parseInt(delExtra?.parentRowNum, 10);

  let extraJob = null;
  if (delExtra?.jobUuid && UUID_REGEX.test(String(delExtra.jobUuid))) {
    extraJob = (jobs || []).find((j) => j.id === delExtra.jobUuid) || null;
  }
  const matchesIdentity = (j) => {
    if (!j?.id) return false;
    if (targetCode && norm(j.project_code) !== targetCode) return false;
    if (targetClient && norm(j.customer_name) !== targetClient) return false;
    if (targetJob && norm(j.job_name) !== targetJob) return false;
    return true;
  };
  if (!extraJob && Number.isInteger(optRow) && optRow >= 2) {
    const atRow = (jobs || []).find((j) => Number(j.sheet_row_num) === optRow) || null;
    if (atRow && matchesIdentity(atRow)) extraJob = atRow;
  }
  if (!extraJob && (targetCode || targetJob || targetClient)) {
    if (targetCode) {
      extraJob = (jobs || []).find((j) => norm(j.project_code) === targetCode) || null;
    }
    if (!extraJob) {
      extraJob =
        (jobs || []).find((j) => (!targetClient || norm(j.customer_name) === targetClient) && (!targetJob || norm(j.job_name) === targetJob)) ||
        (!targetClient && targetJob ? ((jobs || []).filter((j) => norm(j.job_name) === targetJob).length === 1 ? (jobs || []).find((j) => norm(j.job_name) === targetJob) : null) : null);
    }
  }

  if (!extraJob?.id) {
    return {
      handled: true,
      notFound: true,
      statusCode: 404,
      error: `Extra job "${delExtra?.jobName || "Job"}" was not found in Confirmed tab — it may have already been deleted.`,
    };
  }

  const jobRowById = new Map((jobs || []).map((j) => [j.id, Number(j.sheet_row_num || 0)]));
  const enrichedInvoices = (invoices || []).map((inv) => ({
    ...inv,
    _jobSheetRowNum: jobRowById.get(inv.job_id) || 0,
  }));
  const keptInv = verifyKeptInvoiceOutsideDeletedJob_(enrichedInvoices, extraJob.id, keepInv);
  if (!keptInv?.id) {
    return {
      handled: true,
      notFound: true,
      statusCode: 404,
      error: `Could not locate invoice #${keepInv?.invoiceNo || ""} on the kept job in Confirmed tab.`,
    };
  }

  const childCount = Math.max(0, Number(extraJob.sheet_child_row_count) || 0);
  const extraRowNum = Number(extraJob.sheet_row_num);
  const rowsToClear = Number.isInteger(extraRowNum) && extraRowNum >= 2
    ? Array.from({ length: childCount + 1 }, (_, i) => extraRowNum + i)
    : [];

  const { data: extraExps, error: fetchExtraExpsErr } = await supabase
    .from("pulse_job_expenses")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", extraJob.id);
  if (fetchExtraExpsErr) throw new Error(`Failed loading extra job expenses: ${fetchExtraExpsErr.message}`);

  const unassignedInvoices = [];
  for (const inv of (invoices || []).filter((i) => i.job_id === extraJob.id)) {
    const ref = String(inv.invoice_ref || "").trim();
    const st = String(inv.status || "").trim();
    if (ref && !isPlaceholderInvoice(ref, st)) {
      unassignedInvoices.push({
        invoiceNo: ref,
        amount: parseNumericOrDefault_(inv.amount, 0),
        sentDate: inv.send_date || "",
        status: st,
        slotNum: Number(inv.slot_index || 0) + 1,
        rowNum: Number.isInteger(extraRowNum) && extraRowNum >= 2 ? extraRowNum + Number(inv.row_offset || 0) : null,
      });
    }
  }
  const unassignedExpenses = [];
  for (const exp of extraExps || []) {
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
        rowNum: Number.isInteger(extraRowNum) && extraRowNum >= 2 ? extraRowNum + Number(exp.row_offset || 0) : null,
      });
    }
  }

  const { data: extraJobInvs } = await supabase
    .from("pulse_job_invoices")
    .select("id, invoice_ref, accounting_invoice_id, accounting_line_ids, field_notes")
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", extraJob.id);
  const keptRefNorm = String(keptInv.invoice_ref || "").replace(/^#/, "").trim().toLowerCase();
  const mergedLineIds = new Set(extractJobInvoiceLineIds(keptInv));
  let mergedAcctInvId = keptInv.accounting_invoice_id || null;
  for (const eInv of extraJobInvs || []) {
    const eRefNorm = String(eInv.invoice_ref || "").replace(/^#/, "").trim().toLowerCase();
    if (
      (mergedAcctInvId && eInv.accounting_invoice_id && eInv.accounting_invoice_id === mergedAcctInvId) ||
      (keptRefNorm && eRefNorm === keptRefNorm)
    ) {
      if (!mergedAcctInvId && eInv.accounting_invoice_id) mergedAcctInvId = eInv.accounting_invoice_id;
      for (const lid of extractJobInvoiceLineIds(eInv)) mergedLineIds.add(lid);
    }
  }
  const mergedLineIdsArr = [...mergedLineIds];
  const allocStatusForMerge =
    mergedLineIdsArr.length > 0
      ? await checkInvoiceLineAllocationsSchemaStatus({ supabase }).catch(() => ({ lineAllocationsReady: false }))
      : { lineAllocationsReady: false };

  if (String(extraJob?.tab_type || "").toLowerCase() === "confirmed") {
    const { captureJobBookingSnapshot, reconcileJobBookingOnDelete } = await import("./bookingAdjustmentsService.js");
    const bTkiDel = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => ({}));
    const delSnap = await captureJobBookingSnapshot(supabase, sbCtx.clientId, extraJob.id, {
      tenantKeyInfo: bTkiDel || {},
      preloadedJob: extraJob,
    }).catch(() => null);
    if (delSnap) {
      await reconcileJobBookingOnDelete({
        supabase,
        sbCtx,
        beforeSnapshot: delSnap,
        tenantKeyInfo: bTkiDel || {},
        sourceOrigin: "triage",
      }).catch((bErr) => console.warn("[relationalTriageService] deleteExtraJob booking reconcile warning:", bErr?.message || bErr));
    }
  }
  const { error: delMap1Err } = await supabase.from("pulse_sheet_bridge_layout_map").delete().eq("client_id", sbCtx.clientId).eq("tab_name", "Confirmed").eq("entity_id", extraJob.id);
  if (delMap1Err) throw new Error(`Failed deleting extra job bridge layout: ${delMap1Err.message}`);
  const { error: delMap2Err } = await supabase.from("pulse_sheet_bridge_layout_map").delete().eq("client_id", sbCtx.clientId).eq("tab_name", "Confirmed").eq("parent_entity_id", extraJob.id);
  if (delMap2Err) throw new Error(`Failed deleting extra job child bridge layout: ${delMap2Err.message}`);
  const { error: delPerErr } = await supabase.from("pulse_retainer_periods").delete().eq("client_id", sbCtx.clientId).eq("job_id", extraJob.id);
  if (delPerErr) throw new Error(`Failed deleting extra job retainer periods: ${delPerErr.message}`);
  const { error: delInvErr } = await supabase.from("pulse_job_invoices").delete().eq("client_id", sbCtx.clientId).eq("job_id", extraJob.id);
  if (delInvErr) throw new Error(`Failed deleting extra job invoices: ${delInvErr.message}`);
  const { error: delExpErr } = await supabase.from("pulse_job_expenses").delete().eq("client_id", sbCtx.clientId).eq("job_id", extraJob.id);
  if (delExpErr) throw new Error(`Failed deleting extra job expenses: ${delExpErr.message}`);
  // Relink notes and commissions from the merged duplicate job before deleting it
  try {
    const { relinkPulseNotesJobIdDirect_ } = await import("./relationalPortalJobsService.js");
    if (keptInv?.job_id && typeof relinkPulseNotesJobIdDirect_ === "function") {
      await relinkPulseNotesJobIdDirect_(supabase, sbCtx, extraJob.id, keptInv.job_id);
    } else if (keptInv?.job_id) {
      const { error: nRelErr } = await supabase
        .from("pulse_notes")
        .update({ job_id: keptInv.job_id })
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", extraJob.id);
      if (nRelErr) throw new Error(nRelErr.message);
    }
  } catch (nErr) {
    console.warn("[deleteExtraJobAndAdjustInvoiceDirect] note relink warning:", nErr?.message || nErr);
  }
  try {
    if (keptInv?.job_id) {
      const { relinkCommissionsForJobTransition } = await import("./commissionsService.js");
      await relinkCommissionsForJobTransition({
        supabase,
        clientId: sbCtx.clientId,
        fromJobId: extraJob.id,
        toJobId: keptInv.job_id,
        toTabType: "confirmed",
      });
    }
  } catch (cErr) {
    console.warn("[deleteExtraJobAndAdjustInvoiceDirect] commission relink warning:", cErr?.message || cErr);
  }
  const { error: delJobErr } = await supabase.from("pulse_jobs").delete().eq("client_id", sbCtx.clientId).eq("id", extraJob.id);
  if (delJobErr) throw new Error(`Failed deleting extra job: ${delJobErr.message}`);

  if (extraJob.retainer_series_id) {
    const { count, error: cntErr } = await supabase
      .from("pulse_jobs")
      .select("id", { count: "exact", head: true })
      .eq("client_id", sbCtx.clientId)
      .eq("retainer_series_id", extraJob.retainer_series_id);
    if (cntErr) throw new Error(`Failed checking retainer series references: ${cntErr.message}`);
    if ((count || 0) === 0) {
      const { error: delSerErr } = await supabase.from("pulse_retainer_series").delete().eq("client_id", sbCtx.clientId).eq("id", extraJob.retainer_series_id);
      if (delSerErr) throw new Error(`Failed deleting orphaned retainer series: ${delSerErr.message}`);
    }
  }

  const newAmountNum = round2(Number(keepInv?.newAmount) || 0);
  const nextRawCells = Array.isArray(keptInv.raw_cells)
    ? [...keptInv.raw_cells]
    : [
      keptInv.amount ?? "",
      keptInv.invoice_ref || "",
      keptInv.send_date || "",
      keptInv.days_to_pay ?? 30,
      keptInv.status || "",
      keptInv.of_which_recharged || "",
      keptInv.cost_month || "",
    ];
  while (nextRawCells.length < 7) nextRawCells.push("");
  nextRawCells[0] = newAmountNum;
  const nextCustomFormulas = keptInv.custom_formulas && typeof keptInv.custom_formulas === "object" ? { ...keptInv.custom_formulas } : {};
  delete nextCustomFormulas["0"];
  const nextInvSemanticFormulas =
    keptInv.semantic_formulas && typeof keptInv.semantic_formulas === "object"
      ? { ...keptInv.semantic_formulas }
      : {};
  delete nextInvSemanticFormulas.amount;
  if (nextInvSemanticFormulas._exact && typeof nextInvSemanticFormulas._exact === "object") {
    nextInvSemanticFormulas._exact = { ...nextInvSemanticFormulas._exact };
    delete nextInvSemanticFormulas._exact.amount;
    if (Object.keys(nextInvSemanticFormulas._exact).length === 0) delete nextInvSemanticFormulas._exact;
  }
  const invSplit = splitEntityFormulasAndNotes({
    entityType: "job_invoice",
    record: { ...keptInv, custom_formulas: nextCustomFormulas },
    tabName: "Confirmed",
  });
  const lineIdMergePatch =
    mergedLineIdsArr.length > 0
      ? buildJobInvoiceLineIdsDbPatch(
          { accounting_line_ids: mergedLineIdsArr, field_notes: invSplit.fieldNotes },
          { typedReady: allocStatusForMerge.lineAllocationsReady, existingFieldNotes: invSplit.fieldNotes }
        )
      : {};

  const { error: updInvErr } = await supabase
    .from("pulse_job_invoices")
    .update({
      amount: newAmountNum,
      ...(mergedAcctInvId && !keptInv.accounting_invoice_id ? { accounting_invoice_id: mergedAcctInvId } : {}),
      raw_cells: nextRawCells,
      custom_formulas: nextCustomFormulas,
      semantic_formulas: nextInvSemanticFormulas,
      field_formulas: invSplit.fieldFormulas,
      field_notes: invSplit.fieldNotes,
      ...lineIdMergePatch,
    })
    .eq("id", keptInv.id)
    .eq("client_id", sbCtx.clientId);
  if (updInvErr) throw new Error(`Failed updating kept invoice amount: ${updInvErr.message}`);

  if (resolveStage2WriteMode_(sbCtx) === "pure_entity") {
    const [kjRes, kInvsRes, kExpsRes, kPersRes, tki] = await Promise.all([
      supabase.from("pulse_jobs").select("*").eq("client_id", sbCtx.clientId).eq("id", keptInv.job_id).maybeSingle(),
      supabase.from("pulse_job_invoices").select("*").eq("client_id", sbCtx.clientId).eq("job_id", keptInv.job_id),
      supabase.from("pulse_job_expenses").select("*").eq("client_id", sbCtx.clientId).eq("job_id", keptInv.job_id),
      supabase.from("pulse_retainer_periods").select("*").eq("client_id", sbCtx.clientId).eq("job_id", keptInv.job_id),
      loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => ({})),
    ]);
    if (kjRes?.data?.id) {
      const kInvs = kInvsRes.data || [];
      const kExps = kExpsRes.data || [];
      const evalOut = syncAndEvaluatePureJobFormulas_({
        tabName: "Confirmed",
        job: kjRes.data,
        invoices: kInvs,
        expenses: kExps,
        retainerPeriods: kPersRes.data || [],
        tenantKeyInfo: tki || {},
        realParentRow1: Number.isInteger(Number(kjRes.data.sheet_row_num)) && Number(kjRes.data.sheet_row_num) >= 2 ? Number(kjRes.data.sheet_row_num) : 2,
      });
      const { jobPatch, invoicePatches, expensePatches } = buildEvaluatedPureJobUpdatePayloads_(kjRes.data, kInvs, kExps, evalOut);
      const mergeUpds = [];
      if (jobPatch && evalOut?.job?.id) {
        mergeUpds.push(
          supabase
            .from("pulse_jobs")
            .update(jobPatch)
            .eq("id", evalOut.job.id)
            .eq("client_id", sbCtx.clientId)
        );
      }
      for (const invUpd of invoicePatches) {
        mergeUpds.push(
          supabase
            .from("pulse_job_invoices")
            .update(invUpd.patch)
            .eq("id", invUpd.id)
            .eq("client_id", sbCtx.clientId)
        );
      }
      for (const expUpd of expensePatches) {
        mergeUpds.push(
          supabase
            .from("pulse_job_expenses")
            .update(expUpd.patch)
            .eq("id", expUpd.id)
            .eq("client_id", sbCtx.clientId)
        );
      }
      if (mergeUpds.length > 0) {
        const mergeResults = await Promise.all(mergeUpds);
        const mergeErr = mergeResults.find((r) => r?.error)?.error;
        if (mergeErr) throw new Error(`Failed persisting merged job updates: ${mergeErr.message}`);
      }
    }
  }

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: keptInv.job_id, repackSlots: false });
  await bumpCrossInstanceTabRevision_(sbCtx.clientName, "client", "Confirmed").catch(() => { });
  const delUpdCommitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], {
    deferBackgroundRecompute: false,
    deferComparisonRecompute: true,
  });
  await flushImmediateAndScheduleBackgroundClientRecomputes(null, sbCtx.clientName).catch(() => { });

  const amtColBySlot = { 1: "AP", 2: "AW", 3: "BD" };
  const verifiedAmtCell = Number.isInteger(Number(keptInv._jobSheetRowNum)) && Number(keptInv._jobSheetRowNum) >= 2
    ? `${amtColBySlot[(Number(keptInv.slot_index) || 0) + 1] || "AP"}${Number(keptInv._jobSheetRowNum) + Number(keptInv.row_offset || 0)}`
    : null;

  return {
    handled: true,
    success: true,
    rowsToClear,
    verifiedAmtCell,
    newAmountNum,
    extraJobName: extraJob.job_name || delExtra?.jobName || "",
    unassignedInvoices,
    unassignedExpenses,
    didInvalidateCache: Boolean(delUpdCommitRes?.didInvalidateCache),
    clientName: sbCtx.clientName,
    clientSheetId: sbCtx.clientSheetId || "",
    masterSheetId: sbCtx.masterSheetId,
  };
}

/**
 * Direct SQL implementation of `handleAcceptOption` Branch 5 (`isCreateNew`).
 */
export async function createTriageJobDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  option,
  alert,
  clientDefaultDays: fallbackDays = 30,
}) {
  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const writeTab = (alert?.type === "crm" || alert?.sheetName === "CRMComp")
    ? (alert?.mode === "Pipeline" ? "Pipeline" : "Confirmed")
    : "Confirmed";
  const tabType = writeTab === "Pipeline" ? "pipeline" : "confirmed";

  let clientDefaultDays = fallbackDays;
  try {
    const tols = await getToleranceValues(null, sbCtx.masterSheetId || clientSheetId);
    const b52 = parseInt(tols?.defaultDaysToPay, 10);
    if (!Number.isNaN(b52) && b52 >= 0 && b52 <= 365) clientDefaultDays = b52;
  } catch { }

  if (option?.newJobData && (!option.newJobData.inv1DaysToPay || option.newJobData.inv1DaysToPay === "30")) {
    option.newJobData.inv1DaysToPay = String(clientDefaultDays);
  }

  const supabase = getSupabaseAdmin();
  const isPureEntityWrite = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  let headerRow = [];
  let cachedTki = null;
  if (isPureEntityWrite) {
    cachedTki = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
    const jcFlag =
      String(cachedTki?.job_costing_style || "").trim().toLowerCase() === "jobcosting" ||
      Boolean(sbCtx?.metadata?.jobCosting);
    headerRow = buildCanonicalJobTabHeaderRow(writeTab, { isJobCosting: jcFlag });
  } else {
    const { data: bp } = await getLiveClientTabGrid_(sbCtx, writeTab);
    headerRow = Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : [];
    if (
      headerRow.length === 0 &&
      (sbCtx.phase9CalcMode === "pure_relational" || sbCtx.storageMode === "pure_relational" || sbCtx.jobsMode === "relational")
    ) {
      cachedTki = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
      const jcFlag =
        String(cachedTki?.job_costing_style || "").trim().toLowerCase() === "jobcosting" ||
        Boolean(sbCtx?.metadata?.jobCosting);
      headerRow = buildCanonicalJobTabHeaderRow(writeTab, { isJobCosting: jcFlag });
    }
  }
  if (headerRow.length === 0) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: `Could not resolve ${writeTab} columns for client "${sbCtx.clientName || ""}".`,
    };
  }
  const isJobCosting = isJobCostingStyle({ headers: headerRow });

  const daysVal = (v) => {
    if (v === undefined || v === null || v === "") return String(clientDefaultDays);
    const s = String(v).trim();
    if (/^[0-9]{4}[-/]/.test(s) || /[A-Za-z]{3}/.test(s) || /^[0-9]{1,2}\/[0-9]{1,2}\/[0-9]{2,4}/.test(s)) {
      return String(clientDefaultDays);
    }
    const p = parseInt(s.replace(/[^\d-]/g, ""), 10);
    return !Number.isNaN(p) && p >= 0 && p <= 365 ? String(p) : String(clientDefaultDays);
  };

  // Delegate structured Confirmed Fixed Retainers directly to relationalRetainersService
  const structuredType = String(option?.newJobData?.projectType || "").trim().toLowerCase();
  if (
    writeTab === "Confirmed" &&
    structuredType === "retainer" &&
    option?.newJobData?.clientName &&
    option?.newJobData?.jobName
  ) {
    const retSvc = await import("./relationalRetainersService.js");
    const d = option.newJobData;
    const invoicesList = [];
    for (const sNum of [1, 2, 3]) {
      const amt = d[`inv${sNum}Amount`];
      const ref = d[`inv${sNum}Ref`];
      const sent = d[`inv${sNum}SentDate`];
      if (amt || ref || sent) {
        invoicesList.push({
          amount: amt || 0,
          invoiceNo: ref || "",
          sentDate: sent || "",
          daysToPay: Number(daysVal(d[`inv${sNum}DaysToPay`])),
          status: d[`inv${sNum}Status`] || (amt ? "Sent" : ""),
          ofWhichRechgd: d[`inv${sNum}OfWhichRechgd`] || 0,
          costMonth: d[`inv${sNum}CostMonth`] || "",
        });
      }
    }
    const createdRet = await retSvc.createFixedRetainerJobDirect({
      clientSheetId: sbCtx.clientSheetId || clientSheetId,
      masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
      clientName: sbCtx.clientName,
      client: d.clientName,
      jobName: d.jobName,
      projectCode: d.projectCode || "",
      dateConfirmed: toSheetDateFormat(new Date()),
      monthlyRevenue: parseFloat(String(d.revenue || "0").replace(/[£,]/g, "")) || 0,
      monthlyDirectCosts: parseFloat(String(d.directCosts || "0").replace(/[£,]/g, "")) || 0,
      rechargedExpenses: parseFloat(String(d.rechargedExpenses || "0").replace(/[£,]/g, "")) || 0,
      vat: d.vatYesNo || "No",
      startDate: d.startDate || d.inv1SentDate || toSheetDateFormat(new Date()),
      endDate: d.endDate || "",
      initialInvoices: invoicesList,
      defaultDaysToPay: clientDefaultDays,
      useJobCostingCols: isJobCosting,
    });
    if (createdRet?.handled) {
      if (createdRet.success === false) {
        return createdRet;
      }
      return {
        handled: true,
        success: true,
        newRow: createdRet.parentRowNum,
        writeTab,
        jobUuid: createdRet.jobUuid || null,
        cellsWritten: Object.keys(d).length,
        isCreatedRetainer: true,
        clientName: sbCtx.clientName,
        masterSheetId: sbCtx.masterSheetId,
      };
    }
  }

  const createCellUpdates = [];
  if (option?.newJobData && typeof option.newJobData === "object") {
    const d = option.newJobData;
    const strVal = (v) => String(v ?? "").trim();
    const numVal = (v) => String(v ?? "").replace(/[£,]/g, "").trim();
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
        ["AP", numVal(d.inv1Amount)],
        ["AQ", strVal(d.inv1Ref)],
        ["AR", strVal(d.inv1SentDate)],
        ["AS", daysVal(d.inv1DaysToPay)],
        ["AT", strVal(d.inv1Status || (d.inv1Amount ? "Sent" : ""))],
        ["AW", numVal(d.inv2Amount || "")],
        ["AX", strVal(d.inv2Ref || "")],
        ["AY", strVal(d.inv2SentDate || "")],
        ["AZ", d.inv2Amount ? daysVal(d.inv2DaysToPay) : ""],
        ["BA", strVal(d.inv2Status || "")],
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
        ["AP", numVal(d.inv1Amount)],
        ["AQ", strVal(d.inv1Ref)],
        ["AR", strVal(d.inv1SentDate)],
        ["AS", daysVal(d.inv1DaysToPay)],
        ["AT", strVal(d.inv1Status || (d.inv1Amount ? "Sent" : ""))],
        ["AW", numVal(d.inv2Amount || "")],
        ["AX", strVal(d.inv2Ref || "")],
        ["AY", strVal(d.inv2SentDate || "")],
        ["AZ", d.inv2Amount ? daysVal(d.inv2DaysToPay) : ""],
        ["BA", strVal(d.inv2Status || "")],
        ["BD", numVal(d.inv3Amount || "")],
        ["BE", strVal(d.inv3Ref || "")],
        ["BF", strVal(d.inv3SentDate || "")],
        ["BG", d.inv3Amount ? daysVal(d.inv3DaysToPay) : ""],
        ["BH", strVal(d.inv3Status || "")],
        ...confRechargedPairs,
      ];
    for (const [col, val] of fieldMap) {
      if (val !== "") createCellUpdates.push({ col, offset: 0, value: val });
    }
  } else {
    for (const actionString of option?.recommendedActions || []) {
      const regex1 = /write\s+(.+?)\s+to\s+Col(?:umn)?\s+([A-Z]{1,3})(?:\s*[,.()\n]|$)/gi;
      let match1;
      while ((match1 = regex1.exec(actionString)) !== null) {
        const rawVal1 = match1[1].trim();
        const val1 = rawVal1.replace(/^["']|["']$/g, "").trim();
        if (val1 && (rawVal1.startsWith('"') || rawVal1.startsWith("'") || !/\bto\s+[A-Z]{1,3}\d+/i.test(rawVal1))) {
          createCellUpdates.push({ col: match1[2].toUpperCase(), offset: 0, value: val1 });
        }
      }
    }
    if (createCellUpdates.length === 0) {
      let minTextRow = Infinity;
      const parsedText = [];
      for (const actionString of option?.recommendedActions || []) {
        const regex2 = /write\s+(.+?)\s+to\s+([A-Z]{1,3})(\d+)(?:\s*[,(]|$)/gi;
        let match2;
        while ((match2 = regex2.exec(actionString)) !== null) {
          const rawVal2 = match2[1].trim();
          const val2 = rawVal2.replace(/^["']|["']$/g, "").trim();
          const rNum = parseInt(match2[3], 10);
          if (val2 && (rawVal2.startsWith('"') || rawVal2.startsWith("'") || !/\bto\s+[A-Z]{1,3}\d+/i.test(rawVal2))) {
            minTextRow = Math.min(minTextRow, rNum);
            parsedText.push({ col: match2[2].toUpperCase(), origRow: rNum, value: val2 });
          }
        }
      }
      for (const pt of parsedText) {
        createCellUpdates.push({ col: pt.col, offset: Math.max(0, pt.origRow - minTextRow), value: pt.value });
      }
    }
  }

  const safeCreateUpdates = createCellUpdates.filter(({ col }) => {
    const colIdx0 = colLetterToNum(col) - 1;
    if (colIdx0 < 0 || colIdx0 >= 200) return false;
    return !isProtectedTriageJobCol_(col, writeTab, isJobCosting);
  });

  if (safeCreateUpdates.length === 0 && !(isJobCosting && option?.newJobData)) {
    return {
      handled: true,
      statusCode: 400,
      error: "Could not parse any cell writes from create_new recommendedActions. Check the Claude output format.",
    };
  }

  const maxOffset = safeCreateUpdates.reduce((m, u) => Math.max(m, u.offset || 0), 0);
  const minTabRow = tabType === "pipeline" ? 6 : 2;
  let newRow = null;
  try {
    const allocated = await allocateSheetRowsAtomic(sbCtx, tabType, 1 + maxOffset, minTabRow, 50000);
    newRow = allocated[0];
  } catch (allocErr) {
    if (String(sbCtx?.sheetBridgeMode || "").toLowerCase() !== "off") {
      throw allocErr;
    }
    newRow = null;
  }

  const sanitiseNew = (colLetters, val) => {
    if (DAYS_TO_PAY_COLS.has(colLetters)) return daysVal(val);
    const cleanVal = forceTextForTriageCol_(colLetters, formatTriageCellValue_(val, colLetters, writeTab), writeTab);
    const isFormulaTriggerEscape =
      typeof cleanVal === "string" &&
      /^'[\s'’]*[=+\-@]/.test(cleanVal) &&
      isNaN(Number(cleanVal.replace(/^[\s'’]+/, "").trim()));
    return typeof cleanVal === "string" && !cleanVal.startsWith("=")
      ? (isFormulaTriggerEscape ? sanitizeFormulaInput(cleanVal) : stripSheetTextEscape(cleanVal))
      : cleanVal;
  };

  // Pure-entity construction (zero virtual 2D tab projection)
  const invSlotDefByCol = {
    41: [0, "amount"], 42: [0, "invoice_ref"], 43: [0, "send_date"], 44: [0, "days_to_pay"], 45: [0, "status"], 46: [0, "of_which_recharged"], 47: [0, "cost_month"],
    48: [1, "amount"], 49: [1, "invoice_ref"], 50: [1, "send_date"], 51: [1, "days_to_pay"], 52: [1, "status"], 53: [1, "of_which_recharged"], 54: [1, "cost_month"],
    55: [2, "amount"], 56: [2, "invoice_ref"], 57: [2, "send_date"], 58: [2, "days_to_pay"], 59: [2, "status"], 60: [2, "of_which_recharged"], 61: [2, "cost_month"],
  };
  const expSlotDefByCol = {
    75: [0, "description"], 76: [0, "amount"], 77: [0, "vat_applicable"], 78: [0, "received_date"], 79: [0, "days_to_pay"], 80: [0, "status"], 81: [0, "external_app_id"],
    82: [1, "description"], 83: [1, "amount"], 84: [1, "vat_applicable"], 85: [1, "received_date"], 86: [1, "days_to_pay"], 87: [1, "status"], 88: [1, "external_app_id"],
    89: [2, "description"], 90: [2, "amount"], 91: [2, "vat_applicable"], 92: [2, "received_date"], 93: [2, "days_to_pay"], 94: [2, "status"], 95: [2, "external_app_id"],
  };

  const jobDraft = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    tab_type: tabType,
    is_job_costing: isJobCosting,
    sheet_row_num: newRow,
    sheet_child_row_count: maxOffset,
    customer_name: "",
    job_name: "",
    project_code: "",
    date_confirmed: "",
    lead_source: "",
    recharged_expenses: 0,
    uneven_split: "",
    revenue: 0,
    direct_costs: 0,
    vat_applicable: "No",
    job_type: "Project",
    product_line: "",
    start_date: "",
    end_date: "",
    likelihood_pct: null,
    copied_to_confirmed: "",
    custom_formulas: {},
    field_formulas: {},
    field_notes: {},
    semantic_formulas: {},
  };
  const invBuckets = new Map();
  const expBuckets = new Map();
  const parentRowForFormulas = newRow || 2;

  for (const u of safeCreateUpdates) {
    const cIdx = colLetterToNum(u.col) - 1;
    const off = Math.max(0, Number(u.offset) || 0);
    const cleanV = sanitiseNew(u.col, u.value);
    if (invSlotDefByCol[cIdx] && (writeTab === "Confirmed" || cIdx < 60)) {
      const [sIdx, fName] = invSlotDefByCol[cIdx];
      const key = `${off}:${sIdx}`;
      if (!invBuckets.has(key)) {
        invBuckets.set(key, {
          row_offset: off,
          slot_index: sIdx,
          amount: 0,
          invoice_ref: "",
          send_date: "",
          days_to_pay: null,
          status: "",
          of_which_recharged: 0,
          cost_month: "",
          is_placeholder: false,
          custom_formulas: {},
          field_formulas: {},
          field_notes: {},
          semantic_formulas: {},
        });
      }
      applyTypedChildFieldWrite_(invBuckets.get(key), "invoice", fName, cleanV, {
        tabName: writeTab,
        isJobCosting,
        parentRow1: parentRowForFormulas,
        itemRow1: parentRowForFormulas + off,
        slotIndex: sIdx,
        coordKey: String(fName === "amount" ? 0 : fName === "invoice_ref" ? 1 : fName === "send_date" ? 2 : fName === "days_to_pay" ? 3 : fName === "status" ? 4 : fName === "of_which_recharged" ? 5 : 6),
      });
    } else if (expSlotDefByCol[cIdx]) {
      const [sIdx, fName] = expSlotDefByCol[cIdx];
      const key = `${off}:${sIdx}`;
      if (!expBuckets.has(key)) {
        expBuckets.set(key, {
          row_offset: off,
          slot_index: sIdx,
          description: "",
          amount: 0,
          vat_applicable: "No",
          received_date: "",
          days_to_pay: null,
          status: "",
          external_app_id: "",
          is_placeholder: false,
          custom_formulas: {},
          field_formulas: {},
          field_notes: {},
          semantic_formulas: {},
        });
      }
      applyTypedChildFieldWrite_(expBuckets.get(key), "expense", fName, cleanV, {
        tabName: writeTab,
        isJobCosting,
        parentRow1: parentRowForFormulas,
        itemRow1: parentRowForFormulas + off,
        slotIndex: sIdx,
        coordKey: String(fName === "description" ? 0 : fName === "amount" ? 1 : fName === "vat_applicable" ? 2 : fName === "received_date" ? 3 : fName === "days_to_pay" ? 4 : fName === "status" ? 5 : 6),
      });
    } else if (off === 0) {
      const fieldName = getJobFieldNameForCol_(cIdx, isJobCosting);
      if (fieldName) {
        applyTypedJobFieldWrite_(jobDraft, fieldName, cleanV, {
          colIdx0: cIdx,
          tabName: writeTab,
          isJobCosting,
          parentRow1: parentRowForFormulas,
        });
      }
    }
  }

  if (isJobCosting && option?.newJobData) {
    const formulasMap = getJobCostingRowFormulasMap(writeTab, parentRowForFormulas);
    for (const [colIdxStr, fVal] of Object.entries(formulasMap)) {
      const cIdx = parseInt(colIdxStr, 10);
      const fieldName = getJobFieldNameForCol_(cIdx, true);
      if (fieldName) {
        applyTypedJobFieldWrite_(jobDraft, fieldName, fVal, {
          colIdx0: cIdx,
          tabName: writeTab,
          isJobCosting: true,
          parentRow1: parentRowForFormulas,
        });
      }
    }
  }

  const jobInvs = [...invBuckets.values()].map((inv) => ({
    ...inv,
    raw_cells: buildCompatRawCellsForInvoice(inv, writeTab === "Confirmed"),
  }));
  const jobExps = [...expBuckets.values()].map((exp) => ({
    ...exp,
    raw_cells: buildCompatRawCellsForExpense(exp),
  }));

  if (
    !String(jobDraft.customer_name || "").trim() &&
    !String(jobDraft.job_name || "").trim() &&
    jobInvs.length === 0 &&
    jobExps.length === 0
  ) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: `Could not construct job record for ${writeTab}.`,
    };
  }

  const invRefs = jobInvs.map((i) => i.invoice_ref);
  const expIds = jobExps.map((e) => e.external_app_id);
  const { invFkByRef, expFkByExtId } = await resolveSlotFkMapsDirect_(supabase, sbCtx.clientId, {
    invoiceRefs: invRefs,
    expenseIds: expIds,
  });

  const jobSplit = splitEntityFormulasAndNotes({
    entityType: "job",
    record: jobDraft,
    tabName: writeTab,
  });
  const jobInsert = {
    ...jobDraft,
    field_formulas: jobSplit.fieldFormulas,
    field_notes: jobSplit.fieldNotes,
  };

  const { data: insertedJob, error: jInsErr } = await supabase
    .from("pulse_jobs")
    .insert(jobInsert)
    .select("*")
    .single();
  if (jInsErr) throw new Error(`Failed creating triage job: ${jInsErr.message}`);

  let persistedTriageInvs = [];
  if (jobInvs.length > 0) {
    const invInserts = jobInvs.map((rest) => {
      const invSplit = splitEntityFormulasAndNotes({
        entityType: "job_invoice",
        record: rest,
        tabName: writeTab,
      });
      return {
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        ...rest,
        job_id: insertedJob.id,
        accounting_invoice_id: invFkByRef.get(String(rest.invoice_ref || "").trim().toLowerCase()) || null,
        field_formulas: invSplit.fieldFormulas,
        field_notes: invSplit.fieldNotes,
      };
    });
    const { data: iInsData, error: iInsErr } = await supabase.from("pulse_job_invoices").insert(invInserts).select("*");
    if (iInsErr) throw new Error(`Failed creating triage job invoices: ${iInsErr.message}`);
    persistedTriageInvs = iInsData || [];
  }

  let persistedTriageExps = [];
  if (jobExps.length > 0) {
    const expInserts = jobExps.map((rest) => {
      const expSplit = splitEntityFormulasAndNotes({
        entityType: "job_expense",
        record: rest,
        tabName: writeTab,
      });
      return {
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        ...rest,
        job_id: insertedJob.id,
        accounting_direct_cost_id: expFkByExtId.get(String(rest.external_app_id || "").trim().toLowerCase()) || null,
        field_formulas: expSplit.fieldFormulas,
        field_notes: expSplit.fieldNotes,
      };
    });
    const { data: eInsData, error: eInsErr } = await supabase.from("pulse_job_expenses").insert(expInserts).select("*");
    if (eInsErr) throw new Error(`Failed creating triage job expenses: ${eInsErr.message}`);
    persistedTriageExps = eInsData || [];
  }

  if (isPureEntityWrite) {
    const tki = cachedTki || (await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => ({})));
    const evalOut = syncAndEvaluatePureJobFormulas_({
      tabName: writeTab,
      job: insertedJob,
      invoices: persistedTriageInvs,
      expenses: persistedTriageExps,
      retainerPeriods: [],
      tenantKeyInfo: tki || {},
      realParentRow1: parentRowForFormulas,
    });
    const { jobPatch, invoicePatches, expensePatches } = buildEvaluatedPureJobUpdatePayloads_(
      insertedJob,
      persistedTriageInvs,
      persistedTriageExps,
      evalOut
    );
    const semUpds = [];
    if (jobPatch && evalOut?.job?.id) {
      semUpds.push(
        supabase
          .from("pulse_jobs")
          .update(jobPatch)
          .eq("id", evalOut.job.id)
          .eq("client_id", sbCtx.clientId)
      );
    }
    for (const invUpd of invoicePatches) {
      semUpds.push(
        supabase
          .from("pulse_job_invoices")
          .update(invUpd.patch)
          .eq("id", invUpd.id)
          .eq("client_id", sbCtx.clientId)
      );
    }
    for (const expUpd of expensePatches) {
      semUpds.push(
        supabase
          .from("pulse_job_expenses")
          .update(expUpd.patch)
          .eq("id", expUpd.id)
          .eq("client_id", sbCtx.clientId)
      );
    }
    if (semUpds.length > 0) {
      const semRes = await Promise.all(semUpds);
      for (const r of semRes) {
        if (r?.error) throw new Error(`Failed persisting triage semantic formulas: ${r.error.message}`);
      }
    }
  }

  const createdTypeCell = safeCreateUpdates.find((u) => u.offset === 0 && u.col === "AJ");
  const isCreatedRetainer =
    writeTab === "Confirmed" &&
    (structuredType === "retainer" || String(createdTypeCell?.value || "").trim().toLowerCase() === "retainer");

  if (isCreatedRetainer) {
    const retSvc = await import("./relationalRetainersService.js");
    await retSvc.provisionRetainerChildRowsDirect({
      clientSheetId: sbCtx.clientSheetId || clientSheetId,
      masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
      clientName: sbCtx.clientName,
      jobUuid: insertedJob.id,
      parentRowNum: newRow,
      client: insertedJob.customer_name || "",
      jobName: insertedJob.job_name || "",
    }).catch((err) => console.warn("[createTriageJobDirect] Retainer schedule provisioning warning:", err.message));
  }

  if (writeTab === "Confirmed" && insertedJob?.id) {
    const { initializeConfirmedJobBookingsBaseline } = await import("./bookingAdjustmentsService.js");
    const bTki = cachedTki || (await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => ({})));
    await initializeConfirmedJobBookingsBaseline({
      supabase,
      sbCtx,
      jobId: insertedJob.id,
      tenantKeyInfo: bTki || {},
    }).catch((bErr) => console.warn("[createTriageJobDirect] booking baseline init warning:", bErr?.message || bErr));
  }

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: writeTab, jobId: insertedJob.id, repackSlots: false });
  const createCommitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, [writeTab], {
    deferBackgroundRecompute: !isCreatedRetainer,
    deferComparisonRecompute: true,
  });

  return {
    handled: true,
    success: true,
    newRow,
    writeTab,
    jobUuid: insertedJob.id,
    cellsWritten: safeCreateUpdates.length,
    isCreatedRetainer,
    didInvalidateCache: Boolean(createCommitRes?.didInvalidateCache),
    clientName: sbCtx.clientName,
    clientSheetId: sbCtx.clientSheetId || "",
    masterSheetId: sbCtx.masterSheetId,
  };
}

/**
 * Direct SQL implementation of `handleAcceptOption` Branch 6 (Confirmed, Pipeline, and Outgoings quick-fixes).
 */
export async function applyTriageCellUpdatesDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  option,
  alert,
  sessionUser = null,
  isSystemAuthorized = false,
  updateJobRevenue = false,
  keepJobRevenue = false,
}) {
  const cellUpdates = [];
  if (Array.isArray(option?.cellUpdates) && option.cellUpdates.length > 0) {
    for (const u of option.cellUpdates) {
      if (u && u.cell && !cellUpdates.some((x) => x.cell === String(u.cell).toUpperCase())) {
        cellUpdates.push({
          cell: String(u.cell).toUpperCase(),
          value: u.value,
          ...(u.note !== undefined ? { note: u.note } : {}),
        });
      }
    }
  }
  if (option?.vatUpdate && Array.isArray(option.vatUpdate.cells)) {
    for (const cell of option.vatUpdate.cells) {
      const upperCell = String(cell || "").trim().toUpperCase();
      if (upperCell && !cellUpdates.some((u) => u.cell === upperCell)) {
        cellUpdates.push({ cell: upperCell, value: option.vatUpdate.newValue });
      }
    }
  }
  if (!Array.isArray(option?.cellUpdates) || option.cellUpdates.length === 0) {
    for (const u of parseRecommendedActionCellUpdates_(option?.recommendedActions)) {
      if (!cellUpdates.some((x) => x.cell === u.cell)) {
        cellUpdates.push(u);
      }
    }
  }

  const defaultWriteTab = (alert?.type === "crm" || alert?.sheetName === "CRMComp")
    ? (alert?.mode === "Pipeline" ? "Pipeline" : "Confirmed")
    : "Confirmed";
  const writeTab = ALLOWED_WRITE_TABS.has(option?.tabName) ? option.tabName : defaultWriteTab;

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;
  if (!isDirectRelationalWriteEnabled(sbCtx, writeTab === "Outgoings" ? "inputs" : "jobs")) {
    return { handled: false };
  }
  return await withDeferredClientCommit(sbCtx, async () => {
  const supabase = getSupabaseAdmin();
  const callerCanViewSalaries = Boolean(isSystemAuthorized || canViewSalariesAndDividends(sessionUser));

  // ── OUTGOINGS BRANCH ──────────────────────────────────────────────────────
  if (writeTab === "Outgoings") {
    const [{ data: ogItems, error: ogErr }, ymLookups] = await Promise.all([
      fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_outgoing_items")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .order("sheet_row_num", { ascending: true })
          .order("sort_order", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
      ),
      loadClientYmLookups_(sbCtx, supabase),
    ]);
    if (ogErr) throw new Error(`Failed loading Outgoings items: ${ogErr.message}`);
    const ogByRow = new Map();
    const ogById = new Map();
    const ogUnpinned = [];
    for (const it of ogItems || []) {
      if (it?.id) ogById.set(it.id, it);
      const rn = it?.sheet_row_num !== null && it?.sheet_row_num !== undefined ? Number(it.sheet_row_num) : NaN;
      if (Number.isInteger(rn) && rn >= 1 && rn <= 350) {
        ogByRow.set(rn, it);
      } else if (it?.sheet_row_num == null) {
        ogUnpinned.push(it);
      }
    }
    // Mirror deterministic synthetic slot assignment for unpinned items so row-based triage cells resolve accurately
    const triageSectionRanges = {
      contractor: [13, 110],
      making_up_cos: [111, 111],
      dividend: [118, 119],
      expense: [126, 224],
      non_op_income: [262, 272],
      non_op_expense: [282, 292],
    };
    for (const it of ogUnpinned) {
      const sec = String(it?.section || "expense").trim().toLowerCase();
      const [rMin, rMax] = triageSectionRanges[sec] || [126, 224];
      for (let cand = rMin; cand <= rMax; cand++) {
        if (!ogByRow.has(cand)) {
          ogByRow.set(cand, it);
          break;
        }
      }
    }

    if (
      option?.semanticAction?.kind === "update_outgoing_item" &&
      option.semanticAction.fields &&
      cellUpdates.length === 0
    ) {
      const sem = option.semanticAction;
      const targetUuid = String(sem.outgoingItemId || option.outgoingItemUuid || "").trim();
      const targetName = String(sem.vendorName || option.jobName || "").trim().toLowerCase();
      const resolvedSemItem =
        (targetUuid && ogById.get(targetUuid)) ||
        (targetName && (ogItems || []).find((it) => String(it.name || it.raw_scalars?.["0"] || "").trim().toLowerCase() === targetName)) ||
        null;
      if (resolvedSemItem) {
        const semSection = String(resolvedSemItem.section || "contractor").trim().toLowerCase();
        const isProtectedSem = /^recharged expenses \((forecast|recovery)\)$/i.test(String(resolvedSemItem.name || "").trim());
        const isAllowedSem =
          !isProtectedSem &&
          (semSection === "contractor" ||
            semSection === "expense" ||
            semSection === "making_up_cos" ||
            (callerCanViewSalaries && (semSection === "dividend" || semSection === "system")));
        if (isAllowedSem) {
          const patch = {};
          const nextScalars = resolvedSemItem.raw_scalars && typeof resolvedSemItem.raw_scalars === "object"
            ? { ...resolvedSemItem.raw_scalars }
            : {};
          if (sem.fields.vatApplicable !== undefined) {
            const v = String(sem.fields.vatApplicable || "No").trim() || "No";
            patch.vat_applicable = v;
            nextScalars["1"] = v;
          }
          if (sem.fields.name !== undefined) {
            const n = String(sem.fields.name || "").trim();
            patch.name = n;
            patch.is_hidden = n.toLowerCase() === "hide";
            nextScalars["0"] = n;
          }
          const nextYmAmounts = resolvedSemItem.monthly_ym_amounts && typeof resolvedSemItem.monthly_ym_amounts === "object"
            ? { ...resolvedSemItem.monthly_ym_amounts }
            : {};
          const nextFieldNotes = resolvedSemItem.field_notes && typeof resolvedSemItem.field_notes === "object"
            ? { ...resolvedSemItem.field_notes }
            : {};
          let touchedNote = false;
          for (const mu of Array.isArray(sem.monthlyUpdates) ? sem.monthlyUpdates : []) {
            const pYm = String(mu?.periodYm || "").trim();
            if (!/^\d{4}-\d{2}$/.test(pYm)) continue;
            if (mu.amount !== undefined) nextYmAmounts[pYm] = parseNumericOrDefault_(mu.amount, 0);
            if (mu.note !== undefined) {
              if (String(mu.note || "").trim()) nextFieldNotes[`ym:${pYm}`] = String(mu.note);
              else delete nextFieldNotes[`ym:${pYm}`];
              touchedNote = true;
            }
          }
          const { error: semUpErr } = await supabase
            .from("pulse_outgoing_items")
            .update({
              ...patch,
              raw_scalars: nextScalars,
              monthly_ym_amounts: nextYmAmounts,
              field_notes: nextFieldNotes,
            })
            .eq("id", resolvedSemItem.id)
            .eq("client_id", sbCtx.clientId);
          if (semUpErr) throw new Error(`Failed updating Outgoings item ${resolvedSemItem.id}: ${semUpErr.message}`);
          const semOutgCommitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, touchedNote ? ["Outgoings", "OutgNotes"] : ["Outgoings"], {
            ...(touchedNote ? { notesChangedTabs: ["Outgoings"] } : {}),
            deferBackgroundRecompute: true,
            deferComparisonRecompute: true,
          });
          return {
            handled: true,
            success: true,
            writeTab: "Outgoings",
            outgoingItemUuid: resolvedSemItem.id,
            cellsWritten: Object.keys(sem.fields || {}).length + (Array.isArray(sem.monthlyUpdates) ? sem.monthlyUpdates.length : 0),
            safeCellUpdates: [],
            didInvalidateCache: Boolean(semOutgCommitRes?.didInvalidateCache),
            clientName: sbCtx.clientName,
            masterSheetId: sbCtx.masterSheetId,
          };
        }
      }
    }

    if (cellUpdates.length === 0 && (option?.tabName === "Outgoings" || alert?.sheetName === "DirComp" || alert?.type === "expense")) {
      const isVatAction = (option?.title && /vat/i.test(option.title)) || (option?.recommendedActions || []).some((a) => /vat/i.test(a));
      if (isVatAction) {
        const newVatVal = (option?.title && /to\s+["']?no["']?/i.test(option.title)) ? "No" : "Yes";
        const txId = String(alert?.data?.confirmed?.[0] || alert?.data?.accounting?.[6] || alert?.summary?.appId || alert?.summary?.transactionId || "").trim();
        const expectedVendor = String(option?.jobName || alert?.summary?.job || alert?.data?.confirmed?.[3] || "").trim().toLowerCase();
        const directUuid = String(option?.outgoingItemUuid || alert?.outgoingItemUuid || alert?.metadata?.outgoingItemUuid || "").trim();
        let resolvedRow = -1;
        let resolvedItem = (directUuid && ogById.get(directUuid)) || null;
        if (!resolvedItem && txId) {
          for (const it of ogItems || []) {
            const notesObj = it?.cell_notes && typeof it.cell_notes === "object" ? it.cell_notes : {};
            const fNotesObj = it?.field_notes && typeof it.field_notes === "object" ? it.field_notes : {};
            if (
              Object.values(notesObj).some((n) => String(n || "").includes(txId)) ||
              Object.values(fNotesObj).some((n) => String(n || "").includes(txId))
            ) {
              resolvedItem = it;
              break;
            }
          }
          if (!resolvedItem) {
            const { data: ceMatch } = await supabase
              .from("pulse_contractor_entries")
              .select("outgoing_item_id, sheet_row_num")
              .eq("client_id", sbCtx.clientId)
              .eq("external_app_id", txId)
              .limit(1)
              .maybeSingle();
            if (ceMatch?.outgoing_item_id && ogById.has(ceMatch.outgoing_item_id)) {
              resolvedItem = ogById.get(ceMatch.outgoing_item_id);
            } else if (ceMatch?.sheet_row_num >= 13 && ceMatch.sheet_row_num <= 110) {
              resolvedRow = Number(ceMatch.sheet_row_num);
            }
          }
        }
        if (!resolvedItem && resolvedRow === -1 && expectedVendor) {
          const cleanExp = expectedVendor.replace(/[^a-z0-9]/g, "");
          for (const it of ogItems || []) {
            if (it.section && it.section !== "contractor" && it.section !== "expense") continue;
            const rowV = String(it?.name || it?.raw_scalars?.["0"] || "").toLowerCase().replace(/[^a-z0-9]/g, "");
            if (rowV && (rowV === cleanExp || rowV.includes(cleanExp) || cleanExp.includes(rowV))) {
              resolvedItem = it;
              break;
            }
          }
        }
        if (resolvedItem) {
          resolvedRow =
            resolvedItem.sheet_row_num != null && Number.isInteger(Number(resolvedItem.sheet_row_num))
              ? Number(resolvedItem.sheet_row_num)
              : -1;
          for (const [rKey, rVal] of ogByRow.entries()) {
            if (rVal?.id === resolvedItem.id) {
              resolvedRow = rKey;
              break;
            }
          }
          if (resolvedRow !== -1) {
            cellUpdates.push({ cell: `B${resolvedRow}`, value: newVatVal, outgoingItemUuid: resolvedItem.id });
          } else {
            cellUpdates.push({ cell: "B13", value: newVatVal, outgoingItemUuid: resolvedItem.id });
          }
        } else if (resolvedRow !== -1) {
          cellUpdates.push({ cell: `B${resolvedRow}`, value: newVatVal });
        }
      }
    }

    if (cellUpdates.length === 0) {
      return {
        handled: true,
        statusCode: 400,
        error: `Could not identify any cells to update in the spreadsheet for "${option?.jobName || option?.title}". No changes were written.`,
      };
    }

    // Vendor row re-verification if row shifted
    const firstRowM = String(cellUpdates[0]?.cell || "").match(/^[A-Z]+(\d+)$/);
    if (firstRowM && !cellUpdates[0]?.outgoingItemUuid) {
      const expectedRow = parseInt(firstRowM[1], 10);
      const expectedVendor = String(option?.jobName || option?.matchingDetails?.unmatchedJobSummary?.jobName || "").trim().toLowerCase();
      if (expectedVendor) {
        let foundRow = -1;
        for (const [r, it] of ogByRow.entries()) {
          if (r < 13 || r > 110) continue;
          const v = String(it?.name || it?.raw_scalars?.["0"] || "").toLowerCase().trim();
          if (v && (v === expectedVendor || v.includes(expectedVendor) || expectedVendor.includes(v))) {
            foundRow = r;
            break;
          }
        }
        if (foundRow !== -1 && foundRow !== expectedRow) {
          const shift = foundRow - expectedRow;
          for (const u of cellUpdates) {
            u.cell = u.cell.replace(/^([A-Z]+)(\d+)$/, (_, col, r) => `${col}${parseInt(r, 10) + shift}`);
          }
        }
      }
    }

    const protectedOutgoingsRows = new Set();
    for (let r = 220; r <= 235; r++) {
      const it = ogByRow.get(r);
      const label = String(it?.name || it?.raw_scalars?.["0"] || "").trim().toLowerCase();
      if (label === "recharged expenses (forecast)" || label === "recharged expenses recovery") {
        protectedOutgoingsRows.add(r);
      }
    }

    const safeUpdates = filterOutgoingsTriageUpdates_(cellUpdates, {
      protectedOutgoingsRows,
      callerCanViewSalaries,
    });

    const resolveOutgSection_ = (rNum) => {
      if (rNum >= 13 && rNum <= 110) return "contractor";
      if (rNum === 111 || rNum === 112) return "making_up_cos";
      if (rNum >= 115 && rNum <= 123) return "dividend";
      if (rNum >= 126 && rNum <= 224) return "expense";
      if (rNum >= 230 && rNum <= 238) return "system";
      return null;
    };
    const isPureOrRelInputs =
      sbCtx.phase9CalcMode === "pure_relational" ||
      sbCtx.storageMode === "pure_relational" ||
      sbCtx.inputsMode === "relational";

    const touchedItemStates = new Map();
    const touchedMonthlyCols = new Set();
    const contractorEntryPayloads = [];
    for (const u of safeUpdates) {
      const m = String(u.cell || "").match(/^([A-Z]{1,3})(\d+)$/);
      if (!m) continue;
      const colLetters = m[1].toUpperCase();
      const colIdx = colLetterToNum(colLetters) - 1;
      const rowNum = parseInt(m[2], 10);
      let existing = (u.outgoingItemUuid && ogById.get(u.outgoingItemUuid)) || ogByRow.get(rowNum);
      const outgSection = resolveOutgSection_(rowNum);
      if (!existing?.id && (!isPureOrRelInputs || !outgSection)) {
        return {
          handled: true,
          success: false,
          statusCode: 409,
          error: `Outgoings target row ${rowNum} could not be resolved. Please refresh and try again.`,
        };
      }

      const stateKey = existing?.id || `new:${rowNum}`;
      let st = touchedItemStates.get(stateKey);
      if (!st) {
        const baseRec = existing || {
          id: null,
          sheet_row_num: rowNum,
          section: outgSection,
          sort_order: rowNum,
          name: "",
          vat_applicable: "No",
          invoice_timing: "Curr",
          payment_timing: "Curr",
          delivery_pct: outgSection === "contractor" ? 1 : 0,
          raw_scalars:
            outgSection === "contractor" || outgSection === "expense"
              ? { "1": "No", "2": "Curr", "3": "Curr", "4": outgSection === "contractor" ? 1 : 0 }
              : {},
          monthly_amounts: {},
          custom_formulas: {},
          cell_notes: {},
        };
        const hydrated = hydrateEntityFormulasAndNotes_(baseRec, {
          entityType: "outgoing_item",
          ymLookup: ymLookups.Outgoings,
        });
        st = {
          isNew: !existing?.id,
          existing: baseRec,
          rawScalars: baseRec.raw_scalars && typeof baseRec.raw_scalars === "object" ? { ...baseRec.raw_scalars } : {},
          monthlyAmounts: resolveSemanticMonthlyColMap_(baseRec, "monthly_ym_amounts", "monthly_amounts", ymLookups.Outgoings.ymToCol),
          customFormulas: hydrated.customFormulas,
          cellNotes: hydrated.cellNotes,
          patch: {},
          contractorCols: new Set(),
        };
        touchedItemStates.set(stateKey, st);
      }

      const cleanVal = forceTextForTriageCol_(colLetters, formatTriageCellValue_(u.value, colLetters, "Outgoings"), "Outgoings");
      const isFormulaTriggerEscape =
        typeof cleanVal === "string" &&
        /^'[\s'’]*[=+\-@]/.test(cleanVal) &&
        isNaN(Number(cleanVal.replace(/^[\s'’]+/, "").trim()));
      const sqlVal =
        typeof cleanVal === "string" && !cleanVal.startsWith("=")
          ? (isFormulaTriggerEscape ? sanitizeFormulaInput(cleanVal) : stripSheetTextEscape(cleanVal))
          : cleanVal;
      if (colIdx <= 5) {
        const { value: writtenVal } = applyNormalizedCellWrite_(
          st.rawScalars,
          st.customFormulas,
          String(colIdx),
          "Outgoings",
          rowNum - 1,
          colIdx,
          sqlVal,
          { preserveFormulaEscape: true }
        );
        if (colIdx === 0) {
          st.patch.name = String(writtenVal ?? "").trim();
          st.patch.is_hidden = st.patch.name.toLowerCase() === "hide";
        } else if (colIdx === 1) {
          st.patch.vat_applicable = String(writtenVal ?? "No").trim() || "No";
        } else if (colIdx === 2) {
          st.patch.invoice_timing = String(writtenVal ?? "Curr").trim() || "Curr";
        } else if (colIdx === 3) {
          st.patch.payment_timing = String(writtenVal ?? "Curr").trim() || "Curr";
        } else if (colIdx === 4) {
          const pctNum = parseFloat(String(writtenVal ?? "").replace(/%/g, "").trim());
          st.patch.delivery_pct = Number.isFinite(pctNum) ? (pctNum > 1 ? pctNum / 100 : pctNum) : (st.existing.delivery_pct ?? 0);
        }
      } else {
        applyNormalizedCellWrite_(
          st.monthlyAmounts,
          st.customFormulas,
          String(colIdx),
          "Outgoings",
          rowNum - 1,
          colIdx,
          sqlVal,
          { preserveFormulaEscape: true }
        );
        if (OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) {
          touchedMonthlyCols.add(colIdx);
          if (rowNum >= 13 && rowNum <= 111) st.contractorCols.add(colIdx);
        }
      }
      if (u.note !== undefined) {
        const noteStr = String(u.note ?? "");
        if (noteStr.trim()) st.cellNotes[String(colIdx)] = noteStr;
        else delete st.cellNotes[String(colIdx)];
        if (OUTGOINGS_MONTHLY_COL_SET.has(colIdx)) {
          touchedMonthlyCols.add(colIdx);
          if (rowNum >= 13 && rowNum <= 111) st.contractorCols.add(colIdx);
        }
      }
    }

    let anyNoteChanged = false;
    for (const st of touchedItemStates.values()) {
      const split = splitEntityFormulasAndNotes({
        entityType: "outgoing_item",
        record: {
          custom_formulas: st.customFormulas,
          cell_notes: st.cellNotes,
          field_formulas: st.existing?.field_formulas,
          field_notes: st.existing?.field_notes,
        },
        tabName: "Outgoings",
        colToYm: ymLookups.Outgoings.colToYm,
      });
      const mergedMonthlyYm = mergePreservedOutOfWindowYmMap_(
        st.existing?.monthly_ym_amounts,
        convertColMapToYmMap(st.monthlyAmounts, ymLookups.Outgoings.colToYm),
        ymLookups.Outgoings.ymToCol
      );
      let savedItemId = st.existing.id;
      if (st.isNew) {
        const { data: insRow, error: insErr } = await supabase
          .from("pulse_outgoing_items")
          .insert({
            client_id: sbCtx.clientId,
            client_name: sbCtx.clientName,
            section: st.existing.section,
            sort_order: st.existing.sort_order,
            sheet_row_num: st.existing.sheet_row_num,
            name: st.patch.name ?? st.existing.name,
            vat_applicable: st.patch.vat_applicable ?? st.existing.vat_applicable,
            invoice_timing: st.patch.invoice_timing ?? st.existing.invoice_timing,
            payment_timing: st.patch.payment_timing ?? st.existing.payment_timing,
            delivery_pct: st.patch.delivery_pct ?? st.existing.delivery_pct,
            is_hidden: st.patch.is_hidden ?? false,
            raw_scalars: st.rawScalars,
            monthly_amounts: st.monthlyAmounts,
            monthly_ym_amounts: mergedMonthlyYm,
            custom_formulas: st.customFormulas,
            cell_notes: st.cellNotes,
            field_formulas: split.fieldFormulas,
            field_notes: split.fieldNotes,
          })
          .select("id")
          .single();
        if (insErr) throw new Error(`Failed inserting Outgoings triage row ${st.existing.sheet_row_num}: ${insErr.message}`);
        savedItemId = insRow?.id || null;
      } else {
        const { error: upErr } = await supabase
          .from("pulse_outgoing_items")
          .update({
            ...st.patch,
            raw_scalars: st.rawScalars,
            monthly_amounts: st.monthlyAmounts,
            monthly_ym_amounts: mergedMonthlyYm,
            custom_formulas: st.customFormulas,
            cell_notes: st.cellNotes,
            field_formulas: split.fieldFormulas,
            field_notes: split.fieldNotes,
          })
          .eq("id", st.existing.id)
          .eq("client_id", sbCtx.clientId);
        if (upErr) throw new Error(`Failed updating Outgoings triage row ${st.existing.sheet_row_num}: ${upErr.message}`);
      }
      if (st.contractorCols.size > 0 && savedItemId) {
        anyNoteChanged = true;
        for (const cIdx of st.contractorCols) {
          contractorEntryPayloads.push({
            outgoingItemId: savedItemId,
            rowNum: st.existing.sheet_row_num,
            colIdx: cIdx,
            noteStr: String(st.cellNotes[String(cIdx)] || ""),
            customFormula: String(st.customFormulas[String(cIdx)] || ""),
          });
        }
      }
    }

    if (contractorEntryPayloads.length > 0) {
      let ogHeaderRow = [];
      if (resolveStage2WriteMode_(sbCtx) === "pure_entity") {
        for (const [cIdx, ym] of (ymLookups?.Outgoings?.colToYm || new Map()).entries()) {
          ogHeaderRow[cIdx] = ym;
        }
      } else {
        const { data: ogBp } = await getLiveClientTabGrid_(sbCtx, "Outgoings");
        ogHeaderRow = Array.isArray(ogBp?.values_grid?.[0]) ? ogBp.values_grid[0] : [];
      }
      await syncOutgoingsContractorEntriesForCells_(supabase, sbCtx, ymLookups, contractorEntryPayloads, ogHeaderRow);
    }
    if (touchedMonthlyCols.size > 0) {
      const cosRes = await recomputeMakingUpCosNotesForCols_(supabase, sbCtx, ymLookups, [...touchedMonthlyCols]).catch(() => null);
      if (cosRes?.cosNoteChanged) anyNoteChanged = true;
    }

    const commitTabs = anyNoteChanged ? ["Outgoings", "OutgNotes"] : ["Outgoings"];
    const outgCommitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, commitTabs, {
      ...(anyNoteChanged ? { notesChangedTabs: ["Outgoings"] } : {}),
      deferBackgroundRecompute: true,
      deferComparisonRecompute: true,
    });
    return {
      handled: true,
      success: true,
      writeTab: "Outgoings",
      cellsWritten: cellUpdates.length,
      safeCellUpdates: safeUpdates,
      didInvalidateCache: Boolean(outgCommitRes?.didInvalidateCache),
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  // ── CONFIRMED / PIPELINE BRANCH ───────────────────────────────────────────
  const semJobAction = option?.semanticAction?.kind === "update_job_and_child" ? option.semanticAction : null;
  if (cellUpdates.length === 0 && !semJobAction) {
    return {
      handled: true,
      statusCode: 400,
      error: `Could not identify any cells to update in the spreadsheet for "${option?.jobName || option?.title}". No changes were written.`,
    };
  }

  const tabType = writeTab === "Pipeline" ? "pipeline" : "confirmed";
  const isPureEntityTriage = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  const [bpRes, jobsRes, tkiRes] = await Promise.all([
    isPureEntityTriage ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, writeTab),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", tabType)
        .order("sheet_row_num", { ascending: true })
        .order("id", { ascending: true })
    ),
    isPureEntityTriage ? loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null) : Promise.resolve(null),
  ]);
  const { data: bp } = bpRes || {};
  const { data: jobs, error: jobsErr } = jobsRes || {};
  if (jobsErr) throw new Error(`Failed loading ${writeTab} jobs: ${jobsErr.message}`);

  let headerRow = Array.isArray(bp?.values_grid?.[0]) ? bp.values_grid[0] : [];
  if (isPureEntityTriage || (
    headerRow.length === 0 &&
    (sbCtx.phase9CalcMode === "pure_relational" || sbCtx.storageMode === "pure_relational" || sbCtx.jobsMode === "relational")
  )) {
    const jcFlag = Boolean(
      (jobs || []).some((j) => Boolean(j?.is_job_costing)) ||
      String(tkiRes?.job_costing_style || "").trim().toLowerCase() === "jobcosting" ||
      sbCtx?.metadata?.jobCosting
    );
    headerRow = buildCanonicalJobTabHeaderRow(writeTab, { isJobCosting: jcFlag });
  }
  const isJobCostingWriteTab = isJobCostingStyle({ headers: headerRow });

  const parseValidRow_ = (v) =>
    v !== null && v !== undefined && v !== "" && Number.isInteger(Number(v)) && Number(v) >= 2 ? Number(v) : null;
  const placedByJobId = new Map();
  if ((jobs || []).some((j) => parseValidRow_(j?.sheet_row_num) === null)) {
    const jobsBundle = await preloadClientRelationalJobsBundle(sbCtx, {
      includeConfirmed: writeTab === "Confirmed",
      includePipeline: writeTab === "Pipeline",
    });
    const placed = buildPhase8PlacedJobsList_({
      jobs: jobs || [],
      invoicesByJobId: jobsBundle?.invoicesByJobId,
      expensesByJobId: jobsBundle?.expensesByJobId,
      retainerPeriodsByJobId: jobsBundle?.retainerPeriodsByJobId,
      seriesById: jobsBundle?.relLookup?.seriesById,
      bridgeLayoutByEntityKey: jobsBundle?.bridgeLayoutByTab?.[writeTab] || null,
    });
    for (const pj of placed) {
      if (pj?.job?.id) placedByJobId.set(pj.job.id, { baseRow: pj.baseRow, maxChild: pj.maxChild });
    }
  }
  const getJobSpan_ = (j) => {
    if (!j) return null;
    const placed = placedByJobId.get(j.id);
    if (placed) return placed;
    const r = parseValidRow_(j.sheet_row_num);
    return r !== null ? { baseRow: r, maxChild: Math.max(0, Number(j.sheet_child_row_count) || 0) } : null;
  };

  // SQL row re-verification (verbatim triageEngine.js:12530-12619)
  const alertType = alert?.type || alert?.sheetName;
  let primaryJob = null;
  const targetUuidHint = option?.jobUuid || semJobAction?.jobId || null;
  if (targetUuidHint && UUID_REGEX.test(String(targetUuidHint))) {
    primaryJob = (jobs || []).find((j) => j.id === targetUuidHint) || null;
  }

  // Pure semantic-action-only execution (no legacy A1 cellUpdates needed)
  if (cellUpdates.length === 0 && semJobAction) {
    if (!primaryJob?.id) {
      return {
        handled: true,
        success: false,
        statusCode: 409,
        error: `Target job could not be found in ${writeTab}. Please refresh and try again.`,
      };
    }
    const semSlotKind = semJobAction.childUpdates?.some((u) => u.kind === "invoice")
      ? "invoice"
      : semJobAction.childUpdates?.some((u) => u.kind === "expense")
        ? "expense"
        : null;
    const { isAutoInvoicePlaceholderRef_: semIsAutoInvPh_, isAutoExpensePlaceholderId_: semIsAutoExpPh_ } = await import("./workspaces.js");
    const semRes = await executePureJobMutationDirect_({
      sbCtx,
      supabase,
      tabName: writeTab,
      job: primaryJob,
      normalizeKind: semSlotKind,
      repackSlots: Boolean(semSlotKind),
      skipCommit: false,
      mutateEntitiesFn: async ({ job: draftJob, invoices, expenses, retainerPeriods, isJobCosting }) => {
        const parentRow1 = parseValidRow_(draftJob.sheet_row_num) ?? 2;
        for (const [fName, val] of Object.entries(semJobAction.jobFields || {})) {
          applyTypedJobFieldWrite_(draftJob, fName, val, {
            tabName: writeTab,
            isJobCosting,
            parentRow1,
          });
        }
        if (semSlotKind === "invoice") {
          const isMultiRowFixedRetMin =
            isFixedScheduleRetainerEntity(draftJob, retainerPeriods) &&
            !isVariableRetainerEntity_(draftJob) &&
            Math.max(0, Number(draftJob.sheet_child_row_count) || 0, retainerPeriods.length) >= 1;
          const tgt = resolveEntitySlotTarget_(invoices, {
            kind: "invoice",
            minRowOffset: isMultiRowFixedRetMin ? 1 : 0,
            explicitEntityId: semJobAction.jobInvoiceId || null,
            requestedSlot0: Math.max(0, (Number(semJobAction.targetSlotNum) || 1) - 1),
            targetRefOrId: alert?.summary?.invoiceNo || "",
            targetAmount: alert?.summary?.amount || 0,
            writesRef: (semJobAction.childUpdates || []).some((u) => u.field === "invoice_ref" && String(u.value ?? "").trim() !== ""),
            isAutoPlaceholderFn: semIsAutoInvPh_,
            isPlaceholderFn: isPlaceholderInvoice,
          });
          let targetInv = tgt.item;
          if (!targetInv) {
            targetInv = {
              client_id: sbCtx.clientId,
              client_name: sbCtx.clientName,
              job_id: draftJob.id,
              row_offset: tgt.row_offset,
              slot_index: tgt.slot_index,
              amount: 0, invoice_ref: "", send_date: "", days_to_pay: null, status: "", of_which_recharged: 0, cost_month: "",
              is_placeholder: false, custom_formulas: {}, field_formulas: {}, field_notes: {}, semantic_formulas: {},
            };
            invoices.push(targetInv);
          }
          for (const cu of semJobAction.childUpdates || []) {
            if (cu.kind !== "invoice") continue;
            applyTypedChildFieldWrite_(targetInv, "invoice", cu.field, cu.value, {
              tabName: writeTab, isJobCosting, parentRow1, itemRow1: parentRow1 + targetInv.row_offset, slotIndex: targetInv.slot_index,
            });
          }
          targetInv.raw_cells = buildCompatRawCellsForInvoice(targetInv, writeTab === "Confirmed");
        } else if (semSlotKind === "expense") {
          const isMultiRowFixedRetMin =
            isFixedScheduleRetainerEntity(draftJob, retainerPeriods) &&
            !isVariableRetainerEntity_(draftJob) &&
            Math.max(0, Number(draftJob.sheet_child_row_count) || 0, retainerPeriods.length) >= 1;
          const tgt = resolveEntitySlotTarget_(expenses, {
            kind: "expense",
            minRowOffset: isMultiRowFixedRetMin ? 1 : 0,
            explicitEntityId: semJobAction.jobExpenseId || null,
            requestedSlot0: Math.max(0, (Number(semJobAction.targetSlotNum) || 1) - 1),
            targetRefOrId: alert?.summary?.transactionId || alert?.summary?.appId || "",
            targetAmount: alert?.summary?.amount || 0,
            writesRef: (semJobAction.childUpdates || []).some((u) => u.field === "external_app_id" && String(u.value ?? "").trim() !== ""),
            isAutoPlaceholderFn: semIsAutoExpPh_,
            isPlaceholderFn: isPlaceholderExpense,
          });
          let targetExp = tgt.item;
          if (!targetExp) {
            targetExp = {
              client_id: sbCtx.clientId,
              client_name: sbCtx.clientName,
              job_id: draftJob.id,
              row_offset: tgt.row_offset,
              slot_index: tgt.slot_index,
              description: "", amount: 0, vat_applicable: "No", received_date: "", days_to_pay: null, status: "", external_app_id: "",
              is_placeholder: false, custom_formulas: {}, field_formulas: {}, field_notes: {}, semantic_formulas: {},
            };
            expenses.push(targetExp);
          }
          for (const cu of semJobAction.childUpdates || []) {
            if (cu.kind !== "expense") continue;
            applyTypedChildFieldWrite_(targetExp, "expense", cu.field, cu.value, {
              tabName: writeTab, isJobCosting, parentRow1, itemRow1: parentRow1 + targetExp.row_offset, slotIndex: targetExp.slot_index,
            });
          }
          targetExp.raw_cells = buildCompatRawCellsForExpense(targetExp);
        }
        return { state: { job: draftJob, invoices, expenses, retainerPeriods: [] } };
      },
    });
    if (!semRes?.handled) return { handled: false };
    return {
      handled: true,
      success: true,
      writeTab,
      jobUuid: primaryJob.id,
      cellsWritten: Object.keys(semJobAction.jobFields || {}).length + (semJobAction.childUpdates?.length || 0),
      safeCellUpdates: [],
      updatedJobRevenue: false,
      didInvalidateCache: Boolean(semRes?.didInvalidateCache),
      clientName: sbCtx.clientName,
      clientSheetId: sbCtx.clientSheetId || "",
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  const firstRowMatch = String(cellUpdates[0]?.cell || "").match(/^[A-Z]+(\d+)$/);
  if (
    firstRowMatch &&
    (alertType === "invoice" || alert?.sheetName === "InvComp" || alertType === "expense" || alert?.sheetName === "DirComp" || alertType === "crm" || alert?.sheetName === "CRMComp")
  ) {
    const expectedRow = parseInt(firstRowMatch[1], 10);
    const expectedJobName = String(option?.jobName || option?.matchingDetails?.unmatchedJobSummary?.jobName || "").trim().toLowerCase();
    const expectedCustomer = String(option?.matchingDetails?.unmatchedJobSummary?.clientName || "").trim().toLowerCase();
    const expectedRevenue = String(option?.matchingDetails?.unmatchedJobSummary?.revenue || "").trim();
    const expectedStart = String(option?.matchingDetails?.unmatchedJobSummary?.startDate || "").trim();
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

    const jobMatchesSql = (j, { requireParentFields = false, ignoreRevenue = false, requireCustomerIfAvailable = false } = {}) => {
      if (!j) return false;
      const jName = String(j.job_name || "").trim().toLowerCase();
      if (jName !== expectedJobName) return false;
      if (requireCustomerIfAvailable && expectedCustomer) {
        const jCust = String(j.customer_name || "").trim().toLowerCase();
        if (jCust && jCust !== expectedCustomer) return false;
      }
      const jRev = j.revenue;
      const jStart = String(j.jc_start_date || j.start_date || "").trim();
      if (!ignoreRevenue) {
        if (expectedRevNum !== null) {
          const jRevNum = parseRevNum(jRev);
          if (jRevNum !== null) {
            if (Math.abs(jRevNum - expectedRevNum) > 0.01) return false;
          } else if (requireParentFields) {
            return false;
          }
        } else if (expectedRevenue) {
          if (jRev !== null && jRev !== undefined && String(jRev).trim().toLowerCase() !== expectedRevenue.toLowerCase()) return false;
          if (requireParentFields && (jRev === null || jRev === undefined || String(jRev).trim() === "")) return false;
        }
      }
      if (expectedStart && jStart && !datesMatch_(jStart, expectedStart)) return false;
      if (requireParentFields && expectedStart && !jStart) return false;
      return true;
    };

    if (expectedJobName) {
      const pSpan = primaryJob ? getJobSpan_(primaryJob) : null;
      const ownerAtExpected = (jobs || []).find((j) => {
        const s = getJobSpan_(j);
        return s && expectedRow >= s.baseRow && expectedRow <= s.baseRow + s.maxChild;
      });
      const shiftUpdatesToJob_ = (targetJob) => {
        const targetSpan = getJobSpan_(targetJob);
        const targetBaseRow = targetSpan?.baseRow;
        if (targetBaseRow !== null && targetBaseRow !== undefined) {
          const rowShift =
            parseValidRow_(targetJob.sheet_row_num) === null && !ownerAtExpected && expectedRow >= 2 && expectedRow <= 2 + (targetSpan?.maxChild || 0)
              ? targetBaseRow - 2
              : targetBaseRow - expectedRow;
          if (rowShift !== 0) {
            for (const u of cellUpdates) {
              u.cell = u.cell.replace(/^([A-Z]+)(\d+)$/, (_, col, r) => `${col}${parseInt(r, 10) + rowShift}`);
            }
          }
        }
      };

      if (primaryJob && jobMatchesSql(primaryJob, { requireParentFields: false }) && pSpan) {
        if (expectedRow < pSpan.baseRow || expectedRow > pSpan.baseRow + pSpan.maxChild) {
          const rowShift =
            parseValidRow_(primaryJob.sheet_row_num) === null && expectedRow >= 2 && expectedRow <= 2 + pSpan.maxChild
              ? pSpan.baseRow - 2
              : pSpan.baseRow - expectedRow;
          if (rowShift !== 0) {
            for (const u of cellUpdates) {
              u.cell = u.cell.replace(/^([A-Z]+)(\d+)$/, (_, col, r) => `${col}${parseInt(r, 10) + rowShift}`);
            }
          }
        }
      } else if (ownerAtExpected && jobMatchesSql(ownerAtExpected, { requireParentFields: false })) {
        primaryJob = ownerAtExpected;
      } else {
        const matchedMoved =
          (jobs || []).find((j) => jobMatchesSql(j, { requireParentFields: true })) ||
          (jobs || []).find((j) => jobMatchesSql(j, { requireParentFields: false })) ||
          null;
        if (matchedMoved) {
          primaryJob = matchedMoved;
          shiftUpdatesToJob_(matchedMoved);
        } else if (primaryJob && pSpan && jobMatchesSql(primaryJob, { requireParentFields: false, ignoreRevenue: true, requireCustomerIfAvailable: true })) {
          if (expectedRow < pSpan.baseRow || expectedRow > pSpan.baseRow + pSpan.maxChild) {
            shiftUpdatesToJob_(primaryJob);
          }
        } else if (ownerAtExpected && jobMatchesSql(ownerAtExpected, { requireParentFields: false, ignoreRevenue: true, requireCustomerIfAvailable: true })) {
          primaryJob = ownerAtExpected;
        } else {
          const driftCandidates = (jobs || []).filter((j) =>
            jobMatchesSql(j, { requireParentFields: true, ignoreRevenue: true, requireCustomerIfAvailable: true })
          );
          if (driftCandidates.length === 1) {
            primaryJob = driftCandidates[0];
            shiftUpdatesToJob_(driftCandidates[0]);
          } else {
            return {
              handled: true,
              statusCode: 409,
              error: `Job "${option?.jobName || expectedJobName}" could not be found in the ${writeTab} tab. Please click "Re-run analysis" or go back to the alert list and reopen this alert to refresh before accepting.`,
            };
          }
        }
      }
    }
  } else if (firstRowMatch && primaryJob && parseValidRow_(primaryJob.sheet_row_num) === null) {
    const expectedRow = parseInt(firstRowMatch[1], 10);
    const pSpan = getJobSpan_(primaryJob);
    if (pSpan && (expectedRow < pSpan.baseRow || expectedRow > pSpan.baseRow + pSpan.maxChild)) {
      const rowShift = expectedRow >= 2 && expectedRow <= 2 + pSpan.maxChild ? pSpan.baseRow - 2 : pSpan.baseRow - expectedRow;
      if (rowShift !== 0) {
        for (const u of cellUpdates) {
          u.cell = u.cell.replace(/^([A-Z]+)(\d+)$/, (_, col, r) => `${col}${parseInt(r, 10) + rowShift}`);
        }
      }
    }
  }

  // Group updates by owning job
  const findOwningJob = (rowNum) => {
    const exact = (jobs || []).find((j) => {
      const s = getJobSpan_(j);
      return s && rowNum >= s.baseRow && rowNum <= s.baseRow + s.maxChild;
    });
    return exact || primaryJob || null;
  };

  const safeUpdates = cellUpdates.filter(({ cell }) => {
    const m = String(cell || "").match(/^([A-Z]{1,3})(\d+)$/);
    if (!m) return false;
    const rn = parseInt(m[2], 10);
    const colIdx0 = m[1].split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
    if (rn < 2 || rn > 1000000 || colIdx0 < 0 || colIdx0 >= 200) return false;
    return !isProtectedTriageJobCol_(m[1], writeTab, isJobCostingWriteTab);
  });

  if (safeUpdates.length === 0) {
    return {
      handled: true,
      success: true,
      writeTab,
      cellsWritten: 0,
      safeCellUpdates: [],
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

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

  const updatesByJobId = new Map();
  for (const u of safeUpdates) {
    const m = String(u.cell || "").match(/^([A-Z]{1,3})(\d+)$/);
    const rn = parseInt(m[2], 10);
    const owner = findOwningJob(rn);
    if (!owner?.id) {
      return {
        handled: true,
        success: false,
        statusCode: 409,
        error: `Job for row ${rn} could not be found in ${writeTab}. Please refresh and try again.`,
      };
    }
    if (!updatesByJobId.has(owner.id)) updatesByJobId.set(owner.id, { job: owner, updates: [] });
    updatesByJobId.get(owner.id).updates.push({ ...u, colLetters: m[1].toUpperCase(), origRow: rn });
  }

  const [{ resolveLiveInvoiceSlot_, resolveLiveExpenseSlot_, isAutoInvoicePlaceholderRef_, isAutoExpensePlaceholderId_ }, tolerances] = await Promise.all([
    import("./workspaces.js"),
    getToleranceValues(null, sbCtx.masterSheetId || clientSheetId).catch(() => null),
  ]);

  const jobGroups = [...updatesByJobId.values()];
  let anyUpdatedJobRevenue = false;
  let anyDidInvalidateCache = false;
  for (let gIdx = 0; gIdx < jobGroups.length; gIdx++) {
    const { job, updates: jobUpdatesRaw } = jobGroups[gIdx];
    const isLastGroup = gIdx === jobGroups.length - 1;
    const realParent = getJobSpan_(job)?.baseRow ?? parseValidRow_(job.sheet_row_num) ?? 2;
    const jobUpdates = jobUpdatesRaw.map((u) => ({ ...u }));

    const nonBlank = jobUpdates.filter((u) => String(u.value ?? "").trim() !== "");
    const firstInv = nonBlank.find((u) => invColToSlot[u.colLetters]);
    const firstExp = nonBlank.find((u) => expColToSlot[u.colLetters]);
    const slotType = firstInv && firstExp ? "both" : firstInv ? "invoice" : firstExp ? "expense" : null;

    const reconcRes = await executePureJobMutationDirect_({
      sbCtx,
      supabase,
      tabName: writeTab,
      job,
      normalizeKind: slotType,
      tolerances,
      repackSlots: Boolean(slotType),
      skipCommit: !isLastGroup,
      mutateEntitiesFn: async ({ job: draftJob, invoices, expenses, retainerPeriods, seriesRow, isJobCosting }) => {
        const invFieldByShort = { a: "amount", ref: "invoice_ref", sent: "send_date", days: "days_to_pay", st: "status", rech: "of_which_recharged", cm: "cost_month" };
        const expFieldByShort = { d: "description", a: "amount", v: "vat_applicable", dt: "received_date", dp: "days_to_pay", st: "status", id: "external_app_id" };
        const invCoordByShort = { a: "0", ref: "1", sent: "2", days: "3", st: "4", rech: "5", cm: "6" };
        const expCoordByShort = { d: "0", a: "1", v: "2", dt: "3", dp: "4", st: "5", id: "6" };

        let activeInvTarget = null;
        let activeExpTarget = null;
        let activeSlotInfo = null;
        const jobAmtUpdate = firstInv
          ? jobUpdates.find((u) => invColToSlot[u.colLetters]?.f === "a" && String(u.value ?? "").trim() !== "")
          : null;
        const resolvedSlotAmount = jobAmtUpdate
          ? parseNumericOrDefault_(jobAmtUpdate.value, alert?.summary?.amount || 0)
          : (alert?.summary?.amount || 0);

        if (firstInv) {
          const origSlot = invColToSlot[firstInv.colLetters].s;
          const origOffset = Math.max(0, firstInv.origRow - realParent);
          const writesInvRef = jobUpdates.some(
            (u) => invColToSlot[u.colLetters]?.f === "ref" && String(u.value ?? "").trim() !== ""
          );
          const isMultiRowFixedRetMin =
            isFixedScheduleRetainerEntity(draftJob, retainerPeriods) &&
            !isVariableRetainerEntity_(draftJob) &&
            Math.max(0, Number(draftJob.sheet_child_row_count) || 0, retainerPeriods.length) >= 1;
          const tgt = resolveEntitySlotTarget_(invoices, {
            kind: "invoice",
            requestedOffset: origOffset,
            minRowOffset: isMultiRowFixedRetMin ? 1 : 0,
            requestedSlot0: origSlot - 1,
            explicitEntityId: option?.semanticAction?.jobInvoiceId || null,
            targetRefOrId: alert?.summary?.invoiceNo || "",
            targetAmount: resolvedSlotAmount,
            amountTolerance: tolerances?.invoiceAmountTolerance || 5,
            writesRef: writesInvRef,
            isAutoPlaceholderFn: isAutoInvoicePlaceholderRef_,
            isPlaceholderFn: isPlaceholderInvoice,
          });
          activeInvTarget = tgt.item;
          if (!activeInvTarget) {
            activeInvTarget = {
              client_id: sbCtx.clientId,
              client_name: sbCtx.clientName,
              job_id: draftJob.id,
              row_offset: tgt.row_offset,
              slot_index: tgt.slot_index,
              amount: 0, invoice_ref: "", send_date: "", days_to_pay: null, status: "", of_which_recharged: 0, cost_month: "",
              is_placeholder: false, custom_formulas: {}, field_formulas: {}, field_notes: {}, semantic_formulas: {},
            };
            invoices.push(activeInvTarget);
          }
          activeSlotInfo = { type: "invoice", target: activeInvTarget };
          if (alert?.type === "invoice" || alert?.sheetName === "InvComp") {
            const authInvClient = String(alert?.summary?.client || alert?.data?.accounting?.[0] || "").trim();
            if (authInvClient && authInvClient.toLowerCase() !== String(draftJob.customer_name || "").trim().toLowerCase()) {
              draftJob.customer_name = authInvClient;
              if (draftJob.raw_scalars && typeof draftJob.raw_scalars === "object" && Object.prototype.hasOwnProperty.call(draftJob.raw_scalars, "0")) {
                draftJob.raw_scalars = { ...draftJob.raw_scalars, "0": authInvClient };
              }
            }
          }
        }
        if (firstExp) {
          const origSlot = expColToSlot[firstExp.colLetters].s;
          const origOffset = Math.max(0, firstExp.origRow - realParent);
          const writesExpId = jobUpdates.some(
            (u) => expColToSlot[u.colLetters]?.f === "id" && String(u.value ?? "").trim() !== ""
          );
          const isMultiRowFixedRetMin =
            isFixedScheduleRetainerEntity(draftJob, retainerPeriods) &&
            !isVariableRetainerEntity_(draftJob) &&
            Math.max(0, Number(draftJob.sheet_child_row_count) || 0, retainerPeriods.length) >= 1;
          const tgt = resolveEntitySlotTarget_(expenses, {
            kind: "expense",
            requestedOffset: origOffset,
            minRowOffset: isMultiRowFixedRetMin ? 1 : 0,
            requestedSlot0: origSlot - 1,
            explicitEntityId: option?.semanticAction?.jobExpenseId || null,
            targetRefOrId: alert?.summary?.transactionId || alert?.summary?.appId || "",
            targetAmount: alert?.summary?.amount || 0,
            amountTolerance: tolerances?.expenseAmountTolerance || 5,
            writesRef: writesExpId,
            isAutoPlaceholderFn: isAutoExpensePlaceholderId_,
            isPlaceholderFn: isPlaceholderExpense,
          });
          activeExpTarget = tgt.item;
          if (!activeExpTarget) {
            activeExpTarget = {
              client_id: sbCtx.clientId,
              client_name: sbCtx.clientName,
              job_id: draftJob.id,
              row_offset: tgt.row_offset,
              slot_index: tgt.slot_index,
              description: "", amount: 0, vat_applicable: "No", received_date: "", days_to_pay: null, status: "", external_app_id: "",
              is_placeholder: false, custom_formulas: {}, field_formulas: {}, field_notes: {}, semantic_formulas: {},
            };
            expenses.push(activeExpTarget);
          }
          if (!activeSlotInfo) activeSlotInfo = { type: "expense", target: activeExpTarget };
        }

        // Preserve additive formulas (e.g. =55000+R2) directly on entity field_formulas/custom_formulas
        const baseUpdates = jobUpdates.map((u) => ({
          ...u,
          vRow: u.origRow,
          cell: `${u.colLetters}${u.origRow}`,
          sanitisedValue: formatTriageCellValue_(u.value, u.colLetters, writeTab),
        }));
        const liveFormulasByCell = {};
        const liveValuesByCell = {};
        for (const u of baseUpdates) {
          if (writeTab !== "Confirmed" || !FORMULA_MONEY_COLS.has(u.colLetters)) continue;
          if (u.colLetters === "R") {
            liveFormulasByCell[u.cell] = draftJob.field_formulas?.recharged_expenses || draftJob.custom_formulas?.["17"] || "";
            liveValuesByCell[u.cell] = draftJob.recharged_expenses ?? 0;
          } else if (invColToSlot[u.colLetters] && activeInvTarget) {
            const fShort = invColToSlot[u.colLetters].f;
            const fName = invFieldByShort[fShort];
            liveFormulasByCell[u.cell] = activeInvTarget.field_formulas?.[fName] || activeInvTarget.custom_formulas?.[invCoordByShort[fShort]] || "";
            liveValuesByCell[u.cell] = activeInvTarget[fName] ?? 0;
          }
        }
        const prepared = applyFormulaPreservingUpdates_({
          updates: baseUpdates,
          liveFormulasByCell,
          liveValuesByCell,
        });

        for (const u of prepared) {
          if (u.skipWrite) continue;
          const rawToWrite = u.isFormulaWrite ? u.writeValue : forceTextForTriageCol_(u.colLetters, u.writeValue, writeTab);
          if (invColToSlot[u.colLetters] && activeInvTarget) {
            const fShort = invColToSlot[u.colLetters].f;
            applyTypedChildFieldWrite_(activeInvTarget, "invoice", invFieldByShort[fShort], rawToWrite, {
              tabName: writeTab,
              isJobCosting,
              parentRow1: realParent,
              itemRow1: realParent + activeInvTarget.row_offset,
              slotIndex: activeInvTarget.slot_index,
              coordKey: invCoordByShort[fShort],
            });
          } else if (expColToSlot[u.colLetters] && activeExpTarget) {
            const fShort = expColToSlot[u.colLetters].f;
            applyTypedChildFieldWrite_(activeExpTarget, "expense", expFieldByShort[fShort], rawToWrite, {
              tabName: writeTab,
              isJobCosting,
              parentRow1: realParent,
              itemRow1: realParent + activeExpTarget.row_offset,
              slotIndex: activeExpTarget.slot_index,
              coordKey: expCoordByShort[fShort],
            });
          } else {
            const cIdx = colLetterToNum(u.colLetters) - 1;
            const fieldName = getJobFieldNameForCol_(cIdx, isJobCosting);
            if (fieldName) {
              applyTypedJobFieldWrite_(draftJob, fieldName, rawToWrite, {
                colIdx0: cIdx,
                tabName: writeTab,
                isJobCosting,
                parentRow1: realParent,
              });
            }
          }
        }
        if (activeInvTarget) activeInvTarget.raw_cells = buildCompatRawCellsForInvoice(activeInvTarget, writeTab === "Confirmed");
        if (activeExpTarget) activeExpTarget.raw_cells = buildCompatRawCellsForExpense(activeExpTarget);

        let didUpdateJobRevenue = false;
        if (
          updateJobRevenue &&
          writeTab === "Confirmed" &&
          activeSlotInfo?.type === "invoice" &&
          !isFixedScheduleRetainerEntity(draftJob, seriesRow)
        ) {
          const hasOtherInvoices = invoices.some((inv) => {
            if (inv === activeInvTarget || (inv.id && activeInvTarget.id && inv.id === activeInvTarget.id)) return false;
            const amt = parseNumericOrDefault_(inv.amount, 0);
            const ref = String(inv.invoice_ref || "").trim();
            const stStr = String(inv.status || "").trim().toLowerCase();
            const isAuto = isAutoInvoicePlaceholderRef_(ref);
            const isReal = Boolean(ref && !isPlaceholderInvoice(ref, stStr) && !isDraftInvoice(ref, stStr));
            return isReal || (!isAuto && Math.abs(amt) > 0.01);
          });
          const hasOtherManualPlaceholder = invoices.some((inv) => {
            if (inv === activeInvTarget || (inv.id && activeInvTarget.id && inv.id === activeInvTarget.id)) return false;
            const amt = parseNumericOrDefault_(inv.amount, 0);
            const ref = String(inv.invoice_ref || "").trim();
            const stStr = String(inv.status || "").trim().toLowerCase();
            const isAuto = isAutoInvoicePlaceholderRef_(ref);
            const isReal = Boolean(ref && !isPlaceholderInvoice(ref, stStr) && !isDraftInvoice(ref, stStr));
            return !isReal && !isAuto && Math.abs(amt) > 0.01;
          });
          const allowMultiInvoiceUpdate = Boolean(option?.revenueMatchPrompt?.isMultiInvoiceJob) && !hasOtherManualPlaceholder;
          if (!hasOtherInvoices || allowMultiInvoiceUpdate) {
            const newInvAmt = parseNumericOrDefault_(activeInvTarget.amount, 0);
            const newInvRech = Math.max(0, parseNumericOrDefault_(activeInvTarget.of_which_recharged, 0));
            const targetFeeRevenue = hasOtherInvoices
              ? Math.max(0, round2(sumRealInvoicesFromEntities(invoices).realFeeInvoiced))
              : Math.max(0, round2(newInvAmt - newInvRech));
            applyTypedJobFieldWrite_(draftJob, "revenue", targetFeeRevenue, {
              colIdx0: 32, tabName: writeTab, isJobCosting, parentRow1: realParent,
            });
            if (isJobCosting) {
              draftJob.jc_job_revenue = null;
              if (draftJob.raw_scalars && typeof draftJob.raw_scalars === "object") {
                const nextRs = { ...draftJob.raw_scalars };
                delete nextRs["8"];
                draftJob.raw_scalars = nextRs;
              }
            }
            didUpdateJobRevenue = true;
            anyUpdatedJobRevenue = true;
            if (draftJob?.extra_fields?._externalLinks?.revenue?.spreadsheetId) {
              const nextLinks = { ...draftJob.extra_fields._externalLinks };
              delete nextLinks.revenue;
              draftJob.extra_fields = { ...draftJob.extra_fields, _externalLinks: nextLinks };
            }
          }
        }

        // Variable retainer auto-adjust across ALL 1:N invoices/expenses
        if (!didUpdateJobRevenue && !keepJobRevenue && writeTab === "Confirmed" && isVariableRetainerEntity_(draftJob)) {
          if (!isJobCosting && activeInvTarget) {
            let realFee = 0;
            let hasReal = false;
            for (const inv of invoices) {
              const ref = String(inv.invoice_ref || "").trim();
              const st = String(inv.status || "").trim();
              if (ref && !isAutoInvoicePlaceholderRef_(ref) && !isPlaceholderInvoice(ref, st) && st.toLowerCase() !== "draft") {
                const invAmt = parseNumericOrDefault_(inv.amount, 0);
                const invRech = parseNumericOrDefault_(inv.of_which_recharged, 0);
                realFee += invAmt < 0 ? invAmt - invRech : Math.max(0, invAmt - invRech);
                hasReal = true;
              }
            }
            const agForm = String(draftJob.field_formulas?.revenue || draftJob.custom_formulas?.["32"] || "").trim();
            if (hasReal && !agForm.startsWith("=")) {
              draftJob.revenue = round2(realFee);
              if (draftJob.raw_scalars && typeof draftJob.raw_scalars === "object") {
                const nextRs = { ...draftJob.raw_scalars };
                if (draftJob.revenue === 0) delete nextRs["32"];
                else if (Object.prototype.hasOwnProperty.call(nextRs, "32")) nextRs["32"] = draftJob.revenue;
                draftJob.raw_scalars = nextRs;
              }
            }
          }
          if (activeExpTarget) {
            let realExp = 0;
            for (const exp of expenses) {
              const desc = String(exp.description || "").trim();
              const amt = parseNumericOrDefault_(exp.amount, 0);
              const st = String(exp.status || "").trim();
              const id = String(exp.external_app_id || "").trim();
              if (amt !== 0 && !isDraftExpense(id, st) && !isAutoExpensePlaceholderId_(id) && !isPlaceholderExpense(id, desc, st)) {
                realExp += amt;
              }
            }
            realExp = round2(realExp);
            if (isJobCosting) {
              const kForm = String(draftJob.field_formulas?.jc_contractor_costs || draftJob.custom_formulas?.["10"] || "").trim();
              const extCosts = parseNumericOrDefault_(draftJob.jc_external_costs, 0);
              const nextK = computeJobCostingContractorFromBills({
                realAttachedBills: realExp,
                externalCosts: extCosts,
                legacyPropSuccFeeAmt: 0,
              });
              const curK = parseNumericOrDefault_(draftJob.jc_contractor_costs, 0);
              if (nextK > curK + 0.01 && !kForm.startsWith("=")) {
                draftJob.jc_contractor_costs = nextK;
                if (draftJob.raw_scalars && typeof draftJob.raw_scalars === "object") {
                  const nextRs = { ...draftJob.raw_scalars };
                  if (nextK === 0) delete nextRs["10"];
                  else if (Object.prototype.hasOwnProperty.call(nextRs, "10")) nextRs["10"] = nextK;
                  draftJob.raw_scalars = nextRs;
                }
              }
            } else {
              const curAH = parseNumericOrDefault_(draftJob.direct_costs, 0);
              const ahForm = String(draftJob.field_formulas?.direct_costs || draftJob.custom_formulas?.["33"] || "").trim();
              if (realExp > curAH + 0.01 && !ahForm.startsWith("=")) {
                draftJob.direct_costs = realExp;
                if (draftJob.raw_scalars && typeof draftJob.raw_scalars === "object") {
                  const nextRs = { ...draftJob.raw_scalars };
                  if (realExp === 0) delete nextRs["33"];
                  else if (Object.prototype.hasOwnProperty.call(nextRs, "33")) nextRs["33"] = realExp;
                  draftJob.raw_scalars = nextRs;
                }
              }
            }
          }
        }

        return { state: { job: draftJob, invoices, expenses, retainerPeriods } };
      },
    });
    if (!reconcRes?.handled) return { handled: false };
    if (reconcRes?.didInvalidateCache) anyDidInvalidateCache = true;
  }

  return {
    handled: true,
    success: true,
    writeTab,
    cellsWritten: cellUpdates.length,
    safeCellUpdates: safeUpdates,
    updatedJobRevenue: anyUpdatedJobRevenue,
    didInvalidateCache: anyDidInvalidateCache,
    clientName: sbCtx.clientName,
    clientSheetId: sbCtx.clientSheetId || "",
    masterSheetId: sbCtx.masterSheetId,
  };
  });
}

/**
 * Direct SQL implementation of 1-click `split_invoice` placement across multiple Confirmed jobs.
 * Never trusts client-supplied cell coordinates; resolves every target job and live slot server-side.
 */
export async function applyTriageSplitInvoiceDirect({
  clientSheetId,
  masterSheetId = "",
  clientName = "",
  option,
  alert,
  sessionUser = null,
  isSystemAuthorized = false,
}) {
  if (!isSystemAuthorized && isReadOnlySession(sessionUser)) {
    return {
      handled: true,
      success: false,
      statusCode: 403,
      error: "Read-only session cannot modify client invoices.",
    };
  }

  const rawAllocations = Array.isArray(option?.splitAllocations) ? option.splitAllocations : [];
  const rawPromotions = Array.isArray(option?.pipelinePromotions) ? option.pipelinePromotions : [];
  const rawNewJobs = Array.isArray(option?.newJobAllocations) ? option.newJobAllocations : [];
  const totalTargets = rawAllocations.length + rawPromotions.length + rawNewJobs.length;
  if (totalTargets === 0 || totalTargets > 25) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: totalTargets === 0
        ? "Select at least one job allocation to place."
        : "Split invoice placement is limited to 25 job allocations per request.",
    };
  }

  const invoiceNo = String(alert?.summary?.invoiceNo || alert?.data?.accounting?.[5] || "").trim();
  if (!invoiceNo) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: "Missing invoice reference for split placement.",
    };
  }

  const invoiceTotal = round2(
    parseNumericOrDefault_(alert?.summary?.amount ?? option?.invoiceTotal ?? alert?.data?.accounting?.[3], 0)
  );
  const isCreditNote = Boolean(
    alert?.isCreditNote ||
    alert?.summary?.isCreditNote ||
    invoiceTotal < -0.005
  );
  const sentDate = String(option?.sentDate || alert?.summary?.sentDate || alert?.data?.accounting?.[6] || "").trim();
  const invoiceStatus = String(option?.invoiceStatus || alert?.summary?.status || alert?.data?.accounting?.[9] || "Sent").trim() || "Sent";
  const authInvClient = String(alert?.summary?.client || alert?.data?.accounting?.[0] || "").trim();

  const validateAmountAndRecharged = (amt, rech, label) => {
    const validAmt = isCreditNote ? Number.isFinite(amt) && amt < -0.005 : Number.isFinite(amt) && amt > 0;
    if (!validAmt) {
      return `Invalid allocation amount for "${label}".`;
    }
    const validRech = isCreditNote
      ? Number.isFinite(rech) && Math.abs(rech) <= Math.abs(amt) + 0.01
      : Number.isFinite(rech) && rech >= 0 && rech <= amt + 0.01;
    if (!validRech) {
      return `Invalid recharged expense amount for "${label}".`;
    }
    return null;
  };

  const normalizeSignedRech = (amt, rech) => {
    if (!Number.isFinite(rech) || Math.abs(rech) <= 0.005) return 0;
    if (isCreditNote) {
      const signed = -Math.abs(rech);
      return Math.max(amt, round2(signed));
    }
    return Math.min(amt, Math.max(0, round2(rech)));
  };

  const parsedAllocs = [];
  for (const raw of rawAllocations) {
    if (!raw || typeof raw !== "object") continue;
    const amt = round2(parseNumericOrDefault_(raw.amount, NaN));
    const rech = round2(parseNumericOrDefault_(raw.ofWhichRechgd, 0));
    const errMsg = validateAmountAndRecharged(amt, rech, String(raw.jobName || "job"));
    if (errMsg) {
      return { handled: true, success: false, statusCode: 400, error: errMsg };
    }
    parsedAllocs.push({
      jobUuid: raw.jobUuid && UUID_REGEX.test(String(raw.jobUuid)) ? String(raw.jobUuid) : null,
      jobRow: Number.isInteger(Number(raw.jobRow)) && Number(raw.jobRow) >= 2 ? Number(raw.jobRow) : null,
      jobName: String(raw.jobName || "").trim(),
      amount: amt,
      ofWhichRechgd: normalizeSignedRech(amt, rech),
      costMonth: String(raw.costMonth || "").trim(),
      targetRowNum: Number.isInteger(Number(raw.targetRowNum)) && Number(raw.targetRowNum) >= 2 ? Number(raw.targetRowNum) : null,
      slotNum: Number.isInteger(Number(raw.slotNum)) && Number(raw.slotNum) >= 1 && Number(raw.slotNum) <= 3 ? Number(raw.slotNum) : 1,
      updateClientName: Boolean(raw.updateClientName),
      updateJobRevenue: Boolean(raw.updateJobRevenue),
      newJobRevenue: raw.newJobRevenue,
      keepJobRevenue: Boolean(raw.keepJobRevenue),
      unlinkExternalRevenue: Boolean(raw.unlinkExternalRevenue),
      updateJobRecharged: Boolean(raw.updateJobRecharged),
      newJobRecharged: raw.newJobRecharged,
      retainerFeeMode: String(raw.retainerFeeMode || ""),
      newPeriodRevenue: raw.newPeriodRevenue,
      newRetainerMonthlyFee: raw.newRetainerMonthlyFee,
      retainerPeriodIndex: raw.retainerPeriodIndex ?? null,
      retainerRowOffset: raw.retainerRowOffset ?? null,
      retainerPeriodYm: String(raw.retainerPeriodYm || ""),
      retainerPeriodId: raw.retainerPeriodId || null,
      lineIndices: Array.isArray(raw.lineIndices) ? raw.lineIndices.filter((n) => Number.isInteger(Number(n))).map(Number) : [],
      lineIds: Array.isArray(raw.lineIds) ? raw.lineIds.map((s) => String(s || "").trim()).filter(Boolean) : [],
    });
  }

  const parsedPromotions = [];
  for (const raw of rawPromotions) {
    if (!raw || typeof raw !== "object") continue;
    const amt = round2(parseNumericOrDefault_(raw.amount, NaN));
    const rech = round2(parseNumericOrDefault_(raw.ofWhichRechgd, 0));
    const errMsg = validateAmountAndRecharged(amt, rech, String(raw.jobName || "pipeline job"));
    if (errMsg) {
      return { handled: true, success: false, statusCode: 400, error: errMsg };
    }
    parsedPromotions.push({
      jobUuid: raw.jobUuid && UUID_REGEX.test(String(raw.jobUuid)) ? String(raw.jobUuid) : null,
      pipelineRow: Number.isInteger(Number(raw.pipelineRow)) && Number(raw.pipelineRow) >= 2 ? Number(raw.pipelineRow) : null,
      jobName: String(raw.jobName || "").trim(),
      crmOverride: Boolean(raw.crmOverride),
      crmOverrideNote: String(raw.crmOverrideNote || "").slice(0, 300),
      amount: amt,
      ofWhichRechgd: normalizeSignedRech(amt, rech),
      costMonth: String(raw.costMonth || "").trim(),
      updateClientName: Boolean(raw.updateClientName),
      updateJobRevenue: Boolean(raw.updateJobRevenue),
      newJobRevenue: raw.newJobRevenue,
      keepJobRevenue: Boolean(raw.keepJobRevenue),
      unlinkExternalRevenue: Boolean(raw.unlinkExternalRevenue),
      updateJobRecharged: Boolean(raw.updateJobRecharged),
      newJobRecharged: raw.newJobRecharged,
      lineIndices: Array.isArray(raw.lineIndices) ? raw.lineIndices.filter((n) => Number.isInteger(Number(n))).map(Number) : [],
      lineIds: Array.isArray(raw.lineIds) ? raw.lineIds.map((s) => String(s || "").trim()).filter(Boolean) : [],
    });
  }

  const parsedNewJobs = [];
  for (const raw of rawNewJobs) {
    if (!raw || typeof raw !== "object") continue;
    const jobName = String(raw.jobName || "").trim();
    if (!jobName) {
      return { handled: true, success: false, statusCode: 400, error: "Job name is required for each new job." };
    }
    const amt = round2(parseNumericOrDefault_(raw.amount, NaN));
    const rech = round2(parseNumericOrDefault_(raw.ofWhichRechgd ?? raw.rechargedExpenses, 0));
    const errMsg = validateAmountAndRecharged(amt, rech, jobName);
    if (errMsg) {
      return { handled: true, success: false, statusCode: 400, error: errMsg };
    }
    const pType = String(raw.projectType || "Project").trim() || "Project";
    const isRet = pType.toLowerCase() === "retainer";
    const dateCheck = validateDateRange(raw.startDate, raw.endDate, {
      allowNoEndDate: isRet && (Boolean(raw.noEndDate) || isNoEndDateSentinel(raw.endDate)),
      requireStart: false,
      requireEnd: false,
    });
    if (!dateCheck.valid) {
      return {
        handled: true,
        success: false,
        statusCode: 400,
        error: dateCheck.error || `Invalid date range for new job "${jobName}".`,
      };
    }
    parsedNewJobs.push({
      client: sanitizeFormulaInput(String(raw.client || authInvClient || "").trim()),
      jobName: sanitizeFormulaInput(jobName),
      projectCode: sanitizeFormulaInput(String(raw.projectCode || "").trim()),
      revenue: round2(parseNumericOrDefault_(raw.revenue, 0)),
      directCosts: round2(parseNumericOrDefault_(raw.directCosts, 0)),
      ofWhichRechgd: normalizeSignedRech(amt, rech),
      costMonth: sanitizeFormulaInput(String(raw.costMonth || "").trim()),
      vatYesNo: String(raw.vatYesNo || "No").trim() === "Yes" ? "Yes" : "No",
      projectType: pType,
      startDate: String(raw.startDate || "").trim(),
      endDate: String(raw.endDate || "").trim(),
      noEndDate: Boolean(raw.noEndDate),
      daysToPay: raw.daysToPay,
      amount: amt,
      lineIndices: Array.isArray(raw.lineIndices) ? raw.lineIndices.filter((n) => Number.isInteger(Number(n))).map(Number) : [],
      lineIds: Array.isArray(raw.lineIds) ? raw.lineIds.map((s) => String(s || "").trim()).filter(Boolean) : [],
    });
  }

  if (parsedAllocs.length + parsedPromotions.length + parsedNewJobs.length === 0) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: "No valid job allocations provided.",
    };
  }

  const totalAllocated = round2(
    parsedAllocs.reduce((s, a) => s + a.amount, 0) +
    parsedPromotions.reduce((s, p) => s + p.amount, 0) +
    parsedNewJobs.reduce((s, nj) => s + nj.amount, 0)
  );

  const sbCtx = await resolveDirectWriteContext_({ spreadsheetId: clientSheetId, clientName });
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) {
    return { handled: false };
  }
  return await withDeferredClientCommit(sbCtx, async () => {
  const supabase = getSupabaseAdmin();
  const isPureEntitySplit = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  const [initialBundle, tolerances, bpRes, splitTki, acctInvsRes] = await Promise.all([
    preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: parsedPromotions.length > 0 }),
    getToleranceValues(null, sbCtx.masterSheetId || clientSheetId).catch(() => null),
    isPureEntitySplit ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Confirmed"),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
    fetchAllPagedRows(() =>
      supabase
        .from("accounting_invoices")
        // fx-columns-not-needed: resolveCanonicalInvoiceMatch uses sub_total + currency_rate
        .select("id, invoice_number, invoice_type, contact_name, sub_total, issue_date, currency_code, currency_rate, line_items")
        .eq("client_id", sbCtx.clientId)
        .eq("record_kind", "invoice")
        .order("id", { ascending: true })
    ),
  ]);
  const splitDisplayRule = String(splitTki?.automation_config?.invoiceNumberFormatting || "").trim();
  const splitAcctMatch = resolveCanonicalInvoiceMatch(invoiceNo, acctInvsRes?.data || [], {
    displayRule: splitDisplayRule,
    hintClient: authInvClient,
    hintAmount: invoiceTotal,
    hintSendDate: sentDate,
    accountingTool: splitTki?.accounting_tool || "",
  });
  const canonicalInvoiceNo = splitAcctMatch?.canonicalRef || invoiceNo;
  const matchedAcctId = splitAcctMatch?.accountingInvoiceId || null;
  const acctLineItemsByIdx = new Map();
  if (splitAcctMatch?.record?.line_items) {
    for (const li of normalizeInvoiceLineItems_(splitAcctMatch.record.line_items)) {
      if (li.lineId) acctLineItemsByIdx.set(li.index, li.lineId);
    }
  }
  const resolveAllocLineIds_ = (allocObj) => {
    const explicit = Array.isArray(allocObj?.lineIds) ? allocObj.lineIds.filter(Boolean) : [];
    if (explicit.length > 0) return explicit;
    const fromIdx = [];
    for (const idx of allocObj?.lineIndices || []) {
      const lid = acctLineItemsByIdx.get(Number(idx));
      if (lid && !fromIdx.includes(lid)) fromIdx.push(lid);
    }
    return fromIdx;
  };

  const extractBundleTabJobs_ = (bundle, tabKey, fallbackKey) =>
    Array.isArray(bundle?.jobsByTab?.[tabKey])
      ? bundle.jobsByTab[tabKey]
      : Array.isArray(bundle?.[fallbackKey])
        ? bundle[fallbackKey]
        : [];
  let jobsBundle = initialBundle;
  let confirmedJobs = extractBundleTabJobs_(jobsBundle, "Confirmed", "confirmedJobs").filter(
    (j) => j && j.client_id === sbCtx.clientId && String(j.tab_type || "confirmed").toLowerCase() === "confirmed"
  );
  const pipelineJobs = extractBundleTabJobs_(jobsBundle, "Pipeline", "pipelineJobs").filter(
    (j) => j && j.client_id === sbCtx.clientId && String(j.tab_type || "").toLowerCase() === "pipeline"
  );

  const normInvNo = invoiceNo.replace(/^#/, "").toLowerCase();
  const normCanonInvNo = String(canonicalInvoiceNo || "").replace(/^#/, "").toLowerCase();
  let existingPlacedForInvoiceTotal = 0;
  for (const cj of confirmedJobs) {
    const cjInvs = jobsBundle?.invoicesByJobId?.get?.(cj.id) || [];
    for (const inv of cjInvs) {
      const ref = String(inv?.invoice_ref || "").trim().replace(/^#/, "").toLowerCase();
      const fkMatch = Boolean(matchedAcctId && inv?.accounting_invoice_id && inv.accounting_invoice_id === matchedAcctId);
      const refMatch = Boolean(ref && (ref === normInvNo || (normCanonInvNo && ref === normCanonInvNo)));
      if (!inv?.is_placeholder && (fkMatch || refMatch)) {
        existingPlacedForInvoiceTotal = round2(existingPlacedForInvoiceTotal + (Number(inv.amount) || 0));
      }
    }
  }
  const cumulativeAllocated = round2(existingPlacedForInvoiceTotal + totalAllocated);
  if (
    (!isCreditNote && invoiceTotal > 0 && cumulativeAllocated > invoiceTotal + 0.05) ||
    (isCreditNote && Math.abs(invoiceTotal) > 0.005 && Math.abs(cumulativeAllocated) > Math.abs(invoiceTotal) + 0.05)
  ) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: `Selected allocations (£${totalAllocated.toFixed(2)}${Math.abs(existingPlacedForInvoiceTotal) > 0.005 ? `, plus £${existingPlacedForInvoiceTotal.toFixed(2)} already placed` : ""}) exceed the ${isCreditNote ? "credit note" : "invoice"} total (£${invoiceTotal.toFixed(2)}).`,
    };
  }

  let headerRow = Array.isArray(bpRes?.data?.values_grid?.[0]) ? bpRes.data.values_grid[0] : [];
  if (isPureEntitySplit || headerRow.length === 0) {
    const jcFlag = Boolean(
      confirmedJobs.some((j) => Boolean(j?.is_job_costing)) ||
      String(splitTki?.job_costing_style || "").trim().toLowerCase() === "jobcosting" ||
      sbCtx?.metadata?.jobCosting
    );
    headerRow = buildCanonicalJobTabHeaderRow("Confirmed", { isJobCosting: jcFlag });
  }
  const isJobCostingWriteTab = isJobCostingStyle({ headers: headerRow });

  const parseValidRow_ = (v) =>
    v !== null && v !== undefined && v !== "" && Number.isInteger(Number(v)) && Number(v) >= 2 ? Number(v) : null;
  const buildPlacedJobSpanMap = (bundle, confList) => {
    const placed = buildPhase8PlacedJobsList_({
      jobs: confList,
      invoicesByJobId: bundle?.invoicesByJobId,
      expensesByJobId: bundle?.expensesByJobId,
      retainerPeriodsByJobId: bundle?.retainerPeriodsByJobId,
      seriesById: bundle?.relLookup?.seriesById,
      bridgeLayoutByEntityKey: bundle?.bridgeLayoutByTab?.Confirmed || null,
    });
    const map = new Map();
    for (const pj of placed) {
      if (pj?.job?.id) map.set(pj.job.id, { baseRow: pj.baseRow, maxChild: pj.maxChild });
    }
    return map;
  };
  let placedByJobId = buildPlacedJobSpanMap(jobsBundle, confirmedJobs);
  const getJobSpan_ = (j) => {
    const p = placedByJobId.get(j.id);
    if (p) return p;
    const r = parseValidRow_(j.sheet_row_num);
    return r !== null ? { baseRow: r, maxChild: Math.max(0, Number(j.sheet_child_row_count) || 0) } : null;
  };

  // Resolve and verify every Confirmed target job before writing anything
  const resolvedAllocs = [];
  const seenJobIds = new Set();
  for (const alloc of parsedAllocs) {
    let targetJob = null;
    if (alloc.jobUuid) {
      targetJob = confirmedJobs.find((j) => j.id === alloc.jobUuid) || null;
    }
    if (!targetJob && alloc.jobRow) {
      const byRow = confirmedJobs.find((j) => {
        const s = getJobSpan_(j);
        return s && alloc.jobRow >= s.baseRow && alloc.jobRow <= s.baseRow + s.maxChild;
      });
      if (byRow) {
        const jNameLower = String(byRow.job_name || "").trim().toLowerCase();
        if (!alloc.jobName || jNameLower === alloc.jobName.toLowerCase()) {
          targetJob = byRow;
        }
      }
    }
    if (!targetJob && alloc.jobName) {
      const nameMatches = confirmedJobs.filter(
        (j) => String(j.job_name || "").trim().toLowerCase() === alloc.jobName.toLowerCase()
      );
      if (nameMatches.length === 1) targetJob = nameMatches[0];
    }
    if (!targetJob) {
      return {
        handled: true,
        success: false,
        statusCode: 409,
        error: `Job "${alloc.jobName || "target"}" could not be found in confirmed jobs. Please refresh this alert and try again.`,
      };
    }
    if (seenJobIds.has(targetJob.id)) {
      return {
        handled: true,
        success: false,
        statusCode: 400,
        error: `Duplicate allocation for "${targetJob.job_name || alloc.jobName}". Combine amounts per job before placing.`,
      };
    }
    seenJobIds.add(targetJob.id);
    resolvedAllocs.push({ alloc, job: targetJob });
  }

  // Resolve and pre-verify every Pipeline promotion target before writing anything
  const resolvedPromotions = [];
  if (parsedPromotions.length > 0) {
    const { canUserOverrideCrm } = await import("../utils/crmSyncPermissions.js");
    const isAdminCaller = Boolean(isSystemAuthorized || sessionUser?.isAdmin || sessionUser?.role === "Admin");
    const canOverrideCrm = Boolean(isAdminCaller || canUserOverrideCrm(sessionUser));
    const crmTool = String(splitTki?.crm_tool || "None").trim() || "None";
    const crmDrives = String(splitTki?.crm_drives || "NA").trim() || "NA";
    const isPipeCrmDriven = hasActiveCrmIntegration(crmTool) && isCrmDrivenTab("pipeline", crmDrives);

    const pipePlaced = buildPhase8PlacedJobsList_({
      jobs: pipelineJobs,
      invoicesByJobId: jobsBundle?.invoicesByJobId,
      expensesByJobId: jobsBundle?.expensesByJobId,
      retainerPeriodsByJobId: jobsBundle?.retainerPeriodsByJobId,
      seriesById: jobsBundle?.relLookup?.seriesById,
      bridgeLayoutByEntityKey: jobsBundle?.bridgeLayoutByTab?.Pipeline || null,
    });
    const pipeSpanById = new Map();
    for (const pj of pipePlaced) {
      if (pj?.job?.id) pipeSpanById.set(pj.job.id, { baseRow: pj.baseRow, maxChild: pj.maxChild });
    }
    const seenPipeIds = new Set();

    for (const promo of parsedPromotions) {
      let pipeJob = null;
      if (promo.jobUuid) {
        pipeJob = pipelineJobs.find((j) => j.id === promo.jobUuid) || null;
      }
      if (!pipeJob && promo.pipelineRow) {
        pipeJob = pipelineJobs.find((j) => {
          const sp = pipeSpanById.get(j.id);
          const r = sp?.baseRow ?? parseValidRow_(j.sheet_row_num);
          return r !== null && Number(r) === Number(promo.pipelineRow);
        }) || null;
      }
      if (!pipeJob && promo.jobName) {
        const nameMatches = pipelineJobs.filter(
          (j) => String(j.job_name || "").trim().toLowerCase() === promo.jobName.toLowerCase()
        );
        if (nameMatches.length === 1) pipeJob = nameMatches[0];
      }
      if (!pipeJob) {
        return {
          handled: true,
          success: false,
          statusCode: 409,
          error: `Pipeline job "${promo.jobName || "target"}" could not be found. Please refresh and try again.`,
        };
      }
      const copiedVal = String(pipeJob.copied_to_confirmed || "").trim().toLowerCase();
      if (copiedVal === "yes" || copiedVal === "y") {
        return {
          handled: true,
          success: false,
          statusCode: 409,
          error: `Pipeline job "${pipeJob.job_name || promo.jobName}" has already been confirmed.`,
        };
      }
      if (seenPipeIds.has(pipeJob.id)) {
        return {
          handled: true,
          success: false,
          statusCode: 400,
          error: `Duplicate pipeline promotion for "${pipeJob.job_name || promo.jobName}". Combine amounts per job before placing.`,
        };
      }
      if (String(pipeJob.project_code || "").trim() && isPipeCrmDriven) {
        if (!canOverrideCrm || !promo.crmOverride) {
          return {
            handled: true,
            success: false,
            statusCode: canOverrideCrm ? 400 : 403,
            error: canOverrideCrm
              ? `CRM override confirmation is required to promote "${pipeJob.job_name || promo.jobName}" from ${getCrmDisplayName(crmTool)}.`
              : `Cannot promote "${pipeJob.job_name || promo.jobName}": status must be updated in ${getCrmDisplayName(crmTool)}.`,
          };
        }
      }
      seenPipeIds.add(pipeJob.id);
      resolvedPromotions.push({ promo, pipeJob });
    }
  }

  let totalCellsWritten = 0;
  let splitDidInvalidateCache = false;

  // Step A: Promote any staged Pipeline jobs into Confirmed and append to resolvedAllocs
  if (resolvedPromotions.length > 0) {
    const [{ confirmPortalJobDirect }, { canUserOverrideCrm }] = await Promise.all([
      import("./relationalPortalJobsService.js"),
      import("../utils/crmSyncPermissions.js"),
    ]);
    const isAdminCaller = Boolean(isSystemAuthorized || sessionUser?.isAdmin || sessionUser?.role === "Admin");
    const canOverrideCrm = Boolean(isAdminCaller || canUserOverrideCrm(sessionUser));
    const promotedEntries = [];

    for (let pIdx = 0; pIdx < resolvedPromotions.length; pIdx++) {
      const { promo, pipeJob } = resolvedPromotions[pIdx];
      const pRow = parseValidRow_(pipeJob.sheet_row_num);
      const confRes = await confirmPortalJobDirect({
        clientSheetId: sbCtx.clientSheetId || clientSheetId || sbCtx.clientId,
        clientName: sbCtx.clientName,
        pipelineRow: pRow,
        jobUuid: pipeJob.id,
        isAdmin: isAdminCaller,
        canOverrideCrm,
        crmOverride: Boolean(promo.crmOverride),
        crmOverrideNote: promo.crmOverrideNote || "",
        userEmail: sessionUser?.email || "",
        userRole: sessionUser?.role || (isAdminCaller ? "Admin" : ""),
        skipCommit: pIdx < resolvedPromotions.length - 1 || resolvedAllocs.length > 0 || parsedNewJobs.length > 0,
        deferComparisonRecompute: true,
      });
      if (!confRes?.handled || !confRes?.success) {
        return {
          handled: true,
          success: false,
          statusCode: confRes?.statusCode || 400,
          error: confRes?.error || `Failed to confirm pipeline job "${pipeJob.job_name || promo.jobName}".`,
        };
      }
      totalCellsWritten += 5;
      promotedEntries.push({
        promo,
        confirmedJobUuid: /** @type {any} */ (confRes).confirmedJobUuid || null,
        confirmedRow: /** @type {any} */ (confRes).confirmedRow || null,
      });
    }

    jobsBundle = await preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: false });
    confirmedJobs = extractBundleTabJobs_(jobsBundle, "Confirmed", "confirmedJobs").filter(
      (j) => j && j.client_id === sbCtx.clientId && String(j.tab_type || "confirmed").toLowerCase() === "confirmed"
    );
    placedByJobId = buildPlacedJobSpanMap(jobsBundle, confirmedJobs);

    for (const pe of promotedEntries) {
      let promotedJob =
        (pe.confirmedJobUuid ? confirmedJobs.find((j) => j.id === pe.confirmedJobUuid) : null) ||
        (pe.confirmedRow ? confirmedJobs.find((j) => Number(j.sheet_row_num) === Number(pe.confirmedRow)) : null) ||
        confirmedJobs.find((j) => String(j.job_name || "").trim().toLowerCase() === pe.promo.jobName.toLowerCase()) ||
        null;
      if (!promotedJob) {
        return {
          handled: true,
          success: false,
          statusCode: 500,
          error: `Promoted job "${pe.promo.jobName}" could not be reloaded after confirmation.`,
        };
      }
      if (seenJobIds.has(promotedJob.id)) {
        return {
          handled: true,
          success: false,
          statusCode: 400,
          error: `Duplicate allocation for "${promotedJob.job_name || pe.promo.jobName}". Combine amounts per job before placing.`,
        };
      }
      seenJobIds.add(promotedJob.id);
      resolvedAllocs.push({
        alloc: {
          jobUuid: promotedJob.id,
          jobRow: parseValidRow_(promotedJob.sheet_row_num) || pe.confirmedRow || 2,
          jobName: promotedJob.job_name || pe.promo.jobName,
          amount: pe.promo.amount,
          ofWhichRechgd: pe.promo.ofWhichRechgd,
          costMonth: pe.promo.costMonth,
          lineIndices: pe.promo.lineIndices,
          lineIds: pe.promo.lineIds,
          targetRowNum: null,
          slotNum: 1,
          updateClientName: pe.promo.updateClientName,
          updateJobRevenue: pe.promo.updateJobRevenue,
          newJobRevenue: pe.promo.newJobRevenue,
          keepJobRevenue: pe.promo.keepJobRevenue,
          unlinkExternalRevenue: pe.promo.unlinkExternalRevenue,
          updateJobRecharged: pe.promo.updateJobRecharged,
          newJobRecharged: pe.promo.newJobRecharged,
        },
        job: promotedJob,
      });
    }
  }

  let daysToPay = Number(tolerances?.defaultDaysToPay) || 30;
  const datePaid = String(alert?.summary?.datePaid || alert?.data?.accounting?.[8] || "").trim();
  if (invoiceStatus.toLowerCase() === "paid" && sentDate && datePaid) {
    const sSer = toSerialOrNull(sentDate);
    const pSer = toSerialOrNull(datePaid);
    if (sSer !== null && pSer !== null) {
      const diff = Math.round(pSer - sSer);
      if (diff >= 0 && diff <= 365) daysToPay = diff;
    }
  }

  const invSlotToCol = {
    1: { a: "AP", ref: "AQ", sent: "AR", days: "AS", st: "AT", rech: "AU", cm: "AV" },
    2: { a: "AW", ref: "AX", sent: "AY", days: "AZ", st: "BA", rech: "BB", cm: "BC" },
    3: { a: "BD", ref: "BE", sent: "BF", days: "BG", st: "BH", rech: "BI", cm: "BJ" },
  };
  const { resolveLiveInvoiceSlot_, isAutoInvoicePlaceholderRef_ } = await import("./workspaces.js");

  // Step B: Place invoice slots on Confirmed jobs (existing + newly promoted)
  for (let idx = 0; idx < resolvedAllocs.length; idx++) {
    const { alloc, job } = resolvedAllocs[idx];
    const isLast = idx === resolvedAllocs.length - 1;
    const realParent = getJobSpan_(job)?.baseRow ?? parseValidRow_(job.sheet_row_num) ?? 2;

    const reconcRes = await executePureJobMutationDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job,
      normalizeKind: "invoice",
      tolerances,
      repackSlots: true,
      skipCommit: !isLast || parsedNewJobs.length > 0,
      mutateEntitiesFn: async ({ job: draftJob, invoices, expenses, retainerPeriods, isJobCosting }) => {
        const requestedOffset = alloc.targetRowNum ? Math.max(0, alloc.targetRowNum - realParent) : 0;
        const isMultiRowFixedRetMin =
          isFixedScheduleRetainerEntity(draftJob, retainerPeriods) &&
          !isVariableRetainerEntity_(draftJob) &&
          Math.max(0, Number(draftJob.sheet_child_row_count) || 0, retainerPeriods.length) >= 1;
        const tgt = resolveEntitySlotTarget_(invoices, {
          kind: "invoice",
          requestedOffset,
          minRowOffset: isMultiRowFixedRetMin ? 1 : 0,
          requestedSlot0: Math.max(0, (Number(alloc.slotNum) || 1) - 1),
          targetRefOrId: invoiceNo,
          targetAmount: alloc.amount,
          amountTolerance: tolerances?.invoiceAmountTolerance || 5,
          writesRef: true,
          isAutoPlaceholderFn: isAutoInvoicePlaceholderRef_,
          isPlaceholderFn: isPlaceholderInvoice,
        });
        let targetInv = tgt.item;
        if (!targetInv) {
          targetInv = {
            client_id: sbCtx.clientId,
            client_name: sbCtx.clientName,
            job_id: draftJob.id,
            row_offset: tgt.row_offset,
            slot_index: tgt.slot_index,
            amount: 0, invoice_ref: "", send_date: "", days_to_pay: null, status: "", of_which_recharged: 0, cost_month: "",
            is_placeholder: false, custom_formulas: {}, field_formulas: {}, field_notes: {}, semantic_formulas: {},
          };
          invoices.push(targetInv);
        }

        if (alloc.updateClientName && authInvClient && authInvClient.toLowerCase() !== String(draftJob.customer_name || "").trim().toLowerCase()) {
          applyTypedJobFieldWrite_(draftJob, "customer_name", authInvClient, {
            colIdx0: 0, tabName: "Confirmed", isJobCosting, parentRow1: realParent,
          });
          totalCellsWritten++;
        }

        const fieldWrites = [
          { field: "amount", coord: "0", col: "AP", value: alloc.amount.toFixed(2) },
          { field: "invoice_ref", coord: "1", col: "AQ", value: canonicalInvoiceNo },
          { field: "send_date", coord: "2", col: "AR", value: sentDate },
          { field: "days_to_pay", coord: "3", col: "AS", value: String(daysToPay) },
          { field: "status", coord: "4", col: "AT", value: invoiceStatus },
        ];
        if (matchedAcctId) targetInv.accounting_invoice_id = matchedAcctId;
        const allocLineIds = resolveAllocLineIds_(alloc);
        if (allocLineIds.length > 0) applyJobInvoiceLineIdsToMemory(targetInv, allocLineIds);
        if (Math.abs(alloc.ofWhichRechgd) > 0.005) {
          fieldWrites.push({ field: "of_which_recharged", coord: "5", col: "AU", value: alloc.ofWhichRechgd.toFixed(2) });
          if (alloc.costMonth) {
            fieldWrites.push({ field: "cost_month", coord: "6", col: "AV", value: sanitizeFormulaInput(alloc.costMonth) });
          }
        }
        for (const fw of fieldWrites) {
          const valClean = forceTextForTriageCol_(fw.col, formatTriageCellValue_(fw.value, fw.col, "Confirmed"), "Confirmed");
          applyTypedChildFieldWrite_(targetInv, "invoice", fw.field, valClean, {
            tabName: "Confirmed",
            isJobCosting,
            parentRow1: realParent,
            itemRow1: realParent + targetInv.row_offset,
            slotIndex: targetInv.slot_index,
            coordKey: fw.coord,
          });
          totalCellsWritten++;
        }
        targetInv.raw_cells = buildCompatRawCellsForInvoice(targetInv, true);

        if (alloc.updateJobRecharged && alloc.newJobRecharged !== undefined) {
          const newRechNum = Math.max(0, round2(parseNumericOrDefault_(alloc.newJobRecharged, 0)));
          applyTypedJobFieldWrite_(draftJob, "recharged_expenses", newRechNum, {
            colIdx0: 17, tabName: "Confirmed", isJobCosting, parentRow1: realParent,
          });
          totalCellsWritten++;
        }

        if (alloc.updateJobRevenue && alloc.newJobRevenue !== undefined) {
          const rawRequestedBillable = parseNumericOrDefault_(alloc.newJobRevenue, 0);
          const rechargedExp = parseNumericOrDefault_(draftJob.recharged_expenses, 0);
          const { realInvoiced, realFeeInvoiced } = sumRealInvoicesFromEntities(invoices);
          const requestedBillable = reconcileIncreasedJobBillableTarget({
            requestedBillable: rawRequestedBillable,
            postPlacementRealInvoiced: realInvoiced,
            postPlacementRealFeeInvoiced: realFeeInvoiced,
            rechargedExpenses: rechargedExp,
            isVariableRetainer: isVariableRetainerEntity_(draftJob),
            isFixedRetainer: isFixedScheduleRetainerEntity(draftJob, null),
            isCreditNotePlacement: Boolean(isCreditNote || Number(alloc.amount) < -0.005),
          });
          const nextRevNum = Math.max(0, round2(requestedBillable - rechargedExp));
          applyTypedJobFieldWrite_(draftJob, "revenue", nextRevNum, {
            colIdx0: 32, tabName: "Confirmed", isJobCosting, parentRow1: realParent,
          });
          if (isJobCosting) {
            draftJob.jc_job_revenue = null;
            if (draftJob.raw_scalars && typeof draftJob.raw_scalars === "object") {
              const nextRs = { ...draftJob.raw_scalars };
              delete nextRs["8"];
              draftJob.raw_scalars = nextRs;
            }
          }
          totalCellsWritten++;
        }

        const hasExtRevLink = Boolean(draftJob?.extra_fields?._externalLinks?.revenue?.spreadsheetId);
        if (alloc.updateJobRevenue && (alloc.unlinkExternalRevenue || (isVariableRetainerEntity_(draftJob) && hasExtRevLink))) {
          if (draftJob?.extra_fields?._externalLinks) {
            const nextLinks = { ...draftJob.extra_fields._externalLinks };
            delete nextLinks.revenue;
            draftJob.extra_fields = { ...draftJob.extra_fields, _externalLinks: nextLinks };
          }
        }

        if (!isJobCosting && !alloc.updateJobRevenue && !alloc.keepJobRevenue && !hasExtRevLink && isVariableRetainerEntity_(draftJob)) {
          let realFee = 0;
          let hasReal = false;
          for (const inv of invoices) {
            const ref = String(inv.invoice_ref || "").trim();
            const st = String(inv.status || "").trim();
            if (ref && !isAutoInvoicePlaceholderRef_(ref) && !isPlaceholderInvoice(ref, st) && st.toLowerCase() !== "draft") {
              const invAmt = parseNumericOrDefault_(inv.amount, 0);
              const invRech = parseNumericOrDefault_(inv.of_which_recharged, 0);
              realFee += invAmt < 0 ? invAmt - invRech : Math.max(0, invAmt - invRech);
              hasReal = true;
            }
          }
          const agForm = String(draftJob.field_formulas?.revenue || draftJob.custom_formulas?.["32"] || "").trim();
          if (hasReal && !agForm.startsWith("=")) {
            draftJob.revenue = round2(realFee);
            if (draftJob.raw_scalars && typeof draftJob.raw_scalars === "object") {
              const nextRs = { ...draftJob.raw_scalars };
              if (draftJob.revenue === 0) delete nextRs["32"];
              else if (Object.prototype.hasOwnProperty.call(nextRs, "32")) nextRs["32"] = draftJob.revenue;
              draftJob.raw_scalars = nextRs;
            }
          }
        }

        return { state: { job: draftJob, invoices, expenses, retainerPeriods } };
      },
    });
    if (!reconcRes?.handled) return { handled: false };
    if (reconcRes?.didInvalidateCache) splitDidInvalidateCache = true;

    if (
      (alloc.retainerFeeMode === "from_month_onward" && Number(alloc.newRetainerMonthlyFee) > 0) ||
      (alloc.retainerFeeMode === "this_month_only" &&
        alloc.newPeriodRevenue !== undefined &&
        alloc.newPeriodRevenue !== null &&
        Number.isFinite(Number(alloc.newPeriodRevenue)))
    ) {
      const { applyFixedRetainerPlacementFollowUpDirect } = await import("./relationalRetainersService.js");
      await applyFixedRetainerPlacementFollowUpDirect({
        clientId: sbCtx.clientId,
        clientSheetId: sbCtx.clientSheetId || clientSheetId || "",
        masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
        clientName: sbCtx.clientName || clientName || "",
        jobUuid: job.id,
        retainerSeriesId: job.retainer_series_id || null,
        retainerPeriodId: alloc.retainerPeriodId || null,
        periodIndex: alloc.retainerPeriodIndex ?? null,
        rowOffset: alloc.retainerRowOffset ?? null,
        rowNum: alloc.targetRowNum || realParent,
        periodYm: String(alloc.retainerPeriodYm || ""),
        retainerFeeMode: alloc.retainerFeeMode,
        newPeriodRevenue: alloc.newPeriodRevenue,
        newRetainerMonthlyFee: alloc.newRetainerMonthlyFee,
        isSysAdmin: Boolean(isSystemAuthorized || sessionUser?.isAdmin || sessionUser?.role === "Admin"),
        userEmail: sessionUser?.email || "",
      }).catch((err) => console.error("Split invoice fixed retainer follow-up failed:", err?.message || err));
    }
  }

  // Step C: Create any staged new Confirmed jobs and attach their combined invoice portion
  if (parsedNewJobs.length > 0) {
    const [{ createJobFromInvoiceDirect }, { createFixedRetainerJobDirect }] = await Promise.all([
      import("./relationalWorkspaceCatalogService.js"),
      import("./relationalRetainersService.js"),
    ]);

    for (let nIdx = 0; nIdx < parsedNewJobs.length; nIdx++) {
      const nj = parsedNewJobs[nIdx];
      const isLastNewJob = nIdx === parsedNewJobs.length - 1;
      const isRet = String(nj.projectType || "Project").trim().toLowerCase() === "retainer";
      if (isRet) {
        let retDaysToPay = daysToPay;
        if (nj.daysToPay !== undefined && nj.daysToPay !== null && nj.daysToPay !== "") {
          const parsedD = parseInt(String(nj.daysToPay).replace(/[^\d-]/g, ""), 10);
          if (!Number.isNaN(parsedD) && parsedD >= 0 && parsedD <= 365) retDaysToPay = parsedD;
        }
        const directFixedCreate = await createFixedRetainerJobDirect({
          clientSheetId: sbCtx.clientSheetId || clientSheetId || sbCtx.clientId,
          masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
          clientName: sbCtx.clientName,
          client: nj.client || authInvClient,
          jobName: nj.jobName,
          projectCode: nj.projectCode || "",
          monthlyRevenue: nj.revenue,
          monthlyDirectCosts: nj.directCosts,
          rechargedExpenses: nj.ofWhichRechgd,
          vat: nj.vatYesNo || "No",
          startDate: toSheetDateFormat(nj.startDate || sentDate),
          endDate: (nj.endDate && !nj.noEndDate && !isNoEndDateSentinel(nj.endDate))
            ? toSheetDateFormat(nj.endDate)
            : "31-Dec-2050",
          noEndDate: Boolean(!nj.endDate || nj.noEndDate || isNoEndDateSentinel(nj.endDate)),
          invoiceSendDay: undefined,
          initialInvoices: [
            {
              amount: nj.amount,
              ref: sanitizeFormulaInput(stripSheetTextEscape(canonicalInvoiceNo)),
              sentDate: toSheetDateFormat(sentDate),
              daysToPay: retDaysToPay,
              status: canonicalizeInvoiceStatus(invoiceStatus) || "",
              ofWhichRechgd: Math.abs(nj.ofWhichRechgd) > 0.005 ? nj.ofWhichRechgd : "",
              costMonth: Math.abs(nj.ofWhichRechgd) > 0.005 ? sanitizeFormulaInput(nj.costMonth || "") : "",
            },
          ],
          useJobCostingCols: isJobCostingWriteTab,
          skipCommit: true,
          deferComparisonRecompute: true,
        });
        if (!directFixedCreate?.handled || !directFixedCreate?.success) {
          return {
            handled: true,
            success: false,
            statusCode: directFixedCreate?.statusCode || 400,
            error: directFixedCreate?.error || `Failed creating retainer job "${nj.jobName}".`,
          };
        }
        if (directFixedCreate?.jobUuid) {
          const njLineIds = resolveAllocLineIds_(nj);
          if (matchedAcctId || njLineIds.length > 0) {
            await applyMovedInvoiceSlotMetadataDirect(supabase, sbCtx.clientId, directFixedCreate.jobUuid, [
              {
                rowOffset: 1,
                slotIndex: 0,
                invoiceRef: canonicalInvoiceNo,
                accountingInvoiceId: matchedAcctId || null,
                accountingLineIds: njLineIds,
              },
            ]);
          }
        }
        totalCellsWritten += 8;
      } else {
        const directCreateRes = await createJobFromInvoiceDirect({
          clientSheetId: sbCtx.clientSheetId || clientSheetId || sbCtx.clientId,
          clientName: sbCtx.clientName,
          masterSheetId: sbCtx.masterSheetId || masterSheetId || "",
          jobName: nj.jobName,
          projectCode: nj.projectCode || "",
          revenue: nj.revenue,
          directCosts: nj.directCosts,
          vatYesNo: nj.vatYesNo || "No",
          projectType: "Project",
          startDate: nj.startDate || sentDate,
          endDate: nj.endDate || sentDate,
          daysToPay: nj.daysToPay !== undefined ? nj.daysToPay : daysToPay,
          rechargedExpenses: nj.ofWhichRechgd,
          invoice: {
            invoiceNo: canonicalInvoiceNo,
            amount: nj.amount,
            client: nj.client || authInvClient,
            job: nj.jobName,
            sentDate,
            status: invoiceStatus,
            vatAmount: nj.vatYesNo === "Yes" ? 1 : 0,
            daysToPay: nj.daysToPay !== undefined ? nj.daysToPay : daysToPay,
            ofWhichRechgd: Math.abs(nj.ofWhichRechgd) > 0.005 ? nj.ofWhichRechgd : "",
            costMonth: Math.abs(nj.ofWhichRechgd) > 0.005 ? nj.costMonth : "",
          },
          skipCommit: true,
          deferComparisonRecompute: true,
        });
        if (!directCreateRes?.handled || !directCreateRes?.success) {
          return {
            handled: true,
            success: false,
            statusCode: directCreateRes?.statusCode || 400,
            error: directCreateRes?.error || `Failed creating job "${nj.jobName}".`,
          };
        }
        if (directCreateRes?.jobUuid) {
          const njLineIds = resolveAllocLineIds_(nj);
          if (matchedAcctId || njLineIds.length > 0) {
            await applyMovedInvoiceSlotMetadataDirect(supabase, sbCtx.clientId, directCreateRes.jobUuid, [
              {
                rowOffset: 0,
                slotIndex: 0,
                invoiceRef: canonicalInvoiceNo,
                accountingInvoiceId: matchedAcctId || null,
                accountingLineIds: njLineIds,
              },
            ]);
          }
        }
        totalCellsWritten += 8;
      }
    }
    const splitCommitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], {
      deferComparisonRecompute: true,
    });
    splitDidInvalidateCache = splitDidInvalidateCache || Boolean(splitCommitRes?.didInvalidateCache);
  }

  const isFullSplit = Math.abs(invoiceTotal) > 0.005 ? Math.abs(invoiceTotal - cumulativeAllocated) <= 0.05 : true;
  return {
    handled: true,
    success: true,
    writeTab: "Confirmed",
    allocationsWritten: resolvedAllocs.length + parsedNewJobs.length,
    existingJobsPlaced: rawAllocations.length,
    pipelineJobsPromoted: parsedPromotions.length,
    newJobsCreated: parsedNewJobs.length,
    totalAllocated,
    cumulativeAllocated,
    invoiceTotal,
    isFullSplit,
    cellsWritten: totalCellsWritten,
    didInvalidateCache: splitDidInvalidateCache,
    clientName: sbCtx.clientName,
    clientSheetId: sbCtx.clientSheetId || "",
    masterSheetId: sbCtx.masterSheetId,
  };
  });
}
