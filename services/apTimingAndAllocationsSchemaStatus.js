// @ts-check
/**
 * ============================================================================
 * AP PHASE 1 SCHEMA STATUS & PRE-MIGRATION FALLBACK HELPERS
 * (`services/apTimingAndAllocationsSchemaStatus.js`)
 * ============================================================================
 * Probes Migration 0073 tables/columns lazily with a 60s cache TTL:
 *   - `pulse_job_expenses`: `override_payment_date` (+ companion cols), `accounting_line_ids`
 *   - `pulse_contractor_entries`: `override_payment_date`, `accounting_line_ids`, `commitment_id`
 *   - `accounting_direct_costs`: `override_payment_date` (+ companion cols)
 *   - `tenant_key_info`: `ap_payment_run_config`
 *   - `pulse_direct_cost_allocations`
 *   - `pulse_contractor_commitments`
 *
 * Pre-migration safe:
 *   - Job expense timing metadata falls back to `field_notes._paymentTiming`.
 *   - Job expense line IDs fall back to `field_notes._lineAllocations = { lineIds }`.
 *   - Contractor entry & unassigned direct cost overrides fall back to
 *     `tenant_key_info.key_info_extra.contractorEntryTimingOverrides` /
 *     `directCostPaymentOverrides`.
 *   - Tenant AP payment-run config falls back to
 *     `tenant_key_info.key_info_extra.apPaymentRunConfig`.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15). Zero `sheetsClient` imports.
 * ============================================================================
 */

import { fetchAllPagedRows, getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { normalizeApPaymentRunConfig, normalizePaymentDateYmd } from "../utils/expensePaymentDateEngine.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/apTimingAndAllocationsSchemaStatus.js must never be imported in browser code."
  );
}

const SCHEMA_STATUS_TTL_MS = 60_000;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_LINE_IDS = 500;
const MAX_LINE_ID_LEN = 120;

let _schemaCache = { value: null, expiresAt: 0 };

export function resetApPhase1SchemaStatusCache() {
  _schemaCache = { value: null, expiresAt: 0 };
}

export function isMissingApPhase1SchemaError(err) {
  if (!err) return false;
  const code = String(err.code || "").toUpperCase();
  const msg = String(err.message || "").toLowerCase();
  return (
    code === "42703" ||
    code === "42P01" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    (msg.includes("column") && (msg.includes("does not exist") || msg.includes("schema cache"))) ||
    (msg.includes("relation") && msg.includes("does not exist")) ||
    msg.includes("could not find the table")
  );
}

export async function checkApPhase1SchemaStatus({ supabase = null, bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache && !supabase && _schemaCache.value && _schemaCache.expiresAt > now) {
    return _schemaCache.value;
  }

  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) {
    return {
      configured: false,
      schemaReady: false,
      jobExpensesTimingReady: false,
      jobExpensesLineAllocReady: false,
      contractorEntriesTimingReady: false,
      contractorEntriesLineAllocReady: false,
      contractorEntriesCommitmentReady: false,
      accountingDirectCostsTimingReady: false,
      tenantKeyInfoRunConfigReady: false,
      allocationsTableReady: false,
      commitmentsTableReady: false,
    };
  }

  const probeCol = async (table, col) => {
    try {
      const { error } = await sb.from(table).select(col).limit(1);
      return !error;
    } catch {
      return false;
    }
  };

  const [
    jobExpensesTimingReady,
    jobExpensesLineAllocReady,
    contractorEntriesTimingReady,
    contractorEntriesLineAllocReady,
    contractorEntriesCommitmentReady,
    accountingDirectCostsTimingReady,
    tenantKeyInfoRunConfigReady,
    allocationsTableReady,
    commitmentsTableReady,
    jobExpensesOriginalRecReady,
  ] = await Promise.all([
    probeCol("pulse_job_expenses", "override_payment_date"),
    probeCol("pulse_job_expenses", "accounting_line_ids"),
    probeCol("pulse_contractor_entries", "override_payment_date"),
    probeCol("pulse_contractor_entries", "accounting_line_ids"),
    probeCol("pulse_contractor_entries", "commitment_id"),
    probeCol("accounting_direct_costs", "override_payment_date"),
    probeCol("tenant_key_info", "ap_payment_run_config"),
    probeCol("pulse_direct_cost_allocations", "id"),
    probeCol("pulse_contractor_commitments", "id"),
    probeCol("pulse_job_expenses", "original_received_date"),
  ]);

  const status = {
    configured: true,
    schemaReady:
      jobExpensesTimingReady &&
      jobExpensesLineAllocReady &&
      contractorEntriesTimingReady &&
      contractorEntriesLineAllocReady &&
      contractorEntriesCommitmentReady &&
      accountingDirectCostsTimingReady &&
      tenantKeyInfoRunConfigReady &&
      allocationsTableReady &&
      commitmentsTableReady,
    jobExpensesTimingReady,
    jobExpensesLineAllocReady,
    contractorEntriesTimingReady,
    contractorEntriesLineAllocReady,
    contractorEntriesCommitmentReady,
    accountingDirectCostsTimingReady,
    tenantKeyInfoRunConfigReady,
    allocationsTableReady,
    commitmentsTableReady,
    jobExpensesOriginalRecReady,
  };

  if (!supabase) {
    _schemaCache = { value: status, expiresAt: now + SCHEMA_STATUS_TTL_MS };
  }
  return status;
}

function parseIntOrNull(val) {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n) : null;
}

function parseMoneyVal_(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  const cleaned = String(raw ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!cleaned) return 0;
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function safeStr(val) {
  return val === null || val === undefined ? "" : String(val).trim();
}

function normalizeOverrideStatus(val) {
  const s = safeStr(val).toLowerCase();
  if (s === "active" || s === "lapsed") return s;
  return "";
}

function normalizeSource(val) {
  const s = safeStr(val).toLowerCase();
  if (
    s === "terms" ||
    s === "scheduled_run" ||
    s === "override" ||
    s === "lapsed_override_rolled" ||
    s === "rolled" ||
    s === "actual"
  ) {
    return s;
  }
  return "";
}

export function extractApPaymentRunConfig(tki) {
  const typed = tki?.ap_payment_run_config;
  if (typed && typeof typed === "object" && !Array.isArray(typed) && Object.keys(typed).length > 0) {
    return normalizeApPaymentRunConfig(typed);
  }
  const extra = tki?.key_info_extra?.apPaymentRunConfig;
  if (extra && typeof extra === "object" && !Array.isArray(extra)) {
    return normalizeApPaymentRunConfig(extra);
  }
  return normalizeApPaymentRunConfig(null);
}

export function extractJobExpenseTimingMeta(exp) {
  if (!exp || typeof exp !== "object") {
    return {
      termsDueDate: "",
      termsDaysToPay: null,
      overridePaymentDate: "",
      overrideNote: "",
      overrideStatus: "",
      overrideSetBy: "",
      overrideSetAt: null,
      paymentDateSource: "",
    };
  }
  const fnFb =
    exp.field_notes &&
    typeof exp.field_notes === "object" &&
    exp.field_notes._paymentTiming &&
    typeof exp.field_notes._paymentTiming === "object"
      ? exp.field_notes._paymentTiming
      : null;
  const cnFb =
    exp.cell_notes &&
    typeof exp.cell_notes === "object" &&
    exp.cell_notes._paymentTiming &&
    typeof exp.cell_notes._paymentTiming === "object"
      ? exp.cell_notes._paymentTiming
      : null;
  const fb = fnFb || cnFb || {};

  return {
    termsDueDate: safeStr(exp.terms_due_date || fb.termsDueDate || fb.terms_due_date),
    termsDaysToPay: parseIntOrNull(
      exp.terms_days_to_pay !== undefined && exp.terms_days_to_pay !== null
        ? exp.terms_days_to_pay
        : fb.termsDaysToPay ?? fb.terms_days_to_pay
    ),
    overridePaymentDate: safeStr(
      exp.override_payment_date || fb.overridePaymentDate || fb.override_payment_date
    ),
    overrideNote: safeStr(exp.override_note || fb.overrideNote || fb.override_note),
    overrideStatus: normalizeOverrideStatus(
      exp.override_status || fb.overrideStatus || fb.override_status
    ),
    overrideSetBy: safeStr(exp.override_set_by || fb.overrideSetBy || fb.override_set_by),
    overrideSetAt: exp.override_set_at || fb.overrideSetAt || fb.override_set_at || null,
    paymentDateSource: normalizeSource(
      exp.payment_date_source || fb.paymentDateSource || fb.payment_date_source
    ),
  };
}

export function buildJobExpenseTimingPatch(
  meta = {},
  { typedReady = false, existingFieldNotes = null } = {}
) {
  const clean = {
    terms_due_date: safeStr(meta.termsDueDate ?? meta.terms_due_date),
    terms_days_to_pay: parseIntOrNull(meta.termsDaysToPay ?? meta.terms_days_to_pay),
    override_payment_date: safeStr(meta.overridePaymentDate ?? meta.override_payment_date),
    override_note: safeStr(meta.overrideNote ?? meta.override_note).slice(0, 240),
    override_status: normalizeOverrideStatus(meta.overrideStatus ?? meta.override_status),
    override_set_by: safeStr(meta.overrideSetBy ?? meta.override_set_by).slice(0, 120),
    override_set_at: meta.overrideSetAt ?? meta.override_set_at ?? null,
    payment_date_source: normalizeSource(meta.paymentDateSource ?? meta.payment_date_source),
  };
  if (typedReady) return clean;

  const nextFieldNotes =
    existingFieldNotes && typeof existingFieldNotes === "object"
      ? { ...existingFieldNotes }
      : {};
  nextFieldNotes._paymentTiming = {
    termsDueDate: clean.terms_due_date,
    termsDaysToPay: clean.terms_days_to_pay,
    overridePaymentDate: clean.override_payment_date,
    overrideNote: clean.override_note,
    overrideStatus: clean.override_status,
    overrideSetBy: clean.override_set_by,
    overrideSetAt: clean.override_set_at,
    paymentDateSource: clean.payment_date_source,
  };
  return { field_notes: nextFieldNotes };
}

/**
 * Extracts normalized YYYY-MM-DD original scheduled received date from a
 * `pulse_job_expenses` record (preferring typed Migration 0094 column
 * `original_received_date`, falling back to `field_notes._receiveTiming.originalReceivedDate`).
 */
export function extractJobExpenseOriginalReceivedDate(exp) {
  if (!exp || typeof exp !== "object") return "";
  const raw =
    exp.original_received_date ||
    exp.originalReceivedDate ||
    exp.field_notes?._receiveTiming?.originalReceivedDate ||
    exp.field_notes?._receiveTiming?.original_received_date ||
    exp.cell_notes?._receiveTiming?.originalReceivedDate ||
    exp.cell_notes?._receiveTiming?.original_received_date ||
    "";
  return normalizePaymentDateYmd(raw);
}

/**
 * Builds a pre-migration-safe DB patch for `pulse_job_expenses.original_received_date`
 * (typed column when Migration 0094 is live, `field_notes._receiveTiming` fallback otherwise).
 */
export function buildJobExpenseOriginalReceivedPatch(
  originalRecDateYmd = "",
  { typedReady = false, existingFieldNotes = null } = {}
) {
  const clean = normalizePaymentDateYmd(originalRecDateYmd);
  if (typedReady) {
    const out = { original_received_date: clean };
    if (
      !clean &&
      existingFieldNotes &&
      typeof existingFieldNotes === "object" &&
      existingFieldNotes._receiveTiming !== undefined
    ) {
      const nextFieldNotes = { ...existingFieldNotes };
      delete nextFieldNotes._receiveTiming;
      out.field_notes = nextFieldNotes;
    }
    return out;
  }

  const nextFieldNotes =
    existingFieldNotes && typeof existingFieldNotes === "object"
      ? { ...existingFieldNotes }
      : {};
  if (clean) {
    nextFieldNotes._receiveTiming = { originalReceivedDate: clean };
  } else {
    delete nextFieldNotes._receiveTiming;
  }
  return { field_notes: nextFieldNotes };
}

export function getFallbackContractorEntryOverridesMap(tki) {
  const raw = tki?.key_info_extra?.contractorEntryTimingOverrides;
  const out = Object.create(null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!k || PROTOTYPE_KEYS.has(k) || !v || typeof v !== "object") continue;
    out[k] = {
      termsDueDate: safeStr(v.termsDueDate || v.terms_due_date),
      overridePaymentDate: safeStr(v.overridePaymentDate || v.override_payment_date),
      overrideNote: safeStr(v.overrideNote || v.override_note).slice(0, 240),
      overrideStatus: normalizeOverrideStatus(v.overrideStatus || v.override_status),
      overrideSetBy: safeStr(v.overrideSetBy || v.override_set_by).slice(0, 120),
      overrideSetAt: v.overrideSetAt || v.override_set_at || null,
      paymentDateSource: normalizeSource(v.paymentDateSource || v.payment_date_source),
    };
  }
  return out;
}

export function extractContractorEntryTimingMeta(entry, fallbackMap = null) {
  if (!entry || typeof entry !== "object") {
    return {
      termsDueDate: "",
      overridePaymentDate: "",
      overrideNote: "",
      overrideStatus: "",
      overrideSetBy: "",
      overrideSetAt: null,
      paymentDateSource: "",
    };
  }
  const idKey = safeStr(entry.id || entry.contractorEntryId);
  const fb =
    fallbackMap && idKey && !PROTOTYPE_KEYS.has(idKey) && Object.prototype.hasOwnProperty.call(fallbackMap, idKey)
      ? fallbackMap[idKey]
      : null;

  const hasTyped = Boolean(
    safeStr(entry.override_payment_date || entry.overridePaymentDate) ||
    safeStr(entry.payment_date_source || entry.paymentDateSource) ||
    safeStr(entry.terms_due_date || entry.termsDueDate)
  );
  if (hasTyped) {
    return {
      termsDueDate: safeStr(entry.terms_due_date || entry.termsDueDate),
      overridePaymentDate: safeStr(entry.override_payment_date || entry.overridePaymentDate),
      overrideNote: safeStr(entry.override_note || entry.overrideNote).slice(0, 240),
      overrideStatus: normalizeOverrideStatus(entry.override_status || entry.overrideStatus),
      overrideSetBy: safeStr(entry.override_set_by || entry.overrideSetBy).slice(0, 120),
      overrideSetAt: entry.override_set_at || entry.overrideSetAt || null,
      paymentDateSource: normalizeSource(entry.payment_date_source || entry.paymentDateSource),
    };
  }
  if (fb) return fb;
  return {
    termsDueDate: "",
    overridePaymentDate: "",
    overrideNote: "",
    overrideStatus: "",
    overrideSetBy: "",
    overrideSetAt: null,
    paymentDateSource: "",
  };
}

export function buildContractorEntryTimingPatch(meta = {}, { typedReady = false } = {}) {
  const clean = {
    terms_due_date: safeStr(meta.termsDueDate ?? meta.terms_due_date),
    override_payment_date: safeStr(meta.overridePaymentDate ?? meta.override_payment_date),
    override_note: safeStr(meta.overrideNote ?? meta.override_note).slice(0, 240),
    override_status: normalizeOverrideStatus(meta.overrideStatus ?? meta.override_status),
    override_set_by: safeStr(meta.overrideSetBy ?? meta.override_set_by).slice(0, 120),
    override_set_at: meta.overrideSetAt ?? meta.override_set_at ?? null,
    payment_date_source: normalizeSource(meta.paymentDateSource ?? meta.payment_date_source),
  };
  return typedReady ? clean : {};
}

export function getFallbackDirectCostOverridesMap(tki) {
  const raw = tki?.key_info_extra?.directCostPaymentOverrides;
  const out = Object.create(null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!k || PROTOTYPE_KEYS.has(k) || !v || typeof v !== "object") continue;
    out[k] = {
      overridePaymentDate: safeStr(v.overridePaymentDate || v.override_payment_date),
      overrideNote: safeStr(v.overrideNote || v.override_note).slice(0, 240),
      overrideStatus: normalizeOverrideStatus(v.overrideStatus || v.override_status),
      overrideSetBy: safeStr(v.overrideSetBy || v.override_set_by).slice(0, 120),
      overrideSetAt: v.overrideSetAt || v.override_set_at || null,
    };
  }
  return out;
}

export function extractAccountingDirectCostOverrideMeta(rec, fallbackMap = null) {
  if (!rec || typeof rec !== "object") {
    return {
      overridePaymentDate: "",
      overrideNote: "",
      overrideStatus: "",
      overrideSetBy: "",
      overrideSetAt: null,
    };
  }
  const idKey = safeStr(rec.id || rec.accountingDirectCostId);
  const fb =
    fallbackMap && idKey && !PROTOTYPE_KEYS.has(idKey) && Object.prototype.hasOwnProperty.call(fallbackMap, idKey)
      ? fallbackMap[idKey]
      : null;

  const hasTypedOverride = Boolean(safeStr(rec.override_payment_date || rec.overridePaymentDate));
  if (hasTypedOverride) {
    return {
      overridePaymentDate: safeStr(rec.override_payment_date || rec.overridePaymentDate),
      overrideNote: safeStr(rec.override_note || rec.overrideNote).slice(0, 240),
      overrideStatus: normalizeOverrideStatus(rec.override_status || rec.overrideStatus),
      overrideSetBy: safeStr(rec.override_set_by || rec.overrideSetBy).slice(0, 120),
      overrideSetAt: rec.override_set_at || rec.overrideSetAt || null,
    };
  }
  if (fb) return fb;
  return {
    overridePaymentDate: "",
    overrideNote: "",
    overrideStatus: normalizeOverrideStatus(rec.override_status || rec.overrideStatus),
    overrideSetBy: safeStr(rec.override_set_by || rec.overrideSetBy).slice(0, 120),
    overrideSetAt: rec.override_set_at || rec.overrideSetAt || null,
  };
}

export function getFallbackDirectCostOverheadAllocations(tki) {
  const raw = tki?.key_info_extra?.directCostOverheadAllocations;
  return Array.isArray(raw) ? raw : [];
}

/**
 * Normalizes an arbitrary line-ID input into a deduplicated, bounded string[].
 */
export function normalizeDirectCostLineIds(raw) {
  let list = raw;
  if (typeof list === "string") {
    const trimmed = list.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        list = Array.isArray(parsed) ? parsed : [];
      } catch {
        list = [];
      }
    } else {
      list = [trimmed];
    }
  }
  if (!Array.isArray(list) || list.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const s = String(item ?? "").trim().slice(0, MAX_LINE_ID_LEN);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= MAX_LINE_IDS) break;
  }
  return out;
}

export function extractDirectCostLineIds(row) {
  if (!row || typeof row !== "object") return [];
  const typed = normalizeDirectCostLineIds(row.accounting_line_ids ?? row.lineIds);
  if (typed.length > 0) return typed;
  const fnFallback =
    row.field_notes &&
    typeof row.field_notes === "object" &&
    row.field_notes._lineAllocations &&
    typeof row.field_notes._lineAllocations === "object"
      ? row.field_notes._lineAllocations.lineIds
      : null;
  const fromFn = normalizeDirectCostLineIds(fnFallback);
  if (fromFn.length > 0) return fromFn;
  const cnFallback =
    row.cell_notes &&
    typeof row.cell_notes === "object" &&
    row.cell_notes._lineAllocations &&
    typeof row.cell_notes._lineAllocations === "object"
      ? row.cell_notes._lineAllocations.lineIds
      : null;
  return normalizeDirectCostLineIds(cnFallback);
}

export function applyDirectCostLineIdsToMemory(row, lineIds = []) {
  if (!row || typeof row !== "object") return [];
  const clean = normalizeDirectCostLineIds(lineIds);
  row.accounting_line_ids = clean;
  const baseFn =
    row.field_notes && typeof row.field_notes === "object" ? { ...row.field_notes } : {};
  if (clean.length > 0) {
    baseFn._lineAllocations = { lineIds: clean };
  } else if (Object.prototype.hasOwnProperty.call(baseFn, "_lineAllocations")) {
    delete baseFn._lineAllocations;
  }
  row.field_notes = baseFn;
  return clean;
}

export function buildDirectCostLineIdsDbPatch(
  row,
  { typedReady = false, existingFieldNotes = null } = {}
) {
  const clean = extractDirectCostLineIds(row);
  const srcNotes =
    existingFieldNotes && typeof existingFieldNotes === "object"
      ? existingFieldNotes
      : row?.field_notes && typeof row.field_notes === "object"
        ? row.field_notes
        : {};
  const nextFieldNotes = { ...srcNotes };

  if (typedReady) {
    if (Object.prototype.hasOwnProperty.call(nextFieldNotes, "_lineAllocations")) {
      delete nextFieldNotes._lineAllocations;
      return {
        accounting_line_ids: clean,
        field_notes: nextFieldNotes,
      };
    }
    return {
      accounting_line_ids: clean,
    };
  }

  if (clean.length > 0) {
    nextFieldNotes._lineAllocations = { lineIds: clean };
    return { field_notes: nextFieldNotes };
  }
  if (Object.prototype.hasOwnProperty.call(nextFieldNotes, "_lineAllocations")) {
    delete nextFieldNotes._lineAllocations;
    return { field_notes: nextFieldNotes };
  }
  return {};
}

/**
 * Computes remaining unallocated net balance and unallocated line IDs for a
 * partially-allocated accounting direct-cost bill across Confirmed job expense
 * slots, Outgoings contractor entries, and overhead allocation legs.
 *
 * @param {number | string | null | undefined} acctNetAmountGbp
 * @param {import("../types/pulse-domain.js").DirectCostSlotPlacement[]} [allPlacements]
 * @param {any[]} [billLines]
 */
export function computeUnallocatedDirectCostRemainder(
  acctNetAmountGbp,
  allPlacements = [],
  billLines = []
) {
  const total = Math.round(parseMoneyVal_(acctNetAmountGbp) * 100) / 100;
  const placedSum =
    Math.round(
      (Array.isArray(allPlacements) ? allPlacements : []).reduce(
        (s, p) =>
          s +
          parseMoneyVal_(
            p?.slotRow?.amount ??
              p?.slot?.amount ??
              p?.amount ??
              p?.allocatedNetAmount ??
              /** @type {any} */ (p)?.net_amount ??
              0
          ),
        0
      ) * 100
    ) / 100;

  const sameSign = total === 0 || placedSum === 0 || Math.sign(total) === Math.sign(placedSum);
  const absRemaining = Math.abs(total) - Math.abs(placedSum);
  const hasRemainder = sameSign && Math.abs(total) > 0.02 && absRemaining > 0.02;
  const remainingAmount = hasRemainder ? Math.round((total - placedSum) * 100) / 100 : 0;

  const usedLineIds = new Set();
  for (const p of Array.isArray(allPlacements) ? allPlacements : []) {
    for (const lid of extractDirectCostLineIds(p?.slotRow || p?.slot || p)) {
      usedLineIds.add(lid);
    }
  }
  const parsedLines = Array.isArray(billLines) ? billLines : [];
  const unallocatedLineIds = hasRemainder
    ? parsedLines
        .map((li) => String(li?.lineId || li?.LineItemID || li?.lineItemId || li?.Id || li?.id || "").trim())
        .filter((lid) => lid && !usedLineIds.has(lid))
    : [];

  return { hasRemainder, placedSum, remainingAmount, unallocatedLineIds };
}

/**
 * Resolves partial assignment write amount & line IDs for a direct-cost bill
 * that already has placements on other jobs, contractors, or overheads.
 *
 * @param {object} params
 * @param {any} params.authItem
 * @param {any} params.reqItem
 * @param {import("../types/pulse-domain.js").DirectCostSlotPlacement[]} params.allPlacements
 */
export function resolvePartialDirectCostAssignmentWrite({ authItem, reqItem, allPlacements }) {
  const billLines =
    Array.isArray(authItem?.billLines) && authItem.billLines.length > 0
      ? authItem.billLines
      : Array.isArray(authItem?.rawLineItems)
        ? authItem.rawLineItems
        : [];
  const rem = computeUnallocatedDirectCostRemainder(authItem?.amount, allPlacements, billLines);
  if (!rem.hasRemainder) return { allowed: false, rem };

  const reqAmtRaw =
    typeof reqItem === "object" && reqItem?.amount !== undefined
      ? parseMoneyVal_(reqItem.amount)
      : NaN;
  const useReqAmt =
    Number.isFinite(reqAmtRaw) &&
    Math.abs(reqAmtRaw) > 0.005 &&
    Math.sign(reqAmtRaw) === Math.sign(rem.remainingAmount) &&
    Math.abs(reqAmtRaw) <= Math.abs(rem.remainingAmount) + 0.02;

  const amount = useReqAmt ? Math.round(reqAmtRaw * 100) / 100 : rem.remainingAmount;
  const reqLineIds =
    typeof reqItem === "object"
      ? normalizeDirectCostLineIds(reqItem?.lineIds || reqItem?.accountingLineIds)
      : [];
  const lineIds = reqLineIds.length > 0 ? reqLineIds : rem.unallocatedLineIds;

  return {
    allowed: true,
    rem,
    amount,
    lineIds,
  };
}

/**
 * Preserves Migration 0073 metadata (`terms_due_date`, `override_*`,
 * `payment_date_source`, `accounting_line_ids`, `commitment_id`) on
 * `pulse_contractor_entries` rows rebuilt from `OutgNotes` cell-note edits.
 *
 * @param {{ supabase: any, clientId: string, entriesToInsert: any[] }} params
 */
export async function preserveContractorEntriesPhase1Meta({
  supabase,
  clientId,
  entriesToInsert,
}) {
  if (!supabase || !clientId || !Array.isArray(entriesToInsert) || entriesToInsert.length === 0) {
    return entriesToInsert;
  }

  const status = await checkApPhase1SchemaStatus({ supabase });
  if (
    !status.contractorEntriesTimingReady &&
    !status.contractorEntriesLineAllocReady &&
    !status.contractorEntriesCommitmentReady
  ) {
    return entriesToInsert;
  }

  const outgIds = [
    ...new Set(
      entriesToInsert
        .filter((e) => e && e.outgoing_item_id && String(e.external_app_id || "").trim())
        .map((e) => String(e.outgoing_item_id))
    ),
  ];

  const exactByKey = new Map();
  const fallbackByExt = new Map();

  if (outgIds.length > 0) {
    const extraCols = [];
    if (status.contractorEntriesTimingReady) {
      extraCols.push(
        "terms_due_date",
        "override_payment_date",
        "override_note",
        "override_status",
        "override_set_by",
        "override_set_at",
        "payment_date_source"
      );
    }
    if (status.contractorEntriesLineAllocReady) extraCols.push("accounting_line_ids");
    if (status.contractorEntriesCommitmentReady) extraCols.push("commitment_id");

    const { data: existingRows, error } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_contractor_entries")
        .select(["id", "outgoing_item_id", "period_ym", "external_app_id", "payment_date", ...extraCols].join(", "))
        .eq("client_id", clientId)
        .in("outgoing_item_id", outgIds)
        .order("id", { ascending: true })
        .range(from, to)
    );
    if (!error && Array.isArray(existingRows) && existingRows.length > 0) {
      for (const r of existingRows) {
        const extLower = String(r.external_app_id || "").trim().toLowerCase();
        if (!extLower) continue;
        const outgId = String(r.outgoing_item_id || "");
        const ym = String(r.period_ym || "").trim();
        const exactKey = `${outgId}::${ym}::${extLower}`;
        if (!exactByKey.has(exactKey)) exactByKey.set(exactKey, r);
        const fbKey = `${outgId}::*::${extLower}`;
        if (!fallbackByExt.has(fbKey)) fallbackByExt.set(fbKey, r);
      }

      for (const ent of entriesToInsert) {
        if (!ent || !ent.outgoing_item_id) continue;
        const extLower = String(ent.external_app_id || "").trim().toLowerCase();
        if (!extLower) continue;
        const outgId = String(ent.outgoing_item_id);
        const ym = String(ent.period_ym || "").trim();
        const prev = exactByKey.get(`${outgId}::${ym}::${extLower}`) || fallbackByExt.get(`${outgId}::*::${extLower}`);
        if (!prev) continue;

        if (status.contractorEntriesTimingReady) {
          if (!safeStr(ent.terms_due_date) && safeStr(prev.terms_due_date)) {
            ent.terms_due_date = prev.terms_due_date;
          }
          const prevPayYmd = normalizePaymentDateYmd(prev.payment_date);
          const nextPayYmd = normalizePaymentDateYmd(ent.payment_date);
          if (prevPayYmd && nextPayYmd && prevPayYmd === nextPayYmd) {
            if (!safeStr(ent.override_payment_date) && safeStr(prev.override_payment_date)) {
              ent.override_payment_date = prev.override_payment_date;
              ent.override_note = safeStr(prev.override_note);
              ent.override_status = safeStr(prev.override_status);
              ent.override_set_by = safeStr(prev.override_set_by);
              ent.override_set_at = prev.override_set_at || null;
            }
            if (!safeStr(ent.payment_date_source) && safeStr(prev.payment_date_source)) {
              ent.payment_date_source = prev.payment_date_source;
            }
          }
        }
        if (status.contractorEntriesLineAllocReady) {
          const prevLines = normalizeDirectCostLineIds(prev.accounting_line_ids);
          if (normalizeDirectCostLineIds(ent.accounting_line_ids).length === 0 && prevLines.length > 0) {
            ent.accounting_line_ids = prevLines;
          }
        }
        if (status.contractorEntriesCommitmentReady && !ent.commitment_id && prev.commitment_id) {
          ent.commitment_id = prev.commitment_id;
        }
      }
    }
  }

  // Uniform key normalization across EVERY row so PostgREST multi-row insert never fills omitted NOT NULL cols with NULL
  for (const ent of entriesToInsert) {
    if (!ent || typeof ent !== "object") continue;
    if (status.contractorEntriesTimingReady) {
      ent.terms_due_date = safeStr(ent.terms_due_date);
      ent.override_payment_date = safeStr(ent.override_payment_date);
      ent.override_note = safeStr(ent.override_note).slice(0, 240);
      ent.override_status = normalizeOverrideStatus(ent.override_status);
      ent.override_set_by = safeStr(ent.override_set_by).slice(0, 120);
      ent.override_set_at = ent.override_set_at ?? null;
      ent.payment_date_source = normalizeSource(ent.payment_date_source);
    }
    if (status.contractorEntriesLineAllocReady) {
      ent.accounting_line_ids = normalizeDirectCostLineIds(ent.accounting_line_ids);
    }
    if (status.contractorEntriesCommitmentReady) {
      ent.commitment_id = ent.commitment_id || null;
    }
  }

  return entriesToInsert;
}
