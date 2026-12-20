/**
 * ============================================================================
 * PHASE 12 STAGE 2 SCHEMA STATUS & TYPED METADATA HELPERS
 * ============================================================================
 * Caches read-only column probes for Migration 0063:
 *   - `accounting_invoices.credit_note_meta`
 *   - `pulse_year0_lines.breakdown_label`, `breakdown_months`, `breakdown_total`
 *   - `pulse_employees.metadata`
 *   - `pulse_outgoing_items.metadata`
 *   - `pulse_budget_items.metadata`
 *   - `pulse_metric_series` (`statement_scope` widened with 'outgoings' & 'salaries')
 *
 * Pre-migration safe: degrades gracefully to legacy `raw_row` / `raw_scalars`
 * until Migration 0063 is applied in Supabase SQL Editor.
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/phase12SchemaStatus.js must never be imported in client-side browser code.");
}

const SCHEMA_STATUS_TTL_MS = 60_000;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

let _schemaCache = { value: null, expiresAt: 0 };

export function resetPhase12Stage2SchemaStatusCache() {
  _schemaCache = { value: null, expiresAt: 0 };
}

function isMissingColumnError_(err) {
  if (!err) return false;
  const code = String(err.code || "").toUpperCase();
  const msg = String(err.message || "").toLowerCase();
  return (
    code === "42703" ||
    code === "PGRST204" ||
    (msg.includes("column") && (msg.includes("does not exist") || msg.includes("schema cache")))
  );
}

/**
 * Probes whether Migration 0063 columns are installed in Supabase.
 * Gates `'outgoings'` / `'salaries'` metric_series persistence on `schemaReady`
 * because Postgres `SELECT` cannot test a `CHECK` constraint pre-insert.
 */
export async function checkPhase12Stage2SchemaStatus({ supabase = null, bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache && !supabase && _schemaCache.value && _schemaCache.expiresAt > now) {
    return _schemaCache.value;
  }

  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) {
    return {
      configured: false,
      schemaReady: false,
      creditNoteMetaReady: false,
      year0BreakdownReady: false,
      employeesMetadataReady: false,
      outgoingItemsMetadataReady: false,
      budgetItemsMetadataReady: false,
      metricSeriesOutgoingsSalariesReady: false,
    };
  }

  const probeCol = async (table, col) => {
    try {
      const { error } = await sb.from(table).select(col).limit(1);
      if (!error) return true;
      if (isMissingColumnError_(error)) return false;
      return false;
    } catch {
      return false;
    }
  };

  const [
    creditNoteMetaReady,
    year0BreakdownReady,
    employeesMetadataReady,
    outgoingItemsMetadataReady,
    budgetItemsMetadataReady,
  ] = await Promise.all([
    probeCol("accounting_invoices", "credit_note_meta"),
    probeCol("pulse_year0_lines", "breakdown_months"),
    probeCol("pulse_employees", "metadata"),
    probeCol("pulse_outgoing_items", "metadata"),
    probeCol("pulse_budget_items", "metadata"),
  ]);

  const schemaReady =
    creditNoteMetaReady &&
    year0BreakdownReady &&
    employeesMetadataReady &&
    outgoingItemsMetadataReady &&
    budgetItemsMetadataReady;

  const status = {
    configured: true,
    schemaReady,
    creditNoteMetaReady,
    year0BreakdownReady,
    employeesMetadataReady,
    outgoingItemsMetadataReady,
    budgetItemsMetadataReady,
    metricSeriesOutgoingsSalariesReady: schemaReady,
  };

  if (!supabase) {
    _schemaCache = { value: status, expiresAt: now + SCHEMA_STATUS_TTL_MS };
  }
  return status;
}

/**
 * Safely parses a JSON object cell or object value (strips leading Sheet apostrophe).
 */
export function parseJsonObjectCell_(raw) {
  if (!raw) return null;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw;
  }
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/^'+/, "").trim();
  if (!cleaned.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(cleaned);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Extracts credit note metadata preferring typed `credit_note_meta` over `raw_row[19]`.
 */
export function extractCreditNoteMetaFromInvoiceRow(row) {
  if (!row || typeof row !== "object") return null;
  const typed = parseJsonObjectCell_(row.credit_note_meta);
  if (typed) return typed;
  if (Array.isArray(row.raw_row) && row.raw_row.length > 19) {
    return parseJsonObjectCell_(row.raw_row[19]);
  }
  return null;
}

function parseFiniteNumOrNull_(v) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const cleaned = String(v).replace(/[£$€,\s]/g, "").trim();
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/**
 * Extracts Year 0 breakdown fields (`cols 55..68`) preferring typed `breakdown_*`
 * columns over positional `raw_row[55..68]`.
 */
export function extractYear0BreakdownFromRow(row) {
  if (!row || typeof row !== "object") {
    return { label: "", months12: new Array(12).fill(""), total: null, hasBreakdown: false };
  }
  const rawArr = Array.isArray(row.raw_row) ? row.raw_row : [];
  const typedLabel = typeof row.breakdown_label === "string" ? row.breakdown_label.trim() : "";
  const typedMonths = Array.isArray(row.breakdown_months) && row.breakdown_months.length > 0 ? row.breakdown_months : null;
  const typedTotal = parseFiniteNumOrNull_(row.breakdown_total);
  const hasTyped = Boolean(typedLabel) || Boolean(typedMonths) || typedTotal !== null;

  const rawLabel = rawArr.length > 55 ? String(rawArr[55] ?? "").trim() : "";
  const label = typedLabel || (hasTyped && Object.prototype.hasOwnProperty.call(row, "breakdown_label") ? "" : rawLabel);

  const months12 = Array.from({ length: 12 }, (_, m) => {
    if (typedMonths) {
      return typedMonths[m] !== undefined && typedMonths[m] !== null ? typedMonths[m] : "";
    }
    return rawArr.length > 56 + m && rawArr[56 + m] !== undefined && rawArr[56 + m] !== null ? rawArr[56 + m] : "";
  });

  const rawTotal = rawArr.length > 68 ? parseFiniteNumOrNull_(rawArr[68]) : null;
  const total = typedTotal !== null ? typedTotal : rawTotal;
  const hasAnyMonth = months12.some((v) => v !== "" && v !== null && v !== undefined);
  return {
    label,
    months12,
    total,
    hasBreakdown: hasTyped || Boolean(rawLabel) || hasAnyMonth || rawTotal !== null,
  };
}

/**
 * Reads an underscore-prefixed metadata field preferring `record.metadata[key]`
 * over `record.raw_scalars[key]`.
 */
export function readEntityMetaField(record, key) {
  if (!record || typeof record !== "object" || !key || PROTOTYPE_KEYS.has(key)) return undefined;
  const meta = record.metadata;
  if (meta && typeof meta === "object" && !Array.isArray(meta) && Object.prototype.hasOwnProperty.call(meta, key) && meta[key] !== undefined) {
    return meta[key];
  }
  const rs = record.raw_scalars;
  if (rs && typeof rs === "object" && !Array.isArray(rs) && Object.prototype.hasOwnProperty.call(rs, key) && rs[key] !== undefined) {
    return rs[key];
  }
  return undefined;
}

/**
 * Extracts all `_`-prefixed keys from `raw_scalars` merged underneath existing `metadata`.
 */
export function extractUnderscoreMetadataFromRawScalars(rawScalars = {}, existingMetadata = {}) {
  const out = {};
  if (rawScalars && typeof rawScalars === "object" && !Array.isArray(rawScalars)) {
    for (const [k, v] of Object.entries(rawScalars)) {
      if (PROTOTYPE_KEYS.has(k) || !k.startsWith("_")) continue;
      out[k] = v;
    }
  }
  if (existingMetadata && typeof existingMetadata === "object" && !Array.isArray(existingMetadata)) {
    for (const [k, v] of Object.entries(existingMetadata)) {
      if (PROTOTYPE_KEYS.has(k)) continue;
      out[k] = v;
    }
  }
  return out;
}

/**
 * Updates/deletes a metadata key on cloned `raw_scalars` (compat mirror) and
 * optionally on cloned `metadata` (when 0063 column is installed).
 */
export function mirrorEntityMetaField(record, key, value, { writeMetadata = true } = {}) {
  if (!key || PROTOTYPE_KEYS.has(key)) return record;
  const nextRaw = record?.raw_scalars && typeof record.raw_scalars === "object" && !Array.isArray(record.raw_scalars)
    ? { ...record.raw_scalars }
    : {};
  const nextMeta = record?.metadata && typeof record.metadata === "object" && !Array.isArray(record.metadata)
    ? { ...record.metadata }
    : {};

  if (value === undefined || value === null) {
    delete nextRaw[key];
    delete nextMeta[key];
  } else {
    nextRaw[key] = value;
    nextMeta[key] = value;
  }

  if (record && typeof record === "object") {
    record.raw_scalars = nextRaw;
    if (writeMetadata) record.metadata = nextMeta;
  }
  return { raw_scalars: nextRaw, ...(writeMetadata ? { metadata: nextMeta } : {}) };
}
