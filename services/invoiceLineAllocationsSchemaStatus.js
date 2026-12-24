/**
 * ============================================================================
 * INVOICE LINE ALLOCATIONS SCHEMA STATUS & PRE-MIGRATION FALLBACK HELPERS
 * ============================================================================
 * Probes Migration 0069 column lazily with a 60s cache TTL:
 *   - `pulse_job_invoices.accounting_line_ids` (JSONB array of stable line IDs)
 *
 * Pre-migration safe:
 *   - Falls back cleanly to `field_notes._lineAllocations = { lineIds: [...] }`
 *     (or `cell_notes._lineAllocations`) without polluting visible sheet notes.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/invoiceLineAllocationsSchemaStatus.js must never be imported in browser code."
  );
}

const SCHEMA_STATUS_TTL_MS = 60_000;
const MAX_LINE_IDS = 500;
const MAX_LINE_ID_LEN = 80;

let _schemaCache = { value: null, expiresAt: 0 };

export function resetInvoiceLineAllocationsSchemaStatusCache() {
  _schemaCache = { value: null, expiresAt: 0 };
}

export function isMissingLineAllocationsColumnError(err) {
  if (!err) return false;
  const code = String(err.code || "").toUpperCase();
  const msg = String(err.message || "").toLowerCase();
  return (
    code === "42703" ||
    code === "PGRST204" ||
    (msg.includes("accounting_line_ids") &&
      (msg.includes("does not exist") || msg.includes("schema cache") || msg.includes("column")))
  );
}

export async function checkInvoiceLineAllocationsSchemaStatus({
  supabase = null,
  bypassCache = false,
} = {}) {
  const now = Date.now();
  if (!bypassCache && !supabase && _schemaCache.value && _schemaCache.expiresAt > now) {
    return _schemaCache.value;
  }

  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) {
    return {
      configured: false,
      schemaReady: false,
      lineAllocationsReady: false,
    };
  }

  let lineAllocationsReady = false;
  try {
    const { error } = await sb.from("pulse_job_invoices").select("accounting_line_ids").limit(1);
    lineAllocationsReady = !error;
  } catch {
    lineAllocationsReady = false;
  }

  const status = {
    configured: true,
    schemaReady: lineAllocationsReady,
    lineAllocationsReady,
  };

  if (!supabase) {
    _schemaCache = { value: status, expiresAt: now + SCHEMA_STATUS_TTL_MS };
  }
  return status;
}

/**
 * Normalizes an arbitrary line-ID input into a deduplicated, bounded string[].
 */
export function normalizeInvoiceLineIds(raw) {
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

/**
 * Extracts normalized accounting line IDs from a `pulse_job_invoices` row,
 * preferring typed Migration 0069 `accounting_line_ids` and falling back to
 * `field_notes._lineAllocations.lineIds` / `cell_notes._lineAllocations.lineIds`.
 */
export function extractJobInvoiceLineIds(inv) {
  if (!inv || typeof inv !== "object") return [];
  const typed = normalizeInvoiceLineIds(inv.accounting_line_ids);
  if (typed.length > 0) return typed;
  const fnFallback =
    inv.field_notes &&
    typeof inv.field_notes === "object" &&
    inv.field_notes._lineAllocations &&
    typeof inv.field_notes._lineAllocations === "object"
      ? inv.field_notes._lineAllocations.lineIds
      : null;
  const fromFn = normalizeInvoiceLineIds(fnFallback);
  if (fromFn.length > 0) return fromFn;
  const cnFallback =
    inv.cell_notes &&
    typeof inv.cell_notes === "object" &&
    inv.cell_notes._lineAllocations &&
    typeof inv.cell_notes._lineAllocations === "object"
      ? inv.cell_notes._lineAllocations.lineIds
      : null;
  return normalizeInvoiceLineIds(cnFallback);
}

/**
 * Applies normalized accounting line IDs to an in-memory `pulse_job_invoices` row,
 * mirroring into `field_notes._lineAllocations` so pre-0069 fallbacks stay consistent.
 */
export function applyJobInvoiceLineIdsToMemory(inv, lineIds = []) {
  if (!inv || typeof inv !== "object") return [];
  const clean = normalizeInvoiceLineIds(lineIds);
  inv.accounting_line_ids = clean;
  const baseFn =
    inv.field_notes && typeof inv.field_notes === "object" ? { ...inv.field_notes } : {};
  if (clean.length > 0) {
    baseFn._lineAllocations = { lineIds: clean };
  } else if (Object.prototype.hasOwnProperty.call(baseFn, "_lineAllocations")) {
    delete baseFn._lineAllocations;
  }
  inv.field_notes = baseFn;
  return clean;
}

/**
 * Builds the SQL column patch for a `pulse_job_invoices` upsert/insert.
 *   - When `typedReady === true`: emits `{ accounting_line_ids: clean }` and
 *     strips `_lineAllocations` from `field_notes` if present.
 *   - When `typedReady === false`: omits `accounting_line_ids` and stores
 *     `_lineAllocations: { lineIds: clean }` inside `field_notes`.
 */
export function buildJobInvoiceLineIdsDbPatch(
  inv,
  { typedReady = false, existingFieldNotes = null } = {}
) {
  const clean = extractJobInvoiceLineIds(inv);
  const srcNotes =
    existingFieldNotes && typeof existingFieldNotes === "object"
      ? existingFieldNotes
      : inv?.field_notes && typeof inv.field_notes === "object"
        ? inv.field_notes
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
 * Copies accounting_invoice_id and accounting_line_ids onto newly moved invoice
 * slot rows after a cross-job move reconciles the destination job.
 */
export async function applyMovedInvoiceSlotMetadataDirect(supabase, clientId, jobId, movedSlotMeta = []) {
  if (!supabase || !clientId || !jobId || !Array.isArray(movedSlotMeta) || movedSlotMeta.length === 0) return;
  try {
    const allocStatus = await checkInvoiceLineAllocationsSchemaStatus({ supabase });
    for (const meta of movedSlotMeta) {
      const { data: placedRow } = await supabase
        .from("pulse_job_invoices")
        .select("id, field_notes, accounting_invoice_id")
        .eq("client_id", clientId)
        .eq("job_id", jobId)
        .eq("row_offset", meta.rowOffset)
        .eq("slot_index", meta.slotIndex)
        .maybeSingle();
      if (!placedRow?.id) continue;
      const metaPatch = {};
      if (meta.accountingInvoiceId && !placedRow.accounting_invoice_id) {
        metaPatch.accounting_invoice_id = meta.accountingInvoiceId;
      }
      if (Array.isArray(meta.accountingLineIds) && meta.accountingLineIds.length > 0) {
        Object.assign(
          metaPatch,
          buildJobInvoiceLineIdsDbPatch(
            { accounting_line_ids: meta.accountingLineIds, field_notes: placedRow.field_notes },
            { typedReady: allocStatus.lineAllocationsReady, existingFieldNotes: placedRow.field_notes }
          )
        );
      }
      if (Object.keys(metaPatch).length > 0) {
        await supabase.from("pulse_job_invoices").update(metaPatch).eq("client_id", clientId).eq("id", placedRow.id);
      }
    }
  } catch { /* non-blocking metadata copy */ }
}
