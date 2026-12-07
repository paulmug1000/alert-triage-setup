/**
 * ============================================================================
 * PULSE PHASE 9: BLUEPRINT-FREE JOB CUSTOM FORMULA SYNC SERVICE
 * ============================================================================
 * Evaluates live Excel/Sheets formulas stored in `pulse_jobs`,
 * `pulse_job_invoices`, and `pulse_job_expenses` (`custom_formulas` /
 * `field_formulas` — e.g. `=AG19/2`, `=BY43+CF43+CM43`, `=eomonth(AL115,0)+1`,
 * `=I2`, `=F2`, `=G2`) in `pure_relational` mode with ZERO blueprint queries
 * and ZERO Google Sheets API calls.
 *
 * Updates ONLY columns/slots explicitly owned by an active `"="` formula when
 * their evaluated value changes, preserving all non-formula fields, notes,
 * `_externalLinks`, `retainer_series_id`, and external-tab formula values.
 * ============================================================================
 */

import {
  preloadClientRelationalJobsBundle,
  buildCanonicalJobTabHeaderRow,
  projectPhase8ModelToTabGrid,
  buildPhase8PlacedJobsList_,
} from "./relationalJobsService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { evaluateJobCostingTabFormulasInMemory } from "./nativeGridWorkspace.js";
import { JOB_COL_TO_FIELD, INVOICE_REL_TO_FIELD, EXPENSE_REL_TO_FIELD } from "./phase8BridgeLayoutService.js";
import { resolveStage2WriteMode_ } from "./masterEngineCore.js";
import {
  compileJobEntityA1FormulaToSemantic,
  evaluateJobSemanticFormulasInMemory,
  getCompilerJobColToFieldMap,
  getCompilerJobFieldToColMap,
} from "./sheetBridge/sheetBridgeFormulaCompiler.js";
import { isNoEndDateSentinel, toSheetDateFormat } from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/relationalJobFormulaSyncService.js must never run in browser code.");
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SHEET_ERROR_PREFIX_RE = /^#(REF!|ERROR!|NAME\?|VALUE!|DIV\/0!|N\/A|NUM!|NULL!)/i;

const JOB_NUMERIC_COLS = new Set([8, 9, 10, 16, 17, 19, 32, 33, 39]);
const JOB_DATE_COLS = new Set([3, 5, 6, 37, 38]);

const INV_SLOT_START_COLS = [41, 48, 55];
const EXP_SLOT_START_COLS = [75, 82, 89];

function isFormulaStr_(v) {
  return typeof v === "string" && v.trim().startsWith("=");
}

function isSheetErrorVal_(v) {
  if (typeof v === "number") return !Number.isFinite(v);
  if (typeof v !== "string") return false;
  const s = v.trim();
  if (!s) return false;
  return SHEET_ERROR_PREFIX_RE.test(s) || s.toUpperCase() === "NAN";
}

function clone2D_(grid) {
  if (!Array.isArray(grid)) return [];
  return grid.map((r) => (Array.isArray(r) ? [...r] : []));
}

function parseNumDefault_(val, fallback = 0) {
  if (val === undefined || val === null || val === "") return fallback;
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  const s = String(val).trim();
  if (!s) return fallback;
  const pct = s.endsWith("%");
  const cleaned = s.replace(/[£$€,\s%]/g, "");
  if (!cleaned) return fallback;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return fallback;
  return pct ? num / 100 : num;
}

function parseNullableNum_(val) {
  if (val === undefined || val === null || val === "") return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  const s = String(val).trim();
  if (!s) return null;
  const pct = s.endsWith("%");
  const cleaned = s.replace(/[£$€,\s%]/g, "");
  if (!cleaned) return null;
  const num = Number(cleaned);
  if (!Number.isFinite(num)) return null;
  return pct ? num / 100 : num;
}

function parseNullableLik_(val) {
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

function parseCellDateText_(val) {
  if (val === undefined || val === null || val === "") return "";
  if (typeof val === "number" && Number.isFinite(val) && val > 25000 && val < 90000) {
    const d = new Date(Math.round((val - 25569) * 86400 * 1000));
    if (!Number.isNaN(d.getTime())) {
      return toSheetDateFormat(new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    }
  }
  if (typeof val === "string") {
    const s = val.trim();
    if (/^\d{5}(?:\.\d+)?$/.test(s)) {
      const n = Number(s);
      if (n > 25000 && n < 90000) {
        const d = new Date(Math.round((n - 25569) * 86400 * 1000));
        if (!Number.isNaN(d.getTime())) {
          return toSheetDateFormat(new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
        }
      }
    }
    return s;
  }
  return String(val).trim();
}

function valuesEqualLoose_(a, b, { isDateCol = false } = {}) {
  const na = a === undefined || a === null ? "" : a;
  const nb = b === undefined || b === null ? "" : b;
  if (na === nb) return true;
  if (typeof na === "number" && typeof nb === "number") {
    return Math.abs(na - nb) <= 1e-9;
  }
  if (isDateCol) {
    const da = parseCellDateText_(na);
    const db = parseCellDateText_(nb);
    if (da && db && da === db) return true;
  }
  return String(na).trim() === String(nb).trim();
}

/**
 * Returns `true` if `custom_formulas` or `field_formulas` contains at least one
 * active `"="` spreadsheet formula (excluding `"fg:"` formatting entries).
 */
export function hasActiveEqualsFormula_(customFormulas = null, fieldFormulas = null, semanticFormulas = null) {
  for (const map of [customFormulas, fieldFormulas, semanticFormulas]) {
    if (!map || typeof map !== "object") continue;
    for (const [k, v] of Object.entries(map)) {
      if (PROTOTYPE_KEYS.has(k) || k.startsWith("fg:")) continue;
      if (k === "_child" && map === semanticFormulas && v && typeof v === "object") {
        for (const [ck, cv] of Object.entries(v)) {
          if (!PROTOTYPE_KEYS.has(ck) && isFormulaStr_(cv)) return true;
        }
        continue;
      }
      if (k.startsWith("_")) continue;
      if (isFormulaStr_(v)) return true;
    }
  }
  return false;
}

const JOB_COMPILER_COLS_INV = {
  amount: 0,
  invoice_ref: 1,
  send_date: 2,
  days_to_pay: 3,
  status: 4,
  of_which_recharged: 5,
  cost_month: 6,
};

const JOB_COMPILER_COLS_EXP = {
  description: 0,
  amount: 1,
  vat_applicable: 2,
  received_date: 3,
  date: 3,
  days_to_pay: 4,
  status: 5,
  external_app_id: 6,
};

function mayNeedOrdinalSemanticRefresh_(existingSem) {
  return !existingSem || /@\{(?:inv|exp)\.\d+\./.test(existingSem);
}

function shouldAcceptCompiledSemantic_(existingSem, nextSem) {
  if (!nextSem) return false;
  if (!existingSem) return true;
  if (existingSem === nextSem) return false;
  if (!/@\{(?:inv|exp)\.\d+\./.test(existingSem) || !/@\{(?:inv|exp)\.\d+\./.test(nextSem)) return false;
  const mask = (s) => String(s).replace(/@\{(inv|exp)\.\d+\./g, "@{$1.#.");
  return mask(existingSem) === mask(nextSem);
}

function buildPureEntityFormulaStatesForTab_({
  tabName,
  placedJobs,
  isJobCostingDefault,
}) {
  const peerByRow1 = new Map();
  for (const pj of placedJobs) {
    const isJc = isJobCostingDefault || Boolean(pj.job?.is_job_costing);
    const invIdBySlotParent = new Map();
    const expIdBySlotParent = new Map();
    const invIdByRowAndSlot = new Map();
    const expIdByRowAndSlot = new Map();
    for (const m of pj.mappedInvMeta || []) {
      const r1 = pj.baseRow + (Number(m.rowOffset) || 0);
      if (!invIdByRowAndSlot.has(r1)) invIdByRowAndSlot.set(r1, new Map());
      invIdByRowAndSlot.get(r1).set(m.slotIndex, m.item?.id);
      if ((Number(m.rowOffset) || 0) === 0) invIdBySlotParent.set(m.slotIndex, m.item?.id);
    }
    for (const m of pj.mappedExpMeta || []) {
      const r1 = pj.baseRow + (Number(m.rowOffset) || 0);
      if (!expIdByRowAndSlot.has(r1)) expIdByRowAndSlot.set(r1, new Map());
      expIdByRowAndSlot.get(r1).set(m.slotIndex, m.item?.id);
      if ((Number(m.rowOffset) || 0) === 0) expIdBySlotParent.set(m.slotIndex, m.item?.id);
    }
    peerByRow1.set(pj.baseRow, {
      entityType: "job",
      jobId: pj.job?.id,
      isJobCosting: isJc,
      invIdBySlot: invIdBySlotParent,
      expIdBySlot: expIdBySlotParent,
    });
    for (const p of pj.periods || []) {
      const pIdx = Number(p.period_index);
      const off = Number.isInteger(pIdx) && pj.periodBaseOffByIdx?.has(pIdx) ? pj.periodBaseOffByIdx.get(pIdx) : pIdx + 1;
      const pRow1 = pj.baseRow + off;
      if (!peerByRow1.has(pRow1)) {
        peerByRow1.set(pRow1, {
          entityType: "retainer_period",
          jobId: pj.job?.id,
          periodId: p.id,
          isJobCosting: isJc,
          invIdBySlot: invIdByRowAndSlot.get(pRow1) || new Map(),
          expIdBySlot: expIdByRowAndSlot.get(pRow1) || new Map(),
        });
      }
    }
    for (let off = 1; off <= Math.max(0, Number(pj.maxChild) || 0); off++) {
      const cRow1 = pj.baseRow + off;
      if (!peerByRow1.has(cRow1)) {
        peerByRow1.set(cRow1, {
          entityType: "child_row",
          jobId: pj.job?.id,
          isJobCosting: isJc,
          invIdBySlot: invIdByRowAndSlot.get(cRow1) || new Map(),
          expIdBySlot: expIdByRowAndSlot.get(cRow1) || new Map(),
        });
      }
    }
  }

  const states = [];
  const jobsById = new Map();
  const invsById = new Map();
  const expsById = new Map();
  const periodsById = new Map();
  const invByOrderByJobId = new Map();
  const expByOrderByJobId = new Map();
  const hasExplicitSlotOrder_ = (v) =>
    v !== null && v !== undefined && v !== "" && Number.isInteger(Number(v)) && Number(v) >= 0;
  const resolveUniqueSlotOrders_ = (metaList) => {
    const used = new Set();
    let nextFree = 0;
    return (metaList || []).map((m) => {
      const rawOrder = m?.item?.slot_order;
      if (hasExplicitSlotOrder_(rawOrder)) {
        const n = Number(rawOrder);
        if (!used.has(n)) {
          used.add(n);
          return n;
        }
      }
      while (used.has(nextFree)) nextFree++;
      used.add(nextFree);
      return nextFree++;
    });
  };

  for (const pj of placedJobs) {
    const job = pj.job;
    const isJc = isJobCostingDefault || Boolean(job?.is_job_costing);
    const colToField = getCompilerJobColToFieldMap(isJc);
    const clonedJob = {
      ...job,
      raw_scalars: job.raw_scalars && typeof job.raw_scalars === "object" ? { ...job.raw_scalars } : {},
      extra_fields: job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {},
      semantic_formulas: job.semantic_formulas && typeof job.semantic_formulas === "object" ? { ...job.semantic_formulas } : {},
    };
    if (clonedJob.semantic_formulas._exact) {
      clonedJob.semantic_formulas._exact = { ...clonedJob.semantic_formulas._exact };
    }
    if (clonedJob.semantic_formulas._computed) {
      clonedJob.semantic_formulas._computed = { ...clonedJob.semantic_formulas._computed };
    }

    const invResolvedOrders = resolveUniqueSlotOrders_(pj.mappedInvMeta);
    const expResolvedOrders = resolveUniqueSlotOrders_(pj.mappedExpMeta);
    const invPlacements = (pj.mappedInvMeta || []).map((m, idx) => ({
      invoice: { ...m.item, slot_order: invResolvedOrders[idx] },
      rowNum: pj.baseRow + (Number(m.rowOffset) || 0),
      rowOffset: Number(m.rowOffset) || 0,
      slotIndex: Number(m.slotIndex) || 0,
    }));
    const expPlacements = (pj.mappedExpMeta || []).map((m, idx) => ({
      expense: { ...m.item, slot_order: expResolvedOrders[idx] },
      rowNum: pj.baseRow + (Number(m.rowOffset) || 0),
      rowOffset: Number(m.rowOffset) || 0,
      slotIndex: Number(m.slotIndex) || 0,
    }));

    // Auto-compile legacy `field_formulas` and `custom_formulas` (`0:col`), plus self-heal drifted ordinal `@{inv|exp.<N>}` refs
    for (const [fName, expr] of Object.entries(job.field_formulas || {})) {
      if (PROTOTYPE_KEYS.has(fName) || fName.startsWith("_") || !isFormulaStr_(expr)) continue;
      const prevSem = clonedJob.semantic_formulas[fName];
      if (mayNeedOrdinalSemanticRefresh_(prevSem)) {
        const comp = compileJobEntityA1FormulaToSemantic(expr, {
          tabName,
          isJobCosting: isJc,
          entityType: "job",
          parentRow1: pj.baseRow,
          invPlacements,
          expPlacements,
          peerByRow1,
        });
        if (
          comp.ok &&
          (comp.kind === "semantic" || comp.kind === "literal") &&
          shouldAcceptCompiledSemantic_(prevSem, comp.semanticFormula)
        ) {
          clonedJob.semantic_formulas[fName] = comp.semanticFormula;
        }
      }
    }
    for (const [k, expr] of Object.entries(job.custom_formulas || {})) {
      if (PROTOTYPE_KEYS.has(k) || k.startsWith("fg:") || !isFormulaStr_(expr)) continue;
      const colon = k.indexOf(":");
      if (colon <= 0) continue;
      const off = parseInt(k.slice(0, colon), 10);
      const col = parseInt(k.slice(colon + 1), 10);
      if (!Number.isInteger(off) || off < 0 || !Number.isInteger(col)) continue;
      const fName = colToField[col];
      if (!fName || PROTOTYPE_KEYS.has(fName)) continue;
      if (off === 0) {
        const prevSem = clonedJob.semantic_formulas[fName];
        if (mayNeedOrdinalSemanticRefresh_(prevSem)) {
          const comp = compileJobEntityA1FormulaToSemantic(expr, {
            tabName,
            isJobCosting: isJc,
            entityType: "job",
            parentRow1: pj.baseRow,
            invPlacements,
            expPlacements,
            peerByRow1,
          });
          if (
            comp.ok &&
            (comp.kind === "semantic" || comp.kind === "literal") &&
            shouldAcceptCompiledSemantic_(prevSem, comp.semanticFormula)
          ) {
            clonedJob.semantic_formulas[fName] = comp.semanticFormula;
          }
        }
      } else {
        const prevChildSem = clonedJob.semantic_formulas?._child?.[k];
        if (mayNeedOrdinalSemanticRefresh_(prevChildSem)) {
          const comp = compileJobEntityA1FormulaToSemantic(expr, {
            tabName,
            isJobCosting: isJc,
            entityType: "job",
            parentRow1: pj.baseRow + off,
            invPlacements,
            expPlacements,
            peerByRow1,
          });
          if (
            comp.ok &&
            (comp.kind === "semantic" || comp.kind === "literal") &&
            shouldAcceptCompiledSemantic_(prevChildSem, comp.semanticFormula)
          ) {
            if (!clonedJob.semantic_formulas._child || typeof clonedJob.semantic_formulas._child !== "object") {
              clonedJob.semantic_formulas._child = {};
            }
            clonedJob.semantic_formulas._child[k] = comp.semanticFormula;
          }
        }
      }
    }

    const jobInvByOrder = new Map();
    const clonedInvs = (pj.mappedInvMeta || []).map((m, idx) => {
      const inv = m.item;
      const ord = invResolvedOrders[idx];
      const cloned = {
        ...inv,
        slot_order: ord,
        raw_cells: Array.isArray(inv.raw_cells) ? [...inv.raw_cells] : [],
        semantic_formulas: inv.semantic_formulas && typeof inv.semantic_formulas === "object" ? { ...inv.semantic_formulas } : {},
      };
      if (cloned.semantic_formulas._exact) cloned.semantic_formulas._exact = { ...cloned.semantic_formulas._exact };
      const r1 = pj.baseRow + (Number(m.rowOffset) || 0);
      for (const [fName, expr] of Object.entries(inv.field_formulas || {})) {
        if (!PROTOTYPE_KEYS.has(fName) && !fName.startsWith("_") && isFormulaStr_(expr)) {
          const prevSem = cloned.semantic_formulas[fName];
          if (!mayNeedOrdinalSemanticRefresh_(prevSem)) continue;
          const comp = compileJobEntityA1FormulaToSemantic(expr, {
            tabName,
            isJobCosting: isJc,
            entityType: "job_invoice",
            parentRow1: pj.baseRow,
            itemRow1: r1,
            slotIndex: m.slotIndex,
            invPlacements,
            expPlacements,
            peerByRow1,
          });
          if (
            comp.ok &&
            (comp.kind === "semantic" || comp.kind === "literal") &&
            shouldAcceptCompiledSemantic_(prevSem, comp.semanticFormula)
          ) {
            cloned.semantic_formulas[fName] = comp.semanticFormula;
          }
        }
      }
      for (const [k, expr] of Object.entries(inv.custom_formulas || {})) {
        if (PROTOTYPE_KEYS.has(k) || k.startsWith("fg:") || !isFormulaStr_(expr)) continue;
        const rel = parseInt(k, 10);
        const fName = INVOICE_REL_TO_FIELD.get(rel);
        const prevSem = fName ? cloned.semantic_formulas[fName] : undefined;
        if (!fName || !mayNeedOrdinalSemanticRefresh_(prevSem)) continue;
        const comp = compileJobEntityA1FormulaToSemantic(expr, {
          tabName,
          isJobCosting: isJc,
          entityType: "job_invoice",
          parentRow1: pj.baseRow,
          itemRow1: r1,
          slotIndex: m.slotIndex,
          invPlacements,
          expPlacements,
          peerByRow1,
        });
        if (
          comp.ok &&
          (comp.kind === "semantic" || comp.kind === "literal") &&
          shouldAcceptCompiledSemantic_(prevSem, comp.semanticFormula)
        ) {
          cloned.semantic_formulas[fName] = comp.semanticFormula;
        }
      }
      if (cloned.id) invsById.set(cloned.id, cloned);
      jobInvByOrder.set(ord, cloned);
      return { cloned, orig: inv, rowOffset: m.rowOffset, slotIndex: m.slotIndex };
    });

    const jobExpByOrder = new Map();
    const clonedExps = (pj.mappedExpMeta || []).map((m, idx) => {
      const exp = m.item;
      const ord = expResolvedOrders[idx];
      const cloned = {
        ...exp,
        slot_order: ord,
        raw_cells: Array.isArray(exp.raw_cells) ? [...exp.raw_cells] : [],
        semantic_formulas: exp.semantic_formulas && typeof exp.semantic_formulas === "object" ? { ...exp.semantic_formulas } : {},
      };
      if (cloned.semantic_formulas._exact) cloned.semantic_formulas._exact = { ...cloned.semantic_formulas._exact };
      const r1 = pj.baseRow + (Number(m.rowOffset) || 0);
      for (const [fName, expr] of Object.entries(exp.field_formulas || {})) {
        if (!PROTOTYPE_KEYS.has(fName) && !fName.startsWith("_") && isFormulaStr_(expr)) {
          const prevSem = cloned.semantic_formulas[fName];
          if (!mayNeedOrdinalSemanticRefresh_(prevSem)) continue;
          const comp = compileJobEntityA1FormulaToSemantic(expr, {
            tabName,
            isJobCosting: isJc,
            entityType: "job_expense",
            parentRow1: pj.baseRow,
            itemRow1: r1,
            slotIndex: m.slotIndex,
            invPlacements,
            expPlacements,
            peerByRow1,
          });
          if (
            comp.ok &&
            (comp.kind === "semantic" || comp.kind === "literal") &&
            shouldAcceptCompiledSemantic_(prevSem, comp.semanticFormula)
          ) {
            cloned.semantic_formulas[fName] = comp.semanticFormula;
          }
        }
      }
      for (const [k, expr] of Object.entries(exp.custom_formulas || {})) {
        if (PROTOTYPE_KEYS.has(k) || k.startsWith("fg:") || !isFormulaStr_(expr)) continue;
        const rel = parseInt(k, 10);
        const fName = EXPENSE_REL_TO_FIELD.get(rel);
        const prevSem = fName ? cloned.semantic_formulas[fName] : undefined;
        if (!fName || !mayNeedOrdinalSemanticRefresh_(prevSem)) continue;
        const comp = compileJobEntityA1FormulaToSemantic(expr, {
          tabName,
          isJobCosting: isJc,
          entityType: "job_expense",
          parentRow1: pj.baseRow,
          itemRow1: r1,
          slotIndex: m.slotIndex,
          invPlacements,
          expPlacements,
          peerByRow1,
        });
        if (
          comp.ok &&
          (comp.kind === "semantic" || comp.kind === "literal") &&
          shouldAcceptCompiledSemantic_(prevSem, comp.semanticFormula)
        ) {
          cloned.semantic_formulas[fName] = comp.semanticFormula;
        }
      }
      if (cloned.id) expsById.set(cloned.id, cloned);
      jobExpByOrder.set(ord, cloned);
      return { cloned, orig: exp, rowOffset: m.rowOffset, slotIndex: m.slotIndex };
    });

    const clonedPeriods = (pj.periods || []).map((p) => {
      const cloned = {
        ...p,
        semantic_formulas: p.semantic_formulas && typeof p.semantic_formulas === "object" ? { ...p.semantic_formulas } : {},
      };
      if (cloned.id) periodsById.set(cloned.id, cloned);
      return cloned;
    });

    if (clonedJob.id) {
      jobsById.set(clonedJob.id, clonedJob);
      invByOrderByJobId.set(clonedJob.id, jobInvByOrder);
      expByOrderByJobId.set(clonedJob.id, jobExpByOrder);
    }
    states.push({
      pj,
      isJc,
      origJob: job,
      clonedJob,
      clonedInvs,
      clonedExps,
      clonedPeriods,
    });
  }

  return {
    states,
    peerData: { jobsById, invsById, expsById, periodsById, invByOrderByJobId, expByOrderByJobId },
  };
}

function collectFormulaKeysForEntity_(customFormulas = null, fieldFormulas = null, fieldToKeyFn = null) {
  const keys = new Set();
  if (customFormulas && typeof customFormulas === "object") {
    for (const [k, v] of Object.entries(customFormulas)) {
      if (!PROTOTYPE_KEYS.has(k) && !k.startsWith("fg:") && isFormulaStr_(v)) {
        keys.add(k);
      }
    }
  }
  if (fieldFormulas && typeof fieldFormulas === "object" && typeof fieldToKeyFn === "function") {
    for (const [fName, v] of Object.entries(fieldFormulas)) {
      if (!PROTOTYPE_KEYS.has(fName) && isFormulaStr_(v)) {
        const mappedKey = fieldToKeyFn(fName);
        if (mappedKey) keys.add(mappedKey);
      }
    }
  }
  return keys;
}

/**
 * Re-evaluates active `"="` custom formulas across `Confirmed` / `Pipeline`
 * strictly from normalized relational tables (`pulse_jobs`, `pulse_job_invoices`,
 * `pulse_job_expenses`, `tenant_key_info`, and optional `retainerPeriods`),
 * with zero blueprint reads and zero Google Sheets calls.
 */
export async function syncRelationalJobCustomFormulasDirect_(
  supabase,
  ctx,
  tabNames = ["Confirmed", "Pipeline"]
) {
  const emptyRes = { updatedJobs: 0, updatedInvoices: 0, updatedExpenses: 0 };
  if (!supabase || !ctx?.clientId) return emptyRes;

  const reqSet = new Set(
    (Array.isArray(tabNames) ? tabNames : [tabNames])
      .map((t) => String(t || "").trim())
      .filter((t) => t === "Confirmed" || t === "Pipeline")
  );
  if (reqSet.size === 0) return emptyRes;

  const includeConfirmed = reqSet.has("Confirmed");
  const includePipeline = reqSet.has("Pipeline");

  const [jobsBundle, tki] = await Promise.all([
    preloadClientRelationalJobsBundle(ctx, { includeConfirmed, includePipeline }),
    loadTenantKeyInfo(ctx.clientId, { supabase }).catch(() => null),
  ]);
  if (!jobsBundle) return emptyRes;

  let totalUpdatedJobs = 0;
  let totalUpdatedInvoices = 0;
  let totalUpdatedExpenses = 0;
  const nowIso = new Date().toISOString();

  for (const tabName of reqSet) {
    const jobs = tabName === "Pipeline" ? jobsBundle.jobsByTab?.Pipeline || [] : jobsBundle.jobsByTab?.Confirmed || [];
    if (jobs.length === 0) continue;

    // Fast path: skip tab if no job, invoice, or expense has any active "=" formula
    let anyActiveFormula = false;
    for (const job of jobs) {
      if (hasActiveEqualsFormula_(job.custom_formulas, job.field_formulas, job.semantic_formulas)) {
        anyActiveFormula = true;
        break;
      }
      for (const inv of jobsBundle.invoicesByJobId?.get(job.id) || []) {
        if (hasActiveEqualsFormula_(inv.custom_formulas, inv.field_formulas, inv.semantic_formulas)) {
          anyActiveFormula = true;
          break;
        }
      }
      if (anyActiveFormula) break;
      for (const exp of jobsBundle.expensesByJobId?.get(job.id) || []) {
        if (hasActiveEqualsFormula_(exp.custom_formulas, exp.field_formulas, exp.semantic_formulas)) {
          anyActiveFormula = true;
          break;
        }
      }
      if (anyActiveFormula) break;
    }
    if (!anyActiveFormula) continue;

    const isJobCosting =
      String(tki?.job_costing_style || "").trim().toLowerCase() === "jobcosting" ||
      jobs.some((j) => Boolean(j?.is_job_costing));

    const bridgeLayoutByEntityKey = jobsBundle.bridgeLayoutByTab?.[tabName] || null;
    const placedJobs = buildPhase8PlacedJobsList_({
      jobs,
      invoicesByJobId: jobsBundle.invoicesByJobId,
      expensesByJobId: jobsBundle.expensesByJobId,
      retainerPeriodsByJobId: jobsBundle.retainerPeriodsByJobId,
      seriesById: jobsBundle.relLookup?.seriesById,
      bridgeLayoutByEntityKey,
      tabName,
    });

    if (resolveStage2WriteMode_(ctx) === "pure_entity") {
      const { states, peerData } = buildPureEntityFormulaStatesForTab_({
        tabName,
        placedJobs,
        isJobCostingDefault: isJobCosting,
      });

      const jobUpdates = [];
      const invUpdates = [];
      const expUpdates = [];

      for (const st of states) {
        const evalRes = evaluateJobSemanticFormulasInMemory({
          job: st.clonedJob,
          invoices: st.clonedInvs.map((x) => x.cloned),
          expenses: st.clonedExps.map((x) => x.cloned),
          retainerPeriods: st.clonedPeriods,
          tenantKeyInfo: tki || {},
          peerData,
        });

        const evJob = evalRes.job;
        if (evJob.id) peerData.jobsById.set(evJob.id, evJob);
        const pInvByOrd = evJob.id ? peerData.invByOrderByJobId?.get(evJob.id) : null;
        for (const evInv of evalRes.invoices || []) {
          if (evInv.id) peerData.invsById.set(evInv.id, evInv);
          if (pInvByOrd && Number.isInteger(Number(evInv.slot_order))) {
            pInvByOrd.set(Number(evInv.slot_order), evInv);
          }
        }
        const pExpByOrd = evJob.id ? peerData.expByOrderByJobId?.get(evJob.id) : null;
        for (const evExp of evalRes.expenses || []) {
          if (evExp.id) peerData.expsById.set(evExp.id, evExp);
          if (pExpByOrd && Number.isInteger(Number(evExp.slot_order))) {
            pExpByOrd.set(Number(evExp.slot_order), evExp);
          }
        }
        const jobPatch = {};
        const scalarColsToCheck = [
          "revenue",
          "direct_costs",
          "recharged_expenses",
          "jc_job_revenue",
          "jc_likelihood_input",
          "jc_contractor_costs",
          "jc_external_costs",
          "jc_prop_succ_fee_pct",
          "likelihood_pct",
          "date_confirmed",
          "start_date",
          "end_date",
          "jc_start_date",
          "jc_end_date",
          "jc_fixed_variable",
          "jc_prop_succ_fee_rec",
          "jc_inv_no",
        ];
        const fieldToCol = getCompilerJobFieldToColMap(st.isJc);
        const nextScalars = { ...evJob.raw_scalars };
        let scalarsChanged = JSON.stringify(st.origJob.raw_scalars || {}) !== JSON.stringify(nextScalars);
        const origExtraObj =
          st.origJob.extra_fields && typeof st.origJob.extra_fields === "object" ? st.origJob.extra_fields : {};
        const nextExtra = { ...evJob.extra_fields };
        let extraChanged = false;
        const childSem = evJob.semantic_formulas?._child;
        if (childSem && typeof childSem === "object") {
          const singleEval = await import("./semanticFormulaService.js");
          const colToFieldJc = getCompilerJobColToFieldMap(st.isJc);
          const CHILD_COL_ORDER = [5, 6, 7, 8, 9, 16, 17, 19, 12, 13, 10, 14, 20, 32, 33, 37, 38];
          const colRank = (c) => {
            const idx = CHILD_COL_ORDER.indexOf(c);
            return idx === -1 ? 100 + c : idx;
          };
          const childEntries = [];
          for (const [k, semExpr] of Object.entries(childSem)) {
            if (PROTOTYPE_KEYS.has(k) || typeof semExpr !== "string" || !semExpr.trim().startsWith("=")) continue;
            const colon = k.indexOf(":");
            if (colon <= 0) continue;
            const off = parseInt(k.slice(0, colon), 10);
            const col = parseInt(k.slice(colon + 1), 10);
            if (!Number.isInteger(off) || off < 1 || !Number.isInteger(col)) continue;
            childEntries.push({ k, off, col, semExpr });
          }
          childEntries.sort((a, b) => a.off - b.off || colRank(a.col) - colRank(b.col) || a.col - b.col);

          // Seed formula-driven child keys before multi-pass evaluation so stale prior values
          // (e.g. from parent-leak pollution) cannot feed circular/reverse column references on Pass 1.
          for (const { k } of childEntries) {
            delete nextExtra[k];
          }

          for (let pass = 0; pass < 4 && childEntries.length > 0; pass++) {
            let passChanged = false;
            for (const { k, off, col, semExpr } of childEntries) {
              const cRes = singleEval.evaluateSemanticFormula(semExpr, (refKey) => {
                const parts = String(refKey || "").split(".");
                if (parts.some((p) => PROTOTYPE_KEYS.has(p))) return 0;
                if (parts[0] === "keyinfo" && parts.length === 2) return tki?.[parts[1]] ?? "";
                if (parts[0] === "job" && parts.length === 2) {
                  const refCol = fieldToCol[parts[1]];
                  return Number.isInteger(refCol) ? (nextExtra[`${off}:${refCol}`] ?? "") : "";
                }
                if (parts[0] === "job_ref" && parts.length === 3) return peerData.jobsById.get(parts[1])?.[parts[2]] ?? "";
                if (parts[0] === "period_ref" && parts.length === 3) return peerData.periodsById.get(parts[1])?.[parts[2]] ?? "";
                if (parts[0] === "inv_ref" && parts.length === 3) return peerData.invsById.get(parts[1])?.[parts[2]] ?? "";
                if (parts[0] === "exp_ref" && parts.length === 3) {
                  const f = parts[2] === "date" ? "received_date" : parts[2];
                  return peerData.expsById.get(parts[1])?.[f] ?? "";
                }
                return "";
              });
              if (!cRes.ok || isSheetErrorVal_(cRes.value)) continue;
              const fName = colToFieldJc[col] || "";
              const isDateCol = /date/i.test(fName);
              const normVal = isDateCol && typeof cRes.value === "number" ? parseCellDateText_(cRes.value) : cRes.value;
              const hadKey = Object.prototype.hasOwnProperty.call(nextExtra, k);
              const prevVal = hadKey ? nextExtra[k] : "";
              const shouldDelete = normVal === "" || normVal === null || normVal === undefined;
              if (shouldDelete) {
                if (hadKey) {
                  delete nextExtra[k];
                  passChanged = true;
                }
              } else if (!hadKey || !valuesEqualLoose_(prevVal, normVal, { isDateCol })) {
                nextExtra[k] = normVal;
                passChanged = true;
              }
            }
            if (!passChanged) break;
          }

          const extraKeys = new Set([...Object.keys(origExtraObj), ...Object.keys(nextExtra)]);
          for (const ek of extraKeys) {
            if (PROTOTYPE_KEYS.has(ek)) continue;
            const hasOrig = Object.prototype.hasOwnProperty.call(origExtraObj, ek);
            const hasNext = Object.prototype.hasOwnProperty.call(nextExtra, ek);
            if (hasOrig !== hasNext) {
              extraChanged = true;
              break;
            }
            const colon = ek.indexOf(":");
            const col = colon > 0 ? parseInt(ek.slice(colon + 1), 10) : -1;
            const isDateCol = /date/i.test(colToFieldJc[col] || "");
            if (!valuesEqualLoose_(origExtraObj[ek], nextExtra[ek], { isDateCol })) {
              extraChanged = true;
              break;
            }
          }
        }

        for (const fName of scalarColsToCheck) {
          const origV = st.origJob[fName];
          const nextV = evJob[fName];
          const same =
            typeof origV === "number" && typeof nextV === "number"
              ? Math.abs(origV - nextV) <= 1e-9
              : valuesEqualLoose_(origV ?? "", nextV ?? "", { isDateCol: /date/i.test(fName) });
          if (!same) {
            jobPatch[fName] = nextV;
            if (fName === "end_date") {
              const nextNoEnd = isNoEndDateSentinel(nextV);
              if (Boolean(st.origJob.no_end_date) !== nextNoEnd) jobPatch.no_end_date = nextNoEnd;
            }
          }
          const cIdx = fieldToCol[fName];
          if (Number.isInteger(cIdx) && typeof evJob.semantic_formulas?.[fName] === "string" && evJob.semantic_formulas[fName].startsWith("=")) {
            const exactNum = evJob.semantic_formulas?._exact?.[fName];
            const compatVal = typeof exactNum === "number" && Number.isFinite(exactNum) ? exactNum : nextV;
            if (compatVal === "" || compatVal === null || compatVal === undefined) {
              if (Object.prototype.hasOwnProperty.call(nextScalars, String(cIdx))) {
                delete nextScalars[String(cIdx)];
                scalarsChanged = true;
              }
            } else if (!valuesEqualLoose_(nextScalars[String(cIdx)], compatVal, { isDateCol: /date/i.test(fName) })) {
              nextScalars[String(cIdx)] = compatVal;
              scalarsChanged = true;
            }
          }
        }
        if (JSON.stringify(st.origJob.semantic_formulas || {}) !== JSON.stringify(evJob.semantic_formulas || {})) {
          jobPatch.semantic_formulas = evJob.semantic_formulas;
        }
        if (scalarsChanged) jobPatch.raw_scalars = nextScalars;
        if (extraChanged) jobPatch.extra_fields = nextExtra;
        if (Object.keys(jobPatch).length > 0) {
          jobUpdates.push({ id: st.origJob.id, patch: { ...jobPatch, updated_at: nowIso } });
        }

        const evalInvById = new Map(evalRes.invoices.map((x) => [x.id, x]));
        for (const itemState of st.clonedInvs) {
          const evInv = evalInvById.get(itemState.orig.id);
          if (!evInv) continue;
          const patch = {};
          const prevRaw = Array.isArray(itemState.orig.raw_cells) ? [...itemState.orig.raw_cells] : [];
          const colCount = tabName === "Pipeline" && itemState.slotIndex === 2 ? 5 : 7;
          while (prevRaw.length < colCount) prevRaw.push("");
          const nextRaw = [...prevRaw];
          let rawChanged = false;

          for (const [fName, rel] of Object.entries(JOB_COMPILER_COLS_INV)) {
            if (rel >= colCount) continue;
            const origV = itemState.orig[fName];
            const nextV = evInv[fName];
            const same =
              typeof origV === "number" && typeof nextV === "number"
                ? Math.abs(origV - nextV) <= 1e-9
                : valuesEqualLoose_(origV ?? "", nextV ?? "", { isDateCol: rel === 2 });
            if (!same) patch[fName] = nextV;
            if (typeof evInv.semantic_formulas?.[fName] === "string" && evInv.semantic_formulas[fName].startsWith("=")) {
              const exactNum = evInv.semantic_formulas?._exact?.[fName];
              const compatVal = typeof exactNum === "number" && Number.isFinite(exactNum) ? exactNum : (nextV ?? "");
              if (!valuesEqualLoose_(nextRaw[rel], compatVal, { isDateCol: rel === 2 })) {
                nextRaw[rel] = compatVal;
                rawChanged = true;
              }
            }
          }
          if (JSON.stringify(itemState.orig.semantic_formulas || {}) !== JSON.stringify(evInv.semantic_formulas || {})) {
            patch.semantic_formulas = evInv.semantic_formulas;
          }
          if (rawChanged) patch.raw_cells = nextRaw;
          if (Object.keys(patch).length > 0) {
            invUpdates.push({ id: itemState.orig.id, patch: { ...patch, updated_at: nowIso } });
          }
        }

        const evalExpById = new Map(evalRes.expenses.map((x) => [x.id, x]));
        for (const itemState of st.clonedExps) {
          const evExp = evalExpById.get(itemState.orig.id);
          if (!evExp) continue;
          const patch = {};
          const prevRaw = Array.isArray(itemState.orig.raw_cells) ? [...itemState.orig.raw_cells] : [];
          while (prevRaw.length < 7) prevRaw.push("");
          const nextRaw = [...prevRaw];
          let rawChanged = false;

          for (const [fName, rel] of Object.entries(JOB_COMPILER_COLS_EXP)) {
            const sqlField = fName === "date" ? "received_date" : fName;
            if (fName === "date") continue;
            const origV = itemState.orig[sqlField];
            const nextV = evExp[sqlField];
            const same =
              typeof origV === "number" && typeof nextV === "number"
                ? Math.abs(origV - nextV) <= 1e-9
                : valuesEqualLoose_(origV ?? "", nextV ?? "", { isDateCol: rel === 3 });
            if (!same) patch[sqlField] = nextV;
            const semKey = fName === "received_date" && evExp.semantic_formulas?.date ? "date" : sqlField;
            if (typeof evExp.semantic_formulas?.[semKey] === "string" && evExp.semantic_formulas[semKey].startsWith("=")) {
              const exactNum = evExp.semantic_formulas?._exact?.[sqlField];
              const compatVal = typeof exactNum === "number" && Number.isFinite(exactNum) ? exactNum : (nextV ?? "");
              if (!valuesEqualLoose_(nextRaw[rel], compatVal, { isDateCol: rel === 3 })) {
                nextRaw[rel] = compatVal;
                rawChanged = true;
              }
            }
          }
          if (JSON.stringify(itemState.orig.semantic_formulas || {}) !== JSON.stringify(evExp.semantic_formulas || {})) {
            patch.semantic_formulas = evExp.semantic_formulas;
          }
          if (rawChanged) patch.raw_cells = nextRaw;
          if (Object.keys(patch).length > 0) {
            expUpdates.push({ id: itemState.orig.id, patch: { ...patch, updated_at: nowIso } });
          }
        }
      }

      for (const u of jobUpdates) {
        const { error } = await supabase.from("pulse_jobs").update(u.patch).eq("client_id", ctx.clientId).eq("id", u.id);
        if (error) throw new Error(`Failed updating formula-derived pulse_jobs row: ${error.message}`);
        totalUpdatedJobs++;
      }
      for (const u of invUpdates) {
        const { error } = await supabase.from("pulse_job_invoices").update(u.patch).eq("client_id", ctx.clientId).eq("id", u.id);
        if (error) throw new Error(`Failed updating formula-derived pulse_job_invoices row: ${error.message}`);
        totalUpdatedInvoices++;
      }
      for (const u of expUpdates) {
        const { error } = await supabase.from("pulse_job_expenses").update(u.patch).eq("client_id", ctx.clientId).eq("id", u.id);
        if (error) throw new Error(`Failed updating formula-derived pulse_job_expenses row: ${error.message}`);
        totalUpdatedExpenses++;
      }
      continue;
    }

    const headerRow = buildCanonicalJobTabHeaderRow(tabName, { isJobCosting });
    const projected = projectPhase8ModelToTabGrid({
      tabName,
      jobs,
      invoicesByJobId: jobsBundle.invoicesByJobId,
      expensesByJobId: jobsBundle.expensesByJobId,
      retainerPeriodsByJobId: jobsBundle.retainerPeriodsByJobId,
      seriesById: jobsBundle.relLookup?.seriesById,
      bridgeLayoutByEntityKey,
      baseValuesGrid: [headerRow],
      baseFormulasGrid: [],
      baseNotesGrid: {},
    });

    const beforeValues = clone2D_(projected.valuesGrid);
    const formulasGrid = projected.formulasGrid || [];
    const tabObj = {
      name: tabName,
      valuesGrid: clone2D_(projected.valuesGrid),
      formulasGrid,
      notesGrid: projected.notesGrid || {},
    };

    await evaluateJobCostingTabFormulasInMemory(
      ctx,
      { _tenantKeyInfo: tki || {} },
      tabObj
    );

    const evalValues = tabObj.valuesGrid || [];

    // Fail-closed error guard: restore prior non-error cached values if a formula evaluates to #REF!/#ERROR!/NaN
    let blockedErrorCount = 0;
    for (let r = 1; r < formulasGrid.length; r++) {
      const fRow = formulasGrid[r];
      if (!Array.isArray(fRow)) continue;
      for (let c = 0; c < fRow.length; c++) {
        if (!isFormulaStr_(fRow[c])) continue;
        const nextV = evalValues[r]?.[c];
        const prevV = beforeValues[r]?.[c];
        if (isSheetErrorVal_(nextV) && prevV !== undefined && prevV !== null && prevV !== "" && !isSheetErrorVal_(prevV)) {
          if (!evalValues[r]) evalValues[r] = [];
          evalValues[r][c] = prevV;
          blockedErrorCount++;
        }
      }
    }
    if (blockedErrorCount > 0) {
      console.warn(
        `[relationalJobFormulaSyncService] Blocked ${blockedErrorCount} formula error cell(s) on ${ctx.clientName} [${tabName}], preserving prior values.`
      );
    }

    const jobUpdates = [];
    const invUpdates = [];
    const expUpdates = [];

    for (const pj of placedJobs) {
      const { job, baseRow, mappedInvMeta, mappedExpMeta } = pj;
      const baseR0 = baseRow - 1;
      if (!Number.isInteger(baseR0) || baseR0 < 1) continue;

      // 1. Check job-level formula-owned columns (row_offset 0 and child offsets > 0)
      if (hasActiveEqualsFormula_(job.custom_formulas, job.field_formulas)) {
        const jobFormulaKeys = collectFormulaKeysForEntity_(
          job.custom_formulas,
          job.field_formulas,
          (fName) => {
            const c = [...JOB_COL_TO_FIELD.entries()].find(([, fn]) => fn === fName)?.[0];
            return c !== undefined ? `0:${c}` : null;
          }
        );

        const nextScalars =
          job.raw_scalars && typeof job.raw_scalars === "object" && !Array.isArray(job.raw_scalars)
            ? { ...job.raw_scalars }
            : {};
        const nextExtra =
          job.extra_fields && typeof job.extra_fields === "object" && !Array.isArray(job.extra_fields)
            ? { ...job.extra_fields }
            : {};

        const typedPatch = {};
        let scalarsChanged = false;
        let extraChanged = false;

        for (const fKey of jobFormulaKeys) {
          const colon = fKey.indexOf(":");
          if (colon <= 0) continue;
          const off = parseInt(fKey.slice(0, colon), 10);
          const col = parseInt(fKey.slice(colon + 1), 10);
          if (!Number.isInteger(off) || !Number.isInteger(col) || off < 0 || col < 0) continue;

          const r0 = baseR0 + off;
          const newRaw = evalValues[r0]?.[col] ?? "";
          if (isSheetErrorVal_(newRaw)) continue;

          const isDateCol = JOB_DATE_COLS.has(col);
          if (off === 0) {
            const colStr = String(col);
            const oldRaw = Object.prototype.hasOwnProperty.call(nextScalars, colStr) ? nextScalars[colStr] : "";
            const normNewRaw =
              JOB_NUMERIC_COLS.has(col) && typeof newRaw === "string" && /^-?\d+(?:\.\d+)?$/.test(newRaw.trim())
                ? Number(newRaw.trim())
                : newRaw;

            if (!valuesEqualLoose_(oldRaw, normNewRaw, { isDateCol })) {
              if (normNewRaw === "" || normNewRaw === null || normNewRaw === undefined) {
                delete nextScalars[colStr];
              } else {
                nextScalars[colStr] = normNewRaw;
              }
              scalarsChanged = true;
            }

            const fieldName = JOB_COL_TO_FIELD.get(col);
            if (fieldName) {
              if (fieldName === "revenue" || fieldName === "direct_costs" || fieldName === "recharged_expenses") {
                const nextNum = parseNumDefault_(normNewRaw, 0);
                if (Math.abs((Number(job[fieldName]) || 0) - nextNum) > 1e-6) {
                  typedPatch[fieldName] = nextNum;
                }
              } else if (
                fieldName === "jc_job_revenue" ||
                fieldName === "jc_contractor_costs" ||
                fieldName === "jc_external_costs"
              ) {
                const nextNum = parseNullableNum_(normNewRaw);
                if (
                  (job[fieldName] === null && nextNum !== null) ||
                  (job[fieldName] !== null && nextNum === null) ||
                  (job[fieldName] !== null && nextNum !== null && Math.abs(Number(job[fieldName]) - nextNum) > 1e-6)
                ) {
                  typedPatch[fieldName] = nextNum;
                }
              } else if (
                fieldName === "likelihood_pct" ||
                fieldName === "jc_likelihood_input" ||
                fieldName === "jc_prop_succ_fee_pct"
              ) {
                const nextLik = parseNullableLik_(normNewRaw);
                if (
                  (job[fieldName] === null && nextLik !== null) ||
                  (job[fieldName] !== null && nextLik === null) ||
                  (job[fieldName] !== null && nextLik !== null && Math.abs(Number(job[fieldName]) - nextLik) > 1e-6)
                ) {
                  typedPatch[fieldName] = nextLik;
                }
              } else if (isDateCol) {
                const nextDt = parseCellDateText_(normNewRaw);
                if (String(job[fieldName] || "").trim() !== nextDt) {
                  typedPatch[fieldName] = nextDt;
                }
                if (fieldName === "end_date") {
                  const nextNoEnd = isNoEndDateSentinel(normNewRaw);
                  if (Boolean(job.no_end_date) !== nextNoEnd) {
                    typedPatch.no_end_date = nextNoEnd;
                  }
                }
              } else {
                const nextStr = String(normNewRaw ?? "").trim();
                if (String(job[fieldName] ?? "").trim() !== nextStr) {
                  typedPatch[fieldName] = nextStr;
                }
              }
            }
          } else {
            const oldExtra = Object.prototype.hasOwnProperty.call(nextExtra, fKey) ? nextExtra[fKey] : "";
            if (!valuesEqualLoose_(oldExtra, newRaw, { isDateCol })) {
              if (newRaw === "" || newRaw === null || newRaw === undefined) {
                delete nextExtra[fKey];
              } else {
                nextExtra[fKey] = newRaw;
              }
              extraChanged = true;
            }
          }
        }

        if (scalarsChanged || extraChanged || Object.keys(typedPatch).length > 0) {
          jobUpdates.push({
            id: job.id,
            patch: {
              ...typedPatch,
              ...(scalarsChanged ? { raw_scalars: nextScalars } : {}),
              ...(extraChanged ? { extra_fields: nextExtra } : {}),
              updated_at: nowIso,
            },
          });
        }
      }

      // 2. Check invoice slot formula-owned columns
      for (const { item: inv, rowOffset, slotIndex } of mappedInvMeta) {
        if (!hasActiveEqualsFormula_(inv.custom_formulas, inv.field_formulas)) continue;
        const startCol = INV_SLOT_START_COLS[slotIndex];
        if (startCol === undefined) continue;
        const r0 = baseR0 + rowOffset;
        const colCount = tabName === "Pipeline" && slotIndex === 2 ? 5 : 7;

        const invFormulaIdxs = new Set();
        for (const [k, v] of Object.entries(inv.custom_formulas || {})) {
          if (!PROTOTYPE_KEYS.has(k) && !k.startsWith("fg:") && isFormulaStr_(v)) {
            const rel = parseInt(k, 10);
            if (Number.isInteger(rel) && rel >= 0 && rel < colCount) invFormulaIdxs.add(rel);
          }
        }
        const invFieldMap = { amount: 0, invoice_ref: 1, send_date: 2, days_to_pay: 3, status: 4, of_which_recharged: 5, cost_month: 6 };
        for (const [fName, v] of Object.entries(inv.field_formulas || {})) {
          if (isFormulaStr_(v) && Object.prototype.hasOwnProperty.call(invFieldMap, fName)) {
            const idx = invFieldMap[fName];
            if (idx < colCount) invFormulaIdxs.add(idx);
          }
        }
        if (invFormulaIdxs.size === 0) continue;

        const prevRaw = Array.isArray(inv.raw_cells) ? [...inv.raw_cells] : [];
        while (prevRaw.length < colCount) prevRaw.push("");
        const nextRaw = [...prevRaw];
        const patch = {};
        let rawChanged = false;

        for (const rel of invFormulaIdxs) {
          const newVal = evalValues[r0]?.[startCol + rel] ?? "";
          if (isSheetErrorVal_(newVal)) continue;
          const normVal =
            (rel === 0 || rel === 3 || rel === 5) && typeof newVal === "string" && /^-?\d+(?:\.\d+)?$/.test(newVal.trim())
              ? Number(newVal.trim())
              : newVal;
          if (!valuesEqualLoose_(prevRaw[rel], normVal, { isDateCol: rel === 2 })) {
            nextRaw[rel] = normVal;
            rawChanged = true;
          }
          if (rel === 0) {
            const nAmt = parseNumDefault_(normVal, 0);
            if (Math.abs((Number(inv.amount) || 0) - nAmt) > 1e-6) patch.amount = nAmt;
          } else if (rel === 1) {
            const nRef = String(normVal ?? "").trim();
            if (String(inv.invoice_ref || "").trim() !== nRef) patch.invoice_ref = nRef;
          } else if (rel === 2) {
            const nDate = parseCellDateText_(normVal);
            if (String(inv.send_date || "").trim() !== nDate) patch.send_date = nDate;
          } else if (rel === 3) {
            const nDays = parseNullableNum_(normVal);
            if (inv.days_to_pay !== nDays) patch.days_to_pay = nDays;
          } else if (rel === 4) {
            const nSt = String(normVal ?? "").trim();
            if (String(inv.status || "").trim() !== nSt) patch.status = nSt;
          } else if (rel === 5) {
            const nRech = parseNumDefault_(normVal, 0);
            if (Math.abs((Number(inv.of_which_recharged) || 0) - nRech) > 1e-6) patch.of_which_recharged = nRech;
          } else if (rel === 6) {
            const nCm = String(normVal ?? "").trim();
            if (String(inv.cost_month || "").trim() !== nCm) patch.cost_month = nCm;
          }
        }

        if (rawChanged || Object.keys(patch).length > 0) {
          invUpdates.push({
            id: inv.id,
            patch: {
              ...patch,
              ...(rawChanged ? { raw_cells: nextRaw } : {}),
              updated_at: nowIso,
            },
          });
        }
      }

      // 3. Check expense slot formula-owned columns
      for (const { item: exp, rowOffset, slotIndex } of mappedExpMeta) {
        if (!hasActiveEqualsFormula_(exp.custom_formulas, exp.field_formulas)) continue;
        const startCol = EXP_SLOT_START_COLS[slotIndex];
        if (startCol === undefined) continue;
        const r0 = baseR0 + rowOffset;

        const expFormulaIdxs = new Set();
        for (const [k, v] of Object.entries(exp.custom_formulas || {})) {
          if (!PROTOTYPE_KEYS.has(k) && !k.startsWith("fg:") && isFormulaStr_(v)) {
            const rel = parseInt(k, 10);
            if (Number.isInteger(rel) && rel >= 0 && rel < 7) expFormulaIdxs.add(rel);
          }
        }
        const expFieldMap = { description: 0, amount: 1, vat_applicable: 2, received_date: 3, days_to_pay: 4, status: 5, external_app_id: 6 };
        for (const [fName, v] of Object.entries(exp.field_formulas || {})) {
          if (isFormulaStr_(v) && Object.prototype.hasOwnProperty.call(expFieldMap, fName)) {
            expFormulaIdxs.add(expFieldMap[fName]);
          }
        }
        if (expFormulaIdxs.size === 0) continue;

        const prevRaw = Array.isArray(exp.raw_cells) ? [...exp.raw_cells] : [];
        while (prevRaw.length < 7) prevRaw.push("");
        const nextRaw = [...prevRaw];
        const patch = {};
        let rawChanged = false;

        for (const rel of expFormulaIdxs) {
          const newVal = evalValues[r0]?.[startCol + rel] ?? "";
          if (isSheetErrorVal_(newVal)) continue;
          const normVal =
            (rel === 1 || rel === 4) && typeof newVal === "string" && /^-?\d+(?:\.\d+)?$/.test(newVal.trim())
              ? Number(newVal.trim())
              : newVal;
          if (!valuesEqualLoose_(prevRaw[rel], normVal, { isDateCol: rel === 3 })) {
            nextRaw[rel] = normVal;
            rawChanged = true;
          }
          if (rel === 0) {
            const nDesc = String(normVal ?? "").trim();
            if (String(exp.description || "").trim() !== nDesc) patch.description = nDesc;
          } else if (rel === 1) {
            const nAmt = parseNumDefault_(normVal, 0);
            if (Math.abs((Number(exp.amount) || 0) - nAmt) > 1e-6) patch.amount = nAmt;
          } else if (rel === 2) {
            const nVat = String(normVal ?? "").trim();
            if (String(exp.vat_applicable || "").trim() !== nVat) patch.vat_applicable = nVat;
          } else if (rel === 3) {
            const nDate = parseCellDateText_(normVal);
            if (String(exp.received_date || "").trim() !== nDate) patch.received_date = nDate;
          } else if (rel === 4) {
            const nDays = parseNullableNum_(normVal);
            if (exp.days_to_pay !== nDays) patch.days_to_pay = nDays;
          } else if (rel === 5) {
            const nSt = String(normVal ?? "").trim();
            if (String(exp.status || "").trim() !== nSt) patch.status = nSt;
          } else if (rel === 6) {
            const nExt = String(normVal ?? "").trim();
            if (String(exp.external_app_id || "").trim() !== nExt) patch.external_app_id = nExt;
          }
        }

        if (rawChanged || Object.keys(patch).length > 0) {
          expUpdates.push({
            id: exp.id,
            patch: {
              ...patch,
              ...(rawChanged ? { raw_cells: nextRaw } : {}),
              updated_at: nowIso,
            },
          });
        }
      }
    }

    for (const u of jobUpdates) {
      const { error } = await supabase
        .from("pulse_jobs")
        .update(u.patch)
        .eq("client_id", ctx.clientId)
        .eq("id", u.id);
      if (error) throw new Error(`Failed updating formula-derived pulse_jobs row: ${error.message}`);
      totalUpdatedJobs++;
    }
    for (const u of invUpdates) {
      const { error } = await supabase
        .from("pulse_job_invoices")
        .update(u.patch)
        .eq("client_id", ctx.clientId)
        .eq("id", u.id);
      if (error) throw new Error(`Failed updating formula-derived pulse_job_invoices row: ${error.message}`);
      totalUpdatedInvoices++;
    }
    for (const u of expUpdates) {
      const { error } = await supabase
        .from("pulse_job_expenses")
        .update(u.patch)
        .eq("client_id", ctx.clientId)
        .eq("id", u.id);
      if (error) throw new Error(`Failed updating formula-derived pulse_job_expenses row: ${error.message}`);
      totalUpdatedExpenses++;
    }
  }

  return {
    updatedJobs: totalUpdatedJobs,
    updatedInvoices: totalUpdatedInvoices,
    updatedExpenses: totalUpdatedExpenses,
  };
}
