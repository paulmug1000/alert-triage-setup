/**
 * ============================================================================
 * TAX BILLS SCHEMA PROBE (`services/taxBillsSchemaStatus.js`)
 * ============================================================================
 * Pre-`0044` cutover safe: probes `public.pulse_tax_bills` and
 * `public.pulse_cash_adjustments.managed_by_tax_bills` / `managed_tax_bill_ids`
 * with a 30-second cache so runtime reads/writes degrade cleanly if the
 * migration has not yet been executed in Supabase.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/taxBillsSchemaStatus.js must never run in browser code.");
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStatus = null;
let _cachedAt = 0;
let _cachedSb = null;

export function invalidateTaxBillsSchemaStatusCache() {
  _cachedStatus = null;
  _cachedAt = 0;
  _cachedSb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseInvalidateTaxBillsSchemaStatus = invalidateTaxBillsSchemaStatusCache;
}

export function isMissingTaxBillsSchemaError(err) {
  const code = String(err?.code || "").trim();
  const msg = String(err?.message || err || "");
  return (
    code === "42P01" ||
    code === "42703" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    /does not exist|schema cache|could not find the column|could not find the table/i.test(msg)
  );
}

/**
 * Probes Supabase for Migration `0044` (`pulse_tax_bills` and
 * `pulse_cash_adjustments.managed_by_tax_bills` / `managed_tax_bill_ids`).
 */
export async function checkTaxBillsSchemaStatus(supabase, { forceRefresh = false } = {}) {
  if (!supabase) {
    return {
      schemaReady: false,
      taxBillsTableReady: false,
      cashManagedColsReady: false,
    };
  }
  const now = Date.now();
  if (!forceRefresh && _cachedStatus && _cachedSb === supabase && now - _cachedAt < SCHEMA_PROBE_TTL_MS) {
    return _cachedStatus;
  }

  let taxBillsTableReady = false;
  let cashManagedColsReady = false;

  try {
    const [tbRes, adjRes] = await Promise.all([
      supabase.from("pulse_tax_bills").select("id").limit(1),
      supabase
        .from("pulse_cash_adjustments")
        .select("id, managed_by_tax_bills, managed_tax_bill_ids")
        .limit(1),
    ]);

    if (!tbRes?.error) {
      taxBillsTableReady = true;
    } else if (!isMissingTaxBillsSchemaError(tbRes.error)) {
      taxBillsTableReady = false;
    }

    if (!adjRes?.error) {
      cashManagedColsReady = true;
    } else if (!isMissingTaxBillsSchemaError(adjRes.error)) {
      cashManagedColsReady = false;
    }
  } catch {
    taxBillsTableReady = false;
    cashManagedColsReady = false;
  }

  const status = {
    schemaReady: Boolean(taxBillsTableReady && cashManagedColsReady),
    taxBillsTableReady,
    cashManagedColsReady,
  };
  _cachedStatus = status;
  _cachedAt = now;
  _cachedSb = supabase;
  return status;
}
