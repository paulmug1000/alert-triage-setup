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
  buildPhase8PlacedJobsList_,
} from "./relationalJobsService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { INVOICE_REL_TO_FIELD, EXPENSE_REL_TO_FIELD } from "./phase8BridgeLayoutService.js";
import {
  compileJobEntityA1FormulaToSemantic,
  evaluateJobSemanticFormulasInMemory,
  getCompilerJobColToFieldMap,
  getCompilerJobFieldToColMap,
} from "./sheetBridge/sheetBridgeFormulaCompiler.js";
import { isNoEndDateSentinel, toSheetDateFormat } from "../utils/helpers.js";
import { parseDateToExcelSerial } from "./calcEngine/jobVectors.js";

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
  return Boolean(existingSem !== undefined) || !existingSem;
}

function hasUuidEntityRef_(sem) {
  return /@\{(?:job_ref|period_ref|inv_ref|exp_ref)\.[0-9a-f-]{8,}\./i.test(String(sem || ""));
}

function maskEntityRefs_(sem) {
  return String(sem || "")
    .replace(/@\{(?:job_ref|period_ref|inv_ref|exp_ref)\.[0-9a-f-]{8,}\./gi, "@{REF.")
    .replace(/@\{(?:inv|exp)\.\d+\./gi, "@{REF.");
}

function shouldAcceptCompiledSemantic_(existingSem, nextSem) {
  if (!nextSem) return false;
  if (!existingSem) return true;
  if (existingSem === nextSem) return false;
  if (hasUuidEntityRef_(existingSem)) return false;
  if (
    /@\{(?:inv|exp)\.\d+\./.test(existingSem) &&
    !/@\{(?:inv|exp)\.\d+\./.test(nextSem) &&
    !hasUuidEntityRef_(nextSem)
  ) {
    return false;
  }
  return true;
}

function pruneStaleSemanticKeys_(sf, activeKeys, { pruneChildKeys = null, isPureEntity = false } = {}) {
  if (!sf || typeof sf !== "object") return sf;
  const exactObj = sf._exact && typeof sf._exact === "object" ? sf._exact : null;
  for (const k of Object.keys(sf)) {
    if (PROTOTYPE_KEYS.has(k) || k.startsWith("_")) continue;
    if (activeKeys.has(k)) continue;
    const hasExactBacking = Boolean(exactObj && Object.prototype.hasOwnProperty.call(exactObj, k));
    const hasNativeSemantic = /@\{/.test(String(sf[k] || "")) && !hasExactBacking;
    const preservePureEntity = isPureEntity && !hasExactBacking;
    if (!preservePureEntity && !hasNativeSemantic) {
      delete sf[k];
    }
  }
  if (exactObj) {
    for (const k of Object.keys(exactObj)) {
      if (PROTOTYPE_KEYS.has(k) || !activeKeys.has(k)) delete exactObj[k];
    }
    if (Object.keys(exactObj).length === 0) delete sf._exact;
  }
  if (sf._computed && typeof sf._computed === "object") {
    for (const k of Object.keys(sf._computed)) {
      if (PROTOTYPE_KEYS.has(k) || (!activeKeys.has(k) && !Object.prototype.hasOwnProperty.call(sf, k))) {
        delete sf._computed[k];
      }
    }
    if (Object.keys(sf._computed).length === 0) delete sf._computed;
  }
  if (pruneChildKeys && sf._child && typeof sf._child === "object") {
    sf._child = { ...sf._child };
    for (const ck of Object.keys(sf._child)) {
      if (PROTOTYPE_KEYS.has(ck)) {
        delete sf._child[ck];
        continue;
      }
      if (pruneChildKeys.has(ck)) continue;
      if (!isPureEntity && !/@\{/.test(String(sf._child[ck] || ""))) {
        delete sf._child[ck];
      }
    }
    if (Object.keys(sf._child).length === 0) delete sf._child;
  }
  return sf;
}

function buildPureEntityFormulaStatesForTab_({
  tabName,
  placedJobs,
  isJobCostingDefault,
  isPureEntity = false,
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
    const activeJobTopFields = new Set();
    const activeJobChildKeys = new Set();
    for (const [fName, expr] of Object.entries(job.field_formulas || {})) {
      if (PROTOTYPE_KEYS.has(fName) || fName.startsWith("_") || !isFormulaStr_(expr)) continue;
      activeJobTopFields.add(fName);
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
        activeJobTopFields.add(fName);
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
        activeJobChildKeys.add(k);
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
    pruneStaleSemanticKeys_(clonedJob.semantic_formulas, activeJobTopFields, { pruneChildKeys: activeJobChildKeys, isPureEntity });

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
      if (cloned.semantic_formulas._computed) cloned.semantic_formulas._computed = { ...cloned.semantic_formulas._computed };
      const r1 = pj.baseRow + (Number(m.rowOffset) || 0);
      const activeInvFields = new Set();
      for (const [fName, expr] of Object.entries(inv.field_formulas || {})) {
        if (!PROTOTYPE_KEYS.has(fName) && !fName.startsWith("_") && isFormulaStr_(expr)) {
          activeInvFields.add(fName);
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
        if (fName) activeInvFields.add(fName);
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
      pruneStaleSemanticKeys_(cloned.semantic_formulas, activeInvFields, { isPureEntity });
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
      if (cloned.semantic_formulas._computed) cloned.semantic_formulas._computed = { ...cloned.semantic_formulas._computed };
      const r1 = pj.baseRow + (Number(m.rowOffset) || 0);
      const activeExpFields = new Set();
      for (const [fName, expr] of Object.entries(exp.field_formulas || {})) {
        if (!PROTOTYPE_KEYS.has(fName) && !fName.startsWith("_") && isFormulaStr_(expr)) {
          activeExpFields.add(fName);
          if (fName === "received_date") activeExpFields.add("date");
          if (fName === "date") activeExpFields.add("received_date");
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
        if (fName) {
          activeExpFields.add(fName);
          if (fName === "received_date") activeExpFields.add("date");
          if (fName === "date") activeExpFields.add("received_date");
        }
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
      pruneStaleSemanticKeys_(cloned.semantic_formulas, activeExpFields, { isPureEntity });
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

function hasCrossJobFormula_(customFormulas = null, fieldFormulas = null, semanticFormulas = null) {
  for (const map of [customFormulas, fieldFormulas]) {
    if (!map || typeof map !== "object") continue;
    for (const [k, v] of Object.entries(map)) {
      if (PROTOTYPE_KEYS.has(k) || k.startsWith("fg:") || k.startsWith("_")) continue;
      if (isFormulaStr_(v)) return true;
    }
  }
  if (semanticFormulas && typeof semanticFormulas === "object") {
    for (const [k, v] of Object.entries(semanticFormulas)) {
      if (PROTOTYPE_KEYS.has(k) || k.startsWith("fg:")) continue;
      if (k === "_child" && v && typeof v === "object") {
        for (const [ck, cv] of Object.entries(v)) {
          if (!PROTOTYPE_KEYS.has(ck) && isFormulaStr_(cv) && hasUuidEntityRef_(cv)) return true;
        }
        continue;
      }
      if (k.startsWith("_")) continue;
      if (isFormulaStr_(v) && hasUuidEntityRef_(v)) return true;
    }
  }
  return false;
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
  tabNames = ["Confirmed", "Pipeline"],
  options = {}
) {
  const emptyRes = { updatedJobs: 0, updatedInvoices: 0, updatedExpenses: 0 };
  if (!supabase || !ctx?.clientId) return emptyRes;

  const { onlyCrossJobFormulas = false, editedJobId = null, editedJobIds = null } = options || {};
  const editedSet = new Set(
    [editedJobId, ...(Array.isArray(editedJobIds) ? editedJobIds : [])]
      .map((v) => String(v || "").trim())
      .filter(Boolean)
  );
  const reqSet = new Set(
    (Array.isArray(tabNames) ? tabNames : [tabNames])
      .map((t) => String(t || "").trim())
      .filter((t) => t === "Confirmed" || t === "Pipeline")
  );
  if (reqSet.size === 0) return emptyRes;

  // Lightweight formula-columns-only pre-probe: avoids loading 6 full relational
  // tables (extra_fields, raw_scalars, cell_notes, layout maps, retainer periods)
  // when no job/invoice/expense on the target tab(s) contains an active formula.
  try {
    const usePerJobScope = !onlyCrossJobFormulas && editedSet.size > 0;
    const formulaMatcher =
      onlyCrossJobFormulas && editedSet.size > 0 ? hasCrossJobFormula_ : hasActiveEqualsFormula_;
    const matchForJob_ = (jobId, cf, ff, sf) =>
      usePerJobScope
        ? (editedSet.has(String(jobId || "").trim()) ? hasActiveEqualsFormula_(cf, ff, sf) : hasCrossJobFormula_(cf, ff, sf))
        : formulaMatcher(cf, ff, sf);
    const probePaged_ = async (table, cols) => {
      const out = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabase
          .from(table)
          .select(cols)
          .eq("client_id", ctx.clientId)
          .order("id", { ascending: true })
          .range(from, from + 999);
        if (error || !Array.isArray(data)) return { data: null, error: error || true };
        out.push(...data);
        if (data.length < 1000) break;
      }
      return { data: out, error: null };
    };
    const [jProbe, iProbe, eProbe] = await Promise.all([
      probePaged_("pulse_jobs", "id, tab_type, custom_formulas, field_formulas, semantic_formulas"),
      probePaged_("pulse_job_invoices", "job_id, custom_formulas, field_formulas, semantic_formulas"),
      probePaged_("pulse_job_expenses", "job_id, custom_formulas, field_formulas, semantic_formulas"),
    ]);
    if (!jProbe?.error && !iProbe?.error && !eProbe?.error && Array.isArray(jProbe?.data)) {
      const tabByJobId = new Map();
      const tabsWithFormula = new Set();
      for (const jr of jProbe.data) {
        const tn = String(jr?.tab_type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
        if (!reqSet.has(tn)) continue;
        if (jr?.id) tabByJobId.set(jr.id, tn);
        if (matchForJob_(jr?.id, jr?.custom_formulas, jr?.field_formulas, jr?.semantic_formulas)) {
          tabsWithFormula.add(tn);
        }
      }
      for (const ir of iProbe?.data || []) {
        const tn = tabByJobId.get(ir?.job_id);
        if (!tn || tabsWithFormula.has(tn)) continue;
        if (matchForJob_(ir?.job_id, ir?.custom_formulas, ir?.field_formulas, ir?.semantic_formulas)) {
          tabsWithFormula.add(tn);
        }
      }
      for (const er of eProbe?.data || []) {
        const tn = tabByJobId.get(er?.job_id);
        if (!tn || tabsWithFormula.has(tn)) continue;
        if (matchForJob_(er?.job_id, er?.custom_formulas, er?.field_formulas, er?.semantic_formulas)) {
          tabsWithFormula.add(tn);
        }
      }
      for (const tn of [...reqSet]) {
        if (!tabsWithFormula.has(tn)) reqSet.delete(tn);
      }
      if (reqSet.size === 0) return emptyRes;
    }
  } catch {
    // Fail open to full preload path if lightweight probe encounters a transient error
  }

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

    const { states, peerData } = buildPureEntityFormulaStatesForTab_({
      tabName,
      placedJobs,
      isJobCostingDefault: isJobCosting,
      isPureEntity: String(ctx?.stage2WriteMode || "").trim().toLowerCase() === "pure_entity",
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
        "jc_contractor_costs",
        "jc_external_costs",
        "likelihood_pct",
        "date_confirmed",
        "start_date",
        "end_date",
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
          const rawCompatVal = typeof exactNum === "number" && Number.isFinite(exactNum) ? exactNum : nextV;
          let compatVal = fName === "jc_contractor_costs" && rawCompatVal === 0 ? null : rawCompatVal;
          const isDateField = /date/i.test(fName) && !/err_check/i.test(fName);
          if (isDateField && typeof compatVal === "string" && compatVal.trim() !== "") {
            const ser = parseDateToExcelSerial(compatVal);
            if (ser !== null && Number.isFinite(ser)) compatVal = ser;
          }
          if (compatVal === "" || compatVal === null || compatVal === undefined) {
            if (Object.prototype.hasOwnProperty.call(nextScalars, String(cIdx))) {
              delete nextScalars[String(cIdx)];
              scalarsChanged = true;
            }
          } else if (
            !valuesEqualLoose_(nextScalars[String(cIdx)], compatVal, { isDateCol: isDateField }) ||
            (isDateField && typeof nextScalars[String(cIdx)] === "string" && typeof compatVal === "number")
          ) {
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

    for (let i = 0; i < jobUpdates.length; i += 10) {
      const results = await Promise.all(
        jobUpdates.slice(i, i + 10).map((u) =>
          supabase.from("pulse_jobs").update(u.patch).eq("client_id", ctx.clientId).eq("id", u.id)
        )
      );
      for (const { error } of results) {
        if (error) throw new Error(`Failed updating formula-derived pulse_jobs row: ${error.message}`);
        totalUpdatedJobs++;
      }
    }
    for (let i = 0; i < invUpdates.length; i += 10) {
      const results = await Promise.all(
        invUpdates.slice(i, i + 10).map((u) =>
          supabase.from("pulse_job_invoices").update(u.patch).eq("client_id", ctx.clientId).eq("id", u.id)
        )
      );
      for (const { error } of results) {
        if (error) throw new Error(`Failed updating formula-derived pulse_job_invoices row: ${error.message}`);
        totalUpdatedInvoices++;
      }
    }
    for (let i = 0; i < expUpdates.length; i += 10) {
      const results = await Promise.all(
        expUpdates.slice(i, i + 10).map((u) =>
          supabase.from("pulse_job_expenses").update(u.patch).eq("client_id", ctx.clientId).eq("id", u.id)
        )
      );
      for (const { error } of results) {
        if (error) throw new Error(`Failed updating formula-derived pulse_job_expenses row: ${error.message}`);
        totalUpdatedExpenses++;
      }
    }

    }

  return {
    updatedJobs: totalUpdatedJobs,
    updatedInvoices: totalUpdatedInvoices,
    updatedExpenses: totalUpdatedExpenses,
  };
}
