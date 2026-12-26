/**
 * ============================================================================
 * PULSE CANONICAL RELATIONAL DOMAIN & FRESHNESS TABLE REGISTRY
 * ============================================================================
 * Single authoritative source of truth mapping each Pulse domain (inv, dir,
 * crm, pl, time, bridge, preflight) to the normalized Supabase tables whose
 * `updated_at` timestamps govern staleness, preflight, and Sheet Bridge sync.
 *
 * All consumers (`nativeMasterComparisonService.js`, `masterSyncEngine.js`,
 * `clientSheetBridgeService.js`) must import from this module so no relational
 * table can be omitted from one freshness check while present in another.
 *
 * Verified by `scripts/check-stage-static-guards.mjs` against SQL migrations
 * to guarantee every listed table has both `client_id` and `updated_at`.
 * ============================================================================
 */

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/relationalDomainTables.js must never run in browser code.");
}

export const BRIDGE_RELATIONAL_SYNC_TABLES = Object.freeze([
  "pulse_jobs",
  "pulse_job_invoices",
  "pulse_job_expenses",
  "pulse_retainer_periods",
  "pulse_retainer_rate_tiers",
  "pulse_retainer_series",
  "pulse_job_monthly_rollups",
  "pulse_sheet_bridge_layout_map",
  "pulse_employees",
  "pulse_employee_terms",
  "pulse_employee_bonuses",
  "pulse_outgoing_items",
  "pulse_director_dividend_schedules",
  "pulse_director_dividend_items",
  "pulse_ye_journal_treatments",
  "pulse_contractor_commitments",
  "pulse_contractor_entries",
  "pulse_direct_cost_allocations",
  "pulse_payment_tranches",
  "pulse_job_recognition_schedules",
  "pulse_job_commissions",
  "pulse_job_commission_instalments",
  "pulse_budget_items",
  "pulse_employee_adjustments",
  "pulse_nb_to_find",
  "pulse_vat_period_actuals",
  "pulse_outgoing_period_transactions",
  "pulse_tax_bills",
  "pulse_cash_adjustment_schedules",
  "pulse_cash_adjustment_items",
  "pulse_cash_adjustments",
  "pulse_cash_bank_balances",
  "pulse_financial_statements",
  "pulse_cashflow_lines",
  "pulse_vat_schedules",
  "pulse_year0_lines",
  "pulse_metric_series",
  "pulse_job_period_recognitions",
  "pulse_calc_dag_states",
  "tenant_key_info",
]);

export const RELATIONAL_DOMAIN_TABLES = Object.freeze({
  inv: Object.freeze([
    "tenant_key_info",
    "pulse_jobs",
    "pulse_job_recognition_schedules",
    "pulse_job_invoices",
    "pulse_payment_tranches",
    "pulse_job_period_recognitions",
    "pulse_retainer_periods",
    "pulse_retainer_rate_tiers",
    "pulse_retainer_series",
    "pulse_sheet_bridge_layout_map",
    "pulse_ignored_accounting_items",
    "accounting_invoices",
  ]),
  dir: Object.freeze([
    "tenant_key_info",
    "pulse_jobs",
    "pulse_job_recognition_schedules",
    "pulse_job_expenses",
    "pulse_job_period_recognitions",
    "pulse_retainer_periods",
    "pulse_retainer_rate_tiers",
    "pulse_retainer_series",
    "pulse_sheet_bridge_layout_map",
    "pulse_outgoing_items",
    "pulse_ye_journal_treatments",
    "pulse_ignored_accounting_items",
    "pulse_contractor_commitments",
    "pulse_contractor_entries",
    "pulse_direct_cost_allocations",
    "pulse_payment_tranches",
    "pulse_job_commissions",
    "pulse_job_commission_instalments",
    "pulse_employees",
    "pulse_employee_terms",
    "pulse_employee_bonuses",
    "pulse_employee_adjustments",
    "pulse_director_dividend_schedules",
    "pulse_director_dividend_items",
    "pulse_nb_to_find",
    "pulse_vat_period_actuals",
    "pulse_outgoing_period_transactions",
    "pulse_budget_items",
    "pulse_financial_statements",
    "pulse_metric_series",
    "accounting_direct_costs",
  ]),
  crm: Object.freeze([
    "tenant_key_info",
    "pulse_jobs",
    "pulse_job_recognition_schedules",
    "pulse_job_period_recognitions",
    "pulse_retainer_periods",
    "pulse_retainer_rate_tiers",
    "pulse_retainer_series",
    "pulse_sheet_bridge_layout_map",
    "pulse_job_commissions",
    "pulse_job_commission_instalments",
    "pulse_financial_statements",
    "pulse_metric_series",
    "crm_deals_raw",
    "pulse_crm_overrides",
    "pulse_external_crm_rows",
  ]),
  pl: Object.freeze([
    "tenant_key_info",
    "pulse_outgoing_items",
    "pulse_budget_items",
    "pulse_employees",
    "pulse_employee_terms",
    "pulse_employee_bonuses",
    "pulse_employee_adjustments",
    "pulse_director_dividend_schedules",
    "pulse_director_dividend_items",
    "pulse_financial_statements",
    "pulse_metric_series",
    "bank_recon_periods",
    "bank_recon_items",
    "pulse_bank_recon_item_splits",
    "pulse_bank_recon_breakdowns",
    "pulse_pl_adjustments",
    "pulse_ye_journal_treatments",
    "accounting_pl_lines",
  ]),
  time: Object.freeze([
    "tenant_key_info",
    "pulse_employees",
    "pulse_employee_terms",
    "time_entries_raw",
  ]),
  bridge: BRIDGE_RELATIONAL_SYNC_TABLES,
});

export const MASTER_COMP_AFFECTING_CLIENT_TABS = new Set([
  "Confirmed",
  "ConfCalcs",
  "Pipeline",
  "PipeCalcs",
  "Performance",
  "Outgoings",
  "OutgNotes",
  "Salaries",
  "Budget",
  "NBtoFind",
  "Dashboard",
  "KeyInfo",
]);

/**
 * Maps dirty Client tabs to the Master Comparison domains (`inv`, `dir`, `crm`, `pl`, `time`)
 * that read from them directly or via downstream rollups (`Outgoings` Salaries / Making up CoS).
 * Returns `null` when all domains must be recomputed (e.g. `KeyInfo`).
 */
export function mapClientTabsToMasterCompDomains(tabs = []) {
  const domainSet = new Set();
  for (const t of tabs || []) {
    if (t === "KeyInfo") return null;
    if (t === "Confirmed" || t === "ConfCalcs") {
      domainSet.add("inv");
      domainSet.add("dir");
      domainSet.add("crm");
    } else if (t === "Pipeline" || t === "PipeCalcs" || t === "Performance") {
      domainSet.add("crm");
      domainSet.add("dir");
    } else if (
      t === "Outgoings" ||
      t === "OutgNotes" ||
      t === "Salaries" ||
      t === "Budget" ||
      t === "NBtoFind" ||
      t === "Dashboard"
    ) {
      domainSet.add("dir");
    }
  }
  return [...domainSet];
}

export const CLIENT_PROBE_TABLES_BY_KIND = Object.freeze({
  jobs: Object.freeze([
    "pulse_jobs",
    "pulse_job_recognition_schedules",
    "pulse_retainer_periods",
    "pulse_retainer_rate_tiers",
    "pulse_retainer_series",
    "tenant_key_info",
  ]),
  invoices: Object.freeze([
    "pulse_jobs",
    "pulse_job_recognition_schedules",
    "pulse_job_invoices",
    "pulse_payment_tranches",
    "pulse_retainer_periods",
    "pulse_retainer_rate_tiers",
    "pulse_retainer_series",
    "pulse_ignored_accounting_items",
    "tenant_key_info",
  ]),
  expenses: Object.freeze([
    "pulse_jobs",
    "pulse_job_recognition_schedules",
    "pulse_job_expenses",
    "pulse_retainer_rate_tiers",
    "pulse_outgoing_items",
    "pulse_ye_journal_treatments",
    "pulse_ignored_accounting_items",
    "pulse_contractor_commitments",
    "pulse_contractor_entries",
    "pulse_direct_cost_allocations",
    "pulse_payment_tranches",
    "bank_recon_periods",
    "bank_recon_items",
    "pulse_bank_recon_item_splits",
    "pulse_bank_recon_breakdowns",
    "tenant_key_info",
  ]),
});

const DEFAULT_COMPARISON_DOMAINS = ["inv", "dir", "crm", "pl", "time"];

function isMissingRelationErr_(err) {
  const code = String(err?.code || "").trim();
  const msg = String(err?.message || "").toLowerCase();
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    /does not exist|schema cache|could not find the table/i.test(msg)
  );
}

/**
 * Returns a deduplicated list of relational table names whose `updated_at`
 * timestamps affect the specified domain(s).
 */
export function getFreshnessTablesForDomains(domains = null) {
  const list =
    domains instanceof Set
      ? [...domains]
      : Array.isArray(domains) && domains.length > 0
        ? domains
        : DEFAULT_COMPARISON_DOMAINS;
  const out = new Set();
  for (const d of list) {
    const key = String(d || "").trim().toLowerCase();
    const tables = RELATIONAL_DOMAIN_TABLES[key];
    if (Array.isArray(tables)) {
      for (const tbl of tables) out.add(tbl);
    }
  }
  if (out.size === 0) {
    for (const d of DEFAULT_COMPARISON_DOMAINS) {
      for (const tbl of RELATIONAL_DOMAIN_TABLES[d]) out.add(tbl);
    }
  }
  return [...out];
}

/**
 * Queries the latest `updated_at` timestamp (epoch ms) per table for `clientId`
 * and returns `{ maxMs, byTable }`. When `maxOnly` is desired, use
 * `fetchLatestRelationalUpdatedAtMs(...)`.
 */
export async function fetchLatestRelationalUpdatedAtByTable(
  supabase,
  clientId,
  tables = [],
  { failOpen = true } = {}
) {
  const byTable = new Map();
  if (!supabase || !clientId || !Array.isArray(tables) || tables.length === 0) {
    return { maxMs: failOpen ? NaN : 0, byTable };
  }
  const uniqueTables = [...new Set(tables.filter(Boolean))];
  const entries = await Promise.all(
    uniqueTables.map(async (tbl) => {
      try {
        const { data, error } = await supabase
          .from(tbl)
          .select("updated_at")
          .eq("client_id", clientId)
          .order("updated_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (error) {
          if (isMissingRelationErr_(error)) return [tbl, 0];
          return [tbl, failOpen ? NaN : 0];
        }
        const ms = data?.updated_at ? Date.parse(data.updated_at) : NaN;
        return [tbl, Number.isFinite(ms) ? ms : 0];
      } catch {
        return [tbl, failOpen ? NaN : 0];
      }
    })
  );

  let maxMs = failOpen ? NaN : 0;
  for (const [tbl, ms] of entries) {
    byTable.set(tbl, ms);
    if (failOpen && Number.isNaN(ms)) {
      return { maxMs: NaN, byTable };
    }
    if (Number.isFinite(ms) && (!Number.isFinite(maxMs) || ms > maxMs)) {
      maxMs = ms;
    }
  }
  return { maxMs, byTable };
}

/**
 * Queries the latest `updated_at` timestamp (epoch ms) across `tables` for
 * `clientId`. Returns `NaN` when `failOpen: true` and an unexpected DB error
 * occurs, otherwise `0` when no rows exist.
 */
export async function fetchLatestRelationalUpdatedAtMs(
  supabase,
  clientId,
  tables = [],
  { failOpen = false } = {}
) {
  const { maxMs } = await fetchLatestRelationalUpdatedAtByTable(supabase, clientId, tables, { failOpen });
  return maxMs;
}
