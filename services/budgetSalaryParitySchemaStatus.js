/**
 * ============================================================================
 * BUDGET SALARY PARITY SCHEMA PROBE (`services/budgetSalaryParitySchemaStatus.js`)
 * ============================================================================
 * Pre-`0054` cutover safe: probes `public.pulse_budget_items` for
 * `fte_salary`, `fte`, and `pension_opt_in` with a 30-second cache so runtime
 * reads/writes degrade cleanly to `raw_scalars` (`_fteSalary`, `_fte`,
 * `_pensionOptIn`) if Migration 0054 has not yet been executed.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/budgetSalaryParitySchemaStatus.js must never run in browser code."
  );
}

const SCHEMA_PROBE_TTL_MS = 30_000;

let _cachedStatus = null;
let _cachedAt = 0;
let _cachedSb = null;

export function invalidateBudgetSalaryParitySchemaStatusCache() {
  _cachedStatus = null;
  _cachedAt = 0;
  _cachedSb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseInvalidateBudgetSalaryParitySchemaStatus =
    invalidateBudgetSalaryParitySchemaStatusCache;
}

export function isMissingBudgetSalaryParitySchemaError(err) {
  const code = String(err?.code || "").trim();
  const msg = String(err?.message || err || "");
  return (
    (code === "42P01" ||
      code === "42703" ||
      code === "PGRST204" ||
      code === "PGRST205" ||
      /does not exist|schema cache|could not find the column|could not find the table/i.test(msg)) &&
    /fte_salary|\bfte\b|pension_opt_in|pulse_budget_items/i.test(msg)
  );
}

/**
 * Probes Supabase for Migration `0054` (`public.pulse_budget_items.{fte_salary, fte, pension_opt_in}`).
 */
export async function checkBudgetSalaryParitySchemaStatus(supabase, { forceRefresh = false } = {}) {
  if (!supabase) {
    return { schemaReady: false };
  }
  const now = Date.now();
  if (!forceRefresh && _cachedStatus && _cachedSb === supabase && now - _cachedAt < SCHEMA_PROBE_TTL_MS) {
    return _cachedStatus;
  }

  let schemaReady = false;
  try {
    const res = await supabase
      .from("pulse_budget_items")
      .select("id, fte_salary, fte, pension_opt_in")
      .limit(1);
    if (!res?.error) {
      schemaReady = true;
    } else if (!isMissingBudgetSalaryParitySchemaError(res.error)) {
      schemaReady = false;
    }
  } catch {
    schemaReady = false;
  }

  const status = { schemaReady };
  _cachedStatus = status;
  _cachedAt = now;
  _cachedSb = supabase;
  return status;
}
