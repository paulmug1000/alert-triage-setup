-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0083: UNIQUE RETAINER PERIOD_YM PER JOB
-- ============================================================================
-- Prevents duplicate calendar-month period_ym entries on the same fixed
-- retainer job (caused when late/re-dated invoices cross month boundaries).
-- Prerequisite: Run `node scripts/repair-duplicate-retainer-period-yms.mjs --apply`
-- to ensure 0 existing duplicates remain before applying in Supabase SQL Editor.
-- ============================================================================

CREATE UNIQUE INDEX IF NOT EXISTS uq_pulse_retainer_periods_job_ym
  ON public.pulse_retainer_periods (job_id, period_ym)
  WHERE period_ym IS NOT NULL AND period_ym <> '';

NOTIFY pgrst, 'reload schema';
