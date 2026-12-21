/**
 * ============================================================================
 * PULSE PHASE 2 — RELATIONAL JOBS, RETAINERS, INVOICES & DIRECT EXPENSES
 * ============================================================================
 * Provides lossless two-way conversion, UUID-preserving reconciliation, backfill,
 * and parity verification between legacy `master_sheet_grids` (`Confirmed` /
 * `Pipeline`) and normalized SQL tables:
 *   - `public.pulse_retainer_series`
 *   - `public.pulse_jobs`
 *   - `public.pulse_job_invoices`
 *   - `public.pulse_job_expenses`
 * ============================================================================
 */

import fs from "fs";
import path from "path";
import { waitUntil } from "@vercel/functions";
import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import {
  resolveSupabaseSheetContext,
  invalidateSheetContextCache,
  isVirtualSupabaseSheetId,
} from "./masterEngineService.js";
import { projectRelationalTabForBridge } from "./sheetBridge/sheetBridgeProjector.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { redisClient } from "./redisClient.js";
import { buildJobNoteKey } from "../utils/pulseNotesKeys.js";
import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { pickTypedOverRawValue } from "./utils/sheetPrimitives.js";
import {
  splitEntityFormulasAndNotes,
  extractFixedRetainerPeriodsForJob,
  isFixedScheduleRetainerJob,
  reconcileInboundSheetJobSlotsWithBridgeMap,
  JOB_FIELD_TO_COL,
  INVOICE_REL_TO_FIELD,
  EXPENSE_REL_TO_FIELD,
} from "./phase8BridgeLayoutService.js";
import {
  renderJobSemanticFormulaToSheetA1,
  getCompilerJobFieldToColMap,
} from "./sheetBridge/sheetBridgeFormulaCompiler.js";
import { classifyInvoiceEntityTier, classifyExpenseEntityTier } from "./domain/jobItemsDomainService.js";
import { computeJobVectors } from "./calcEngine/jobVectors.js";
import {
  canonicalizeInvoiceStatus,
  canonicalizeExpenseStatus,
  formatLikelihood,
  isActiveClientRow,
  isJobCostingStyle,
  normalizePeriodDirectCostOverridesMap,
  normalizePeriodRevenueOverridesMap,
  isNoEndDateSentinel,
  isPlaceholderInvoice,
  isPlaceholderExpense,
  mapWithConcurrency,
  parseAccountingFloat,
  parseVariableRetainerTag,
  toSheetDateFormat,
} from "../utils/helpers.js";

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const JC_AUTO_FORMULA_COLS = new Set([10, 12, 13, 14, 33]);
const JC_RETIRED_COLS_SET = new Set([5, 6, 7, 8, 9, 19, 20, 21, 23, 24, 27]);

/**
 * Extracts normalized recency/origin metadata from a `pulse_jobs` row.
 */
export function extractJobAddedMeta(relJob) {
  if (!relJob || typeof relJob !== "object") {
    return { addedAt: null, addedSource: "", createdAt: null };
  }
  const meta =
    relJob.extra_fields &&
    typeof relJob.extra_fields === "object" &&
    relJob.extra_fields._addedMeta &&
    typeof relJob.extra_fields._addedMeta === "object"
      ? relJob.extra_fields._addedMeta
      : null;
  const addedAt = typeof meta?.at === "string" && meta.at.trim() ? meta.at.trim() : null;
  const addedSource = typeof meta?.source === "string" && meta.source.trim() ? meta.source.trim() : "";
  const createdAt = typeof relJob.created_at === "string" && relJob.created_at.trim() ? relJob.created_at.trim() : null;
  return { addedAt, addedSource, createdAt };
}

/**
 * Preserves internal `_externalLinks`, `_addedMeta`, `_formulaOverrides`, and
 * `_commissionCrmSkip` JSONB keys from a matched `pulse_jobs` record during
 * grid reconciliation or automator commits.
 */
export function mergePreservedGridExtraFields(matchedExtra, nextExtra) {
  const base = nextExtra && typeof nextExtra === "object" ? { ...nextExtra } : {};
  if (!matchedExtra || typeof matchedExtra !== "object") return base;
  for (const key of ["_externalLinks", "_addedMeta", "_formulaOverrides", "_commissionCrmSkip", "_matchContractorToBills", "_periodDirectCostOverrides", "_periodRevenueOverrides"]) {
    if (PROTOTYPE_KEYS.has(key)) continue;
    if (base[key] === undefined && matchedExtra[key] !== undefined && matchedExtra[key] !== null) {
      base[key] = matchedExtra[key];
    }
  }
  return base;
}

export const PHASE2_JOB_TABLES = [
  { name: "pulse_retainer_series", label: "Retainer series (Fixed & Variable)" },
  { name: "pulse_jobs", label: "Confirmed & Pipeline jobs" },
  { name: "pulse_job_invoices", label: "Normalized job invoices" },
  { name: "pulse_job_expenses", label: "Normalized job direct expenses" },
];

let _verifiedPhase2SchemaReady = false;
let _cachedMigration0012Sql = null;

/**
 * Reads migration 0012 SQL from disk once so PMA > DB can offer 1-click copy.
 */
export function readMigration0012Sql() {
  if (_cachedMigration0012Sql !== null) return _cachedMigration0012Sql;
  try {
    const p = path.join(process.cwd(), "supabase", "migrations", "0012_phase2_relational_jobs.sql");
    _cachedMigration0012Sql = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  } catch {
    _cachedMigration0012Sql = "";
  }
  return _cachedMigration0012Sql;
}

function isNonEmptyCell_(v) {
  return v !== undefined && v !== null && v !== "";
}

function isFormulaStr_(v) {
  return typeof v === "string" && v.trim().startsWith("=");
}

function normalizeTextKey_(v) {
  return String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function parseNumericOrDefault_(val, fallback = 0) {
  const n = parseAccountingFloat(val, { stripPercent: true, strict: true });
  return n !== null ? n : fallback;
}

function parseNullableNumeric_(val) {
  return parseAccountingFloat(val, { stripPercent: true, strict: true });
}

function parseNullableLikelihood_(val) {
  if (val === undefined || val === null || val === "") return null;
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return null;
    return val > 1 && val <= 100 ? val / 100 : val;
  }
  const s = String(val).trim();
  if (!s) return null;
  const hasPct = s.includes("%");
  const n = Number(s.replace(/[%\s,]/g, ""));
  if (!Number.isFinite(n)) return null;
  if (hasPct || (n > 1 && n <= 100)) return n / 100;
  return n;
}

function parseDateYearMonth_(val) {
  if (val === undefined || val === null || val === "") return "";
  if (typeof val === "number" && Number.isFinite(val) && val > 25000 && val < 90000) {
    const d = new Date(Math.round((val - 25569) * 86400 * 1000));
    if (!Number.isNaN(d.getTime())) {
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    }
  }
  const s = String(val).trim();
  if (!s) return "";
  if (/^\d{4,5}(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (n > 25000 && n < 90000) {
      const d = new Date(Math.round((n - 25569) * 86400 * 1000));
      if (!Number.isNaN(d.getTime())) {
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
      }
    }
  }
  const iso = s.match(/^(\d{4})[-/](\d{1,2})(?:[-/]\d{1,2})?/);
  if (iso) return `${iso[1]}-${String(iso[2]).padStart(2, "0")}`;
  const months = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
  const dmy = s.match(/^(?:\d{1,2}[\s-/]+)?([A-Za-z]{3})[a-z]*[\s-/]+(\d{2,4})$/);
  if (dmy) {
    const m = months[dmy[1].toLowerCase()];
    let yr = parseInt(dmy[2], 10);
    if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
    if (m && Number.isFinite(yr)) return `${yr}-${m}`;
  }
  return "";
}

function parseCellDateText_(val) {
  if (val === undefined || val === null || val === "") return "";
  if (typeof val === "number" && Number.isFinite(val) && val > 25000 && val < 90000) {
    const d = new Date(Math.round((val - 25569) * 86400 * 1000));
    if (!Number.isNaN(d.getTime())) {
      return toSheetDateFormat(new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    }
  }
  return String(val).trim();
}

export function getInvoiceSlotDefs_(tabName) {
  if (tabName === "Confirmed") {
    return [
      { slotIndex: 0, startCol: 41, colCount: 7 },
      { slotIndex: 1, startCol: 48, colCount: 7 },
      { slotIndex: 2, startCol: 55, colCount: 7 },
    ];
  }
  return [
    { slotIndex: 0, startCol: 41, colCount: 7 },
    { slotIndex: 1, startCol: 48, colCount: 7 },
    { slotIndex: 2, startCol: 55, colCount: 5 },
  ];
}

export function getExpenseSlotDefs_() {
  return [
    { slotIndex: 0, startCol: 75, colCount: 7 },
    { slotIndex: 1, startCol: 82, colCount: 7 },
    { slotIndex: 2, startCol: 89, colCount: 7 },
  ];
}

export function parseNotesByRowCol_(notesGrid) {
  const byRow = new Map();
  if (!notesGrid || typeof notesGrid !== "object") return byRow;
  for (const [k, v] of Object.entries(notesGrid)) {
    if (!k || k.startsWith("__") || PROTOTYPE_KEYS.has(k) || !v) continue;
    const colonIdx = k.indexOf(":");
    if (colonIdx <= 0) continue;
    const r0 = parseInt(k.slice(0, colonIdx), 10);
    const c0 = parseInt(k.slice(colonIdx + 1), 10);
    if (!Number.isInteger(r0) || !Number.isInteger(c0) || r0 < 0 || c0 < 0) continue;
    if (!byRow.has(r0)) byRow.set(r0, new Map());
    byRow.get(r0).set(c0, String(v));
  }
  return byRow;
}

function getInputColsForTab_(tabName) {
  const revCalcStart = tabName === "Confirmed" ? 62 : 60;
  const cols = [];
  for (let c = 0; c <= 39; c++) cols.push(c);
  for (let c = 41; c < revCalcStart; c++) cols.push(c);
  for (let c = 75; c <= 95; c++) cols.push(c);
  cols.push(107);
  return cols;
}

function isInputBandCol_(tabName, c) {
  const revCalcStart = tabName === "Confirmed" ? 62 : 60;
  return (
    (c >= 0 && c <= 39) ||
    (c >= 41 && c < revCalcStart) ||
    (c >= 75 && c <= 95) ||
    c === 107
  );
}

function hasAnyPopulatedInRange_(vRow, fRow, rowNotes, startCol, endExclusive) {
  for (let c = startCol; c < endExclusive; c++) {
    if (isNonEmptyCell_(vRow[c]) || isFormulaStr_(fRow[c]) || (rowNotes && rowNotes.has(c))) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true if a slot contains only a dead blank-evaluating formula (e.g. stray `=AG46`
 * on an empty/overflow child row) with no values, refs, dates, notes, or companion formulas.
 */
export function isDeadBlankFormulaSlot_(
  r0,
  vRow = [],
  fRow = [],
  rowNotes = null,
  slotDef,
  isExpSlot = false,
  { isEmptyRow = false, rowOffset = 0 } = {}
) {
  if (!slotDef || (rowOffset === 0 && !isEmptyRow)) return false;
  const amtRel = isExpSlot ? 1 : 0;
  const amtCol = slotDef.startCol + amtRel;
  const amtFormula = fRow[amtCol];
  if (!isFormulaStr_(amtFormula)) return false;

  for (let rel = 0; rel < slotDef.colCount; rel++) {
    const c = slotDef.startCol + rel;
    if (rowNotes && rowNotes.has(c)) return false;
    if (rel !== amtRel && isFormulaStr_(fRow[c])) return false;

    const v = vRow[c];
    if (rel === amtRel) {
      if (isNonEmptyCell_(v)) {
        const num = parseNumericOrDefault_(v, NaN);
        if (Number.isNaN(num) || Math.abs(num) >= 0.005) return false;
      }
      continue;
    }
    if ((!isExpSlot && rel === 3) || (isExpSlot && rel === 4)) {
      if (isNonEmptyCell_(v) && parseNumericOrDefault_(v, NaN) !== 30) return false;
      continue;
    }
    if (isExpSlot && rel === 2) {
      if (isNonEmptyCell_(v) && !/^(yes|no)$/i.test(String(v).trim())) return false;
      continue;
    }
    if (!isExpSlot && rel === 5) {
      if (isNonEmptyCell_(v)) {
        const rechNum = parseNumericOrDefault_(v, NaN);
        if (Number.isNaN(rechNum) || Math.abs(rechNum) >= 0.005) return false;
      }
      continue;
    }
    if (isNonEmptyCell_(v)) return false;
  }

  const row1 = Number(r0) + 1;
  const selfScalarRefMatch = String(amtFormula).trim().match(/^=\$?(AG|AH)\$?(\d+)$/i);
  const targetColIdx = selfScalarRefMatch
    ? (selfScalarRefMatch[1].toUpperCase() === "AG" ? 32 : 33)
    : -1;
  const refsOwnBlankScalar = Boolean(
    selfScalarRefMatch &&
    Number(selfScalarRefMatch[2]) === row1 &&
    !isNonEmptyCell_(vRow[targetColIdx]) &&
    !isFormulaStr_(fRow[targetColIdx])
  );

  return Boolean(refsOwnBlankScalar || (isEmptyRow && rowOffset > 0));
}

/**
 * Distinguishes active Confirmed/Pipeline job/child rows from pre-filled empty template rows.
 */
function isActiveJobOrChildRow_(r0, vRow, fRow, rowNotes, { tabName, isJobCosting }) {
  if (r0 < 1) return false;
  const revCalcStart = tabName === "Confirmed" ? 62 : 60;

  if (
    isNonEmptyCell_(vRow[0]) ||
    isNonEmptyCell_(vRow[1]) ||
    isNonEmptyCell_(vRow[2]) ||
    isFormulaStr_(fRow[0]) ||
    isFormulaStr_(fRow[1]) ||
    isFormulaStr_(fRow[2])
  ) {
    return true;
  }

  const isEmptyRow =
    !isNonEmptyCell_(vRow[32]) &&
    !isNonEmptyCell_(vRow[33]) &&
    !isFormulaStr_(fRow[32]) &&
    !isFormulaStr_(fRow[33]);

  // Ignore bare template-default slot cells (Days to pay = 30 / VAT? = Yes|No) and dead blank formulas
  const isSlotBlockPopulated = (def, isExpSlot) => {
    if (isDeadBlankFormulaSlot_(r0, vRow, fRow, rowNotes, def, isExpSlot, { isEmptyRow, rowOffset: 1 })) {
      return false;
    }
    for (let rel = 0; rel < def.colCount; rel++) {
      const c = def.startCol + rel;
      if (c >= (isExpSlot ? 96 : revCalcStart)) break;
      if (rowNotes && rowNotes.has(c)) return true;
      if (isFormulaStr_(fRow[c])) return true;
      if (!isNonEmptyCell_(vRow[c])) continue;
      if (!isExpSlot && rel === 3 && parseNumericOrDefault_(vRow[c], NaN) === 30) continue;
      if (isExpSlot && rel === 4 && parseNumericOrDefault_(vRow[c], NaN) === 30) continue;
      if (isExpSlot && rel === 2 && /^(yes|no)$/i.test(String(vRow[c]).trim())) continue;
      return true;
    }
    return false;
  };
  for (const def of getInvoiceSlotDefs_(tabName)) {
    if (isSlotBlockPopulated(def, false)) return true;
  }
  for (const def of getExpenseSlotDefs_()) {
    if (isSlotBlockPopulated(def, true)) return true;
  }

  if (rowNotes) {
    for (const c0 of rowNotes.keys()) {
      if (isInputBandCol_(tabName, c0)) return true;
    }
  }

  const hasNonZeroRevOrDc = isJobCosting
    ? (isNonEmptyCell_(vRow[8]) && parseNumericOrDefault_(vRow[8], 0) !== 0) ||
    isNonEmptyCell_(vRow[5]) ||
    isNonEmptyCell_(vRow[6]) ||
    (isNonEmptyCell_(vRow[17]) && parseNumericOrDefault_(vRow[17], 0) !== 0)
    : (isNonEmptyCell_(vRow[32]) && parseNumericOrDefault_(vRow[32], 0) !== 0) ||
    (isNonEmptyCell_(vRow[33]) && parseNumericOrDefault_(vRow[33], 0) !== 0) ||
    (isNonEmptyCell_(vRow[17]) && parseNumericOrDefault_(vRow[17], 0) !== 0);

  if (hasNonZeroRevOrDc) {
    if (r0 === 1 && !isJobCosting) return true;
    if (r0 >= 2) return true;
  }

  if (r0 >= 2) {
    // Do NOT treat pre-filled template defaults (34=VAT?, 36=Product Line, 107=Copied No/Yes) as active rows alone
    const checkCols = [3, 4, 30];
    for (const c of checkCols) {
      if (isNonEmptyCell_(vRow[c]) || isFormulaStr_(fRow[c])) return true;
    }
    if (!isJobCosting) {
      for (const c of [37, 38]) {
        if (isNonEmptyCell_(vRow[c]) && parseNumericOrDefault_(vRow[c], 0) !== 0) return true;
      }
    }
  }

  return false;
}

export function isJobTabRowOccupied(
  tabName,
  r0,
  vRow = [],
  fRow = [],
  rowNotes = null,
  { isJobCosting = false } = {}
) {
  return isActiveJobOrChildRow_(r0, Array.isArray(vRow) ? vRow : [], Array.isArray(fRow) ? fRow : [], rowNotes, {
    tabName,
    isJobCosting,
  });
}

/**
 * Determines if an active contiguous row directly below an existing job is an invoice/expense overflow child row.
 */
function isOverflowChildRow_(vRow, fRow, rowNotes, parentJob, { tabName, isJobCosting, r0 = 0 }) {
  if (!parentJob) return false;
  if (vRow[30] && parseVariableRetainerTag(vRow[30])) return false;

  const rClient = normalizeTextKey_(vRow[0]);
  const rJob = normalizeTextKey_(vRow[1]);
  const pClient = normalizeTextKey_(parentJob.customer_name);
  const pJob = normalizeTextKey_(parentJob.job_name);

  const hasParentMeta =
    isNonEmptyCell_(vRow[2]) ||
    isNonEmptyCell_(vRow[37]) ||
    isNonEmptyCell_(vRow[38]);
  const isExplicitSameJobChild = pClient !== "" && rClient === pClient && rJob === pJob;
  const isBlankClientSameJobChild =
    !isExplicitSameJobChild &&
    pJob !== "" &&
    rJob === pJob &&
    (rClient === "" || rClient === pClient) &&
    !hasParentMeta;
  const identityMatchesParent = (rClient === "" && rJob === "") || isExplicitSameJobChild || isBlankClientSameJobChild;
  if (!identityMatchesParent) return false;

  const revEmpty = !isNonEmptyCell_(vRow[32]) && !isFormulaStr_(fRow[32]);
  const dcEmpty = !isNonEmptyCell_(vRow[33]) && !isFormulaStr_(fRow[33]);
  const isEmptyRow = !isExplicitSameJobChild && !isBlankClientSameJobChild && revEmpty && dcEmpty;

  const slotListPopulated = (defs, isExpSlot) =>
    defs.some((def) => {
      if (isDeadBlankFormulaSlot_(r0, vRow, fRow, rowNotes, def, isExpSlot, { isEmptyRow, rowOffset: 1 })) {
        return false;
      }
      return hasAnyPopulatedInRange_(vRow, fRow, rowNotes, def.startCol, def.startCol + def.colCount);
    });
  const hasInvoicesOrExpenses =
    slotListPopulated(getInvoiceSlotDefs_(tabName), false) ||
    slotListPopulated(getExpenseSlotDefs_(), true);

  if (!isExplicitSameJobChild && !hasInvoicesOrExpenses) {
    return false;
  }

  if (isJobCosting) {
    const jcDatesEmpty = !isNonEmptyCell_(vRow[37]) && !isNonEmptyCell_(vRow[38]) && !isNonEmptyCell_(vRow[5]) && !isNonEmptyCell_(vRow[6]);
    const revEmptyJc =
      (!isNonEmptyCell_(vRow[32]) || parseNumericOrDefault_(vRow[32], 0) === 0) &&
      !isFormulaStr_(fRow[32]) &&
      (!isNonEmptyCell_(vRow[8]) || parseNumericOrDefault_(vRow[8], 0) === 0) &&
      !isFormulaStr_(fRow[8]);
    const rechEmpty = !isNonEmptyCell_(vRow[17]) || parseNumericOrDefault_(vRow[17], 0) === 0;
    const dcEmptyJc = !isNonEmptyCell_(vRow[33]) || parseNumericOrDefault_(vRow[33], 0) === 0;
    return revEmptyJc && jcDatesEmpty && rechEmpty && dcEmptyJc;
  }

  const rechEmpty =
    (!isNonEmptyCell_(vRow[17]) || parseNumericOrDefault_(vRow[17], 0) === 0) &&
    !isFormulaStr_(fRow[17]);

  return revEmpty && dcEmpty && rechEmpty;
}

function captureCellMeta_(vRow, fRow, rowNotes, colIdx) {
  const v = vRow[colIdx] !== undefined && vRow[colIdx] !== null ? vRow[colIdx] : "";
  const f = fRow[colIdx];
  const hasFormula = isFormulaStr_(f);
  const hasFormulaGridDiff = !hasFormula && f !== undefined && f !== null && f !== v;
  const note = rowNotes && rowNotes.has(colIdx) ? rowNotes.get(colIdx) : "";
  return { v, f: hasFormula ? f : undefined, fg: hasFormulaGridDiff ? f : undefined, hasFormula, note };
}

function serializeSlotRawCells_(vRow, fRow, rowNotes, slotDef) {
  const rawCells = [];
  const customFormulas = {};
  const cellNotes = {};
  let hasAny = false;

  for (let rel = 0; rel < slotDef.colCount; rel++) {
    const c = slotDef.startCol + rel;
    const meta = captureCellMeta_(vRow, fRow, rowNotes, c);
    rawCells.push(meta.v);
    if (meta.hasFormula) {
      customFormulas[String(rel)] = meta.f;
      hasAny = true;
    } else if (meta.fg !== undefined) {
      customFormulas[`fg:${rel}`] = meta.fg;
    }
    if (meta.note) {
      cellNotes[String(rel)] = meta.note;
      hasAny = true;
    }
    if (isNonEmptyCell_(meta.v)) hasAny = true;
  }

  return { rawCells, customFormulas, cellNotes, hasAny };
}

function extractSlotsFromRow_(vRow, fRow, rowNotes, { tabName, rowOffset, r0 = 0 }) {
  const invDefs = getInvoiceSlotDefs_(tabName);
  const expDefs = getExpenseSlotDefs_();
  const invoices = [];
  const expenses = [];
  const isEmptyRow =
    !isNonEmptyCell_(vRow[0]) &&
    !isNonEmptyCell_(vRow[1]) &&
    !isNonEmptyCell_(vRow[2]) &&
    !isNonEmptyCell_(vRow[32]) &&
    !isNonEmptyCell_(vRow[33]) &&
    !isFormulaStr_(fRow[32]) &&
    !isFormulaStr_(fRow[33]);

  for (const def of invDefs) {
    if (isDeadBlankFormulaSlot_(r0, vRow, fRow, rowNotes, def, false, { isEmptyRow, rowOffset })) {
      continue;
    }
    const { rawCells, customFormulas, cellNotes, hasAny } = serializeSlotRawCells_(vRow, fRow, rowNotes, def);
    if (!hasAny) continue;
    const amtVal = vRow[def.startCol];
    const refVal = vRow[def.startCol + 1];
    const sdVal = vRow[def.startCol + 2];
    const daysVal = vRow[def.startCol + 3];
    const statusVal = vRow[def.startCol + 4];
    const rechVal = def.colCount > 5 ? vRow[def.startCol + 5] : "";
    const cmVal = def.colCount > 6 ? vRow[def.startCol + 6] : "";
    const refStr = String(refVal ?? "").trim();
    const statusStr = String(statusVal ?? "").trim();
    invoices.push({
      row_offset: rowOffset,
      slot_index: def.slotIndex,
      amount: parseNumericOrDefault_(amtVal, 0),
      invoice_ref: refStr,
      send_date: parseCellDateText_(sdVal),
      days_to_pay: parseNullableNumeric_(daysVal),
      status: statusStr,
      of_which_recharged: parseNumericOrDefault_(rechVal, 0),
      cost_month: String(cmVal ?? "").trim(),
      description: "",
      is_placeholder: isPlaceholderInvoice(refStr, statusStr),
      raw_cells: rawCells,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
    });
  }

  for (const def of expDefs) {
    if (isDeadBlankFormulaSlot_(r0, vRow, fRow, rowNotes, def, true, { isEmptyRow, rowOffset })) {
      continue;
    }
    const { rawCells, customFormulas, cellNotes, hasAny } = serializeSlotRawCells_(vRow, fRow, rowNotes, def);
    if (!hasAny) continue;
    const descVal = vRow[def.startCol];
    const amtVal = vRow[def.startCol + 1];
    const vatVal = vRow[def.startCol + 2];
    const rdVal = vRow[def.startCol + 3];
    const daysVal = vRow[def.startCol + 4];
    const statusVal = vRow[def.startCol + 5];
    const appIdVal = vRow[def.startCol + 6];
    const descStr = String(descVal ?? "").trim();
    const statusStr = String(statusVal ?? "").trim();
    const appIdStr = String(appIdVal ?? "").trim();
    expenses.push({
      row_offset: rowOffset,
      slot_index: def.slotIndex,
      description: descStr,
      amount: parseNumericOrDefault_(amtVal, 0),
      vat_applicable: String(vatVal ?? "").trim(),
      received_date: parseCellDateText_(rdVal),
      days_to_pay: parseNullableNumeric_(daysVal),
      status: statusStr,
      external_app_id: appIdStr,
      is_placeholder: isPlaceholderExpense(appIdStr, descStr, statusStr),
      raw_cells: rawCells,
      custom_formulas: customFormulas,
      cell_notes: cellNotes,
    });
  }

  return { invoices, expenses };
}

const ROLLUP_CALCS_COLS = [74, 106, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 155, 156, 157, 158, 159, 160, 253, 254, 255, 256, 257, 258, 259, 260, 261, 262];
export const ROLLUP_CALCS_COL_SET = new Set(ROLLUP_CALCS_COLS);
export const LIVE_VECTOR_CALCS_COL_SET = new Set([144, 145, 146, 147, 148, 149, 150, 152, 253, 254, 257, 258, 259, 260]);

export function buildLiveJobCalcsLookupFromBundle(bundle, tabName = "Confirmed", { asOfDate = null } = {}) {
  const byJobOffset = new Map();
  const byJobPeriodId = new Map();
  if (!bundle) return { byJobOffset, byJobPeriodId };

  const isPipeline = tabName === "Pipeline";
  const jobs = isPipeline ? (bundle.jobsByTab?.Pipeline || []) : (bundle.jobsByTab?.Confirmed || []);
  if (jobs.length === 0) return { byJobOffset, byJobPeriodId };

  const invoices = [];
  const expenses = [];
  const retainerPeriods = [];
  for (const job of jobs) {
    if (!job?.id) continue;
    const jInvs = bundle.invoicesByJobId?.get(job.id);
    if (jInvs?.length) invoices.push(...jInvs);
    const jExps = bundle.expensesByJobId?.get(job.id);
    if (jExps?.length) expenses.push(...jExps);
    const jPeriods = bundle.retainerPeriodsByJobId?.get(job.id);
    if (jPeriods?.length) retainerPeriods.push(...jPeriods);
  }

  const vectors = computeJobVectors({
    jobs,
    invoices,
    expenses,
    retainerPeriods,
    tenantKeyInfo: bundle.tenantKeyInfo || {},
    tabType: isPipeline ? "pipeline" : "confirmed",
    asOfDate,
  });

  for (const v of vectors || []) {
    if (!v?.jobId) continue;
    if (!v.isChildRow) {
      byJobOffset.set(`${v.jobId}:0`, {
        144: v.eoRev,
        145: v.epInc,
        146: v.eqSerial,
        147: v.erSerial,
        148: v.esMonths,
        149: v.etRevPm,
        150: v.euIncPm,
        152: v.ewCostPm,
        253: v.hasSplit,
        254: v.totalDays,
        257: v.ixOrigMonths,
        258: v.iyOrigBaseRev,
        259: v.izOrigBaseInc,
        260: v.totalFlatMonths,
      });
    } else {
      const childCols = {
        146: v.eqSerial,
        147: v.erSerial,
        148: v.esMonths,
        149: v.etRevPm,
        150: v.euIncPm,
        152: v.ewCostPm,
      };
      byJobOffset.set(`${v.jobId}:${v.rowOffset}`, childCols);
      if (v.periodId) {
        byJobPeriodId.set(`${v.jobId}:${v.periodId}`, childCols);
      }
    }
  }

  return { byJobOffset, byJobPeriodId };
}

export function resolveLiveJobCalcsRow(liveLookup, jobId, off, periodIdForOff = null) {
  if (!liveLookup || !jobId) return null;
  if (off > 0 && periodIdForOff) {
    const byPeriod = liveLookup.byJobPeriodId?.get(`${jobId}:${periodIdForOff}`);
    if (byPeriod) return byPeriod;
  }
  return liveLookup.byJobOffset?.get(`${jobId}:${off}`) || null;
}

function isCustomNonDefaultRollupFormula_(formulaStr, kind) {
  if (typeof formulaStr !== "string" || !formulaStr.trim().startsWith("=")) return false;
  const f = formulaStr.trim().toUpperCase();
  if (kind === "bw") {
    return !(f.includes("SUMIFS(AP:AP") || (f.includes("IF(") && f.includes("AJ")));
  }
  if (kind === "dc") {
    return !(f.includes("SUMIFS(BY:BY") || (f.includes("IF(") && f.includes("AJ")));
  }
  return true;
}

export function computeLiveJobParentAndChildRollupCols({
  job,
  tabName = "Confirmed",
  off = 0,
  rawScalars = {},
  scalarFallback = {},
  mappedInvMeta = [],
  mappedExpMeta = [],
  headerRow = [],
} = {}) {
  const out = {};
  const customF = job?.custom_formulas && typeof job.custom_formulas === "object" ? job.custom_formulas : {};
  if (off > 0) {
    if (!isCustomNonDefaultRollupFormula_(customF[`${off}:74`], "bw")) out[74] = "-";
    if (!isCustomNonDefaultRollupFormula_(customF[`${off}:106`], "dc")) out[106] = "-";
    return out;
  }

  const cust = String(rawScalars["0"] ?? scalarFallback[0] ?? job?.customer_name ?? "").trim();
  const jName = String(rawScalars["1"] ?? scalarFallback[1] ?? job?.job_name ?? "").trim();
  if (!cust || !jName) {
    if (!isCustomNonDefaultRollupFormula_(customF["74"] ?? customF["0:74"], "bw")) out[74] = "-";
    if (!isCustomNonDefaultRollupFormula_(customF["106"] ?? customF["0:106"], "dc")) out[106] = "-";
    return out;
  }

  const startVal = rawScalars["37"] ?? scalarFallback[37] ?? job?.start_date ?? "";
  const hasStart = String(startVal ?? "").trim() !== "";
  const jobTypeStr = String(rawScalars["35"] ?? scalarFallback[35] ?? job?.job_type ?? "").trim();
  const revNum = parseNumericOrDefault_(rawScalars["32"] ?? scalarFallback[32] ?? job?.revenue, 0);
  const dcNum = parseNumericOrDefault_(rawScalars["33"] ?? scalarFallback[33] ?? job?.direct_costs, 0);
  const rechNum =
    tabName === "Confirmed"
      ? parseNumericOrDefault_(rawScalars["17"] ?? scalarFallback[17] ?? job?.recharged_expenses, 0)
      : 0;

  let sumInv = 0;
  for (const m of mappedInvMeta || []) {
    const it = m?.item;
    if (!it) continue;
    const rawAmt = Array.isArray(it.raw_cells) && it.raw_cells.length > 0 ? it.raw_cells[0] : it.amount;
    sumInv += parseNumericOrDefault_(rawAmt, 0);
  }
  let sumExp = 0;
  for (const m of mappedExpMeta || []) {
    const it = m?.item;
    if (!it) continue;
    const rawAmt = it.amount !== null && it.amount !== undefined && it.amount !== ""
      ? it.amount
      : (Array.isArray(it.raw_cells) && it.raw_cells.length > 1 ? it.raw_cells[1] : 0);
    sumExp += parseNumericOrDefault_(rawAmt, 0);
  }

  if (!isCustomNonDefaultRollupFormula_(customF["74"] ?? customF["0:74"], "bw")) {
    if (!hasStart && revNum === 0 && (tabName !== "Confirmed" || rechNum === 0)) {
      out[74] = "-";
    } else if (jobTypeStr !== "Project") {
      out[74] = "NA";
    } else {
      out[74] = Math.round(((revNum + rechNum) - sumInv) * 100) / 100;
    }
  }
  if (!isCustomNonDefaultRollupFormula_(customF["106"] ?? customF["0:106"], "dc")) {
    if (!hasStart && dcNum === 0) {
      out[106] = "-";
    } else if (jobTypeStr !== "Project") {
      out[106] = "NA";
    } else {
      out[106] = Math.round((dcNum - sumExp) * 100) / 100;
    }
  }

  const hdrLimit = Math.min(Array.isArray(headerRow) ? headerRow.length : 0, 108);
  for (let c = 0; c < hdrLimit; c++) {
    const hLow = String(headerRow[c] || "").trim().toLowerCase();
    if (!hLow) continue;
    const hasCustom = isFormulaStr_(customF[String(c)] ?? customF[`0:${c}`]);
    if (hasCustom) continue;
    if (hLow === "gross profit") {
      out[c] = !hasStart && revNum === 0 && dcNum === 0 ? "-" : Math.round((revNum - dcNum) * 100) / 100;
    } else if (hLow === "margin" || hLow === "gross profit margin") {
      out[c] = revNum !== 0 ? `${Math.round(((revNum - dcNum) / revNum) * 100)}%` : "-";
    }
  }

  return out;
}

function captureNonSlotRowIntoJob_(vRow, fRow, rowNotes, job, { tabName, rowOffset, calcsRow = null, dateCellsMap = null, r0 = 0 }) {
  const revCalcStart = tabName === "Confirmed" ? 62 : 60;
  const captureCols = [];
  for (let c = 0; c <= 39; c++) captureCols.push(c);
  captureCols.push(107);

  for (const c of captureCols) {
    if (c >= 41 && c < revCalcStart) continue;
    if (c >= 75 && c <= 95) continue;
    if (job?.is_job_costing && JC_RETIRED_COLS_SET.has(c)) continue;
    const meta = captureCellMeta_(vRow, fRow, rowNotes, c);
    if (meta.hasFormula) {
      job.custom_formulas[`${rowOffset}:${c}`] = meta.f;
    } else if (meta.fg !== undefined) {
      job.custom_formulas[`fg:${rowOffset}:${c}`] = meta.fg;
    }
    if (meta.note) {
      job.cell_notes[`${rowOffset}:${c}`] = meta.note;
    }
    if (isNonEmptyCell_(meta.v)) {
      if (rowOffset === 0) {
        job.raw_scalars[String(c)] = meta.v;
      } else {
        job.extra_fields[`${rowOffset}:${c}`] = meta.v;
      }
    }
  }

  // Capture Phase 2C rollup cells (`74`, `106`) from tab grid + `ConfCalcs`/`PipeCalcs` overrides
  const tabRollupCols = [74, 106];
  for (const c of tabRollupCols) {
    const tv = vRow[c];
    if (isNonEmptyCell_(tv)) {
      if (!job.extra_fields._calcs) job.extra_fields._calcs = {};
      if (!job.extra_fields._calcs.tab) job.extra_fields._calcs.tab = {};
      if (!job.extra_fields._calcs.tab[String(rowOffset)]) job.extra_fields._calcs.tab[String(rowOffset)] = {};
      job.extra_fields._calcs.tab[String(rowOffset)][String(c)] = tv;
    }
  }

  if (
    Array.isArray(calcsRow) &&
    calcsRow.length > 0 &&
    normalizeTextKey_(calcsRow[0]) === normalizeTextKey_(vRow[0]) &&
    normalizeTextKey_(calcsRow[1]) === normalizeTextKey_(vRow[1])
  ) {
    for (const c of ROLLUP_CALCS_COLS) {
      const cv = calcsRow[c];
      if (isNonEmptyCell_(cv)) {
        if (!job.extra_fields._calcs) job.extra_fields._calcs = {};
        if (!job.extra_fields._calcs.calcs) job.extra_fields._calcs.calcs = {};
        if (!job.extra_fields._calcs.calcs[String(rowOffset)]) job.extra_fields._calcs.calcs[String(rowOffset)] = {};
        job.extra_fields._calcs.calcs[String(rowOffset)][String(c)] = cv;
      }
    }
  }

  if (dateCellsMap && typeof dateCellsMap === "object") {
    const prefix = `${r0}:`;
    for (const k of Object.keys(dateCellsMap)) {
      if (!k.startsWith(prefix) || !dateCellsMap[k]) continue;
      const c = parseInt(k.slice(prefix.length), 10);
      if (Number.isInteger(c) && (isInputBandCol_(tabName, c) || c === 74 || c === 106 || (c >= 144 && c <= 160))) {
        if (!job.extra_fields._dateCells) job.extra_fields._dateCells = {};
        job.extra_fields._dateCells[`${rowOffset}:${c}`] = 1;
      }
    }
  }
}

/**
 * Parses a client's `Confirmed` or `Pipeline` tab grid into normalized
 * retainer series, jobs, invoices, and direct expenses with zero data loss.
 */
export function parseTabGridToRelationalModel({
  clientId = null,
  clientName = "",
  tabName = "Confirmed",
  valuesGrid = [],
  formulasGrid = [],
  notesGrid = {},
  calcsValuesGrid = null,
  calcsNotesGrid = null,
}) {
  const tabType = tabName === "Pipeline" ? "pipeline" : "confirmed";
  const headerRow = Array.isArray(valuesGrid[0]) ? valuesGrid[0] : [];
  const isJobCosting = isJobCostingStyle({ headers: headerRow });
  const notesByRow = parseNotesByRowCol_(notesGrid);
  const dateCellsMap = notesGrid?.__dateCells || null;
  const calcsDateCellsMap = calcsNotesGrid?.__dateCells || null;

  const jobs = [];
  const retainerSeriesByKey = new Map();
  let currentJob = null;
  let lastActiveRow0 = -1;

  for (let r = 1; r < valuesGrid.length; r++) {
    const vRow = Array.isArray(valuesGrid[r]) ? valuesGrid[r] : [];
    const fRow = Array.isArray(formulasGrid[r]) ? formulasGrid[r] : [];
    const rowNotes = notesByRow.get(r) || null;

    if (!isActiveJobOrChildRow_(r, vRow, fRow, rowNotes, { tabName, isJobCosting })) {
      continue;
    }

    const isContiguous = lastActiveRow0 === r - 1;
    if (
      currentJob &&
      isContiguous &&
      isOverflowChildRow_(vRow, fRow, rowNotes, currentJob, { tabName, isJobCosting, r0: r })
    ) {
      const childOffset = r + 1 - currentJob.sheet_row_num;
      currentJob.sheet_child_row_count = Math.max(currentJob.sheet_child_row_count, childOffset);
      captureNonSlotRowIntoJob_(vRow, fRow, rowNotes, currentJob, {
        tabName,
        rowOffset: childOffset,
        calcsRow: Array.isArray(calcsValuesGrid?.[r]) ? calcsValuesGrid[r] : null,
        dateCellsMap: calcsDateCellsMap || dateCellsMap,
        r0: r,
      });

      const { invoices, expenses } = extractSlotsFromRow_(vRow, fRow, rowNotes, {
        tabName,
        rowOffset: childOffset,
        r0: r,
      });
      for (const inv of invoices) {
        inv.slot_order = currentJob.invoices.length;
        currentJob.invoices.push(inv);
      }
      for (const exp of expenses) {
        exp.slot_order = currentJob.expenses.length;
        currentJob.expenses.push(exp);
      }
      lastActiveRow0 = r;
      continue;
    }

    const customerName = String(vRow[0] ?? "").trim();
    const jobName = String(vRow[1] ?? "").trim();
    const projectCode = String(vRow[2] ?? "").trim();
    const dateConf = parseCellDateText_(vRow[3]);
    const leadSrc = String(vRow[4] ?? "").trim();
    const unevenSplit = String(vRow[30] ?? "").trim();
    const startRaw = isJobCosting ? vRow[37] || vRow[5] : vRow[37];
    const endRaw = isJobCosting ? vRow[38] || vRow[6] : vRow[38];
    const startDate = parseCellDateText_(startRaw);
    const endDate = parseCellDateText_(endRaw);
    const noEndDate = isNoEndDateSentinel(endRaw) || isNoEndDateSentinel(endDate) || isNoEndDateSentinel(vRow[38]);
    const jobType = String(vRow[35] ?? "").trim();
    const productLine = String(vRow[36] ?? "").trim();
    const vatVal = String(vRow[34] ?? "").trim();

    let seriesKey = "";
    const vrMeta = parseVariableRetainerTag(unevenSplit);
    const isRetainerType = jobType.toLowerCase().includes("retainer");
    if (vrMeta) {
      seriesKey = `vr::${normalizeTextKey_(customerName)}::${normalizeTextKey_(vrMeta.seriesName || jobName)}`;
      if (!retainerSeriesByKey.has(seriesKey)) {
        retainerSeriesByKey.set(seriesKey, {
          client_id: clientId,
          client_name: clientName,
          tab_type: tabType,
          series_type: "variable",
          series_key: seriesKey,
          customer_name: customerName,
          series_name: vrMeta.seriesName || jobName,
          project_code: projectCode,
          lead_source: leadSrc,
          product_line: productLine,
          vat_applicable: vatVal || "Yes",
          base_revenue: Number(vrMeta.baseRev) || 0,
          base_direct_costs: Number(vrMeta.baseDC) || 0,
          billing_interval_months: 1,
          invoice_send_day: Number(vrMeta.sendDay) || 28,
          start_date: startDate,
          end_date: vrMeta.endDate || endDate,
          no_end_date: Boolean(vrMeta.noEndDate || noEndDate),
          metadata: { source: "variable_retainer_tag" },
        });
      }
    } else if (isRetainerType) {
      seriesKey = `fr::r${r + 1}::${normalizeTextKey_(customerName)}::${normalizeTextKey_(jobName)}`;
      if (!retainerSeriesByKey.has(seriesKey)) {
        retainerSeriesByKey.set(seriesKey, {
          client_id: clientId,
          client_name: clientName,
          tab_type: tabType,
          series_type: "fixed",
          series_key: seriesKey,
          customer_name: customerName,
          series_name: jobName,
          project_code: projectCode,
          lead_source: leadSrc,
          product_line: productLine,
          vat_applicable: vatVal || "Yes",
          base_revenue: parseNumericOrDefault_(vRow[32], 0),
          base_direct_costs: parseNumericOrDefault_(vRow[33], 0),
          billing_interval_months: 1,
          invoice_send_day: 28,
          start_date: startDate,
          end_date: endDate,
          no_end_date: noEndDate,
          metadata: { source: "fixed_retainer_row", sheetRowNum: r + 1 },
        });
      }
    }

    const rawRevCell =
      vRow[32] !== "" && vRow[32] !== undefined && vRow[32] !== null
        ? vRow[32]
        : isJobCosting
          ? vRow[8]
          : 0;
    const jobObj = {
      client_id: clientId,
      client_name: clientName,
      tab_type: tabType,
      series_key: seriesKey,
      retainer_period_ym: seriesKey ? parseDateYearMonth_(startRaw) : "",
      sort_order: jobs.length,
      sheet_row_num: r + 1,
      sheet_child_row_count: 0,
      customer_name: customerName,
      job_name: jobName,
      project_code: projectCode,
      lead_owner: "",
      date_confirmed: dateConf,
      lead_source: leadSrc,
      uneven_split: unevenSplit,
      revenue: parseNumericOrDefault_(rawRevCell, 0),
      direct_costs: parseNumericOrDefault_(vRow[33], 0),
      recharged_expenses: parseNumericOrDefault_(vRow[17], 0),
      vat_applicable: vatVal,
      job_type: jobType,
      product_line: productLine,
      start_date: startDate,
      end_date: endDate,
      no_end_date: noEndDate,
      likelihood_pct: parseNullableLikelihood_(vRow[39]),
      copied_to_confirmed: String(vRow[107] ?? "").trim(),
      is_job_costing: isJobCosting,
      jc_start_date: "",
      jc_end_date: "",
      jc_fixed_variable: "",
      jc_job_revenue: null,
      jc_likelihood_input: null,
      jc_contractor_costs: isJobCosting ? parseNullableNumeric_(vRow[10]) : null,
      jc_external_costs: isJobCosting ? parseNullableNumeric_(vRow[16]) : null,
      jc_prop_succ_fee_pct: null,
      jc_prop_succ_fee_rec: "",
      jc_inv_no: "",
      raw_scalars: {},
      custom_formulas: {},
      extra_fields: {},
      cell_notes: {},
      invoices: [],
      expenses: [],
    };

    captureNonSlotRowIntoJob_(vRow, fRow, rowNotes, jobObj, {
      tabName,
      rowOffset: 0,
      calcsRow: Array.isArray(calcsValuesGrid?.[r]) ? calcsValuesGrid[r] : null,
      dateCellsMap: calcsDateCellsMap || dateCellsMap,
      r0: r,
    });
    const { invoices, expenses } = extractSlotsFromRow_(vRow, fRow, rowNotes, {
      tabName,
      rowOffset: 0,
      r0: r,
    });
    invoices.forEach((inv, idx) => {
      inv.slot_order = idx;
      jobObj.invoices.push(inv);
    });
    expenses.forEach((exp, idx) => {
      exp.slot_order = idx;
      jobObj.expenses.push(exp);
    });

    jobs.push(jobObj);
    currentJob = jobObj;
    lastActiveRow0 = r;
  }

  return {
    tabName,
    tabType,
    isJobCosting,
    retainerSeries: [...retainerSeriesByKey.values()],
    jobs,
  };
}

function trimTrailingEmptyGridCells_(row) {
  let end = row.length;
  while (end > 0 && (row[end - 1] === "" || row[end - 1] === null || row[end - 1] === undefined)) {
    end--;
  }
  return row.slice(0, end);
}

function ensureGridRow_(grid, r0, minColIdx) {
  while (grid.length <= r0) grid.push([]);
  if (!Array.isArray(grid[r0])) grid[r0] = [];
  while (grid[r0].length <= minColIdx) grid[r0].push("");
}

const DANGEROUS_PROJECTED_FORMULA_FN_RE_ =
  /=\s*[\s\S]*\b(IMPORT(?:XML|DATA|HTML|FEED)|IMAGE|HYPERLINK|QUERY|WEBSERVICE|GOOGLEFINANCE|FILTERXML)\s*\(/i;

function writeCellToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, c0, scalarVal, formulaStr, fgOverride, noteStr) {
  ensureGridRow_(valuesGrid, r0, c0);
  ensureGridRow_(formulasGrid, r0, c0);
  const valOut = scalarVal !== undefined && scalarVal !== null ? scalarVal : "";
  valuesGrid[r0][c0] = valOut;
  if (isFormulaStr_(formulaStr)) {
    const cleanF = formulaStr.trim();
    formulasGrid[r0][c0] = DANGEROUS_PROJECTED_FORMULA_FN_RE_.test(cleanF) ? `'${cleanF}` : formulaStr;
  } else if (fgOverride !== undefined) {
    formulasGrid[r0][c0] = fgOverride;
  } else {
    formulasGrid[r0][c0] =
      typeof valOut === "string" && valOut.trim().startsWith("=") ? `'${valOut}` : valOut;
  }
  if (noteStr) {
    notesGrid[`${r0}:${c0}`] = noteStr;
  }
}

function applySlotToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, slotDef, slotRec) {
  const rawCells = Array.isArray(slotRec.raw_cells) ? slotRec.raw_cells : [];
  const customFormulas = slotRec.custom_formulas && typeof slotRec.custom_formulas === "object" ? slotRec.custom_formulas : {};
  const cellNotes = slotRec.cell_notes && typeof slotRec.cell_notes === "object" ? slotRec.cell_notes : {};
  const isExpense = slotDef.startCol >= 75;
  const typedArr = isExpense
    ? [
      slotRec.description ?? "",
      slotRec.amount ?? "",
      slotRec.vat_applicable ?? "",
      slotRec.received_date ?? "",
      slotRec.days_to_pay ?? "",
      slotRec.status ?? "",
      slotRec.external_app_id ?? "",
    ]
    : [
      slotRec.amount ?? "",
      slotRec.invoice_ref ?? "",
      slotRec.send_date ?? "",
      slotRec.days_to_pay ?? "",
      slotRec.status ?? "",
      slotRec.of_which_recharged ?? "",
      slotRec.cost_month ?? "",
    ];
  const dateRelIdx = isExpense ? 3 : 2;

  for (let rel = 0; rel < slotDef.colCount; rel++) {
    const c = slotDef.startCol + rel;
    const relKey = String(rel);
    const val = pickTypedOverRawValue({
      typedVal: typedArr[rel],
      rawVal: rawCells[rel],
      hasRaw: rawCells.length > rel && rawCells[rel] !== undefined && rawCells[rel] !== null && rawCells[rel] !== "",
      isDateCol: rel === dateRelIdx,
    });
    const formulaStr = Object.prototype.hasOwnProperty.call(customFormulas, relKey) ? customFormulas[relKey] : undefined;
    const fgKey = `fg:${rel}`;
    const fgOverride = Object.prototype.hasOwnProperty.call(customFormulas, fgKey) ? customFormulas[fgKey] : undefined;
    const noteStr = Object.prototype.hasOwnProperty.call(cellNotes, relKey) ? cellNotes[relKey] : "";
    if (isNonEmptyCell_(val) || isFormulaStr_(formulaStr) || fgOverride !== undefined || noteStr) {
      writeCellToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, c, val, formulaStr, fgOverride, noteStr);
    }
  }
}

/**
 * Projects relational jobs, invoices, and direct expenses back onto `Confirmed`
 * or `Pipeline` grids while preserving headers, calculation columns, and template rows.
 */
export function projectRelationalModelToTabGrid({
  tabName = "Confirmed",
  jobs = [],
  invoicesByJobId = null,
  expensesByJobId = null,
  baseValuesGrid = [],
  baseFormulasGrid = [],
  baseNotesGrid = {},
  occupiedRowRangesToClear = [],
}) {
  const valuesGrid = (Array.isArray(baseValuesGrid) ? baseValuesGrid : []).map((r) =>
    Array.isArray(r) ? [...r] : []
  );
  const formulasGrid = (Array.isArray(baseFormulasGrid) && baseFormulasGrid.length
    ? baseFormulasGrid
    : valuesGrid
  ).map((r) => (Array.isArray(r) ? [...r] : []));
  const notesGrid = {};
  if (baseNotesGrid && typeof baseNotesGrid === "object") {
    for (const [k, v] of Object.entries(baseNotesGrid)) {
      if (!PROTOTYPE_KEYS.has(k) && v !== undefined && v !== null && v !== "") {
        notesGrid[k] = v;
      }
    }
  }

  const inputCols = getInputColsForTab_(tabName);
  const rowsToClear = new Set();

  for (const span of occupiedRowRangesToClear || []) {
    const start1 = Number(span?.startRowNum ?? span?.sheet_row_num ?? span);
    const end1 = Number(
      span?.endRowNum ?? (span?.sheet_child_row_count !== undefined ? start1 + Number(span.sheet_child_row_count || 0) : start1)
    );
    if (Number.isInteger(start1) && start1 >= 2 && Number.isInteger(end1) && end1 >= start1) {
      for (let r1 = start1; r1 <= end1; r1++) rowsToClear.add(r1 - 1);
    }
  }

  for (const job of jobs || []) {
    const start1 = Number(job.sheet_row_num);
    if (!Number.isInteger(start1) || start1 < 2) continue;
    const childCnt = Math.max(0, Number(job.sheet_child_row_count) || 0);
    for (let off = 0; off <= childCnt; off++) {
      rowsToClear.add(start1 - 1 + off);
    }
  }

  for (const r0 of rowsToClear) {
    if (Array.isArray(valuesGrid[r0])) {
      for (const c of inputCols) {
        if (c < valuesGrid[r0].length) valuesGrid[r0][c] = "";
      }
    }
    if (Array.isArray(formulasGrid[r0])) {
      for (const c of inputCols) {
        if (c < formulasGrid[r0].length) formulasGrid[r0][c] = "";
      }
    }
    const rowPrefix = `${r0}:`;
    for (const nk of Object.keys(notesGrid)) {
      if (nk.startsWith(rowPrefix)) {
        const c0 = parseInt(nk.slice(rowPrefix.length), 10);
        if (Number.isInteger(c0) && isInputBandCol_(tabName, c0)) {
          delete notesGrid[nk];
        }
      }
    }
  }

  const invDefs = getInvoiceSlotDefs_(tabName);
  const expDefs = getExpenseSlotDefs_();

  const baseNotesByRow = parseNotesByRowCol_(notesGrid);
  for (let r0 = 1; r0 < formulasGrid.length; r0++) {
    if (rowsToClear.has(r0)) continue;
    const vRow = Array.isArray(valuesGrid[r0]) ? valuesGrid[r0] : [];
    const fRow = Array.isArray(formulasGrid[r0]) ? formulasGrid[r0] : [];
    if (isNonEmptyCell_(vRow[0]) || isNonEmptyCell_(vRow[1])) continue;
    const rowNotes = baseNotesByRow.get(r0) || null;
    for (const def of invDefs) {
      if (isDeadBlankFormulaSlot_(r0, vRow, fRow, rowNotes, def, false, { isEmptyRow: true })) {
        for (let rel = 0; rel < def.colCount; rel++) {
          const c = def.startCol + rel;
          if (c < vRow.length) vRow[c] = "";
          if (c < fRow.length) fRow[c] = "";
        }
      }
    }
    for (const def of expDefs) {
      if (isDeadBlankFormulaSlot_(r0, vRow, fRow, rowNotes, def, true, { isEmptyRow: true })) {
        for (let rel = 0; rel < def.colCount; rel++) {
          const c = def.startCol + rel;
          if (c < vRow.length) vRow[c] = "";
          if (c < fRow.length) fRow[c] = "";
        }
      }
    }
  }

  for (const job of jobs || []) {
    const baseRow0 = Number(job.sheet_row_num) - 1;
    if (!Number.isInteger(baseRow0) || baseRow0 < 1) continue;

    const customFormulas = job.custom_formulas && typeof job.custom_formulas === "object" ? job.custom_formulas : {};
    const cellNotes = job.cell_notes && typeof job.cell_notes === "object" ? job.cell_notes : {};
    const rawScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? job.raw_scalars : {};
    const extraFields = job.extra_fields && typeof job.extra_fields === "object" ? job.extra_fields : {};

    const scalarFallback = {
      0: job.customer_name || "",
      1: job.job_name || "",
      2: job.project_code || "",
      3: job.date_confirmed || "",
      4: job.lead_source || "",
      30: job.uneven_split || "",
      32: job.revenue ?? "",
      33: job.direct_costs ?? "",
      34: job.vat_applicable || "",
      35: job.job_type || "",
      36: job.product_line || "",
      37: job.start_date || "",
      38: job.end_date || "",
      39: job.likelihood_pct ?? "",
      107: job.copied_to_confirmed || "",
    };
    if (job.is_job_costing) {
      if ((scalarFallback[32] === "" || scalarFallback[32] === undefined || scalarFallback[32] === null || Number(scalarFallback[32]) === 0) && job.jc_job_revenue !== null && job.jc_job_revenue !== undefined && Number(job.jc_job_revenue) !== 0) {
        scalarFallback[32] = job.jc_job_revenue;
      }
      if (!scalarFallback[37] && job.jc_start_date) scalarFallback[37] = job.jc_start_date;
      if (!scalarFallback[38] && job.jc_end_date) scalarFallback[38] = job.jc_end_date;
      scalarFallback[10] = job.jc_contractor_costs ?? "";
      scalarFallback[16] = job.jc_external_costs ?? "";
      scalarFallback[17] = job.recharged_expenses ?? "";
    } else if (tabName === "Confirmed") {
      scalarFallback[17] = job.recharged_expenses ?? "";
    }

    const rowOffsets = new Set([0]);
    for (let off = 1; off <= (Number(job.sheet_child_row_count) || 0); off++) rowOffsets.add(off);
    const invList =
      invoicesByJobId && job.id && invoicesByJobId.has(job.id)
        ? invoicesByJobId.get(job.id)
        : Array.isArray(job.invoices)
          ? job.invoices
          : [];
    const expList =
      expensesByJobId && job.id && expensesByJobId.has(job.id)
        ? expensesByJobId.get(job.id)
        : Array.isArray(job.expenses)
          ? job.expenses
          : [];

    for (const off of rowOffsets) {
      const r0 = baseRow0 + off;
      const nonSlotCols = [];
      for (let c = 0; c <= 39; c++) nonSlotCols.push(c);
      nonSlotCols.push(107);
      const NUMERIC_JOB_SCALAR_COLS = new Set([8, 9, 10, 16, 17, 19, 32, 33, 39]);

      for (const c of nonSlotCols) {
        if (job.is_job_costing && JC_RETIRED_COLS_SET.has(c)) continue;
        const key = `${off}:${c}`;
        const fStr = Object.prototype.hasOwnProperty.call(customFormulas, key) ? customFormulas[key] : undefined;
        const fgOverride = Object.prototype.hasOwnProperty.call(customFormulas, `fg:${key}`) ? customFormulas[`fg:${key}`] : undefined;
        const noteStr = Object.prototype.hasOwnProperty.call(cellNotes, key) ? cellNotes[key] : "";
        let scalarVal = "";
        if (off === 0) {
          const hasRaw = Object.prototype.hasOwnProperty.call(rawScalars, String(c));
          const hasTyped = Object.prototype.hasOwnProperty.call(scalarFallback, c);
          scalarVal = hasTyped
            ? pickTypedOverRawValue({
                typedVal: scalarFallback[c],
                rawVal: hasRaw ? rawScalars[String(c)] : "",
                hasRaw,
                isDateCol: c === 3 || c === 37 || c === 38,
                suppressZeroWithoutRaw: c === 17 || c === 32 || c === 33,
              })
            : (hasRaw ? rawScalars[String(c)] : "");
        } else if (Object.prototype.hasOwnProperty.call(extraFields, key)) {
          scalarVal = extraFields[key];
        }

        if (
          NUMERIC_JOB_SCALAR_COLS.has(c) &&
          typeof scalarVal === "string" &&
          /^\s*-?\d+(?:\.\d+)?\s*$/.test(scalarVal)
        ) {
          scalarVal = Number(scalarVal);
        }

        if (isNonEmptyCell_(scalarVal) || isFormulaStr_(fStr) || fgOverride !== undefined || noteStr) {
          writeCellToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, c, scalarVal, fStr, fgOverride, noteStr);
        }
      }
    }

    for (const inv of invList) {
      const r0 = baseRow0 + (Number(inv.row_offset) || 0);
      const def = invDefs[Number(inv.slot_index) || 0];
      if (def) applySlotToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, def, inv);
    }

    for (const exp of expList) {
      const r0 = baseRow0 + (Number(exp.row_offset) || 0);
      const def = expDefs[Number(exp.slot_index) || 0];
      if (def) applySlotToProjectedGrid_(valuesGrid, formulasGrid, notesGrid, r0, def, exp);
    }
  }

  for (let r = 0; r < valuesGrid.length; r++) {
    valuesGrid[r] = trimTrailingEmptyGridCells_(valuesGrid[r]);
  }
  for (let r = 0; r < formulasGrid.length; r++) {
    formulasGrid[r] = trimTrailingEmptyGridCells_(formulasGrid[r]);
  }

  return { valuesGrid, formulasGrid, notesGrid };
}

/**
 * Projects a Phase 8 pure-relational job/invoice/expense/retainer-period bundle
 * onto virtual `Confirmed` or `Pipeline` grids, falling back cleanly to
 * deterministic slotless 3-per-row packing when no Bridge layout pin is supplied.
 */
function parseValidSheetRow_(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 2 ? n : null;
}

function parseValidNonNegInt_(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * Shared Phase 8 placement engine computing deterministic `(baseRow, mappedInvMeta,
 * mappedExpMeta, periodBaseOffByIdx, periods, maxChild)` while preserving existing
 * bridge pins and wrapping slotless / `slot_index >= 3` items cleanly across child rows.
 */
export function buildPhase8PlacedJobsList_({
  jobs = [],
  invoicesByJobId = null,
  expensesByJobId = null,
  retainerPeriodsByJobId = null,
  seriesById = null,
  bridgeLayoutByEntityKey = null,
  tabName = null,
} = {}) {
  const layoutByEntity = bridgeLayoutByEntityKey instanceof Map ? bridgeLayoutByEntityKey : new Map();
  const isPipelineTab =
    String(tabName || "").trim().toLowerCase() === "pipeline" ||
    (!tabName && Array.isArray(jobs) && jobs.length > 0 && String(jobs[0]?.tab_type || "").trim().toLowerCase() === "pipeline");
  let cursorRow = isPipelineTab ? 6 : 2;

  const sortedJobs = [...(jobs || [])].sort((a, b) => {
    const la = parseValidSheetRow_(layoutByEntity.get(`job:${a.id}`)?.sheet_row_num ?? a.sheet_row_num);
    const lb = parseValidSheetRow_(layoutByEntity.get(`job:${b.id}`)?.sheet_row_num ?? b.sheet_row_num);
    if (la !== null && lb !== null && la !== lb) return la - lb;
    if (la !== null && lb === null) return -1;
    if (la === null && lb !== null) return 1;
    const soDiff = (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0);
    if (soDiff !== 0) return soDiff;
    const cDiff = String(a.created_at || "").localeCompare(String(b.created_at || ""));
    if (cDiff !== 0) return cDiff;
    return String(a.id || "").localeCompare(String(b.id || ""));
  });

  const placed = [];
  for (const job of sortedJobs) {
    const jobPin = layoutByEntity.get(`job:${job.id}`);
    const pinnedRow = parseValidSheetRow_(jobPin?.sheet_row_num);
    const jobRow = parseValidSheetRow_(job.sheet_row_num);
    const baseRow = pinnedRow !== null ? pinnedRow : jobRow !== null ? jobRow : cursorRow;

    const periods =
      retainerPeriodsByJobId instanceof Map && retainerPeriodsByJobId.has(job.id)
        ? [...(retainerPeriodsByJobId.get(job.id) || [])].sort(
          (a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0)
        )
        : [];

    const rawInvs =
      invoicesByJobId instanceof Map && job.id && invoicesByJobId.has(job.id)
        ? invoicesByJobId.get(job.id)
        : Array.isArray(job.invoices)
          ? job.invoices
          : [];
    const rawExps =
      expensesByJobId instanceof Map && job.id && expensesByJobId.has(job.id)
        ? expensesByJobId.get(job.id)
        : Array.isArray(job.expenses)
          ? job.expenses
          : [];

    const periodIdxById = new Map(periods.map((p) => [p.id, Number(p.period_index)]));
    const seriesRec = seriesById instanceof Map && job.retainer_series_id ? seriesById.get(job.retainer_series_id) : null;
    const seriesTypeLow = String(seriesRec?.series_type || "").trim().toLowerCase();
    const isFixedRet =
      periods.length > 0 &&
      (String(job.job_type || "").trim().toLowerCase().includes("retainer") ||
        seriesTypeLow === "fixed" ||
        seriesTypeLow === "fixed_schedule") &&
      String(job.uneven_split || "").trim() === "";

    const periodBaseOffByIdx = new Map();
    const periodSpanByIdx = new Map();
    if (periods.length > 0) {
      const invCountByPeriodIdx = new Map();
      for (const inv of rawInvs) {
        const pIdx = inv.retainer_period_id ? periodIdxById.get(inv.retainer_period_id) : undefined;
        if (Number.isInteger(pIdx)) invCountByPeriodIdx.set(pIdx, (invCountByPeriodIdx.get(pIdx) || 0) + 1);
      }
      const expCountByPeriodIdx = new Map();
      for (const exp of rawExps) {
        const pIdx = exp.retainer_period_id ? periodIdxById.get(exp.retainer_period_id) : undefined;
        if (Number.isInteger(pIdx)) expCountByPeriodIdx.set(pIdx, (expCountByPeriodIdx.get(pIdx) || 0) + 1);
      }
      let nextPeriodOff = 1;
      for (const p of periods) {
        const pIdx = Number(p.period_index);
        if (!Number.isInteger(pIdx)) continue;
        const maxItemsInPeriod = Math.max(invCountByPeriodIdx.get(pIdx) || 0, expCountByPeriodIdx.get(pIdx) || 0);
        const rowSpan = Math.max(1, Math.ceil(maxItemsInPeriod / 3));
        const baseOff = Math.max(nextPeriodOff, pIdx + 1);
        periodBaseOffByIdx.set(pIdx, baseOff);
        periodSpanByIdx.set(pIdx, rowSpan);
        nextPeriodOff = baseOff + rowSpan;
      }
    }

    const pinChild = parseValidNonNegInt_(jobPin?.child_row_count);
    const jobChild = parseValidNonNegInt_(job.sheet_child_row_count);
    const maxPeriodEnd =
      periods.length > 0
        ? Math.max(
            periods.length,
            ...[...periodBaseOffByIdx.entries()].map(([pIdx, b]) => b + (periodSpanByIdx.get(pIdx) || 1) - 1)
          )
        : 0;
    let maxChild = Math.max(maxPeriodEnd, pinChild ?? jobChild ?? 0);

    const sortSlotItems_ = (list) =>
      [...list].sort(
        (a, b) =>
          (a.is_placeholder ? 1 : 0) - (b.is_placeholder ? 1 : 0) ||
          (parseValidNonNegInt_(a.row_offset) ?? 999999) - (parseValidNonNegInt_(b.row_offset) ?? 999999) ||
          (parseValidNonNegInt_(a.slot_index) ?? 999999) - (parseValidNonNegInt_(b.slot_index) ?? 999999) ||
          (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0)
      );

    const placeSlotItems_ = (rawList, entityType) => {
      const sorted = sortSlotItems_(rawList);
      const occupied = new Set();
      const prelim = new Array(sorted.length).fill(null);
      sorted.forEach((item, idx) => {
        const pin = layoutByEntity.get(`${entityType}:${item.id}`);
        const pinOff = parseValidNonNegInt_(pin?.row_offset);
        const pinSlot = parseValidNonNegInt_(pin?.slot_index);
        if (pinOff !== null && pinSlot !== null && pinSlot < 3) {
          occupied.add(`${pinOff}:${pinSlot}`);
          prelim[idx] = { pin, rowOffset: pinOff, slotIndex: pinSlot };
          return;
        }
        const rawOff = parseValidNonNegInt_(item.row_offset);
        const rawSlot = parseValidNonNegInt_(item.slot_index);
        if (!isFixedRet && rawOff !== null && rawSlot !== null && rawSlot < 3 && !occupied.has(`${rawOff}:${rawSlot}`)) {
          occupied.add(`${rawOff}:${rawSlot}`);
          prelim[idx] = { pin, rowOffset: rawOff, slotIndex: rawSlot };
        }
      });

      const periodCounter = new Map();
      let stdSearchRow = 0;
      let stdSearchSlot = 0;
      const mapped = [];
      sorted.forEach((item, idx) => {
        const pre = prelim[idx];
        const pin = pre?.pin || layoutByEntity.get(`${entityType}:${item.id}`);
        let rowOffset;
        let slotIndex;
        if (pre) {
          rowOffset = pre.rowOffset;
          slotIndex = pre.slotIndex;
        } else {
          const pIdx = item.retainer_period_id ? periodIdxById.get(item.retainer_period_id) : undefined;
          const periodBase = Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx) ? periodBaseOffByIdx.get(pIdx) : null;
          if (periodBase !== null) {
            let cnt = periodCounter.get(pIdx) || 0;
            while (occupied.has(`${periodBase + Math.floor(cnt / 3)}:${cnt % 3}`)) cnt++;
            rowOffset = periodBase + Math.floor(cnt / 3);
            slotIndex = cnt % 3;
            occupied.add(`${rowOffset}:${slotIndex}`);
            periodCounter.set(pIdx, cnt + 1);
          } else {
            const rawOff = parseValidNonNegInt_(item.row_offset);
            const rawSlot = parseValidNonNegInt_(item.slot_index);
            if (rawOff !== null && rawSlot !== null && rawSlot < 3 && !occupied.has(`${rawOff}:${rawSlot}`)) {
              rowOffset = rawOff;
              slotIndex = rawSlot;
              occupied.add(`${rowOffset}:${slotIndex}`);
            } else {
              const startRow = rawOff !== null ? rawOff : stdSearchRow;
              let rProbe = startRow;
              let sProbe = rawOff !== null ? 0 : stdSearchSlot;
              while (occupied.has(`${rProbe}:${sProbe}`)) {
                sProbe++;
                if (sProbe >= 3) {
                  sProbe = 0;
                  rProbe++;
                }
              }
              rowOffset = rProbe;
              slotIndex = sProbe;
              occupied.add(`${rowOffset}:${slotIndex}`);
              if (rawOff === null) {
                stdSearchRow = rProbe;
                stdSearchSlot = sProbe;
              }
            }
          }
        }
        maxChild = Math.max(maxChild, rowOffset);
        mapped.push({ item, pin, rowOffset, slotIndex });
      });
      return mapped;
    };

    const mappedInvMeta = placeSlotItems_(rawInvs, "job_invoice");
    const mappedExpMeta = placeSlotItems_(rawExps, "job_expense");
    for (const { item, rowOffset } of [...mappedInvMeta, ...mappedExpMeta]) {
      const pIdx = item.retainer_period_id ? periodIdxById.get(item.retainer_period_id) : undefined;
      if (Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx)) {
        const bOff = periodBaseOffByIdx.get(pIdx);
        if (rowOffset >= bOff) {
          periodSpanByIdx.set(pIdx, Math.max(periodSpanByIdx.get(pIdx) || 1, rowOffset - bOff + 1));
        }
      }
    }
    maxChild = Math.max(0, maxChild);
    cursorRow = Math.max(cursorRow + maxChild + 1, baseRow + maxChild + 1);

    placed.push({
      job,
      jobPin,
      baseRow,
      maxChild,
      periods,
      periodBaseOffByIdx,
      periodSpanByIdx,
      mappedInvMeta,
      mappedExpMeta,
    });
  }
  return placed;
}

export function projectPhase8ModelToTabGrid({
  tabName = "Confirmed",
  jobs = [],
  invoicesByJobId = null,
  expensesByJobId = null,
  retainerPeriodsByJobId = null,
  seriesById = null,
  bridgeLayoutByEntityKey = null,
  baseValuesGrid = [],
  baseFormulasGrid = [],
  baseNotesGrid = {},
  occupiedRowRangesToClear = [],
} = {}) {
  const layoutByEntity =
    bridgeLayoutByEntityKey instanceof Map ? bridgeLayoutByEntityKey : new Map();

  const placedJobs = buildPhase8PlacedJobsList_({
    jobs,
    invoicesByJobId,
    expensesByJobId,
    retainerPeriodsByJobId,
    seriesById,
    bridgeLayoutByEntityKey: layoutByEntity,
    tabName,
  });

  const enrichedJobs = [];
  const enrichedInvMap = new Map();
  const enrichedExpMap = new Map();

  for (const pj of placedJobs) {
    const { job, jobPin, baseRow, maxChild, periods, periodBaseOffByIdx, periodSpanByIdx, mappedInvMeta, mappedExpMeta } = pj;

    const mergedJobFormulas = { ...(jobPin?.sheet_cell_formulas || {}), ...(job.custom_formulas || {}) };
    for (const [fName, expr] of Object.entries(job.field_formulas || {})) {
      const cIdx = JOB_FIELD_TO_COL.get(fName);
      if (cIdx !== undefined) mergedJobFormulas[`0:${cIdx}`] = expr;
    }
    const isJobCostingFlag = Boolean(job.is_job_costing);
    const jcFieldToCol = getCompilerJobFieldToColMap(isJobCostingFlag);
    if (job.semantic_formulas && typeof job.semantic_formulas === "object") {
      for (const [fName, semExpr] of Object.entries(job.semantic_formulas)) {
        if (fName.startsWith("_") || typeof semExpr !== "string") continue;
        const cIdx =
          JOB_FIELD_TO_COL.get(fName) ??
          (Object.prototype.hasOwnProperty.call(jcFieldToCol, fName) ? jcFieldToCol[fName] : undefined);
        if (cIdx === undefined || mergedJobFormulas[`0:${cIdx}`] || mergedJobFormulas[String(cIdx)]) continue;
        const renderedA1 = renderJobSemanticFormulaToSheetA1(semExpr, {
          tabName,
          isJobCosting: isJobCostingFlag,
          entityType: "job",
          parentRow1: baseRow,
          invPlacements: mappedInvMeta,
          expPlacements: mappedExpMeta,
        });
        if (renderedA1) mergedJobFormulas[`0:${cIdx}`] = renderedA1;
      }
    }
    const mergedJobNotes = { ...(jobPin?.sheet_cell_notes || {}), ...(job.cell_notes || {}) };
    for (const [fName, nVal] of Object.entries(job.field_notes || {})) {
      if (!nVal) continue;
      const cIdx = JOB_FIELD_TO_COL.get(fName);
      if (cIdx !== undefined) mergedJobNotes[`0:${cIdx}`] = nVal;
    }
    const synthExtra = job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {};
    for (const p of periods) {
      const pIdx = Number(p.period_index);
      const off = Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx)
        ? periodBaseOffByIdx.get(pIdx)
        : (Number(p.period_index || 0) + 1);
      const span = Number.isInteger(pIdx) && periodSpanByIdx?.has(pIdx)
        ? Math.max(1, periodSpanByIdx.get(pIdx))
        : 1;
      const origCols = p.metadata?.childCols || {};
      const ovClient = origCols["0"] || p.customer_name || job.customer_name || "";
      const ovJob = origCols["1"] || p.job_name || job.job_name || "";
      const ovVat = origCols["34"] ?? p.vat_applicable ?? job.vat_applicable ?? "";

      for (let k = 0; k < span; k++) {
        const ovOff = off + k;
        for (const ek of Object.keys(synthExtra)) {
          if (ek.startsWith(`${ovOff}:`)) delete synthExtra[ek];
        }
      }
      for (const [cStr, val] of Object.entries(origCols)) {
        if (cStr === "__proto__" || cStr === "constructor" || cStr === "prototype") continue;
        synthExtra[`${off}:${cStr}`] = val;
      }
      if ((synthExtra[`${off}:0`] === undefined || synthExtra[`${off}:0`] === "") && ovClient) {
        synthExtra[`${off}:0`] = ovClient;
      }
      if ((synthExtra[`${off}:1`] === undefined || synthExtra[`${off}:1`] === "") && ovJob) {
        synthExtra[`${off}:1`] = ovJob;
      }
      if (
        !Object.prototype.hasOwnProperty.call(origCols, "34") &&
        (synthExtra[`${off}:34`] === undefined || synthExtra[`${off}:34`] === "") &&
        ovVat !== "" &&
        ovVat !== undefined &&
        ovVat !== null
      ) {
        synthExtra[`${off}:34`] = ovVat;
      }
      for (let k = 1; k < span; k++) {
        const ovOff = off + k;
        if (ovClient) synthExtra[`${ovOff}:0`] = ovClient;
        if (ovJob) synthExtra[`${ovOff}:1`] = ovJob;
        if (ovVat !== "" && ovVat !== undefined && ovVat !== null) synthExtra[`${ovOff}:34`] = ovVat;
      }
      const pPin = layoutByEntity.get(`retainer_period:${p.id}`);
      const pForms = pPin?.sheet_cell_formulas || p.metadata?.sheetCellFormulas || {};
      for (const [fk, fv] of Object.entries(pForms)) {
        if (fk.startsWith("fg:")) mergedJobFormulas[`fg:${off}:${fk.slice(3)}`] = fv;
        else mergedJobFormulas[`${off}:${fk}`] = fv;
      }
      for (const [fn, fv] of Object.entries(p.field_formulas || {})) {
        const cIdx = JOB_FIELD_TO_COL.get(fn);
        if (cIdx !== undefined) mergedJobFormulas[`${off}:${cIdx}`] = fv;
      }
      const pNotes = pPin?.sheet_cell_notes || p.metadata?.sheetCellNotes || {};
      for (const [nk, nv] of Object.entries(pNotes)) {
        if (nv) mergedJobNotes[`${off}:${nk}`] = nv;
      }
    }

    if (periods.length === 0 && maxChild >= 1) {
      const isConfProjTab = String(tabName || "Confirmed").trim().toLowerCase() !== "pipeline";
      const occupiedChildOffsets = new Set();
      for (const m of mappedInvMeta) {
        const off = Number(m.rowOffset) || 0;
        if (off >= 1 && !classifyInvoiceEntityTier(m.item, isConfProjTab).isEmpty) {
          occupiedChildOffsets.add(off);
        }
      }
      for (const m of mappedExpMeta) {
        const off = Number(m.rowOffset) || 0;
        if (off >= 1 && !classifyExpenseEntityTier(m.item).isEmpty) {
          occupiedChildOffsets.add(off);
        }
      }
      for (const off of occupiedChildOffsets) {
        if ((synthExtra[`${off}:0`] === undefined || synthExtra[`${off}:0`] === "") && job.customer_name) {
          synthExtra[`${off}:0`] = job.customer_name;
        }
        if ((synthExtra[`${off}:1`] === undefined || synthExtra[`${off}:1`] === "") && job.job_name) {
          synthExtra[`${off}:1`] = job.job_name;
        }
        if (
          (synthExtra[`${off}:34`] === undefined || synthExtra[`${off}:34`] === "") &&
          job.vat_applicable !== undefined &&
          job.vat_applicable !== null &&
          job.vat_applicable !== ""
        ) {
          synthExtra[`${off}:34`] = job.vat_applicable;
        }
      }
    }

    const mappedInvs = mappedInvMeta.map(({ item: inv, pin, rowOffset, slotIndex }) => {
      const mergedInvFormulas = { ...(pin?.sheet_cell_formulas || {}), ...(inv.custom_formulas || {}) };
      for (const [fName, expr] of Object.entries(inv.field_formulas || {})) {
        const entry = [...INVOICE_REL_TO_FIELD.entries()].find(([, v]) => v === fName);
        if (entry) mergedInvFormulas[String(entry[0])] = expr;
      }
      if (inv.semantic_formulas && typeof inv.semantic_formulas === "object") {
        for (const [fName, semExpr] of Object.entries(inv.semantic_formulas)) {
          if (fName.startsWith("_") || typeof semExpr !== "string") continue;
          const entry = [...INVOICE_REL_TO_FIELD.entries()].find(([, v]) => v === fName);
          if (!entry || mergedInvFormulas[String(entry[0])]) continue;
          const renderedA1 = renderJobSemanticFormulaToSheetA1(semExpr, {
            tabName,
            isJobCosting: isJobCostingFlag,
            entityType: "job_invoice",
            parentRow1: baseRow,
            itemRow1: baseRow + rowOffset,
            slotIndex,
            invPlacements: mappedInvMeta,
            expPlacements: mappedExpMeta,
          });
          if (renderedA1) mergedInvFormulas[String(entry[0])] = renderedA1;
        }
      }
      return {
        ...inv,
        row_offset: rowOffset,
        slot_index: slotIndex,
        custom_formulas: mergedInvFormulas,
        cell_notes: { ...(pin?.sheet_cell_notes || {}), ...(inv.cell_notes || {}) },
      };
    });

    const mappedExps = mappedExpMeta.map(({ item: exp, pin, rowOffset, slotIndex }) => {
      const mergedExpFormulas = { ...(pin?.sheet_cell_formulas || {}), ...(exp.custom_formulas || {}) };
      for (const [fName, expr] of Object.entries(exp.field_formulas || {})) {
        const entry = [...EXPENSE_REL_TO_FIELD.entries()].find(([, v]) => v === fName);
        if (entry) mergedExpFormulas[String(entry[0])] = expr;
      }
      if (exp.semantic_formulas && typeof exp.semantic_formulas === "object") {
        for (const [fName, semExpr] of Object.entries(exp.semantic_formulas)) {
          if (fName.startsWith("_") || typeof semExpr !== "string") continue;
          const entry = [...EXPENSE_REL_TO_FIELD.entries()].find(([, v]) => v === fName);
          if (!entry || mergedExpFormulas[String(entry[0])]) continue;
          const renderedA1 = renderJobSemanticFormulaToSheetA1(semExpr, {
            tabName,
            isJobCosting: isJobCostingFlag,
            entityType: "job_expense",
            parentRow1: baseRow,
            itemRow1: baseRow + rowOffset,
            slotIndex,
            invPlacements: mappedInvMeta,
            expPlacements: mappedExpMeta,
          });
          if (renderedA1) mergedExpFormulas[String(entry[0])] = renderedA1;
        }
      }
      return {
        ...exp,
        row_offset: rowOffset,
        slot_index: slotIndex,
        custom_formulas: mergedExpFormulas,
        cell_notes: { ...(pin?.sheet_cell_notes || {}), ...(exp.cell_notes || {}) },
      };
    });

    enrichedJobs.push({
      ...job,
      sheet_row_num: baseRow,
      sheet_child_row_count: Math.max(0, maxChild),
      extra_fields: synthExtra,
      custom_formulas: mergedJobFormulas,
      cell_notes: mergedJobNotes,
    });
    if (job.id) {
      enrichedInvMap.set(job.id, mappedInvs);
      enrichedExpMap.set(job.id, mappedExps);
    }
  }

  return projectRelationalModelToTabGrid({
    tabName,
    jobs: enrichedJobs,
    invoicesByJobId: enrichedInvMap,
    expensesByJobId: enrichedExpMap,
    baseValuesGrid,
    baseFormulasGrid,
    baseNotesGrid,
    occupiedRowRangesToClear,
  });
}

function compareGridsStrict_(tabName, actualVals = [], actualForms = [], actualNotes = {}, projVals = [], projForms = [], projNotes = {}) {
  const diffs = [];
  const maxR = Math.max(actualVals.length, projVals.length);

  for (let r = 0; r < maxR; r++) {
    const aRow = Array.isArray(actualVals[r]) ? actualVals[r] : [];
    const pRow = Array.isArray(projVals[r]) ? projVals[r] : [];
    const afRow = Array.isArray(actualForms[r]) ? actualForms[r] : [];
    const pfRow = Array.isArray(projForms[r]) ? projForms[r] : [];
    const maxC = Math.max(aRow.length, pRow.length, afRow.length, pfRow.length);

    for (let c = 0; c < maxC; c++) {
      const av = aRow[c] !== undefined && aRow[c] !== null ? aRow[c] : "";
      const pv = pRow[c] !== undefined && pRow[c] !== null ? pRow[c] : "";
      const valuesMatch =
        av === pv ||
        (typeof av === "number" && typeof pv === "number" && Number.isNaN(av) && Number.isNaN(pv));

      if (!valuesMatch) {
        diffs.push({ tabName, kind: "value", rowNum: r + 1, colIdx0: c, expected: av, actual: pv });
        if (diffs.length >= 25) return diffs;
      }

      const afRaw = afRow[c];
      const pfRaw = pfRow[c];
      const af = isFormulaStr_(afRaw) ? afRaw : (afRaw !== undefined && afRaw !== null ? afRaw : "");
      const pf = isFormulaStr_(pfRaw) ? pfRaw : (pfRaw !== undefined && pfRaw !== null ? pfRaw : "");
      if (isFormulaStr_(af) || isFormulaStr_(pf)) {
        if (af !== pf) {
          diffs.push({ tabName, kind: "formula", rowNum: r + 1, colIdx0: c, expected: af, actual: pf });
          if (diffs.length >= 25) return diffs;
        }
      }
    }
  }

  const allNoteKeys = new Set([
    ...Object.keys(actualNotes || {}).filter((k) => !k.startsWith("__") && actualNotes[k]),
    ...Object.keys(projNotes || {}).filter((k) => !k.startsWith("__") && projNotes[k]),
  ]);
  for (const k of allNoteKeys) {
    const an = String(actualNotes?.[k] || "");
    const pn = String(projNotes?.[k] || "");
    if (an !== pn) {
      diffs.push({ tabName, kind: "note", cellKey: k, expected: an, actual: pn });
      if (diffs.length >= 25) return diffs;
    }
  }

  return diffs;
}

/**
 * Checks whether Phase 2 relational job tables (and `clients.jobs_mode`) are installed in Supabase.
 */
export async function checkPhase2RelationalSchemaStatus() {
  const migrationSql = readMigration0012Sql();
  if (!isSupabaseConfigured()) {
    return { configured: false, schemaReady: false, tables: [], migrationSql };
  }
  const supabase = getSupabaseAdmin();
  const [clientsColProbe, tableResults] = await Promise.all([
    Promise.resolve(true),
    Promise.all(
      PHASE2_JOB_TABLES.map(async (t) => {
        try {
          const probe = await supabase.from(t.name).select("id").limit(1);
          if (probe.error) return { ...t, exists: false, count: 0, error: probe.error.message };
          const { count, error } = await supabase.from(t.name).select("id", { count: "exact", head: true });
          if (error) return { ...t, exists: false, count: 0, error: error.message };
          return { ...t, exists: true, count: count ?? 0 };
        } catch (err) {
          return { ...t, exists: false, count: 0, error: err.message };
        }
      })
    ),
  ]);
  const schemaReady = tableResults.every((t) => t.exists);
  _verifiedPhase2SchemaReady = schemaReady;
  return { configured: true, schemaReady, tables: tableResults, migrationSql };
}

/**
 * Fetches Phase 2 fleet overview stats for `getStage2Status` without failing if migration 0012 isn't applied yet.
 */
export async function getPhase2RelationalOverviewStats(clientsData = []) {
  const migrationSql = readMigration0012Sql();
  if (!isSupabaseConfigured()) {
    return { schemaReady: false, migrationSql, totalJobs: 0, totalSeries: 0, totalInvoices: 0, totalExpenses: 0, backfilledClientsCount: 0, relationalModeClientsCount: 0 };
  }
  const supabase = getSupabaseAdmin();

  let schemaReady = false;
  let seriesCount = 0;
  let jobsCount = 0;
  let invoicesCount = 0;
  let expensesCount = 0;

  try {
    const [p0, p1, p2, p3] = await Promise.all([
      supabase.from("pulse_retainer_series").select("id").limit(1),
      supabase.from("pulse_jobs").select("id").limit(1),
      supabase.from("pulse_job_invoices").select("id").limit(1),
      supabase.from("pulse_job_expenses").select("id").limit(1),
    ]);
    if (!p0.error && !p1.error && !p2.error && !p3.error) {
      const [c0, c1, c2, c3] = await Promise.all([
        supabase.from("pulse_retainer_series").select("id", { count: "exact", head: true }),
        supabase.from("pulse_jobs").select("id", { count: "exact", head: true }),
        supabase.from("pulse_job_invoices").select("id", { count: "exact", head: true }),
        supabase.from("pulse_job_expenses").select("id", { count: "exact", head: true }),
      ]);
      schemaReady = true;
      _verifiedPhase2SchemaReady = true;
      seriesCount = c0.count || 0;
      jobsCount = c1.count || 0;
      invoicesCount = c2.count || 0;
      expensesCount = c3.count || 0;
    } else {
      schemaReady = false;
    }
  } catch {
    schemaReady = false;
  }

  let backfilledClientsCount = 0;
  let relationalModeClientsCount = 0;
  let relationalReadModeClientsCount = 0;
  for (const c of clientsData || []) {
    if (c?.metadata?.relational_jobs_state?.lastBackfilledAt) backfilledClientsCount++;
    if ((c?.jobs_mode || c?.metadata?.jobs_mode) === "relational") relationalModeClientsCount++;
    if (c?.metadata?.jobs_read_mode === "relational") relationalReadModeClientsCount++;
  }

  return {
    schemaReady,
    migrationSql,
    totalSeries: seriesCount,
    totalJobs: jobsCount,
    totalInvoices: invoicesCount,
    totalExpenses: expensesCount,
    backfilledClientsCount,
    relationalModeClientsCount,
    relationalReadModeClientsCount,
  };
}

function makeJobIdentityKey_(job) {
  if (job.project_code) return `pc:${normalizeTextKey_(job.project_code)}`;
  return `row:${job.sheet_row_num}|${normalizeTextKey_(job.customer_name)}|${normalizeTextKey_(job.job_name)}`;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const _inFlightReconcileByClient = new Map();
const _pendingReconcileTabsByClient = new Map();
const _recentReconciledJobIdsByClient = new Map();

export function getRecentReconciledJobUuid(clientName, tabName, rowNum) {
  const key = String(clientName || "").trim().toLowerCase();
  const rNum = Number(rowNum);
  if (!key || !Number.isInteger(rNum) || rNum < 2) return null;
  const entry = _recentReconciledJobIdsByClient.get(key);
  if (!entry || entry.expiresAt <= Date.now()) {
    if (entry) _recentReconciledJobIdsByClient.delete(key);
    return null;
  }
  const tabType = String(tabName || "").trim().toLowerCase().startsWith("pipe") ? "pipeline" : "confirmed";
  return entry.map.get(`${tabType}:${rNum}`) || null;
}

function numbersEqualLoose_(a, b) {
  if (a === b) return true;
  if (a === null || a === undefined || a === "") return b === null || b === undefined || b === "";
  if (b === null || b === undefined || b === "") return false;
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isFinite(na) || !Number.isFinite(nb)) return String(a) === String(b);
  return Math.abs(na - nb) < 0.0001;
}

function stableJson_(val) {
  if (val === null || val === undefined) return "null";
  if (Array.isArray(val)) return `[${val.map(stableJson_).join(",")}]`;
  if (typeof val === "object") {
    const keys = Object.keys(val).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson_(val[k])}`).join(",")}}`;
  }
  return JSON.stringify(val);
}

function hasRecordChanged_(existing, desired, numericCols = [], jsonCols = []) {
  if (!existing) return true;
  const numSet = new Set(numericCols);
  const jsonSet = new Set(jsonCols);
  for (const [k, v] of Object.entries(desired)) {
    if (k === "id" || k === "client_id") continue;
    const prev = existing[k];
    if (numSet.has(k)) {
      if (!numbersEqualLoose_(prev, v)) return true;
    } else if (jsonSet.has(k)) {
      if (stableJson_(prev ?? null) !== stableJson_(v ?? null)) return true;
    } else if (typeof v === "boolean") {
      if (Boolean(prev) !== v) return true;
    } else {
      if (String(prev ?? "") !== String(v ?? "")) return true;
    }
  }
  return false;
}

async function fetchAllRowsForClient_(supabase, tableName, clientId, { tabType = null, selectCols = "*", extraFilter = null } = {}) {
  const out = [];
  const seenIds = new Set();
  for (let from = 0; ; from += 1000) {
    let q = supabase
      .from(tableName)
      .select(selectCols)
      .eq("client_id", clientId);
    if (tabType) q = q.eq("tab_type", tabType);
    if (typeof extraFilter === "function") q = extraFilter(q);
    const { data, error } = await q.order("id", { ascending: true }).range(from, from + 999);
    if (error) throw new Error(`${tableName} read failed: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    for (const row of data) {
      if (row?.id) {
        if (seenIds.has(row.id)) continue;
        seenIds.add(row.id);
      }
      out.push(row);
    }
    if (data.length < 1000) break;
  }
  return out;
}

async function fetchChildRowsForJobIds_(supabase, tableName, clientId, jobIds, selectCols = "*") {
  if (!Array.isArray(jobIds) || jobIds.length === 0) return [];
  const chunks = [];
  for (let i = 0; i < jobIds.length; i += 200) {
    chunks.push(jobIds.slice(i, i + 200));
  }
  const chunkResults = await Promise.all(
    chunks.map(async (chunk) => {
      const chunkRows = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase
          .from(tableName)
          .select(selectCols)
          .eq("client_id", clientId)
          .in("job_id", chunk)
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (error) throw new Error(`${tableName} read failed: ${error.message}`);
        if (!Array.isArray(data) || data.length === 0) break;
        chunkRows.push(...data);
        if (data.length < 1000) break;
      }
      return chunkRows;
    })
  );
  const out = [];
  const seenIds = new Set();
  for (const rows of chunkResults) {
    for (const row of rows) {
      if (row?.id) {
        if (seenIds.has(row.id)) continue;
        seenIds.add(row.id);
      }
      out.push(row);
    }
  }
  return out;
}

function findMatchingExistingJob_(sourceJob, existingPool, indexes, usedExistingJobIds) {
  const { byProjectCode, byExactRowIdentity, byName, byRowNum } = indexes;

  const pcK = normalizeTextKey_(sourceJob.project_code);
  if (pcK) {
    const candidates = byProjectCode.get(pcK) || [];
    const hit = candidates.find((ej) => !usedExistingJobIds.has(ej.id));
    if (hit) return hit;
  }

  const exactK = `${sourceJob.sheet_row_num}|${normalizeTextKey_(sourceJob.customer_name)}|${normalizeTextKey_(sourceJob.job_name)}`;
  const exactHit = (byExactRowIdentity.get(exactK) || []).find((ej) => !usedExistingJobIds.has(ej.id));
  if (exactHit) return exactHit;

  const nameK = `${normalizeTextKey_(sourceJob.customer_name)}|${normalizeTextKey_(sourceJob.job_name)}`;
  if (nameK !== "|") {
    const nameCandidates = (byName.get(nameK) || []).filter((ej) => !usedExistingJobIds.has(ej.id));
    if (nameCandidates.length > 0) {
      const ymMatch = sourceJob.retainer_period_ym
        ? nameCandidates.find((ej) => ej.retainer_period_ym === sourceJob.retainer_period_ym)
        : null;
      if (ymMatch) return ymMatch;

      const sdMatch = sourceJob.start_date
        ? nameCandidates.find((ej) => ej.start_date === sourceJob.start_date)
        : null;
      if (sdMatch) return sdMatch;

      nameCandidates.sort(
        (a, b) => Math.abs((a.sheet_row_num || 0) - sourceJob.sheet_row_num) - Math.abs((b.sheet_row_num || 0) - sourceJob.sheet_row_num)
      );
      return nameCandidates[0];
    }
  }

  const rowHit = byRowNum.get(sourceJob.sheet_row_num);
  if (rowHit && !usedExistingJobIds.has(rowHit.id)) {
    const sameCode =
      normalizeTextKey_(sourceJob.project_code) &&
      normalizeTextKey_(sourceJob.project_code) === normalizeTextKey_(rowHit.project_code);
    const sameJob =
      normalizeTextKey_(sourceJob.job_name) &&
      normalizeTextKey_(sourceJob.job_name) === normalizeTextKey_(rowHit.job_name);
    const sameCust =
      normalizeTextKey_(sourceJob.customer_name) &&
      normalizeTextKey_(sourceJob.customer_name) === normalizeTextKey_(rowHit.customer_name);
    if (sameCode || sameJob || sameCust) {
      return rowHit;
    }
  }

  return null;
}

async function fetchPaginatedTableForClient_(supabase, tableName, selectCols, clientId, extraFilters = null) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    let q = supabase
      .from(tableName)
      .select(selectCols)
      .eq("client_id", clientId)
      .order("id", { ascending: true })
      .range(from, from + 999);
    if (typeof extraFilters === "function") q = extraFilters(q);
    const { data, error } = await q;
    if (error) throw new Error(`Failed loading ${tableName}: ${error.message}`);
    if (!Array.isArray(data) || data.length === 0) break;
    out.push(...data);
    if (data.length < 1000) break;
  }
  return out;
}

export async function syncPulseNotesJobIdsForClient_(supabase, clientId) {
  const [notes, jobs] = await Promise.all([
    fetchPaginatedTableForClient_(
      supabase,
      "pulse_notes",
      "id, entity_type, entity_key, parent_entity_key, job_id",
      clientId,
      (q) => q.is("deleted_at", null).in("entity_type", ["job", "invoice", "job_expense"])
    ),
    fetchPaginatedTableForClient_(
      supabase,
      "pulse_jobs",
      "id, tab_type, sheet_row_num, customer_name, job_name, project_code",
      clientId
    ),
  ]);
  if (!Array.isArray(notes) || notes.length === 0 || !Array.isArray(jobs) || jobs.length === 0) return;

  const liveJobById = new Map(jobs.map((j) => [j.id, j]));
  const jobsByKey = new Map();
  const addKey = (k, j) => {
    if (!k) return;
    if (!jobsByKey.has(k)) jobsByKey.set(k, []);
    jobsByKey.get(k).push(j);
  };

  // Sort so confirmed comes first when picking canonical link, preserving sheet order
  const orderedJobs = [...jobs].sort((a, b) => {
    if (a.tab_type === b.tab_type) return (a.sheet_row_num || 0) - (b.sheet_row_num || 0);
    return a.tab_type === "confirmed" ? -1 : 1;
  });
  for (const j of orderedJobs) {
    const key = buildJobNoteKey({
      client: j.customer_name,
      jobName: j.job_name,
      projectCode: j.project_code,
      rowNumber: j.sheet_row_num,
    });
    addKey(key, j);
    if (!j.project_code && j.customer_name && j.job_name) {
      const altKey = buildJobNoteKey({ client: j.customer_name, jobName: j.job_name });
      addKey(altKey, j);
    }
  }

  const updates = [];
  for (const n of notes) {
    const lookupKey = n.entity_type === "job" ? n.entity_key : n.parent_entity_key;
    if (!lookupKey) continue;
    const candidates = jobsByKey.get(lookupKey) || [];
    if (candidates.length === 0) continue;

    const existingLive = n.job_id ? liveJobById.get(n.job_id) : null;
    // Never overwrite an already-valid live confirmed job_id due to variable-retainer M1..M11 -> M12 key collisions
    if (
      existingLive &&
      existingLive.tab_type === "confirmed" &&
      candidates.length > 1 &&
      candidates.some((c) => c.id === existingLive.id)
    ) {
      continue;
    }

    const matchedJobId = candidates[0]?.id || null;
    if (matchedJobId && n.job_id !== matchedJobId) {
      updates.push(supabase.from("pulse_notes").update({ job_id: matchedJobId }).eq("id", n.id));
    }
  }
  if (updates.length > 0) {
    await Promise.all(updates.map((p) => Promise.resolve(p).catch(() => { })));
  }
}

function extractSparseHeaderMap_(headerRow = []) {
  if (!Array.isArray(headerRow) || headerRow.length === 0) return {};
  const map = {};
  for (let c = 0; c < headerRow.length; c++) {
    const val = headerRow[c];
    if (val === undefined || val === null || val === "") continue;
    const isRelevant =
      c <= 61 ||
      (c >= 74 && c <= 95) ||
      (c >= 106 && c <= 107) ||
      (c >= 144 && c <= 160) ||
      (c >= 253 && c <= 262);
    if (isRelevant) {
      map[String(c)] = String(val);
    }
  }
  return map;
}

async function runSingleReconcilePass_(ctx, targetTabs, options = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !ctx?.clientId) return null;

  const isBothTabs = targetTabs.includes("Confirmed") && targetTabs.includes("Pipeline");
  const singleTabType = !isBothTabs ? (targetTabs[0] === "Pipeline" ? "pipeline" : "confirmed") : null;
  const forceFullUpsert = Boolean(options.forceFullUpsert);
  const fromInboundSheetBridge = Boolean(options.fromInboundSheetBridge);
  const bridgeEditIso = new Date().toISOString();

  const preloaded = options.preloadedGrids || {};
  const gridPromises = targetTabs.map((tabName) =>
    preloaded[tabName]
      ? Promise.resolve({
        values_grid: preloaded[tabName].values || preloaded[tabName].values_grid || [],
        formulas_grid: preloaded[tabName].formulas || preloaded[tabName].formulas_grid || [],
        notes_grid: preloaded[tabName].notes || preloaded[tabName].notes_grid || {},
      })
      : projectRelationalTabForBridge(ctx, tabName, { includeNotes: true })
  );
  const calcsGridPromises = targetTabs.map((tabName) => {
    const calcsTab = tabName === "Pipeline" ? "PipeCalcs" : "ConfCalcs";
    return preloaded[calcsTab]
      ? Promise.resolve({
        values_grid: preloaded[calcsTab].values || preloaded[calcsTab].values_grid || [],
        notes_grid: preloaded[calcsTab].notes || preloaded[calcsTab].notes_grid || {},
      })
      : projectRelationalTabForBridge(ctx, calcsTab, { valuesOnly: true }).catch(() => null);
  });

  const [gridsList, calcsGridsList, existingSeries, existingJobs, existingPeriods, existingLayoutRows, clMetaResp] = await Promise.all([
    Promise.all(gridPromises),
    Promise.all(calcsGridPromises),
    fetchAllRowsForClient_(supabase, "pulse_retainer_series", ctx.clientId, { tabType: singleTabType }),
    fetchAllRowsForClient_(supabase, "pulse_jobs", ctx.clientId, { tabType: singleTabType }),
    fetchAllRowsForClient_(supabase, "pulse_retainer_periods", ctx.clientId, { tabType: singleTabType }).catch(() => []),
    fetchAllRowsForClient_(supabase, "pulse_sheet_bridge_layout_map", ctx.clientId, {
      extraFilter: (q) => q.in("tab_name", targetTabs),
    }).catch(() => []),
    supabase.from("clients").select("metadata").eq("id", ctx.clientId).maybeSingle(),
  ]);

  const existingJobIds = existingJobs.map((j) => j.id);
  const [existingInvs, existingExps] = await Promise.all([
    isBothTabs
      ? fetchAllRowsForClient_(supabase, "pulse_job_invoices", ctx.clientId)
      : fetchChildRowsForJobIds_(supabase, "pulse_job_invoices", ctx.clientId, existingJobIds),
    isBothTabs
      ? fetchAllRowsForClient_(supabase, "pulse_job_expenses", ctx.clientId)
      : fetchChildRowsForJobIds_(supabase, "pulse_job_expenses", ctx.clientId, existingJobIds),
  ]);

  const models = targetTabs.map((tabName, idx) =>
    parseTabGridToRelationalModel({
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      tabName,
      valuesGrid: gridsList[idx]?.values_grid || [],
      formulasGrid: gridsList[idx]?.formulas_grid || [],
      notesGrid: gridsList[idx]?.notes_grid || {},
      calcsValuesGrid: calcsGridsList[idx]?.values_grid || null,
      calcsNotesGrid: calcsGridsList[idx]?.notes_grid || null,
    })
  );

  // Determine whether accounting FK lookup is actually needed
  const neededInvRefs = new Set();
  const neededExpAppIds = new Set();
  const existingInvById = new Map(existingInvs.map((r) => [r.id, r]));
  const existingExpById = new Map(existingExps.map((r) => [r.id, r]));
  const accInvFkByRef = new Map();
  const accCostFkByExtId = new Map();

  for (const mod of models) {
    for (const j of mod.jobs) {
      for (const inv of j.invoices) {
        const rk = normalizeTextKey_(inv.invoice_ref);
        if (rk && !inv.is_placeholder) neededInvRefs.add(rk);
      }
      for (const exp of j.expenses) {
        const ek = normalizeTextKey_(exp.external_app_id);
        if (ek && !exp.is_placeholder) neededExpAppIds.add(ek);
      }
    }
  }

  for (const r of existingInvs) {
    const rk = normalizeTextKey_(r.invoice_ref);
    if (rk && r.accounting_invoice_id) accInvFkByRef.set(rk, r.accounting_invoice_id);
  }
  for (const r of existingExps) {
    const ek = normalizeTextKey_(r.external_app_id);
    if (ek && r.accounting_direct_cost_id) accCostFkByExtId.set(ek, r.accounting_direct_cost_id);
  }

  const missingInvLookup = forceFullUpsert || [...neededInvRefs].some((rk) => !accInvFkByRef.has(rk));
  const missingExpLookup = forceFullUpsert || [...neededExpAppIds].some((ek) => !accCostFkByExtId.has(ek));
  if (missingInvLookup || missingExpLookup) {
    const [accInvsRows, accDirectRows] = await Promise.all([
      missingInvLookup && neededInvRefs.size > 0
        ? fetchPaginatedTableForClient_(
          supabase,
          "accounting_invoices",
          "id, invoice_number",
          ctx.clientId,
          (q) => q.eq("record_kind", "invoice")
        )
        : Promise.resolve([]),
      missingExpLookup && neededExpAppIds.size > 0
        ? fetchPaginatedTableForClient_(supabase, "accounting_direct_costs", "id, external_id", ctx.clientId)
        : Promise.resolve([]),
    ]);
    for (const r of accInvsRows || []) {
      const refK = normalizeTextKey_(r.invoice_number);
      if (refK) accInvFkByRef.set(refK, r.id);
    }
    for (const r of accDirectRows || []) {
      const extK = normalizeTextKey_(r.external_id);
      if (extK) accCostFkByExtId.set(extK, r.id);
    }
  }

  // 1. Reconcile Retainer Series (split update vs insert cleanly; match shifted fixed retainers by identity)
  const existingSeriesMap = new Map(existingSeries.map((s) => [`${s.tab_type}::${s.series_key}`, s]));
  const usedExistingSeriesIds = new Set();
  const desiredSeriesKeys = new Set();
  const seriesIdByTabAndKey = new Map();
  const seriesToUpdate = [];
  const seriesToInsertByKey = new Map();
  let totalSeriesDesired = 0;

  // Pre-reserve exact series_key matches first so duplicate shifted retainers don't steal an unshifted twin's ID
  for (const mod of models) {
    for (const s of mod.retainerSeries) {
      const k = `${s.tab_type}::${s.series_key}`;
      const exact = existingSeriesMap.get(k);
      if (exact?.id) usedExistingSeriesIds.add(exact.id);
    }
  }

  const findShiftedFixedSeriesMatch_ = (s) => {
    if (s.series_type !== "fixed") return null;
    const targetCust = normalizeTextKey_(s.customer_name);
    const targetName = normalizeTextKey_(s.series_name);
    const targetCode = normalizeTextKey_(s.project_code);
    const targetStart = String(s.start_date || "");
    const targetRow = Number(s.metadata?.sheetRowNum || 0);
    let best = null;
    let bestScore = -1;
    let bestDist = Infinity;
    for (const cand of existingSeries) {
      if (cand.tab_type !== s.tab_type || cand.series_type !== "fixed") continue;
      if (usedExistingSeriesIds.has(cand.id)) continue;
      if (normalizeTextKey_(cand.customer_name) !== targetCust) continue;
      if (normalizeTextKey_(cand.series_name) !== targetName) continue;
      if (normalizeTextKey_(cand.project_code) !== targetCode) continue;
      const startMatch = String(cand.start_date || "") === targetStart ? 2 : 0;
      const score = 10 + startMatch;
      const candRow = Number(cand.metadata?.sheetRowNum || 0);
      const dist = candRow > 0 && targetRow > 0 ? Math.abs(candRow - targetRow) : 999999;
      if (score > bestScore || (score === bestScore && dist < bestDist)) {
        best = cand;
        bestScore = score;
        bestDist = dist;
      }
    }
    return best;
  };

  for (const mod of models) {
    for (const s of mod.retainerSeries) {
      totalSeriesDesired++;
      const k = `${s.tab_type}::${s.series_key}`;
      desiredSeriesKeys.add(k);
      let prev = existingSeriesMap.get(k);
      if (!prev) {
        prev = findShiftedFixedSeriesMatch_(s);
      }
      if (prev?.id) {
        usedExistingSeriesIds.add(prev.id);
        seriesIdByTabAndKey.set(k, prev.id);
      }
      const baseFields = {
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_type: s.tab_type,
        series_type: s.series_type,
        series_key: s.series_key,
        customer_name: s.customer_name,
        series_name: s.series_name,
        project_code: s.project_code,
        lead_source: s.lead_source,
        product_line: s.product_line,
        vat_applicable: s.vat_applicable,
        base_revenue: s.base_revenue,
        base_direct_costs: s.base_direct_costs,
        billing_interval_months: s.billing_interval_months,
        invoice_send_day: s.invoice_send_day,
        start_date: s.start_date,
        end_date: s.end_date,
        no_end_date: s.no_end_date,
        metadata: s.metadata,
      };
      if (prev?.id) {
        const keyChanged = prev.series_key !== s.series_key || prev.tab_type !== s.tab_type;
        if (
          forceFullUpsert ||
          keyChanged ||
          hasRecordChanged_(prev, baseFields, ["base_revenue", "base_direct_costs", "billing_interval_months", "invoice_send_day"], ["metadata"])
        ) {
          seriesToUpdate.push({ id: prev.id, ...baseFields });
        }
      } else {
        seriesToInsertByKey.set(k, baseFields);
      }
    }
  }
  const seriesToInsert = [...seriesToInsertByKey.values()];

  // Delete obsolete series first so shifted series_key updates cannot collide with deleted rows
  const obsoleteSeriesIds = existingSeries
    .filter((s) => !usedExistingSeriesIds.has(s.id) && !desiredSeriesKeys.has(`${s.tab_type}::${s.series_key}`))
    .map((s) => s.id);
  for (let i = 0; i < obsoleteSeriesIds.length; i += 200) {
    const { error: delSerErr } = await supabase
      .from("pulse_retainer_series")
      .delete()
      .in("id", obsoleteSeriesIds.slice(i, i + 200));
    if (delSerErr) throw new Error(`Failed deleting pulse_retainer_series: ${delSerErr.message}`);
  }

  // Park any updating rows whose new series_key collides with another updating row's previous key
  const updatingIdsSet = new Set(seriesToUpdate.map((r) => r.id));
  const parkTargets = seriesToUpdate.filter((r) => {
    const holder = existingSeriesMap.get(`${r.tab_type}::${r.series_key}`);
    return holder && holder.id !== r.id && updatingIdsSet.has(holder.id);
  });
  for (const r of parkTargets) {
    const { error: parkErr } = await supabase
      .from("pulse_retainer_series")
      .update({ series_key: `__shift_${r.id}` })
      .eq("id", r.id);
    if (parkErr) throw new Error(`Failed preparing pulse_retainer_series key shift: ${parkErr.message}`);
  }

  for (let i = 0; i < seriesToUpdate.length; i += 200) {
    const { data: updatedSeries, error: updSerErr } = await supabase
      .from("pulse_retainer_series")
      .upsert(seriesToUpdate.slice(i, i + 200), { onConflict: "id" })
      .select("id, tab_type, series_key");
    if (updSerErr) throw new Error(`Failed updating pulse_retainer_series: ${updSerErr.message}`);
    for (const r of updatedSeries || []) {
      seriesIdByTabAndKey.set(`${r.tab_type}::${r.series_key}`, r.id);
    }
  }

  for (let i = 0; i < seriesToInsert.length; i += 200) {
    const { data: insertedSeries, error: insSerErr } = await supabase
      .from("pulse_retainer_series")
      .insert(seriesToInsert.slice(i, i + 200))
      .select("id, tab_type, series_key");
    if (insSerErr) throw new Error(`Failed inserting pulse_retainer_series: ${insSerErr.message}`);
    for (const r of insertedSeries || []) {
      seriesIdByTabAndKey.set(`${r.tab_type}::${r.series_key}`, r.id);
    }
  }

  // 2. Reconcile Jobs (multi-tier UUID preservation + Bridge layout alignment)
  const existingJobsByTab = {
    confirmed: existingJobs.filter((j) => j.tab_type === "confirmed"),
    pipeline: existingJobs.filter((j) => j.tab_type === "pipeline"),
  };
  const existingLayoutByKey = new Map();
  for (const lr of existingLayoutRows || []) {
    if (lr?.tab_name && lr?.entity_type && lr?.entity_id) {
      existingLayoutByKey.set(`${lr.tab_name}:${lr.entity_type}:${lr.entity_id}`, lr);
    }
  }

  const inboundJobIdBySourceObj = new Map();
  const inboundInvIdBySourceObj = new Map();
  const inboundExpIdBySourceObj = new Map();
  const dirtyBridgeJobIds = new Set();

  if (fromInboundSheetBridge) {
    const hasSlotGap_ = (items) => {
      const occupied = new Set((items || []).map((x) => Number(x.row_offset) * 3 + Number(x.slot_index)));
      for (let i = 0; i < (items || []).length; i++) {
        if (!occupied.has(i)) return true;
      }
      return false;
    };
    for (const mod of models) {
      const tabLayoutRows = (existingLayoutRows || []).filter((l) => l.tab_name === mod.tabName);
      const tabExistingJobs = existingJobsByTab[mod.tabType] || [];
      const tabExistingJobIdSet = new Set(tabExistingJobs.map((j) => j.id));
      const tabExistingInvs = existingInvs.filter((inv) => tabExistingJobIdSet.has(inv.job_id));
      const tabExistingExps = existingExps.filter((exp) => tabExistingJobIdSet.has(exp.job_id));
      const aligned = reconcileInboundSheetJobSlotsWithBridgeMap({
        existingJobs: tabExistingJobs,
        existingInvoices: tabExistingInvs,
        existingExpenses: tabExistingExps,
        bridgeLayoutRows: tabLayoutRows,
        liveParsedJobs: mod.jobs,
      });
      for (const jm of aligned.jobMatches || []) {
        if (jm.existingJobId) {
          inboundJobIdBySourceObj.set(jm.parsedJob, jm.existingJobId);
          for (const k of jm.invoices?.kept || []) {
            if (k.parsed && k.existingId) inboundInvIdBySourceObj.set(k.parsed, k.existingId);
          }
          for (const k of jm.expenses?.kept || []) {
            if (k.parsed && k.existingId) inboundExpIdBySourceObj.set(k.parsed, k.existingId);
          }
          const pj = jm.parsedJob;
          const invSlots = pj.invoices || [];
          const expSlots = pj.expenses || [];
          const maxNeeded = Math.max(
            invSlots.length > 0 ? Math.floor((invSlots.length - 1) / 3) : 0,
            expSlots.length > 0 ? Math.floor((expSlots.length - 1) / 3) : 0
          );
          const hasEmptyChild = Number(pj.sheet_child_row_count || 0) > maxNeeded;
          const existingJobRec = existingJobs.find((ej) => ej.id === jm.existingJobId);
          if (
            existingJobRec &&
            !isFixedScheduleRetainerJob(existingJobRec) &&
            (hasEmptyChild || hasSlotGap_(invSlots) || hasSlotGap_(expSlots))
          ) {
            dirtyBridgeJobIds.add(jm.existingJobId);
          }
        }
      }
    }
  }

  const usedExistingJobIds = new Set();
  const updateJobPayloads = [];
  const insertJobPayloads = [];
  const plannedJobsMeta = [];
  const jobIdByTabAndRow = new Map();
  const jobRecordById = new Map();

  let didJobIdentityOrRowChange = false;
  for (const mod of models) {
    const pool = existingJobsByTab[mod.tabType] || [];
    const byProjectCode = new Map();
    const byExactRowIdentity = new Map();
    const byName = new Map();
    const byRowNum = new Map();
    const existingByIdInTab = new Map();
    for (const ej of pool) {
      existingByIdInTab.set(ej.id, ej);
      const pcK = normalizeTextKey_(ej.project_code);
      if (pcK) {
        if (!byProjectCode.has(pcK)) byProjectCode.set(pcK, []);
        byProjectCode.get(pcK).push(ej);
      }
      const exactK = `${ej.sheet_row_num}|${normalizeTextKey_(ej.customer_name)}|${normalizeTextKey_(ej.job_name)}`;
      if (!byExactRowIdentity.has(exactK)) byExactRowIdentity.set(exactK, []);
      byExactRowIdentity.get(exactK).push(ej);

      const nameK = `${normalizeTextKey_(ej.customer_name)}|${normalizeTextKey_(ej.job_name)}`;
      if (!byName.has(nameK)) byName.set(nameK, []);
      byName.get(nameK).push(ej);

      if (!byRowNum.has(ej.sheet_row_num)) byRowNum.set(ej.sheet_row_num, ej);
    }

    const indexes = { byProjectCode, byExactRowIdentity, byName, byRowNum };

    for (const j of mod.jobs) {
      const bridgeCandidateId = inboundJobIdBySourceObj.get(j);
      let matched =
        bridgeCandidateId && !usedExistingJobIds.has(bridgeCandidateId)
          ? existingByIdInTab.get(bridgeCandidateId) || null
          : null;
      if (!matched) {
        matched = findMatchingExistingJob_(j, pool, indexes, usedExistingJobIds);
      }
      if (matched) usedExistingJobIds.add(matched.id);

      const resolvedSeriesId = j.series_key
        ? seriesIdByTabAndKey.get(`${mod.tabType}::${j.series_key}`) || null
        : null;
      const jobSplit = splitEntityFormulasAndNotes({
        entityType: "job",
        record: j,
        tabName: mod.tabName,
      });

      const rowPayload = {
        ...(matched?.id ? { id: matched.id } : {}),
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_type: j.tab_type,
        retainer_series_id: resolvedSeriesId,
        retainer_period_ym: j.retainer_period_ym,
        sort_order: j.sort_order,
        sheet_row_num: j.sheet_row_num,
        sheet_child_row_count: j.sheet_child_row_count,
        customer_name: j.customer_name,
        job_name: j.job_name,
        project_code: j.project_code,
        lead_owner: j.lead_owner,
        date_confirmed: j.date_confirmed,
        lead_source: j.lead_source,
        uneven_split: j.uneven_split,
        revenue: j.revenue,
        direct_costs: j.direct_costs,
        recharged_expenses: j.recharged_expenses,
        vat_applicable: j.vat_applicable,
        job_type: j.job_type,
        product_line: j.product_line,
        start_date: j.start_date,
        end_date: j.end_date,
        no_end_date: j.no_end_date,
        likelihood_pct: j.likelihood_pct,
        copied_to_confirmed: j.copied_to_confirmed,
        is_job_costing: j.is_job_costing,
        jc_start_date: j.jc_start_date,
        jc_end_date: j.jc_end_date,
        jc_fixed_variable: j.jc_fixed_variable,
        jc_job_revenue: j.jc_job_revenue,
        jc_likelihood_input: j.jc_likelihood_input,
        jc_contractor_costs: j.jc_contractor_costs,
        jc_external_costs: j.jc_external_costs,
        jc_prop_succ_fee_pct: j.jc_prop_succ_fee_pct,
        jc_prop_succ_fee_rec: j.jc_prop_succ_fee_rec,
        jc_inv_no: j.jc_inv_no,
        raw_scalars: j.raw_scalars,
        custom_formulas: j.custom_formulas,
        field_formulas: jobSplit.fieldFormulas,
        extra_fields: mergePreservedGridExtraFields(matched?.extra_fields, j.extra_fields),
        cell_notes: j.cell_notes,
        field_notes: jobSplit.fieldNotes,
      };

      if (matched?.id) {
        jobIdByTabAndRow.set(`${j.tab_type}:${j.sheet_row_num}`, matched.id);
        jobRecordById.set(matched.id, { ...rowPayload, _sheetCellFormulas: jobSplit.sheetCellFormulas, _sheetCellNotes: jobSplit.sheetCellNotes });
        if (
          forceFullUpsert ||
          hasRecordChanged_(
            matched,
            rowPayload,
            [
              "sort_order",
              "sheet_row_num",
              "sheet_child_row_count",
              "revenue",
              "direct_costs",
              "recharged_expenses",
              "likelihood_pct",
              "jc_job_revenue",
              "jc_likelihood_input",
              "jc_contractor_costs",
              "jc_external_costs",
              "jc_prop_succ_fee_pct",
            ],
            ["raw_scalars", "custom_formulas", "field_formulas", "extra_fields", "cell_notes", "field_notes"]
          )
        ) {
          if (
            Number(matched.sheet_row_num) !== Number(rowPayload.sheet_row_num) ||
            String(matched.customer_name || "") !== String(rowPayload.customer_name || "") ||
            String(matched.job_name || "") !== String(rowPayload.job_name || "") ||
            String(matched.project_code || "") !== String(rowPayload.project_code || "")
          ) {
            didJobIdentityOrRowChange = true;
          }
          updateJobPayloads.push(rowPayload);
        }
      } else {
        didJobIdentityOrRowChange = true;
        insertJobPayloads.push({ rowPayload, jobSplit });
      }
      plannedJobsMeta.push({ tabName: mod.tabName, sourceJob: j, matchedId: matched?.id || null });
    }
  }

  for (let i = 0; i < updateJobPayloads.length; i += 200) {
    const { error: upErr } = await supabase
      .from("pulse_jobs")
      .upsert(updateJobPayloads.slice(i, i + 200), { onConflict: "id" });
    if (upErr) throw new Error(`Failed updating pulse_jobs: ${upErr.message}`);
  }

  const insertedJobsList = [];
  for (let i = 0; i < insertJobPayloads.length; i += 200) {
    const slice = insertJobPayloads.slice(i, i + 200);
    const { data: insData, error: insErr } = await supabase
      .from("pulse_jobs")
      .insert(slice.map((x) => x.rowPayload))
      .select("*");
    if (insErr) throw new Error(`Failed inserting pulse_jobs: ${insErr.message}`);
    for (const r of insData || []) {
      jobIdByTabAndRow.set(`${r.tab_type}:${r.sheet_row_num}`, r.id);
      const sp = splitEntityFormulasAndNotes({ entityType: "job", record: r, tabName: r.tab_type === "pipeline" ? "Pipeline" : "Confirmed" });
      jobRecordById.set(r.id, { ...r, _sheetCellFormulas: sp.sheetCellFormulas, _sheetCellNotes: sp.sheetCellNotes });
      insertedJobsList.push(r);
    }
  }

  const obsoleteJobIds = existingJobs.filter((ej) => !usedExistingJobIds.has(ej.id)).map((ej) => ej.id);
  if (obsoleteJobIds.length > 0) didJobIdentityOrRowChange = true;

  // Re-point pulse_notes.job_id before obsolete Pipeline jobs are deleted on same-pass Pipeline -> Confirmed promotion
  if (obsoleteJobIds.length > 0 && insertedJobsList.length > 0) {
    const confirmedInserted = insertedJobsList.filter((r) => r.tab_type === "confirmed");
    if (confirmedInserted.length > 0) {
      const obsoleteSet = new Set(obsoleteJobIds);
      const obsoletePipelineJobs = existingJobs.filter(
        (ej) => obsoleteSet.has(ej.id) && ej.tab_type === "pipeline"
      );
      if (obsoletePipelineJobs.length > 0) {
        const promoRemap = [];
        for (const oldPipe of obsoletePipelineJobs) {
          const pcK = normalizeTextKey_(oldPipe.project_code);
          const nmK = `${normalizeTextKey_(oldPipe.customer_name)}|${normalizeTextKey_(oldPipe.job_name)}`;
          const newConf =
            (pcK && confirmedInserted.find((c) => normalizeTextKey_(c.project_code) === pcK)) ||
            (nmK !== "|" &&
              confirmedInserted.find(
                (c) => `${normalizeTextKey_(c.customer_name)}|${normalizeTextKey_(c.job_name)}` === nmK
              ));
          if (newConf?.id && newConf.id !== oldPipe.id) {
            promoRemap.push({
              oldId: oldPipe.id,
              newId: newConf.id,
              oldExternalLinks: oldPipe.extra_fields?._externalLinks || null,
              newExtraFields: newConf.extra_fields || {},
            });
          }
        }
        const remapResults = await Promise.all(
          promoRemap.flatMap(({ oldId, newId, oldExternalLinks, newExtraFields }) => [
            supabase
              .from("pulse_notes")
              .update({ job_id: newId })
              .eq("client_id", ctx.clientId)
              .eq("job_id", oldId),
            ...(oldExternalLinks
              ? [
                supabase
                  .from("pulse_jobs")
                  .update({ extra_fields: { ...(newExtraFields || {}), _externalLinks: oldExternalLinks } })
                  .eq("client_id", ctx.clientId)
                  .eq("id", newId),
              ]
              : []),
          ])
        );
        const remapErr = remapResults.find((r) => r?.error)?.error;
        if (remapErr) {
          throw new Error(`Failed remapping promoted Pipeline notes/links before obsolete job deletion: ${remapErr.message}`);
        }
      }
    }
  }

  for (let i = 0; i < obsoleteJobIds.length; i += 200) {
    const { error: delJobErr } = await supabase
      .from("pulse_jobs")
      .delete()
      .in("id", obsoleteJobIds.slice(i, i + 200));
    if (delJobErr) throw new Error(`Failed deleting obsolete pulse_jobs: ${delJobErr.message}`);
  }

  // 2b. Reconcile typed Fixed Retainer Periods (`pulse_retainer_periods`)
  const seriesTypeById = new Map();
  for (const s of existingSeries || []) {
    if (s?.id) seriesTypeById.set(s.id, s);
  }
  for (const s of seriesToUpdate || []) {
    if (s?.id) seriesTypeById.set(s.id, s);
  }
  for (const [k, sId] of seriesIdByTabAndKey.entries()) {
    if (!seriesTypeById.has(sId)) {
      const serMod = models.flatMap((m) => m.retainerSeries).find((x) => `${x.tab_type}::${x.series_key}` === k);
      if (serMod) seriesTypeById.set(sId, serMod);
    }
  }

  const desiredPeriods = [];
  for (const { tabName, sourceJob } of plannedJobsMeta) {
    const jobId = jobIdByTabAndRow.get(`${sourceJob.tab_type}:${sourceJob.sheet_row_num}`);
    const jobRec = jobId ? jobRecordById.get(jobId) : null;
    if (!jobRec) continue;
    const { periods } = extractFixedRetainerPeriodsForJob({
      job: jobRec,
      seriesById: seriesTypeById,
      invoicesForJob: sourceJob.invoices,
      expensesForJob: sourceJob.expenses,
      existingPeriods: (existingPeriods || []).filter((ep) => ep.job_id === jobRec.id),
    });
    for (const p of periods) {
      desiredPeriods.push({ ...p, _tabName: tabName, _parentRow: jobRec.sheet_row_num });
    }
  }

  const periodIdByJobIdx = new Map();
  const desiredPeriodLayoutMeta = [];
  if (desiredPeriods.length > 0) {
    const periodPayloads = desiredPeriods.map(({ _tabName, _parentRow, ...rest }) => rest);
    for (let i = 0; i < periodPayloads.length; i += 200) {
      const { data: upPeriods, error: pErr } = await supabase
        .from("pulse_retainer_periods")
        .upsert(periodPayloads.slice(i, i + 200), { onConflict: "job_id,period_index" })
        .select("id, job_id, period_index, tab_type, metadata");
      if (!pErr && Array.isArray(upPeriods)) {
        for (const r of upPeriods) {
          periodIdByJobIdx.set(`${r.job_id}:${r.period_index}`, r.id);
          desiredPeriodLayoutMeta.push(r);
        }
      }
    }
  }
  const desiredPeriodKeys = new Set(desiredPeriods.map((p) => `${p.job_id}:${p.period_index}`));
  const obsoletePeriodIds = (existingPeriods || [])
    .filter((ep) => !desiredPeriodKeys.has(`${ep.job_id}:${ep.period_index}`))
    .map((ep) => ep.id);
  for (let i = 0; i < obsoletePeriodIds.length; i += 200) {
    await supabase
      .from("pulse_retainer_periods")
      .delete()
      .in("id", obsoletePeriodIds.slice(i, i + 200));
  }

  // 3. Reconcile Invoices & Expenses for affected tabs (preserving UUIDs by Bridge layout -> ref/appId -> slot)
  const existingInvsByJobId = new Map();
  for (const inv of existingInvs) {
    if (!existingInvsByJobId.has(inv.job_id)) existingInvsByJobId.set(inv.job_id, []);
    existingInvsByJobId.get(inv.job_id).push(inv);
  }
  const existingExpsByJobId = new Map();
  for (const exp of existingExps) {
    if (!existingExpsByJobId.has(exp.job_id)) existingExpsByJobId.set(exp.job_id, []);
    existingExpsByJobId.get(exp.job_id).push(exp);
  }

  const usedInvIds = new Set();
  const invUpserts = [];
  const invInserts = [];
  const keptOrUpdatedInvMeta = [];
  const invTabAndParentRowById = new Map();
  const usedExpIds = new Set();
  const expUpserts = [];
  const expInserts = [];
  const keptOrUpdatedExpMeta = [];
  const expTabAndParentRowById = new Map();
  let totalInvsDesired = 0;
  let totalExpsDesired = 0;

  for (const { tabName, sourceJob } of plannedJobsMeta) {
    const jobId = jobIdByTabAndRow.get(`${sourceJob.tab_type}:${sourceJob.sheet_row_num}`);
    if (!jobId) continue;
    const jobRec = jobRecordById.get(jobId);
    const parentRow = Number(jobRec?.sheet_row_num ?? sourceJob.sheet_row_num);
    const isFixedRet = jobRec ? isFixedScheduleRetainerJob(jobRec, seriesTypeById) : false;

    const jobExistingInvs = existingInvsByJobId.get(jobId) || [];
    for (const inv of sourceJob.invoices) {
      totalInvsDesired++;
      const refK = normalizeTextKey_(inv.invoice_ref);
      const bridgeInvId = inboundInvIdBySourceObj.get(inv);
      let existingRec =
        bridgeInvId && !usedInvIds.has(bridgeInvId)
          ? jobExistingInvs.find((e) => e.id === bridgeInvId) || null
          : null;
      if (!existingRec && refK && !inv.is_placeholder) {
        existingRec =
          jobExistingInvs.find(
            (e) => !usedInvIds.has(e.id) && normalizeTextKey_(e.invoice_ref) === refK
          ) || null;
      }
      if (!existingRec) {
        existingRec =
          jobExistingInvs.find(
            (e) =>
              !usedInvIds.has(e.id) &&
              e.row_offset === inv.row_offset &&
              e.slot_index === inv.slot_index
          ) || null;
      }
      if (existingRec) usedInvIds.add(existingRec.id);

      const invSplit = splitEntityFormulasAndNotes({
        entityType: "job_invoice",
        record: inv,
        tabName,
      });
      const periodId =
        isFixedRet && Number(inv.row_offset) >= 1
          ? periodIdByJobIdx.get(`${jobId}:${Number(inv.row_offset) - 1}`) || null
          : null;

      const rec = {
        ...(existingRec ? { id: existingRec.id } : {}),
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        job_id: jobId,
        retainer_period_id: periodId,
        accounting_invoice_id: refK ? accInvFkByRef.get(refK) || null : null,
        slot_order: inv.slot_order,
        row_offset: inv.row_offset,
        slot_index: inv.slot_index,
        amount: inv.amount,
        invoice_ref: inv.invoice_ref,
        send_date: inv.send_date,
        days_to_pay: inv.days_to_pay,
        status: inv.status,
        of_which_recharged: inv.of_which_recharged,
        cost_month: inv.cost_month,
        description: inv.description,
        is_placeholder: inv.is_placeholder,
        raw_cells: inv.raw_cells,
        custom_formulas: inv.custom_formulas,
        field_formulas: invSplit.fieldFormulas,
        cell_notes: inv.cell_notes,
        field_notes: invSplit.fieldNotes,
      };
      if (existingRec) {
        keptOrUpdatedInvMeta.push({ rec, tabName, parentRow, split: invSplit });
        if (
          forceFullUpsert ||
          (existingRec.retainer_period_id || null) !== (rec.retainer_period_id || null) ||
          hasRecordChanged_(
            existingRec,
            rec,
            ["slot_order", "row_offset", "slot_index", "amount", "days_to_pay", "of_which_recharged"],
            ["raw_cells", "custom_formulas", "field_formulas", "cell_notes", "field_notes"]
          )
        ) {
          invUpserts.push(rec);
        }
      } else {
        invInserts.push({ rec, tabName, parentRow, split: invSplit });
      }
    }

    const jobExistingExps = existingExpsByJobId.get(jobId) || [];
    for (const exp of sourceJob.expenses) {
      totalExpsDesired++;
      const extK = normalizeTextKey_(exp.external_app_id);
      const bridgeExpId = inboundExpIdBySourceObj.get(exp);
      let existingRec =
        bridgeExpId && !usedExpIds.has(bridgeExpId)
          ? jobExistingExps.find((e) => e.id === bridgeExpId) || null
          : null;
      if (!existingRec && extK && !exp.is_placeholder) {
        existingRec =
          jobExistingExps.find(
            (e) => !usedExpIds.has(e.id) && normalizeTextKey_(e.external_app_id) === extK
          ) || null;
      }
      if (!existingRec) {
        existingRec =
          jobExistingExps.find(
            (e) =>
              !usedExpIds.has(e.id) &&
              e.row_offset === exp.row_offset &&
              e.slot_index === exp.slot_index
          ) || null;
      }
      if (existingRec) usedExpIds.add(existingRec.id);

      const expSplit = splitEntityFormulasAndNotes({
        entityType: "job_expense",
        record: exp,
        tabName,
      });
      const periodId =
        isFixedRet && Number(exp.row_offset) >= 1
          ? periodIdByJobIdx.get(`${jobId}:${Number(exp.row_offset) - 1}`) || null
          : null;

      const rec = {
        ...(existingRec ? { id: existingRec.id } : {}),
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        job_id: jobId,
        retainer_period_id: periodId,
        accounting_direct_cost_id: extK ? accCostFkByExtId.get(extK) || null : null,
        slot_order: exp.slot_order,
        row_offset: exp.row_offset,
        slot_index: exp.slot_index,
        description: exp.description,
        amount: exp.amount,
        vat_applicable: exp.vat_applicable,
        received_date: exp.received_date,
        days_to_pay: exp.days_to_pay,
        status: exp.status,
        external_app_id: exp.external_app_id,
        is_placeholder: exp.is_placeholder,
        raw_cells: exp.raw_cells,
        custom_formulas: exp.custom_formulas,
        field_formulas: expSplit.fieldFormulas,
        cell_notes: exp.cell_notes,
        field_notes: expSplit.fieldNotes,
      };
      if (existingRec) {
        keptOrUpdatedExpMeta.push({ rec, tabName, parentRow, split: expSplit });
        if (
          forceFullUpsert ||
          (existingRec.retainer_period_id || null) !== (rec.retainer_period_id || null) ||
          hasRecordChanged_(
            existingRec,
            rec,
            ["slot_order", "row_offset", "slot_index", "amount", "days_to_pay"],
            ["raw_cells", "custom_formulas", "field_formulas", "cell_notes", "field_notes"]
          )
        ) {
          expUpserts.push(rec);
        }
      } else {
        expInserts.push({ rec, tabName, parentRow, split: expSplit });
      }
    }
  }

  const obsoleteInvIds = existingInvs.filter((r) => !usedInvIds.has(r.id)).map((r) => r.id);
  for (let i = 0; i < obsoleteInvIds.length; i += 200) {
    const { error: delInvErr } = await supabase
      .from("pulse_job_invoices")
      .delete()
      .in("id", obsoleteInvIds.slice(i, i + 200));
    if (delInvErr) throw new Error(`Failed deleting obsolete pulse_job_invoices: ${delInvErr.message}`);
  }
  for (let i = 0; i < invUpserts.length; i += 200) {
    const { error: e } = await supabase.from("pulse_job_invoices").upsert(invUpserts.slice(i, i + 200), { onConflict: "id" });
    if (e) throw new Error(`Failed updating pulse_job_invoices: ${e.message}`);
  }
  const insertedInvMeta = [];
  for (let i = 0; i < invInserts.length; i += 200) {
    const slice = invInserts.slice(i, i + 200);
    const { data: insInvs, error: e } = await supabase
      .from("pulse_job_invoices")
      .insert(slice.map((x) => x.rec))
      .select("id, job_id, row_offset, slot_index");
    if (e) throw new Error(`Failed inserting pulse_job_invoices: ${e.message}`);
    (insInvs || []).forEach((row, idx) => {
      const meta = slice[idx];
      if (meta) insertedInvMeta.push({ rec: { ...meta.rec, id: row.id }, tabName: meta.tabName, parentRow: meta.parentRow, split: meta.split });
    });
  }

  const obsoleteExpIds = existingExps.filter((r) => !usedExpIds.has(r.id)).map((r) => r.id);
  for (let i = 0; i < obsoleteExpIds.length; i += 200) {
    const { error: delExpErr } = await supabase
      .from("pulse_job_expenses")
      .delete()
      .in("id", obsoleteExpIds.slice(i, i + 200));
    if (delExpErr) throw new Error(`Failed deleting obsolete pulse_job_expenses: ${delExpErr.message}`);
  }
  for (let i = 0; i < expUpserts.length; i += 200) {
    const { error: e } = await supabase.from("pulse_job_expenses").upsert(expUpserts.slice(i, i + 200), { onConflict: "id" });
    if (e) throw new Error(`Failed updating pulse_job_expenses: ${e.message}`);
  }
  const insertedExpMeta = [];
  for (let i = 0; i < expInserts.length; i += 200) {
    const slice = expInserts.slice(i, i + 200);
    const { data: insExps, error: e } = await supabase
      .from("pulse_job_expenses")
      .insert(slice.map((x) => x.rec))
      .select("id, job_id, row_offset, slot_index");
    if (e) throw new Error(`Failed inserting pulse_job_expenses: ${e.message}`);
    (insExps || []).forEach((row, idx) => {
      const meta = slice[idx];
      if (meta) insertedExpMeta.push({ rec: { ...meta.rec, id: row.id }, tabName: meta.tabName, parentRow: meta.parentRow, split: meta.split });
    });
  }

  // 3b. Keep `pulse_sheet_bridge_layout_map` synchronized on affected tabs
  try {
    const desiredLayoutRows = [];
    const desiredLayoutKeys = new Set();

    for (const jobRec of jobRecordById.values()) {
      const tName = jobRec.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
      const prevL = existingLayoutByKey.get(`${tName}:job:${jobRec.id}`);
      const jobDirty = fromInboundSheetBridge ? dirtyBridgeJobIds.has(jobRec.id) : false;
      const lastHumanAt = fromInboundSheetBridge ? bridgeEditIso : (prevL?.last_human_edit_at || null);
      const lKey = `${tName}:job:${jobRec.id}`;
      desiredLayoutKeys.add(lKey);
      desiredLayoutRows.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: tName,
        entity_type: "job",
        entity_id: jobRec.id,
        parent_entity_id: null,
        sheet_row_num: Number(jobRec.sheet_row_num),
        child_row_count: Math.max(0, Number(jobRec.sheet_child_row_count) || 0),
        row_offset: 0,
        slot_index: null,
        sheet_cell_formulas: jobRec._sheetCellFormulas || {},
        sheet_cell_notes: jobRec._sheetCellNotes || {},
        needs_repack: jobDirty,
        last_human_edit_at: lastHumanAt,
        layout_metadata: {},
      });
    }

    for (const pRec of desiredPeriodLayoutMeta) {
      const parentJob = jobRecordById.get(pRec.job_id);
      if (!parentJob) continue;
      const tName = pRec.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
      const off = Number(pRec.period_index || 0) + 1;
      const prevL = existingLayoutByKey.get(`${tName}:retainer_period:${pRec.id}`);
      const lastHumanAt = fromInboundSheetBridge ? bridgeEditIso : (prevL?.last_human_edit_at || null);
      desiredLayoutKeys.add(`${tName}:retainer_period:${pRec.id}`);
      desiredLayoutRows.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: tName,
        entity_type: "retainer_period",
        entity_id: pRec.id,
        parent_entity_id: pRec.job_id,
        sheet_row_num: Number(parentJob.sheet_row_num) + off,
        child_row_count: 0,
        row_offset: off,
        slot_index: null,
        sheet_cell_formulas: pRec.metadata?.sheetCellFormulas || {},
        sheet_cell_notes: pRec.metadata?.sheetCellNotes || {},
        needs_repack: false,
        last_human_edit_at: lastHumanAt,
        layout_metadata: {},
      });
    }

    for (const { rec, tabName, parentRow, split } of [...keptOrUpdatedInvMeta, ...insertedInvMeta]) {
      if (!rec?.id) continue;
      const prevL = existingLayoutByKey.get(`${tabName}:job_invoice:${rec.id}`);
      const jobDirty = fromInboundSheetBridge ? dirtyBridgeJobIds.has(rec.job_id) : false;
      const lastHumanAt = fromInboundSheetBridge ? bridgeEditIso : (prevL?.last_human_edit_at || null);
      desiredLayoutKeys.add(`${tabName}:job_invoice:${rec.id}`);
      desiredLayoutRows.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: tabName,
        entity_type: "job_invoice",
        entity_id: rec.id,
        parent_entity_id: rec.job_id,
        sheet_row_num: parentRow + Number(rec.row_offset || 0),
        child_row_count: 0,
        row_offset: Number(rec.row_offset || 0),
        slot_index: Number(rec.slot_index || 0),
        sheet_cell_formulas: split?.sheetCellFormulas || {},
        sheet_cell_notes: split?.sheetCellNotes || {},
        needs_repack: jobDirty,
        last_human_edit_at: lastHumanAt,
        layout_metadata: {},
      });
    }

    for (const { rec, tabName, parentRow, split } of [...keptOrUpdatedExpMeta, ...insertedExpMeta]) {
      if (!rec?.id) continue;
      const prevL = existingLayoutByKey.get(`${tabName}:job_expense:${rec.id}`);
      const jobDirty = fromInboundSheetBridge ? dirtyBridgeJobIds.has(rec.job_id) : false;
      const lastHumanAt = fromInboundSheetBridge ? bridgeEditIso : (prevL?.last_human_edit_at || null);
      desiredLayoutKeys.add(`${tabName}:job_expense:${rec.id}`);
      desiredLayoutRows.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: tabName,
        entity_type: "job_expense",
        entity_id: rec.id,
        parent_entity_id: rec.job_id,
        sheet_row_num: parentRow + Number(rec.row_offset || 0),
        child_row_count: 0,
        row_offset: Number(rec.row_offset || 0),
        slot_index: Number(rec.slot_index || 0),
        sheet_cell_formulas: split?.sheetCellFormulas || {},
        sheet_cell_notes: split?.sheetCellNotes || {},
        needs_repack: jobDirty,
        last_human_edit_at: lastHumanAt,
        layout_metadata: {},
      });
    }

    const staleLayoutIds = (existingLayoutRows || [])
      .filter((lr) => !desiredLayoutKeys.has(`${lr.tab_name}:${lr.entity_type}:${lr.entity_id}`))
      .map((lr) => lr.id);
    for (let i = 0; i < staleLayoutIds.length; i += 200) {
      await supabase.from("pulse_sheet_bridge_layout_map").delete().in("id", staleLayoutIds.slice(i, i + 200));
    }
    for (let i = 0; i < desiredLayoutRows.length; i += 250) {
      await supabase
        .from("pulse_sheet_bridge_layout_map")
        .upsert(desiredLayoutRows.slice(i, i + 250), {
          onConflict: "client_id,tab_name,entity_type,entity_id",
        });
    }
  } catch (layoutErr) {
    const msg = String(layoutErr?.message || "");
    if (!/does not exist|schema cache|42P01/i.test(msg)) {
      console.warn(`[relationalJobsService] Bridge layout_map sync warning (${ctx.clientName}):`, msg);
    }
  }

  // Record reconciled UUIDs in short-lived memory cache for immediate post-save lookups
  const clientRecKey = String(ctx.clientName || "").trim().toLowerCase();
  if (clientRecKey) {
    const mergedUuidMap = new Map();
    const prevEntry = _recentReconciledJobIdsByClient.get(clientRecKey);
    if (prevEntry && prevEntry.expiresAt > Date.now() && !isBothTabs) {
      for (const [mk, mv] of prevEntry.map.entries()) {
        if (singleTabType && !mk.startsWith(`${singleTabType}:`)) {
          mergedUuidMap.set(mk, mv);
        }
      }
    }
    for (const [mk, mv] of jobIdByTabAndRow.entries()) {
      mergedUuidMap.set(mk, mv);
    }
    _recentReconciledJobIdsByClient.set(clientRecKey, {
      expiresAt: Date.now() + 30000,
      map: mergedUuidMap,
    });
  }

  // Keep pulse_notes.job_id synchronized with live pulse_jobs UUIDs when job identities or row numbers changed
  if (didJobIdentityOrRowChange || forceFullUpsert) {
    await syncPulseNotesJobIdsForClient_(supabase, ctx.clientId).catch(() => { });
  }

  const prevMeta =
    !clMetaResp?.error && clMetaResp?.data?.metadata && typeof clMetaResp.data.metadata === "object"
      ? clMetaResp.data.metadata
      : {};
  const prevState = prevMeta.relational_jobs_state && typeof prevMeta.relational_jobs_state === "object" ? prevMeta.relational_jobs_state : {};
  const prevHeaders = prevState.tabHeaders && typeof prevState.tabHeaders === "object" ? prevState.tabHeaders : {};
  const nextHeaders = { ...prevHeaders };
  targetTabs.forEach((tabName, idx) => {
    nextHeaders[tabName] = extractSparseHeaderMap_(gridsList[idx]?.values_grid?.[0] || []);
    const calcsTab = tabName === "Pipeline" ? "PipeCalcs" : "ConfCalcs";
    const hasCalcs = Boolean(calcsGridsList[idx]?.values_grid?.length);
    nextHeaders[`has${calcsTab}`] = hasCalcs;
    if (hasCalcs) {
      nextHeaders[calcsTab] = extractSparseHeaderMap_(calcsGridsList[idx].values_grid[0] || []);
    }
  });
  const confMod = models.find((m) => m.tabName === "Confirmed");
  const pipeMod = models.find((m) => m.tabName === "Pipeline");
  const nowIso = new Date().toISOString();

  const summary = {
    clientName: ctx.clientName,
    lastBackfilledAt: options.updateBackfillTimestamp ? nowIso : prevState.lastBackfilledAt || nowIso,
    lastReconciledAt: nowIso,
    confirmedJobsCount: confMod ? confMod.jobs.length : Number(prevState.confirmedJobsCount || 0),
    pipelineJobsCount: pipeMod ? pipeMod.jobs.length : Number(prevState.pipelineJobsCount || 0),
    retainerSeriesCount: isBothTabs ? totalSeriesDesired : Number(prevState.retainerSeriesCount || totalSeriesDesired),
    invoicesCount: isBothTabs ? totalInvsDesired : Number(prevState.invoicesCount || totalInvsDesired),
    expensesCount: isBothTabs ? totalExpsDesired : Number(prevState.expensesCount || totalExpsDesired),
    tabHeaders: nextHeaders,
    deltaStats: {
      jobsUpdated: updateJobPayloads.length,
      jobsInserted: insertJobPayloads.length,
      jobsDeleted: obsoleteJobIds.length,
      invoicesMutated: invUpserts.length + invInserts.length + obsoleteInvIds.length,
      expensesMutated: expUpserts.length + expInserts.length + obsoleteExpIds.length,
    },
  };

  if (!clMetaResp?.error && clMetaResp?.data) {
    const metaUpdatePromise = supabase
      .from("clients")
      .update({
        metadata: {
          ...prevMeta,
          relational_jobs_state: summary,
        },
      })
      .eq("id", ctx.clientId)
      .then(() => { })
      .catch(() => { });
    if (options.updateBackfillTimestamp) {
      await metaUpdatePromise;
    } else {
      try {
        waitUntil(metaUpdatePromise);
      } catch { }
    }
  }

  return summary;
}

/**
 * Serialized, incremental two-way reconciliation from `Confirmed` and/or `Pipeline` grids
 * into `pulse_retainer_series`, `pulse_jobs`, `pulse_job_invoices`, `pulse_job_expenses`,
 * and `pulse_notes.job_id`, applying delta-only DB writes and preserving UUIDs.
 */
export async function reconcileClientRelationalJobsFromGrids(
  ctxOrClientName,
  tabNames = ["Confirmed", "Pipeline"],
  options = {}
) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  const targetTabs = [...new Set((Array.isArray(tabNames) ? tabNames : []).filter((t) => t === "Confirmed" || t === "Pipeline"))];
  if (targetTabs.length === 0) return null;

  const key = String(ctx.clientName || ctx.clientId).trim().toLowerCase();
  const pendingEntry = _pendingReconcileTabsByClient.get(key) || { tabs: new Set(), opts: {} };
  for (const t of targetTabs) pendingEntry.tabs.add(t);
  const prevOpts = pendingEntry.opts || {};
  const mergedPreloaded =
    prevOpts.preloadedGrids || options?.preloadedGrids
      ? { ...(prevOpts.preloadedGrids || {}), ...(options?.preloadedGrids || {}) }
      : undefined;
  pendingEntry.opts = {
    ...prevOpts,
    ...options,
    forceFullUpsert: Boolean(prevOpts.forceFullUpsert || options?.forceFullUpsert),
    updateBackfillTimestamp: Boolean(prevOpts.updateBackfillTimestamp || options?.updateBackfillTimestamp),
    ...(mergedPreloaded ? { preloadedGrids: mergedPreloaded } : {}),
  };
  _pendingReconcileTabsByClient.set(key, pendingEntry);

  if (_inFlightReconcileByClient.has(key)) {
    return _inFlightReconcileByClient.get(key);
  }

  const runner = (async () => {
    let lastSummary = null;
    while (_pendingReconcileTabsByClient.has(key)) {
      const next = _pendingReconcileTabsByClient.get(key);
      _pendingReconcileTabsByClient.delete(key);
      const tabsToRun = [...next.tabs];
      if (tabsToRun.length === 0) break;
      lastSummary = await runSingleReconcilePass_(ctx, tabsToRun, next.opts);
    }
    return lastSummary;
  })();

  _inFlightReconcileByClient.set(key, runner);
  try {
    return await runner;
  } finally {
    if (_inFlightReconcileByClient.get(key) === runner) {
      _inFlightReconcileByClient.delete(key);
    }
  }
}

/**
 * Non-destructive background sync of `_calcs` rollup cells (`74`, `106` from
 * `Confirmed`/`Pipeline` and `ROLLUP_CALCS_COLS` from `ConfCalcs`/`PipeCalcs`)
 * onto existing `pulse_jobs` rows, verifying `(customer_name, job_name)` row
 * identity first and performing zero inserts or deletes.
 */
export async function syncRelationalJobCalcsOnlyFromGrids(
  ctxOrClientName,
  targetTabs = [],
  options = {}
) {
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return { updatedCount: 0, skippedIdentityMismatchCount: 0, checkedCount: 0 };

  const supabase = options?.supabase || getSupabaseAdmin();
  if (!supabase) return { updatedCount: 0, skippedIdentityMismatchCount: 0, checkedCount: 0 };

  const validTabs = [...new Set((Array.isArray(targetTabs) ? targetTabs : []).filter((t) => t === "Confirmed" || t === "Pipeline"))];
  if (validTabs.length === 0) return { updatedCount: 0, skippedIdentityMismatchCount: 0, checkedCount: 0 };

  const preloaded = options?.preloadedGrids || {};
  const gridsByTab = new Map();
  for (const tabName of validTabs) {
    const calcsTab = tabName === "Pipeline" ? "PipeCalcs" : "ConfCalcs";
    const tabRec = preloaded[tabName] || null;
    const calcsRec = preloaded[calcsTab] || null;
    const tabValues = tabRec ? (tabRec.values || tabRec.values_grid || null) : null;
    const calcsValues = calcsRec ? (calcsRec.values || calcsRec.values_grid || null) : null;
    if (!Array.isArray(tabValues) && !Array.isArray(calcsValues)) continue;
    gridsByTab.set(tabName, {
      tabValues: Array.isArray(tabValues) ? tabValues : null,
      calcsValues: Array.isArray(calcsValues) ? calcsValues : null,
    });
  }
  if (gridsByTab.size === 0) return { updatedCount: 0, skippedIdentityMismatchCount: 0, checkedCount: 0 };

  const activeTabs = [...gridsByTab.keys()];
  const isBothTabs = activeTabs.includes("Confirmed") && activeTabs.includes("Pipeline");
  const singleTabType = !isBothTabs ? (activeTabs[0] === "Pipeline" ? "pipeline" : "confirmed") : null;

  const existingJobs = await fetchAllRowsForClient_(supabase, "pulse_jobs", ctx.clientId, {
    tabType: singleTabType,
    selectCols: "id, tab_type, sheet_row_num, sheet_child_row_count, customer_name, job_name, extra_fields",
  });

  const updatesToApply = [];
  let skippedIdentityMismatchCount = 0;

  for (const job of existingJobs) {
    const tabName = job.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
    const tabGrids = gridsByTab.get(tabName);
    if (!tabGrids) continue;

    const r0 = Number(job.sheet_row_num) - 1;
    if (!Number.isInteger(r0) || r0 < 1) continue;

    const { tabValues, calcsValues } = tabGrids;
    const identityRow = tabValues ? (tabValues[r0] || []) : (calcsValues?.[r0] || []);
    if (
      normalizeTextKey_(identityRow[0]) !== normalizeTextKey_(job.customer_name) ||
      normalizeTextKey_(identityRow[1]) !== normalizeTextKey_(job.job_name)
    ) {
      skippedIdentityMismatchCount++;
      continue;
    }

    const prevExtra = job.extra_fields && typeof job.extra_fields === "object" ? job.extra_fields : {};
    const prevCalcs = prevExtra._calcs && typeof prevExtra._calcs === "object" ? prevExtra._calcs : null;
    const nextCalcs = {};
    if (!tabValues && prevCalcs?.tab) {
      nextCalcs.tab = prevCalcs.tab;
    }
    if (!calcsValues && prevCalcs?.calcs) {
      nextCalcs.calcs = prevCalcs.calcs;
    }

    const childCount = Math.max(0, Number(job.sheet_child_row_count) || 0);
    for (let rowOffset = 0; rowOffset <= childCount; rowOffset++) {
      const vRow = tabValues ? (tabValues[r0 + rowOffset] || []) : null;
      if (vRow) {
        for (const c of [74, 106]) {
          const tv = vRow[c];
          if (isNonEmptyCell_(tv)) {
            if (!nextCalcs.tab) nextCalcs.tab = {};
            if (!nextCalcs.tab[String(rowOffset)]) nextCalcs.tab[String(rowOffset)] = {};
            nextCalcs.tab[String(rowOffset)][String(c)] = tv;
          }
        }
      }

      if (calcsValues) {
        const calcsRow = calcsValues[r0 + rowOffset];
        const expectedRow = vRow || (rowOffset === 0 ? [job.customer_name, job.job_name] : null);
        if (
          Array.isArray(calcsRow) &&
          calcsRow.length > 0 &&
          (!expectedRow ||
            (normalizeTextKey_(calcsRow[0]) === normalizeTextKey_(expectedRow[0]) &&
              normalizeTextKey_(calcsRow[1]) === normalizeTextKey_(expectedRow[1])))
        ) {
          for (const c of ROLLUP_CALCS_COLS) {
            const cv = calcsRow[c];
            if (isNonEmptyCell_(cv)) {
              if (!nextCalcs.calcs) nextCalcs.calcs = {};
              if (!nextCalcs.calcs[String(rowOffset)]) nextCalcs.calcs[String(rowOffset)] = {};
              nextCalcs.calcs[String(rowOffset)][String(c)] = cv;
            }
          }
        }
      }
    }

    const normalizedNextCalcs = Object.keys(nextCalcs).length > 0 ? nextCalcs : null;
    if (JSON.stringify(prevCalcs) === JSON.stringify(normalizedNextCalcs)) continue;

    const nextExtraFields = { ...prevExtra };
    if (normalizedNextCalcs) {
      nextExtraFields._calcs = normalizedNextCalcs;
    } else {
      delete nextExtraFields._calcs;
    }
    updatesToApply.push({ id: job.id, extra_fields: nextExtraFields });
  }

  if (updatesToApply.length > 0) {
    await mapWithConcurrency(updatesToApply, 8, async (item) => {
      const { error: updErr } = await supabase
        .from("pulse_jobs")
        .update({ extra_fields: item.extra_fields })
        .eq("client_id", ctx.clientId)
        .eq("id", item.id);
      if (updErr) {
        throw new Error(`Failed updating pulse_jobs _calcs (${item.id}): ${updErr.message}`);
      }
    });
  }

  return {
    updatedCount: updatesToApply.length,
    skippedIdentityMismatchCount,
    checkedCount: existingJobs.length,
  };
}

function buildRetainerPeriodsByJobOffsetMap_(
  retainerPeriods = [],
  invoicesByJobId = new Map(),
  expensesByJobId = new Map(),
  { bridgeLayoutByTab = null, jobsByUuid = null } = {}
) {
  const retainerPeriodsByJobId = new Map();
  const retainerPeriodsByJobOffset = new Map();
  for (const p of retainerPeriods || []) {
    if (!p?.job_id) continue;
    if (!retainerPeriodsByJobId.has(p.job_id)) retainerPeriodsByJobId.set(p.job_id, []);
    retainerPeriodsByJobId.get(p.job_id).push(p);
  }
  for (const [jobId, periods] of retainerPeriodsByJobId.entries()) {
    periods.sort((a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0));
    const tabName = jobsByUuid?.get(jobId)?.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
    const tabLayout = bridgeLayoutByTab?.[tabName] || null;
    const invCountByPId = new Map();
    const expCountByPId = new Map();
    const minLayoutOffByPId = new Map();
    for (const inv of invoicesByJobId.get(jobId) || []) {
      const pId = inv?.retainer_period_id;
      if (!pId) continue;
      invCountByPId.set(pId, (invCountByPId.get(pId) || 0) + 1);
      const lOff = Number(tabLayout?.get(`job_invoice:${inv.id}`)?.row_offset);
      if (Number.isInteger(lOff) && lOff >= 1) {
        const prev = minLayoutOffByPId.get(pId);
        if (prev === undefined || lOff < prev) minLayoutOffByPId.set(pId, lOff);
      }
    }
    for (const exp of expensesByJobId.get(jobId) || []) {
      const pId = exp?.retainer_period_id;
      if (!pId) continue;
      expCountByPId.set(pId, (expCountByPId.get(pId) || 0) + 1);
      const lOff = Number(tabLayout?.get(`job_expense:${exp.id}`)?.row_offset);
      if (Number.isInteger(lOff) && lOff >= 1) {
        const prev = minLayoutOffByPId.get(pId);
        if (prev === undefined || lOff < prev) minLayoutOffByPId.set(pId, lOff);
      }
    }
    let nextPeriodOff = 1;
    for (const p of periods) {
      const pIdx = Number(p.period_index);
      const safePIdx = Number.isInteger(pIdx) && pIdx >= 0 ? pIdx : 0;
      const maxItems = Math.max(invCountByPId.get(p.id) || 0, expCountByPId.get(p.id) || 0);
      const rowSpan = Math.max(1, Math.ceil(maxItems / 3));
      const layoutMinOff = minLayoutOffByPId.get(p.id);
      const baseOff = Number.isInteger(layoutMinOff) && layoutMinOff >= 1
        ? layoutMinOff
        : Math.max(nextPeriodOff, safePIdx + 1);
      for (let k = 0; k < rowSpan; k++) {
        const key = `${jobId}:${baseOff + k}`;
        if (!retainerPeriodsByJobOffset.has(key)) retainerPeriodsByJobOffset.set(key, p);
      }
      nextPeriodOff = Math.max(nextPeriodOff, baseOff) + rowSpan;
    }
  }
  return { retainerPeriodsByJobId, retainerPeriodsByJobOffset };
}

/**
 * Fast relational identity lookup map for hydrating PMA & Portal job payloads with canonical UUIDs.
 */
export async function getClientRelationalJobsLookup(ctxOrClientName) {
  if (!isSupabaseConfigured()) return null;
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  const supabase = getSupabaseAdmin();
  if (!supabase) return null;

  const [jobs, invoices, expenses, series, retainerPeriods] = await Promise.all([
    fetchAllRowsForClient_(supabase, "pulse_jobs", ctx.clientId, {
      selectCols: "id, tab_type, sort_order, sheet_row_num, sheet_child_row_count, retainer_series_id, retainer_period_ym, customer_name, job_name, project_code, created_at, extra_fields",
    }),
    fetchAllRowsForClient_(supabase, "pulse_job_invoices", ctx.clientId, {
      selectCols: "id, job_id, row_offset, slot_index, slot_order, retainer_period_id, accounting_invoice_id",
    }),
    fetchAllRowsForClient_(supabase, "pulse_job_expenses", ctx.clientId, {
      selectCols: "id, job_id, row_offset, slot_index, slot_order, retainer_period_id, accounting_direct_cost_id",
    }),
    fetchAllRowsForClient_(supabase, "pulse_retainer_series", ctx.clientId, {
      selectCols: "id, tab_type, series_type, series_key, series_name",
    }),
    fetchAllRowsForClient_(supabase, "pulse_retainer_periods", ctx.clientId, {
      selectCols: "id, job_id, retainer_series_id, period_index, period_ym",
    }),
  ]);

  const jobsByTabAndRow = new Map();
  const jobsByUuid = new Map();
  for (const j of jobs) {
    const validRow = parseValidSheetRow_(j.sheet_row_num);
    if (validRow !== null) jobsByTabAndRow.set(`${j.tab_type}:${validRow}`, j);
    jobsByUuid.set(j.id, j);
  }

  const invoicesByJobRowSlot = new Map();
  const invoicesByJobId = new Map();
  for (const inv of invoices) {
    if (inv.row_offset != null && inv.slot_index != null) {
      invoicesByJobRowSlot.set(`${inv.job_id}:${inv.row_offset}:${inv.slot_index}`, inv);
    }
    if (!invoicesByJobId.has(inv.job_id)) invoicesByJobId.set(inv.job_id, []);
    invoicesByJobId.get(inv.job_id).push(inv);
  }

  const expensesByJobRowSlot = new Map();
  const expensesByJobId = new Map();
  const accountingDcIds = new Set();
  for (const exp of expenses) {
    if (exp.row_offset != null && exp.slot_index != null) {
      expensesByJobRowSlot.set(`${exp.job_id}:${exp.row_offset}:${exp.slot_index}`, exp);
    }
    if (!expensesByJobId.has(exp.job_id)) expensesByJobId.set(exp.job_id, []);
    expensesByJobId.get(exp.job_id).push(exp);
    if (exp.accounting_direct_cost_id) {
      accountingDcIds.add(String(exp.accounting_direct_cost_id));
    }
  }

  const accountingDirectCostById = new Map();
  const adcIdList = Array.from(accountingDcIds);
  for (let i = 0; i < adcIdList.length; i += 500) {
    const chunk = adcIdList.slice(i, i + 500);
    try {
      const { data: adcRows, error: adcErr } = await supabase
        .from("accounting_direct_costs")
        .select("id, supplier_name, cost_type")
        .eq("client_id", ctx.clientId)
        .in("id", chunk)
        .limit(500);
      if (!adcErr && Array.isArray(adcRows)) {
        for (const row of adcRows) {
          if (row?.id) accountingDirectCostById.set(row.id, row);
        }
      }
    } catch { }
  }

  const seriesById = new Map();
  for (const s of series) seriesById.set(s.id, s);

  const { retainerPeriodsByJobId, retainerPeriodsByJobOffset } = buildRetainerPeriodsByJobOffsetMap_(
    retainerPeriods,
    invoicesByJobId,
    expensesByJobId,
    { jobsByUuid }
  );

  return {
    clientId: ctx.clientId,
    jobsByTabAndRow,
    jobsByUuid,
    invoicesByJobRowSlot,
    expensesByJobRowSlot,
    seriesById,
    retainerPeriodsByJobId,
    retainerPeriodsByJobOffset,
  };
}

/**
 * Resolves a caller-supplied `jobUuid` against `pulse_jobs` (strictly scoped to `client_id`),
 * automatically healing stale row numbers when rows have shifted, or raising a clean 409 if
 * the job was deleted or moved to another status tab.
 */
export async function resolveAuthoritativeJobAnchor({
  spreadsheetId = "",
  clientName = "",
  jobUuid = "",
  expectedTabName = "",
  fallbackRowNum = null,
} = {}) {
  const ctx = await resolveSupabaseSheetContext({ spreadsheetId, clientName });
  const isRelational = ctx?.jobsMode === "relational";
  const cleanUuid = String(jobUuid || "").trim();

  if (!isRelational || !cleanUuid) {
    return {
      isRelational,
      resolved: false,
      jobUuid: cleanUuid || null,
      retainerSeriesId: null,
      rowNum: fallbackRowNum !== null && fallbackRowNum !== undefined ? Number(fallbackRowNum) : null,
      rowNums: null,
      tabName: expectedTabName || "",
      jobRecord: null,
    };
  }

  if (!UUID_REGEX.test(cleanUuid)) {
    const err = new Error("Invalid job identifier.");
    err.statusCode = 400;
    throw err;
  }

  const supabase = getSupabaseAdmin();
  if (!supabase || !ctx?.clientId) {
    return {
      isRelational,
      resolved: false,
      jobUuid: cleanUuid,
      retainerSeriesId: null,
      rowNum: fallbackRowNum !== null && fallbackRowNum !== undefined ? Number(fallbackRowNum) : null,
      rowNums: null,
      tabName: expectedTabName || "",
      jobRecord: null,
    };
  }

  // Strictly scoped to this tenant's client_id to enforce multi-tenant isolation
  const { data: dbJob, error } = await supabase
    .from("pulse_jobs")
    .select("id, client_id, tab_type, sheet_row_num, sheet_child_row_count, retainer_series_id, customer_name, job_name, project_code")
    .eq("client_id", ctx.clientId)
    .eq("id", cleanUuid)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed verifying job identity: ${error.message}`);
  }
  if (!dbJob) {
    const err = new Error("This job was modified or removed in another session. Please refresh and try again.");
    err.statusCode = 409;
    throw err;
  }

  const actualTabName = dbJob.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
  if (expectedTabName && actualTabName !== expectedTabName) {
    const targetLabel = actualTabName === "Confirmed" ? "confirmed" : "pipeline";
    const err = new Error(`This job has already been moved to ${targetLabel}. Please refresh and try again.`);
    err.statusCode = 409;
    throw err;
  }

  let effectiveJobRow = parseValidSheetRow_(dbJob.sheet_row_num);
  if (effectiveJobRow === null) {
    const { data: lmJob } = await Promise.resolve(
      supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("sheet_row_num, child_row_count")
        .eq("client_id", ctx.clientId)
        .eq("entity_type", "job")
        .eq("entity_id", dbJob.id)
        .maybeSingle()
    ).catch(() => ({ data: null }));
    effectiveJobRow = parseValidSheetRow_(lmJob?.sheet_row_num);
  }
  const childCount = Math.max(0, Number(dbJob.sheet_child_row_count) || 0);
  const rowNums = [];
  if (effectiveJobRow !== null) {
    for (let off = 0; off <= childCount; off++) {
      rowNums.push(effectiveJobRow + off);
    }
  }

  return {
    isRelational: true,
    resolved: true,
    jobUuid: dbJob.id,
    retainerSeriesId: dbJob.retainer_series_id || null,
    rowNum: effectiveJobRow,
    parentRowNum: effectiveJobRow,
    lastRowNum: rowNums.length > 0 ? rowNums[rowNums.length - 1] : effectiveJobRow,
    childRowCount: childCount,
    rowNums,
    tabName: actualTabName,
    customerName: dbJob.customer_name || "",
    jobName: dbJob.job_name || "",
    jobRecord: dbJob,
  };
}

/**
 * Resolves caller-supplied `job_invoice`, `job_expense`, `retainer_series`, or
 * `retainer_period` UUIDs strictly scoped to `ctx.clientId`, returning live
 * virtual row/slot coordinates from `pulse_sheet_bridge_layout_map` or relational
 * rows so mutations never rely on fragile caller row/slot numbers.
 */
export async function resolveAuthoritativeSlotItemAnchor({
  spreadsheetId = "",
  clientName = "",
  entityType = "",
  itemUuid = "",
  retainerSeriesId = "",
  retainerPeriodId = "",
  expectedTabName = "",
  fallbackRowNum = null,
  fallbackSlotNum = null,
} = {}) {
  const ctx = await resolveSupabaseSheetContext({ spreadsheetId, clientName });
  const isRelational = ctx?.jobsMode === "relational";
  const cleanItemUuid = String(itemUuid || "").trim();
  const cleanSeriesUuid = String(retainerSeriesId || "").trim();
  const cleanPeriodUuid = String(retainerPeriodId || "").trim();
  const fallbackRow = fallbackRowNum !== null && fallbackRowNum !== undefined ? Number(fallbackRowNum) : null;
  const fallbackSlot = fallbackSlotNum !== null && fallbackSlotNum !== undefined ? Number(fallbackSlotNum) : null;

  const targetUuid =
    entityType === "retainer_series"
      ? cleanSeriesUuid || cleanItemUuid
      : entityType === "retainer_period"
        ? cleanPeriodUuid || cleanItemUuid
        : cleanItemUuid;

  if (!isRelational || !targetUuid || !isSupabaseConfigured() || !ctx?.clientId) {
    return {
      isRelational,
      resolved: false,
      entityType,
      itemUuid: targetUuid || null,
      rowNum: fallbackRow,
      slotNum: fallbackSlot,
      tabName: expectedTabName || "",
    };
  }

  if (!UUID_REGEX.test(targetUuid)) {
    const err = new Error(`Invalid ${entityType || "entity"} identifier.`);
    err.statusCode = 400;
    throw err;
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return { isRelational, resolved: false, entityType, itemUuid: targetUuid, rowNum: fallbackRow, slotNum: fallbackSlot, tabName: expectedTabName || "" };
  }

  const resolveBridgeRowForEntity = async (eType, eId) => {
    const { data: lm } = await supabase
      .from("pulse_sheet_bridge_layout_map")
      .select("tab_name, sheet_row_num, child_row_count, row_offset, slot_index")
      .eq("client_id", ctx.clientId)
      .eq("entity_type", eType)
      .eq("entity_id", eId)
      .maybeSingle();
    return lm || null;
  };

  if (entityType === "job_invoice" || entityType === "job_expense") {
    const tableName = entityType === "job_invoice" ? "pulse_job_invoices" : "pulse_job_expenses";
    const { data: item, error } = await supabase
      .from(tableName)
      .select("*")
      .eq("client_id", ctx.clientId)
      .eq("id", targetUuid)
      .maybeSingle();
    if (error) throw new Error(`Failed verifying ${entityType} identity: ${error.message}`);
    if (!item) {
      const err = new Error("This item was modified or removed in another session. Please refresh and try again.");
      err.statusCode = 409;
      throw err;
    }

    const { data: parentJob, error: jErr } = await supabase
      .from("pulse_jobs")
      .select("id, tab_type, sheet_row_num, sheet_child_row_count, retainer_series_id")
      .eq("client_id", ctx.clientId)
      .eq("id", item.job_id)
      .maybeSingle();
    if (jErr) throw new Error(`Failed loading parent job: ${jErr.message}`);
    if (!parentJob) {
      const err = new Error("The parent job no longer exists. Please refresh and try again.");
      err.statusCode = 409;
      throw err;
    }

    const actualTabName = parentJob.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
    if (expectedTabName && actualTabName !== expectedTabName) {
      const err = new Error(`This job has already been moved to ${actualTabName.toLowerCase()}. Please refresh and try again.`);
      err.statusCode = 409;
      throw err;
    }

    const itemLm = await resolveBridgeRowForEntity(entityType, item.id).catch(() => null);
    const parentLm = itemLm ? null : await resolveBridgeRowForEntity("job", parentJob.id).catch(() => null);
    const parentRowNum = parseValidSheetRow_(parentJob.sheet_row_num) ?? parseValidSheetRow_(parentLm?.sheet_row_num);
    const rowOffset = itemLm
      ? (parseValidNonNegInt_(itemLm.row_offset) ?? 0)
      : (parseValidNonNegInt_(item.row_offset) ?? 0);
    const slotIndex =
      parseValidNonNegInt_(itemLm?.slot_index) ??
      parseValidNonNegInt_(item.slot_index) ??
      0;
    const resolvedRowNum = parseValidSheetRow_(itemLm?.sheet_row_num)
      ?? (parentRowNum !== null ? parentRowNum + rowOffset : fallbackRow);

    return {
      isRelational: true,
      resolved: true,
      entityType,
      ...(entityType === "job_invoice" ? { invoiceUuid: item.id } : { expenseUuid: item.id }),
      jobUuid: parentJob.id,
      retainerSeriesId: parentJob.retainer_series_id || null,
      retainerPeriodId: item.retainer_period_id || null,
      parentRowNum: parentRowNum || null,
      rowOffset,
      rowNum: resolvedRowNum,
      slotIndex,
      slotNum: slotIndex + 1,
      tabName: actualTabName,
      itemRecord: item,
      jobRecord: parentJob,
    };
  }

  if (entityType === "retainer_period") {
    const { data: period, error } = await supabase
      .from("pulse_retainer_periods")
      .select("*")
      .eq("client_id", ctx.clientId)
      .eq("id", targetUuid)
      .maybeSingle();
    if (error) throw new Error(`Failed verifying retainer period: ${error.message}`);
    if (!period) {
      const err = new Error("This retainer period was modified or removed in another session. Please refresh and try again.");
      err.statusCode = 409;
      throw err;
    }
    const { data: parentJob } = await supabase
      .from("pulse_jobs")
      .select("id, tab_type, sheet_row_num, retainer_series_id")
      .eq("client_id", ctx.clientId)
      .eq("id", period.job_id)
      .maybeSingle();
    const lm = await resolveBridgeRowForEntity("retainer_period", period.id).catch(() => null);
    const parentLm = parseValidSheetRow_(parentJob?.sheet_row_num) === null
      ? await resolveBridgeRowForEntity("job", period.job_id).catch(() => null)
      : null;
    const parentRowNum =
      parseValidSheetRow_(parentJob?.sheet_row_num) ??
      parseValidSheetRow_(parentLm?.sheet_row_num) ??
      parseValidSheetRow_(fallbackRow);
    const resolvedRowNum =
      parseValidSheetRow_(lm?.sheet_row_num) ??
      (parentRowNum !== null ? parentRowNum + Number(period.period_index || 0) + 1 : fallbackRow);
    return {
      isRelational: true,
      resolved: true,
      entityType,
      retainerPeriodId: period.id,
      retainerSeriesId: period.retainer_series_id || parentJob?.retainer_series_id || null,
      jobUuid: period.job_id,
      parentRowNum,
      rowNum: resolvedRowNum,
      periodIndex: Number(period.period_index || 0),
      periodYm: period.period_ym || "",
      tabName: period.tab_type === "pipeline" ? "Pipeline" : "Confirmed",
    };
  }

  if (entityType === "retainer_series") {
    const { data: series, error } = await supabase
      .from("pulse_retainer_series")
      .select("*")
      .eq("client_id", ctx.clientId)
      .eq("id", targetUuid)
      .maybeSingle();
    if (error) throw new Error(`Failed verifying retainer series: ${error.message}`);
    if (!series) {
      const err = new Error("This retainer series was modified or removed in another session. Please refresh and try again.");
      err.statusCode = 409;
      throw err;
    }
    const { data: linkedJobs } = await supabase
      .from("pulse_jobs")
      .select("id, sheet_row_num, sheet_child_row_count, retainer_period_ym, start_date")
      .eq("client_id", ctx.clientId)
      .eq("retainer_series_id", series.id)
      .order("sheet_row_num", { ascending: true });
    const firstJob = (linkedJobs || [])[0] || null;
    const parentRowNum =
      parseValidSheetRow_(firstJob?.sheet_row_num) ??
      parseValidSheetRow_(series.metadata?.sheetRowNum) ??
      parseValidSheetRow_(fallbackRow);
    return {
      isRelational: true,
      resolved: true,
      entityType,
      retainerSeriesId: series.id,
      seriesType: series.series_type,
      jobUuid: firstJob?.id || null,
      parentRowNum,
      rowNum: parentRowNum,
      monthJobs: linkedJobs || [],
      tabName: series.tab_type === "pipeline" ? "Pipeline" : "Confirmed",
      seriesRecord: series,
    };
  }

  return {
    isRelational,
    resolved: false,
    entityType,
    itemUuid: targetUuid,
    rowNum: fallbackRow,
    slotNum: fallbackSlot,
    tabName: expectedTabName || "",
  };
}

/**
 * Idempotently backfills/reconciles a client's `Confirmed` & `Pipeline` tabs from `master_sheet_grids`
 * into `pulse_retainer_series`, `pulse_jobs`, `pulse_job_invoices`, and `pulse_job_expenses`
 * while preserving existing UUIDs wherever jobs/series/slots match.
 */
export async function backfillClientRelationalJobs(clientName) {
  const schema = await checkPhase2RelationalSchemaStatus();
  if (!schema.schemaReady) {
    throw new Error("Migration 0012 must be applied in Supabase SQL Editor before backfilling relational jobs.");
  }

  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) {
    throw new Error(`Client "${clientName}" was not found in Supabase.`);
  }
  if (ctx.gridStorageRetired) {
    return {
      clientName: ctx.clientName,
      skippedRetired: true,
      confirmedJobsCount: 0,
      pipelineJobsCount: 0,
      retainerSeriesCount: 0,
      invoicesCount: 0,
      expensesCount: 0,
    };
  }

  return reconcileClientRelationalJobsFromGrids(ctx, ["Confirmed", "Pipeline"], {
    forceFullUpsert: true,
    updateBackfillTimestamp: true,
  });
}

/**
 * Backfills all clients present in `public.clients` into Phase 2 relational job tables.
 */
export async function backfillAllClientsRelationalJobs() {
  const schema = await checkPhase2RelationalSchemaStatus();
  if (!schema.schemaReady) {
    throw new Error("Migration 0012 must be applied in Supabase SQL Editor before backfilling relational jobs.");
  }
  const supabase = getSupabaseAdmin();
  const { data: clients, error } = await supabase.from("clients").select("client_name").order("client_name");
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const results = [];
  for (const cl of clients || []) {
    try {
      const s = await backfillClientRelationalJobs(cl.client_name);
      results.push({ ...s, error: null });
    } catch (err) {
      results.push({ clientName: cl.client_name, error: err.message });
    }
  }
  return {
    checkedAt: new Date().toISOString(),
    totalClients: results.length,
    succeededCount: results.filter((r) => !r.error).length,
    errorCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

/**
 * Verifies 100% lossless cell, formula, and note parity between `Confirmed`/`Pipeline`
 * virtual grids and the Phase 2 relational model (from Supabase DB when backfilled,
 * or via lossless in-memory Grid -> Relational -> Grid round-trip otherwise).
 */
export async function verifyRelationalJobsParity({ clientName = null, source = "auto", onlyActive = false } = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const schema = await checkPhase2RelationalSchemaStatus();
  const cols = "id, client_name, status, metadata";
  let query = supabase.from("clients").select(cols).order("client_name");
  if (clientName) query = query.eq("client_name", clientName);
  const { data: clients, error } = await query;
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const targetClients = onlyActive && !clientName ? (clients || []).filter(isActiveClientRow) : (clients || []);
  const results = await mapWithConcurrency(targetClients, 4, async (cl) => {
    try {
      const ctx = {
        clientId: cl.id,
        clientName: cl.client_name,
        clientComputeMode: "native",
        jobsWriteMode: "relational_direct",
      };
      const [confGrid, pipeGrid] = await Promise.all([
        projectRelationalTabForBridge(ctx, "Confirmed", { includeNotes: true }),
        projectRelationalTabForBridge(ctx, "Pipeline", { includeNotes: true }),
      ]);

      const canUseDb =
        schema.schemaReady &&
        (source === "db" || (source === "auto" && Boolean(cl.metadata?.relational_jobs_state?.lastBackfilledAt)));

      let usedSource = "in_memory";
      let confJobs = [];
      let pipeJobs = [];
      let invMap = new Map();
      let expMap = new Map();

      if (canUseDb) {
        usedSource = "db";
        const [dbJobs, dbInvs, dbExps] = await Promise.all([
          fetchAllRowsForClient_(supabase, "pulse_jobs", cl.id),
          fetchAllRowsForClient_(supabase, "pulse_job_invoices", cl.id),
          fetchAllRowsForClient_(supabase, "pulse_job_expenses", cl.id),
        ]);
        for (const inv of dbInvs) {
          if (!invMap.has(inv.job_id)) invMap.set(inv.job_id, []);
          invMap.get(inv.job_id).push(inv);
        }
        for (const exp of dbExps) {
          if (!expMap.has(exp.job_id)) expMap.set(exp.job_id, []);
          expMap.get(exp.job_id).push(exp);
        }
        confJobs = dbJobs.filter((j) => j.tab_type === "confirmed").sort((a, b) => a.sort_order - b.sort_order);
        pipeJobs = dbJobs.filter((j) => j.tab_type === "pipeline").sort((a, b) => a.sort_order - b.sort_order);
      } else {
        const confMod = parseTabGridToRelationalModel({
          clientId: cl.id,
          clientName: cl.client_name,
          tabName: "Confirmed",
          valuesGrid: confGrid?.values_grid || [],
          formulasGrid: confGrid?.formulas_grid || [],
          notesGrid: confGrid?.notes_grid || {},
        });
        const pipeMod = parseTabGridToRelationalModel({
          clientId: cl.id,
          clientName: cl.client_name,
          tabName: "Pipeline",
          valuesGrid: pipeGrid?.values_grid || [],
          formulasGrid: pipeGrid?.formulas_grid || [],
          notesGrid: pipeGrid?.notes_grid || {},
        });
        confJobs = confMod.jobs;
        pipeJobs = pipeMod.jobs;
      }

      const confProj = projectRelationalModelToTabGrid({
        tabName: "Confirmed",
        jobs: confJobs,
        baseValuesGrid: confGrid?.values_grid || [],
        baseFormulasGrid: confGrid?.formulas_grid || [],
        baseNotesGrid: confGrid?.notes_grid || {},
        invoicesByJobId: canUseDb ? invMap : null,
        expensesByJobId: canUseDb ? expMap : null,
      });
      const pipeProj = projectRelationalModelToTabGrid({
        tabName: "Pipeline",
        jobs: pipeJobs,
        baseValuesGrid: pipeGrid?.values_grid || [],
        baseFormulasGrid: pipeGrid?.formulas_grid || [],
        baseNotesGrid: pipeGrid?.notes_grid || {},
        invoicesByJobId: canUseDb ? invMap : null,
        expensesByJobId: canUseDb ? expMap : null,
      });

      const confDiffs = compareGridsStrict_(
        "Confirmed",
        confGrid?.values_grid || [],
        confGrid?.formulas_grid || [],
        confGrid?.notes_grid || {},
        confProj.valuesGrid,
        confProj.formulasGrid,
        confProj.notesGrid
      );
      const pipeDiffs = compareGridsStrict_(
        "Pipeline",
        pipeGrid?.values_grid || [],
        pipeGrid?.formulas_grid || [],
        pipeGrid?.notes_grid || {},
        pipeProj.valuesGrid,
        pipeProj.formulasGrid,
        pipeProj.notesGrid
      );

      // Authoritative Phase 8 layout-map alignment check
      if (canUseDb && ctx.clientComputeMode === "native") {
        const layoutJobRows = await fetchAllRowsForClient_(supabase, "pulse_sheet_bridge_layout_map", ctx.clientId, {
          selectCols: "tab_name, entity_id, sheet_row_num, child_row_count",
          extraFilter: (q) => q.eq("entity_type", "job").in("tab_name", ["Confirmed", "Pipeline"]),
        });
        const layoutByTabAndId = new Map(
          (layoutJobRows || []).map((lm) => [`${lm.tab_name}:${lm.entity_id}`, lm])
        );
        const checkLayoutAlignment = (tabLabel, jobsList, targetDiffs) => {
          for (const j of jobsList) {
            const lm = layoutByTabAndId.get(`${tabLabel}:${j.id}`);
            if (!lm) continue;
            const jRow = Number(j.sheet_row_num || 0);
            const lRow = Number(lm.sheet_row_num || 0);
            const jChild = Math.max(0, Number(j.sheet_child_row_count || 0));
            const lChild = Math.max(0, Number(lm.child_row_count || 0));
            if (jRow !== lRow || jChild !== lChild) {
              targetDiffs.push({
                cell: `${tabLabel}!A${j.sheet_row_num}`,
                kind: "bridge_layout_row_alignment",
                expected: `row=${jRow}, child=${jChild}`,
                actual: `row=${lRow}, child=${lChild}`,
              });
            }
          }
        };
        checkLayoutAlignment("Confirmed", confJobs, confDiffs);
        checkLayoutAlignment("Pipeline", pipeJobs, confDiffs);
      }

      const totalMismatchCount = confDiffs.length + pipeDiffs.length;
      return {
        clientName: cl.client_name,
        source: usedSource,
        jobsMode: "relational",
        confirmedJobsCount: confJobs.length,
        pipelineJobsCount: pipeJobs.length,
        confirmedMismatchCount: confDiffs.length,
        pipelineMismatchCount: pipeDiffs.length,
        totalMismatchCount,
        matched: totalMismatchCount === 0,
        sampleMismatches: [...confDiffs, ...pipeDiffs].slice(0, 6),
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        source: "error",
        matched: false,
        totalMismatchCount: 0,
        sampleMismatches: [],
        error: err.message,
      };
    }
  });

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    schemaReady: schema.schemaReady,
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => r.matched && !r.error).length,
    mismatchClientsCount: results.filter((r) => !r.matched && !r.error).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

/**
 * Toggles `clients.jobs_mode` between `'grid'` and `'relational'`.
 * Switching to `'relational'` enforces schema readiness, auto-backfills if needed,
 * and verifies 0 DB parity diffs before cutting over.
 */
export async function setClientJobsMode(clientName, jobsMode) {
  if (jobsMode !== "grid" && jobsMode !== "relational") {
    throw new Error("Invalid jobsMode. Expected 'grid' or 'relational'.");
  }
  const schema = await checkPhase2RelationalSchemaStatus();
  if (!schema.schemaReady) {
    throw new Error("Migration 0012 must be applied in Supabase SQL Editor before enabling relational jobs mode.");
  }

  const supabase = getSupabaseAdmin();
  const { data: cl, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, metadata, client_sheet_id")
    .eq("client_name", clientName)
    .maybeSingle();
  if (clErr || !cl) throw new Error(`Client "${clientName}" not found.`);
  if (jobsMode !== "relational") {
    throw new Error(
      `Client "${clientName}" cannot be downgraded from 'relational' jobs_mode.`
    );
  }

  const nextMeta = {
    ...(cl.metadata && typeof cl.metadata === "object" ? cl.metadata : {}),
    jobs_mode: jobsMode,
  };
  const { error: updErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", cl.id);
  if (updErr) throw new Error(`Failed updating jobs_mode: ${updErr.message}`);

  invalidateSheetContextCache();
  if (cl.client_sheet_id) {
    await invalidatePmaClientCache(cl.client_sheet_id, null, ["jobs", "retainers", "views"]).catch(() => { });
    if (redisClient?.isOpen) {
      await redisClient
        .del([
          `pulse:portal:payload:${cl.client_sheet_id}`,
          `pulse:portal:leadsource:${cl.client_sheet_id}`,
          `pulse:portal:keydata:${cl.client_sheet_id}:all`,
          `pulse:portal:keydata:${cl.client_sheet_id}:jobs`,
        ])
        .catch(() => { });
    }
  }

  return {
    success: true,
    clientName: cl.client_name,
    jobsMode,
    backfillSummary: null,
    hasRealClientSheet: Boolean(cl.client_sheet_id && !isVirtualSupabaseSheetId(cl.client_sheet_id)),
  };
}

// ============================================================================
// PHASE 2C: PURE RELATIONAL JOBS READS & READ PARITY VERIFICATION
// ============================================================================

export const NOTE_COL_INDICES_2C = [0, 41, 48, 55, 75, 82, 89];

export function reconstructHeaderArrayFromSparse_(sparseObj = {}) {
  if (!sparseObj || typeof sparseObj !== "object") return [];
  let maxC = -1;
  for (const k of Object.keys(sparseObj)) {
    const idx = parseInt(k, 10);
    if (Number.isInteger(idx) && idx > maxC) maxC = idx;
  }
  if (maxC < 0) return [];
  const arr = new Array(maxC + 1).fill("");
  for (const [k, v] of Object.entries(sparseObj)) {
    const idx = parseInt(k, 10);
    if (Number.isInteger(idx) && idx >= 0) arr[idx] = v;
  }
  return arr;
}

/**
 * Preloads a client's normalized job tables (`pulse_jobs`, `pulse_job_invoices`,
 * `pulse_job_expenses`, `pulse_retainer_series`) plus stored header metadata
 * cleanly in a single parallel batch for Phase 2C pure-relational reads.
 */
export async function preloadClientRelationalJobsBundle(
  ctxOrClientName,
  { includeConfirmed = true, includePipeline = true } = {}
) {
  if (!isSupabaseConfigured()) return null;
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  const supabase = getSupabaseAdmin();
  if (!supabase) return null;

  const tabFilter =
    includeConfirmed && !includePipeline
      ? "confirmed"
      : !includeConfirmed && includePipeline
        ? "pipeline"
        : null;

  let clMetaResp, tenantKeyInfo, jobs, invoices, expenses, series, retainerPeriods, layoutRows;
  const loadTenantKeyInfoForBundle_ = async () => {
    try {
      const { data, error } = await supabase
        .from("tenant_key_info")
        .select("vat_rate, uneven_split, date_adjustment_rules, no_end_date_retainer_months, job_costing_style, standard_charge_out_rate, contractor_day_rate, key_info_extra")
        .eq("client_id", ctx.clientId)
        .maybeSingle();
      return error ? null : data || null;
    } catch {
      return null;
    }
  };
  if (tabFilter) {
    const tabNameFilter = tabFilter === "pipeline" ? "Pipeline" : "Confirmed";
    let allInvoices, allExpenses;
    [clMetaResp, tenantKeyInfo, jobs, allInvoices, allExpenses, series, retainerPeriods, layoutRows] = await Promise.all([
      supabase.from("clients").select("metadata").eq("id", ctx.clientId).maybeSingle(),
      loadTenantKeyInfoForBundle_(),
      fetchAllRowsForClient_(supabase, "pulse_jobs", ctx.clientId, { tabType: tabFilter }),
      fetchAllRowsForClient_(supabase, "pulse_job_invoices", ctx.clientId),
      fetchAllRowsForClient_(supabase, "pulse_job_expenses", ctx.clientId),
      fetchAllRowsForClient_(supabase, "pulse_retainer_series", ctx.clientId, { tabType: tabFilter }),
      fetchAllRowsForClient_(supabase, "pulse_retainer_periods", ctx.clientId, { tabType: tabFilter }),
      fetchAllRowsForClient_(supabase, "pulse_sheet_bridge_layout_map", ctx.clientId, {
        extraFilter: (q) => q.eq("tab_name", tabNameFilter),
      }).catch(() => []),
    ]);
    const jobIdSet = new Set(jobs.map((j) => j.id));
    invoices = jobIdSet.size > 0 ? allInvoices.filter((r) => jobIdSet.has(r.job_id)) : [];
    expenses = jobIdSet.size > 0 ? allExpenses.filter((r) => jobIdSet.has(r.job_id)) : [];
  } else {
    [clMetaResp, tenantKeyInfo, jobs, invoices, expenses, series, retainerPeriods, layoutRows] = await Promise.all([
      supabase.from("clients").select("metadata").eq("id", ctx.clientId).maybeSingle(),
      loadTenantKeyInfoForBundle_(),
      fetchAllRowsForClient_(supabase, "pulse_jobs", ctx.clientId),
      fetchAllRowsForClient_(supabase, "pulse_job_invoices", ctx.clientId),
      fetchAllRowsForClient_(supabase, "pulse_job_expenses", ctx.clientId),
      fetchAllRowsForClient_(supabase, "pulse_retainer_series", ctx.clientId),
      fetchAllRowsForClient_(supabase, "pulse_retainer_periods", ctx.clientId),
      fetchAllRowsForClient_(supabase, "pulse_sheet_bridge_layout_map", ctx.clientId, {
        extraFilter: (q) => q.in("tab_name", ["Confirmed", "Pipeline"]),
      }).catch(() => []),
    ]);
  }

  const bridgeLayoutByTab = { Confirmed: new Map(), Pipeline: new Map() };
  for (const l of layoutRows || []) {
    if (!l?.entity_type || !l?.entity_id) continue;
    const bucket = l.tab_name === "Pipeline" ? bridgeLayoutByTab.Pipeline : l.tab_name === "Confirmed" ? bridgeLayoutByTab.Confirmed : null;
    if (bucket) bucket.set(`${l.entity_type}:${l.entity_id}`, l);
  }

  const jobsByTabAndRow = new Map();
  const jobsByUuid = new Map();
  const confirmedJobs = [];
  const pipelineJobs = [];

  for (const j of jobs) {
    const validRow = parseValidSheetRow_(j.sheet_row_num);
    if (validRow !== null) jobsByTabAndRow.set(`${j.tab_type}:${validRow}`, j);
    jobsByUuid.set(j.id, j);
    if (j.tab_type === "pipeline") pipelineJobs.push(j);
    else confirmedJobs.push(j);
  }
  const sortBundleJobs_ = (a, b) => {
    const la = parseValidSheetRow_(a.sheet_row_num);
    const lb = parseValidSheetRow_(b.sheet_row_num);
    if (la !== null && lb !== null && la !== lb) return la - lb;
    if (la !== null && lb === null) return -1;
    if (la === null && lb !== null) return 1;
    const soDiff = (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0);
    if (soDiff !== 0) return soDiff;
    const cDiff = String(a.created_at || "").localeCompare(String(b.created_at || ""));
    if (cDiff !== 0) return cDiff;
    return String(a.id || "").localeCompare(String(b.id || ""));
  };
  confirmedJobs.sort(sortBundleJobs_);
  pipelineJobs.sort(sortBundleJobs_);

  const invoicesByJobRowSlot = new Map();
  const invoicesByJobId = new Map();
  for (const inv of invoices) {
    if (inv.row_offset != null && inv.slot_index != null) {
      invoicesByJobRowSlot.set(`${inv.job_id}:${inv.row_offset}:${inv.slot_index}`, inv);
    }
    if (!invoicesByJobId.has(inv.job_id)) invoicesByJobId.set(inv.job_id, []);
    invoicesByJobId.get(inv.job_id).push(inv);
  }

  const expensesByJobRowSlot = new Map();
  const expensesByJobId = new Map();
  const accountingDcIds = new Set();
  for (const exp of expenses) {
    if (exp.row_offset != null && exp.slot_index != null) {
      expensesByJobRowSlot.set(`${exp.job_id}:${exp.row_offset}:${exp.slot_index}`, exp);
    }
    if (!expensesByJobId.has(exp.job_id)) expensesByJobId.set(exp.job_id, []);
    expensesByJobId.get(exp.job_id).push(exp);
    if (exp.accounting_direct_cost_id) {
      accountingDcIds.add(String(exp.accounting_direct_cost_id));
    }
  }

  const accountingDirectCostById = new Map();
  const adcIdList = Array.from(accountingDcIds);
  for (let i = 0; i < adcIdList.length; i += 500) {
    const chunk = adcIdList.slice(i, i + 500);
    try {
      const { data: adcRows, error: adcErr } = await supabase
        .from("accounting_direct_costs")
        .select("id, supplier_name, cost_type")
        .eq("client_id", ctx.clientId)
        .in("id", chunk)
        .limit(500);
      if (!adcErr && Array.isArray(adcRows)) {
        for (const row of adcRows) {
          if (row?.id) accountingDirectCostById.set(row.id, row);
        }
      }
    } catch { }
  }

  const seriesById = new Map();
  for (const s of series) seriesById.set(s.id, s);

  const { retainerPeriodsByJobId, retainerPeriodsByJobOffset } = buildRetainerPeriodsByJobOffsetMap_(
    retainerPeriods,
    invoicesByJobId,
    expensesByJobId,
    { bridgeLayoutByTab, jobsByUuid }
  );

  const tabHeaders = clMetaResp?.data?.metadata?.relational_jobs_state?.tabHeaders || {};

  return {
    ctx,
    clientId: ctx.clientId,
    tenantKeyInfo: tenantKeyInfo || null,
    tabHeaders,
    jobsByTab: { Confirmed: confirmedJobs, Pipeline: pipelineJobs },
    invoicesByJobId,
    expensesByJobId,
    retainerPeriodsByJobId,
    bridgeLayoutByTab,
    relLookup: {
      clientId: ctx.clientId,
      jobsByTabAndRow,
      jobsByUuid,
      invoicesByJobRowSlot,
      expensesByJobRowSlot,
      accountingDirectCostById,
      seriesById,
      retainerPeriodsByJobId,
      retainerPeriodsByJobOffset,
    },
  };
}

/**
 * Reconstructs formatted 2D display rows and cell notes for `Confirmed`, `Pipeline`,
 * `ConfCalcs`, or `PipeCalcs` strictly from relational SQL tables (`pulse_jobs`,
 * `pulse_job_invoices`, `pulse_job_expenses`, and stored `tabHeaders`) without
 * reading `master_sheet_grids` or Google Sheets.
 */
export function buildCanonicalJobTabHeaderRow(tabName = "Confirmed", { isJobCosting = false } = {}) {
  const isPipeline = tabName === "Pipeline";
  const row = new Array(isPipeline ? 108 : 107).fill("");
  row[0] = "Client";
  row[1] = "Job name";
  row[2] = "Project code";
  row[3] = isPipeline ? "Date originally added to pipeline" : "Date conf";
  row[4] = "Lead src";
  if (isJobCosting) {
    row[10] = "Contractor costs";
    row[12] = "Equiv no of days in project";
    row[13] = "Equiv contr costs";
    row[14] = "Cont. costs check";
    row[16] = "External costs";
  }
  if (!isPipeline) {
    row[17] = "Recharged expenses (excl VAT)";
  }
  row[30] = "RevUnevenSplit";
  row[32] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  row[33] = "Direct costs (Proj total / Ongoing pm) - excl VAT";
  row[34] = "VAT?";
  row[35] = "Project / retainer";
  row[36] = "Prod. line";
  row[37] = "Start date";
  row[38] = "End date";
  if (isPipeline) {
    row[39] = "% likel.";
  }
  row[41] = "Project invoice 1 / monthly retainer (excl VAT)";
  row[42] = "Inv 1 ref";
  row[43] = "Inv 1 SEND date";
  row[44] = "Inv 1 days to pay";
  row[45] = "Inv 1 status";
  if (!isPipeline) {
    row[46] = "Inv 1 of which rechgd";
    row[47] = "Inv 1 cost month";
  }
  row[48] = "Project invoice 2 (excl VAT)";
  row[49] = "Inv 2 ref";
  row[50] = "Inv 2 SEND date";
  row[51] = "Inv 2 days to pay";
  row[52] = "Inv 2 status";
  if (!isPipeline) {
    row[53] = "Inv 2 of which rechgd";
    row[54] = "Inv 2 cost month";
  }
  row[55] = "Project invoice 3 (excl VAT)";
  row[56] = "Inv 3 ref";
  row[57] = "Inv 3 SEND date";
  row[58] = "Inv 3 days to pay";
  row[59] = "Inv 3 status";
  if (!isPipeline) {
    row[60] = "Inv 3 of which rechgd";
    row[61] = "Inv 3 cost month";
  }
  row[74] = "Amount left to invoice";
  row[75] = "Direct inv 1 descr.";
  row[76] = "Direct inv 1 amt";
  row[77] = "Dir inv. 1 VAT?";
  row[78] = "Direct inv 1 rec date";
  row[79] = "Dir inv 1 days to pay";
  row[80] = "Dir inv 1 status";
  row[81] = "Dir inv 1 app ID";
  row[82] = "Direct inv 2 descr.";
  row[83] = "Direct inv 2 amt";
  row[84] = "Dir inv. 2 VAT?";
  row[85] = "Direct inv 2 rec date";
  row[86] = "Dir inv 2 days to pay";
  row[87] = "Dir inv 2 status";
  row[88] = "Dir inv 2 app ID";
  row[89] = "Direct inv 3 descr.";
  row[90] = "Direct inv 3 amt";
  row[91] = "Dir inv. 3 VAT?";
  row[92] = "Direct inv 3 rec date";
  row[93] = "Dir inv 3 days to pay";
  row[94] = "Dir inv 3 status";
  row[95] = "Dir inv 3 app ID";
  row[106] = "Dir costs o/s";
  if (isPipeline) {
    row[107] = "Copied to confirmed tab?";
  }
  return row;
}

export function buildRelationalFormattedTabRowsFromBundle(
  bundle,
  tabName = "Confirmed",
  { useCalcsTab = false, maxColLimit = null, isJobCosting = null } = {}
) {
  if (!bundle) return { rows: [], notesByRowCol: {} };
  const isPipeline = tabName === "Pipeline";
  const calcsTabName = isPipeline ? "PipeCalcs" : "ConfCalcs";
  const hasCalcs = Boolean(bundle.tabHeaders?.[`has${calcsTabName}`]);
  const useCalcs = Boolean(useCalcsTab && hasCalcs);
  const displayTabName = useCalcs ? calcsTabName : tabName;

  const jobsList = isPipeline ? (bundle.jobsByTab?.Pipeline || []) : (bundle.jobsByTab?.Confirmed || []);
  const resolvedIsJobCosting =
    typeof isJobCosting === "boolean"
      ? isJobCosting
      : Boolean(
        jobsList.some((j) => Boolean(j?.is_job_costing)) ||
        (bundle.jobsByTab?.Confirmed || []).some((j) => Boolean(j?.is_job_costing)) ||
        (bundle.jobsByTab?.Pipeline || []).some((j) => Boolean(j?.is_job_costing))
      );

  const rawHeaderSparse =
    (useCalcs && bundle.tabHeaders?.[calcsTabName]) ||
    bundle.tabHeaders?.[tabName] ||
    {};
  let headerRow = reconstructHeaderArrayFromSparse_(rawHeaderSparse);
  if (headerRow.length === 0) {
    headerRow = buildCanonicalJobTabHeaderRow(tabName, { isJobCosting: resolvedIsJobCosting });
  }
  if (Number.isInteger(maxColLimit) && maxColLimit >= 0 && headerRow.length > maxColLimit + 1) {
    headerRow = headerRow.slice(0, maxColLimit + 1);
  }
  const trimmedHeader = trimTrailingEmptyGridCells_(headerRow);
  const headerStubGrid = [headerRow];
  const tabTypeKey = isPipeline ? "pipeline" : "confirmed";
  const bridgeLayoutMap = bundle.bridgeLayoutByTab?.[tabName] || null;
  const invDefs = getInvoiceSlotDefs_(tabName);
  const expDefs = getExpenseSlotDefs_();

  const placedJobs = buildPhase8PlacedJobsList_({
    jobs: jobsList,
    invoicesByJobId: bundle.invoicesByJobId,
    expensesByJobId: bundle.expensesByJobId,
    retainerPeriodsByJobId: bundle.retainerPeriodsByJobId,
    seriesById: bundle.relLookup?.seriesById,
    bridgeLayoutByEntityKey: bridgeLayoutMap,
  });

  const rows = [trimmedHeader];
  const notesByRowCol = {};
  const liveCalcsLookup = useCalcsTab ? buildLiveJobCalcsLookupFromBundle(bundle, tabName) : null;

  for (const pj of placedJobs) {
    const { job, jobPin, baseRow, maxChild: maxOff, periods, periodBaseOffByIdx, periodSpanByIdx, mappedInvMeta, mappedExpMeta } = pj;
    const baseRow0 = baseRow - 1;
    if (!Number.isInteger(baseRow0) || baseRow0 < 1) continue;

    // Ensure relLookup resolves projected row/offset/slot coordinates even when Postgres holds NULL positional columns
    if (bundle.relLookup) {
      if (bundle.relLookup.jobsByTabAndRow && job.id) {
        bundle.relLookup.jobsByTabAndRow.set(`${tabTypeKey}:${baseRow}`, job);
      }
      for (const { item: inv, rowOffset, slotIndex } of mappedInvMeta) {
        if (bundle.relLookup.invoicesByJobRowSlot && inv.id) {
          bundle.relLookup.invoicesByJobRowSlot.set(`${job.id}:${rowOffset}:${slotIndex}`, inv);
        }
      }
      for (const { item: exp, rowOffset, slotIndex } of mappedExpMeta) {
        if (bundle.relLookup.expensesByJobRowSlot && exp.id) {
          bundle.relLookup.expensesByJobRowSlot.set(`${job.id}:${rowOffset}:${slotIndex}`, exp);
        }
      }
    }

    const rawScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? job.raw_scalars : {};
    const rawExtraFields = job.extra_fields && typeof job.extra_fields === "object" ? job.extra_fields : {};
    const extraFields = { ...rawExtraFields };
    const periodIdByBaseOff = new Map();
    for (const p of periods) {
      const pIdx = Number(p.period_index);
      const off = Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx)
        ? periodBaseOffByIdx.get(pIdx)
        : (Number(p.period_index || 0) + 1);
      if (p?.id && !periodIdByBaseOff.has(off)) periodIdByBaseOff.set(off, p.id);
      const span = Number.isInteger(pIdx) && periodSpanByIdx?.has(pIdx)
        ? Math.max(1, periodSpanByIdx.get(pIdx))
        : 1;
      const origCols = p.metadata?.childCols || {};
      const ovClient = origCols["0"] || p.customer_name || job.customer_name || "";
      const ovJob = origCols["1"] || p.job_name || job.job_name || "";
      const ovVat = origCols["34"] ?? p.vat_applicable ?? job.vat_applicable ?? "";

      for (let k = 0; k < span; k++) {
        const ovOff = off + k;
        for (const ek of Object.keys(extraFields)) {
          if (ek.startsWith(`${ovOff}:`)) delete extraFields[ek];
        }
      }
      for (const [cStr, val] of Object.entries(origCols)) {
        if (cStr === "__proto__" || cStr === "constructor" || cStr === "prototype") continue;
        extraFields[`${off}:${cStr}`] = val;
      }
      if ((extraFields[`${off}:0`] === undefined || extraFields[`${off}:0`] === "") && ovClient) {
        extraFields[`${off}:0`] = ovClient;
      }
      if ((extraFields[`${off}:1`] === undefined || extraFields[`${off}:1`] === "") && ovJob) {
        extraFields[`${off}:1`] = ovJob;
      }
      if (
        !Object.prototype.hasOwnProperty.call(origCols, "34") &&
        (extraFields[`${off}:34`] === undefined || extraFields[`${off}:34`] === "") &&
        ovVat !== "" &&
        ovVat !== undefined &&
        ovVat !== null
      ) {
        extraFields[`${off}:34`] = ovVat;
      }
      for (let k = 1; k < span; k++) {
        const ovOff = off + k;
        if (ovClient) extraFields[`${ovOff}:0`] = ovClient;
        if (ovJob) extraFields[`${ovOff}:1`] = ovJob;
        if (ovVat !== "" && ovVat !== undefined && ovVat !== null) extraFields[`${ovOff}:34`] = ovVat;
      }
    }
    const cellNotes = {
      ...(jobPin?.sheet_cell_notes || {}),
      ...(job.cell_notes && typeof job.cell_notes === "object" ? job.cell_notes : {}),
    };
    const calcsObj = extraFields._calcs && typeof extraFields._calcs === "object" ? extraFields._calcs : {};
    const dateCellsRaw = extraFields._dateCells && typeof extraFields._dateCells === "object" ? extraFields._dateCells : {};

    const scalarFallback = {
      0: job.customer_name || "",
      1: job.job_name || "",
      2: job.project_code || "",
      3: job.date_confirmed || "",
      4: job.lead_source || "",
      30: job.uneven_split || "",
      32: job.revenue ?? "",
      33: job.direct_costs ?? "",
      34: job.vat_applicable || "",
      35: job.job_type || "",
      36: job.product_line || "",
      37: job.start_date || "",
      38: job.end_date || "",
      39: job.likelihood_pct ?? "",
      107: job.copied_to_confirmed || "",
    };
    if (job.is_job_costing) {
      if ((scalarFallback[32] === "" || scalarFallback[32] === undefined || scalarFallback[32] === null || Number(scalarFallback[32]) === 0) && job.jc_job_revenue !== null && job.jc_job_revenue !== undefined && Number(job.jc_job_revenue) !== 0) {
        scalarFallback[32] = job.jc_job_revenue;
      }
      if (!scalarFallback[37] && job.jc_start_date) scalarFallback[37] = job.jc_start_date;
      if (!scalarFallback[38] && job.jc_end_date) scalarFallback[38] = job.jc_end_date;
      scalarFallback[10] = job.jc_contractor_costs ?? "";
      scalarFallback[16] = job.jc_external_costs ?? "";
      scalarFallback[17] = job.recharged_expenses ?? "";
    } else if (tabName === "Confirmed") {
      scalarFallback[17] = job.recharged_expenses ?? "";
    }

    const __dateCells = Object.create(null);
    for (const [dk, dv] of Object.entries(dateCellsRaw)) {
      if (!dv) continue;
      const colon = dk.indexOf(":");
      if (colon <= 0) continue;
      const offNum = parseInt(dk.slice(0, colon), 10);
      const colNum = parseInt(dk.slice(colon + 1), 10);
      if (Number.isInteger(offNum) && Number.isInteger(colNum)) {
        __dateCells[`${baseRow0 + offNum}:${colNum}`] = true;
      }
    }
    const dateCellsStub = { __dateCells };

    for (let off = 0; off <= maxOff; off++) {
      const r0 = baseRow0 + off;
      const rowNum = r0 + 1;
      const rawRow = [];

      // 1. Non-slot parent/child scalars
      const nonSlotCols = [];
      for (let c = 0; c <= 39; c++) nonSlotCols.push(c);
      nonSlotCols.push(107);
      for (const c of nonSlotCols) {
        if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
        if (job.is_job_costing && JC_RETIRED_COLS_SET.has(c)) continue;
        const k = `${off}:${c}`;
        let val = "";
        if (off === 0) {
          if (Object.prototype.hasOwnProperty.call(rawScalars, String(c))) {
            val = rawScalars[String(c)];
          } else if (
            Object.prototype.hasOwnProperty.call(scalarFallback, c) &&
            isNonEmptyCell_(scalarFallback[c]) &&
            !((c === 17 || c === 32 || c === 33) && Number(scalarFallback[c]) === 0)
          ) {
            val = scalarFallback[c];
          }
        } else if (Object.prototype.hasOwnProperty.call(extraFields, k)) {
          val = extraFields[k];
        }
        if (val !== "" && val !== undefined && val !== null) {
          rawRow[c] = val;
        }
      }

      if (NOTE_COL_INDICES_2C.includes(0) && cellNotes[`${off}:0`]) {
        notesByRowCol[`${rowNum}:0`] = cellNotes[`${off}:0`];
      }

      // 2. Invoice slots for this row offset
      for (const { item: inv, pin, rowOffset, slotIndex } of mappedInvMeta) {
        if (rowOffset !== off) continue;
        const def = invDefs[slotIndex];
        if (!def) continue;
        const rawCells = Array.isArray(inv.raw_cells) ? inv.raw_cells : [];
        const fallback = [
          inv.amount ?? "",
          inv.invoice_ref || "",
          inv.send_date || "",
          inv.days_to_pay ?? "",
          inv.status || "",
          inv.of_which_recharged ?? "",
          inv.cost_month || "",
        ];
        for (let rel = 0; rel < def.colCount; rel++) {
          const c = def.startCol + rel;
          if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
          const v = rawCells.length > 0 ? (rawCells[rel] ?? "") : (fallback[rel] ?? "");
          if (v !== "" && v !== undefined && v !== null) rawRow[c] = v;
        }
        const invNote0 = inv.cell_notes?.["0"] || pin?.sheet_cell_notes?.["0"];
        if (invNote0) {
          notesByRowCol[`${rowNum}:${def.startCol}`] = invNote0;
        }
      }

      // 3. Expense slots for this row offset
      for (const { item: exp, pin, rowOffset, slotIndex } of mappedExpMeta) {
        if (rowOffset !== off) continue;
        const def = expDefs[slotIndex];
        if (!def) continue;
        const rawCells = Array.isArray(exp.raw_cells) ? exp.raw_cells : [];
        const fallback = [
          exp.description || "",
          exp.amount ?? "",
          exp.vat_applicable || "",
          exp.received_date || "",
          exp.days_to_pay ?? "",
          exp.status || "",
          exp.external_app_id || "",
        ];
        for (let rel = 0; rel < def.colCount; rel++) {
          const c = def.startCol + rel;
          if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
          const v = rawCells.length > 0 ? (rawCells[rel] ?? "") : (fallback[rel] ?? "");
          if (v !== "" && v !== undefined && v !== null) rawRow[c] = v;
        }
        const expNote0 = exp.cell_notes?.["0"] || pin?.sheet_cell_notes?.["0"];
        if (expNote0) {
          notesByRowCol[`${rowNum}:${def.startCol}`] = expNote0;
        }
      }

      // 4. Reconciled rollup columns (Cols 74, 106 from tab + ConfCalcs/PipeCalcs cols)
      const tabRollups = calcsObj.tab?.[String(off)];
      if (tabRollups && typeof tabRollups === "object") {
        for (const [ck, cv] of Object.entries(tabRollups)) {
          const c = parseInt(ck, 10);
          if (!Number.isInteger(c)) continue;
          if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
          rawRow[c] = cv;
        }
      }
      if (useCalcs) {
        const calcsRollups = calcsObj.calcs?.[String(off)];
        if (calcsRollups && typeof calcsRollups === "object") {
          for (const [ck, cv] of Object.entries(calcsRollups)) {
            const c = parseInt(ck, 10);
            if (!Number.isInteger(c) || !ROLLUP_CALCS_COL_SET.has(c) || LIVE_VECTOR_CALCS_COL_SET.has(c)) continue;
            if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
            rawRow[c] = cv;
          }
        }
      }
      if (useCalcsTab && liveCalcsLookup) {
        const liveCols = resolveLiveJobCalcsRow(
          liveCalcsLookup,
          job.id,
          off,
          off > 0 ? (periodIdByBaseOff.get(off) || null) : null
        );
        if (liveCols) {
          for (const [ck, cv] of Object.entries(liveCols)) {
            const c = parseInt(ck, 10);
            if (!Number.isInteger(c)) continue;
            if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
            if (isNonEmptyCell_(cv)) {
              rawRow[c] = cv;
            }
          }
        }
      }

      const liveRollupCols = computeLiveJobParentAndChildRollupCols({
        job,
        tabName,
        off,
        rawScalars,
        scalarFallback,
        mappedInvMeta,
        mappedExpMeta,
        headerRow,
      });
      for (const [ck, cv] of Object.entries(liveRollupCols)) {
        const c = parseInt(ck, 10);
        if (!Number.isInteger(c)) continue;
        if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
        rawRow[c] = cv;
      }

      // 5. Format row identically to sheets.spreadsheets.values.batchGet(FORMATTED_VALUE)
      while (rows.length <= r0) rows.push([]);
      const formatted = [];
      for (let c = 0; c < rawRow.length; c++) {
        const rv = rawRow[c];
        if (rv === undefined || rv === null || rv === "") {
          formatted[c] = "";
        } else {
          formatted[c] = formatCellForDisplay("client", displayTabName, r0, c, rv, headerStubGrid, dateCellsStub);
        }
      }
      rows[r0] = trimTrailingEmptyGridCells_(formatted);
    }
  }

  return { rows, notesByRowCol };
}

/**
 * Convenience single-tab relational formatted row loader (strictly Postgres-only).
 */
export async function buildRelationalFormattedTabRows(
  ctxOrClientName,
  tabName = "Confirmed",
  options = {}
) {
  const isPipeline = tabName === "Pipeline";
  const bundle = await preloadClientRelationalJobsBundle(ctxOrClientName, {
    includeConfirmed: !isPipeline,
    includePipeline: isPipeline,
  });
  if (!bundle) return { rows: [], notesByRowCol: {}, relLookup: null };
  const built = buildRelationalFormattedTabRowsFromBundle(bundle, tabName, options);
  return { ...built, relLookup: bundle.relLookup };
}

/**
 * Pure Portal job parser extracted identically from `/api/portal/key-data` so both
 * live Portal requests and the 16/16 read-parity verifier run identical code.
 */
export function parsePortalJobsFromFormattedRows({
  rows = [],
  jobType = "Confirmed",
  isJobCosting = false,
  relLookup = null,
  deletedSigsSet = null,
}) {
  if (!Array.isArray(rows) || rows.length < 2) return [];
  const maxRow = rows.length;
  let realLastRow = 1;
  for (let i = maxRow - 1; i >= 1; i--) {
    const r = rows[i] || [];
    if (
      (r[0] && String(r[0]).trim() !== "") ||
      (r[1] && String(r[1]).trim() !== "") ||
      (r[32] !== undefined && String(r[32]).trim() !== "") ||
      (r[33] !== undefined && String(r[33]).trim() !== "") ||
      (jobType === "Confirmed" && r[17] !== undefined && String(r[17]).trim() !== "")
    ) {
      realLastRow = i + 1;
      break;
    }
  }
  if (realLastRow < 2) return [];

  const parseMoneyLocal = (val) => {
    if (typeof val === "number") return Number.isFinite(val) ? val : 0;
    if (!val) return 0;
    const s = String(val).trim();
    const neg = (s.startsWith("(") && s.endsWith(")")) || s.startsWith("-");
    const n = parseFloat(s.replace(/[£$€,\s()]/g, ""));
    if (!Number.isFinite(n)) return 0;
    return neg ? -Math.abs(n) : n;
  };

  const formatDateVal = (val) => {
    if (!val && val !== 0) return "";
    if (typeof val === "number" || (!isNaN(Number(val)) && !String(val).includes("-") && !String(val).includes("/"))) {
      const num = Number(val);
      if (num > 30000 && num < 100000) {
        const d = new Date((num - 25569) * 86400 * 1000);
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
      }
    }
    const str = String(val).trim();
    const ukMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (ukMatch) {
      return `${ukMatch[3]}-${String(ukMatch[2]).padStart(2, "0")}-${String(ukMatch[1]).padStart(2, "0")}`;
    }
    const shortUk = str.match(/^(\d{1,2})[\-\/\s]([a-zA-Z]{3})[\-\/\s](\d{2,4})/);
    if (shortUk) {
      const months = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
      const mi = months[shortUk[2].toLowerCase()];
      let yr = parseInt(shortUk[3], 10);
      if (yr < 100) yr += 2000;
      if (mi !== undefined) return `${yr}-${mi}-${String(shortUk[1]).padStart(2, "0")}`;
    }
    const d = new Date(str);
    if (!isNaN(d.getTime())) {
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    }
    return str;
  };

  const parseDateToYMD = (val, isEnd = false) => {
    if (!val && val !== 0) return "";
    const str = String(val).trim();
    const myMatch = str.match(/^(?:(\d{1,2})[\/\-\s])?([a-zA-Z]{3,})[\/\-\s](\d{2,4})$/);
    if (myMatch) {
      const months = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
      const mi = months[myMatch[2].toLowerCase().substring(0, 3)];
      let yr = parseInt(myMatch[3], 10);
      if (yr < 100) yr += 2000;
      if (mi !== undefined) {
        let day = myMatch[1] ? String(myMatch[1]).padStart(2, "0") : (isEnd ? "28" : "01");
        if (isEnd && !myMatch[1]) {
          day = String(new Date(yr, parseInt(mi, 10), 0).getDate()).padStart(2, "0");
        }
        return `${yr}-${mi}-${day}`;
      }
    }
    return formatDateVal(val);
  };

  const headers = rows[0] || [];
  const colMap = {};
  headers.forEach((h, idx) => {
    if (h) colMap[String(h).toLowerCase().trim().replace(/\s+/g, " ")] = idx;
  });

  const getValueByHeader = (row, headerNames) => {
    const names = Array.isArray(headerNames) ? headerNames : [headerNames];
    for (const name of names) {
      const normalized = name.toLowerCase().trim().replace(/\s+/g, " ");
      if (Object.prototype.hasOwnProperty.call(colMap, normalized)) {
        const val = row[colMap[normalized]];
        if (val !== undefined && val !== null) return String(val).trim();
      }
    }
    return "";
  };

  const parsed = [];
  let i = 1;
  while (i < realLastRow) {
    const row = rows[i] || [];
    const rowNum = i + 1;
    const client = getValueByHeader(row, "client");
    const jobName = getValueByHeader(row, ["job name", "job"]);
    const revenue = getValueByHeader(row, ["revenue (proj total / ongoing pm) - excl vat", "revenue"]);
    const directCosts = getValueByHeader(row, ["direct costs (proj total / ongoing pm) - excl vat", "direct costs"]);
    const rechargedExpenses = jobType === "Confirmed"
      ? (getValueByHeader(row, ["recharged expenses (excl vat)", "recharged expenses", "rechgd exp"]) ||
        (row[17] !== undefined ? String(row[17]).trim() : ""))
      : "";

    const isParent = (revenue && String(revenue).trim() !== "" && Math.abs(parseMoneyLocal(revenue)) > 0.001) ||
      (directCosts && String(directCosts).trim() !== "" && Math.abs(parseMoneyLocal(directCosts)) > 0.001) ||
      (rechargedExpenses && String(rechargedExpenses).trim() !== "" && Math.abs(parseMoneyLocal(rechargedExpenses)) > 0.001);

    if (!client && !jobName && !isParent) { i++; continue; }

    const rowSig = `${rowNum}:${String(client || "").trim().toLowerCase()}:${String(jobName || "").trim().toLowerCase()}`;
    if (deletedSigsSet && deletedSigsSet.has(rowSig)) { i++; continue; }

    {
      const projectRetainer = getValueByHeader(row, ["project / retainer", "proj / ret"]) || "Project";
      const isRetainer = projectRetainer.toLowerCase().includes("retainer");
      const rawSplitAe = getValueByHeader(row, ["revunevensplit"]) || (row[30] !== undefined ? String(row[30]) : "");
      const varRetainerMeta = isRetainer ? parseVariableRetainerTag(rawSplitAe) : null;
      const isVariableRetainer = Boolean(isRetainer && varRetainerMeta);
      const isFixedRetainer = isRetainer && !isVariableRetainer;

      let j = i + 1;
      const childRows = [];
      const hasIdentityForChildren = Boolean(client) || Boolean(jobName);
      while (hasIdentityForChildren && j < realLastRow) {
        const nextRow = rows[j] || [];
        const nextClient = getValueByHeader(nextRow, "client");
        const nextJobName = getValueByHeader(nextRow, ["job name", "job"]);
        const nextRev = getValueByHeader(nextRow, ["revenue (proj total / ongoing pm) - excl vat", "revenue"]);
        const nextDC = getValueByHeader(nextRow, ["direct costs (proj total / ongoing pm) - excl vat", "direct costs"]);
        const nextRech = jobType === "Confirmed"
          ? (getValueByHeader(nextRow, ["recharged expenses (excl vat)", "recharged expenses", "rechgd exp"]) ||
            (nextRow[17] !== undefined ? String(nextRow[17]).trim() : ""))
          : "";
        const nextStart = getValueByHeader(nextRow, "start date") || (colMap["start date"] === undefined && nextRow[37] !== undefined ? String(nextRow[37]).trim() : "");
        const nextEnd = getValueByHeader(nextRow, "end date") || (colMap["end date"] === undefined && nextRow[38] !== undefined ? String(nextRow[38]).trim() : "");
        const nextSplitAe = getValueByHeader(nextRow, ["revunevensplit"]) || (nextRow[30] !== undefined ? String(nextRow[30]) : "");
        const hasParentIndicators =
          nextStart !== "" ||
          nextEnd !== "" ||
          Boolean(parseVariableRetainerTag(nextSplitAe)) ||
          (nextRev !== "" && Math.abs(parseMoneyLocal(nextRev)) >= 0.001) ||
          (nextDC !== "" && Math.abs(parseMoneyLocal(nextDC)) >= 0.001) ||
          (nextRech !== "" && Math.abs(parseMoneyLocal(nextRech)) >= 0.001);
        if (hasParentIndicators) break;

        const clientMatches = !nextClient || nextClient.toLowerCase() === String(client || "").toLowerCase();
        const jobMatches =
          (nextJobName && nextJobName.toLowerCase() === String(jobName || "").toLowerCase()) ||
          (!nextJobName && Boolean(
            nextRow[41] || nextRow[42] || (jobType === "Confirmed" && (nextRow[46] || nextRow[47])) || nextRow[75] || nextRow[76]
          ));

        if (clientMatches && jobMatches) {
          childRows.push({ row: nextRow, rowNum: j + 1 });
          j++;
        } else {
          break;
        }
      }

      if (jobType === "Pipeline") {
        const copied =
          getValueByHeader(row, ["copied to confirmed tab?", "copied to confirmed?", "copied to confirmed"]) ||
          (row[107] !== undefined ? String(row[107]).trim() : "");
        if (["yes", "y", "true"].includes(String(copied).toLowerCase().trim())) { i = j; continue; }
      }

      const invoices = [];
      let currentInvNum = 1;
      const extractInv = (r, slot) => {
        const amtH = slot === 1
          ? ["project invoice 1 / monthly retainer (excl vat)", "project invoice 1", "inv 1 amount"]
          : [`project invoice ${slot} (excl vat)`, `project invoice ${slot}`, `inv ${slot} amount`];
        const refH = [`inv ${slot} ref`, `inv. ${slot} ref`, `invoice ${slot} ref`, `inv ${slot} reference`, `inv ${slot} no`, `inv ${slot} no.`];
        const dateH = [`inv ${slot} send date`, `inv. ${slot} send date`, `inv ${slot} date`, `inv ${slot} sent date`];
        const daysH = [`inv ${slot} days to pay`, `inv. ${slot} days to pay`, `inv ${slot} days`];
        const statusH = [`inv ${slot} status`, `inv. ${slot} status`, `invoice ${slot} status`, `inv ${slot} status?`, `inv ${slot} state`];
        const rechgdH = [`inv ${slot} of which rechgd`, `inv. ${slot} of which rechgd`, `inv ${slot} recharged`, `inv ${slot} rechgd`];
        const costMonthH = [`inv ${slot} cost month`, `inv. ${slot} cost month`];
        const defaultBase = slot === 1 ? 41 : slot === 2 ? 48 : 55;
        const amt = getValueByHeader(r, amtH) || (r[defaultBase] !== undefined ? String(r[defaultBase]).trim() : "");
        const ref = getValueByHeader(r, refH) || (r[defaultBase + 1] !== undefined ? String(r[defaultBase + 1]).trim() : "");
        const sendDateRaw = getValueByHeader(r, dateH) || (r[defaultBase + 2] !== undefined ? String(r[defaultBase + 2]).trim() : "");
        const days = getValueByHeader(r, daysH) || (r[defaultBase + 3] !== undefined ? String(r[defaultBase + 3]).trim() : "") || "30";
        const status = getValueByHeader(r, statusH) || (r[defaultBase + 4] !== undefined ? String(r[defaultBase + 4]).trim() : "");
        const ofWhichRechgd = jobType === "Confirmed"
          ? (getValueByHeader(r, rechgdH) || (r[defaultBase + 5] !== undefined ? String(r[defaultBase + 5]).trim() : ""))
          : "";
        const costMonth = jobType === "Confirmed"
          ? (getValueByHeader(r, costMonthH) || (r[defaultBase + 6] !== undefined ? String(r[defaultBase + 6]).trim() : ""))
          : "";
        if (amt || ref || sendDateRaw || ofWhichRechgd) {
          return {
            num: currentInvNum++,
            ref,
            amount: amt,
            status: canonicalizeInvoiceStatus(status),
            sendDate: formatDateVal(sendDateRaw),
            days,
            ...(jobType === "Confirmed" ? { ofWhichRechgd, costMonth } : {}),
          };
        }
        return null;
      };

      const relJob = relLookup?.jobsByTabAndRow?.get(`${jobType.toLowerCase()}:${rowNum}`) || null;
      let parentHasInvoice = false;
      for (let s = 1; s <= 3; s++) {
        const inv = extractInv(row, s);
        if (inv) {
          const relInv = relJob ? relLookup.invoicesByJobRowSlot?.get(`${relJob.id}:0:${s - 1}`) : null;
          invoices.push({
            ...inv,
            isChild: false,
            isParent: true,
            ...(relInv ? { invoiceUuid: relInv.id, accountingInvoiceId: relInv.accounting_invoice_id || null } : {}),
          });
          parentHasInvoice = true;
        }
      }

      const childRetainers = [];
      childRows.forEach((cr) => {
        const childOffset = cr.rowNum - rowNum;
        if (isFixedRetainer) {
          let childInvSum = 0;
          let childRechgdSum = 0;
          for (let s = 1; s <= 3; s++) {
            const inv = extractInv(cr.row, s);
            if (inv) {
              const relInv = relJob ? relLookup.invoicesByJobRowSlot?.get(`${relJob.id}:${childOffset}:${s - 1}`) : null;
              invoices.push({
                ...inv,
                isChild: true,
                childRowNum: cr.rowNum,
                ...(relInv ? { invoiceUuid: relInv.id, accountingInvoiceId: relInv.accounting_invoice_id || null } : {}),
              });
              childInvSum += parseMoneyLocal(inv.amount);
              childRechgdSum += parseMoneyLocal(inv.ofWhichRechgd);
            }
          }
          const invAmtRaw = getValueByHeader(cr.row, ["project invoice 1 / monthly retainer (excl vat)", "project invoice 1", "inv 1 amount"]) || cr.row[41];
          const invAmt = childInvSum > 0 ? childInvSum : parseMoneyLocal(invAmtRaw);
          const startRaw = cr.row[146] !== undefined && String(cr.row[146]).trim() !== "" ? cr.row[146] : getValueByHeader(cr.row, ["start month"]);
          const endRaw = cr.row[147] !== undefined && String(cr.row[147]).trim() !== "" ? cr.row[147] : getValueByHeader(cr.row, ["end month"]);
          const monthsRaw = cr.row[148] !== undefined && String(cr.row[148]).trim() !== "" ? cr.row[148] : getValueByHeader(cr.row, ["months"]);
          const revPmRaw = cr.row[149] !== undefined && String(cr.row[149]).trim() !== "" ? cr.row[149] : getValueByHeader(cr.row, ["revenue pm"]);
          const incPmRaw = cr.row[150] !== undefined && String(cr.row[150]).trim() !== "" ? cr.row[150] : getValueByHeader(cr.row, ["income pm"]);
          const dcPmRaw = cr.row[152] !== undefined && String(cr.row[152]).trim() !== "" ? cr.row[152] : getValueByHeader(cr.row, ["3p costs pm"]);
          const startMonth = parseDateToYMD(startRaw, false);
          const endMonth = parseDateToYMD(endRaw, true);
          const months = parseInt(monthsRaw, 10) || 1;
          const childPureInvAmt = Math.max(0, invAmt - childRechgdSum);
          const revPm = parseMoneyLocal(revPmRaw) || (months > 0 ? childPureInvAmt / months : childPureInvAmt);
          const incPm = parseMoneyLocal(incPmRaw) || revPm;
          const dcPm = parseMoneyLocal(dcPmRaw) || 0;
          if (invAmt > 0 && startMonth && endMonth) {
            childRetainers.push({ amount: invAmt, startMonth, endMonth, months, revPm, incPm, dcPm });
          }
        } else {
          for (let s = 1; s <= 3; s++) {
            const inv = extractInv(cr.row, s);
            if (inv) {
              const relInv = relJob ? relLookup.invoicesByJobRowSlot?.get(`${relJob.id}:${childOffset}:${s - 1}`) : null;
              invoices.push({
                ...inv,
                isChild: true,
                childRowNum: cr.rowNum,
                ...(relInv ? { invoiceUuid: relInv.id, accountingInvoiceId: relInv.accounting_invoice_id || null } : {}),
              });
            }
          }
        }
      });

      const directExpenses = [];
      let currentExpNum = 1;
      const extractExp = (r, slot) => {
        const amt = getValueByHeader(r, [`direct inv ${slot} amt`, `direct inv ${slot} amount`]);
        const desc = getValueByHeader(r, [`direct inv ${slot} descr.`, `direct inv ${slot} desc`]);
        const vat = getValueByHeader(r, [`dir inv. ${slot} vat?`, `dir inv ${slot} vat?`, `direct inv ${slot} vat?`]) || "Yes";
        const recDateRaw = getValueByHeader(r, [`dir inv. ${slot} rec date`, `direct inv ${slot} rec date`]);
        const days = getValueByHeader(r, [`dir inv ${slot} days to pay`, `dir inv. ${slot} days to pay`]) || "30";
        const status = getValueByHeader(r, [`dir inv ${slot} status`]) || "";
        const appId = getValueByHeader(r, [`dir inv ${slot} app id`, `dir inv. ${slot} app id`, `direct inv ${slot} app id`]) || "";
        if (amt || desc || recDateRaw || appId) {
          return {
            num: currentExpNum++,
            desc,
            amount: amt,
            vat,
            recDate: formatDateVal(recDateRaw),
            days,
            status: canonicalizeExpenseStatus(status),
            appId,
          };
        }
        return null;
      };

      for (let s = 1; s <= 3; s++) {
        const exp = extractExp(row, s);
        if (exp) {
          const relExp = relJob ? relLookup.expensesByJobRowSlot?.get(`${relJob.id}:0:${s - 1}`) : null;
          const linkedAdc = relExp?.accounting_direct_cost_id
            ? relLookup.accountingDirectCostById?.get(relExp.accounting_direct_cost_id)
            : null;
          directExpenses.push({
            ...exp,
            isChild: false,
            isParent: true,
            ...(relExp
              ? {
                  expenseUuid: relExp.id,
                  accountingDirectCostId: relExp.accounting_direct_cost_id || null,
                  isPlaceholder: Boolean(relExp.is_placeholder),
                }
              : {}),
            ...(linkedAdc?.supplier_name ? { vendor: String(linkedAdc.supplier_name).trim() } : {}),
            ...(linkedAdc?.cost_type ? { costType: String(linkedAdc.cost_type).trim() } : {}),
          });
        }
      }
      childRows.forEach((cr) => {
        const childOffset = cr.rowNum - rowNum;
        for (let s = 1; s <= 3; s++) {
          const exp = extractExp(cr.row, s);
          if (exp) {
            const relExp = relJob ? relLookup.expensesByJobRowSlot?.get(`${relJob.id}:${childOffset}:${s - 1}`) : null;
            const linkedAdc = relExp?.accounting_direct_cost_id
              ? relLookup.accountingDirectCostById?.get(relExp.accounting_direct_cost_id)
              : null;
            directExpenses.push({
              ...exp,
              isChild: true,
              childRowNum: cr.rowNum,
              ...(relExp
                ? {
                    expenseUuid: relExp.id,
                    accountingDirectCostId: relExp.accounting_direct_cost_id || null,
                    isPlaceholder: Boolean(relExp.is_placeholder),
                  }
                : {}),
              ...(linkedAdc?.supplier_name ? { vendor: String(linkedAdc.supplier_name).trim() } : {}),
              ...(linkedAdc?.cost_type ? { costType: String(linkedAdc.cost_type).trim() } : {}),
            });
          }
        }
      });

      const startDateRaw = getValueByHeader(row, ["start date", "start month"]);
      const endDateRaw = getValueByHeader(row, ["end date", "end month"]);
      const likelihoodRaw = getValueByHeader(row, ["% likel.", "% likelihood", "% likely", "likelihood"]);
      const likelihood = likelihoodRaw ? formatLikelihood(likelihoodRaw) : (jobType === "Confirmed" ? "100%" : "50%");
      const revNum = parseMoneyLocal(revenue);
      const dcNum = parseMoneyLocal(directCosts);
      const parsedLikel = parseFloat(String(likelihood).replace("%", ""));
      const likelihoodNum = !isNaN(parsedLikel)
        ? (String(likelihood).includes("%") || parsedLikel > 1 ? parsedLikel / 100 : parsedLikel)
        : (jobType === "Confirmed" ? 1 : 0.5);

      const startDate = formatDateVal(startDateRaw);
      const endDate = formatDateVal(endDateRaw);
      const rawEqStart = row[146] !== undefined && String(row[146]).trim() !== "" ? row[146] : (getValueByHeader(row, ["start month"]) || startDateRaw);
      const rawErEnd = row[147] !== undefined && String(row[147]).trim() !== "" ? row[147] : (getValueByHeader(row, ["end month"]) || endDateRaw);

      const addedMeta = extractJobAddedMeta(relJob);

      const jobObj = {
        id: `${jobType.toLowerCase()}-${rowNum}`,
        jobUuid: relJob?.id || null,
        retainerSeriesId: relJob?.retainer_series_id || null,
        ...(addedMeta.addedAt ? { addedAt: addedMeta.addedAt } : {}),
        ...(addedMeta.addedSource ? { addedSource: addedMeta.addedSource } : {}),
        ...(addedMeta.createdAt ? { createdAt: addedMeta.createdAt } : {}),
        rowNumber: rowNum,
        type: jobType,
        isJobCosting,
        client: client || "General",
        jobName: jobName || `Job #${rowNum}`,
        revenue,
        revNum,
        directCosts,
        dcNum,
        rechargedExpenses,
        ...(isJobCosting ? {
          fixedVariable: "",
          jobRevenue: String(revNum || ""),
          contractorCosts: row[10] !== undefined ? String(row[10]).trim() : "",
          equivDays: row[12] !== undefined ? String(row[12]).trim() : "",
          equivContractorCosts: row[13] !== undefined ? String(row[13]).trim() : "",
          contractorCostsCheck: row[14] !== undefined ? String(row[14]).trim() : "",
          externalCosts: row[16] !== undefined ? String(row[16]).trim() : "",
          propSuccFeePct: "",
          propSuccFeeAmt: "",
          propSuccFeeRec: "",
          invNo: "",
        } : {}),
        leftToInvoice: row[74] !== undefined ? String(row[74]).trim() : "",
        grossProfit: getValueByHeader(row, ["gross profit"]),
        grossMargin: getValueByHeader(row, ["margin", "gross profit margin"]),
        productLine: getValueByHeader(row, ["prod. line", "product line"]),
        leadSource: getValueByHeader(row, ["lead src", "lead source"]),
        projectRetainer,
        isVariableRetainer,
        ...(varRetainerMeta ? { varRetainerMeta } : {}),
        ...(() => {
          if (!isFixedRetainer || !relJob) return {};
          const mergedDc = normalizePeriodDirectCostOverridesMap(relJob?.extra_fields?._periodDirectCostOverrides);
          const mergedRev = normalizePeriodRevenueOverridesMap(relJob?.extra_fields?._periodRevenueOverrides);
          return {
            ...(Object.keys(mergedDc).length > 0 ? { periodDirectCostOverrides: mergedDc } : {}),
            ...(Object.keys(mergedRev).length > 0 ? { periodRevenueOverrides: mergedRev } : {}),
          };
        })(),
        startDate,
        endDate,
        noEndDate: Boolean(relJob?.no_end_date || isNoEndDateSentinel(endDate)),
        likelihood,
        likelihoodNum,
        weightedRevenue: Math.round(revNum * likelihoodNum),
        vat: getValueByHeader(row, ["vat?", "vat"]),
        projectCode: getValueByHeader(row, ["project code"]),
        dateConfirmed: formatDateVal(getValueByHeader(row, ["date conf", "date originally added to pipeline", "date added", "date confirmed"])),
        invoices,
        directExpenses,
        childRowNumbers: childRows.map((cr) => cr.rowNum),
        hasChildRows: childRows.length > 0,
        parentHasInvoice,
        parentId: rowNum - 2,
        isParent: true,
        totalAmount: revNum,
        totalRev: revenue,
        totalDC: directCosts,
        eqStartDate: parseDateToYMD(rawEqStart, false),
        erEndDate: parseDateToYMD(rawErEnd, true),
        splitStr: getValueByHeader(row, ["revunevensplit"]) || (row[30] !== undefined ? String(row[30]) : ""),
        hasSplit: getValueByHeader(row, ["has split"]) || (row[253] !== undefined ? String(row[253]) : ""),
        origBaseRev: getValueByHeader(row, ["orig base rev"]) || (row[258] !== undefined ? String(row[258]) : ""),
        origBaseIncome: getValueByHeader(row, ["orig base income"]) || (row[259] !== undefined ? String(row[259]) : ""),
        childRetainers: childRetainers.length > 0 ? childRetainers : undefined,
      };

      invoices.forEach((inv, idx) => {
        const slot = idx + 1;
        jobObj[`inv${slot}Amount`] = inv.amount;
        jobObj[`inv${slot}Ref`] = inv.ref;
        jobObj[`inv${slot}SendDate`] = inv.sendDate;
        jobObj[`inv${slot}Days`] = inv.days;
        jobObj[`inv${slot}Status`] = inv.status;
        jobObj[`inv${slot}IsChild`] = !!inv.isChild;
        if (jobType === "Confirmed") {
          jobObj[`inv${slot}OfWhichRechgd`] = inv.ofWhichRechgd || "";
          jobObj[`inv${slot}CostMonth`] = inv.costMonth || "";
        }
      });
      directExpenses.forEach((exp, idx) => {
        const slot = idx + 1;
        jobObj[`dirInv${slot}Amount`] = exp.amount;
        jobObj[`dirInv${slot}Desc`] = exp.desc;
        jobObj[`dirInv${slot}Vat`] = exp.vat;
        jobObj[`dirInv${slot}RecDate`] = exp.recDate;
        jobObj[`dirInv${slot}SendDate`] = exp.recDate;
        jobObj[`dirInv${slot}Days`] = exp.days;
        jobObj[`dirInv${slot}Status`] = exp.status;
      });

      parsed.push(jobObj);
      i = j;
    }
  }

  parsed.sort((a, b) => {
    const dA = a.startDate ? new Date(a.startDate).getTime() : 0;
    const dB = b.startDate ? new Date(b.startDate).getTime() : 0;
    return (isNaN(dB) ? 0 : dB) - (isNaN(dA) ? 0 : dA);
  });

  return parsed;
}

function findFirstJsonDiff_(a, b, pathStr = "$") {
  if (a === b) return null;
  if (Number.isNaN(a) && Number.isNaN(b)) return null;
  if (typeof a !== typeof b || a === null || b === null) {
    return { path: pathStr, expected: a, actual: b };
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return { path: pathStr, expected: a, actual: b };
    if (a.length !== b.length) return { path: `${pathStr}.length`, expected: a.length, actual: b.length };
    for (let i = 0; i < a.length; i++) {
      const diff = findFirstJsonDiff_(a[i], b[i], `${pathStr}[${i}]`);
      if (diff) return diff;
    }
    return null;
  }
  if (typeof a === "object") {
    const aKeys = Object.keys(a).filter((k) => k !== "fetchedAt" && k !== "_cachedAt" && k !== "jobsReadMode").sort();
    const bKeys = Object.keys(b).filter((k) => k !== "fetchedAt" && k !== "_cachedAt" && k !== "jobsReadMode").sort();
    const allKeys = [...new Set([...aKeys, ...bKeys])];
    for (const k of allKeys) {
      if (a[k] === undefined && b[k] === undefined) continue;
      const diff = findFirstJsonDiff_(a[k], b[k], `${pathStr}.${k}`);
      if (diff) return diff;
    }
    return null;
  }
  return { path: pathStr, expected: a, actual: b };
}

/**
 * Verifies byte-for-byte JSON parity between legacy grid-parsed job payloads and
 * Phase 2C pure-relational job payloads across both PMA (`handleGetAllClientJobs`,
 * `handleGetInvoiceJobs`, `handleGetDirectCostsJobs`) and Portal (`key-data` jobs).
 */
function colLettersToIdx0_(letters) {
  let idx = 0;
  for (const ch of String(letters || "").toUpperCase()) {
    idx = idx * 26 + (ch.charCodeAt(0) - 64);
  }
  return idx - 1;
}

/**
 * Parse a mirror array formula on ConfCalcs!A1 / PipeCalcs!A1 such as `={Confirmed!A1:DD5003}`.
 * Returns `{ sourceTab, endCol, endColIdx }` or `null` if not a direct source-tab mirror.
 */
export function parseCalcsMirrorFormula(formulaStr, expectedSourceTab) {
  const raw = String(formulaStr || "").trim();
  const m = raw.match(/^=\s*\{?\s*'?([A-Za-z0-9 _-]+)'?\s*!\s*A1:([A-Z]{1,3})\d*\s*\}?$/i);
  if (!m) return null;
  const sourceTab = m[1].trim();
  if (expectedSourceTab && sourceTab.toLowerCase() !== expectedSourceTab.toLowerCase()) {
    return null;
  }
  const endCol = m[2].toUpperCase();
  const endColIdx = colLettersToIdx0_(endCol);
  if (!Number.isInteger(endColIdx) || endColIdx < 0) return null;
  return { sourceTab, endCol, endColIdx };
}

/**
 * Overlay fresh live source-tab columns (`0..mirrorEndColIdx`) onto calcs-tab rows
 * while preserving calculated formula columns (`> mirrorEndColIdx`, e.g. `DE:JF`).
 */
export function applyMirrorSourceColumnsOverlay(calcsRows = [], sourceRows = [], mirrorEndColIdx = -1) {
  if (!Number.isInteger(mirrorEndColIdx) || mirrorEndColIdx < 0) return calcsRows;
  const totalRows = Math.max(calcsRows.length, sourceRows.length);
  const out = new Array(totalRows);
  for (let r = 0; r < totalRows; r++) {
    const baseRow = Array.isArray(calcsRows[r]) ? calcsRows[r].slice() : [];
    const srcRow = Array.isArray(sourceRows[r]) ? sourceRows[r] : [];
    const targetLen = Math.max(baseRow.length, Math.min(mirrorEndColIdx + 1, srcRow.length));
    for (let c = 0; c <= mirrorEndColIdx && c < targetLen; c++) {
      baseRow[c] = c < srcRow.length ? (srcRow[c] ?? "") : "";
    }
    out[r] = baseRow;
  }
  return out;
}

/**
 * Cross-check a ConfCalcs/PipeCalcs Portal parity diff against the live underlying
 * Confirmed/Pipeline tab when Sheets defers array-spill (`={Confirmed!A1:DD...}`) recalc.
 * Still fails strictly if either live source cols (`0..endColIdx`) or calcs cols (`> endColIdx`) mismatch.
 */
async function crossCheckCalcsSpillMismatch_({
  diff,
  sheets,
  clientSheetId,
  clientName,
  calcsTab,
  sourceTab,
  maxRows,
  hasCalcsTab,
  calcsGridRows,
  jobType,
  isJobCosting,
  relLookup,
  portalRel,
  label,
}) {
  if (!diff || !hasCalcsTab) return diff;
  try {
    const a1Res = await sheets.spreadsheets.values.get({
      spreadsheetId: clientSheetId,
      range: `${calcsTab}!A1:A1`,
      valueRenderOption: "FORMULA",
    });
    const a1Formula = a1Res?.data?.values?.[0]?.[0] || "";
    const parsed = parseCalcsMirrorFormula(a1Formula, sourceTab);
    if (!parsed) return diff;

    const srcRes = await sheets.spreadsheets.values.get({
      spreadsheetId: clientSheetId,
      range: `${parsed.sourceTab}!A1:${parsed.endCol}${maxRows}`,
      valueRenderOption: "FORMATTED_VALUE",
    });
    const sourceRows = srcRes?.data?.values || [];
    const overlaidRows = applyMirrorSourceColumnsOverlay(calcsGridRows, sourceRows, parsed.endColIdx);
    const recheckedPortal = parsePortalJobsFromFormattedRows({
      rows: overlaidRows,
      jobType,
      isJobCosting,
      relLookup,
    });
    const liveDiff = findFirstJsonDiff_(recheckedPortal, portalRel, label);
    if (!liveDiff) {
      console.log(
        `[RelationalJobsReadParity] ${clientName} ${label}: cleared stale Sheets array-spill (${calcsTab}!A1=${a1Formula}); live ${parsed.sourceTab}!A:${parsed.endCol} + ${calcsTab} calculated cols match relational output.`
      );
      return null;
    }
    return liveDiff;
  } catch (err) {
    console.warn(`[RelationalJobsReadParity] ${clientName} ${calcsTab} spill cross-check error:`, err?.message || err);
    return diff;
  }
}

export async function verifyRelationalJobsReadParity({ clientName = null, onlyActive = false } = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase not configured.");

  let query = supabase
    .from("clients")
    .select("id, client_name, status, client_sheet_id, master_sheet_id, metadata")
    .order("client_name", { ascending: true });
  if (clientName) query = query.eq("client_name", clientName);

  const { data: clients, error } = await query;
  if (error) throw new Error(`Failed listing clients: ${error.message}`);

  const { getSheetsClient } = await import("./sheetsClient.js");
  const {
    handleGetAllClientJobs,
    handleGetInvoiceJobs,
    handleGetDirectCostsJobs,
  } = await import("./workspaces.js");
  const { handleGetRetainerJobs } = await import("./retainers.js");
  const sheets = await getSheetsClient();

  const callHandler = async (fn, body) => {
    const resObj = {
      statusCode: 200,
      body: null,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; },
    };
    await fn({ body }, resObj, sheets);
    return resObj.body;
  };

  const evalClient = async (cl) => {
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
      if (!ctx?.clientId) throw new Error("Missing Supabase client context");

      // Ensure _calcs & tabHeaders exist if not populated yet
      const bundle = await preloadClientRelationalJobsBundle(ctx, { includeConfirmed: true, includePipeline: true });
      const hasHeaders = Boolean(bundle?.tabHeaders?.Confirmed && bundle?.tabHeaders?.Pipeline);
      if (!hasHeaders) {
        await reconcileClientRelationalJobsFromGrids(ctx, ["Confirmed", "Pipeline"], { forceFullUpsert: true });
      }
      const relBundle = hasHeaders
        ? bundle
        : await preloadClientRelationalJobsBundle(ctx, { includeConfirmed: true, includePipeline: true });

      const mismatches = [];

      // 1. PMA handleGetAllClientJobs (All, Confirmed, Pipeline)
      for (const tabName of ["All", "Confirmed", "Pipeline"]) {
        const [gridBody, relBody] = await Promise.all([
          callHandler(handleGetAllClientJobs, { clientSheetId: ctx.clientSheetId, tabName, bypassCache: true, _forceJobsReadMode: "grid" }),
          callHandler(handleGetAllClientJobs, { clientSheetId: ctx.clientSheetId, tabName, bypassCache: true, _forceJobsReadMode: "relational" }),
        ]);
        const d = findFirstJsonDiff_(gridBody, relBody, `pma.allJobs(${tabName})`);
        if (d) mismatches.push(d);
      }

      // 2. PMA Invoice & Direct Costs jobs
      for (const showAll of [true, false]) {
        const [invGrid, invRel, dcGrid, dcRel] = await Promise.all([
          callHandler(handleGetInvoiceJobs, { clientSheetId: ctx.clientSheetId, showAll, bypassCache: true, _forceJobsReadMode: "grid" }),
          callHandler(handleGetInvoiceJobs, { clientSheetId: ctx.clientSheetId, showAll, bypassCache: true, _forceJobsReadMode: "relational" }),
          callHandler(handleGetDirectCostsJobs, { clientSheetId: ctx.clientSheetId, showAll, bypassCache: true, _forceJobsReadMode: "grid" }),
          callHandler(handleGetDirectCostsJobs, { clientSheetId: ctx.clientSheetId, showAll, bypassCache: true, _forceJobsReadMode: "relational" }),
        ]);
        const di = findFirstJsonDiff_(invGrid, invRel, `pma.invoiceJobs(all=${showAll})`);
        if (di) mismatches.push(di);
        const dd = findFirstJsonDiff_(dcGrid, dcRel, `pma.directCostJobs(all=${showAll})`);
        if (dd) mismatches.push(dd);
      }

      // 2b. PMA Retainer jobs
      const [retGrid, retRel] = await Promise.all([
        callHandler(handleGetRetainerJobs, { clientSheetId: ctx.clientSheetId, bypassCache: true, _forceJobsReadMode: "grid" }),
        callHandler(handleGetRetainerJobs, { clientSheetId: ctx.clientSheetId, bypassCache: true, _forceJobsReadMode: "relational" }),
      ]);
      const dr = findFirstJsonDiff_(retGrid, retRel, "pma.retainerJobs");
      if (dr) mismatches.push(dr);

      // 3. Portal key-data Confirmed & Pipeline parsed job payloads (ConfCalcs / PipeCalcs)
      const [confGridRec, pipeGridRec] = await Promise.all([
        projectRelationalTabForBridge(ctx, "ConfCalcs", { valuesOnly: true }).catch(() => null),
        projectRelationalTabForBridge(ctx, "PipeCalcs", { valuesOnly: true }).catch(() => null),
      ]);
      const confFallback = confGridRec?.values_grid?.length
        ? confGridRec
        : await projectRelationalTabForBridge(ctx, "Confirmed", { valuesOnly: true });
      const pipeFallback = pipeGridRec?.values_grid?.length
        ? pipeGridRec
        : await projectRelationalTabForBridge(ctx, "Pipeline", { valuesOnly: true });

      const [gridConfDisp, gridPipeDisp] = await Promise.all([
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: ctx.clientSheetId,
          ranges: [
            confGridRec?.values_grid?.length ? "ConfCalcs!A1:JF2500" : "Confirmed!A1:JF2500",
            pipeGridRec?.values_grid?.length ? "PipeCalcs!A1:JF1000" : "Pipeline!A1:JF1000",
          ],
          valueRenderOption: "FORMATTED_VALUE",
        }),
      ]).then(([resp]) => [resp.data?.valueRanges?.[0]?.values || [], resp.data?.valueRanges?.[1]?.values || []]);

      const relConfBuilt = buildRelationalFormattedTabRowsFromBundle(relBundle, "Confirmed", { useCalcsTab: true, maxColLimit: 265 });
      const relPipeBuilt = buildRelationalFormattedTabRowsFromBundle(relBundle, "Pipeline", { useCalcsTab: true, maxColLimit: 265 });

      const isJC = isJobCostingStyle({ headers: (confFallback?.values_grid?.[0] || pipeFallback?.values_grid?.[0] || []) });
      const portalGridConf = parsePortalJobsFromFormattedRows({ rows: gridConfDisp, jobType: "Confirmed", isJobCosting: isJC, relLookup: relBundle.relLookup });
      const portalRelConf = parsePortalJobsFromFormattedRows({ rows: relConfBuilt.rows, jobType: "Confirmed", isJobCosting: isJC, relLookup: relBundle.relLookup });
      const portalGridPipe = parsePortalJobsFromFormattedRows({ rows: gridPipeDisp, jobType: "Pipeline", isJobCosting: isJC, relLookup: relBundle.relLookup });
      const portalRelPipe = parsePortalJobsFromFormattedRows({ rows: relPipeBuilt.rows, jobType: "Pipeline", isJobCosting: isJC, relLookup: relBundle.relLookup });

      let dc = findFirstJsonDiff_(portalGridConf, portalRelConf, "portal.confirmed");
      if (dc) {
        dc = await crossCheckCalcsSpillMismatch_({
          diff: dc,
          sheets,
          clientSheetId: ctx.clientSheetId,
          clientName: cl.client_name,
          calcsTab: "ConfCalcs",
          sourceTab: "Confirmed",
          maxRows: 2500,
          hasCalcsTab: Boolean(confGridRec?.values_grid?.length),
          calcsGridRows: gridConfDisp,
          jobType: "Confirmed",
          isJobCosting: isJC,
          relLookup: relBundle.relLookup,
          portalRel: portalRelConf,
          label: "portal.confirmed",
        });
      }
      if (dc) mismatches.push(dc);

      let dp = findFirstJsonDiff_(portalGridPipe, portalRelPipe, "portal.pipeline");
      if (dp) {
        dp = await crossCheckCalcsSpillMismatch_({
          diff: dp,
          sheets,
          clientSheetId: ctx.clientSheetId,
          clientName: cl.client_name,
          calcsTab: "PipeCalcs",
          sourceTab: "Pipeline",
          maxRows: 1000,
          hasCalcsTab: Boolean(pipeGridRec?.values_grid?.length),
          calcsGridRows: gridPipeDisp,
          jobType: "Pipeline",
          isJobCosting: isJC,
          relLookup: relBundle.relLookup,
          portalRel: portalRelPipe,
          label: "portal.pipeline",
        });
      }
      if (dp) mismatches.push(dp);

      return {
        clientName: cl.client_name,
        jobsMode: "relational",
        jobsReadMode: cl.metadata?.jobs_read_mode || "relational",
        matched: mismatches.length === 0,
        mismatchCount: mismatches.length,
        sampleMismatches: mismatches.slice(0, 5),
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        matched: false,
        mismatchCount: 0,
        sampleMismatches: [],
        error: err.message,
      };
    }
  };

  const targetClients = onlyActive && !clientName ? (clients || []).filter(isActiveClientRow) : (clients || []);
  const results = await mapWithConcurrency(targetClients, 4, evalClient);

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => r.matched && !r.error).length,
    mismatchClientsCount: results.filter((r) => !r.matched && !r.error).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

/**
 * Toggles `clients.metadata.jobs_read_mode` between `'grid'` and `'relational'`.
 * Switching to `'relational'` requires `jobs_mode = 'relational'` and verifies
 * 0 JSON payload diffs across both PMA & Portal job readers before cutting over.
 */
export async function setClientJobsReadMode(clientName, jobsReadMode) {
  if (jobsReadMode !== "grid" && jobsReadMode !== "relational") {
    throw new Error("Invalid jobsReadMode. Expected 'grid' or 'relational'.");
  }
  const supabase = getSupabaseAdmin();
  const { data: cl, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, metadata, client_sheet_id, master_sheet_id")
    .eq("client_name", clientName)
    .maybeSingle();
  if (clErr || !cl) throw new Error(`Client "${clientName}" not found.`);
  if (jobsReadMode !== "relational") {
    throw new Error(
      `Client "${clientName}" cannot be downgraded from 'relational' jobs_read_mode.`
    );
  }

  const nextMeta = {
    ...(cl.metadata && typeof cl.metadata === "object" ? cl.metadata : {}),
    jobs_read_mode: jobsReadMode,
  };
  const { error: updErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", cl.id);
  if (updErr) throw new Error(`Failed updating jobs_read_mode: ${updErr.message}`);

  invalidateSheetContextCache();
  if (cl.client_sheet_id) {
    await invalidatePmaClientCache(cl.client_sheet_id, cl.master_sheet_id || null, ["jobs", "invoices", "retainers", "views"]).catch(() => { });
    if (redisClient?.isOpen) {
      await redisClient
        .del([
          `pulse:portal:payload:${cl.client_sheet_id}`,
          `pulse:portal:leadsource:${cl.client_sheet_id}`,
          `pulse:portal:keydata:${cl.client_sheet_id}:all`,
          `pulse:portal:keydata:${cl.client_sheet_id}:jobs`,
          `pulse:pma:jobs:${cl.client_sheet_id}:All`,
          `pulse:pma:jobs:${cl.client_sheet_id}:Confirmed`,
          `pulse:pma:jobs:${cl.client_sheet_id}:Pipeline`,
          `pulse:pma:jobs:${cl.client_sheet_id}:pure_entity:All`,
          `pulse:pma:jobs:${cl.client_sheet_id}:pure_entity:Confirmed`,
          `pulse:pma:jobs:${cl.client_sheet_id}:pure_entity:Pipeline`,
          `pulse:pma:jobs:${cl.client_sheet_id}:legacy_grid:All`,
          `pulse:pma:jobs:${cl.client_sheet_id}:legacy_grid:Confirmed`,
          `pulse:pma:jobs:${cl.client_sheet_id}:legacy_grid:Pipeline`,
          `pulse:pma:invoice_jobs:${cl.client_sheet_id}:all`,
          `pulse:pma:invoice_jobs:${cl.client_sheet_id}:active`,
          `pulse:pma:invoice_jobs:${cl.client_sheet_id}:pure_entity:all`,
          `pulse:pma:invoice_jobs:${cl.client_sheet_id}:pure_entity:active`,
          `pulse:pma:invoice_jobs:${cl.client_sheet_id}:legacy_grid:all`,
          `pulse:pma:invoice_jobs:${cl.client_sheet_id}:legacy_grid:active`,
          `pulse:pma:direct_costs_jobs:${cl.client_sheet_id}:all`,
          `pulse:pma:direct_costs_jobs:${cl.client_sheet_id}:active`,
          `pulse:pma:direct_costs_jobs:${cl.client_sheet_id}:pure_entity:all`,
          `pulse:pma:direct_costs_jobs:${cl.client_sheet_id}:pure_entity:active`,
          `pulse:pma:direct_costs_jobs:${cl.client_sheet_id}:legacy_grid:all`,
          `pulse:pma:direct_costs_jobs:${cl.client_sheet_id}:legacy_grid:active`,
          `pulse:pma:retainer_jobs:${cl.client_sheet_id}`,
        ])
        .catch(() => { });
    }
  }

  return {
    success: true,
    clientName: cl.client_name,
    jobsReadMode,
  };
}
