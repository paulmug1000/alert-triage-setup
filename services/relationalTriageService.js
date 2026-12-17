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
import { colLetterToNum } from "./sheetUtils.js";
import { getToleranceValues } from "./sharedHelpers.js";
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
  parseNumericOrDefault_,
  recomputeMakingUpCosNotesForCols_,
  reconcileAndPersistJobSlotsDirect_,
  resolveDirectWriteContext_,
  resolveSemanticMonthlyColMap_,
  resolveSlotFkMapsDirect_,
  syncOutgoingsContractorEntriesForCells_,
} from "./relationalWorkspaceService.js";
import {
  buildCanonicalJobTabHeaderRow,
  buildPhase8PlacedJobsList_,
  parseTabGridToRelationalModel,
  preloadClientRelationalJobsBundle,
} from "./relationalJobsService.js";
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
  buildEvaluatedPureJobUpdatePayloads_,
  syncAndEvaluatePureJobFormulas_,
} from "./relationalJobWriteEngine.js";
import {
  canonicalizeInvoiceStatus,
  formatTextForSheetUserEntered,
  getCrmDisplayName,
  getJobCostingRowFormulasMap,
  hasActiveCrmIntegration,
  isCrmDrivenTab,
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
export function filterOutgoingsTriageUpdates_(cellUpdates, { protectedOutgoingsRows = new Set(), callerCanViewSalaries = false } = {}) {
  return (cellUpdates || []).filter(({ cell }) => {
    const m = String(cell || "").match(/^([A-Z]{1,3})(\d+)$/);
    if (!m) return false;
    const rowNum = parseInt(m[2], 10);
    const colIdx0 = m[1].split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
    if (rowNum < 13 || rowNum > 238 || colIdx0 < 0 || colIdx0 >= 200) return false;
    if (protectedOutgoingsRows.has(rowNum)) return false;
    if (!isOutgoingsEditableColIdx_(colIdx0)) return false;
    const isAllowedRow =
      (rowNum >= 13 && rowNum <= 110) ||
      (rowNum >= 126 && rowNum <= 224) ||
      (callerCanViewSalaries && ((rowNum >= 115 && rowNum <= 123) || (rowNum >= 230 && rowNum <= 238)));
    return isAllowedRow;
  });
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
  const { error: delNotesErr } = await supabase.from("pulse_notes").delete().eq("client_id", sbCtx.clientId).eq("job_id", extraJob.id);
  if (delNotesErr) throw new Error(`Failed deleting extra job notes: ${delNotesErr.message}`);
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

  const { error: updInvErr } = await supabase
    .from("pulse_job_invoices")
    .update({
      amount: newAmountNum,
      raw_cells: nextRawCells,
      custom_formulas: nextCustomFormulas,
      semantic_formulas: nextInvSemanticFormulas,
      field_formulas: invSplit.fieldFormulas,
      field_notes: invSplit.fieldNotes,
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
      if (mergeUpds.length > 0) await Promise.all(mergeUpds);
    }
  }

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: keptInv.job_id, repackSlots: false });
  await bumpCrossInstanceTabRevision_(sbCtx.clientName, "client", "Confirmed").catch(() => { });
  await commitDirectRelationalProjectionToEngine_(sbCtx, ["Confirmed"], { deferBackgroundRecompute: false });
  if (sbCtx.masterMode === "supabase") {
    await import("./masterSyncEngine.js")
      .then(({ recomputeClientComparisonsInSupabase }) =>
        recomputeClientComparisonsInSupabase(null, sbCtx.clientName)
      )
      .catch(() => { });
  }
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
  const allocated = await allocateSheetRowsAtomic(sbCtx, tabType, 1 + maxOffset, minTabRow, 5000);
  const newRow = allocated[0];

  const vValuesGrid = [headerRow];
  const vFormulasGrid = [headerRow];
  for (let o = 0; o <= maxOffset; o++) {
    vValuesGrid.push([]);
    vFormulasGrid.push([]);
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

  for (const u of safeCreateUpdates) {
    const cIdx = colLetterToNum(u.col) - 1;
    const vr = 1 + (u.offset || 0);
    const cleanV = sanitiseNew(u.col, u.value);
    while (vValuesGrid[vr].length <= cIdx) vValuesGrid[vr].push("");
    while (vFormulasGrid[vr].length <= cIdx) vFormulasGrid[vr].push("");
    vValuesGrid[vr][cIdx] = cleanV;
    vFormulasGrid[vr][cIdx] = cleanV;
  }

  if (isJobCosting && option?.newJobData) {
    const formulasMap = getJobCostingRowFormulasMap(writeTab, newRow);
    for (const [colIdxStr, fVal] of Object.entries(formulasMap)) {
      const cIdx = parseInt(colIdxStr, 10);
      while (vValuesGrid[1].length <= cIdx) vValuesGrid[1].push("");
      while (vFormulasGrid[1].length <= cIdx) vFormulasGrid[1].push("");
      vFormulasGrid[1][cIdx] = fVal;
    }
  }

  const parsedModel = parseTabGridToRelationalModel({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
    tabName: writeTab,
    valuesGrid: vValuesGrid,
    formulasGrid: vFormulasGrid,
    notesGrid: {},
  });

  const jobModel = parsedModel.jobs?.[0];
  if (!jobModel) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: `Could not construct job record for ${writeTab}.`,
    };
  }

  const jobInvs = Array.isArray(jobModel.invoices)
    ? jobModel.invoices
    : (parsedModel.invoices || []).filter((i) => i.job_temp_key === jobModel.temp_key);
  const jobExps = Array.isArray(jobModel.expenses)
    ? jobModel.expenses
    : (parsedModel.expenses || []).filter((e) => e.job_temp_key === jobModel.temp_key);

  const invRefs = jobInvs.map((i) => i.invoice_ref);
  const expIds = jobExps.map((e) => e.external_app_id);
  const { invFkByRef, expFkByExtId } = await resolveSlotFkMapsDirect_(supabase, sbCtx.clientId, {
    invoiceRefs: invRefs,
    expenseIds: expIds,
  });

  const jobSplit = splitEntityFormulasAndNotes({
    entityType: "job",
    record: jobModel,
    tabName: writeTab,
  });
  const { temp_key: _dropTempKey, series_key: _dropSeriesKey, invoices: _dropInvs, expenses: _dropExps, ...jobInsert } = jobModel;
  jobInsert.sheet_row_num = newRow;
  jobInsert.sheet_child_row_count = maxOffset;
  jobInsert.field_formulas = jobSplit.fieldFormulas;
  jobInsert.field_notes = jobSplit.fieldNotes;

  const { data: insertedJob, error: jInsErr } = await supabase
    .from("pulse_jobs")
    .insert(jobInsert)
    .select("*")
    .single();
  if (jInsErr) throw new Error(`Failed creating triage job: ${jInsErr.message}`);

  let persistedTriageInvs = [];
  if (jobInvs.length > 0) {
    const invInserts = jobInvs.map(({ job_temp_key: _dropJtk, ...rest }) => {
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
    const expInserts = jobExps.map(({ job_temp_key: _dropJtk, ...rest }) => {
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
        accounting_direct_cost_id: expFkByExtId.get(String(rest.external_app_id || "").trim()) || null,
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
      realParentRow1: newRow,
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

  await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: writeTab, jobId: insertedJob.id, repackSlots: false });
  await commitDirectRelationalProjectionToEngine_(sbCtx, [writeTab], {
    deferBackgroundRecompute: !isCreatedRetainer,
  });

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

  return {
    handled: true,
    success: true,
    newRow,
    writeTab,
    jobUuid: insertedJob.id,
    cellsWritten: safeCreateUpdates.length,
    isCreatedRetainer,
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

  const supabase = getSupabaseAdmin();
  const callerCanViewSalaries = Boolean(isSystemAuthorized || canViewSalariesAndDividends(sessionUser));

  // ── OUTGOINGS BRANCH ──────────────────────────────────────────────────────
  if (writeTab === "Outgoings") {
    const [{ data: ogItems, error: ogErr }, ymLookups] = await Promise.all([
      supabase
        .from("pulse_outgoing_items")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .order("sheet_row_num", { ascending: true })
        .order("sort_order", { ascending: true })
        .order("id", { ascending: true }),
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
    await commitDirectRelationalProjectionToEngine_(sbCtx, commitTabs, {
      ...(anyNoteChanged ? { notesChangedTabs: ["Outgoings"] } : {}),
      deferBackgroundRecompute: true,
    });
    return {
      handled: true,
      success: true,
      writeTab: "Outgoings",
      cellsWritten: cellUpdates.length,
      safeCellUpdates: safeUpdates,
      clientName: sbCtx.clientName,
      masterSheetId: sbCtx.masterSheetId,
    };
  }

  // ── CONFIRMED / PIPELINE BRANCH ───────────────────────────────────────────
  if (cellUpdates.length === 0) {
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
  if (option?.jobUuid && UUID_REGEX.test(String(option.jobUuid))) {
    primaryJob = (jobs || []).find((j) => j.id === option.jobUuid) || null;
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
    if (rn < 2 || rn > 5000 || colIdx0 < 0 || colIdx0 >= 200) return false;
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
  for (let gIdx = 0; gIdx < jobGroups.length; gIdx++) {
    const { job, updates: jobUpdatesRaw } = jobGroups[gIdx];
    const isLastGroup = gIdx === jobGroups.length - 1;
    const realParent = getJobSpan_(job)?.baseRow ?? parseValidRow_(job.sheet_row_num) ?? 2;
    const jobUpdates = jobUpdatesRaw.map((u) => ({ ...u }));

    const nonBlank = jobUpdates.filter((u) => String(u.value ?? "").trim() !== "");
    const firstInv = nonBlank.find((u) => invColToSlot[u.colLetters]);
    const firstExp = !firstInv && nonBlank.find((u) => expColToSlot[u.colLetters]);
    const slotType = firstInv ? "invoice" : firstExp ? "expense" : null;

    const reconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: writeTab,
      job,
      normalizeKind: slotType,
      tolerances,
      repackSlots: Boolean(slotType),
      skipCommit: !isLastGroup,
      deferBackgroundRecompute: true,
      deferComparisonRecompute: false,
      mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, appendVirtualChildRow, writeCell }) => {
        const realToVirtual = (rNum) => {
          const v = 2 + Math.max(0, rNum - realParent);
          return v;
        };

        // Live slot resolution directly on in-memory virtual group
        let activeSlotInfo = null;
        if (firstInv) {
          const origSlot = invColToSlot[firstInv.colLetters].s;
          const vOrigRow = Math.min(group.lastRowNum, realToVirtual(firstInv.origRow));
          const jobAmtUpdate = jobUpdates.find(
            (u) => invColToSlot[u.colLetters]?.f === "a" && String(u.value ?? "").trim() !== ""
          );
          const resolvedSlotAmount = jobAmtUpdate
            ? parseNumericOrDefault_(jobAmtUpdate.value, alert?.summary?.amount || 0)
            : (alert?.summary?.amount || 0);
          const resolved = await resolveLiveInvoiceSlot_(
            null,
            sbCtx.clientSheetId || "",
            writeTab,
            group.allRowNums,
            vOrigRow,
            origSlot,
            {
              amount: resolvedSlotAmount,
              invoiceNo: alert?.summary?.invoiceNo || "",
              status: alert?.summary?.status || "Sent",
            },
            {
              preferRequestedIfValid: false,
              jobClient: option?.jobDetails?.clientName || alert?.summary?.client || job.customer_name || "",
              jobName: option?.jobName || option?.jobDetails?.jobName || job.job_name || "",
              cachedAllRows: valuesGrid,
              inMemoryOnly: true,
            }
          ).catch(() => null);
          if (resolved?.rowNum && resolved?.slotNum) {
            const writesInvRef = jobUpdates.some(
              (u) => invColToSlot[u.colLetters]?.f === "ref" && String(u.value ?? "").trim() !== ""
            );
            let vTargetRow = resolved.rowNum;
            let resolvedSlotNum = resolved.slotNum;
            if (resolved.createdNewRow && vTargetRow > group.lastRowNum) {
              vTargetRow = appendVirtualChildRow();
            }
            if (!writesInvRef && (vTargetRow !== vOrigRow || resolvedSlotNum !== origSlot)) {
              const origRefCol = origSlot === 1 ? 42 : origSlot === 2 ? 49 : 56;
              const tgtRefCol = resolvedSlotNum === 1 ? 42 : resolvedSlotNum === 2 ? 49 : 56;
              const origSlotRef = String(valuesGrid[vOrigRow - 1]?.[origRefCol] || "").trim();
              const tgtSlotRef = String(valuesGrid[vTargetRow - 1]?.[tgtRefCol] || "").trim();
              if (
                origSlotRef &&
                !isPlaceholderInvoice(origSlotRef) &&
                origSlotRef.replace(/^#/, "").toLowerCase() !== tgtSlotRef.replace(/^#/, "").toLowerCase()
              ) {
                vTargetRow = vOrigRow;
                resolvedSlotNum = origSlot;
              }
            }
            activeSlotInfo = { type: "invoice", vRowNum: vTargetRow, slotNum: resolvedSlotNum };
            if (vTargetRow !== vOrigRow || resolvedSlotNum !== origSlot) {
              for (const u of jobUpdates) {
                if (u.origRow === firstInv.origRow && invColToSlot[u.colLetters]?.s === origSlot && String(u.value ?? "").trim() !== "") {
                  u.colLetters = invSlotToCol[resolvedSlotNum][invColToSlot[u.colLetters].f];
                  u.vRowOverride = vTargetRow;
                }
              }
            }
            if (writeTab === "Confirmed") {
              for (const u of jobUpdates) {
                if (u.colLetters === "R") u.vRowOverride = 2;
              }
            }
            if (alert?.type === "invoice" || alert?.sheetName === "InvComp") {
              const authInvClient = String(alert?.summary?.client || alert?.data?.accounting?.[0] || "").trim();
              const existingParentClient = String(resolved.parentClient || "").trim();
              if (authInvClient && authInvClient.toLowerCase() !== existingParentClient.toLowerCase()) {
                const clientVRows = resolved.explicitClientRowNums?.length ? resolved.explicitClientRowNums : [2];
                for (const vr of clientVRows) {
                  if (!jobUpdates.some((u) => u.colLetters === "A" && (u.vRowOverride ?? realToVirtual(u.origRow)) === vr)) {
                    jobUpdates.push({ cell: `A${realParent + vr - 2}`, colLetters: "A", origRow: realParent + vr - 2, vRowOverride: vr, value: authInvClient });
                  }
                }
              }
            }
          }
        } else if (firstExp) {
          const origSlot = expColToSlot[firstExp.colLetters].s;
          const vOrigRow = Math.min(group.lastRowNum, realToVirtual(firstExp.origRow));
          const resolved = await resolveLiveExpenseSlot_(
            null,
            sbCtx.clientSheetId || "",
            writeTab,
            group.allRowNums,
            vOrigRow,
            origSlot,
            {
              amount: alert?.summary?.amount || 0,
              description: alert?.summary?.description || alert?.summary?.reference || "",
              appId: alert?.summary?.transactionId || alert?.summary?.appId || "",
              status: alert?.summary?.status || "",
            },
            {
              preferRequestedIfValid: false,
              jobClient: option?.jobDetails?.clientName || alert?.clientName || job.customer_name || "",
              jobName: option?.jobName || option?.jobDetails?.jobName || job.job_name || "",
              cachedAllRows: valuesGrid,
              inMemoryOnly: true,
            }
          ).catch(() => null);
          if (resolved?.rowNum && resolved?.slotNum) {
            let vTargetRow = resolved.rowNum;
            if (resolved.createdNewRow && vTargetRow > group.lastRowNum) {
              vTargetRow = appendVirtualChildRow();
            }
            activeSlotInfo = { type: "expense", vRowNum: vTargetRow, slotNum: resolved.slotNum };
            if (vTargetRow !== vOrigRow || resolved.slotNum !== origSlot) {
              for (const u of jobUpdates) {
                if (u.origRow === firstExp.origRow && expColToSlot[u.colLetters]?.s === origSlot && String(u.value ?? "").trim() !== "") {
                  u.colLetters = expSlotToCol[resolved.slotNum][expColToSlot[u.colLetters].f];
                  u.vRowOverride = vTargetRow;
                }
              }
            }
          }
        }

        const baseUpdates = jobUpdates.map((u) => {
          const vRow = u.vRowOverride ?? Math.min(group.lastRowNum, realToVirtual(u.origRow));
          return {
            ...u,
            vRow,
            cell: `${u.colLetters}${vRow}`,
            sanitisedValue: formatTriageCellValue_(u.value, u.colLetters, writeTab),
          };
        });

        const liveFormulasByCell = {};
        const liveValuesByCell = {};
        for (const u of baseUpdates) {
          if (writeTab === "Confirmed" && FORMULA_MONEY_COLS.has(u.colLetters)) {
            const cIdx = colLetterToNum(u.colLetters) - 1;
            const r0 = u.vRow - 1;
            liveFormulasByCell[u.cell] = formulasGrid?.[r0]?.[cIdx] ?? "";
            liveValuesByCell[u.cell] = valuesGrid?.[r0]?.[cIdx] ?? "";
          }
        }

        const prepared = applyFormulaPreservingUpdates_({
          updates: baseUpdates,
          liveFormulasByCell,
          liveValuesByCell,
        });

        for (const u of prepared) {
          if (u.skipWrite) continue;
          const cIdx = colLetterToNum(u.colLetters) - 1;
          const rawToWrite = u.isFormulaWrite ? u.writeValue : forceTextForTriageCol_(u.colLetters, u.writeValue, writeTab);
          writeCell(u.vRow - 1, cIdx, rawToWrite, { preserveFormulaEscape: true });
        }

        let didUpdateJobRevenue = false;
        let shouldUnlinkExternalRevenue = false;
        if (
          updateJobRevenue &&
          writeTab === "Confirmed" &&
          activeSlotInfo?.type === "invoice" &&
          !isFixedScheduleRetainer(valuesGrid[1] || [])
        ) {
          let hasOtherInvoices = false;
          for (const vr of group.allRowNums || []) {
            const rArr = valuesGrid[vr - 1] || [];
            for (const [sIdx0, base] of [41, 48, 55].entries()) {
              if (vr === activeSlotInfo.vRowNum && sIdx0 + 1 === activeSlotInfo.slotNum) continue;
              const amt = parseFloat(String(rArr[base] || "0").replace(/[£$€,\s]/g, "")) || 0;
              const ref = String(rArr[base + 1] || "").trim();
              const stStr = String(rArr[base + 4] || "").trim().toLowerCase();
              const isAuto = isAutoInvoicePlaceholderRef_(ref);
              const isReal = Boolean(ref && !isPlaceholderInvoice(ref, stStr) && !isDraftInvoice(ref, stStr));
              if (isReal || (!isAuto && Math.abs(amt) > 0.01)) {
                hasOtherInvoices = true;
                break;
              }
            }
            if (hasOtherInvoices) break;
          }
          if (!hasOtherInvoices) {
            const tgtBase = activeSlotInfo.slotNum === 1 ? 41 : activeSlotInfo.slotNum === 2 ? 48 : 55;
            const tgtRowArr = valuesGrid[activeSlotInfo.vRowNum - 1] || [];
            const newInvAmt = parseFloat(String(tgtRowArr[tgtBase] || "0").replace(/[£$€,\s]/g, "")) || 0;
            const newInvRech = Math.max(0, parseFloat(String(tgtRowArr[tgtBase + 5] || "0").replace(/[£$€,\s]/g, "")) || 0);
            const targetFeeRevenue = Math.max(0, round2(newInvAmt - newInvRech));
            writeCell(1, 32, targetFeeRevenue);
            didUpdateJobRevenue = true;
            anyUpdatedJobRevenue = true;
            if (job?.extra_fields?._externalLinks?.revenue?.spreadsheetId) {
              shouldUnlinkExternalRevenue = true;
            }
          }
        }

        // Variable retainer auto-adjust verbatim (triageEngine.js:13023-13079)
        if (!didUpdateJobRevenue && !keepJobRevenue && writeTab === "Confirmed" && activeSlotInfo && !isJobCostingWriteTab && isVariableRetainerRow(valuesGrid[1] || [])) {
          if (activeSlotInfo.type === "invoice") {
            let realFee = 0;
            let hasReal = false;
            for (const vr of group.allRowNums || []) {
              const rArr = valuesGrid[vr - 1] || [];
              for (const base of [41, 48, 55]) {
                const amt = parseFloat(String(rArr[base] || "0").replace(/[£$€,\s]/g, "")) || 0;
                const ref = String(rArr[base + 1] || "").trim();
                const rech = parseFloat(String(rArr[base + 5] || "0").replace(/[£$€,\s]/g, "")) || 0;
                if (ref && !isAutoInvoicePlaceholderRef_(ref) && !isPlaceholderInvoice(ref)) {
                  realFee += Math.max(0, amt - rech);
                  hasReal = true;
                }
              }
            }
            realFee = round2(realFee);
            const agForm = String(formulasGrid?.[1]?.[32] ?? "").trim();
            if (hasReal && !agForm.startsWith("=")) {
              writeCell(1, 32, realFee);
            }
          } else if (activeSlotInfo.type === "expense") {
            let realExp = 0;
            for (const vr of group.allRowNums || []) {
              const rArr = valuesGrid[vr - 1] || [];
              for (const base of [75, 82, 89]) {
                const desc = String(rArr[base] || "").trim();
                const amt = parseFloat(String(rArr[base + 1] || "0").replace(/[£$€,\s]/g, "")) || 0;
                const id = String(rArr[base + 6] || "").trim();
                if (amt > 0 && !isAutoExpensePlaceholderId_(id) && !isPlaceholderExpense(id, desc)) {
                  realExp += amt;
                }
              }
            }
            realExp = round2(realExp);
            const curAH = parseNumericOrDefault_(valuesGrid?.[1]?.[33], 0);
            const ahForm = String(formulasGrid?.[1]?.[33] ?? "").trim();
            if (realExp > curAH + 0.01 && !ahForm.startsWith("=")) {
              writeCell(1, 33, realExp);
            }
          }
        }

        return {
          ...(shouldUnlinkExternalRevenue ? { unlinkExternalRevenue: true } : {}),
        };
      },
    });
    if (!reconcRes?.handled) return { handled: false };
  }

  return {
    handled: true,
    success: true,
    writeTab,
    cellsWritten: cellUpdates.length,
    safeCellUpdates: safeUpdates,
    updatedJobRevenue: anyUpdatedJobRevenue,
    clientName: sbCtx.clientName,
    clientSheetId: sbCtx.clientSheetId || "",
    masterSheetId: sbCtx.masterSheetId,
  };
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

  const supabase = getSupabaseAdmin();
  const isPureEntitySplit = resolveStage2WriteMode_(sbCtx) === "pure_entity";
  const [initialBundle, tolerances, bpRes, splitTki] = await Promise.all([
    preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: parsedPromotions.length > 0 }),
    getToleranceValues(null, sbCtx.masterSheetId || clientSheetId).catch(() => null),
    isPureEntitySplit ? Promise.resolve({ data: null }) : getLiveClientTabGrid_(sbCtx, "Confirmed"),
    (isPureEntitySplit || parsedPromotions.length > 0)
      ? loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null)
      : Promise.resolve(null),
  ]);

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
  let existingPlacedForInvoiceTotal = 0;
  for (const cj of confirmedJobs) {
    const cjInvs = jobsBundle?.invoicesByJobId?.get?.(cj.id) || [];
    for (const inv of cjInvs) {
      const ref = String(inv?.invoice_ref || "").trim().replace(/^#/, "").toLowerCase();
      if (!inv?.is_placeholder && ref && ref === normInvNo) {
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
        deferComparisonRecompute: false,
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
        confirmedJobUuid: confRes.confirmedJobUuid || null,
        confirmedRow: confRes.confirmedRow || null,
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

    const reconcRes = await reconcileAndPersistJobSlotsDirect_({
      sbCtx,
      supabase,
      tabName: "Confirmed",
      job,
      normalizeKind: "invoice",
      tolerances,
      repackSlots: true,
      skipCommit: !isLast || parsedNewJobs.length > 0,
      deferBackgroundRecompute: true,
      deferComparisonRecompute: false,
      mutateProjectedGridFn: async ({ group, valuesGrid, formulasGrid, appendVirtualChildRow, writeCell }) => {
        const realToVirtual = (rNum) => 2 + Math.max(0, rNum - realParent);
        const vOrigRow = alloc.targetRowNum
          ? Math.min(group.lastRowNum, Math.max(2, realToVirtual(alloc.targetRowNum)))
          : 2;
        const resolved = await resolveLiveInvoiceSlot_(
          null,
          sbCtx.clientSheetId || "",
          "Confirmed",
          group.allRowNums,
          vOrigRow,
          alloc.slotNum,
          {
            amount: alloc.amount,
            invoiceNo,
            status: invoiceStatus,
          },
          {
            preferRequestedIfValid: false,
            jobClient: authInvClient || job.customer_name || "",
            jobName: job.job_name || alloc.jobName,
            cachedAllRows: valuesGrid,
            inMemoryOnly: true,
          }
        ).catch(() => null);

        if (!resolved?.rowNum || !resolved?.slotNum) {
          throw new Error(`No available invoice slot on "${job.job_name || alloc.jobName}".`);
        }

        let vTargetRow = resolved.rowNum;
        if (resolved.createdNewRow && vTargetRow > group.lastRowNum) {
          vTargetRow = appendVirtualChildRow();
        }
        const cols = invSlotToCol[resolved.slotNum] || invSlotToCol[1];

        const rawSlotWrites = [
          { colLetters: cols.a, value: alloc.amount.toFixed(2) },
          { colLetters: cols.ref, value: invoiceNo },
          { colLetters: cols.sent, value: sentDate },
          { colLetters: cols.days, value: String(daysToPay) },
          { colLetters: cols.st, value: invoiceStatus },
        ];
        if (Math.abs(alloc.ofWhichRechgd) > 0.005) {
          rawSlotWrites.push({ colLetters: cols.rech, value: alloc.ofWhichRechgd.toFixed(2) });
          if (alloc.costMonth) {
            rawSlotWrites.push({ colLetters: cols.cm, value: sanitizeFormulaInput(alloc.costMonth) });
          }
        }

        if (alloc.updateClientName && authInvClient) {
          const existingParentClient = String(resolved.parentClient || job.customer_name || "").trim();
          if (authInvClient.toLowerCase() !== existingParentClient.toLowerCase()) {
            const clientVRows = resolved.explicitClientRowNums?.length ? resolved.explicitClientRowNums : [2];
            for (const vr of clientVRows) {
              const cIdx = colLetterToNum("A") - 1;
              const val = forceTextForTriageCol_("A", formatTriageCellValue_(authInvClient, "A", "Confirmed"), "Confirmed");
              writeCell(vr - 1, cIdx, val, { preserveFormulaEscape: true });
              totalCellsWritten++;
            }
          }
        }

        const baseUpdates = rawSlotWrites.map((u) => ({
          ...u,
          vRow: vTargetRow,
          cell: `${u.colLetters}${vTargetRow}`,
          sanitisedValue: formatTriageCellValue_(u.value, u.colLetters, "Confirmed"),
        }));

        const liveFormulasByCell = {};
        const liveValuesByCell = {};
        for (const u of baseUpdates) {
          if (FORMULA_MONEY_COLS.has(u.colLetters)) {
            const cIdx = colLetterToNum(u.colLetters) - 1;
            const r0 = u.vRow - 1;
            liveFormulasByCell[u.cell] = formulasGrid?.[r0]?.[cIdx] ?? "";
            liveValuesByCell[u.cell] = valuesGrid?.[r0]?.[cIdx] ?? "";
          }
        }

        const prepared = applyFormulaPreservingUpdates_({
          updates: baseUpdates,
          liveFormulasByCell,
          liveValuesByCell,
        });

        for (const u of prepared) {
          if (u.skipWrite) continue;
          const cIdx = colLetterToNum(u.colLetters) - 1;
          const rawToWrite = u.isFormulaWrite ? u.writeValue : forceTextForTriageCol_(u.colLetters, u.writeValue, "Confirmed");
          writeCell(u.vRow - 1, cIdx, rawToWrite, { preserveFormulaEscape: true });
          totalCellsWritten++;
        }

        if (alloc.updateJobRecharged && alloc.newJobRecharged !== undefined) {
          const newRechNum = Math.max(0, round2(parseNumericOrDefault_(alloc.newJobRecharged, 0)));
          const rechCellVal = newRechNum > 0 ? newRechNum : "";
          writeCell(1, 17, rechCellVal);
          totalCellsWritten++;
        }

        if (alloc.updateJobRevenue && alloc.newJobRevenue !== undefined) {
          const requestedBillable = parseNumericOrDefault_(alloc.newJobRevenue, 0);
          const rechargedExp = parseNumericOrDefault_(valuesGrid?.[1]?.[17], 0);
          const pureFeeRevenue = Math.max(0, round2(requestedBillable - rechargedExp));
          writeCell(1, 32, pureFeeRevenue);
          totalCellsWritten++;
        }

        const hasExtRevLink = Boolean(job?.extra_fields?._externalLinks?.revenue?.spreadsheetId);
        const shouldUnlinkExternalRevenue = Boolean(
          alloc.updateJobRevenue && (alloc.unlinkExternalRevenue || (isVariableRetainerRow(valuesGrid[1] || []) && hasExtRevLink))
        );

        if (!isJobCostingWriteTab && !alloc.updateJobRevenue && !alloc.keepJobRevenue && !hasExtRevLink && isVariableRetainerRow(valuesGrid[1] || [])) {
          let realFee = 0;
          let hasReal = false;
          for (const vr of group.allRowNums || []) {
            const rArr = valuesGrid[vr - 1] || [];
            for (const base of [41, 48, 55]) {
              const amt = parseFloat(String(rArr[base] || "0").replace(/[£$€,\s]/g, "")) || 0;
              const ref = String(rArr[base + 1] || "").trim();
              const rech = parseFloat(String(rArr[base + 5] || "0").replace(/[£$€,\s]/g, "")) || 0;
              if (ref && !isAutoInvoicePlaceholderRef_(ref) && !isPlaceholderInvoice(ref)) {
                realFee += Math.max(0, amt - rech);
                hasReal = true;
              }
            }
          }
          realFee = round2(realFee);
          const agForm = String(formulasGrid?.[1]?.[32] ?? "").trim();
          if (hasReal && !agForm.startsWith("=")) {
            writeCell(1, 32, realFee);
          }
        }

        return { unlinkExternalRevenue: shouldUnlinkExternalRevenue };
      },
    });
    if (!reconcRes?.handled) return { handled: false };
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
              ref: sanitizeFormulaInput(stripSheetTextEscape(invoiceNo)),
              sentDate: toSheetDateFormat(sentDate),
              daysToPay: retDaysToPay,
              status: canonicalizeInvoiceStatus(invoiceStatus) || "",
              ofWhichRechgd: Math.abs(nj.ofWhichRechgd) > 0.005 ? nj.ofWhichRechgd : "",
              costMonth: Math.abs(nj.ofWhichRechgd) > 0.005 ? sanitizeFormulaInput(nj.costMonth || "") : "",
            },
          ],
          useJobCostingCols: isJobCostingWriteTab,
          skipCommit: !isLastNewJob,
          deferComparisonRecompute: false,
        });
        if (!directFixedCreate?.handled || !directFixedCreate?.success) {
          return {
            handled: true,
            success: false,
            statusCode: directFixedCreate?.statusCode || 400,
            error: directFixedCreate?.error || `Failed creating retainer job "${nj.jobName}".`,
          };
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
            invoiceNo,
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
          skipCommit: !isLastNewJob,
          deferComparisonRecompute: false,
        });
        if (!directCreateRes?.handled || !directCreateRes?.success) {
          return {
            handled: true,
            success: false,
            statusCode: directCreateRes?.statusCode || 400,
            error: directCreateRes?.error || `Failed creating job "${nj.jobName}".`,
          };
        }
        totalCellsWritten += 8;
      }
    }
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
    clientName: sbCtx.clientName,
    clientSheetId: sbCtx.clientSheetId || "",
    masterSheetId: sbCtx.masterSheetId,
  };
}
