/**
 * ============================================================================
 * PHASE 11 STAGE 3 SCHEMA PROBE & NORMALIZED PERIOD ACTUALS HELPERS
 * ============================================================================
 * Provides a short-lived capability cache (`checkStage3SchemaStatus`) so Stage 3
 * runtime services work cleanly both BEFORE and AFTER executing migration
 * `0040_phase11_stage3_uncapped_domain_entities.sql` on live Supabase.
 *
 * Also hosts deterministic serializers for `pulse_outgoing_period_transactions`
 * (`Outgoings` Row 300 JSON) so Sheet Bridge `strictText` round-trips match
 * 100% verbatim.
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/stage3SchemaStatus.js must never run in browser code.");
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStage3Status = null;
let _cachedStage3At = 0;
let _cachedStage3Sb = null;

export function invalidateStage3SchemaStatusCache() {
  _cachedStage3Status = null;
  _cachedStage3At = 0;
  _cachedStage3Sb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseInvalidateStage3SchemaStatus = invalidateStage3SchemaStatusCache;
}

export function isMissingStage3SchemaError(err) {
  const code = String(err?.code || "").trim();
  const msg = String(err?.message || err || "");
  return (
    code === "42P01" ||
    code === "42703" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    code === "23514" ||
    /does not exist|schema cache|could not find the table|pulse_outgoing_items_section_check/i.test(msg)
  );
}

/**
 * Probes Supabase for Migration 0040 readiness:
 *   - `periodActualsReady`: `pulse_vat_period_actuals` & `pulse_outgoing_period_transactions` exist
 *   - `cashflowHorizonReady`: `pulse_cashflow_lines.fy_months_by_index` exists
 *   - `nonOpSectionsReady`: `pulse_outgoing_items` accepts `'non_op_income'` (inferred from 0040 tables/cols)
 */
export async function checkStage3SchemaStatus({ supabase = null, bypassCache = false } = {}) {
  const now = Date.now();
  if (!bypassCache && _cachedStage3Status && _cachedStage3Sb === (supabase || null) && now - _cachedStage3At < SCHEMA_PROBE_TTL_MS) {
    return _cachedStage3Status;
  }

  let sb = supabase;
  if (!sb) {
    const mod = await import("./supabaseClient.js");
    sb = mod.getSupabaseAdmin();
  }
  if (!sb) {
    return {
      periodActualsReady: false,
      cashflowHorizonReady: false,
      nonOpSectionsReady: false,
    };
  }

  const probe = async (table, col = "id") => {
    try {
      const { error } = await sb.from(table).select(col).limit(1);
      if (error && isMissingStage3SchemaError(error)) return false;
      return !error;
    } catch {
      return false;
    }
  };

  const [vatReady, txnsReady, cfReady] = await Promise.all([
    probe("pulse_vat_period_actuals", "id"),
    probe("pulse_outgoing_period_transactions", "id"),
    probe("pulse_cashflow_lines", "fy_months_by_index"),
  ]);

  const status = {
    periodActualsReady: Boolean(vatReady && txnsReady),
    cashflowHorizonReady: Boolean(cfReady),
    nonOpSectionsReady: Boolean(vatReady && cfReady),
  };

  _cachedStage3Status = status;
  _cachedStage3At = now;
  _cachedStage3Sb = supabase || null;
  return status;
}

const r2_ = (v) => Math.round((Number(v) || 0) * 100) / 100;

/**
 * Normalizes a single transaction entry (from computeExpenseTransactionBreakdownEdits_,
 * SQL row, or parsed R300 JSON) into canonical compact `{ d, c, s, r, n, v, g, p, u }` shape.
 * @param {Record<string, any>} [row]
 */
export function normalizeOutgoingPeriodTransactionEntry(row = {}) {
  if (!row || typeof row !== "object") return null;
  return {
    d: String(row.txn_date ?? row.d ?? ""),
    c: String(row.category ?? row.c ?? ""),
    s: String(row.supplier_desc ?? row.s ?? ""),
    r: String(row.reference ?? row.r ?? ""),
    n: r2_(row.net_amount ?? row.n ?? 0),
    v: r2_(row.vat_amount ?? row.v ?? 0),
    g: r2_(row.gross_amount ?? row.g ?? 0),
    p: String(row.paid_date ?? row.p ?? ""),
    u: Boolean(row.is_unreconciled ?? row.u ?? false),
  };
}

/**
 * Parses raw Row 300 string/array safely into normalized `{ d, c, s, r, n, v, g, p, u }` entries.
 * Returns `null` when input is blank/unparseable (meaning unfinalized), or an array (including `[]`
 * when finalized with zero overhead transactions).
 */
export function parseOutgoingPeriodTransactionsJson(raw) {
  if (raw === null || raw === undefined) return null;
  if (Array.isArray(raw)) {
    return raw.map(normalizeOutgoingPeriodTransactionEntry).filter(Boolean);
  }
  const str = String(raw).trim();
  if (!str) return null;
  try {
    const parsed = JSON.parse(str);
    if (!Array.isArray(parsed)) return null;
    return parsed.map(normalizeOutgoingPeriodTransactionEntry).filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * Deterministic compact JSON serializer preserving `txn_index` order and exact
 * `{ d, c, s, r, n, v, g, p, u }` property order for Sheet Bridge `strictText` parity.
 */
export function serializeOutgoingPeriodTransactionsJson(rows = []) {
  if (!Array.isArray(rows)) return "";
  const sorted = [...rows].sort((a, b) => (Number(a?.txn_index) || 0) - (Number(b?.txn_index) || 0));
  const items = sorted.map(normalizeOutgoingPeriodTransactionEntry).filter(Boolean);
  return JSON.stringify(items);
}
