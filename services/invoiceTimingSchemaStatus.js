/**
 * ============================================================================
 * INVOICE PAYMENT DATE TIMING SCHEMA STATUS & PRE-MIGRATION FALLBACK HELPERS
 * ============================================================================
 * Probes Migration 0068 columns lazily with a 60s cache TTL:
 *   - `tenant_key_info.expected_payment_date_mode`
 *   - `pulse_job_invoices.override_payment_date` (+ companion timing cols)
 *   - `accounting_invoices.override_payment_date` (+ companion override cols)
 *
 * Pre-migration safe:
 *   - Job invoice timing metadata falls back to `field_notes._paymentTiming`
 *     (or `cell_notes._paymentTiming`) without polluting visible sheet cell notes.
 *   - Unassigned `accounting_invoices` overrides fall back to
 *     `tenant_key_info.key_info_extra.invoicePaymentOverrides[acctId]`.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { normalizePaymentDateYmd } from "../utils/invoicePaymentDateEngine.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/invoiceTimingSchemaStatus.js must never be imported in browser code."
  );
}

const SCHEMA_STATUS_TTL_MS = 60_000;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const JOB_INVOICE_TIMING_SELECT_COLS = [
  "terms_due_date",
  "terms_days_to_pay",
  "predicted_payment_date",
  "predicted_days_to_pay",
  "override_payment_date",
  "override_note",
  "override_status",
  "override_set_by",
  "override_set_at",
  "payment_date_source",
];

export const ACCT_INVOICE_OVERRIDE_SELECT_COLS = [
  "override_payment_date",
  "override_note",
  "override_status",
  "override_set_by",
  "override_set_at",
];

let _schemaCache = { value: null, expiresAt: 0 };

export function resetInvoiceTimingSchemaStatusCache() {
  _schemaCache = { value: null, expiresAt: 0 };
}

export function isMissingInvoiceTimingColumnError(err) {
  if (!err) return false;
  const code = String(err.code || "").toUpperCase();
  const msg = String(err.message || "").toLowerCase();
  return (
    code === "42703" ||
    code === "PGRST204" ||
    (msg.includes("column") && (msg.includes("does not exist") || msg.includes("schema cache")))
  );
}

export async function checkInvoiceTimingSchemaStatus({ supabase = null, bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache && !supabase && _schemaCache.value && _schemaCache.expiresAt > now) {
    return _schemaCache.value;
  }

  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) {
    return {
      configured: false,
      schemaReady: false,
      tenantKeyInfoModeReady: false,
      jobInvoicesTimingReady: false,
      accountingInvoicesTimingReady: false,
    };
  }

  const probeCol = async (table, col) => {
    try {
      const { error } = await sb.from(table).select(col).limit(1);
      if (!error) return true;
      if (isMissingInvoiceTimingColumnError(error)) return false;
      return false;
    } catch {
      return false;
    }
  };

  const [tenantKeyInfoModeReady, jobInvoicesTimingReady, accountingInvoicesTimingReady, jobInvoicesOriginalSendReady] =
    await Promise.all([
      probeCol("tenant_key_info", "expected_payment_date_mode"),
      probeCol("pulse_job_invoices", "override_payment_date"),
      probeCol("accounting_invoices", "override_payment_date"),
      probeCol("pulse_job_invoices", "original_send_date"),
    ]);

  const status = {
    configured: true,
    schemaReady:
      tenantKeyInfoModeReady && jobInvoicesTimingReady && accountingInvoicesTimingReady,
    tenantKeyInfoModeReady,
    jobInvoicesTimingReady,
    accountingInvoicesTimingReady,
    jobInvoicesOriginalSendReady,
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
    s === "predicted" ||
    s === "override" ||
    s === "lapsed_override_rolled" ||
    s === "rolled" ||
    s === "actual"
  ) {
    return s;
  }
  return "";
}

/**
 * Extracts normalized camelCase timing metadata from a `pulse_job_invoices` row,
 * preferring typed Migration 0068 columns and falling back to
 * `field_notes._paymentTiming` / `cell_notes._paymentTiming`.
 */
export function extractJobInvoiceTimingMeta(inv) {
  if (!inv || typeof inv !== "object") {
    return {
      termsDueDate: "",
      termsDaysToPay: null,
      predictedPaymentDate: "",
      predictedDaysToPay: null,
      overridePaymentDate: "",
      overrideNote: "",
      overrideStatus: "",
      overrideSetBy: "",
      overrideSetAt: null,
      paymentDateSource: "",
    };
  }

  const fnFallback =
    inv.field_notes &&
    typeof inv.field_notes === "object" &&
    inv.field_notes._paymentTiming &&
    typeof inv.field_notes._paymentTiming === "object"
      ? inv.field_notes._paymentTiming
      : null;
  const cnFallback =
    inv.cell_notes &&
    typeof inv.cell_notes === "object" &&
    inv.cell_notes._paymentTiming &&
    typeof inv.cell_notes._paymentTiming === "object"
      ? inv.cell_notes._paymentTiming
      : null;
  const fb = fnFallback || cnFallback || {};

  return {
    termsDueDate: safeStr(inv.terms_due_date || fb.termsDueDate || fb.terms_due_date),
    termsDaysToPay: parseIntOrNull(
      inv.terms_days_to_pay !== undefined && inv.terms_days_to_pay !== null
        ? inv.terms_days_to_pay
        : fb.termsDaysToPay ?? fb.terms_days_to_pay
    ),
    predictedPaymentDate: safeStr(
      inv.predicted_payment_date || fb.predictedPaymentDate || fb.predicted_payment_date
    ),
    predictedDaysToPay: parseIntOrNull(
      inv.predicted_days_to_pay !== undefined && inv.predicted_days_to_pay !== null
        ? inv.predicted_days_to_pay
        : fb.predictedDaysToPay ?? fb.predicted_days_to_pay
    ),
    overridePaymentDate: safeStr(
      inv.override_payment_date || fb.overridePaymentDate || fb.override_payment_date
    ),
    overrideNote: safeStr(inv.override_note || fb.overrideNote || fb.override_note),
    overrideStatus: normalizeOverrideStatus(
      inv.override_status || fb.overrideStatus || fb.override_status
    ),
    overrideSetBy: safeStr(inv.override_set_by || fb.overrideSetBy || fb.override_set_by),
    overrideSetAt: inv.override_set_at || fb.overrideSetAt || fb.override_set_at || null,
    paymentDateSource: normalizeSource(
      inv.payment_date_source || fb.paymentDateSource || fb.payment_date_source
    ),
  };
}

/**
 * Applies timing metadata to an in-memory `pulse_job_invoices` row (typed cols
 * when Migration 0068 is ready, and always mirroring compactly into
 * `field_notes._paymentTiming` when pre-migration).
 */
export function buildJobInvoiceTimingPatch(meta = {}, { typedReady = false, existingFieldNotes = null } = {}) {
  const clean = {
    terms_due_date: safeStr(meta.termsDueDate ?? meta.terms_due_date),
    terms_days_to_pay: parseIntOrNull(meta.termsDaysToPay ?? meta.terms_days_to_pay),
    predicted_payment_date: safeStr(meta.predictedPaymentDate ?? meta.predicted_payment_date),
    predicted_days_to_pay: parseIntOrNull(meta.predictedDaysToPay ?? meta.predicted_days_to_pay),
    override_payment_date: safeStr(meta.overridePaymentDate ?? meta.override_payment_date),
    override_note: safeStr(meta.overrideNote ?? meta.override_note).slice(0, 240),
    override_status: normalizeOverrideStatus(meta.overrideStatus ?? meta.override_status),
    override_set_by: safeStr(meta.overrideSetBy ?? meta.override_set_by).slice(0, 120),
    override_set_at: meta.overrideSetAt ?? meta.override_set_at ?? null,
    payment_date_source: normalizeSource(meta.paymentDateSource ?? meta.payment_date_source),
  };

  if (typedReady) {
    return clean;
  }

  const nextFieldNotes =
    existingFieldNotes && typeof existingFieldNotes === "object"
      ? { ...existingFieldNotes }
      : {};
  nextFieldNotes._paymentTiming = {
    termsDueDate: clean.terms_due_date,
    termsDaysToPay: clean.terms_days_to_pay,
    predictedPaymentDate: clean.predicted_payment_date,
    predictedDaysToPay: clean.predicted_days_to_pay,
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
 * Reads the pre-migration fallback map of `accounting_invoices` overrides from
 * `tenant_key_info.key_info_extra.invoicePaymentOverrides`.
 */
export function getFallbackAccountingOverridesMap(tki) {
  const raw = tki?.key_info_extra?.invoicePaymentOverrides;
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

/**
 * Extracts override metadata from an `accounting_invoices` record, preferring
 * typed Migration 0068 columns and falling back to `fallbackMap[rec.id]`.
 */
export function extractAccountingInvoiceOverrideMeta(rec, fallbackMap = null) {
  if (!rec || typeof rec !== "object") {
    return {
      overridePaymentDate: "",
      overrideNote: "",
      overrideStatus: "",
      overrideSetBy: "",
      overrideSetAt: null,
    };
  }
  const idKey = safeStr(rec.id || rec.accountingInvoiceId);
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

/**
 * Extracts normalized YYYY-MM-DD original scheduled send date from a
 * `pulse_job_invoices` record (preferring typed Migration 0094 column
 * `original_send_date`, falling back to `field_notes._sendTiming.originalSendDate`).
 */
export function extractJobInvoiceOriginalSendDate(inv) {
  if (!inv || typeof inv !== "object") return "";
  const raw =
    inv.original_send_date ||
    inv.originalSendDate ||
    inv.field_notes?._sendTiming?.originalSendDate ||
    inv.field_notes?._sendTiming?.original_send_date ||
    inv.cell_notes?._sendTiming?.originalSendDate ||
    inv.cell_notes?._sendTiming?.original_send_date ||
    "";
  return normalizePaymentDateYmd(raw);
}

/**
 * Builds a pre-migration-safe DB patch for `pulse_job_invoices.original_send_date`
 * (typed column when Migration 0094 is live, `field_notes._sendTiming` fallback otherwise).
 */
export function buildJobInvoiceOriginalSendPatch(
  originalSendDateYmd = "",
  { typedReady = false, existingFieldNotes = null } = {}
) {
  const clean = normalizePaymentDateYmd(originalSendDateYmd);
  if (typedReady) {
    const out = { original_send_date: clean };
    if (
      !clean &&
      existingFieldNotes &&
      typeof existingFieldNotes === "object" &&
      existingFieldNotes._sendTiming !== undefined
    ) {
      const nextFieldNotes = { ...existingFieldNotes };
      delete nextFieldNotes._sendTiming;
      out.field_notes = nextFieldNotes;
    }
    return out;
  }

  const nextFieldNotes =
    existingFieldNotes && typeof existingFieldNotes === "object"
      ? { ...existingFieldNotes }
      : {};
  if (clean) {
    nextFieldNotes._sendTiming = { originalSendDate: clean };
  } else {
    delete nextFieldNotes._sendTiming;
  }
  return { field_notes: nextFieldNotes };
}
