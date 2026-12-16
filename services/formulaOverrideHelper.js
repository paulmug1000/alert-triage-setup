/**
 * Shared formula-protection and opt-in override helpers for Pulse job fields
 * and the Google Sheet bidirectional bridge.
 *
 * Strictly server-only (imports masterEngineCore).
 */

import { CORE_CLIENT_TABS, colLetterToIdx0 } from "./masterEngineCore.js";
import {
  isJobCostingColJLikelihoodFormula,
  parseSheetDate,
  isNoEndDateSentinel,
  normalizeLikelihoodInput,
  sanitizeSpreadsheetTerms,
} from "../utils/helpers.js";

const CORE_CLIENT_TAB_SET_EXTRA = ["REF", "AppData", "FormCheck"];
let _coreClientTabSet = null;
function getCoreClientTabSet_() {
  if (!_coreClientTabSet) {
    _coreClientTabSet = new Set([...CORE_CLIENT_TABS, ...CORE_CLIENT_TAB_SET_EXTRA]);
  }
  return _coreClientTabSet;
}

const JOB_COL_TO_SQL_FIELD = new Map([
  [0, "customer_name"],
  [1, "job_name"],
  [2, "project_code"],
  [3, "date_confirmed"],
  [4, "lead_source"],
  [5, "jc_start_date"],
  [6, "jc_end_date"],
  [7, "jc_fixed_variable"],
  [8, "jc_job_revenue"],
  [9, "jc_likelihood_input"],
  [10, "jc_contractor_costs"],
  [16, "jc_external_costs"],
  [17, "recharged_expenses"],
  [19, "jc_prop_succ_fee_pct"],
  [21, "jc_prop_succ_fee_rec"],
  [27, "jc_inv_no"],
  [30, "uneven_split"],
  [32, "revenue"],
  [33, "direct_costs"],
  [34, "vat_applicable"],
  [35, "job_type"],
  [36, "product_line"],
  [37, "start_date"],
  [38, "end_date"],
  [39, "likelihood_pct"],
  [107, "copied_to_confirmed"],
]);

const MONEY_COLS = new Set(["AG", "I", "AH", "K", "Q", "R"]);
const DATE_COLS = new Set(["D", "F", "G", "AL", "AM"]);
const LIKELIHOOD_COLS = new Set(["AN", "J"]);

/**
 * Returns true when a formula string references `IMPORTRANGE(...)` or any
 * tab outside the core Pulse Client Sheet tabs.
 */
export function formulaRefsExternalOrCustomTab_(formulaStr) {
  if (typeof formulaStr !== "string" || !formulaStr.startsWith("=")) return false;
  if (/IMPORTRANGE\s*\(/i.test(formulaStr)) return true;
  const stripped = formulaStr.replace(/"(?:""|[^"])*"/g, "");
  const coreTabs = getCoreClientTabSet_();
  const matches = stripped.matchAll(/(?:'([^']+)'|([A-Za-z0-9_]+))!/g);
  for (const m of matches) {
    const refTab = m[1] || m[2];
    if (refTab && !coreTabs.has(refTab)) return true;
  }
  return false;
}

/**
 * Returns true for JobCosting's default contractor-cost formula `=M{row}*KeyInfo!$D$13`
 * on Confirmed/Pipeline column K (`col0 === 10`), which is automatically replaced
 * when explicit contractor costs are saved.
 */
export function isOverridableJobCostingDefaultFormula_(tabName, col0, formulaStr, isJobCosting) {
  if (!isJobCosting || (tabName !== "Confirmed" && tabName !== "Pipeline") || col0 !== 10) {
    return false;
  }
  return (
    typeof formulaStr === "string" &&
    /^=\s*\$?M\$?\d+\s*\*\s*KeyInfo!\$?D\$?13\s*$/i.test(formulaStr.trim())
  );
}

/**
 * Maps a job column letter to a clean sentence-case UI label.
 */
export function getJobFieldLabelByColLetter_(colLetters, tabName = "Confirmed") {
  const up = String(colLetters || "").trim().toUpperCase();
  if (up === "A") return "Client";
  if (up === "B") return "Job name";
  if (up === "C") return "Project code";
  if (up === "D") return tabName === "Pipeline" ? "Date added" : "Date confirmed";
  if (up === "E") return "Lead source";
  if (up === "F" || up === "AL") return "Start date";
  if (up === "G" || up === "AM") return "End date";
  if (up === "H") return "Fixed or variable";
  if (up === "I" || up === "AG") return "Revenue";
  if (up === "K" || up === "AH") return "Direct costs";
  if (up === "Q") return "External costs";
  if (up === "R") return "Recharged expenses";
  if (up === "T") return "Proposal success fee %";
  if (up === "V") return "Proposal success fee recipient";
  if (up === "AE") return "Revenue split";
  if (up === "AI") return "VAT";
  if (up === "AJ") return "Type";
  if (up === "AK") return "Product line";
  if (up === "AN" || up === "J") return "Likelihood";
  return `Field ${up || "unknown"}`;
}

const SUMMARY_COL_IDX = { AL: 37, AM: 38, AG: 32, AH: 33 };

/**
 * Returns true when `formulaStr` on a JobCosting summary column (AG/AH/AL/AM)
 * is a genuine JobCosting summary formula reading from F/G/I/K rather than an
 * unrelated user/custom formula.
 */
export function isJobCostingSummaryFormula_(colLetters, formulaStr) {
  if (typeof formulaStr !== "string") return false;
  const f = formulaStr.trim();
  if (!f.startsWith("=") || formulaRefsExternalOrCustomTab_(f)) return false;
  const up = String(colLetters || "").trim().toUpperCase();
  if (up === "AL") return /^=\s*\$?F\$?\d+\s*$/i.test(f);
  if (up === "AM") return /^=\s*\$?G\$?\d+\s*$/i.test(f);
  if (up === "AG") return /^=.*(?<![A-Z0-9_])\$?I\$?\d+(?![A-Z0-9_])/i.test(f);
  if (up === "AH") return /^=.*(?<![A-Z0-9_])\$?K\$?\d+(?![A-Z0-9_])/i.test(f);
  return false;
}

/**
 * Returns true when `formulaStr` matches a standard JobCosting formula for `colLetters`.
 */
export function isJobCostingFormulaColumnFormula_(colLetters, formulaStr, tabName = "Confirmed") {
  if (typeof formulaStr !== "string") return false;
  const f = formulaStr.trim();
  if (!f.startsWith("=") || formulaRefsExternalOrCustomTab_(f)) return false;
  const up = String(colLetters || "").trim().toUpperCase();
  if (up === "AG" || up === "AL" || up === "AM") {
    return isJobCostingSummaryFormula_(up, f);
  }
  if (up === "AH") {
    return (
      isJobCostingSummaryFormula_("AH", f) ||
      (tabName === "Pipeline" && /^=\s*if\s*\(\s*\$?AG\$?\d+\s*=\s*""/i.test(f))
    );
  }
  if (up === "K") return isOverridableJobCostingDefaultFormula_("Confirmed", 10, f, true);
  if (up === "M") return /^=\s*\$?I\$?\d+\s*\/\s*KeyInfo!\$?D\$?12\s*$/i.test(f);
  if (up === "N") return /^=\s*\$?M\$?\d+\s*\*\s*KeyInfo!\$?D\$?13\s*$/i.test(f);
  if (up === "O") return /^=\s*\$?N\$?\d+\s*-\s*\$?K\$?\d+\s*$/i.test(f);
  if (up === "U") return /^=\s*\(\s*\$?I\$?\d+\s*-\s*\$?Q\$?\d+\s*\)\s*\*\s*\$?T\$?\d+\s*$/i.test(f);
  if (up === "AO") return /^=\s*if\s*\(\s*\$?AL\$?\d+\s*>\s*\$?AM\$?\d+/i.test(f);
  return false;
}

/**
 * Determines whether an edit to a JobCosting summary column (AL/AM/AG/AH) should
 * redirect to its corresponding JobCosting input column (F/G/I/K) on parent row edits.
 * Prevents legacy static rows, hybrid rows, and custom-formula cells from being
 * silently redirected or overwritten.
 */
export function shouldRedirectJobCostingSummaryCol_({
  tabName = "Confirmed",
  colLetters,
  rowOffset = 0,
  job = null,
  valuesRow = null,
  formulasRow = null,
  isJobCosting = false,
}) {
  if (!isJobCosting || rowOffset !== 0) return false;
  const colUp = String(colLetters || "").trim().toUpperCase();
  const summaryIdx = SUMMARY_COL_IDX[colUp];
  if (summaryIdx === undefined) return false;

  const readFormulaAt_ = (cIdx) => {
    if (Array.isArray(formulasRow)) {
      const fv = formulasRow[cIdx];
      return typeof fv === "string" && fv.trim().startsWith("=") ? fv.trim() : "";
    }
    return getExistingJobCellFormula_(job, 0, cIdx);
  };

  const hasNonEmptyStaticAt_ = (cIdx, letter) => {
    if (readFormulaAt_(cIdx)) return false;
    if (Array.isArray(valuesRow)) {
      const vv = valuesRow[cIdx];
      return vv !== undefined && vv !== null && String(vv).trim() !== "";
    }
    if (!job) return false;
    if (job.raw_scalars && Object.prototype.hasOwnProperty.call(job.raw_scalars, String(cIdx))) {
      const rv = job.raw_scalars[String(cIdx)];
      return rv !== undefined && rv !== null && String(rv).trim() !== "";
    }
    if (letter === "AL") return String(job.start_date || "").trim() !== "";
    if (letter === "AM") return String(job.end_date || "").trim() !== "";
    if (letter === "AG") return Number(job.revenue || 0) !== 0;
    if (letter === "AH") return Number(job.direct_costs || 0) !== 0;
    if (letter === "F") return String(job.jc_start_date || "").trim() !== "";
    if (letter === "G") return String(job.jc_end_date || "").trim() !== "";
    if (letter === "I") {
      return job.jc_job_revenue !== null && job.jc_job_revenue !== undefined && String(job.jc_job_revenue).trim() !== "";
    }
    if (letter === "K") {
      return job.jc_contractor_costs !== null && job.jc_contractor_costs !== undefined && String(job.jc_contractor_costs).trim() !== "";
    }
    return false;
  };

  const existingFormula = readFormulaAt_(summaryIdx);
  if (existingFormula) {
    return (
      isJobCostingSummaryFormula_(colUp, existingFormula) ||
      (tabName === "Pipeline" && colUp === "AH" && /^=\s*if\s*\(\s*\$?AG\$?\d+\s*=\s*""/i.test(existingFormula))
    );
  }
  if (hasNonEmptyStaticAt_(summaryIdx, colUp)) {
    return false;
  }

  const hasAnySummaryJcFormula = [
    ["AL", 37],
    ["AM", 38],
    ["AG", 32],
    ["AH", 33],
  ].some(([letter, idx]) => isJobCostingSummaryFormula_(letter, readFormulaAt_(idx)));
  const hasAnyJcInput = [
    [5, "F"],
    [6, "G"],
    [8, "I"],
    [10, "K"],
  ].some(([idx, letter]) => hasNonEmptyStaticAt_(idx, letter) || Boolean(readFormulaAt_(idx)));
  const hasAnyOtherStaticSummary = [
    [32, "AG"],
    [33, "AH"],
    [37, "AL"],
    [38, "AM"],
  ].some(([idx, letter]) => hasNonEmptyStaticAt_(idx, letter));

  if (!hasAnySummaryJcFormula && !hasAnyJcInput && hasAnyOtherStaticSummary) {
    return false;
  }
  return true;
}

/**
 * Decides whether a JobCosting default formula should be stamped onto column `fCol`
 * during a parent-row update, preserving static values, custom formulas, and
 * intentionally blank cells on legacy static or hybrid rows.
 */
export function shouldStampJobCostingFormulaCol_({
  tabName = "Confirmed",
  fCol,
  fIdx,
  writtenColsParent,
  valuesRow = null,
  formulasRow = null,
  isBlankNewRow = false,
}) {
  const up = String(fCol || "").trim().toUpperCase();
  if (writtenColsParent?.has?.(up)) return false;

  const rawF = Array.isArray(formulasRow) ? formulasRow[fIdx] : "";
  const existingF = typeof rawF === "string" && rawF.trim().startsWith("=") ? rawF.trim() : "";
  const existingV = Array.isArray(valuesRow) ? valuesRow[fIdx] : "";
  const hasStaticVal = !existingF && existingV !== undefined && existingV !== null && String(existingV).trim() !== "";
  if (hasStaticVal) return false;

  if (existingF) {
    return isJobCostingFormulaColumnFormula_(up, existingF, tabName);
  }

  const isActiveJcRow = Boolean(
    isBlankNewRow ||
    writtenColsParent?.has?.("F") ||
    writtenColsParent?.has?.("G") ||
    writtenColsParent?.has?.("I") ||
    writtenColsParent?.has?.("K") ||
    writtenColsParent?.has?.("Q") ||
    writtenColsParent?.has?.("T") ||
    (Array.isArray(valuesRow) && String(valuesRow[8] ?? "").trim() !== "") ||
    (Array.isArray(formulasRow) &&
      (isJobCostingFormulaColumnFormula_("AG", formulasRow[32], tabName) ||
        isJobCostingFormulaColumnFormula_("AH", formulasRow[33], tabName)))
  );

  if (up === "AL") return Boolean(writtenColsParent?.has?.("F") || (isBlankNewRow && isActiveJcRow));
  if (up === "AM") return Boolean(writtenColsParent?.has?.("G") || (isBlankNewRow && isActiveJcRow));
  if (up === "AG") return Boolean(writtenColsParent?.has?.("I") || (isBlankNewRow && isActiveJcRow));
  if (up === "AH") {
    return Boolean(
      isActiveJcRow &&
      (isBlankNewRow ||
        writtenColsParent?.has?.("I") ||
        writtenColsParent?.has?.("K") ||
        writtenColsParent?.has?.("Q") ||
        writtenColsParent?.has?.("T") ||
        writtenColsParent?.has?.("U"))
    );
  }
  const rawAhF = Array.isArray(formulasRow) ? formulasRow[33] : "";
  const existingAhF = typeof rawAhF === "string" && rawAhF.trim().startsWith("=") ? rawAhF.trim() : "";
  const existingAhV = Array.isArray(valuesRow) ? valuesRow[33] : "";
  const hasStaticAh = !existingAhF && existingAhV !== undefined && existingAhV !== null && String(existingAhV).trim() !== "";
  const wroteJcCostInput = Boolean(
    writtenColsParent?.has?.("K") ||
    writtenColsParent?.has?.("Q") ||
    writtenColsParent?.has?.("T")
  );
  if (["K", "M", "N", "O", "U"].includes(up) && !isBlankNewRow && hasStaticAh && !wroteJcCostInput) {
    return false;
  }
  return Boolean(
    isActiveJcRow &&
    (isBlankNewRow ||
      writtenColsParent?.has?.("I") ||
      writtenColsParent?.has?.("K") ||
      writtenColsParent?.has?.("Q") ||
      writtenColsParent?.has?.("T"))
  );
}

/**
 * Resolves the effective write column after applying JobCosting parent-row redirects.
 */
export function resolveEffectiveJobWriteCol_({
  tabName,
  colLetters,
  rowOffset = 0,
  job = null,
  valuesRow = null,
  formulasRow = null,
  isJobCosting = false,
}) {
  const colUp = String(colLetters || "").trim().toUpperCase();
  let writeCol = colUp;
  if (
    isJobCosting &&
    rowOffset === 0 &&
    ["AL", "AM", "AG", "AH"].includes(colUp) &&
    shouldRedirectJobCostingSummaryCol_({ tabName, colLetters: colUp, rowOffset, job, valuesRow, formulasRow, isJobCosting })
  ) {
    if (colUp === "AL") writeCol = "F";
    else if (colUp === "AM") writeCol = "G";
    else if (colUp === "AG") writeCol = "I";
    else if (colUp === "AH") writeCol = "K";
  }
  const existingAnFormula = Array.isArray(formulasRow) ? formulasRow[39] : job?.custom_formulas?.["0:39"];
  if (
    tabName === "Pipeline" &&
    colUp === "AN" &&
    rowOffset === 0 &&
    isJobCosting &&
    isJobCostingColJLikelihoodFormula(existingAnFormula)
  ) {
    writeCol = "J";
  }
  const writeColIdx0 = colLetterToIdx0(writeCol);
  return { writeCol, writeColIdx0 };
}

function parseMoneyVal_(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  const s = String(v ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!s) return 0;
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

function parseLikelihoodNum_(v) {
  if (v === null || v === undefined || String(v).trim() === "") return NaN;
  const norm = normalizeLikelihoodInput(v);
  if (typeof norm === "number") return norm;
  const s = String(norm).trim();
  if (s.endsWith("%")) {
    const n = parseFloat(s.slice(0, -1));
    return Number.isFinite(n) ? n / 100 : NaN;
  }
  const n = parseFloat(s);
  if (!Number.isFinite(n)) return NaN;
  return n > 1 ? n / 100 : n;
}

/**
 * Returns true if `incomingVal` represents the same semantic value as `existingVal`,
 * so unchanged fields bundled into a multi-field save do not trigger formula warnings.
 */
export function isEquivalentJobEditValue_(writeCol, incomingVal, existingVal) {
  const up = String(writeCol || "").trim().toUpperCase();
  if (typeof incomingVal === "string" && incomingVal.trim().startsWith("=")) {
    return false;
  }

  if (MONEY_COLS.has(up)) {
    const a = parseMoneyVal_(incomingVal);
    const b = parseMoneyVal_(existingVal);
    if (Number.isFinite(a) && Number.isFinite(b)) {
      return Math.abs(a - b) <= 0.005;
    }
  }

  if (DATE_COLS.has(up)) {
    const aNoEnd = isNoEndDateSentinel(incomingVal);
    const bNoEnd = isNoEndDateSentinel(existingVal);
    if (aNoEnd && bNoEnd) return true;
    if (aNoEnd !== bNoEnd) return false;
    const da = parseSheetDate(incomingVal);
    const db = parseSheetDate(existingVal);
    if (da && db) {
      return da.getTime() === db.getTime();
    }
    if (!da && !db) {
      return String(incomingVal ?? "").trim() === String(existingVal ?? "").trim();
    }
    return false;
  }

  if (LIKELIHOOD_COLS.has(up)) {
    const la = parseLikelihoodNum_(incomingVal);
    const lb = parseLikelihoodNum_(existingVal);
    if (Number.isFinite(la) && Number.isFinite(lb)) {
      return Math.abs(la - lb) <= 0.0005;
    }
  }

  return String(incomingVal ?? "").trim() === String(existingVal ?? "").trim();
}

/**
 * Reads an existing active formula (starting with `=`) for `(rowOffset, writeColIdx0)`.
 */
export function getExistingJobCellFormula_(job, rowOffset, writeColIdx0) {
  if (!job || !Number.isInteger(rowOffset) || rowOffset < 0 || !Number.isInteger(writeColIdx0) || writeColIdx0 < 0) {
    return "";
  }
  const key = `${rowOffset}:${writeColIdx0}`;
  const fromCustom = job.custom_formulas?.[key];
  if (typeof fromCustom === "string" && fromCustom.trim().startsWith("=")) {
    return fromCustom.trim();
  }
  if (rowOffset === 0 && job.field_formulas && typeof job.field_formulas === "object") {
    const sqlField = JOB_COL_TO_SQL_FIELD.get(writeColIdx0);
    if (sqlField) {
      const fromField = job.field_formulas[sqlField];
      if (typeof fromField === "string" && fromField.trim().startsWith("=")) {
        return fromField.trim();
      }
    }
  }
  return "";
}

/**
 * Reads the current evaluated scalar value for `(rowOffset, writeCol, writeColIdx0)`.
 */
export function getExistingJobCellValue_(job, rowOffset, writeCol, writeColIdx0) {
  if (!job || !Number.isInteger(rowOffset) || rowOffset < 0 || !Number.isInteger(writeColIdx0) || writeColIdx0 < 0) {
    return "";
  }
  if (rowOffset === 0) {
    if (job.raw_scalars && Object.prototype.hasOwnProperty.call(job.raw_scalars, String(writeColIdx0))) {
      return job.raw_scalars[String(writeColIdx0)];
    }
    const sqlField = JOB_COL_TO_SQL_FIELD.get(writeColIdx0);
    if (sqlField && job[sqlField] !== undefined && job[sqlField] !== null) {
      return job[sqlField];
    }
    if (writeCol === "I" && job.revenue !== undefined && job.revenue !== null) return job.revenue;
    if (writeCol === "K" && job.direct_costs !== undefined && job.direct_costs !== null) return job.direct_costs;
    if (writeCol === "F" && job.start_date !== undefined && job.start_date !== null) return job.start_date;
    if (writeCol === "G" && job.end_date !== undefined && job.end_date !== null) return job.end_date;
    return "";
  }
  const key = `${rowOffset}:${writeColIdx0}`;
  if (job.extra_fields && Object.prototype.hasOwnProperty.call(job.extra_fields, key)) {
    return job.extra_fields[key];
  }
  return "";
}

/**
 * Detects any job updates that would overwrite an active Google Sheet formula cell.
 * Returns `{ conflicts, overridesToRecord }`.
 */
export function detectJobFormulaConflicts_({ job, tabName = "Confirmed", updates = [], isJobCosting = false }) {
  const conflicts = [];
  const overridesToRecord = {};
  if (!job || !Array.isArray(updates) || updates.length === 0) {
    return { conflicts, overridesToRecord };
  }

  const seenKeys = new Set();
  const nowIso = new Date().toISOString();

  for (const u of updates) {
    if (!u || !u.colLetters) continue;
    const rowOffset = Number.isInteger(u.rowOffset) ? u.rowOffset : 0;
    if (rowOffset < 0) continue;

    const { writeCol, writeColIdx0 } = resolveEffectiveJobWriteCol_({
      tabName,
      colLetters: u.colLetters,
      rowOffset,
      job,
      isJobCosting,
    });

    const existingFormula = getExistingJobCellFormula_(job, rowOffset, writeColIdx0);
    if (!existingFormula) continue;

    const incomingStr = String(u.value ?? "").trim();
    if (incomingStr === existingFormula) continue;

    if (isOverridableJobCostingDefaultFormula_(tabName, writeColIdx0, existingFormula, isJobCosting)) {
      continue;
    }

    const existingVal = getExistingJobCellValue_(job, rowOffset, writeCol, writeColIdx0);
    if (isEquivalentJobEditValue_(writeCol, u.value, existingVal)) {
      continue;
    }

    const key = `${rowOffset}:${writeColIdx0}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const fieldName = getJobFieldLabelByColLetter_(writeCol, tabName);
    const isExternalOrCustomTab = formulaRefsExternalOrCustomTab_(existingFormula);
    const rowNum = Number.isInteger(Number(u.rowNum)) && Number(u.rowNum) >= 2 ? Number(u.rowNum) : null;

    conflicts.push({
      fieldName,
      colLetter: writeCol,
      rowNum,
      rowOffset,
      colIdx0: writeColIdx0,
      formula: existingFormula,
      isExternalOrCustomTab,
    });
    overridesToRecord[key] = {
      formula: existingFormula,
      overriddenAt: nowIso,
    };
  }

  return { conflicts, overridesToRecord };
}

/**
 * Builds the standardized HTTP 409 payload when an edit would overwrite one or
 * more formula cells. Enforces strict non-admin zero-spreadsheet redaction.
 */
function sanitizeNonAdminFormulaFieldLabel_(rawLabel = "") {
  const s = String(rawLabel || "")
    .replace(/\s*\([A-Z]{1,3}\)\s*$/g, "")
    .replace(/\b(Cash|Budget|NB\s*to\s*find|NBtoFind|Outgoings|Performance|Salaries|Salary|Contractor)\s+row\s+\d+\b/gi, (m, tab) => {
      const tLow = String(tab).toLowerCase();
      if (tLow === "salary" || tLow === "salaries") return "Salary entry";
      if (tLow === "contractor") return "Contractor entry";
      return "This entry";
    })
    .trim();
  return sanitizeSpreadsheetTerms(s) || "This field";
}

export function buildFormulaOverrideWarningResponse({ conflicts = [], isSysAdmin = false }) {
  const safeConflicts = (Array.isArray(conflicts) ? conflicts : []).map((c) => {
    if (isSysAdmin) {
      return {
        fieldName: c.fieldName,
        formula: c.formula,
        isExternalOrCustomTab: Boolean(c.isExternalOrCustomTab),
        ...(c.colLetter && c.rowNum ? { cellRef: `${c.colLetter}${c.rowNum}` } : {}),
      };
    }
    return {
      fieldName: sanitizeNonAdminFormulaFieldLabel_(c.fieldName),
      isExternalOrCustomTab: Boolean(c.isExternalOrCustomTab),
    };
  });

  let error = "";
  if (safeConflicts.length === 1) {
    const c = safeConflicts[0];
    if (isSysAdmin) {
      const linkDesc = c.isExternalOrCustomTab ? " linked to another tab" : "";
      error = `${c.fieldName} is currently populated by a Google Sheet formula (${c.formula})${linkDesc}. Overwriting it will replace that formula with a static value and stop it updating automatically.`;
    } else {
      const sourceDesc = c.isExternalOrCustomTab
        ? "from a linked data source"
        : "by an automatic calculation";
      error = `${c.fieldName} is currently populated automatically ${sourceDesc}. Saving a manual value will replace the automatic calculation so it no longer updates automatically.`;
    }
  } else if (safeConflicts.length > 1) {
    const names = safeConflicts.map((c) => c.fieldName).join(", ");
    if (isSysAdmin) {
      error = `${names} are currently populated by Google Sheet formulas. Overwriting them will replace those formulas with static values and stop them updating automatically.`;
    } else {
      error = `${names} are currently populated automatically. Saving manual values will replace the automatic calculations so they no longer update automatically.`;
    }
  } else {
    error = isSysAdmin
      ? "One or more fields are populated by Google Sheet formulas. Overwriting them will replace those formulas with static values."
      : "One or more fields are populated automatically. Saving manual values will replace the automatic calculations.";
  }

  return {
    handled: true,
    statusCode: 409,
    success: false,
    requiresFormulaOverride: true,
    error: isSysAdmin ? error : sanitizeSpreadsheetTerms(error),
    formulaConflicts: safeConflicts,
    conflicts: safeConflicts,
  };
}

export const NON_JOB_FORMULA_OVERRIDE_TABS = new Set([
  "Outgoings",
  "Budget",
  "Salaries",
  "NBtoFind",
  "Cash",
  "Performance",
]);

const NON_JOB_PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Detects edits on non-job tabs (`Outgoings`, `Budget`, `Salaries`, `NBtoFind`, `Cash`, `Performance`)
 * that would overwrite an external-tab or IMPORTRANGE formula (`=OtherTab!A1` / `=IMPORTRANGE(...)`).
 * Ordinary local formulas (e.g. `=1120`) remain freely overridable by the Sheet Bridge without prompting.
 */
export function detectNonJobExternalFormulaConflicts_({
  tabName = "",
  edits = [],
  isSysAdmin = false,
} = {}) {
  const conflicts = [];
  const overridesToRecord = Object.create(null);
  if (!NON_JOB_FORMULA_OVERRIDE_TABS.has(tabName) || !Array.isArray(edits) || edits.length === 0) {
    return { conflicts, overridesToRecord, warningResponse: null };
  }

  const seenKeys = new Set();
  const nowIso = new Date().toISOString();

  for (const edit of edits) {
    if (!edit || typeof edit !== "object") continue;
    const rowNum = Number(edit.rowNum);
    const colIdx0 = Number(edit.colIdx0);
    if (!Number.isInteger(rowNum) || rowNum < 1 || !Number.isInteger(colIdx0) || colIdx0 < 0) continue;

    const existingFormula = typeof edit.existingFormula === "string" ? edit.existingFormula.trim() : "";
    if (!existingFormula || !formulaRefsExternalOrCustomTab_(existingFormula)) continue;

    const incomingStr = String(edit.incomingVal ?? "").trim();
    if (incomingStr === existingFormula) continue;

    // Skip unchanged numeric/text edits bundled in multi-cell saves
    const existingMoney = parseMoneyVal_(edit.existingVal);
    const incomingMoney = parseMoneyVal_(edit.incomingVal);
    if (Number.isFinite(existingMoney) && Number.isFinite(incomingMoney) && incomingStr !== "") {
      if (Math.abs(existingMoney - incomingMoney) <= 0.005) continue;
    } else if (incomingStr === String(edit.existingVal ?? "").trim()) {
      continue;
    }

    const key = `${rowNum - 1}:${colIdx0}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const colLetter = String(edit.colLetter || "").trim().toUpperCase();
    const fieldName = String(edit.fieldName || "").trim() || `${tabName} cell`;
    conflicts.push({
      fieldName,
      colLetter,
      rowNum,
      rowOffset: rowNum - 1,
      colIdx0,
      formula: existingFormula,
      isExternalOrCustomTab: true,
    });
    overridesToRecord[key] = {
      formula: existingFormula,
      overriddenAt: nowIso,
    };
  }

  return {
    conflicts,
    overridesToRecord,
    warningResponse:
      conflicts.length > 0
        ? buildFormulaOverrideWarningResponse({ conflicts, isSysAdmin })
        : null,
  };
}

/**
 * Persists authorized non-job formula overrides into `clients.metadata.bridge_formula_overrides[tabName]`
 * so the outbound Google Sheet Bridge allows replacing protected external-tab formulas.
 */
export async function recordNonJobFormulaOverrides_(supabase, clientId, tabName, overridesToRecord) {
  if (
    !supabase ||
    !clientId ||
    !NON_JOB_FORMULA_OVERRIDE_TABS.has(tabName) ||
    !overridesToRecord ||
    typeof overridesToRecord !== "object"
  ) {
    return false;
  }
  const entries = Object.entries(overridesToRecord).filter(
    ([k, v]) => !NON_JOB_PROTOTYPE_KEYS.has(k) && v && typeof v === "object"
  );
  if (entries.length === 0) return false;

  const { data: row, error: readErr } = await supabase
    .from("clients")
    .select("metadata")
    .eq("id", clientId)
    .maybeSingle();
  if (readErr) {
    throw new Error(`Failed reading client metadata for formula overrides: ${readErr.message}`);
  }

  const prevMeta = row?.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
    ? { ...row.metadata }
    : {};
  const prevByTab =
    prevMeta.bridge_formula_overrides &&
    typeof prevMeta.bridge_formula_overrides === "object" &&
    !Array.isArray(prevMeta.bridge_formula_overrides)
      ? { ...prevMeta.bridge_formula_overrides }
      : {};
  const prevTabMap =
    prevByTab[tabName] && typeof prevByTab[tabName] === "object" && !Array.isArray(prevByTab[tabName])
      ? { ...prevByTab[tabName] }
      : {};

  for (const [k, v] of entries) {
    prevTabMap[k] = v;
  }
  prevByTab[tabName] = prevTabMap;
  prevMeta.bridge_formula_overrides = prevByTab;

  const { error: updErr } = await supabase
    .from("clients")
    .update({ metadata: prevMeta })
    .eq("id", clientId);
  if (updErr) {
    throw new Error(`Failed saving client formula overrides: ${updErr.message}`);
  }
  return true;
}
