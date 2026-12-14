/**
 * ============================================================================
 * COMMISSIONS SCHEMA PROBE (`services/commissionsSchemaStatus.js`)
 * ============================================================================
 * Pre-`0050` cutover safe: probes `public.pulse_job_commissions`,
 * `public.pulse_job_commission_instalments`,
 * `public.pulse_commission_payee_aliases`, and
 * `public.pulse_contractor_entries.managed_by_commissions` /
 * `commission_instalment_id` with a 30-second cache so runtime reads/writes
 * degrade cleanly if Migration `0050` has not yet been executed in Supabase.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/commissionsSchemaStatus.js must never run in browser code.");
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStatus = null;
let _cachedAt = 0;
let _cachedSb = null;

export function invalidateCommissionsSchemaStatusCache() {
  _cachedStatus = null;
  _cachedAt = 0;
  _cachedSb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseInvalidateCommissionsSchemaStatus = invalidateCommissionsSchemaStatusCache;
}

export function isMissingCommissionsSchemaError(err) {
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
 * Probes Supabase for Migration `0050` (`pulse_job_commissions`,
 * `pulse_job_commission_instalments`, `pulse_commission_payee_aliases`, and
 * `pulse_contractor_entries` commission linkage columns).
 */
export async function checkCommissionsSchemaStatus(supabase, { forceRefresh = false } = {}) {
  if (!supabase) {
    return {
      schemaReady: false,
      commissionsTableReady: false,
      instalmentsTableReady: false,
      aliasesTableReady: false,
      contractorColsReady: false,
    };
  }
  const now = Date.now();
  if (!forceRefresh && _cachedStatus && _cachedSb === supabase && now - _cachedAt < SCHEMA_PROBE_TTL_MS) {
    return _cachedStatus;
  }

  let commissionsTableReady = false;
  let instalmentsTableReady = false;
  let aliasesTableReady = false;
  let contractorColsReady = false;

  try {
    const [commRes, instRes, aliasRes, contrRes] = await Promise.all([
      supabase.from("pulse_job_commissions").select("id").limit(1),
      supabase.from("pulse_job_commission_instalments").select("id").limit(1),
      supabase.from("pulse_commission_payee_aliases").select("id").limit(1),
      supabase
        .from("pulse_contractor_entries")
        .select("id, managed_by_commissions, commission_instalment_id")
        .limit(1),
    ]);

    commissionsTableReady = !commRes?.error;
    instalmentsTableReady = !instRes?.error;
    aliasesTableReady = !aliasRes?.error;
    contractorColsReady = !contrRes?.error;
  } catch {
    commissionsTableReady = false;
    instalmentsTableReady = false;
    aliasesTableReady = false;
    contractorColsReady = false;
  }

  const status = {
    schemaReady: Boolean(commissionsTableReady && instalmentsTableReady && aliasesTableReady && contractorColsReady),
    commissionsTableReady,
    instalmentsTableReady,
    aliasesTableReady,
    contractorColsReady,
  };
  _cachedStatus = status;
  _cachedAt = now;
  _cachedSb = supabase;
  return status;
}
