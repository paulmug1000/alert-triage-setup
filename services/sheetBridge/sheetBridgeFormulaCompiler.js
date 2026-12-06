/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 0: SHEET BRIDGE INTRA-JOB SEMANTIC FORMULA COMPILER
 * ============================================================================
 * Bidirectional A1 <-> coordinate-free semantic formula compiler & evaluator
 * for Confirmed/Pipeline jobs, invoices, and direct expenses.
 *
 * Security invariants (`AGENTS.md` Rule 15):
 *   - Strictly server-only (`typeof window !== "undefined"` throws).
 *   - Enforces MAX_FORMULA_LENGTH (4096), prototype-pollution guards, and
 *     cycle-detected evaluation via `evaluateSemanticFormula`.
 *
 * Ownership rules (User Decision #3):
 *   - Standard arithmetic (`=5000/2`) and intra-job formulas (`=AG10*0.5`,
 *     `=AR10+30`, `=AG10-AP10`) compile to `@{...}` semantic expressions.
 *   - External/custom-tab Sheet formulas (`=CustomRateCard!B4`, `IMPORTRANGE`)
 *     are classified `bridge_owned_external` and preserved strictly inside
 *     the Sheet Bridge boundary (`pulse_sheet_bridge_layout_map`).
 * ============================================================================
 */

import {
  colIdx0ToLetter,
  colLetterToIdx0,
  evaluateSemanticFormula,
  KEYINFO_CELL_TO_FIELD,
  MAX_FORMULA_LENGTH,
} from "../semanticFormulaService.js";
import { formulaRefsExternalOrCustomTab_ } from "../formulaOverrideHelper.js";
import { toSheetDateFormat } from "../../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/sheetBridge/sheetBridgeFormulaCompiler.js must never run in browser code."
  );
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SHEET_EPOCH_UTC_MS = Date.UTC(1899, 11, 30);
const MS_PER_DAY = 86400000;

const INV_SLOT_STARTS_0 = [41, 48, 55];
const EXP_SLOT_STARTS_0 = [75, 82, 89];

const STANDARD_JOB_COL_TO_FIELD = Object.freeze({
  3: "date_confirmed", // D
  17: "recharged_expenses", // R
  32: "revenue", // AG
  33: "direct_costs", // AH
  37: "start_date", // AL
  38: "end_date", // AM
  39: "likelihood_pct", // AN
});

const STANDARD_JOB_FIELD_TO_COL = Object.freeze({
  date_confirmed: 3,
  recharged_expenses: 17,
  revenue: 32,
  direct_costs: 33,
  start_date: 37,
  end_date: 38,
  likelihood_pct: 39,
});

const JC_JOB_COL_TO_FIELD = Object.freeze({
  3: "date_confirmed", // D
  5: "start_date", // F (JC start)
  6: "end_date", // G (JC end)
  8: "revenue", // I (JC job_revenue)
  9: "likelihood_pct", // J (JC likelihood_input)
  10: "direct_costs", // K (JC contractor_costs)
  16: "jc_external_costs", // Q
  17: "recharged_expenses", // R
  19: "jc_prop_succ_fee_pct", // T
  32: "revenue", // AG (computed total)
  33: "direct_costs", // AH (computed direct costs)
  37: "start_date", // AL
  38: "end_date", // AM
  39: "likelihood_pct", // AN
});

const JC_JOB_FIELD_TO_COL = Object.freeze({
  date_confirmed: 3,
  start_date: 5,
  end_date: 6,
  revenue: 8,
  likelihood_pct: 9,
  direct_costs: 10,
  jc_external_costs: 16,
  recharged_expenses: 17,
  jc_prop_succ_fee_pct: 19,
});

const INV_REL_TO_SEMANTIC_FIELD = Object.freeze({
  0: "amount",
  2: "send_date",
  3: "days_to_pay",
  5: "of_which_recharged",
});

const INV_SEMANTIC_FIELD_TO_REL = Object.freeze({
  amount: 0,
  send_date: 2,
  days_to_pay: 3,
  of_which_recharged: 5,
});

const EXP_REL_TO_SEMANTIC_FIELD = Object.freeze({
  1: "amount",
  3: "date",
  4: "days_to_pay",
});

const EXP_SEMANTIC_FIELD_TO_REL = Object.freeze({
  amount: 1,
  received_date: 3,
  date: 3,
  days_to_pay: 4,
});

let _keyInfoFieldToCellMap = null;
function getKeyInfoFieldToCellMap_() {
  if (!_keyInfoFieldToCellMap) {
    _keyInfoFieldToCellMap = new Map(
      Object.entries(KEYINFO_CELL_TO_FIELD).map(([cellRef, field]) => [field, cellRef])
    );
  }
  return _keyInfoFieldToCellMap;
}

const FORMULA_SEGMENT_SPLIT_RE =
  /"(?:""|[^"])*"|((?:'(?:''|[^'])*'|[A-Za-z0-9_]+)!\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?)|(?<![A-Za-z0-9_$'!])(\$?[A-Za-z]{1,3})(\$?)(\d+)(?![0-9(])/g;

const SEMANTIC_REF_TOKEN_RE = /@\{([A-Za-z0-9_.:-]+)\}/g;

const MONTH_INDEX_BY_ABBR = Object.freeze({
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
});

function parseDateToSheetSerial_(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 20000 && raw <= 90000 ? raw : null;
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n >= 20000 && n <= 90000 ? n : null;
  }
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) {
    const utc = Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    return (utc - SHEET_EPOCH_UTC_MS) / MS_PER_DAY;
  }
  const dmy = s.match(/^(\d{1,2})[-/\s]([A-Za-z]{3})[-/\s](\d{2,4})$/);
  if (dmy) {
    const mIdx = MONTH_INDEX_BY_ABBR[dmy[2].toLowerCase()];
    if (mIdx !== undefined) {
      let yr = Number(dmy[3]);
      if (yr < 100) yr += 2000;
      const utc = Date.UTC(yr, mIdx, Number(dmy[1]));
      return (utc - SHEET_EPOCH_UTC_MS) / MS_PER_DAY;
    }
  }
  const dt = new Date(s);
  if (!Number.isNaN(dt.getTime())) {
    const utc = Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate());
    return (utc - SHEET_EPOCH_UTC_MS) / MS_PER_DAY;
  }
  return null;
}

function coerceMetricScalar_(raw, fieldName = "") {
  if (raw === null || raw === undefined || raw === "") return 0;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  const s = String(raw).trim();
  if (!s) return 0;
  if (/date/i.test(fieldName)) {
    const ser = parseDateToSheetSerial_(s);
    if (ser !== null) return ser;
  }
  if (/pct|percent|rate|likelihood/i.test(fieldName) && s.endsWith("%")) {
    const pctNum = Number(s.slice(0, -1).replace(/,/g, "").trim());
    if (Number.isFinite(pctNum)) return pctNum / 100;
  }
  const cleaned = Number(s.replace(/[£$€,\s]/g, ""));
  if (Number.isFinite(cleaned)) return cleaned;
  const dateFallback = parseDateToSheetSerial_(s);
  if (dateFallback !== null) return dateFallback;
  return s;
}

function resolveSlotAtCoord_(col0, { tabName = "Confirmed" } = {}) {
  const isConfTab = String(tabName || "").toLowerCase() !== "pipeline";
  for (let s = 0; s < INV_SLOT_STARTS_0.length; s++) {
    const base = INV_SLOT_STARTS_0[s];
    const width = isConfTab ? 7 : 5;
    if (col0 >= base && col0 < base + width) {
      return { kind: "inv", slotIndex: s, relCol: col0 - base };
    }
  }
  for (let s = 0; s < EXP_SLOT_STARTS_0.length; s++) {
    const base = EXP_SLOT_STARTS_0[s];
    if (col0 >= base && col0 < base + 7) {
      return { kind: "exp", slotIndex: s, relCol: col0 - base };
    }
  }
  return null;
}

function buildPlacementIndex_(parentRow1, invPlacements = [], expPlacements = []) {
  const invByCoord = new Map();
  const invByOrder = new Map();
  for (let idx = 0; idx < (invPlacements || []).length; idx++) {
    const p = invPlacements[idx];
    const rOff = Number(p?.rowOffset ?? p?.invoice?.row_offset ?? 0);
    const sIdx = Number(p?.slotIndex ?? p?.invoice?.slot_index ?? 0);
    const row1 = Number.isInteger(Number(p?.rowNum)) ? Number(p.rowNum) : parentRow1 + rOff;
    const orderIdx = Number.isInteger(Number(p?.orderIdx))
      ? Number(p.orderIdx)
      : Number.isInteger(Number(p?.invoice?.slot_order))
        ? Number(p.invoice.slot_order)
        : idx;
    invByCoord.set(`${row1}:${sIdx}`, orderIdx);
    invByOrder.set(orderIdx, { row1, slotIndex: sIdx });
  }

  const expByCoord = new Map();
  const expByOrder = new Map();
  for (let idx = 0; idx < (expPlacements || []).length; idx++) {
    const p = expPlacements[idx];
    const rOff = Number(p?.rowOffset ?? p?.expense?.row_offset ?? 0);
    const sIdx = Number(p?.slotIndex ?? p?.expense?.slot_index ?? 0);
    const row1 = Number.isInteger(Number(p?.rowNum)) ? Number(p.rowNum) : parentRow1 + rOff;
    const orderIdx = Number.isInteger(Number(p?.orderIdx))
      ? Number(p.orderIdx)
      : Number.isInteger(Number(p?.expense?.slot_order))
        ? Number(p.expense.slot_order)
        : idx;
    expByCoord.set(`${row1}:${sIdx}`, orderIdx);
    expByOrder.set(orderIdx, { row1, slotIndex: sIdx });
  }

  return { invByCoord, invByOrder, expByCoord, expByOrder };
}

/**
 * Compiles a Confirmed/Pipeline A1 formula into a coordinate-free semantic
 * expression (`@{job.revenue}*0.5`, `@{self.send_date}+30`, etc.).
 */
export function compileJobEntityA1FormulaToSemantic(rawFormula, context = {}) {
  const raw = String(rawFormula ?? "").trim();
  if (!raw.startsWith("=")) {
    return {
      ok: true,
      kind: "literal",
      rawFormula: raw,
      semanticFormula: raw,
      refs: [],
    };
  }
  if (raw.length > MAX_FORMULA_LENGTH) {
    return {
      ok: false,
      kind: "invalid",
      error: "FORMULA_TOO_LONG",
      rawFormula: raw,
      semanticFormula: "",
      refs: [],
    };
  }

  const {
    tabName = "Confirmed",
    isJobCosting = false,
    entityType = "job",
    parentRow1 = null,
    itemRow1 = null,
    slotIndex = null,
    invPlacements = [],
    expPlacements = [],
  } = context || {};

  const { invByCoord, expByCoord } = buildPlacementIndex_(Number(parentRow1 || 0), invPlacements, expPlacements);
  const jobColMap = isJobCosting ? JC_JOB_COL_TO_FIELD : STANDARD_JOB_COL_TO_FIELD;

  let forceExternal = false;
  let forceUnresolvedSheetRef = false;
  const refs = [];

  if (formulaRefsExternalOrCustomTab_(raw)) {
    // Only IMPORTRANGE / custom tabs remain Bridge-owned unless every cross-tab ref is KeyInfo
    // Double-check per token below instead of prematurely bailing if formula only uses KeyInfo!
  }

  FORMULA_SEGMENT_SPLIT_RE.lastIndex = 0;
  const semanticFormula = raw.replace(
    FORMULA_SEGMENT_SPLIT_RE,
    (match, crossSheetRef, colPart, _dollarRow, rowStr) => {
      if (crossSheetRef) {
        const bangIdx = crossSheetRef.indexOf("!");
        const targetTab = crossSheetRef.slice(0, bangIdx).replace(/^'+|'+$/g, "").trim();
        const refPart = crossSheetRef.slice(bangIdx + 1).replace(/\$/g, "").toUpperCase();
        if (targetTab === "KeyInfo" && Object.prototype.hasOwnProperty.call(KEYINFO_CELL_TO_FIELD, refPart)) {
          const kiField = KEYINFO_CELL_TO_FIELD[refPart];
          if (PROTOTYPE_KEYS.has(kiField)) {
            forceExternal = true;
            return match;
          }
          const semRef = `keyinfo.${kiField}`;
          refs.push(semRef);
          return `@{${semRef}}`;
        }
        forceExternal = true;
        return match;
      }

      if (!colPart) {
        return match; // String literal
      }

      const col0 = colLetterToIdx0(colPart);
      const row1 = Number.parseInt(rowStr, 10);
      if (!Number.isInteger(col0) || col0 < 0 || !Number.isInteger(row1) || row1 < 1) {
        forceUnresolvedSheetRef = true;
        return match;
      }

      // Check same-row parent job fields
      if (Number.isInteger(Number(parentRow1)) && row1 === Number(parentRow1)) {
        const jobField = jobColMap[col0];
        if (jobField && !PROTOTYPE_KEYS.has(jobField)) {
          const semRef = `job.${jobField}`;
          refs.push(semRef);
          return `@{${semRef}}`;
        }
      }

      // Check slot coordinate (self first, then sibling placement within same job)
      const slotInfo = resolveSlotAtCoord_(col0, { tabName });
      if (slotInfo) {
        const isSelfInv =
          entityType === "job_invoice" &&
          slotInfo.kind === "inv" &&
          Number(itemRow1) === row1 &&
          Number(slotIndex) === slotInfo.slotIndex;
        if (isSelfInv) {
          const sf = INV_REL_TO_SEMANTIC_FIELD[slotInfo.relCol];
          if (sf && !PROTOTYPE_KEYS.has(sf)) {
            const semRef = `self.${sf}`;
            refs.push(semRef);
            return `@{${semRef}}`;
          }
        }

        const isSelfExp =
          entityType === "job_expense" &&
          slotInfo.kind === "exp" &&
          Number(itemRow1) === row1 &&
          Number(slotIndex) === slotInfo.slotIndex;
        if (isSelfExp) {
          const sf = EXP_REL_TO_SEMANTIC_FIELD[slotInfo.relCol];
          if (sf && !PROTOTYPE_KEYS.has(sf)) {
            const semRef = `self.${sf}`;
            refs.push(semRef);
            return `@{${semRef}}`;
          }
        }

        if (slotInfo.kind === "inv") {
          const ord = invByCoord.get(`${row1}:${slotInfo.slotIndex}`);
          const sf = INV_REL_TO_SEMANTIC_FIELD[slotInfo.relCol];
          if (ord !== undefined && sf && !PROTOTYPE_KEYS.has(sf)) {
            const semRef = `inv.${ord}.${sf}`;
            refs.push(semRef);
            return `@{${semRef}}`;
          }
        } else if (slotInfo.kind === "exp") {
          const ord = expByCoord.get(`${row1}:${slotInfo.slotIndex}`);
          const sf = EXP_REL_TO_SEMANTIC_FIELD[slotInfo.relCol];
          if (ord !== undefined && sf && !PROTOTYPE_KEYS.has(sf)) {
            const semRef = `exp.${ord}.${sf}`;
            refs.push(semRef);
            return `@{${semRef}}`;
          }
        }
      }

      forceUnresolvedSheetRef = true;
      return match;
    }
  );

  if (forceExternal || formulaRefsExternalOrCustomTab_(raw) && !refs.every((r) => r.startsWith("keyinfo."))) {
    if (forceExternal) {
      return {
        ok: true,
        kind: "bridge_owned_external",
        rawFormula: raw,
        semanticFormula: "",
        refs: [],
      };
    }
  }

  if (forceUnresolvedSheetRef) {
    return {
      ok: true,
      kind: "bridge_owned_sheet_ref",
      rawFormula: raw,
      semanticFormula: "",
      refs: [],
    };
  }

  return {
    ok: true,
    kind: "semantic",
    rawFormula: raw,
    semanticFormula,
    refs: [...new Set(refs)],
  };
}

/**
 * Renders a compiled semantic intra-job formula (`=@{job.revenue}*0.5`,
 * `=@{self.send_date}+30`, etc.) back into exact Google Sheet A1 notation
 * for a given row/slot placement. Returns `null` if any referenced token cannot
 * be resolved at the target placement.
 */
export function renderJobSemanticFormulaToSheetA1(semanticFormula, placementCtx = {}) {
  const expr = String(semanticFormula ?? "").trim();
  if (!expr) return "";
  if (!expr.startsWith("=")) return expr;
  if (expr.length > MAX_FORMULA_LENGTH) return null;

  const {
    tabName = "Confirmed",
    isJobCosting = false,
    entityType = "job",
    parentRow1 = null,
    itemRow1 = null,
    slotIndex = null,
    invPlacements = [],
    expPlacements = [],
  } = placementCtx || {};

  const isConfTab = String(tabName || "").toLowerCase() !== "pipeline";
  const jobFieldToCol = isJobCosting ? JC_JOB_FIELD_TO_COL : STANDARD_JOB_FIELD_TO_COL;
  const { invByOrder, expByOrder } = buildPlacementIndex_(Number(parentRow1 || 0), invPlacements, expPlacements);

  let failed = false;
  const rendered = expr.replace(SEMANTIC_REF_TOKEN_RE, (_full, body) => {
    const cleanBody = String(body || "").trim();
    const segments = cleanBody.split(".");
    if (segments.some((seg) => PROTOTYPE_KEYS.has(seg))) {
      failed = true;
      return _full;
    }

    if (segments[0] === "keyinfo" && segments.length === 2) {
      const cellRef = getKeyInfoFieldToCellMap_().get(segments[1]);
      if (!cellRef) {
        failed = true;
        return _full;
      }
      const m = cellRef.match(/^([A-Z]+)(\d+)$/);
      return m ? `KeyInfo!$${m[1]}$${m[2]}` : `KeyInfo!${cellRef}`;
    }

    if (segments[0] === "job" && segments.length === 2) {
      const col0 = jobFieldToCol[segments[1]];
      const r1 = Number(parentRow1);
      if (!Number.isInteger(col0) || !Number.isInteger(r1) || r1 < 1) {
        failed = true;
        return _full;
      }
      return `${colIdx0ToLetter(col0)}${r1}`;
    }

    if (segments[0] === "self" && segments.length === 2) {
      const r1 = Number(itemRow1);
      const sIdx = Number(slotIndex);
      if (!Number.isInteger(r1) || r1 < 1 || !Number.isInteger(sIdx) || sIdx < 0 || sIdx > 2) {
        failed = true;
        return _full;
      }
      if (entityType === "job_invoice") {
        const relCol = INV_SEMANTIC_FIELD_TO_REL[segments[1]];
        if (!Number.isInteger(relCol) || (!isConfTab && relCol >= 5)) {
          failed = true;
          return _full;
        }
        return `${colIdx0ToLetter(INV_SLOT_STARTS_0[sIdx] + relCol)}${r1}`;
      }
      if (entityType === "job_expense") {
        const relCol = EXP_SEMANTIC_FIELD_TO_REL[segments[1]];
        if (!Number.isInteger(relCol)) {
          failed = true;
          return _full;
        }
        return `${colIdx0ToLetter(EXP_SLOT_STARTS_0[sIdx] + relCol)}${r1}`;
      }
      failed = true;
      return _full;
    }

    if (segments[0] === "inv" && segments.length === 3) {
      const ord = Number(segments[1]);
      const pInfo = Number.isInteger(ord) ? invByOrder.get(ord) : null;
      const relCol = INV_SEMANTIC_FIELD_TO_REL[segments[2]];
      if (!pInfo || !Number.isInteger(relCol) || (!isConfTab && relCol >= 5)) {
        failed = true;
        return _full;
      }
      const base = INV_SLOT_STARTS_0[pInfo.slotIndex];
      if (base === undefined) {
        failed = true;
        return _full;
      }
      return `${colIdx0ToLetter(base + relCol)}${pInfo.row1}`;
    }

    if (segments[0] === "exp" && segments.length === 3) {
      const ord = Number(segments[1]);
      const pInfo = Number.isInteger(ord) ? expByOrder.get(ord) : null;
      const relCol = EXP_SEMANTIC_FIELD_TO_REL[segments[2]];
      if (!pInfo || !Number.isInteger(relCol)) {
        failed = true;
        return _full;
      }
      const base = EXP_SLOT_STARTS_0[pInfo.slotIndex];
      if (base === undefined) {
        failed = true;
        return _full;
      }
      return `${colIdx0ToLetter(base + relCol)}${pInfo.row1}`;
    }

    failed = true;
    return _full;
  });

  return failed ? null : rendered;
}

/**
 * Evaluates compiled `semantic_formulas` across a job, its invoices, and its
 * direct expenses directly in memory with zero 2D grid or A1 dependency.
 * Returns cloned records plus `changedCount`.
 */
export function evaluateJobSemanticFormulasInMemory({
  job,
  invoices = [],
  expenses = [],
  tenantKeyInfo = {},
} = {}) {
  if (!job || typeof job !== "object") {
    return { job, invoices, expenses, changedCount: 0, errors: [] };
  }

  const nextJob = { ...job };
  const nextInvoices = (Array.isArray(invoices) ? invoices : []).map((inv) => ({ ...inv }));
  const nextExpenses = (Array.isArray(expenses) ? expenses : []).map((exp) => ({ ...exp }));
  nextInvoices.sort((a, b) => (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0));
  nextExpenses.sort((a, b) => (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0));

  const invByOrder = new Map();
  nextInvoices.forEach((inv, idx) => {
    const ord = Number.isInteger(Number(inv.slot_order)) ? Number(inv.slot_order) : idx;
    invByOrder.set(ord, inv);
  });
  const expByOrder = new Map();
  nextExpenses.forEach((exp, idx) => {
    const ord = Number.isInteger(Number(exp.slot_order)) ? Number(exp.slot_order) : idx;
    expByOrder.set(ord, exp);
  });

  const errors = [];
  let changedCount = 0;

  const evalEntityField = (entityKind, targetObj, fieldName, visiting = new Set()) => {
    const semForm = targetObj?.semantic_formulas?.[fieldName];
    if (typeof semForm === "string" && semForm.trim().startsWith("=")) {
      const nodeKey = `${entityKind}:${targetObj.id || ""}:${fieldName}`;
      if (visiting.has(nodeKey)) {
        throw Object.assign(new Error("CYCLE_DETECTED"), { code: "CYCLE_DETECTED" });
      }
      visiting.add(nodeKey);
      try {
        const res = evaluateSemanticFormula(
          semForm,
          (refKey, innerVisit) => resolveRef(refKey, entityKind, targetObj, innerVisit),
          { visiting }
        );
        if (!res.ok) {
          errors.push({ entityKind, entityId: targetObj.id || null, fieldName, error: res.error });
          return coerceMetricScalar_(targetObj[fieldName], fieldName);
        }
        return res.value;
      } finally {
        visiting.delete(nodeKey);
      }
    }
    return coerceMetricScalar_(targetObj?.[fieldName], fieldName);
  };

  const resolveRef = (refKey, selfKind, selfObj, visiting) => {
    const parts = String(refKey || "").split(".");
    if (parts.some((p) => PROTOTYPE_KEYS.has(p))) return 0;

    if (parts[0] === "keyinfo" && parts.length === 2) {
      return coerceMetricScalar_(tenantKeyInfo?.[parts[1]], parts[1]);
    }
    if (parts[0] === "job" && parts.length === 2) {
      return evalEntityField("job", nextJob, parts[1], visiting);
    }
    if (parts[0] === "self" && parts.length === 2 && selfObj) {
      const canonicalField =
        selfKind === "job_expense" && parts[1] === "date" ? "received_date" : parts[1];
      return evalEntityField(selfKind, selfObj, canonicalField, visiting);
    }
    if (parts[0] === "inv" && parts.length === 3) {
      const ord = Number(parts[1]);
      const invObj = Number.isInteger(ord) ? invByOrder.get(ord) : null;
      if (!invObj) return 0;
      return evalEntityField("job_invoice", invObj, parts[2], visiting);
    }
    if (parts[0] === "exp" && parts.length === 3) {
      const ord = Number(parts[1]);
      const expObj = Number.isInteger(ord) ? expByOrder.get(ord) : null;
      if (!expObj) return 0;
      const canonicalField = parts[2] === "date" ? "received_date" : parts[2];
      return evalEntityField("job_expense", expObj, canonicalField, visiting);
    }
    return 0;
  };

  const applyEvaluatedField = (entityKind, targetObj, fieldName, rawVal) => {
    if (rawVal === null || rawVal === undefined) return;
    if (/date/i.test(fieldName)) {
      const formatted =
        typeof rawVal === "number" && rawVal >= 20000 && rawVal <= 90000
          ? toSheetDateFormat(rawVal)
          : String(rawVal);
      if (formatted && String(targetObj[fieldName] || "") !== String(formatted)) {
        targetObj[fieldName] = formatted;
        changedCount++;
      }
      return;
    }
    if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
      const rounded = Math.round(rawVal * 1e6) / 1e6;
      const prev = Number(targetObj[fieldName]);
      if (!Number.isFinite(prev) || Math.abs(prev - rounded) > 1e-6) {
        targetObj[fieldName] = /pct|likelihood/i.test(fieldName) ? rounded : Math.round(rounded * 100) / 100;
        changedCount++;
      }
      return;
    }
    if (String(targetObj[fieldName] ?? "") !== String(rawVal)) {
      targetObj[fieldName] = String(rawVal);
      changedCount++;
    }
  };

  for (const [entityKind, list] of [
    ["job", [nextJob]],
    ["job_invoice", nextInvoices],
    ["job_expense", nextExpenses],
  ]) {
    for (const item of list) {
      const sfMap = item?.semantic_formulas && typeof item.semantic_formulas === "object" ? item.semantic_formulas : null;
      if (!sfMap) continue;
      for (const [fieldName, expr] of Object.entries(sfMap)) {
        if (PROTOTYPE_KEYS.has(fieldName) || typeof expr !== "string" || !expr.trim().startsWith("=")) {
          continue;
        }
        try {
          const val = evalEntityField(entityKind, item, fieldName, new Set());
          applyEvaluatedField(entityKind, item, fieldName, val);
        } catch (err) {
          errors.push({ entityKind, entityId: item.id || null, fieldName, error: err?.code || err?.message });
        }
      }
    }
  }

  return {
    job: nextJob,
    invoices: nextInvoices,
    expenses: nextExpenses,
    changedCount,
    errors,
  };
}
