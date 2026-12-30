/**
 * ============================================================================
 * PULSE PHASE 10 STAGE 2: PURE-ENTITY RELATIONAL JOB WRITE ENGINE
 * ============================================================================
 * Coordinate-free relational write & reconciliation engine replacing full-tab
 * blueprint reads (`getLiveClientTabGrid_`), 2D `evaluateJobCostingTabFormulasInMemory`,
 * and 2D `runAdjustAndNormalizeJobSlots_` on `stage2_write_mode === "pure_entity"`.
 *
 * Key responsibilities:
 *   1. Loads only the single target job bundle + `tenant_key_info` (zero blueprints).
 *   2. Synchronizes & evaluates `semantic_formulas` (including `_exact` IEEE-754 floats)
 *      via `sheetBridgeFormulaCompiler.js` + `semanticFormulaService.js`.
 *   3. Rebalances & normalizes invoices/expenses via pure-entity
 *      `services/domain/jobItemsDomainService.js`.
 *   4. Resolves accounting FKs, preserves slot UUIDs & blank-ref Sent/Paid guards,
 *      diffs SQL tables cleanly, syncs Bridge layout pins (`forceForOffBridge: true`),
 *      and triggers `commitDirectRelationalProjectionToEngine_`.
 * ============================================================================
 */

import crypto from "node:crypto";
import { colLetterToNum } from "./sheetUtils.js";
import { isMissingStage7RpcError } from "./stage7SchemaStatus.js";
import { parseDateToExcelSerial } from "./calcEngine/jobVectors.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { normalizeCellForStorage } from "./utils/sheetValueUtils.js";
import { extractJobInvoiceTimingMeta } from "./invoiceTimingSchemaStatus.js";
import {
  syncOriginalReceivedDateOnManualExpenseSave,
  syncOriginalSendDateOnManualInvoiceSave,
} from "./utils/retainerMatchingAndOriginalDateHelpers.js";
import { reconcileJobRecognitionScheduleOnJobMutation } from "./jobRecognitionScheduleService.js";
import {
  buildJobInvoiceLineIdsDbPatch,
  checkInvoiceLineAllocationsSchemaStatus,
  extractJobInvoiceLineIds,
} from "./invoiceLineAllocationsSchemaStatus.js";
import { addDaysYmd, normalizePaymentDateYmd } from "../utils/invoicePaymentDateEngine.js";
import {
  formatInvoiceRefForDisplay,
  isJobCostingStyle,
  isNoEndDateSentinel,
  isPlaceholderExpense,
  isPlaceholderInvoice,
  parseSheetDate,
  toSheetDateFormat,
} from "../utils/helpers.js";
import {
  computeJobCostingContractorFromBills,
  sumRealReceivedJobExpenses,
} from "../utils/jobItemsHelpers.js";
import {
  buildCanonicalJobTabHeaderRow,
  parseTabGridToRelationalModel,
  projectPhase8ModelToTabGrid,
} from "./relationalJobsService.js";
import { getToleranceValues } from "./sharedHelpers.js";
import {
  EXPENSE_REL_TO_FIELD,
  INVOICE_REL_TO_FIELD,
  JOB_COL_TO_FIELD,
  splitEntityFormulasAndNotes,
  syncJobBridgeLayoutAfterDirectWrite,
} from "./phase8BridgeLayoutService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import {
  compileJobEntityA1FormulaToSemantic,
  evaluateJobSemanticFormulasInMemory,
  getCompilerJobColToFieldMap,
  getCompilerJobFieldToColMap,
} from "./sheetBridge/sheetBridgeFormulaCompiler.js";
import { evaluateSemanticFormula, MAX_FORMULA_LENGTH } from "./semanticFormulaService.js";
import {
  buildCompatRawCellsForExpense,
  buildCompatRawCellsForInvoice,
  cloneJobItemsDomainState_,
  isFixedScheduleRetainerEntity,
  runRebalanceAndNormalizeJobItems,
} from "./domain/jobItemsDomainService.js";
import {
  DANGEROUS_FORMULA_FN_RE,
  UUID_REGEX,
  isClientSheetBridgeOff,
  parseValidSheetRow_,
  shiftFormulaRowsForIsolatedJob_,
  shiftIsolatedGridFormulas_,
} from "./relationalWorkspaceCore.js";

function writeVirtualGridCellLocal_(valuesGrid, formulasGrid, tabName, r0, c0, rawInput, { preserveFormulaEscape = false } = {}) {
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

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/relationalJobWriteEngine.js must never run in browser code."
  );
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SHEET_ERROR_PREFIX_RE = /^#(REF!|ERROR!|NAME\?|VALUE!|DIV\/0!|N\/A|NUM!|NULL!)/i;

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

function safeJsonClone_(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    out[k] = v && typeof v === "object" && !Array.isArray(v) ? safeJsonClone_(v) : Array.isArray(v) ? [...v] : v;
  }
  return out;
}

function mergePreservedJobExtraFieldsLocal_(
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
      if (PROTOTYPE_KEYS.has(k)) continue;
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
        if (PROTOTYPE_KEYS.has(lk)) continue;
        if (unlinkExternalRevenue && lk === "revenue") continue;
        nextLinks[lk] = lv;
      }
      if (Object.keys(nextLinks).length > 0) next._externalLinks = nextLinks;
      else delete next._externalLinks;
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
      if (!PROTOTYPE_KEYS.has(ok)) mergedOverrides[ok] = ov;
    }
    for (const [ok, ov] of Object.entries(formulaOverridesToAdd || {})) {
      if (!PROTOTYPE_KEYS.has(ok)) mergedOverrides[ok] = ov;
    }
    if (Object.keys(mergedOverrides).length > 0) next._formulaOverrides = mergedOverrides;
    else delete next._formulaOverrides;
  }
  return next;
}

function remapVirtualRowInObj_(obj, rowDelta) {
  if (!obj || typeof obj !== "object" || !rowDelta) return obj;
  const next = { ...obj };
  if (Number.isInteger(next.rowNum)) next.rowNum += rowDelta;
  if (Array.isArray(next.slotUpdates)) {
    next.slotUpdates = next.slotUpdates.map((u) =>
      u && typeof u === "object" && Number.isInteger(u.rowNum) ? { ...u, rowNum: u.rowNum + rowDelta } : u
    );
  }
  return next;
}

export function remapNormResForResponseLocal_(normRes, realParentRowNum, virtualParentRowNum = 2) {
  const rowDelta = Number(realParentRowNum) - Number(virtualParentRowNum);
  const placeholderAdjustment = normRes?.placeholderAdjustment
    ? remapVirtualRowInObj_(normRes.placeholderAdjustment, rowDelta)
    : null;
  const normalizedSlots = Array.isArray(normRes?.normalizedSlots)
    ? normRes.normalizedSlots.map((u) => remapVirtualRowInObj_(u, rowDelta))
    : [];
  return { placeholderAdjustment, normalizedSlots };
}

export function buildInvoiceNumberCandidates_(cleanRefSet) {
  const out = new Set();
  for (const raw of cleanRefSet) {
    const base = String(raw || "").replace(/^'/, "").trim();
    if (!base) continue;
    out.add(base);
    out.add(base.toUpperCase());
    out.add(base.toLowerCase());
    out.add(`'${base}`);
    out.add(`'${base.toUpperCase()}`);
    if (/^\d+$/.test(base)) {
      const noZero = base.replace(/^0+(?=\d)/, "") || "0";
      out.add(noZero);
      for (const padLen of [4, 5, 6, 7]) {
        if (noZero.length < padLen) out.add(noZero.padStart(padLen, "0"));
      }
      out.add(`INV-${base}`);
      out.add(`INV-${noZero}`);
      out.add(`INV-${base.padStart(4, "0")}`);
    } else {
      const m = base.match(/^([a-zA-Z]+[-_\s]?)(\d+)$/);
      if (m) {
        const prefix = m[1].toUpperCase();
        const digits = m[2];
        const noZero = digits.replace(/^0+(?=\d)/, "") || "0";
        out.add(`${prefix}${digits}`);
        out.add(`${prefix}${noZero}`);
        out.add(digits);
        out.add(noZero);
        for (const padLen of [4, 5, 6]) {
          if (noZero.length < padLen) out.add(`${prefix}${noZero.padStart(padLen, "0")}`);
        }
      }
    }
  }
  return [...out];
}

export function buildExternalIdCandidates_(cleanExtSet) {
  const out = new Set();
  for (const raw of cleanExtSet) {
    const base = String(raw || "").trim();
    if (!base) continue;
    out.add(base);
    out.add(base.toLowerCase());
    out.add(base.toUpperCase());
  }
  return [...out];
}

export async function resolveSlotFkMapsEngine_(supabase, clientId, { invoiceRefs = [], expenseIds = [] } = {}) {
  const invFkByRef = new Map();
  const expFkByExtId = new Map();
  const cleanRefSet = new Set((invoiceRefs || []).map((r) => String(r || "").replace(/^'/, "").trim().toLowerCase()).filter(Boolean));
  const cleanExtSet = new Set((expenseIds || []).map((e) => String(e || "").trim().toLowerCase()).filter(Boolean));
  const origRefs = (invoiceRefs || []).map((r) => String(r || "").replace(/^'/, "").trim()).filter(Boolean);
  const origExts = (expenseIds || []).map((e) => String(e || "").trim()).filter(Boolean);

  await Promise.all([
    cleanRefSet.size > 0
      ? (async () => {
          const candidates = buildInvoiceNumberCandidates_(origRefs);
          for (let i = 0; i < candidates.length; i += 200) {
            const chunk = candidates.slice(i, i + 200);
            const { data, error } = await supabase
              .from("accounting_invoices")
              .select("id, invoice_number, invoice_type")
              .eq("client_id", clientId)
              .eq("record_kind", "invoice")
              .in("invoice_number", chunk);
            if (!error && Array.isArray(data)) {
              for (const r of data) {
                const rawInvNo = String(r.invoice_number || "").replace(/^'/, "").trim();
                const rawKey = rawInvNo.toLowerCase();
                const rawNoZero = rawKey.replace(/^0+(?=\d)/, "");
                if (rawKey && cleanRefSet.has(rawKey) && !invFkByRef.has(rawKey)) {
                  invFkByRef.set(rawKey, r.id);
                }
                if (rawNoZero && cleanRefSet.has(rawNoZero) && !invFkByRef.has(rawNoZero)) {
                  invFkByRef.set(rawNoZero, r.id);
                }
              }
            }
          }
          const hasUnresolvedInv = [...cleanRefSet].some((k) => {
            const noZ = k.replace(/^0+(?=\d)/, "");
            return !invFkByRef.has(k) && (!noZ || !invFkByRef.has(noZ));
          });
          if (!hasUnresolvedInv) return;

          let invFormatRule = "";
          try {
            const [cfg, tkiForFk] = await Promise.all([
              loadTenantConnectorConfig(clientId, { supabase }).catch(() => null),
              loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
            ]);
            const headerRows = cfg?.inv_app_list_meta?.headerRows || [];
            invFormatRule = String(
              tkiForFk?.automation_config?.invoiceNumberFormatting ||
                headerRows?.[0]?.[5] ||
                ""
            ).trim().toLowerCase();
          } catch {
            invFormatRule = "";
          }
          for (let from = 0; ; from += 1000) {
            const { data, error } = await supabase
              .from("accounting_invoices")
              .select("id, invoice_number, invoice_type")
              .eq("client_id", clientId)
              .eq("record_kind", "invoice")
              .order("id", { ascending: true })
              .range(from, from + 999);
            if (error || !Array.isArray(data) || data.length === 0) break;
            for (const r of data) {
              const rawInvNo = String(r.invoice_number || "").replace(/^'/, "").trim();
              const rawKey = rawInvNo.toLowerCase();
              const rawNoZero = rawKey.replace(/^0+(?=\d)/, "");
              if (rawKey && cleanRefSet.has(rawKey) && !invFkByRef.has(rawKey)) {
                invFkByRef.set(rawKey, r.id);
              }
              if (rawNoZero && cleanRefSet.has(rawNoZero) && !invFkByRef.has(rawNoZero)) {
                invFkByRef.set(rawNoZero, r.id);
              }
              if (invFormatRule && invFormatRule !== "full" && rawInvNo) {
                const fmtKey = String(
                  formatInvoiceRefForDisplay(rawInvNo, invFormatRule, { invoiceType: r.invoice_type }) || rawInvNo
                ).trim().toLowerCase();
                const fmtNoZero = fmtKey.replace(/^0+(?=\d)/, "");
                if (fmtKey && cleanRefSet.has(fmtKey) && !invFkByRef.has(fmtKey)) {
                  invFkByRef.set(fmtKey, r.id);
                }
                if (fmtNoZero && cleanRefSet.has(fmtNoZero) && !invFkByRef.has(fmtNoZero)) {
                  invFkByRef.set(fmtNoZero, r.id);
                }
              }
            }
            if (data.length < 1000) break;
          }
        })().catch(() => {})
      : Promise.resolve(),
    cleanExtSet.size > 0
      ? (async () => {
          const candidates = buildExternalIdCandidates_(origExts);
          for (let i = 0; i < candidates.length; i += 200) {
            const chunk = candidates.slice(i, i + 200);
            const { data, error } = await supabase
              .from("accounting_direct_costs")
              .select("id, external_id")
              .eq("client_id", clientId)
              .in("external_id", chunk);
            if (!error && Array.isArray(data)) {
              for (const r of data) {
                const k = String(r.external_id || "").trim().toLowerCase();
                if (k && cleanExtSet.has(k) && !expFkByExtId.has(k)) expFkByExtId.set(k, r.id);
              }
            }
          }
          const hasUnresolvedExt = [...cleanExtSet].some((k) => !expFkByExtId.has(k));
          if (!hasUnresolvedExt) return;

          for (let from = 0; ; from += 1000) {
            const { data, error } = await supabase
              .from("accounting_direct_costs")
              .select("id, external_id")
              .eq("client_id", clientId)
              .order("id", { ascending: true })
              .range(from, from + 999);
            if (error || !Array.isArray(data) || data.length === 0) break;
            for (const r of data) {
              const k = String(r.external_id || "").trim().toLowerCase();
              if (k && cleanExtSet.has(k) && !expFkByExtId.has(k)) expFkByExtId.set(k, r.id);
            }
            if (data.length < 1000) break;
          }
        })().catch(() => {})
      : Promise.resolve(),
  ]);

  return { invFkByRef, expFkByExtId };
}

/**
 * Loads only the single job's relational context + `tenant_key_info` (zero blueprint reads).
 */
export async function loadPureJobWriteContext_(supabase, sbCtx, { tabName = "Confirmed", job = undefined } = {}) {
  const layoutSelectCols =
    "entity_type, entity_id, parent_entity_id, sheet_row_num, child_row_count, row_offset, slot_index, sheet_cell_formulas, sheet_cell_notes, layout_metadata";
  const fetchJobLayoutRows = async () => {
    if (!job?.id) return new Map();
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

  const [invRes, expRes, retRes, bridgeLayoutByEntityKey, seriesRow, tenantKeyInfo] = await Promise.all([
    job?.id
      ? supabase
          .from("pulse_job_invoices")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("job_id", job.id)
          .order("slot_order", { ascending: true })
          .order("row_offset", { ascending: true })
          .order("slot_index", { ascending: true })
      : Promise.resolve({ data: [], error: null }),
    job?.id
      ? supabase
          .from("pulse_job_expenses")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("job_id", job.id)
          .order("slot_order", { ascending: true })
          .order("row_offset", { ascending: true })
          .order("slot_index", { ascending: true })
      : Promise.resolve({ data: [], error: null }),
    job?.id
      ? supabase
          .from("pulse_retainer_periods")
          .select("*")
          .eq("client_id", sbCtx.clientId)
          .eq("job_id", job.id)
          .order("period_index", { ascending: true })
      : Promise.resolve({ data: [], error: null }),
    fetchJobLayoutRows(),
    job?.retainer_series_id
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
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
  ]);

  if (invRes.error) throw new Error(`Failed loading invoices for job ${job?.id}: ${invRes.error.message}`);
  if (expRes.error) throw new Error(`Failed loading expenses for job ${job?.id}: ${expRes.error.message}`);

  const isJobCosting =
    Boolean(job?.is_job_costing) ||
    String(tenantKeyInfo?.job_costing_style || "").trim().toLowerCase() === "jobcosting" ||
    Boolean(sbCtx?.metadata?.jobCosting);

  const headerRow = buildCanonicalJobTabHeaderRow(tabName, { isJobCosting });

  return {
    existingInvs: invRes.data || [],
    existingExps: expRes.data || [],
    existingRetPeriods: retRes.data || [],
    bridgeLayoutByEntityKey,
    seriesRow,
    tenantKeyInfo: tenantKeyInfo || {},
    isJobCosting,
    headerRow,
  };
}

/**
 * Compiles active formulas into `semantic_formulas`, drops stale formula entries
 * when a field is overwritten with a static value, and evaluates all active
 * `semantic_formulas` directly in memory (zero 2D grids).
 */
export function syncAndEvaluatePureJobFormulas_({
  tabName = "Confirmed",
  job = undefined,
  invoices = [],
  expenses = [],
  retainerPeriods = [],
  tenantKeyInfo = {},
  realParentRow1 = 2,
  priorValuesForErrorGuard = null,
} = {}) {
  const cloned = cloneJobItemsDomainState_({ job, invoices, expenses, retainerPeriods });
  const isJc = Boolean(
    cloned.job?.is_job_costing || String(/** @type {any} */ (tenantKeyInfo)?.job_costing_style || "").trim().toLowerCase() === "jobcosting"
  );
  const jobColToField = getCompilerJobColToFieldMap(isJc);
  const jobFieldToCol = getCompilerJobFieldToColMap(isJc);

  const invPlacements = cloned.invoices.map((inv, idx) => ({
    invoice: { ...inv, slot_order: Number.isInteger(Number(inv.slot_order)) ? Number(inv.slot_order) : idx },
    rowNum: realParentRow1 + (Number(inv.row_offset) || 0),
    rowOffset: Number(inv.row_offset) || 0,
    slotIndex: Number(inv.slot_index) || 0,
  }));
  const expPlacements = cloned.expenses.map((exp, idx) => ({
    expense: { ...exp, slot_order: Number.isInteger(Number(exp.slot_order)) ? Number(exp.slot_order) : idx },
    rowNum: realParentRow1 + (Number(exp.row_offset) || 0),
    rowOffset: Number(exp.row_offset) || 0,
    slotIndex: Number(exp.slot_index) || 0,
  }));

  const peerByRow1 = new Map();
  const invIdByRowAndSlot = new Map();
  for (const pl of invPlacements) {
    if (!invIdByRowAndSlot.has(pl.rowNum)) invIdByRowAndSlot.set(pl.rowNum, new Map());
    if (pl.invoice?.id) invIdByRowAndSlot.get(pl.rowNum).set(pl.slotIndex, pl.invoice.id);
  }
  const expIdByRowAndSlot = new Map();
  for (const pl of expPlacements) {
    if (!expIdByRowAndSlot.has(pl.rowNum)) expIdByRowAndSlot.set(pl.rowNum, new Map());
    if (pl.expense?.id) expIdByRowAndSlot.get(pl.rowNum).set(pl.slotIndex, pl.expense.id);
  }
  peerByRow1.set(realParentRow1, {
    entityType: "job",
    jobId: cloned.job?.id || null,
    isJobCosting: isJc,
    invIdBySlot: invIdByRowAndSlot.get(realParentRow1) || new Map(),
    expIdBySlot: expIdByRowAndSlot.get(realParentRow1) || new Map(),
  });
  let maxChildOffForPeer = Math.max(0, Number(cloned.job?.sheet_child_row_count) || 0);
  const periodOffById = new Map();
  for (const pl of invPlacements) {
    if (pl.invoice?.retainer_period_id && !periodOffById.has(pl.invoice.retainer_period_id)) {
      periodOffById.set(pl.invoice.retainer_period_id, pl.rowOffset);
    }
    if (pl.rowOffset > maxChildOffForPeer) maxChildOffForPeer = pl.rowOffset;
  }
  for (const pl of expPlacements) {
    if (pl.expense?.retainer_period_id && !periodOffById.has(pl.expense.retainer_period_id)) {
      periodOffById.set(pl.expense.retainer_period_id, pl.rowOffset);
    }
    if (pl.rowOffset > maxChildOffForPeer) maxChildOffForPeer = pl.rowOffset;
  }
  for (const p of cloned.retainerPeriods || []) {
    const pIdx = Number(p.period_index);
    const pOff = (p.id && periodOffById.get(p.id)) ?? (Number.isInteger(pIdx) ? pIdx + 1 : 1);
    if (pOff > maxChildOffForPeer) maxChildOffForPeer = pOff;
    const pRow1 = realParentRow1 + pOff;
    if (!peerByRow1.has(pRow1)) {
      peerByRow1.set(pRow1, {
        entityType: "retainer_period",
        jobId: cloned.job?.id || null,
        periodId: p.id || null,
        isJobCosting: isJc,
        invIdBySlot: invIdByRowAndSlot.get(pRow1) || new Map(),
        expIdBySlot: expIdByRowAndSlot.get(pRow1) || new Map(),
      });
    }
  }
  for (let off = 1; off <= maxChildOffForPeer; off++) {
    const cRow1 = realParentRow1 + off;
    if (!peerByRow1.has(cRow1)) {
      peerByRow1.set(cRow1, {
        entityType: "child_row",
        jobId: cloned.job?.id || null,
        isJobCosting: isJc,
        invIdBySlot: invIdByRowAndSlot.get(cRow1) || new Map(),
        expIdBySlot: expIdByRowAndSlot.get(cRow1) || new Map(),
      });
    }
  }

  // Rebuild `job.semantic_formulas` strictly from active formulas + preserved `_exact`/`_computed` metadata
  const prevJobSf = cloned.job.semantic_formulas || {};
  const nextJobSf = {};
  if (prevJobSf._exact && typeof prevJobSf._exact === "object") nextJobSf._exact = { ...prevJobSf._exact };
  if (prevJobSf._computed && typeof prevJobSf._computed === "object") nextJobSf._computed = { ...prevJobSf._computed };

  const activeJobFormulaFields = new Set();
  for (const [fName, expr] of Object.entries(cloned.job.field_formulas || {})) {
    if (PROTOTYPE_KEYS.has(fName) || fName.startsWith("_") || !isFormulaStr_(expr)) continue;
    activeJobFormulaFields.add(fName);
    const comp = compileJobEntityA1FormulaToSemantic(expr, {
      tabName,
      isJobCosting: isJc,
      entityType: "job",
      parentRow1: realParentRow1,
      invPlacements,
      expPlacements,
      peerByRow1,
    });
    if (comp.ok && (comp.kind === "semantic" || comp.kind === "literal")) {
      nextJobSf[fName] = comp.semanticFormula;
    }
  }
  const activeChildSf = {};
  for (const [k, expr] of Object.entries(cloned.job.custom_formulas || {})) {
    if (PROTOTYPE_KEYS.has(k) || k.startsWith("fg:") || !isFormulaStr_(expr)) continue;
    const colon = k.indexOf(":");
    if (colon <= 0) continue;
    const off = parseInt(k.slice(0, colon), 10);
    const col = parseInt(k.slice(colon + 1), 10);
    if (!Number.isInteger(off) || !Number.isInteger(col)) continue;
    const fName = jobColToField[col];
    if (!fName || PROTOTYPE_KEYS.has(fName)) continue;
    if (off === 0) {
      activeJobFormulaFields.add(fName);
      if (!nextJobSf[fName]) {
        const comp = compileJobEntityA1FormulaToSemantic(expr, {
          tabName,
          isJobCosting: isJc,
          entityType: "job",
          parentRow1: realParentRow1,
          invPlacements,
          expPlacements,
        });
        if (comp.ok && (comp.kind === "semantic" || comp.kind === "literal")) {
          nextJobSf[fName] = comp.semanticFormula;
        }
      }
    } else {
      const comp = compileJobEntityA1FormulaToSemantic(expr, {
        tabName,
        isJobCosting: isJc,
        entityType: "job",
        parentRow1: realParentRow1 + off,
        invPlacements,
        expPlacements,
        peerByRow1,
      });
      if (comp.ok && (comp.kind === "semantic" || comp.kind === "literal")) {
        activeChildSf[k] = comp.semanticFormula;
      }
    }
  }
  if (Object.keys(activeChildSf).length > 0) nextJobSf._child = activeChildSf;
  if (nextJobSf._exact) {
    for (const fName of Object.keys(nextJobSf._exact)) {
      if (!activeJobFormulaFields.has(fName) && Math.abs((Number(cloned.job[fName]) || 0) - Number(nextJobSf._exact[fName])) < 1e-9) {
        delete nextJobSf._exact[fName];
      }
    }
    if (Object.keys(nextJobSf._exact).length === 0) delete nextJobSf._exact;
  }
  cloned.job.semantic_formulas = nextJobSf;

  for (let i = 0; i < cloned.invoices.length; i++) {
    const inv = cloned.invoices[i];
    const prevSf = inv.semantic_formulas || {};
    const nextSf = {};
    if (prevSf._exact && typeof prevSf._exact === "object") nextSf._exact = { ...prevSf._exact };
    const r1 = realParentRow1 + (Number(inv.row_offset) || 0);
    for (const [fName, expr] of Object.entries(inv.field_formulas || {})) {
      if (PROTOTYPE_KEYS.has(fName) || fName.startsWith("_") || !isFormulaStr_(expr)) continue;
      const comp = compileJobEntityA1FormulaToSemantic(expr, {
        tabName,
        isJobCosting: isJc,
        entityType: "job_invoice",
        parentRow1: realParentRow1,
        itemRow1: r1,
        slotIndex: Number(inv.slot_index) || 0,
        invPlacements,
        expPlacements,
        peerByRow1,
      });
      if (comp.ok && (comp.kind === "semantic" || comp.kind === "literal")) {
        nextSf[fName] = comp.semanticFormula;
      }
    }
    for (const [k, expr] of Object.entries(inv.custom_formulas || {})) {
      if (PROTOTYPE_KEYS.has(k) || k.startsWith("fg:") || !isFormulaStr_(expr)) continue;
      const rel = parseInt(k, 10);
      const fName = INVOICE_REL_TO_FIELD.get(rel);
      if (!fName || nextSf[fName]) continue;
      const comp = compileJobEntityA1FormulaToSemantic(expr, {
        tabName,
        isJobCosting: isJc,
        entityType: "job_invoice",
        parentRow1: realParentRow1,
        itemRow1: r1,
        slotIndex: Number(inv.slot_index) || 0,
        invPlacements,
        expPlacements,
        peerByRow1,
      });
      if (comp.ok && (comp.kind === "semantic" || comp.kind === "literal")) {
        nextSf[fName] = comp.semanticFormula;
      }
    }
    inv.semantic_formulas = nextSf;
  }

  for (let i = 0; i < cloned.expenses.length; i++) {
    const exp = cloned.expenses[i];
    const prevSf = exp.semantic_formulas || {};
    const nextSf = {};
    if (prevSf._exact && typeof prevSf._exact === "object") nextSf._exact = { ...prevSf._exact };
    const r1 = realParentRow1 + (Number(exp.row_offset) || 0);
    for (const [fName, expr] of Object.entries(exp.field_formulas || {})) {
      if (PROTOTYPE_KEYS.has(fName) || fName.startsWith("_") || !isFormulaStr_(expr)) continue;
      const comp = compileJobEntityA1FormulaToSemantic(expr, {
        tabName,
        isJobCosting: isJc,
        entityType: "job_expense",
        parentRow1: realParentRow1,
        itemRow1: r1,
        slotIndex: Number(exp.slot_index) || 0,
        invPlacements,
        expPlacements,
        peerByRow1,
      });
      if (comp.ok && (comp.kind === "semantic" || comp.kind === "literal")) {
        nextSf[fName] = comp.semanticFormula;
      }
    }
    for (const [k, expr] of Object.entries(exp.custom_formulas || {})) {
      if (PROTOTYPE_KEYS.has(k) || k.startsWith("fg:") || !isFormulaStr_(expr)) continue;
      const rel = parseInt(k, 10);
      const fName = EXPENSE_REL_TO_FIELD.get(rel);
      if (!fName || nextSf[fName]) continue;
      const comp = compileJobEntityA1FormulaToSemantic(expr, {
        tabName,
        isJobCosting: isJc,
        entityType: "job_expense",
        parentRow1: realParentRow1,
        itemRow1: r1,
        slotIndex: Number(exp.slot_index) || 0,
        invPlacements,
        expPlacements,
        peerByRow1,
      });
      if (comp.ok && (comp.kind === "semantic" || comp.kind === "literal")) {
        nextSf[fName] = comp.semanticFormula;
      }
    }
    exp.semantic_formulas = nextSf;
  }

  // Pre-seed prior valid cached values if a formula cell currently looks blank/error
  if (priorValuesForErrorGuard?.job) {
    for (const [fName, expr] of Object.entries(cloned.job.semantic_formulas || {})) {
      if (fName.startsWith("_") || typeof expr !== "string") continue;
      const curV = cloned.job[fName];
      const prevV = priorValuesForErrorGuard.job[fName];
      if ((curV === "" || curV === null || curV === undefined || isSheetErrorVal_(curV)) && prevV !== undefined && prevV !== null && prevV !== "" && !isSheetErrorVal_(prevV)) {
        cloned.job[fName] = prevV;
      }
    }
  }

  const evalRes = evaluateJobSemanticFormulasInMemory({
    job: cloned.job,
    invoices: cloned.invoices,
    expenses: cloned.expenses,
    retainerPeriods: cloned.retainerPeriods,
    tenantKeyInfo,
  });

  // Evaluate any child-row formula (`off >= 1`) into `extra_fields` (multi-pass fixed point)
  const evaluatedJob = evalRes.job;
  const childSfMap = evaluatedJob.semantic_formulas?._child;
  if (childSfMap && typeof childSfMap === "object") {
    const nextExtra = { ...(evaluatedJob.extra_fields || {}) };
    const evalInvById = new Map((evalRes.invoices || []).filter((x) => x?.id).map((x) => [x.id, x]));
    const evalInvByOrd = new Map(
      (evalRes.invoices || []).map((x, idx) => [Number.isInteger(Number(x.slot_order)) ? Number(x.slot_order) : idx, x])
    );
    const evalExpById = new Map((evalRes.expenses || []).filter((x) => x?.id).map((x) => [x.id, x]));
    const evalExpByOrd = new Map(
      (evalRes.expenses || []).map((x, idx) => [Number.isInteger(Number(x.slot_order)) ? Number(x.slot_order) : idx, x])
    );
    const periodById = new Map((evalRes.retainerPeriods || cloned.retainerPeriods || []).filter((p) => p?.id).map((p) => [p.id, p]));
    const childEntries = Object.entries(childSfMap).filter(
      ([k, semExpr]) => !PROTOTYPE_KEYS.has(k) && typeof semExpr === "string" && semExpr.trim().startsWith("=")
    );
    for (let pass = 0; pass < 4 && childEntries.length > 0; pass++) {
      let changedInPass = false;
      for (const [k, semExpr] of childEntries) {
        const colon = k.indexOf(":");
        const off = colon > 0 ? parseInt(k.slice(0, colon), 10) : -1;
        const col = colon > 0 ? parseInt(k.slice(colon + 1), 10) : -1;
        const fName = jobColToField[col] || "";
        const cRes = evaluateSemanticFormula(semExpr, (refKey) => {
          const parts = String(refKey || "").split(".");
          if (parts.some((p) => PROTOTYPE_KEYS.has(p))) return 0;
          if (parts[0] === "keyinfo" && parts.length === 2) return tenantKeyInfo?.[parts[1]] ?? "";
          if (parts[0] === "job" && parts.length === 2) {
            const refCol = jobFieldToCol[parts[1]];
            if (Number.isInteger(off) && off >= 1 && Number.isInteger(refCol) && Object.prototype.hasOwnProperty.call(nextExtra, `${off}:${refCol}`)) {
              return nextExtra[`${off}:${refCol}`];
            }
            if (Number.isInteger(refCol) && (refCol === 0 || refCol === 1 || refCol === 34)) {
              return evaluatedJob?.[parts[1]] ?? "";
            }
            return !evaluatedJob?.id
              ? evaluatedJob?.[parts[1]] ?? evaluatedJob?.raw_scalars?.[String(refCol)] ?? ""
              : "";
          }
          if (parts[0] === "job_ref" && parts.length === 3) {
            if (!evaluatedJob?.id || parts[1] === evaluatedJob.id) {
              const refCol = jobFieldToCol[parts[2]];
              return evaluatedJob?.[parts[2]] ?? evaluatedJob?.raw_scalars?.[String(refCol)] ?? "";
            }
            return "";
          }
          if (parts[0] === "period_ref" && parts.length === 3) {
            const pr = periodById.get(parts[1]);
            const refCol = jobFieldToCol[parts[2]];
            return pr?.[parts[2]] ?? (Number.isInteger(refCol) ? pr?.metadata?.childCols?.[String(refCol)] : undefined) ?? "";
          }
          if (parts[0] === "inv" && parts.length === 3) return evalInvByOrd.get(Number(parts[1]))?.[parts[2]] ?? "";
          if (parts[0] === "inv_ref" && parts.length === 3) return evalInvById.get(parts[1])?.[parts[2]] ?? "";
          if (parts[0] === "exp" && parts.length === 3) return evalExpByOrd.get(Number(parts[1]))?.[parts[2]] ?? "";
          if (parts[0] === "exp_ref" && parts.length === 3) return evalExpById.get(parts[1])?.[parts[2]] ?? "";
          return "";
        });
        if (cRes.ok && !isSheetErrorVal_(cRes.value)) {
          const val = /date/i.test(fName) && typeof cRes.value === "number" ? toSheetDateFormat(cRes.value) : cRes.value;
          const prevV = nextExtra[k];
          if (val === "" || val === null || val === undefined) {
            if (Object.prototype.hasOwnProperty.call(nextExtra, k)) {
              delete nextExtra[k];
              changedInPass = true;
            }
          } else if (prevV !== val) {
            nextExtra[k] = val;
            changedInPass = true;
          }
        }
      }
      if (!changedInPass) break;
    }
    evaluatedJob.extra_fields = nextExtra;
  }

  // Keep `raw_scalars` & `raw_cells` compat mirrors synced with evaluated formula outputs
  for (const [fName, expr] of Object.entries(evaluatedJob.semantic_formulas || {})) {
    if (fName.startsWith("_") || typeof expr !== "string") continue;
    const cIdx = jobFieldToCol[fName];
    if (!Number.isInteger(cIdx)) continue;
    const exactNum = evaluatedJob.semantic_formulas?._exact?.[fName];
    let compatVal = typeof exactNum === "number" && Number.isFinite(exactNum) ? exactNum : evaluatedJob[fName];
    if (typeof compatVal === "string" && compatVal.trim() !== "" && /date/i.test(fName) && !/err_check/i.test(fName)) {
      const ser = parseDateToExcelSerial(compatVal);
      if (ser !== null && Number.isFinite(ser)) compatVal = ser;
    }
    if (compatVal === "" || compatVal === null || compatVal === undefined) {
      delete evaluatedJob.raw_scalars[String(cIdx)];
    } else {
      evaluatedJob.raw_scalars[String(cIdx)] = compatVal;
    }
  }
  const isConfTab = String(tabName || "").toLowerCase() !== "pipeline";
  for (const inv of evalRes.invoices) {
    if (inv.semantic_formulas && Object.keys(inv.semantic_formulas).some((k) => !k.startsWith("_"))) {
      inv.raw_cells = buildCompatRawCellsForInvoice(inv, isConfTab);
    }
  }
  for (const exp of evalRes.expenses) {
    if (exp.semantic_formulas && Object.keys(exp.semantic_formulas).some((k) => !k.startsWith("_"))) {
      exp.raw_cells = buildCompatRawCellsForExpense(exp);
    }
  }

  return {
    job: evaluatedJob,
    invoices: evalRes.invoices,
    expenses: evalRes.expenses,
    retainerPeriods: evalRes.retainerPeriods,
    errors: evalRes.errors,
  };
}

const PURE_EVAL_JOB_SCALAR_FIELDS = [
  "customer_name",
  "job_name",
  "project_code",
  "lead_owner",
  "date_confirmed",
  "lead_source",
  "uneven_split",
  "revenue",
  "direct_costs",
  "recharged_expenses",
  "vat_applicable",
  "job_type",
  "product_line",
  "start_date",
  "end_date",
  "no_end_date",
  "likelihood_pct",
  "copied_to_confirmed",
  "jc_start_date",
  "jc_end_date",
  "jc_fixed_variable",
  "jc_job_revenue",
  "jc_likelihood_input",
  "jc_contractor_costs",
  "jc_external_costs",
  "jc_prop_succ_fee_pct",
  "jc_prop_succ_fee_rec",
  "jc_inv_no",
];

const PURE_EVAL_INV_SCALAR_FIELDS = [
  "amount",
  "of_which_recharged",
  "invoice_ref",
  "send_date",
  "days_to_pay",
  "status",
  "cost_month",
];

const PURE_EVAL_EXP_SCALAR_FIELDS = [
  "description",
  "amount",
  "vat_applicable",
  "received_date",
  "days_to_pay",
  "status",
  "external_app_id",
];

function scalarFieldsDiffer_(a, b) {
  if (typeof a === "number" && typeof b === "number") {
    return Math.abs(a - b) > 1e-9;
  }
  return (a ?? "") !== (b ?? "");
}

/**
 * Builds Supabase `.update()` payloads for `pulse_jobs`, `pulse_job_invoices`,
 * and `pulse_job_expenses` after `syncAndEvaluatePureJobFormulas_()` so typed
 * evaluated columns stay synchronized with `raw_scalars` / `raw_cells`.
 */
export function buildEvaluatedPureJobUpdatePayloads_(origJob, origInvs = [], origExps = [], evalOut = null) {
  if (!evalOut) return { jobPatch: null, invoicePatches: [], expensePatches: [] };

  let jobPatch = null;
  if (evalOut.job?.id) {
    jobPatch = {
      semantic_formulas: evalOut.job.semantic_formulas || {},
      raw_scalars: evalOut.job.raw_scalars || {},
      extra_fields: evalOut.job.extra_fields || {},
    };
    for (const field of PURE_EVAL_JOB_SCALAR_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(evalOut.job, field)) {
        const nextVal = evalOut.job[field];
        if (!origJob || scalarFieldsDiffer_(origJob[field], nextVal)) {
          jobPatch[field] = nextVal;
        }
      }
    }
  }

  const origInvById = new Map((origInvs || []).filter((x) => x?.id).map((x) => [x.id, x]));
  const invoicePatches = [];
  for (const inv of evalOut.invoices || []) {
    if (!inv?.id) continue;
    const orig = origInvById.get(inv.id);
    const patch = {
      semantic_formulas: inv.semantic_formulas || {},
      raw_cells: inv.raw_cells || [],
    };
    for (const field of PURE_EVAL_INV_SCALAR_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(inv, field)) {
        const nextVal = inv[field];
        if (!orig || scalarFieldsDiffer_(orig[field], nextVal)) {
          patch[field] = nextVal;
        }
      }
    }
    invoicePatches.push({ id: inv.id, patch });
  }

  const origExpById = new Map((origExps || []).filter((x) => x?.id).map((x) => [x.id, x]));
  const expensePatches = [];
  for (const exp of evalOut.expenses || []) {
    if (!exp?.id) continue;
    const orig = origExpById.get(exp.id);
    const patch = {
      semantic_formulas: exp.semantic_formulas || {},
      raw_cells: exp.raw_cells || [],
    };
    for (const field of PURE_EVAL_EXP_SCALAR_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(exp, field)) {
        const nextVal = exp[field];
        if (!orig || scalarFieldsDiffer_(orig[field], nextVal)) {
          patch[field] = nextVal;
        }
      }
    }
    expensePatches.push({ id: exp.id, patch });
  }

  return { jobPatch, invoicePatches, expensePatches };
}

/**
 * Compiles an arbitrary job scalar/item input string (`"=..."` or literal) and updates
 * `semantic_formulas`, `field_formulas`, and `custom_formulas` cleanly (clearing stale
 * formulas when replaced with a static literal).
 */
export function applyPureEntityFormulaAwareValue_({
  entityKind = "job",
  entity = undefined,
  fieldName = undefined,
  coordKey = null,
  rawInput = undefined,
  parsedValue = undefined,
  tabName = "Confirmed",
  isJobCosting = false,
  parentRow1 = 2,
  itemRow1 = 2,
  slotIndex = 0,
  invPlacements = [],
  expPlacements = [],
} = {}) {
  const cf = safeJsonClone_(entity?.custom_formulas);
  const ff = safeJsonClone_(entity?.field_formulas);
  const sf = safeJsonClone_(entity?.semantic_formulas);
  const trimmed = typeof rawInput === "string" ? rawInput.trim() : "";

  if (trimmed.startsWith("=") && trimmed.length <= MAX_FORMULA_LENGTH) {
    if (coordKey) cf[coordKey] = trimmed;
    if (fieldName) ff[fieldName] = trimmed;
    const comp = compileJobEntityA1FormulaToSemantic(trimmed, {
      tabName,
      isJobCosting,
      entityType: entityKind,
      parentRow1,
      itemRow1,
      slotIndex,
      invPlacements,
      expPlacements,
    });
    if (comp.ok && (comp.kind === "semantic" || comp.kind === "literal") && fieldName) {
      sf[fieldName] = comp.semanticFormula;
    }
  } else {
    if (coordKey) delete cf[coordKey];
    if (fieldName) {
      delete ff[fieldName];
      delete sf[fieldName];
      if (sf._exact && Object.prototype.hasOwnProperty.call(sf._exact, fieldName)) {
        delete sf._exact[fieldName];
        if (Object.keys(sf._exact).length === 0) delete sf._exact;
      }
      if (sf._computed && Object.prototype.hasOwnProperty.call(sf._computed, fieldName)) {
        delete sf._computed[fieldName];
        if (Object.keys(sf._computed).length === 0) delete sf._computed;
      }
    }
    if (fieldName && parsedValue !== undefined) {
      entity[fieldName] = parsedValue;
      if (entityKind === "job" && coordKey && entity?.raw_scalars && typeof entity.raw_scalars === "object") {
        const rs = safeJsonClone_(entity.raw_scalars);
        if (
          parsedValue === "" ||
          parsedValue === null ||
          parsedValue === undefined ||
          ((coordKey === "17" || coordKey === "32" || coordKey === "33") && Number(parsedValue) === 0)
        ) {
          delete rs[coordKey];
        } else if (Object.prototype.hasOwnProperty.call(rs, coordKey)) {
          rs[coordKey] = parsedValue;
        }
        entity.raw_scalars = rs;
      }
    }
  }
  entity.custom_formulas = cf;
  entity.field_formulas = ff;
  entity.semantic_formulas = sf;
  return entity;
}

function resolvePeriodRowOffset_(rp) {
  const metaOff = Number(rp?.metadata?.sourceRowOffset);
  if (Number.isInteger(metaOff) && metaOff >= 1) return metaOff;
  return (Number(rp?.period_index) || 0) + 1;
}

const RETAINER_PERIOD_MIRROR_FIELDS = [
  { colKey: "0", field: "customer_name", core: true },
  { colKey: "1", field: "job_name", core: true },
  { colKey: "2", field: "project_code", core: false },
  { colKey: "34", field: "vat_applicable", core: true },
  { colKey: "35", field: "job_type", core: false },
  { colKey: "36", field: "product_line", core: false },
];

/**
 * Keeps `pulse_retainer_periods` typed columns and `metadata.childCols` in sync
 * after a job save (per-period from mutated child grid when `hasMutatedChildGrid`,
 * or independently for changed parent fields without clobbering mixed VAT splits).
 */
export async function syncRetainerPeriodsFromJobSave_(
  supabase,
  sbCtx,
  oldJob,
  savedJobPayload,
  existingRetPeriods,
  { hasMutatedChildGrid = false, childGridExtraFields = null } = {}
) {
  const oldCust = String(oldJob?.customer_name || "");
  const oldName = String(oldJob?.job_name || "");
  const oldVat = String(oldJob?.vat_applicable || "");
  const nextCust = String(savedJobPayload.customer_name || "");
  const nextName = String(savedJobPayload.job_name || "");
  const nextVat = String(savedJobPayload.vat_applicable || "");
  const custChanged = nextCust !== oldCust;
  const nameChanged = nextName !== oldName;
  const vatChanged = nextVat !== oldVat;

  if (!Array.isArray(existingRetPeriods) || existingRetPeriods.length === 0) return;
  if (!hasMutatedChildGrid && !custChanged && !nameChanged && !vatChanged) return;

  const ef = childGridExtraFields || savedJobPayload.extra_fields || {};
  const retPeriodResults = await Promise.all(
    existingRetPeriods.map((rp) => {
      const prevChildCols = rp.metadata?.childCols && typeof rp.metadata.childCols === "object" ? rp.metadata.childCols : {};
      const nextChildCols = { ...prevChildCols };
      const patch = {};
      let childColsChanged = false;

      const setSyncedPeriodField = (colKey, typedField, nextVal) => {
        const clean = String(nextVal ?? "").trim();
        if (String(rp?.[typedField] ?? "").trim() !== clean) {
          patch[typedField] = clean;
        }
        if (clean === "") {
          if (Object.prototype.hasOwnProperty.call(nextChildCols, colKey)) {
            delete nextChildCols[colKey];
            childColsChanged = true;
          }
        } else if (String(nextChildCols[colKey] ?? "").trim() !== clean) {
          nextChildCols[colKey] = clean;
          childColsChanged = true;
        }
      };

      if (hasMutatedChildGrid) {
        const off = resolvePeriodRowOffset_(rp);
        for (const spec of RETAINER_PERIOD_MIRROR_FIELDS) {
          const efKey = `${off}:${spec.colKey}`;
          const hasEfKey = Object.prototype.hasOwnProperty.call(ef, efKey);
          const hasMetaKey = Object.prototype.hasOwnProperty.call(prevChildCols, spec.colKey);
          if (!spec.core && !hasEfKey && !hasMetaKey) continue;

          let targetVal = hasEfKey ? String(ef[efKey] ?? "").trim() : "";
          if (spec.colKey === "0" && custChanged && (!hasEfKey || targetVal === oldCust.trim())) {
            targetVal = nextCust;
          } else if (spec.colKey === "1" && nameChanged && (!hasEfKey || targetVal === oldName.trim())) {
            targetVal = nextName;
          }
          setSyncedPeriodField(spec.colKey, spec.field, targetVal);
        }
      } else {
        if (custChanged) setSyncedPeriodField("0", "customer_name", nextCust);
        if (nameChanged) setSyncedPeriodField("1", "job_name", nextName);
        if (vatChanged) setSyncedPeriodField("34", "vat_applicable", nextVat);
      }

      if (childColsChanged) {
        patch.metadata = { ...(rp.metadata || {}), childCols: nextChildCols };
      }
      if (Object.keys(patch).length === 0) return Promise.resolve({ error: null });

      return supabase
        .from("pulse_retainer_periods")
        .update(patch)
        .eq("id", rp.id)
        .eq("client_id", sbCtx.clientId);
    })
  );
  const retPeriodErr = retPeriodResults.find((r) => r?.error)?.error;
  if (retPeriodErr) {
    throw new Error(`Failed syncing pulse_retainer_periods on job save: ${retPeriodErr.message}`);
  }
}

async function syncRetainerSeriesAndPeriodsOnJobSave_(
  supabase,
  sbCtx,
  oldJob,
  savedJobPayload,
  existingRetPeriods,
  { hasMutatedChildGrid = false, childGridExtraFields = null } = {}
) {
  await syncRetainerPeriodsFromJobSave_(supabase, sbCtx, oldJob, savedJobPayload, existingRetPeriods, {
    hasMutatedChildGrid,
    childGridExtraFields,
  });
  if (!oldJob?.retainer_series_id) return;
  const { data: ser, error: serErr } = await supabase
    .from("pulse_retainer_series")
    .select("id, series_type")
    .eq("id", oldJob.retainer_series_id)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();
  if (serErr || !ser?.id) return;
  if (String(ser.series_type || "").trim().toLowerCase() !== "fixed") return;
  const { error: serUpdErr } = await supabase
    .from("pulse_retainer_series")
    .update({
      customer_name: savedJobPayload.customer_name,
      series_name: savedJobPayload.job_name,
      project_code: savedJobPayload.project_code,
      lead_source: savedJobPayload.lead_source,
      product_line: savedJobPayload.product_line,
      vat_applicable: savedJobPayload.vat_applicable,
      base_revenue: savedJobPayload.revenue ?? 0,
      base_direct_costs: savedJobPayload.direct_costs ?? 0,
    })
    .eq("id", oldJob.retainer_series_id)
    .eq("client_id", sbCtx.clientId);
  if (serUpdErr) {
    throw new Error(`Failed updating fixed pulse_retainer_series on job save: ${serUpdErr.message}`);
  }
}

/**
 * Persists a single job, its `pulse_job_invoices`, and its `pulse_job_expenses`
 * cleanly by UUID diffing, resolving accounting FKs, and syncing Bridge layout.
 */
export async function persistPureJobStateDiffDirect_({
  supabase,
  sbCtx,
  tabName = "Confirmed",
  existingJob = null,
  nextJob,
  existingInvs = [],
  nextInvs = [],
  existingExps = [],
  nextExps = [],
  existingRetPeriods = [],
  invRelocMap = new Map(),
  expRelocMap = new Map(),
  repackSlots = true,
  skipCommit = false,
  skipBridgeSync = false,
  notesDidChange = false,
  insertNewJob = false,
  deferComparisonRecompute = true,
  hasMutatedChildGrid = false,
}) {
  const [{ invFkByRef, expFkByExtId }, lineAllocSchema] = await Promise.all([
    resolveSlotFkMapsEngine_(supabase, sbCtx.clientId, {
      invoiceRefs: nextInvs.filter((i) => !i.is_placeholder && i.invoice_ref).map((i) => i.invoice_ref),
      expenseIds: nextExps.filter((e) => !e.is_placeholder && e.external_app_id).map((e) => e.external_app_id),
    }),
    checkInvoiceLineAllocationsSchemaStatus({ supabase }).catch(() => ({ lineAllocationsReady: false })),
  ]);
  const lineAllocationsReady = Boolean(lineAllocSchema?.lineAllocationsReady);

  const maxOffset = Math.max(
    0,
    existingRetPeriods.length,
    ...nextInvs.map((i) => Math.max(0, Number(i.row_offset) || 0)),
    ...nextExps.map((e) => Math.max(0, Number(e.row_offset) || 0))
  );

const VALID_JOB_RECOGNITION_MODES_ = new Set(["straight_line", "custom_schedule", "milestone_pct"]);
const VALID_DIRECT_COST_PHASING_MODES_ = new Set(["follow_revenue", "auto_even", "custom_schedule"]);

function normalizeJobRecognitionMode_(val, fallback = "straight_line") {
  const s = String(val || "").trim();
  return VALID_JOB_RECOGNITION_MODES_.has(s) ? s : fallback;
}

function normalizeDirectCostPhasingMode_(val, fallback = "follow_revenue") {
  const s = String(val || "").trim();
  return VALID_DIRECT_COST_PHASING_MODES_.has(s) ? s : fallback;
}

  const jobSplit = splitEntityFormulasAndNotes({ entityType: "job", record: nextJob, tabName });
  const jobPayload = {
    sheet_child_row_count: Math.max(Number(nextJob.sheet_child_row_count) || 0, maxOffset),
    customer_name: nextJob.customer_name || "",
    job_name: nextJob.job_name || "",
    project_code: nextJob.project_code || "",
    lead_owner: nextJob.lead_owner || "",
    date_confirmed: nextJob.date_confirmed || "",
    lead_source: nextJob.lead_source || "",
    uneven_split: nextJob.uneven_split || "",
    revenue: nextJob.revenue ?? 0,
    direct_costs: nextJob.direct_costs ?? 0,
    recharged_expenses: nextJob.recharged_expenses ?? 0,
    vat_applicable: nextJob.vat_applicable || "",
    job_type: nextJob.job_type || "",
    product_line: nextJob.product_line || "",
    start_date: nextJob.start_date || "",
    end_date: nextJob.end_date || "",
    no_end_date: Boolean(nextJob.no_end_date),
    likelihood_pct: nextJob.likelihood_pct ?? null,
    copied_to_confirmed: nextJob.copied_to_confirmed || "",
    is_job_costing: Boolean(nextJob.is_job_costing),
    jc_start_date: nextJob.jc_start_date || "",
    jc_end_date: nextJob.jc_end_date || "",
    jc_fixed_variable: nextJob.jc_fixed_variable || "",
    jc_job_revenue: nextJob.jc_job_revenue ?? null,
    jc_likelihood_input: nextJob.jc_likelihood_input ?? null,
    jc_contractor_costs: nextJob.jc_contractor_costs ?? null,
    jc_external_costs: nextJob.jc_external_costs ?? null,
    jc_prop_succ_fee_pct: nextJob.jc_prop_succ_fee_pct ?? null,
    jc_prop_succ_fee_rec: nextJob.jc_prop_succ_fee_rec || "",
    jc_inv_no: nextJob.jc_inv_no || "",
    raw_scalars: nextJob.raw_scalars || {},
    custom_formulas: nextJob.custom_formulas || {},
    field_formulas: jobSplit.fieldFormulas,
    semantic_formulas: nextJob.semantic_formulas || {},
    extra_fields: nextJob.extra_fields || {},
    cell_notes: nextJob.cell_notes || {},
    field_notes: jobSplit.fieldNotes,
  };

  const isInsertOp = Boolean(insertNewJob || !existingJob?.id);
  const preAssignedJobId = isInsertOp ? crypto.randomUUID() : existingJob.id;
  let targetJobId = preAssignedJobId;
  const periodIdByIdx = new Map(existingRetPeriods.map((p) => [Number(p.period_index), p.id]));

  // Diff pulse_job_invoices
  const usedInvIds = new Set();
  const existingInvById = new Map(existingInvs.filter((e) => e?.id).map((e) => [e.id, e]));
  const existingInvByCoord = new Map(existingInvs.map((e) => [`${e.row_offset}:${e.slot_index}`, e]));
  const relocInvSrcs = new Set(invRelocMap.values());
  const invsToUpdate = [];
  const invsToInsert = [];

  nextInvs.forEach((pInv, idx) => {
    const refLow = String(pInv.invoice_ref || "").trim().toLowerCase();
    const coordKey = `${pInv.row_offset}:${pInv.slot_index}`;
    let matchedPre = null;
    if (pInv.id && existingInvById.has(pInv.id) && !usedInvIds.has(pInv.id)) {
      matchedPre = existingInvById.get(pInv.id);
    }
    if (!matchedPre && !pInv.is_placeholder && refLow) {
      matchedPre =
        existingInvs.find(
          (e) =>
            !usedInvIds.has(e.id) &&
            !e.is_placeholder &&
            String(e.invoice_ref || "").trim().toLowerCase() === refLow &&
            Number(e.row_offset) === Number(pInv.row_offset) &&
            Number(e.slot_index) === Number(pInv.slot_index)
        ) ||
        null;
      if (!matchedPre && invRelocMap.has(coordKey)) {
        const cand = existingInvByCoord.get(invRelocMap.get(coordKey));
        if (cand && !usedInvIds.has(cand.id) && String(cand.invoice_ref || "").trim().toLowerCase() === refLow) {
          matchedPre = cand;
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
      const cand = existingInvByCoord.get(invRelocMap.get(coordKey));
      if (cand && !usedInvIds.has(cand.id)) matchedPre = cand;
    }
    if (!matchedPre && !relocInvSrcs.has(coordKey)) {
      const cand = existingInvByCoord.get(coordKey);
      if (cand && !usedInvIds.has(cand.id)) matchedPre = cand;
    }
    if (matchedPre) usedInvIds.add(matchedPre.id);

    const invSplit = splitEntityFormulasAndNotes({ entityType: "job_invoice", record: pInv, tabName });
    const stInvLow = String(pInv.status || "").trim().toLowerCase();
    const isRealInvNoRef = Boolean(
      !refLow &&
        matchedPre &&
        !matchedPre.is_placeholder &&
        (stInvLow.includes("sent") || stInvLow.includes("paid"))
    );
    const effectiveInvIsPlaceholder = isRealInvNoRef ? false : Boolean(pInv.is_placeholder);
    // Preserve existing invoice timing metadata (and record manual days_to_pay edits as user overrides)
    const manualTimingDbPatch = {};
    if (matchedPre) {
      const prevTiming = extractJobInvoiceTimingMeta(matchedPre);
      const nextFn =
        invSplit.fieldNotes && typeof invSplit.fieldNotes === "object"
          ? { ...invSplit.fieldNotes }
          : {};
      const prevDays = matchedPre.days_to_pay === null || matchedPre.days_to_pay === undefined || matchedPre.days_to_pay === ""
        ? NaN
        : Number(matchedPre.days_to_pay);
      const nextDays = pInv.days_to_pay === null || pInv.days_to_pay === undefined || pInv.days_to_pay === ""
        ? NaN
        : Number(pInv.days_to_pay);
      const isUnpaidSlot = !stInvLow.includes("paid") || stInvLow.includes("balance");
      const sendYmdForOv = normalizePaymentDateYmd(pInv.send_date || matchedPre.send_date);
      const manualDaysChanged =
        isUnpaidSlot &&
        !effectiveInvIsPlaceholder &&
        Number.isFinite(nextDays) &&
        (!Number.isFinite(prevDays) || Math.round(prevDays) !== Math.round(nextDays)) &&
        Boolean(sendYmdForOv);
      if (manualDaysChanged) {
        const nextOvDate = addDaysYmd(sendYmdForOv, Math.round(nextDays));
        nextFn._paymentTiming = {
          ...prevTiming,
          overridePaymentDate: nextOvDate,
          overrideStatus: "active",
          paymentDateSource: "override",
        };
        if (matchedPre.override_payment_date !== undefined || matchedPre.payment_date_source !== undefined) {
          manualTimingDbPatch.override_payment_date = nextOvDate;
          manualTimingDbPatch.override_status = "active";
          manualTimingDbPatch.payment_date_source = "override";
          manualTimingDbPatch.override_set_at = new Date().toISOString();
        }
      } else if (
        prevTiming.termsDueDate ||
        prevTiming.predictedPaymentDate ||
        prevTiming.overridePaymentDate ||
        prevTiming.paymentDateSource
      ) {
        nextFn._paymentTiming = prevTiming;
      }
      syncOriginalSendDateOnManualInvoiceSave({
        matchedPre,
        nextSendRaw: pInv.send_date,
        isPlaceholder: effectiveInvIsPlaceholder,
        nextFieldNotes: nextFn,
        dbPatch: manualTimingDbPatch,
      });
      invSplit.fieldNotes = nextFn;
    }
    const resolvedAccInvId = !effectiveInvIsPlaceholder
      ? refLow
        ? invFkByRef.get(refLow) ??
          (matchedPre && String(matchedPre.invoice_ref || "").trim().toLowerCase() === refLow
            ? matchedPre.accounting_invoice_id
            : null) ??
          null
        : matchedPre && !matchedPre.is_placeholder
          ? matchedPre.accounting_invoice_id ?? null
          : null
      : null;

    const preservedLineIds =
      Array.isArray(pInv.accounting_line_ids) && pInv.accounting_line_ids.length > 0
        ? pInv.accounting_line_ids
        : matchedPre &&
            !effectiveInvIsPlaceholder &&
            String(matchedPre.invoice_ref || "").trim().toLowerCase() === refLow
          ? extractJobInvoiceLineIds(matchedPre)
          : extractJobInvoiceLineIds(pInv);
    const lineAllocPatch = !effectiveInvIsPlaceholder
      ? buildJobInvoiceLineIdsDbPatch(
          { ...pInv, accounting_line_ids: preservedLineIds, field_notes: invSplit.fieldNotes },
          { typedReady: lineAllocationsReady, existingFieldNotes: invSplit.fieldNotes }
        )
      : buildJobInvoiceLineIdsDbPatch(
          { ...pInv, accounting_line_ids: [], field_notes: invSplit.fieldNotes },
          { typedReady: lineAllocationsReady, existingFieldNotes: invSplit.fieldNotes }
        );

    const payload = {
      job_id: targetJobId,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      retainer_period_id:
        pInv.retainer_period_id ||
        (Number(pInv.row_offset) >= 1 ? periodIdByIdx.get(Number(pInv.row_offset) - 1) || null : null),
      accounting_invoice_id: resolvedAccInvId,
      row_offset: pInv.row_offset ?? Math.floor(idx / 3),
      slot_index: pInv.slot_index ?? idx % 3,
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
      semantic_formulas: pInv.semantic_formulas || {},
      cell_notes: pInv.cell_notes || {},
      field_notes: invSplit.fieldNotes,
      ...lineAllocPatch,
      ...manualTimingDbPatch,
    };

    if (matchedPre) invsToUpdate.push({ id: matchedPre.id, payload });
    else invsToInsert.push(payload);
  });

  const invIdsToDelete = existingInvs.filter((e) => !usedInvIds.has(e.id)).map((e) => e.id);
  const usedInvCoords = new Set();
  for (const item of [...invsToUpdate, ...invsToInsert]) {
    const p = item.payload || item;
    let ro = Number.isInteger(Number(p.row_offset)) ? Number(p.row_offset) : 0;
    let si = Number.isInteger(Number(p.slot_index)) ? Number(p.slot_index) : 0;
    while (usedInvCoords.has(`${ro}:${si}`)) {
      si += 1;
      if (si >= 3) {
        si = 0;
        ro += 1;
      }
    }
    usedInvCoords.add(`${ro}:${si}`);
    p.row_offset = ro;
    p.slot_index = si;
  }

  // Diff pulse_job_expenses
  const usedExpIds = new Set();
  const existingExpById = new Map(existingExps.filter((e) => e?.id).map((e) => [e.id, e]));
  const existingExpByCoord = new Map(existingExps.map((e) => [`${e.row_offset}:${e.slot_index}`, e]));
  const relocExpSrcs = new Set(expRelocMap.values());
  const expsToUpdate = [];
  const expsToInsert = [];

  nextExps.forEach((pExp, idx) => {
    const extLow = String(pExp.external_app_id || "").trim().toLowerCase();
    const coordKey = `${pExp.row_offset}:${pExp.slot_index}`;
    let matchedPre = null;
    if (pExp.id && existingExpById.has(pExp.id) && !usedExpIds.has(pExp.id)) {
      matchedPre = existingExpById.get(pExp.id);
    }
    if (!matchedPre && !pExp.is_placeholder && extLow) {
      matchedPre =
        existingExps.find(
          (e) => !usedExpIds.has(e.id) && !e.is_placeholder && String(e.external_app_id || "").trim().toLowerCase() === extLow
        ) || null;
    }
    if (!matchedPre && expRelocMap.has(coordKey)) {
      const cand = existingExpByCoord.get(expRelocMap.get(coordKey));
      if (cand && !usedExpIds.has(cand.id)) matchedPre = cand;
    }
    if (!matchedPre && !relocExpSrcs.has(coordKey)) {
      const cand = existingExpByCoord.get(coordKey);
      if (cand && !usedExpIds.has(cand.id)) matchedPre = cand;
    }
    if (matchedPre) usedExpIds.add(matchedPre.id);

    const expSplit = splitEntityFormulasAndNotes({ entityType: "job_expense", record: pExp, tabName });
    const stExpLow = String(pExp.status || "").trim().toLowerCase();
    const isRealExpNoId = Boolean(
      !extLow &&
        matchedPre &&
        !matchedPre.is_placeholder &&
        (stExpLow.includes("received") || stExpLow.includes("paid") || stExpLow.includes("approved") || stExpLow.includes("bill"))
    );
    const effectiveExpIsPlaceholder = isRealExpNoId ? false : Boolean(pExp.is_placeholder);
    const resolvedAccDcId = !effectiveExpIsPlaceholder
      ? extLow
        ? expFkByExtId.get(extLow) ??
          (matchedPre && String(matchedPre.external_app_id || "").trim().toLowerCase() === extLow
            ? matchedPre.accounting_direct_cost_id
            : null) ??
          null
        : matchedPre && !matchedPre.is_placeholder
          ? matchedPre.accounting_direct_cost_id ?? null
          : null
      : null;

    const expOrigSync = syncOriginalReceivedDateOnManualExpenseSave({
      matchedPre,
      nextRecRaw: pExp.received_date,
      isPlaceholder: effectiveExpIsPlaceholder,
      fieldNotes: expSplit.fieldNotes,
    });
    expSplit.fieldNotes = expOrigSync.fieldNotes;
    const manualExpRecPatch = expOrigSync.dbPatch;

    const payload = {
      job_id: targetJobId,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      retainer_period_id:
        pExp.retainer_period_id ||
        (Number(pExp.row_offset) >= 1 ? periodIdByIdx.get(Number(pExp.row_offset) - 1) || null : null),
      accounting_direct_cost_id: resolvedAccDcId,
      row_offset: pExp.row_offset ?? Math.floor(idx / 3),
      slot_index: pExp.slot_index ?? idx % 3,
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
      semantic_formulas: pExp.semantic_formulas || {},
      cell_notes: pExp.cell_notes || {},
      field_notes: expSplit.fieldNotes,
      ...manualExpRecPatch,
    };

    if (matchedPre) expsToUpdate.push({ id: matchedPre.id, payload });
    else expsToInsert.push(payload);
  });

  const expIdsToDelete = existingExps.filter((e) => !usedExpIds.has(e.id)).map((e) => e.id);
  const usedExpCoords = new Set();
  for (const item of [...expsToUpdate, ...expsToInsert]) {
    const p = item.payload || item;
    let ro = Number.isInteger(Number(p.row_offset)) ? Number(p.row_offset) : 0;
    let si = Number.isInteger(Number(p.slot_index)) ? Number(p.slot_index) : 0;
    while (usedExpCoords.has(`${ro}:${si}`)) {
      si += 1;
      if (si >= 3) {
        si = 0;
        ro += 1;
      }
    }
    usedExpCoords.add(`${ro}:${si}`);
    p.row_offset = ro;
    p.slot_index = si;
  }

  let savedJobRow;
  let persistedInvs = [];
  let persistedExps = [];
  let recReconOnUpdate = null;
  if (!isInsertOp) {
    await syncRetainerSeriesAndPeriodsOnJobSave_(supabase, sbCtx, existingJob, jobPayload, existingRetPeriods, {
      hasMutatedChildGrid,
    });
    recReconOnUpdate = await reconcileJobRecognitionScheduleOnJobMutation({
      supabase,
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
      prevJob: existingJob,
      nextJob: { ...existingJob, ...jobPayload },
      unlockClosedMonths: Boolean(nextJob?._unlockClosedMonths),
      sessionUser: nextJob?._sessionUser || null,
    }).catch((err) => {
      console.warn("[relationalJobWriteEngine] recognition schedule reconcile warning:", err?.message || err);
      return null;
    });
    if (recReconOnUpdate?.didPinClosedMonths) {
      jobPayload.uneven_split = recReconOnUpdate.compiledSplitTagString;
      jobPayload.recognition_mode = normalizeJobRecognitionMode_(recReconOnUpdate.recognitionMode, "straight_line");
      jobPayload.direct_cost_phasing_mode = normalizeDirectCostPhasingMode_(
        recReconOnUpdate.directCostPhasingMode,
        "follow_revenue"
      );
    }
  }

  if (jobPayload.recognition_mode === undefined && nextJob?.recognition_mode !== undefined) {
    jobPayload.recognition_mode = normalizeJobRecognitionMode_(
      nextJob.recognition_mode,
      normalizeJobRecognitionMode_(existingJob?.recognition_mode, "straight_line")
    );
  } else if (Object.prototype.hasOwnProperty.call(jobPayload, "recognition_mode")) {
    jobPayload.recognition_mode = normalizeJobRecognitionMode_(jobPayload.recognition_mode, "straight_line");
  }
  if (jobPayload.direct_cost_phasing_mode === undefined && nextJob?.direct_cost_phasing_mode !== undefined) {
    jobPayload.direct_cost_phasing_mode = normalizeDirectCostPhasingMode_(
      nextJob.direct_cost_phasing_mode,
      normalizeDirectCostPhasingMode_(existingJob?.direct_cost_phasing_mode, "follow_revenue")
    );
  } else if (Object.prototype.hasOwnProperty.call(jobPayload, "direct_cost_phasing_mode")) {
    jobPayload.direct_cost_phasing_mode = normalizeDirectCostPhasingMode_(
      jobPayload.direct_cost_phasing_mode,
      "follow_revenue"
    );
  }

  const jobRowForRpc = isInsertOp
    ? {
        ...jobPayload,
        id: preAssignedJobId,
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        tab_type: tabName === "Pipeline" ? "pipeline" : "confirmed",
        retainer_series_id: nextJob.retainer_series_id ?? null,
        retainer_period_ym: nextJob.retainer_period_ym || "",
        sort_order: nextJob.sort_order ?? 0,
        sheet_row_num: nextJob.sheet_row_num ?? null,
        recognition_mode: normalizeJobRecognitionMode_(
          jobPayload.recognition_mode ?? nextJob?.recognition_mode,
          "straight_line"
        ),
        direct_cost_phasing_mode: normalizeDirectCostPhasingMode_(
          jobPayload.direct_cost_phasing_mode ?? nextJob?.direct_cost_phasing_mode,
          "follow_revenue"
        ),
      }
    : jobPayload;

  let committedViaRpc = false;
  if (typeof supabase.rpc === "function") {
    const rpcRes = await supabase.rpc("save_job_with_children_tx", {
      p_client_id: sbCtx.clientId,
      p_is_insert: isInsertOp,
      p_job_id: preAssignedJobId,
      p_job_row: jobRowForRpc,
      p_inv_delete_ids: invIdsToDelete,
      p_inv_updates: invsToUpdate,
      p_inv_inserts: invsToInsert,
      p_exp_delete_ids: expIdsToDelete,
      p_exp_updates: expsToUpdate,
      p_exp_inserts: expsToInsert,
    });
    if (!rpcRes?.error && rpcRes?.data?.job) {
      savedJobRow = rpcRes.data.job;
      targetJobId = savedJobRow.id;
      persistedInvs = Array.isArray(rpcRes.data.invoices) ? rpcRes.data.invoices : [];
      persistedExps = Array.isArray(rpcRes.data.expenses) ? rpcRes.data.expenses : [];
      committedViaRpc = true;
    } else if (rpcRes?.error && !isMissingStage7RpcError(rpcRes.error)) {
      throw new Error(`Failed saving ${tabName} job atomically: ${rpcRes.error.message}`);
    }
  }

  if (!committedViaRpc) {
    if (isInsertOp) {
      const insertPayload = {
        ...jobPayload,
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName,
        tab_type: tabName === "Pipeline" ? "pipeline" : "confirmed",
        retainer_series_id: nextJob.retainer_series_id ?? null,
        retainer_period_ym: nextJob.retainer_period_ym || "",
        sort_order: nextJob.sort_order ?? 0,
        sheet_row_num: nextJob.sheet_row_num ?? null,
      };
      const { data, error } = await supabase.from("pulse_jobs").insert(insertPayload).select("*").single();
      if (error) throw new Error(`Failed inserting pure-entity ${tabName} job: ${error.message}`);
      savedJobRow = data;
    } else {
      const { data, error } = await supabase
        .from("pulse_jobs")
        .update(jobPayload)
        .eq("id", existingJob.id)
        .eq("client_id", sbCtx.clientId)
        .select("*")
        .single();
      if (error) throw new Error(`Failed updating pure-entity ${tabName} job ${existingJob.id}: ${error.message}`);
      savedJobRow = data;
    }

    targetJobId = savedJobRow.id;
    for (const item of [...invsToUpdate, ...invsToInsert]) {
      (item.payload || item).job_id = targetJobId;
    }
    for (const item of [...expsToUpdate, ...expsToInsert]) {
      (item.payload || item).job_id = targetJobId;
    }

    const prevInvSnapshots = existingInvs.map((e) => ({ ...e }));
    const prevExpSnapshots = existingExps.map((e) => ({ ...e }));
    const insertedInvIds = [];
    const insertedExpIds = [];
    const rollbackInvAndExp_ = async () => {
      try {
        if (insertedInvIds.length > 0) {
          const { error: e } = await supabase.from("pulse_job_invoices").delete().in("id", insertedInvIds).eq("client_id", sbCtx.clientId);
          if (e) console.warn("[relationalJobWriteEngine] Rollback inv delete warning:", e.message);
        }
        if (insertedExpIds.length > 0) {
          const { error: e } = await supabase.from("pulse_job_expenses").delete().in("id", insertedExpIds).eq("client_id", sbCtx.clientId);
          if (e) console.warn("[relationalJobWriteEngine] Rollback exp delete warning:", e.message);
        }
        if (prevInvSnapshots.length > 0) {
          const { error: e } = await supabase.from("pulse_job_invoices").upsert(prevInvSnapshots, { onConflict: "id" });
          if (e) console.warn("[relationalJobWriteEngine] Rollback inv restore warning:", e.message);
        }
        if (prevExpSnapshots.length > 0) {
          const { error: e } = await supabase.from("pulse_job_expenses").upsert(prevExpSnapshots, { onConflict: "id" });
          if (e) console.warn("[relationalJobWriteEngine] Rollback exp restore warning:", e.message);
        }
      } catch (rbErr) {
        console.error("[relationalJobWriteEngine] Rollback warning:", rbErr?.message || rbErr);
      }
    };

    try {
      if (invIdsToDelete.length > 0) {
        const { error } = await supabase
          .from("pulse_job_invoices")
          .delete()
          .in("id", invIdsToDelete)
          .eq("client_id", sbCtx.clientId);
        if (error) throw new Error(`Failed pruning removed job invoices: ${error.message}`);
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
        const { data, error } = await supabase.from("pulse_job_invoices").insert(invsToInsert).select("*");
        if (error) throw new Error(`Failed inserting job invoices: ${error.message}`);
        if (Array.isArray(data)) {
          insertedInvIds.push(...data.map((r) => r.id).filter(Boolean));
          persistedInvs.push(...data);
        }
      }
    } catch (invWriteErr) {
      await rollbackInvAndExp_();
      throw invWriteErr;
    }

    try {
      if (expIdsToDelete.length > 0) {
        const { error } = await supabase
          .from("pulse_job_expenses")
          .delete()
          .in("id", expIdsToDelete)
          .eq("client_id", sbCtx.clientId);
        if (error) throw new Error(`Failed pruning removed job expenses: ${error.message}`);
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
        const { data, error } = await supabase.from("pulse_job_expenses").insert(expsToInsert).select("*");
        if (error) throw new Error(`Failed inserting job expenses: ${error.message}`);
        if (Array.isArray(data)) {
          insertedExpIds.push(...data.map((r) => r.id).filter(Boolean));
          persistedExps.push(...data);
        }
      }
    } catch (expWriteErr) {
      await rollbackInvAndExp_();
      throw expWriteErr;
    }
  }

  if (!skipBridgeSync) {
    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, {
      tabName,
      jobId: targetJobId,
      repackSlots,
      forceForOffBridge: parseValidSheetRow_(savedJobRow?.sheet_row_num) !== null,
    });
  }
  const { data: refreshedJob } = await supabase
    .from("pulse_jobs")
    .select("*")
    .eq("id", targetJobId)
    .eq("client_id", sbCtx.clientId)
    .maybeSingle();

  let didInvalidateCache = false;
  if (!skipCommit) {
    const { commitDirectRelationalProjectionToEngine_ } = await import("./masterEngineService.js");
    const commitRes = await commitDirectRelationalProjectionToEngine_(sbCtx, [tabName], {
      deferComparisonRecompute,
      onlyCrossJobFormulas: true,
      editedJobId: targetJobId,
      ...(notesDidChange ? { notesChangedTabs: [tabName], allowClearAllNotesTabs: [tabName] } : {}),
    });
    didInvalidateCache = Boolean(commitRes?.didInvalidateCache);
  }

  return {
    handled: true,
    job: refreshedJob || savedJobRow,
    persistedInvs,
    persistedExps,
    notesDidChange,
    didInvalidateCache,
  };
}

/**
 * Pure coordinate-free job entity mutation runner (`executePureJobMutationDirect_`).
 * Mutates typed entities directly, evaluates semantic formulas, rebalances &
 * orders items via `jobItemsDomainService.js`, diffs SQL by UUID, and syncs Bridge.
 */
export async function executePureJobMutationDirect_({
  sbCtx,
  supabase,
  tabName = "Confirmed",
  job,
  normalizeKind = "invoice",
  jobBudgetOrRevenue = undefined,
  tolerances = null,
  repackSlots = true,
  skipCommit = false,
  skipBridgeSync = false,
  mutateEntitiesFn,
}) {
  const { existingInvs, existingExps, existingRetPeriods, seriesRow, tenantKeyInfo, isJobCosting } =
    await loadPureJobWriteContext_(supabase, sbCtx, { tabName, job });

  const state = cloneJobItemsDomainState_({
    job,
    invoices: existingInvs,
    expenses: existingExps,
    retainerPeriods: existingRetPeriods,
  });

  const mutRes = await mutateEntitiesFn({
    ...state,
    seriesRow,
    tenantKeyInfo,
    isJobCosting,
  });
  if (mutRes?.abortHandledFalse) return { handled: false };
  if (mutRes?.shortCircuitResult) return mutRes.shortCircuitResult;

  const nextState = mutRes?.state || state;
  if (
    mutRes?.unlinkExternalRevenue ||
    mutRes?.formulaOverridesToAdd ||
    typeof mutRes?.matchContractorToBills === "boolean" ||
    mutRes?.explicitColKWritten
  ) {
    nextState.job.extra_fields = mergePreservedJobExtraFieldsLocal_(job.extra_fields, nextState.job.extra_fields, {
      unlinkExternalRevenue: Boolean(mutRes?.unlinkExternalRevenue),
      formulaOverridesToAdd: mutRes?.formulaOverridesToAdd || null,
      matchContractorToBills:
        typeof mutRes?.matchContractorToBills === "boolean" ? mutRes.matchContractorToBills : undefined,
      explicitColKWritten: Boolean(mutRes?.explicitColKWritten),
    });
  }
  const realParentRow = parseValidSheetRow_(nextState.job?.sheet_row_num) ?? 2;

  const evalOut = syncAndEvaluatePureJobFormulas_({
    tabName,
    job: nextState.job,
    invoices: nextState.invoices,
    expenses: nextState.expenses,
    retainerPeriods: nextState.retainerPeriods,
    tenantKeyInfo,
    realParentRow1: realParentRow,
    priorValuesForErrorGuard: { job },
  });

  let finalInvs = evalOut.invoices;
  let finalExps = evalOut.expenses;
  const effNormKind = mutRes?.normalizeKind !== undefined ? mutRes.normalizeKind : normalizeKind;
  if (effNormKind) {
    const resolvedTols =
      tolerances || (await getToleranceValues(null, sbCtx.masterSheetId || "", { clientName: sbCtx.clientName }).catch(() => ({})));
    const rb = runRebalanceAndNormalizeJobItems({
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
      tabName,
      job: evalOut.job,
      retainerPeriods: evalOut.retainerPeriods,
      seriesRecord: seriesRow,
      invoices: finalInvs,
      expenses: finalExps,
      normalizeKind: effNormKind,
      tolerances: resolvedTols,
      explicitJobBudgetOrRevenue: mutRes?.effectiveBudgetOrRevenue ?? jobBudgetOrRevenue,
    });
    finalInvs = rb.invoices;
    finalExps = rb.expenses;
  }

  const persistRes = await persistPureJobStateDiffDirect_({
    supabase,
    sbCtx,
    tabName,
    existingJob: job,
    nextJob: evalOut.job,
    existingInvs,
    nextInvs: finalInvs,
    existingExps,
    nextExps: finalExps,
    existingRetPeriods,
    repackSlots,
    skipCommit,
    skipBridgeSync,
    notesDidChange: Boolean(mutRes?.notesChanged),
  });

  return {
    ...persistRes,
    mutRes,
  };
}

function buildRelocationsFromDomainTransition_(preList = [], postList = [], kind = "invoice") {
  const preCoordById = new Map();
  for (const item of preList) {
    if (item?.id) preCoordById.set(item.id, { off: Number(item.row_offset ?? 0), slot: Number(item.slot_index ?? 0) });
  }
  const relocations = [];
  const relocMap = new Map();
  const normalizedSlots = [];
  for (const item of postList) {
    const toOff = Number(item.row_offset ?? 0);
    const toSlot = Number(item.slot_index ?? 0);
    const prev = item?.id ? preCoordById.get(item.id) : null;
    if (prev && (prev.off !== toOff || prev.slot !== toSlot)) {
      relocations.push({
        fromRow: prev.off + 2,
        fromSlot: prev.slot + 1,
        toRow: toOff + 2,
        toSlot: toSlot + 1,
        isEmpty: false,
      });
      relocMap.set(`${toOff}:${toSlot}`, `${prev.off}:${prev.slot}`);
    }
    if (kind === "invoice") {
      normalizedSlots.push({
        rowNum: toOff + 2,
        slotNum: toSlot + 1,
        amount: item.amount !== undefined ? String(item.amount) : "",
        ref: item.invoice_ref || "",
        sentDate: item.send_date || "",
        daysToPay: item.days_to_pay !== undefined && item.days_to_pay !== null ? String(item.days_to_pay) : "",
        status: item.status || "",
      });
    } else {
      normalizedSlots.push({
        rowNum: toOff + 2,
        slotNum: toSlot + 1,
        description: item.description || "",
        amount: item.amount !== undefined ? String(item.amount) : "",
        vat: item.vat_applicable || "",
        date: item.received_date || "",
        daysToPay: item.days_to_pay !== undefined && item.days_to_pay !== null ? String(item.days_to_pay) : "",
        status: item.status || "",
        transactionId: item.external_app_id || "",
      });
    }
  }
  return { relocations, relocMap, normalizedSlots };
}

function buildPlaceholderAdjFromList_(preList = [], postList = [], kind = "invoice") {
  const isConfItem_ = (it) => Boolean(it?.is_placeholder);
  const prePh = preList.filter(isConfItem_);
  const postPh = postList.filter(isConfItem_);
  if (postPh.length === 0 && prePh.length > 0) {
    const first = prePh[0];
    return {
      rowNum: Number(first.row_offset ?? 0) + 2,
      slotNum: Number(first.slot_index ?? 0) + 1,
      amount: 0,
      cleared: true,
    };
  }
  if (postPh.length > 0) {
    const first = postPh[0];
    return {
      rowNum: Number(first.row_offset ?? 0) + 2,
      slotNum: Number(first.slot_index ?? 0) + 1,
      amount: Number(first.amount) || 0,
      cleared: false,
      slotUpdates: postPh.map((it) => ({
        rowNum: Number(it.row_offset ?? 0) + 2,
        slotNum: Number(it.slot_index ?? 0) + 1,
        amount: String(it.amount ?? ""),
        ...(kind === "invoice"
          ? { ref: it.invoice_ref || "", sentDate: it.send_date || "" }
          : { description: it.description || "", transactionId: it.external_app_id || "", date: it.received_date || "" }),
      })),
    };
  }
  return null;
}

/**
 * Pure-entity replacement for `reconcileAndPersistJobSlotsDirect_` when
 * `stage2_write_mode === "pure_entity"`:
 *   - ZERO `getLiveClientTabGrid_` (zero blueprint queries)
 *   - ZERO `evaluateJobCostingTabFormulasInMemory` / `NativeGridWorkspace`
 *   - ZERO `runAdjustAndNormalizeJobSlots_` (uses pure-entity `jobItemsDomainService.js`)
 *   - Syncs & clears `semantic_formulas` + preserves `_exact` floats.
 */
export async function reconcileJobPureEntityAdapter_({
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
  const {
    existingInvs,
    existingExps,
    existingRetPeriods,
    bridgeLayoutByEntityKey,
    seriesRow,
    tenantKeyInfo,
    headerRow,
  } = await loadPureJobWriteContext_(supabase, sbCtx, { tabName, job });

  if (!headerRow || headerRow.length === 0) return { handled: false };

  const isolatedJob = { ...job, sheet_row_num: 2 };
  const isolatedPeriodCount = existingRetPeriods.length;
  const maxItemOff = Math.max(
    0,
    Number(job.sheet_child_row_count) || 0,
    Number(bridgeLayoutByEntityKey?.get(`job:${job.id}`)?.child_row_count) || 0,
    ...existingInvs.map((i) => Math.max(0, Number(i.row_offset) || 0)),
    ...existingExps.map((e) => Math.max(0, Number(e.row_offset) || 0))
  );
  const maxExistingOffset = Math.max(isolatedPeriodCount, maxItemOff);

  const jobPinRow = parseValidSheetRow_(bridgeLayoutByEntityKey?.get(`job:${job.id}`)?.sheet_row_num);
  const realParentRow = jobPinRow ?? parseValidSheetRow_(job.sheet_row_num) ?? 2;
  const isoRowDelta = realParentRow - 2;

  let isolatedBridgeLayoutByEntityKey = null;
  if (bridgeLayoutByEntityKey instanceof Map && bridgeLayoutByEntityKey.size > 0) {
    isolatedBridgeLayoutByEntityKey = new Map();
    for (const [ek, pin] of bridgeLayoutByEntityKey.entries()) {
      const pRow = parseValidSheetRow_(pin?.sheet_row_num);
      const shiftedRow = pRow !== null ? pRow - isoRowDelta : null;
      if (shiftedRow !== null && shiftedRow >= 2) {
        isolatedBridgeLayoutByEntityKey.set(ek, { ...pin, sheet_row_num: shiftedRow });
      }
    }
  }

  const projected = projectPhase8ModelToTabGrid({
    tabName,
    jobs: [isolatedJob],
    invoicesByJobId: new Map([[job.id, existingInvs]]),
    expensesByJobId: new Map([[job.id, existingExps]]),
    retainerPeriodsByJobId: new Map([[job.id, existingRetPeriods]]),
    seriesById: seriesRow ? new Map([[seriesRow.id, seriesRow]]) : null,
    bridgeLayoutByEntityKey: isolatedBridgeLayoutByEntityKey,
    baseValuesGrid: [headerRow],
    baseFormulasGrid: [headerRow],
    baseNotesGrid: {},
  });

  const valuesGrid = projected.valuesGrid.map((r) => (Array.isArray(r) ? [...r] : []));
  const formulasGrid = projected.formulasGrid.map((r) => (Array.isArray(r) ? [...r] : []));
  const notesGrid = { ...(projected.notesGrid || {}) };

  const ensureRowLen = (r0) => {
    while (valuesGrid.length <= r0) valuesGrid.push([]);
    while (formulasGrid.length <= r0) formulasGrid.push([]);
  };

  const totalIsoRows = Math.max(2, 1 + maxExistingOffset + Math.max(0, extraChildRows) + 1);
  ensureRowLen(totalIsoRows - 1);
  const seedClient = String(valuesGrid[1]?.[0] ?? job.customer_name ?? "");
  const seedJob = String(valuesGrid[1]?.[1] ?? job.job_name ?? "");
  const seedVat = String(valuesGrid[1]?.[34] ?? job.vat_applicable ?? "");
  for (let off = 1; off <= maxExistingOffset + Math.max(0, extraChildRows); off++) {
    const r0 = 1 + off;
    if (!valuesGrid[r0][0] && seedClient) {
      valuesGrid[r0][0] = seedClient;
      formulasGrid[r0][0] = seedClient;
    }
    if (!valuesGrid[r0][1] && seedJob) {
      valuesGrid[r0][1] = seedJob;
      formulasGrid[r0][1] = seedJob;
    }
    if (off > maxExistingOffset && seedVat && !valuesGrid[r0][34]) {
      valuesGrid[r0][34] = seedVat;
      formulasGrid[r0][34] = seedVat;
    }
  }

  if (isoRowDelta !== 0) {
    shiftIsolatedGridFormulas_(
      formulasGrid,
      realParentRow,
      realParentRow + maxExistingOffset + Math.max(0, extraChildRows) + 5,
      -isoRowDelta
    );
  }

  const allRowNums = [];
  for (let off = 0; off <= maxExistingOffset + Math.max(0, extraChildRows); off++) {
    allRowNums.push(2 + off);
  }
  const group = {
    parentRowNum: 2,
    allRowNums,
    lastRowNum: allRowNums[allRowNums.length - 1] || 2,
    parentRow: valuesGrid[1] || [],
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
    writeVirtualGridCellLocal_(valuesGrid, formulasGrid, tabName, r0, c0, rawInput, cellOpts);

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

  // Prune empty trailing extra child rows BEFORE entity parsing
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

  // Parse mutated job state into typed domain entities cleanly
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
  parsedJob.extra_fields = mergePreservedJobExtraFieldsLocal_(job.extra_fields, parsedJob.extra_fields, {
    unlinkExternalRevenue: Boolean(mutRes?.unlinkExternalRevenue),
    formulaOverridesToAdd: mutRes?.formulaOverridesToAdd || null,
    matchContractorToBills:
      typeof mutRes?.matchContractorToBills === "boolean" ? mutRes.matchContractorToBills : undefined,
    explicitColKWritten: Boolean(mutRes?.explicitColKWritten),
  });
  parsedJob.semantic_formulas = safeJsonClone_(job.semantic_formulas);
  parsedJob.lead_owner = parsedJob.lead_owner || job.lead_owner || "";

  // Reconcile pre-evaluation UUIDs so intra-job formula compilation matches exact IDs & carries `_exact`
  const invRelocMap = new Map();
  const expRelocMap = new Map();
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

  const attachExistingMetadata_ = (parsedList, existingList, { keyField, relocMap }) => {
    const used = new Set();
    const byCoord = new Map(existingList.map((e) => [`${e.row_offset}:${e.slot_index}`, e]));
    const relocSrcs = new Set(relocMap.values());
    return (parsedList || []).map((pItem, idx) => {
      const kLow = String(pItem[keyField] || "").trim().toLowerCase();
      const cKey = `${pItem.row_offset}:${pItem.slot_index}`;
      let match = null;
      if (!pItem.is_placeholder && kLow) {
        match =
          existingList.find(
            (e) =>
              !used.has(e.id) &&
              !e.is_placeholder &&
              String(e[keyField] || "").trim().toLowerCase() === kLow &&
              Number(e.row_offset) === Number(pItem.row_offset) &&
              Number(e.slot_index) === Number(pItem.slot_index)
          ) ||
          null;
        if (!match && relocMap.has(cKey)) {
          const cand = byCoord.get(relocMap.get(cKey));
          if (cand && !used.has(cand.id) && String(cand[keyField] || "").trim().toLowerCase() === kLow) {
            match = cand;
          }
        }
        if (!match) {
          match =
            existingList.find(
              (e) => !used.has(e.id) && !e.is_placeholder && String(e[keyField] || "").trim().toLowerCase() === kLow
            ) || null;
        }
      }
      if (!match && relocMap.has(cKey)) {
        const cand = byCoord.get(relocMap.get(cKey));
        if (cand && !used.has(cand.id)) match = cand;
      }
      if (!match && !relocSrcs.has(cKey)) {
        const cand = byCoord.get(cKey);
        if (cand && !used.has(cand.id)) match = cand;
      }
      if (match) used.add(match.id);
      const phMismatch = match && Boolean(match.is_placeholder) !== Boolean(pItem.is_placeholder);
      const matchKey = match ? String(match[keyField] || "").trim().toLowerCase() : "";
      const identityChanged = Boolean(match && (phMismatch || (matchKey && kLow && matchKey !== kLow)));
      const matchedPeriodId =
        Number(pItem.row_offset) >= 1
          ? match?.retainer_period_id ||
            existingRetPeriods.find((p) => Number(p.period_index) === Number(pItem.row_offset) - 1)?.id ||
            null
          : null;
      return {
        ...pItem,
        id: match?.id || `tmp-${keyField}-${idx}`,
        retainer_period_id: matchedPeriodId,
        accounting_invoice_id: identityChanged ? null : (match?.accounting_invoice_id ?? null),
        accounting_direct_cost_id: identityChanged ? null : (match?.accounting_direct_cost_id ?? null),
        description: identityChanged ? (pItem.description || "") : (pItem.description || match?.description || ""),
        semantic_formulas: !identityChanged && match?.semantic_formulas ? safeJsonClone_(match.semantic_formulas) : {},
      };
    });
  };

  const preNormInvs = attachExistingMetadata_(parsedJob.invoices || [], existingInvs, {
    keyField: "invoice_ref",
    relocMap: invRelocMap,
  });
  const preNormExps = attachExistingMetadata_(parsedJob.expenses || [], existingExps, {
    keyField: "external_app_id",
    relocMap: expRelocMap,
  });

  // Compile & evaluate active formulas purely via semantic formula engine (`realParentRow1: 2` since formulasGrid uses isolated row 2!)
  let evalRes = syncAndEvaluatePureJobFormulas_({
    tabName,
    job: parsedJob,
    invoices: preNormInvs,
    expenses: preNormExps,
    retainerPeriods: existingRetPeriods,
    tenantKeyInfo,
    realParentRow1: 2,
    priorValuesForErrorGuard: { job },
  });

  let autoMatchedContractorUpdated = false;
  const isJobCostingCtx = isJobCostingStyle({
    keyInfoD11: tenantKeyInfo?.job_costing_style,
    headers: headerRow || [],
  });
  const isConfirmedProjectJob =
    tabName === "Confirmed" && existingRetPeriods.length === 0 && !evalRes.job?.is_retainer;
  if (isJobCostingCtx && isConfirmedProjectJob && evalRes.job?.extra_fields?._matchContractorToBills === true) {
    const realAttachedBills = sumRealReceivedJobExpenses(evalRes.expenses);
    const nextContractor = computeJobCostingContractorFromBills({
      realAttachedBills,
      externalCosts: evalRes.job.jc_external_costs,
      legacyPropSuccFeeAmt: 0,
    });
    const prevContractor = Number(evalRes.job.jc_contractor_costs);
    const hadContractorFormula =
      isFormulaStr_(evalRes.job.field_formulas?.jc_contractor_costs) ||
      isFormulaStr_(evalRes.job.custom_formulas?.["0:10"]);
    if (hadContractorFormula || !Number.isFinite(prevContractor) || Math.abs(prevContractor - nextContractor) > 0.005) {
      const updatedJob = {
        ...evalRes.job,
        jc_contractor_costs: nextContractor,
        raw_scalars: { ...(evalRes.job.raw_scalars || {}), "10": nextContractor },
        field_formulas: { ...(evalRes.job.field_formulas || {}) },
        custom_formulas: { ...(evalRes.job.custom_formulas || {}) },
        semantic_formulas: safeJsonClone_(evalRes.job.semantic_formulas),
      };
      delete updatedJob.field_formulas.jc_contractor_costs;
      delete updatedJob.custom_formulas["0:10"];
      delete updatedJob.custom_formulas["fg:0:10"];
      delete updatedJob.semantic_formulas.jc_contractor_costs;
      if (updatedJob.semantic_formulas._exact) delete updatedJob.semantic_formulas._exact.jc_contractor_costs;
      if (updatedJob.semantic_formulas._computed) delete updatedJob.semantic_formulas._computed.jc_contractor_costs;
      evalRes = syncAndEvaluatePureJobFormulas_({
        tabName,
        job: updatedJob,
        invoices: evalRes.invoices,
        expenses: evalRes.expenses,
        retainerPeriods: existingRetPeriods,
        tenantKeyInfo,
        realParentRow1: 2,
        priorValuesForErrorGuard: { job },
      });
      autoMatchedContractorUpdated = true;
    }
  }

  let finalInvs = evalRes.invoices;
  let finalExps = evalRes.expenses;
  const combinedNormRes = {
    placeholderAdjustment: null,
    batchData: [],
    relocations: [],
    normalizedSlots: [],
    clearedEmptyChildRows: [],
    byKind: {},
  };

  const baseKindsToNorm = normalizeKind === "both" ? ["invoice", "expense"] : normalizeKind ? [normalizeKind] : [];
  const kindsToNorm = [...baseKindsToNorm];
  if (autoMatchedContractorUpdated && !kindsToNorm.includes("expense")) {
    kindsToNorm.push("expense");
  }
  if (kindsToNorm.length > 0) {
    const resolvedTols =
      tolerances || (await getToleranceValues(null, sbCtx.masterSheetId || "", { clientName: sbCtx.clientName }).catch(() => ({})));
    for (const k of kindsToNorm) {
      const budgetArg = !baseKindsToNorm.includes(k)
        ? undefined
        : typeof jobBudgetOrRevenue === "object" && jobBudgetOrRevenue !== null
          ? jobBudgetOrRevenue[k]
          : k === (mutRes?.budgetKind || baseKindsToNorm[0])
            ? jobBudgetOrRevenue
            : undefined;
      const effBudgetArg = mutRes?.effectiveBudgetOrRevenue?.[k] ?? budgetArg;
      const preList = k === "invoice" ? [...finalInvs] : [...finalExps];

      const rb = runRebalanceAndNormalizeJobItems({
        clientId: sbCtx.clientId,
        clientName: sbCtx.clientName,
        tabName,
        job: evalOutJobWithFallback_(evalRes.job),
        retainerPeriods: existingRetPeriods,
        seriesRecord: seriesRow,
        invoices: finalInvs,
        expenses: finalExps,
        normalizeKind: k,
        tolerances: resolvedTols,
        explicitJobBudgetOrRevenue: effBudgetArg,
      });

      if (k === "invoice") finalInvs = rb.invoices;
      else finalExps = rb.expenses;

      const postList = k === "invoice" ? finalInvs : finalExps;
      const { relocations, relocMap, normalizedSlots } = buildRelocationsFromDomainTransition_(preList, postList, k);
      for (const [toKey, fromKey] of relocMap.entries()) {
        if (k === "invoice") invRelocMap.set(toKey, fromKey);
        else expRelocMap.set(toKey, fromKey);
      }
      const placeholderAdjustment = buildPlaceholderAdjFromList_(preList, postList, k);
      const kRes = { placeholderAdjustment, relocations, normalizedSlots, clearedEmptyChildRows: [] };
      combinedNormRes.byKind[k] = kRes;
      combinedNormRes.relocations.push(...relocations);
      combinedNormRes.normalizedSlots.push(...normalizedSlots);
      if (k === kindsToNorm[0]) {
        combinedNormRes.placeholderAdjustment = placeholderAdjustment;
      }
    }
  }

  // Prune `extra_fields["off:col"]` & `cell_notes["off:col"]` if non-retainer child rows shrank during rebalance
  const newMaxChildOff = Math.max(
    0,
    existingRetPeriods.length,
    ...finalInvs.map((i) => Math.max(0, Number(i.row_offset) || 0)),
    ...finalExps.map((e) => Math.max(0, Number(e.row_offset) || 0))
  );
  if (existingRetPeriods.length === 0) {
    const pruneOffKeys_ = (obj, re) => {
      if (!obj || typeof obj !== "object") return;
      for (const ek of Object.keys(obj)) {
        const m = re.exec(ek);
        if (m && parseInt(m[1], 10) > newMaxChildOff) {
          delete obj[ek];
        }
      }
    };
    pruneOffKeys_(evalRes.job.extra_fields, /^(\d+):/);
    pruneOffKeys_(evalRes.job.cell_notes, /^(\d+):/);
    pruneOffKeys_(evalRes.job.custom_formulas, /^(?:fg:)?(\d+):/);
    if (evalRes.job.semantic_formulas?._child && typeof evalRes.job.semantic_formulas._child === "object") {
      pruneOffKeys_(evalRes.job.semantic_formulas._child, /^(\d+):/);
      if (Object.keys(evalRes.job.semantic_formulas._child).length === 0) {
        delete evalRes.job.semantic_formulas._child;
      }
    }
  }

  // Strip temporary IDs (`tmp-...`) before UUID matching in persistPureJobStateDiffDirect_
  const stripTempId = (it) => (typeof it.id === "string" && it.id.startsWith("tmp-") ? { ...it, id: undefined } : it);
  if (isoRowDelta !== 0) {
    const maxIsoRow1 = Math.max(2, valuesGrid.length + 2);
    const restoreIsolatedFormulaMap_ = (mapObj) => {
      if (!mapObj || typeof mapObj !== "object") return mapObj;
      const out = { ...mapObj };
      for (const [k, v] of Object.entries(out)) {
        if (PROTOTYPE_KEYS.has(k) || k.startsWith("fg:")) continue;
        if (typeof v === "string" && v.trim().startsWith("=")) {
          out[k] = shiftFormulaRowsForIsolatedJob_(v, 2, maxIsoRow1, isoRowDelta);
        }
      }
      return out;
    };
    evalRes.job = {
      ...evalRes.job,
      custom_formulas: restoreIsolatedFormulaMap_(evalRes.job.custom_formulas),
      field_formulas: restoreIsolatedFormulaMap_(evalRes.job.field_formulas),
    };
    finalInvs = finalInvs.map((inv) => ({
      ...inv,
      custom_formulas: restoreIsolatedFormulaMap_(inv.custom_formulas),
      field_formulas: restoreIsolatedFormulaMap_(inv.field_formulas),
    }));
    finalExps = finalExps.map((exp) => ({
      ...exp,
      custom_formulas: restoreIsolatedFormulaMap_(exp.custom_formulas),
      field_formulas: restoreIsolatedFormulaMap_(exp.field_formulas),
    }));
  }
  const notesDidChange = Boolean(mutRes?.notesChanged) || combinedNormRes.relocations.length > 0;

  const persisted = await persistPureJobStateDiffDirect_({
    supabase,
    sbCtx,
    tabName,
    existingJob: job,
    nextJob: { ...evalRes.job, sheet_child_row_count: newMaxChildOff },
    existingInvs,
    nextInvs: finalInvs.map(stripTempId),
    existingExps,
    nextExps: finalExps.map(stripTempId),
    existingRetPeriods,
    invRelocMap,
    expRelocMap,
    repackSlots,
    skipCommit,
    skipBridgeSync,
    notesDidChange,
    deferComparisonRecompute,
    hasMutatedChildGrid: true,
  });

  if (mutRes && typeof mutRes === "object" && Object.prototype.hasOwnProperty.call(mutRes, "valuesGridRef")) {
    const postJob = persisted.job || evalRes.job;
    const postIsoJob = {
      ...postJob,
      sheet_row_num: 2,
      sheet_child_row_count: newMaxChildOff,
    };
    const postProj = projectPhase8ModelToTabGrid({
      tabName,
      jobs: [postIsoJob],
      invoicesByJobId: new Map([[postIsoJob.id, persisted.persistedInvs || finalInvs]]),
      expensesByJobId: new Map([[postIsoJob.id, persisted.persistedExps || finalExps]]),
      retainerPeriodsByJobId: new Map([[postIsoJob.id, existingRetPeriods]]),
      seriesById: seriesRow ? new Map([[seriesRow.id, seriesRow]]) : null,
      bridgeLayoutByEntityKey: null,
      baseValuesGrid: [headerRow],
      baseFormulasGrid: [headerRow],
      baseNotesGrid: {},
    });
    mutRes.valuesGridRef = postProj.valuesGrid.map((r) => (Array.isArray(r) ? [...r] : []));
  }

  return {
    handled: true,
    job: persisted.job,
    parsedJob: evalRes.job,
    persistedInvs: persisted.persistedInvs,
    persistedExps: persisted.persistedExps,
    normRes: combinedNormRes,
    mutRes,
    notesDidChange,
    didInvalidateCache: Boolean(persisted?.didInvalidateCache),
  };
}

function evalOutJobWithFallback_(job) {
  return job;
}

const DANGEROUS_MIXED_ROW_FORMULA_RE =
  /=\s*[\s\S]*\b(IMPORT(?:XML|DATA|HTML|FEED|RANGE)|IMAGE|HYPERLINK|QUERY|WEBSERVICE|GOOGLEFINANCE|FILTERXML)\s*\(/i;

function splitMixedRowToVGridAndFGrid_(mixedRow = []) {
  const len = mixedRow.length;
  const values = new Array(len).fill("");
  const formulas = new Array(len).fill("");
  for (let i = 0; i < len; i++) {
    const rawVal = mixedRow[i];
    if (typeof rawVal === "string") {
      const trimmed = rawVal.trim();
      if (trimmed.startsWith("=")) {
        if (DANGEROUS_MIXED_ROW_FORMULA_RE.test(trimmed)) {
          values[i] = trimmed;
          formulas[i] = `'${trimmed}`;
        } else {
          formulas[i] = trimmed;
          values[i] = "";
        }
        continue;
      }
      if (/^'[=+\-@]/.test(rawVal)) {
        const lit = rawVal.slice(1);
        values[i] = lit;
        formulas[i] = lit.startsWith("=") ? rawVal : lit;
        continue;
      }
    }
    const cleanV = rawVal === undefined || rawVal === null ? "" : rawVal;
    values[i] = cleanV;
    formulas[i] = cleanV;
  }
  return { values, formulas };
}

/**
 * Pure-entity replacement for Portal `persistSingleIsolatedJobGridDirect_` when
 * `stage2_write_mode === "pure_entity"`:
 *   - ZERO `evaluateJobCostingTabFormulasInMemory` / `NativeGridWorkspace`
 *   - Evaluates intra-job formulas cleanly via `syncAndEvaluatePureJobFormulas_`
 *   - Populates & clears `semantic_formulas` (plus `_exact` float precision) on
 *     `pulse_jobs`, `pulse_job_invoices`, and `pulse_job_expenses`
 *   - Preserves existing slot UUIDs (`id`) across slot edits.
 */
export async function persistIsolatedJobPureEntityAdapter_({
  supabase,
  sbCtx,
  tabName,
  realParentRowNum,
  existingJob = null,
  headerRow,
  mixedRows,
  retainerSeriesId = null,
  preservedNotesGrid = {},
  preservedExtraFields = null,
  addedMetaOverride = null,
  carryOverInvs = [],
}) {
  const vGrid = [headerRow];
  const fGrid = [headerRow];
  for (let idx = 0; idx < mixedRows.length; idx++) {
    const { values, formulas } = splitMixedRowToVGridAndFGrid_(mixedRows[idx] || []);
    vGrid.push(values);
    fGrid.push(formulas);
  }

  const parsed = parseTabGridToRelationalModel({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
    tabName,
    valuesGrid: vGrid,
    formulasGrid: fGrid,
    notesGrid: preservedNotesGrid || {},
  });
  const pj = parsed?.jobs?.[0];
  if (!pj) throw new Error(`Failed parsing ${tabName} job at row ${realParentRowNum}`);

  const mergedExtra = mergePreservedJobExtraFieldsLocal_(preservedExtraFields ?? existingJob?.extra_fields, pj.extra_fields || {});
  if (addedMetaOverride) mergedExtra._addedMeta = addedMetaOverride;
  pj.extra_fields = mergedExtra;
  pj.semantic_formulas = existingJob?.semantic_formulas ? safeJsonClone_(existingJob.semantic_formulas) : {};

  const [{ existingInvs, existingExps, existingRetPeriods, tenantKeyInfo }, lineAllocSchema2] = await Promise.all([
    existingJob?.id
      ? loadPureJobWriteContext_(supabase, sbCtx, { tabName, job: existingJob })
      : loadTenantKeyInfo(sbCtx.clientId, { supabase })
          .catch(() => null)
          .then((tki) => ({ existingInvs: [], existingExps: [], existingRetPeriods: [], tenantKeyInfo: tki || {} })),
    checkInvoiceLineAllocationsSchemaStatus({ supabase }).catch(() => ({ lineAllocationsReady: false })),
  ]);
  const lineAllocationsReady2 = Boolean(lineAllocSchema2?.lineAllocationsReady);

  const effectiveParentRow1 =
    Number.isInteger(Number(realParentRowNum)) && Number(realParentRowNum) >= 2 ? Number(realParentRowNum) : 2;
  const periodByIdx = new Map(existingRetPeriods.map((p) => [Number(p.period_index), p]));

  const usedInvIds = new Set();
  const usedCarryInvKeys = new Set();
  const safeCarryInvs = Array.isArray(carryOverInvs) ? carryOverInvs : [];
  const mappedInvs = (pj.invoices || []).map((rec, idx) => {
    const normK = (v) => String(v || "").trim().toLowerCase();
    const rk = normK(rec.invoice_ref);
    const rPh = Boolean(rec.is_placeholder);
    let match = existingInvs.find(
      (ex) => !usedInvIds.has(ex.id) && Number(ex.row_offset) === Number(rec.row_offset) && Number(ex.slot_index) === Number(rec.slot_index) && normK(ex.invoice_ref) === rk && Boolean(ex.is_placeholder) === rPh
    );
    if (!match && rk && !rPh) {
      match = existingInvs.find((ex) => !usedInvIds.has(ex.id) && !ex.is_placeholder && normK(ex.invoice_ref) === rk);
    }
    if (!match) {
      match = existingInvs.find(
        (ex) => !usedInvIds.has(ex.id) && Number(ex.row_offset) === Number(rec.row_offset) && Number(ex.slot_index) === Number(rec.slot_index)
      );
    }
    if (match) usedInvIds.add(match.id);
    const carryMatch =
      !match && rk && !rPh
        ? safeCarryInvs.find((ci) => {
            const ck = ci?.id || ci;
            return (
              !usedCarryInvKeys.has(ck) &&
              !ci?.is_placeholder &&
              normK(ci?.invoice_ref) === rk &&
              Number(ci?.row_offset) === Number(rec.row_offset) &&
              Number(ci?.slot_index) === Number(rec.slot_index)
            );
          }) ||
          safeCarryInvs.find((ci) => {
            const ck = ci?.id || ci;
            return (
              !usedCarryInvKeys.has(ck) &&
              !ci?.is_placeholder &&
              normK(ci?.invoice_ref) === rk &&
              Math.abs((Number(ci?.amount) || 0) - (Number(rec.amount) || 0)) <= 0.02
            );
          }) ||
          safeCarryInvs.find((ci) => {
            const ck = ci?.id || ci;
            return !usedCarryInvKeys.has(ck) && !ci?.is_placeholder && normK(ci?.invoice_ref) === rk;
          }) ||
          null
        : null;
    if (carryMatch) usedCarryInvKeys.add(carryMatch.id || carryMatch);
    const metaSrc =
      match && (!rPh && rk && normK(match.invoice_ref) === rk)
        ? match
        : carryMatch;
    const pRec = Number(rec.row_offset) >= 1 ? periodByIdx.get(Number(rec.row_offset) - 1) || null : null;
    const preservedLineIds = metaSrc ? extractJobInvoiceLineIds(metaSrc) : [];
    const nextFieldNotes =
      metaSrc?.field_notes && typeof metaSrc.field_notes === "object"
        ? {
            ...(rec.field_notes && typeof rec.field_notes === "object" ? rec.field_notes : {}),
            ...(metaSrc.field_notes._paymentTiming !== undefined
              ? { _paymentTiming: safeJsonClone_(metaSrc.field_notes._paymentTiming) }
              : {}),
            ...(rPh && metaSrc.field_notes._sendTiming !== undefined
              ? { _sendTiming: safeJsonClone_(metaSrc.field_notes._sendTiming) }
              : {}),
          }
        : rec.field_notes;
    return {
      ...rec,
      id: match?.id || `tmp-inv-${idx}`,
      retainer_period_id: pRec?.id || match?.retainer_period_id || null,
      accounting_invoice_id: !rPh ? (metaSrc?.accounting_invoice_id ?? match?.accounting_invoice_id ?? null) : null,
      accounting_line_ids: preservedLineIds,
      ...(nextFieldNotes && typeof nextFieldNotes === "object" ? { field_notes: nextFieldNotes } : {}),
      description: rec.description || match?.description || "",
      semantic_formulas: match?.semantic_formulas ? safeJsonClone_(match.semantic_formulas) : {},
    };
  });

  const usedExpIds = new Set();
  const mappedExps = (pj.expenses || []).map((rec, idx) => {
    const normK = (v) => String(v || "").trim().toLowerCase();
    const rk = normK(rec.external_app_id);
    const rPh = Boolean(rec.is_placeholder);
    let match = existingExps.find(
      (ex) => !usedExpIds.has(ex.id) && Number(ex.row_offset) === Number(rec.row_offset) && Number(ex.slot_index) === Number(rec.slot_index) && normK(ex.external_app_id) === rk && Boolean(ex.is_placeholder) === rPh
    );
    if (!match && rk && !rPh) {
      match = existingExps.find((ex) => !usedExpIds.has(ex.id) && !ex.is_placeholder && normK(ex.external_app_id) === rk);
    }
    if (!match) {
      match = existingExps.find(
        (ex) => !usedExpIds.has(ex.id) && Number(ex.row_offset) === Number(rec.row_offset) && Number(ex.slot_index) === Number(rec.slot_index)
      );
    }
    if (match) usedExpIds.add(match.id);
    const pRec = Number(rec.row_offset) >= 1 ? periodByIdx.get(Number(rec.row_offset) - 1) || null : null;
    const nextExpFieldNotes =
      rPh && match?.field_notes?._receiveTiming !== undefined
        ? {
            ...(rec.field_notes && typeof rec.field_notes === "object" ? rec.field_notes : {}),
            _receiveTiming: safeJsonClone_(match.field_notes._receiveTiming),
          }
        : rec.field_notes;
    return {
      ...rec,
      id: match?.id || `tmp-exp-${idx}`,
      retainer_period_id: pRec?.id || match?.retainer_period_id || null,
      accounting_direct_cost_id: match?.accounting_direct_cost_id ?? null,
      ...(nextExpFieldNotes && typeof nextExpFieldNotes === "object" ? { field_notes: nextExpFieldNotes } : {}),
      semantic_formulas: match?.semantic_formulas ? safeJsonClone_(match.semantic_formulas) : {},
    };
  });

  const evalRes = syncAndEvaluatePureJobFormulas_({
    tabName,
    job: pj,
    invoices: mappedInvs,
    expenses: mappedExps,
    retainerPeriods: existingRetPeriods,
    tenantKeyInfo,
    realParentRow1: effectiveParentRow1,
    priorValuesForErrorGuard: existingJob ? { job: existingJob } : null,
  });

  const jobSplit = splitEntityFormulasAndNotes({ entityType: "job", record: evalRes.job, tabName });
  const { invFkByRef, expFkByExtId } = await resolveSlotFkMapsEngine_(supabase, sbCtx.clientId, {
    invoiceRefs: evalRes.invoices.filter((i) => !i.is_placeholder && i.invoice_ref).map((i) => i.invoice_ref),
    expenseIds: evalRes.expenses.filter((e) => !e.is_placeholder && e.external_app_id).map((e) => e.external_app_id),
  });

  const tabType = tabName === "Pipeline" ? "pipeline" : "confirmed";
  const bridgeOff = isClientSheetBridgeOff(sbCtx);
  let resolvedSortOrder = existingJob?.sort_order ?? null;
  if (resolvedSortOrder === null || resolvedSortOrder === undefined) {
    if (bridgeOff) {
      const { data: maxSortRow } = await supabase
        .from("pulse_jobs")
        .select("sort_order")
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", tabType)
        .order("sort_order", { ascending: false })
        .limit(1)
        .maybeSingle();
      resolvedSortOrder = (Number(maxSortRow?.sort_order) || 0) + 1;
    } else {
      resolvedSortOrder = realParentRowNum * 100;
    }
  }

  const jobPayload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName,
    tab_type: tabType,
    retainer_series_id: retainerSeriesId ?? existingJob?.retainer_series_id ?? evalRes.job.retainer_series_id ?? null,
    retainer_period_ym: evalRes.job.retainer_period_ym || existingJob?.retainer_period_ym || "",
    sort_order: resolvedSortOrder,
    sheet_row_num: bridgeOff ? (existingJob ? existingJob.sheet_row_num : null) : realParentRowNum,
    sheet_child_row_count: Math.max(0, mixedRows.length - 1),
    customer_name: evalRes.job.customer_name || "",
    job_name: evalRes.job.job_name || "",
    project_code: evalRes.job.project_code || "",
    lead_owner: evalRes.job.lead_owner || "",
    date_confirmed: evalRes.job.date_confirmed || "",
    lead_source: evalRes.job.lead_source || "",
    uneven_split: evalRes.job.uneven_split || "",
    revenue: evalRes.job.revenue ?? 0,
    direct_costs: evalRes.job.direct_costs ?? 0,
    recharged_expenses: evalRes.job.recharged_expenses ?? 0,
    vat_applicable: evalRes.job.vat_applicable || "",
    job_type: evalRes.job.job_type || "",
    product_line: evalRes.job.product_line || "",
    start_date: evalRes.job.start_date || "",
    end_date: evalRes.job.end_date || "",
    no_end_date: Boolean(evalRes.job.no_end_date),
    likelihood_pct: evalRes.job.likelihood_pct ?? null,
    copied_to_confirmed: evalRes.job.copied_to_confirmed || "",
    is_job_costing: Boolean(evalRes.job.is_job_costing),
    jc_start_date: evalRes.job.jc_start_date || "",
    jc_end_date: evalRes.job.jc_end_date || "",
    jc_fixed_variable: evalRes.job.jc_fixed_variable || "",
    jc_job_revenue: evalRes.job.jc_job_revenue ?? null,
    jc_likelihood_input: evalRes.job.jc_likelihood_input ?? null,
    jc_contractor_costs: evalRes.job.jc_contractor_costs ?? null,
    jc_external_costs: evalRes.job.jc_external_costs ?? null,
    jc_prop_succ_fee_pct: evalRes.job.jc_prop_succ_fee_pct ?? null,
    jc_prop_succ_fee_rec: evalRes.job.jc_prop_succ_fee_rec || "",
    jc_inv_no: evalRes.job.jc_inv_no || "",
    raw_scalars: evalRes.job.raw_scalars || {},
    custom_formulas: evalRes.job.custom_formulas || {},
    field_formulas: jobSplit.fieldFormulas,
    semantic_formulas: evalRes.job.semantic_formulas || {},
    extra_fields: evalRes.job.extra_fields || {},
    cell_notes: evalRes.job.cell_notes || {},
    field_notes: jobSplit.fieldNotes,
  };

  let savedJobRow;
  if (existingJob?.id) {
    const { data, error } = await supabase
      .from("pulse_jobs")
      .update(jobPayload)
      .eq("id", existingJob.id)
      .eq("client_id", sbCtx.clientId)
      .select("*")
      .single();
    if (error) throw new Error(`Failed updating ${tabName} job ${existingJob.id}: ${error.message}`);
    savedJobRow = data;
    await syncRetainerSeriesAndPeriodsOnJobSave_(supabase, sbCtx, existingJob, jobPayload, existingRetPeriods, {
      hasMutatedChildGrid: true,
    });
    const recRecon = await reconcileJobRecognitionScheduleOnJobMutation({
      supabase,
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
      prevJob: existingJob,
      nextJob: { ...savedJobRow, ...jobPayload },
      unlockClosedMonths: Boolean(evalRes?.job?._unlockClosedMonths),
      sessionUser: evalRes?.job?._sessionUser || null,
    }).catch((err) => {
      console.warn("[relationalJobWriteEngine] mixed-row recognition schedule reconcile warning:", err?.message || err);
      return null;
    });
    if (recRecon?.didPinClosedMonths) {
      savedJobRow = {
        ...savedJobRow,
        uneven_split: recRecon.compiledSplitTagString,
        recognition_mode: recRecon.recognitionMode,
        direct_cost_phasing_mode: recRecon.directCostPhasingMode,
      };
    }
  } else {
    const { data, error } = await supabase.from("pulse_jobs").insert(jobPayload).select("*").single();
    if (error) throw new Error(`Failed inserting ${tabName} job at row ${realParentRowNum}: ${error.message}`);
    savedJobRow = data;
  }

  const persistedInvs = [];
  const jobId = savedJobRow.id;
  const invUpserts = [];
  const invInserts = [];
  const keptInvIds = new Set();
  const existingInvById = new Map(existingInvs.filter((e) => e?.id).map((e) => [e.id, e]));

  evalRes.invoices.forEach((inv, idx) => {
    const splitInv = splitEntityFormulasAndNotes({ entityType: "job_invoice", record: inv, tabName });
    const refLow = String(inv.invoice_ref || "").trim().toLowerCase();
    const matchedPre = typeof inv.id === "string" && UUID_REGEX.test(inv.id) ? existingInvById.get(inv.id) || null : null;
    const stInvLow = String(inv.status || "").trim().toLowerCase();
    const isRealInvNoRef = Boolean(
      !refLow &&
        matchedPre &&
        !matchedPre.is_placeholder &&
        (stInvLow.includes("sent") || stInvLow.includes("paid"))
    );
    const effectiveInvIsPlaceholder = isRealInvNoRef ? false : Boolean(inv.is_placeholder);
    // Preserve existing invoice timing metadata (and record manual days_to_pay edits as user overrides)
    const manualTimingDbPatch2 = {};
    if (matchedPre) {
      const prevTiming = extractJobInvoiceTimingMeta(matchedPre);
      const nextFn =
        splitInv.fieldNotes && typeof splitInv.fieldNotes === "object"
          ? { ...splitInv.fieldNotes }
          : {};
      const prevDays = matchedPre.days_to_pay === null || matchedPre.days_to_pay === undefined || matchedPre.days_to_pay === ""
        ? NaN
        : Number(matchedPre.days_to_pay);
      const nextDays = inv.days_to_pay === null || inv.days_to_pay === undefined || inv.days_to_pay === ""
        ? NaN
        : Number(inv.days_to_pay);
      const isUnpaidSlot = !stInvLow.includes("paid") || stInvLow.includes("balance");
      const sendYmdForOv = normalizePaymentDateYmd(inv.send_date || matchedPre.send_date);
      const manualDaysChanged =
        isUnpaidSlot &&
        !effectiveInvIsPlaceholder &&
        Number.isFinite(nextDays) &&
        (!Number.isFinite(prevDays) || Math.round(prevDays) !== Math.round(nextDays)) &&
        Boolean(sendYmdForOv);
      if (manualDaysChanged) {
        const nextOvDate2 = addDaysYmd(sendYmdForOv, Math.round(nextDays));
        nextFn._paymentTiming = {
          ...prevTiming,
          overridePaymentDate: nextOvDate2,
          overrideStatus: "active",
          paymentDateSource: "override",
        };
        if (matchedPre.override_payment_date !== undefined || matchedPre.payment_date_source !== undefined) {
          manualTimingDbPatch2.override_payment_date = nextOvDate2;
          manualTimingDbPatch2.override_status = "active";
          manualTimingDbPatch2.payment_date_source = "override";
          manualTimingDbPatch2.override_set_at = new Date().toISOString();
        }
      } else if (
        prevTiming.termsDueDate ||
        prevTiming.predictedPaymentDate ||
        prevTiming.overridePaymentDate ||
        prevTiming.paymentDateSource
      ) {
        nextFn._paymentTiming = prevTiming;
      }
      syncOriginalSendDateOnManualInvoiceSave({
        matchedPre,
        nextSendRaw: inv.send_date,
        isPlaceholder: effectiveInvIsPlaceholder,
        nextFieldNotes: nextFn,
        dbPatch: manualTimingDbPatch2,
      });
      splitInv.fieldNotes = nextFn;
    }
    const accInvId = !effectiveInvIsPlaceholder
      ? refLow
        ? invFkByRef.get(refLow) ??
          (matchedPre && String(matchedPre.invoice_ref || "").trim().toLowerCase() === refLow
            ? matchedPre.accounting_invoice_id
            : null) ??
          inv.accounting_invoice_id ??
          null
        : matchedPre && !matchedPre.is_placeholder
          ? matchedPre.accounting_invoice_id ?? inv.accounting_invoice_id ?? null
          : inv.accounting_invoice_id ?? null
      : null;
    const preservedLineIds2 =
      Array.isArray(inv.accounting_line_ids) && inv.accounting_line_ids.length > 0
        ? inv.accounting_line_ids
        : matchedPre &&
            !effectiveInvIsPlaceholder &&
            String(matchedPre.invoice_ref || "").trim().toLowerCase() === refLow
          ? extractJobInvoiceLineIds(matchedPre)
          : extractJobInvoiceLineIds(inv);
    const lineAllocPatch2 = buildJobInvoiceLineIdsDbPatch(
      {
        ...inv,
        accounting_line_ids: effectiveInvIsPlaceholder ? [] : preservedLineIds2,
        field_notes: splitInv.fieldNotes,
      },
      { typedReady: lineAllocationsReady2, existingFieldNotes: splitInv.fieldNotes }
    );
    const payload = {
      job_id: jobId,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      retainer_period_id: inv.retainer_period_id || null,
      accounting_invoice_id: accInvId,
      row_offset: inv.row_offset ?? 0,
      slot_index: inv.slot_index ?? 0,
      slot_order: inv.slot_order ?? idx,
      amount: inv.amount ?? 0,
      of_which_recharged: inv.of_which_recharged ?? 0,
      invoice_ref: inv.invoice_ref || "",
      send_date: inv.send_date || "",
      days_to_pay: inv.days_to_pay ?? null,
      status: inv.status || "",
      cost_month: inv.cost_month || "",
      description: inv.description || "",
      is_placeholder: effectiveInvIsPlaceholder,
      raw_cells: Array.isArray(inv.raw_cells) ? inv.raw_cells : [],
      custom_formulas: inv.custom_formulas || {},
      field_formulas: splitInv.fieldFormulas,
      semantic_formulas: inv.semantic_formulas || {},
      cell_notes: inv.cell_notes || {},
      field_notes: splitInv.fieldNotes,
      ...lineAllocPatch2,
      ...manualTimingDbPatch2,
    };
    if (typeof inv.id === "string" && UUID_REGEX.test(inv.id)) {
      keptInvIds.add(inv.id);
      invUpserts.push({ id: inv.id, payload });
    } else {
      invInserts.push(payload);
    }
  });
  const invDeleteIds = existingInvs.filter((e) => !keptInvIds.has(e.id)).map((e) => e.id);
  if (invDeleteIds.length > 0) {
    const { error } = await supabase.from("pulse_job_invoices").delete().in("id", invDeleteIds).eq("client_id", sbCtx.clientId);
    if (error) throw new Error(`Failed deleting removed job invoices: ${error.message}`);
  }
  if (invUpserts.length > 0) {
    const results = await Promise.all(
      invUpserts.map((u) => supabase.from("pulse_job_invoices").update(u.payload).eq("id", u.id).eq("client_id", sbCtx.clientId).select("*").single())
    );
    const fail = results.find((r) => r.error);
    if (fail?.error) throw new Error(`Failed updating job invoice: ${fail.error.message}`);
    for (const r of results) {
      if (r.data) persistedInvs.push(r.data);
    }
  }
  if (invInserts.length > 0) {
    const { data, error } = await supabase.from("pulse_job_invoices").insert(invInserts).select("*");
    if (error) throw new Error(`Failed inserting job invoices: ${error.message}`);
    if (Array.isArray(data)) persistedInvs.push(...data);
  }

  const persistedExps = [];
  const expUpserts = [];
  const expInserts = [];
  const keptExpIds = new Set();
  const existingExpById = new Map(existingExps.filter((e) => e?.id).map((e) => [e.id, e]));

  evalRes.expenses.forEach((exp, idx) => {
    const splitExp = splitEntityFormulasAndNotes({ entityType: "job_expense", record: exp, tabName });
    const extLow = String(exp.external_app_id || "").trim().toLowerCase();
    const matchedPre = typeof exp.id === "string" && UUID_REGEX.test(exp.id) ? existingExpById.get(exp.id) || null : null;
    const stExpLow = String(exp.status || "").trim().toLowerCase();
    const isRealExpNoId = Boolean(
      !extLow &&
        matchedPre &&
        !matchedPre.is_placeholder &&
        (stExpLow.includes("received") || stExpLow.includes("paid") || stExpLow.includes("approved") || stExpLow.includes("bill"))
    );
    const effectiveExpIsPlaceholder = isRealExpNoId ? false : Boolean(exp.is_placeholder);
    const accDcId = !effectiveExpIsPlaceholder
      ? extLow
        ? expFkByExtId.get(extLow) ??
          (matchedPre && String(matchedPre.external_app_id || "").trim().toLowerCase() === extLow
            ? matchedPre.accounting_direct_cost_id
            : null) ??
          null
        : matchedPre && !matchedPre.is_placeholder
          ? matchedPre.accounting_direct_cost_id ?? null
          : null
      : null;
    const expOrigSync2 = syncOriginalReceivedDateOnManualExpenseSave({
      matchedPre,
      nextRecRaw: exp.received_date,
      isPlaceholder: effectiveExpIsPlaceholder,
      fieldNotes: splitExp.fieldNotes,
    });
    splitExp.fieldNotes = expOrigSync2.fieldNotes;
    const manualExpRecPatch2 = expOrigSync2.dbPatch;
    const payload = {
      job_id: jobId,
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName,
      retainer_period_id: exp.retainer_period_id || null,
      accounting_direct_cost_id: accDcId,
      row_offset: exp.row_offset ?? 0,
      slot_index: exp.slot_index ?? 0,
      slot_order: exp.slot_order ?? idx,
      description: exp.description || "",
      amount: exp.amount ?? 0,
      vat_applicable: exp.vat_applicable || "",
      received_date: exp.received_date || "",
      days_to_pay: exp.days_to_pay ?? null,
      status: exp.status || "",
      external_app_id: exp.external_app_id || "",
      is_placeholder: effectiveExpIsPlaceholder,
      raw_cells: Array.isArray(exp.raw_cells) ? exp.raw_cells : [],
      custom_formulas: exp.custom_formulas || {},
      field_formulas: splitExp.fieldFormulas,
      semantic_formulas: exp.semantic_formulas || {},
      cell_notes: exp.cell_notes || {},
      field_notes: splitExp.fieldNotes,
      ...manualExpRecPatch2,
    };
    if (typeof exp.id === "string" && UUID_REGEX.test(exp.id)) {
      keptExpIds.add(exp.id);
      expUpserts.push({ id: exp.id, payload });
    } else {
      expInserts.push(payload);
    }
  });
  const expDeleteIds = existingExps.filter((e) => !keptExpIds.has(e.id)).map((e) => e.id);
  if (expDeleteIds.length > 0) {
    const { error } = await supabase.from("pulse_job_expenses").delete().in("id", expDeleteIds).eq("client_id", sbCtx.clientId);
    if (error) throw new Error(`Failed deleting removed job expenses: ${error.message}`);
  }
  if (expUpserts.length > 0) {
    const results = await Promise.all(
      expUpserts.map((u) => supabase.from("pulse_job_expenses").update(u.payload).eq("id", u.id).eq("client_id", sbCtx.clientId).select("*").single())
    );
    const fail = results.find((r) => r.error);
    if (fail?.error) throw new Error(`Failed updating job expense: ${fail.error.message}`);
    for (const r of results) {
      if (r.data) persistedExps.push(r.data);
    }
  }
  if (expInserts.length > 0) {
    const { data, error } = await supabase.from("pulse_job_expenses").insert(expInserts).select("*");
    if (error) throw new Error(`Failed inserting job expenses: ${error.message}`);
    if (Array.isArray(data)) persistedExps.push(...data);
  }

  return {
    savedJob: savedJobRow,
    parsedJob: evalRes.job,
    persistedInvs,
    persistedExps,
  };
}
