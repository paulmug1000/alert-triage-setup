-- ============================================================================
-- MIGRATION 0095: RETIRE `GPbyPL` (`gp_by_pl`) STATEMENT & METRIC SERIES
-- ============================================================================
-- IMPORTANT DEPLOYMENT ORDER (`AGENTS.md` Rules 12 & 16):
--   Apply this migration to live Supabase ONLY AFTER Pulse `v3.229`+ is
--   deployed to Vercel (so live writers stop emitting `gp_by_pl` rows before
--   the CHECK constraints are tightened).
--   Recommended: run `scripts/purge-retired-gp-by-pl-rows.mjs --apply` first
--   so large batched deletes on `pulse_metric_series` (~138k rows) do not
--   hold a long transaction lock, then apply this migration.
--
-- Security invariants (`AGENTS.md` Rule 15):
--   - Idempotent (`DELETE` + `DROP CONSTRAINT IF EXISTS` + `ADD CONSTRAINT`).
--   - No new tables, functions, or relaxed RLS policies.
-- ============================================================================

-- 1. Remove any residual retired `gp_by_pl` rows
DELETE FROM public.pulse_financial_statements
WHERE statement_type = 'gp_by_pl';

DELETE FROM public.pulse_metric_series
WHERE statement_scope = 'gp_by_pl';

-- 2. Tighten CHECK constraints to exclude `'gp_by_pl'`
ALTER TABLE public.pulse_financial_statements
  DROP CONSTRAINT IF EXISTS pulse_financial_statements_statement_type_check;

ALTER TABLE public.pulse_financial_statements
  ADD CONSTRAINT pulse_financial_statements_statement_type_check
  CHECK (statement_type IN ('dashboard', 'performance'));

ALTER TABLE public.pulse_metric_series
  DROP CONSTRAINT IF EXISTS pulse_metric_series_statement_scope_check;

ALTER TABLE public.pulse_metric_series
  ADD CONSTRAINT pulse_metric_series_statement_scope_check
  CHECK (
    statement_scope IN (
      'performance',
      'pnl',
      'dashboard',
      'cashflow',
      'vat',
      'budget',
      'nb_to_find',
      'year0',
      'calcs',
      'outgoings',
      'salaries'
    )
  );
