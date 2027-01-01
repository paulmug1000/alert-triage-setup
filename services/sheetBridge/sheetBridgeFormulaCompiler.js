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
import { isWave10DirectCostsV2Active, resolveDirectCostsSettings } from "../calcEngine/wave10DirectCostsVersion.js";
import { toSheetDateFormat } from "../../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/sheetBridge/sheetBridgeFormulaCompiler.js must never run in browser code."
  );
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SHEET_ERROR_PREFIX_RE = /^#(REF!|ERROR!|NAME\?|VALUE!|DIV\/0!|N\/A|NUM!|NULL!)/i;
const SHEET_EPOCH_UTC_MS = Date.UTC(1899, 11, 30);
const MS_PER_DAY = 86400000;

const INV_SLOT_STARTS_0 = [41, 48, 55];
const EXP_SLOT_STARTS_0 = [75, 82, 89];

const STANDARD_JOB_COL_TO_FIELD = Object.freeze({
  0: "customer_name", // A
  1: "job_name", // B
  2: "project_code", // C
  3: "date_confirmed", // D
  4: "lead_source", // E
  17: "recharged_expenses", // R
  30: "uneven_split", // AE
  32: "revenue", // AG
  33: "direct_costs", // AH
  34: "vat_applicable", // AI
  35: "job_type", // AJ
  36: "product_line", // AK
  37: "start_date", // AL
  38: "end_date", // AM
  39: "likelihood_pct", // AN
  107: "copied_to_confirmed", // DD
});

const STANDARD_JOB_FIELD_TO_COL = Object.freeze({
  customer_name: 0,
  job_name: 1,
  project_code: 2,
  date_confirmed: 3,
  lead_source: 4,
  recharged_expenses: 17,
  uneven_split: 30,
  revenue: 32,
  direct_costs: 33,
  vat_applicable: 34,
  job_type: 35,
  product_line: 36,
  start_date: 37,
  end_date: 38,
  likelihood_pct: 39,
  copied_to_confirmed: 107,
});

const JC_JOB_COL_TO_FIELD = Object.freeze({
  0: "customer_name", // A
  1: "job_name", // B
  2: "project_code", // C
  3: "date_confirmed", // D
  4: "lead_source", // E
  5: "jc_start_date", // F (pre-cutover compile safety)
  6: "jc_end_date", // G (pre-cutover compile safety)
  7: "jc_fixed_variable", // H (pre-cutover compile safety)
  8: "jc_job_revenue", // I (pre-cutover compile safety)
  9: "jc_likelihood_input", // J (pre-cutover compile safety)
  10: "jc_contractor_costs", // K (JC contractor_costs)
  12: "jc_equiv_days", // M (=AG/KeyInfo!$D$12)
  13: "jc_equiv_contractor_costs", // N (=M*KeyInfo!$D$13)
  14: "jc_contractor_costs_check", // O (=N-K)
  16: "jc_external_costs", // Q
  17: "recharged_expenses", // R
  19: "jc_prop_succ_fee_pct", // T (pre-cutover compile safety)
  20: "jc_prop_succ_fee_amt", // U (pre-cutover compile safety)
  21: "jc_prop_succ_fee_rec", // V (pre-cutover compile safety)
  23: "jc_col_x", // X (pre-cutover compile safety)
  24: "jc_col_y", // Y (pre-cutover compile safety)
  27: "jc_inv_no", // AB (pre-cutover compile safety)
  30: "uneven_split", // AE
  32: "revenue", // AG
  33: "direct_costs", // AH (=if(K+Q=0,"",K+Q))
  34: "vat_applicable", // AI
  35: "job_type", // AJ
  36: "product_line", // AK
  37: "start_date", // AL
  38: "end_date", // AM
  39: "likelihood_pct", // AN
  40: "jc_date_err_check", // AO (=if(AL>AM,"Err",""))
  107: "copied_to_confirmed", // DD
});

const JC_JOB_FIELD_TO_COL = Object.freeze(
  Object.fromEntries(Object.entries(JC_JOB_COL_TO_FIELD).map(([colStr, fieldName]) => [fieldName, Number(colStr)]))
);

const JOB_NON_NULLABLE_NUM_FIELDS = new Set(["revenue", "direct_costs", "recharged_expenses"]);
const JOB_NULLABLE_NUM_FIELDS = new Set([
  "jc_job_revenue",
  "jc_likelihood_input",
  "jc_contractor_costs",
  "jc_external_costs",
  "jc_prop_succ_fee_pct",
  "likelihood_pct",
  "jc_equiv_days",
  "jc_equiv_contractor_costs",
  "jc_contractor_costs_check",
  "jc_prop_succ_fee_amt",
  "jc_col_x",
  "jc_col_y",
]);
const JOB_2DP_SQL_FIELDS = new Set([
  "revenue",
  "direct_costs",
  "recharged_expenses",
  "jc_job_revenue",
  "jc_contractor_costs",
  "jc_external_costs",
]);

const INV_REL_TO_SEMANTIC_FIELD = Object.freeze({
  0: "amount",
  1: "invoice_ref",
  2: "send_date",
  3: "days_to_pay",
  4: "status",
  5: "of_which_recharged",
  6: "cost_month",
});

const INV_SEMANTIC_FIELD_TO_REL = Object.freeze({
  amount: 0,
  invoice_ref: 1,
  send_date: 2,
  days_to_pay: 3,
  status: 4,
  of_which_recharged: 5,
  cost_month: 6,
});

const EXP_REL_TO_SEMANTIC_FIELD = Object.freeze({
  0: "description",
  1: "amount",
  2: "vat_applicable",
  3: "date",
  4: "days_to_pay",
  5: "status",
  6: "external_app_id",
});

const EXP_SEMANTIC_FIELD_TO_REL = Object.freeze({
  description: 0,
  amount: 1,
  vat_applicable: 2,
  received_date: 3,
  date: 3,
  days_to_pay: 4,
  status: 5,
  external_app_id: 6,
});

export function getCompilerJobColToFieldMap(isJobCosting = false) {
  return isJobCosting ? JC_JOB_COL_TO_FIELD : STANDARD_JOB_COL_TO_FIELD;
}

export function getCompilerJobFieldToColMap(isJobCosting = false) {
  return isJobCosting ? JC_JOB_FIELD_TO_COL : STANDARD_JOB_FIELD_TO_COL;
}

/** @type {Map<string, string> | null} */
let _keyInfoFieldToCellMap = null;
function getKeyInfoFieldToCellMap_() {
  if (!_keyInfoFieldToCellMap) {
    /** @type {Map<string, string>} */
    const m = new Map(
      Object.entries(KEYINFO_CELL_TO_FIELD).map(([cellRef, field]) => [field, cellRef])
    );
    m.set("direct_costs_mode", "D8");
    m.set("job_costing_style", "D11");
    m.set("standard_charge_out_rate", "D12");
    m.set("use_direct_contractor_costs", "D8");
    m.set("use_direct_passthrough_costs", "D11");
    m.set("job_costing_pct", "D12");
    _keyInfoFieldToCellMap = m;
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

function readEntityFieldValue_(targetObj, entityKind, fieldName, isJobCosting = false) {
  if (!targetObj || typeof targetObj !== "object" || PROTOTYPE_KEYS.has(fieldName)) return "";
  const exactMap = targetObj?.semantic_formulas?._exact;
  if (exactMap && typeof exactMap === "object" && Object.prototype.hasOwnProperty.call(exactMap, fieldName)) {
    const exVal = exactMap[fieldName];
    if (typeof exVal === "number" && Number.isFinite(exVal)) {
      const scalarNum = Number(targetObj[fieldName]);
      if (Number.isFinite(scalarNum) && Math.abs(Math.round(exVal * 100) / 100 - Math.round(scalarNum * 100) / 100) < 1e-6) {
        return exVal;
      }
    }
  }
  const direct = targetObj[fieldName];
  if (direct !== undefined && direct !== null) return direct;
  if (entityKind === "job") {
    const col0 = (isJobCosting ? JC_JOB_FIELD_TO_COL : STANDARD_JOB_FIELD_TO_COL)[fieldName];
    if (Number.isInteger(col0) && targetObj.raw_scalars && Object.prototype.hasOwnProperty.call(targetObj.raw_scalars, String(col0))) {
      return targetObj.raw_scalars[String(col0)];
    }
  }
  const compMap = targetObj?.semantic_formulas?._computed;
  if (compMap && typeof compMap === "object" && Object.prototype.hasOwnProperty.call(compMap, fieldName)) {
    return compMap[fieldName];
  }
  return "";
}

function coerceMetricScalar_(raw, fieldName = "") {
  if (raw === null || raw === undefined || raw === "") return "";
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : "";
  const s = String(raw).trim();
  if (!s) return "";
  if (/date/i.test(fieldName)) {
    const ser = parseDateToSheetSerial_(s);
    if (ser !== null) return ser;
  }
  if (/pct|percent|rate|likelihood/i.test(fieldName) && s.endsWith("%")) {
    const pctNum = Number(s.slice(0, -1).replace(/,/g, "").trim());
    if (Number.isFinite(pctNum)) return pctNum / 100;
  }
  const cleaned = Number(s.replace(/[£$€,\s]/g, ""));
  if (/^[-+]?(?:\d[\d,]*(?:\.\d+)?|\.\d+)$/.test(s.replace(/[£$€\s]/g, "")) && Number.isFinite(cleaned)) {
    return cleaned;
  }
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
    peerByRow1 = null,
    isWave10V2 = undefined,
    tenantKeyInfo = null,
  } = context || {};
  const effWave10V2 = isWave10V2 !== undefined
    ? Boolean(isWave10V2)
    : Boolean(tenantKeyInfo && isWave10DirectCostsV2Active(tenantKeyInfo));

  const { invByCoord, expByCoord } = buildPlacementIndex_(Number(parentRow1 || 0), invPlacements, expPlacements);
  const jobColMap = isJobCosting || effWave10V2 ? JC_JOB_COL_TO_FIELD : STANDARD_JOB_COL_TO_FIELD;

  let forceExternal = false;
  let forceUnresolvedSheetRef = false;
  const refs = [];

  FORMULA_SEGMENT_SPLIT_RE.lastIndex = 0;
  const semanticFormula = raw.replace(
    FORMULA_SEGMENT_SPLIT_RE,
    (match, crossSheetRef, colPart, _dollarRow, rowStr) => {
      if (crossSheetRef) {
        const bangIdx = crossSheetRef.indexOf("!");
        const targetTab = crossSheetRef.slice(0, bangIdx).replace(/^'+|'+$/g, "").trim();
        const refPart = crossSheetRef.slice(bangIdx + 1).replace(/\$/g, "").toUpperCase();
        if (targetTab === "KeyInfo" && Object.prototype.hasOwnProperty.call(KEYINFO_CELL_TO_FIELD, refPart)) {
          let kiField = KEYINFO_CELL_TO_FIELD[refPart];
          if (effWave10V2 && refPart === "D12") kiField = "job_costing_pct";
          if (effWave10V2 && refPart === "D11") kiField = "use_direct_passthrough_costs";
          if (effWave10V2 && refPart === "D8") kiField = "use_direct_contractor_costs";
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

      // Check same-tab cross-job or retainer-period peer placements (UUID-addressed)
      if (peerByRow1 instanceof Map && peerByRow1.has(row1)) {
        const peer = peerByRow1.get(row1);
        if (peer?.entityType === "job" && peer.jobId) {
          const pColMap = peer.isJobCosting || effWave10V2 ? JC_JOB_COL_TO_FIELD : STANDARD_JOB_COL_TO_FIELD;
          const jField = pColMap[col0];
          if (jField && !PROTOTYPE_KEYS.has(jField)) {
            const semRef = `job_ref.${peer.jobId}.${jField}`;
            refs.push(semRef);
            return `@{${semRef}}`;
          }
        }
        if (slotInfo?.kind === "inv") {
          const peerInvId = peer?.invIdBySlot?.get(slotInfo.slotIndex);
          const sf = INV_REL_TO_SEMANTIC_FIELD[slotInfo.relCol];
          if (peerInvId && sf && !PROTOTYPE_KEYS.has(sf)) {
            const semRef = `inv_ref.${peerInvId}.${sf}`;
            refs.push(semRef);
            return `@{${semRef}}`;
          }
        } else if (slotInfo?.kind === "exp") {
          const peerExpId = peer?.expIdBySlot?.get(slotInfo.slotIndex);
          const sf = EXP_REL_TO_SEMANTIC_FIELD[slotInfo.relCol];
          if (peerExpId && sf && !PROTOTYPE_KEYS.has(sf)) {
            const semRef = `exp_ref.${peerExpId}.${sf}`;
            refs.push(semRef);
            return `@{${semRef}}`;
          }
        }
        if (peer?.entityType === "retainer_period" && peer.periodId) {
          const pColMap = peer.isJobCosting || effWave10V2 ? JC_JOB_COL_TO_FIELD : STANDARD_JOB_COL_TO_FIELD;
          const pField = pColMap[col0];
          if (pField && !PROTOTYPE_KEYS.has(pField)) {
            const semRef = `period_ref.${peer.periodId}.${pField}`;
            refs.push(semRef);
            return `@{${semRef}}`;
          }
        }
      }

      forceUnresolvedSheetRef = true;
      return match;
    }
  );

  if (forceExternal) {
    return {
      ok: true,
      kind: "bridge_owned_external",
      rawFormula: raw,
      semanticFormula: "",
      refs: [],
    };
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
    peerPlacementByEntityKey = null,
    isWave10V2 = undefined,
    tenantKeyInfo = null,
  } = placementCtx || {};
  const effWave10V2 = isWave10V2 !== undefined
    ? Boolean(isWave10V2)
    : Boolean(tenantKeyInfo && isWave10DirectCostsV2Active(tenantKeyInfo));

  const isConfTab = String(tabName || "").toLowerCase() !== "pipeline";
  const jobFieldToCol = isJobCosting || effWave10V2 ? JC_JOB_FIELD_TO_COL : STANDARD_JOB_FIELD_TO_COL;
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
      const col0 = jobFieldToCol[segments[1]] ?? JC_JOB_FIELD_TO_COL[segments[1]];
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

    if (segments[0] === "job_ref" && segments.length === 3 && peerPlacementByEntityKey instanceof Map) {
      const pInfo = peerPlacementByEntityKey.get(`job:${segments[1]}`);
      const pFieldToCol = (pInfo?.isJobCosting || effWave10V2 ? JC_JOB_FIELD_TO_COL : STANDARD_JOB_FIELD_TO_COL) || {};
      const col0 = pFieldToCol[segments[2]] ?? JC_JOB_FIELD_TO_COL[segments[2]];
      if (!pInfo || !Number.isInteger(col0) || !Number.isInteger(pInfo.row1) || pInfo.row1 < 1) {
        failed = true;
        return _full;
      }
      return `${colIdx0ToLetter(col0)}${pInfo.row1}`;
    }

    if (segments[0] === "period_ref" && segments.length === 3 && peerPlacementByEntityKey instanceof Map) {
      const pInfo = peerPlacementByEntityKey.get(`retainer_period:${segments[1]}`);
      const pFieldToCol = (pInfo?.isJobCosting || effWave10V2 ? JC_JOB_FIELD_TO_COL : STANDARD_JOB_FIELD_TO_COL) || {};
      const col0 = pFieldToCol[segments[2]] ?? JC_JOB_FIELD_TO_COL[segments[2]];
      if (!pInfo || !Number.isInteger(col0) || !Number.isInteger(pInfo.row1) || pInfo.row1 < 1) {
        failed = true;
        return _full;
      }
      return `${colIdx0ToLetter(col0)}${pInfo.row1}`;
    }

    if (segments[0] === "inv_ref" && segments.length === 3 && peerPlacementByEntityKey instanceof Map) {
      const pInfo = peerPlacementByEntityKey.get(`job_invoice:${segments[1]}`);
      const relCol = INV_SEMANTIC_FIELD_TO_REL[segments[2]];
      if (!pInfo || !Number.isInteger(relCol) || (!isConfTab && relCol >= 5)) {
        failed = true;
        return _full;
      }
      const base = INV_SLOT_STARTS_0[pInfo.slotIndex];
      if (base === undefined || !Number.isInteger(pInfo.row1) || pInfo.row1 < 1) {
        failed = true;
        return _full;
      }
      return `${colIdx0ToLetter(base + relCol)}${pInfo.row1}`;
    }

    if (segments[0] === "exp_ref" && segments.length === 3 && peerPlacementByEntityKey instanceof Map) {
      const pInfo = peerPlacementByEntityKey.get(`job_expense:${segments[1]}`);
      const relCol = EXP_SEMANTIC_FIELD_TO_REL[segments[2]];
      if (!pInfo || !Number.isInteger(relCol)) {
        failed = true;
        return _full;
      }
      const base = EXP_SLOT_STARTS_0[pInfo.slotIndex];
      if (base === undefined || !Number.isInteger(pInfo.row1) || pInfo.row1 < 1) {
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

function hasExplicitSemanticOrder_(v) {
  return v !== null && v !== undefined && v !== "" && Number.isInteger(Number(v));
}

function compareSemanticItems_(a, b) {
  const hasOrdA = hasExplicitSemanticOrder_(a?.slot_order);
  const hasOrdB = hasExplicitSemanticOrder_(b?.slot_order);
  if (hasOrdA && hasOrdB && Number(a.slot_order) !== Number(b.slot_order)) {
    return Number(a.slot_order) - Number(b.slot_order);
  }
  const roDiff = (Number(a?.row_offset) || 0) - (Number(b?.row_offset) || 0);
  if (roDiff !== 0) return roDiff;
  const siDiff = (Number(a?.slot_index) || 0) - (Number(b?.slot_index) || 0);
  if (siDiff !== 0) return siDiff;
  if (hasOrdA !== hasOrdB) return hasOrdA ? -1 : 1;
  return 0;
}

function indexSemanticItemsByOrder_(items = []) {
  const sorted = [...(Array.isArray(items) ? items : [])].sort(compareSemanticItems_);
  const byOrder = new Map();
  let nextFreeOrd = 0;
  for (const item of sorted) {
    let ord =
      hasExplicitSemanticOrder_(item?.slot_order) && Number(item.slot_order) >= 0
        ? Number(item.slot_order)
        : null;
    if (ord === null || byOrder.has(ord)) {
      while (byOrder.has(nextFreeOrd)) nextFreeOrd++;
      ord = nextFreeOrd++;
    }
    byOrder.set(ord, item);
  }
  return byOrder;
}

function normalizeItemsByJobId_(source) {
  if (source instanceof Map) return source;
  const byJobId = new Map();
  if (Array.isArray(source)) {
    for (const item of source) {
      const jid = item?.job_id;
      if (!jid) continue;
      if (!byJobId.has(jid)) byJobId.set(jid, []);
      byJobId.get(jid).push(item);
    }
  }
  return byJobId;
}

/**
 * Builds the cross-entity lookup structure required by
 * `evaluateJobSemanticFormulasInMemory` to resolve `job_ref`, `period_ref`,
 * `inv_ref`, and `exp_ref` references across jobs.
 */
export function buildJobSemanticPeerData({
  jobs = [],
  invoicesByJobId = null,
  expensesByJobId = null,
  retainerPeriodsByJobId = null,
} = {}) {
  const jobsById = new Map();
  const invsById = new Map();
  const expsById = new Map();
  const periodsById = new Map();
  const invByOrderByJobId = new Map();
  const expByOrderByJobId = new Map();

  const invMap = normalizeItemsByJobId_(invoicesByJobId);
  const expMap = normalizeItemsByJobId_(expensesByJobId);
  const periodMap = normalizeItemsByJobId_(retainerPeriodsByJobId);

  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (!job?.id) continue;
    jobsById.set(job.id, job);

    const invs = invMap.get(job.id) || [];
    invByOrderByJobId.set(job.id, indexSemanticItemsByOrder_(invs));
    for (const inv of invs) {
      if (inv?.id) invsById.set(inv.id, inv);
    }

    const exps = expMap.get(job.id) || [];
    expByOrderByJobId.set(job.id, indexSemanticItemsByOrder_(exps));
    for (const exp of exps) {
      if (exp?.id) expsById.set(exp.id, exp);
    }

    for (const period of periodMap.get(job.id) || []) {
      if (period?.id) periodsById.set(period.id, period);
    }
  }

  for (const [jid, invs] of invMap.entries()) {
    if (!invByOrderByJobId.has(jid)) invByOrderByJobId.set(jid, indexSemanticItemsByOrder_(invs));
    for (const inv of invs || []) {
      if (inv?.id && !invsById.has(inv.id)) invsById.set(inv.id, inv);
    }
  }
  for (const [jid, exps] of expMap.entries()) {
    if (!expByOrderByJobId.has(jid)) expByOrderByJobId.set(jid, indexSemanticItemsByOrder_(exps));
    for (const exp of exps || []) {
      if (exp?.id && !expsById.has(exp.id)) expsById.set(exp.id, exp);
    }
  }
  for (const periods of periodMap.values()) {
    for (const period of periods || []) {
      if (period?.id && !periodsById.has(period.id)) periodsById.set(period.id, period);
    }
  }

  return { jobsById, invsById, expsById, periodsById, invByOrderByJobId, expByOrderByJobId };
}

/**
 * Evaluates compiled `semantic_formulas` across a job, its invoices, and its
 * direct expenses directly in memory with zero 2D grid or A1 dependency.
 * Returns cloned records plus `changedCount`.
 */
export function evaluateJobSemanticFormulasInMemory({
  job = undefined,
  invoices = [],
  expenses = [],
  retainerPeriods = [],
  tenantKeyInfo = {},
  peerData = null,
} = {}) {
  if (!job || typeof job !== "object") {
    return { job, invoices, expenses, retainerPeriods, changedCount: 0, errors: [] };
  }

  const nextJob = { ...job };
  const nextInvoices = (Array.isArray(invoices) ? invoices : []).map((inv) => ({ ...inv }));
  const nextExpenses = (Array.isArray(expenses) ? expenses : []).map((exp) => ({ ...exp }));
  const nextPeriods = (Array.isArray(retainerPeriods) ? retainerPeriods : []).map((rp) => ({ ...rp }));
  nextInvoices.sort(compareSemanticItems_);
  nextExpenses.sort(compareSemanticItems_);

  const invByOrder = indexSemanticItemsByOrder_(nextInvoices);
  const expByOrder = indexSemanticItemsByOrder_(nextExpenses);

  const dcSettings = resolveDirectCostsSettings(tenantKeyInfo);
  const isJobCosting = Boolean(nextJob.is_job_costing) || dcSettings.wave10Active;
  const primaryScope = { job: nextJob, invByOrder, expByOrder, isJobCosting };
  const getScopeForJobId_ = (ownerJobId) => {
    if (!ownerJobId || String(ownerJobId) === String(nextJob.id || "")) return primaryScope;
    const pJob = peerData?.jobsById instanceof Map ? peerData.jobsById.get(ownerJobId) || null : null;
    const pInvByOrder =
      peerData?.invByOrderByJobId instanceof Map ? peerData.invByOrderByJobId.get(ownerJobId) || null : null;
    const pExpByOrder =
      peerData?.expByOrderByJobId instanceof Map ? peerData.expByOrderByJobId.get(ownerJobId) || null : null;
    return {
      job: pJob,
      invByOrder: pInvByOrder,
      expByOrder: pExpByOrder,
      isJobCosting: (pJob ? Boolean(pJob.is_job_costing) : isJobCosting) || dcSettings.wave10Active,
    };
  };

  const errors = [];
  let changedCount = 0;

  const evalEntityField = (
    entityKind,
    targetObj,
    fieldName,
    visiting = new Set(),
    scope = primaryScope,
    topLevelState = null
  ) => {
    if (!targetObj || PROTOTYPE_KEYS.has(fieldName) || String(fieldName).startsWith("_")) return "";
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
          (refKey, innerVisit) => resolveRef(refKey, entityKind, targetObj, innerVisit, scope),
          { visiting }
        );
        if (!res.ok) {
          if (topLevelState) topLevelState.failed = true;
          errors.push({ entityKind, entityId: targetObj.id || null, fieldName, error: res.error });
          const rawExisting = readEntityFieldValue_(targetObj, entityKind, fieldName, Boolean(scope?.isJobCosting));
          return coerceMetricScalar_(rawExisting, fieldName);
        }
        return res.value;
      } finally {
        visiting.delete(nodeKey);
      }
    }
    const rawExisting = readEntityFieldValue_(targetObj, entityKind, fieldName, Boolean(scope?.isJobCosting));
    return coerceMetricScalar_(rawExisting, fieldName);
  };

  const resolveRef = (refKey, selfKind, selfObj, visiting, scope = primaryScope) => {
    const parts = String(refKey || "").split(".");
    if (parts.some((p) => PROTOTYPE_KEYS.has(p))) return 0;

    if (parts[0] === "keyinfo" && parts.length === 2) {
      if (parts[1] === "job_costing_pct") return dcSettings.jobCostingPct;
      if (parts[1] === "use_direct_contractor_costs") return dcSettings.useDirectContractorCosts ? "Yes" : "No";
      if (parts[1] === "use_direct_passthrough_costs") return dcSettings.useDirectPassthroughCosts ? "Yes" : "No";
      return coerceMetricScalar_(tenantKeyInfo?.[parts[1]], parts[1]);
    }
    if (parts[0] === "job" && parts.length === 2) {
      return scope?.job ? evalEntityField("job", scope.job, parts[1], visiting, scope) : "";
    }
    if (parts[0] === "self" && parts.length === 2 && selfObj) {
      const canonicalField =
        selfKind === "job_expense" && parts[1] === "date" ? "received_date" : parts[1];
      return evalEntityField(selfKind, selfObj, canonicalField, visiting, scope);
    }
    if (parts[0] === "inv" && parts.length === 3) {
      const ord = Number(parts[1]);
      const invObj = Number.isInteger(ord) && scope?.invByOrder instanceof Map ? scope.invByOrder.get(ord) : null;
      if (!invObj) return 0;
      return evalEntityField("job_invoice", invObj, parts[2], visiting, scope);
    }
    if (parts[0] === "exp" && parts.length === 3) {
      const ord = Number(parts[1]);
      const expObj = Number.isInteger(ord) && scope?.expByOrder instanceof Map ? scope.expByOrder.get(ord) : null;
      if (!expObj) return 0;
      const canonicalField = parts[2] === "date" ? "received_date" : parts[2];
      return evalEntityField("job_expense", expObj, canonicalField, visiting, scope);
    }
    if (parts[0] === "job_ref" && parts.length === 3) {
      if (!(peerData?.jobsById instanceof Map)) {
        throw Object.assign(new Error("MISSING_PEER_DATA"), { code: "MISSING_PEER_DATA" });
      }
      const pJob = peerData.jobsById.get(parts[1]);
      return pJob ? evalEntityField("job", pJob, parts[2], visiting, getScopeForJobId_(pJob.id || parts[1])) : "";
    }
    if (parts[0] === "period_ref" && parts.length === 3) {
      if (!(peerData?.periodsById instanceof Map)) {
        throw Object.assign(new Error("MISSING_PEER_DATA"), { code: "MISSING_PEER_DATA" });
      }
      const pPer = peerData.periodsById.get(parts[1]);
      return pPer ? evalEntityField("retainer_period", pPer, parts[2], visiting, getScopeForJobId_(pPer.job_id)) : "";
    }
    if (parts[0] === "inv_ref" && parts.length === 3) {
      if (!(peerData?.invsById instanceof Map)) {
        throw Object.assign(new Error("MISSING_PEER_DATA"), { code: "MISSING_PEER_DATA" });
      }
      const pInv = peerData.invsById.get(parts[1]);
      return pInv ? evalEntityField("job_invoice", pInv, parts[2], visiting, getScopeForJobId_(pInv.job_id)) : "";
    }
    if (parts[0] === "exp_ref" && parts.length === 3) {
      if (!(peerData?.expsById instanceof Map)) {
        throw Object.assign(new Error("MISSING_PEER_DATA"), { code: "MISSING_PEER_DATA" });
      }
      const pExp = peerData.expsById.get(parts[1]);
      if (!pExp) return "";
      const canonicalField = parts[2] === "date" ? "received_date" : parts[2];
      return evalEntityField("job_expense", pExp, canonicalField, visiting, getScopeForJobId_(pExp.job_id));
    }
    return 0;
  };

  const applyEvaluatedField = (entityKind, targetObj, fieldName, rawVal) => {
    if (rawVal === null || rawVal === undefined || PROTOTYPE_KEYS.has(fieldName)) return;
    if (typeof rawVal === "string" && SHEET_ERROR_PREFIX_RE.test(rawVal.trim())) {
      errors.push({ entityKind, entityId: targetObj.id || null, fieldName, error: rawVal.trim() });
      return;
    }

    const updateExactMap_ = (fullFloat) => {
      const round2Val = Math.round(fullFloat * 100) / 100;
      const prevSf = targetObj.semantic_formulas && typeof targetObj.semantic_formulas === "object" ? targetObj.semantic_formulas : {};
      const prevExact = prevSf._exact && typeof prevSf._exact === "object" ? prevSf._exact : {};
      if (Math.abs(fullFloat - round2Val) > 1e-9) {
        const prevExVal = prevExact[fieldName];
        const hasPrevEx = prevExVal !== null && prevExVal !== undefined && prevExVal !== "" && Number.isFinite(Number(prevExVal));
        if (!hasPrevEx || Math.abs(Number(prevExVal) - fullFloat) > 1e-12) {
          targetObj.semantic_formulas = { ...prevSf, _exact: { ...prevExact, [fieldName]: fullFloat } };
          changedCount++;
        }
      } else if (Object.prototype.hasOwnProperty.call(prevExact, fieldName)) {
        const nextExact = { ...prevExact };
        delete nextExact[fieldName];
        const nextSf = { ...prevSf };
        if (Object.keys(nextExact).length > 0) nextSf._exact = nextExact;
        else delete nextSf._exact;
        targetObj.semantic_formulas = nextSf;
        changedCount++;
      }
    };

    if (/date/i.test(fieldName) && !/err_check/i.test(fieldName)) {
      const canonicalField =
        entityKind === "job_expense" && fieldName === "date" ? "received_date" : fieldName;
      const formatted =
        typeof rawVal === "number" && rawVal >= 20000 && rawVal <= 90000
          ? toSheetDateFormat(rawVal)
          : String(rawVal).trim();
      if (String(targetObj[canonicalField] ?? "") !== String(formatted)) {
        targetObj[canonicalField] = formatted;
        changedCount++;
      }
      return;
    }

    const isJobIntermediate =
      entityKind === "job" &&
      !JOB_2DP_SQL_FIELDS.has(fieldName) &&
      !Object.prototype.hasOwnProperty.call(targetObj, fieldName) &&
      ["jc_equiv_days", "jc_equiv_contractor_costs", "jc_contractor_costs_check", "jc_prop_succ_fee_amt", "jc_col_x", "jc_col_y", "jc_date_err_check"].includes(fieldName);

    if (isJobIntermediate) {
      const col0 = JC_JOB_FIELD_TO_COL[fieldName];
      const normVal =
        typeof rawVal === "number" && Number.isFinite(rawVal)
          ? Math.round(rawVal * 1e12) / 1e12
          : String(rawVal);
      const prevSf = targetObj.semantic_formulas && typeof targetObj.semantic_formulas === "object" ? targetObj.semantic_formulas : {};
      const prevComp = prevSf._computed && typeof prevSf._computed === "object" ? prevSf._computed : {};
      if (prevComp[fieldName] !== normVal) {
        targetObj.semantic_formulas = { ...prevSf, _computed: { ...prevComp, [fieldName]: normVal } };
        if (Number.isInteger(col0)) {
          const prevRs = targetObj.raw_scalars && typeof targetObj.raw_scalars === "object" ? { ...targetObj.raw_scalars } : {};
          if (normVal === "") delete prevRs[String(col0)];
          else prevRs[String(col0)] = normVal;
          targetObj.raw_scalars = prevRs;
        }
        changedCount++;
      }
      return;
    }

    if (rawVal === "") {
      if (entityKind === "job") {
        if (JOB_NON_NULLABLE_NUM_FIELDS.has(fieldName)) {
          if (Number(targetObj[fieldName] || 0) !== 0) {
            targetObj[fieldName] = 0;
            changedCount++;
          }
          updateExactMap_(0);
          return;
        }
        if (JOB_NULLABLE_NUM_FIELDS.has(fieldName)) {
          if (targetObj[fieldName] !== null) {
            targetObj[fieldName] = null;
            changedCount++;
          }
          updateExactMap_(0);
          return;
        }
      } else if (entityKind === "job_invoice" || entityKind === "job_expense") {
        if (fieldName === "amount" || fieldName === "of_which_recharged") {
          if (Number(targetObj[fieldName] || 0) !== 0) {
            targetObj[fieldName] = 0;
            changedCount++;
          }
          updateExactMap_(0);
          return;
        }
        if (fieldName === "days_to_pay") {
          if (targetObj[fieldName] !== null) {
            targetObj[fieldName] = null;
            changedCount++;
          }
          return;
        }
      }
    }

    if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
      const fullNum = Math.round(rawVal * 1e12) / 1e12;
      const isPct = /pct|likelihood/i.test(fieldName);
      const sqlVal = isPct ? Math.round(fullNum * 1e6) / 1e6 : Math.round(fullNum * 100) / 100;
      const contrSem = String(targetObj?.semantic_formulas?.jc_contractor_costs || "").replace(/\s+/g, "").toLowerCase();
      const isCanonicalAutoOrLegacyContrFormula =
        contrSem.includes("@{keyinfo.job_costing_pct}") ||
        contrSem.includes("@{keyinfo.contractor_day_rate}") ||
        contrSem.includes("@{keyinfo.standard_charge_out_rate}");
      if (
        entityKind === "job" &&
        fieldName === "jc_contractor_costs" &&
        isCanonicalAutoOrLegacyContrFormula &&
        Math.abs(sqlVal) <= 1e-9
      ) {
        if (targetObj.jc_contractor_costs !== null) {
          targetObj.jc_contractor_costs = null;
          changedCount++;
        }
        updateExactMap_(0);
        return;
      }
      const prev = targetObj[fieldName] === null || targetObj[fieldName] === undefined || targetObj[fieldName] === "" ? NaN : Number(targetObj[fieldName]);
      if (!Number.isFinite(prev) || Math.abs(prev - sqlVal) > (isPct ? 1e-6 : 1e-9)) {
        targetObj[fieldName] = sqlVal;
        changedCount++;
      }
      if (!isPct) updateExactMap_(fullNum);
      return;
    }

    if (String(targetObj[fieldName] ?? "") !== String(rawVal)) {
      targetObj[fieldName] = String(rawVal);
      changedCount++;
    }
  };

  for (const [entityKind, list] of [
    ["job", [nextJob]],
    ["retainer_period", nextPeriods],
    ["job_invoice", nextInvoices],
    ["job_expense", nextExpenses],
  ]) {
    for (const item of list) {
      const sfMap = item?.semantic_formulas && typeof item.semantic_formulas === "object" ? item.semantic_formulas : null;
      if (!sfMap) continue;
      for (const [fieldName, expr] of Object.entries(sfMap)) {
        if (
          PROTOTYPE_KEYS.has(fieldName) ||
          fieldName.startsWith("_") ||
          typeof expr !== "string" ||
          !expr.trim().startsWith("=")
        ) {
          continue;
        }
        try {
          const evalState = { failed: false };
          const val = evalEntityField(entityKind, item, fieldName, new Set(), primaryScope, evalState);
          if (!evalState.failed) {
            applyEvaluatedField(entityKind, item, fieldName, val);
          }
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
    retainerPeriods: nextPeriods,
    changedCount,
    errors,
  };
}
