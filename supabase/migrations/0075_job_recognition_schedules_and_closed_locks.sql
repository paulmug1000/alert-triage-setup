-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0075: PER-JOB REVENUE & DIRECT-COST PHASING
-- SCHEDULES + AUTOMATIC CLOSED-MONTH RECOGNITION LOCKS
-- ============================================================================
-- Additive, idempotent, zero-downtime migration replacing fragile `[Split],...`
-- string tags on `pulse_jobs.uneven_split` with typed per-month recognition
-- and direct-cost phasing schedules plus closed-month `closed_pin` locks.
--
-- Pre-migration safe: runtime code probes
-- `services/jobRecognitionSchedulesSchemaStatus.js` and degrades cleanly to
-- `pulse_jobs.field_notes._recognitionSchedule` / `pulse_jobs.uneven_split`
-- until this migration is executed in Supabase SQL Editor.
--
-- All CREATE TABLE and ALTER TABLE ... ADD COLUMN statements remain at top
-- level so `scripts/lib/supabaseSchemaParser.mjs` indexes every column.
-- ============================================================================

ALTER TABLE public.pulse_jobs
  ADD COLUMN IF NOT EXISTS recognition_mode TEXT NOT NULL DEFAULT 'straight_line'
    CHECK (recognition_mode IN ('straight_line', 'custom_schedule', 'milestone_pct'));

ALTER TABLE public.pulse_jobs
  ADD COLUMN IF NOT EXISTS direct_cost_phasing_mode TEXT NOT NULL DEFAULT 'follow_revenue'
    CHECK (direct_cost_phasing_mode IN ('follow_revenue', 'auto_even', 'custom_schedule'));

CREATE TABLE IF NOT EXISTS public.pulse_job_recognition_schedules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  job_id UUID NOT NULL REFERENCES public.pulse_jobs(id) ON DELETE CASCADE,
  period_ym TEXT NOT NULL CHECK (period_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  revenue_mode TEXT NOT NULL DEFAULT 'auto'
    CHECK (revenue_mode IN ('auto', 'locked_amount', 'milestone_pct', 'paused', 'closed_pin')),
  revenue_amount NUMERIC(14,4) NOT NULL DEFAULT 0,
  milestone_pct NUMERIC(8,5) NOT NULL DEFAULT 0,
  milestone_label TEXT NOT NULL DEFAULT '',
  direct_cost_mode TEXT NOT NULL DEFAULT 'follow_revenue'
    CHECK (direct_cost_mode IN ('follow_revenue', 'auto_even', 'locked_amount', 'paused', 'closed_pin')),
  direct_cost_amount NUMERIC(14,4) NOT NULL DEFAULT 0,
  locked_at TIMESTAMPTZ,
  locked_by TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_job_recognition_schedules_key UNIQUE (client_id, job_id, period_ym)
);

CREATE INDEX IF NOT EXISTS idx_pulse_job_rec_sched_client
  ON public.pulse_job_recognition_schedules (client_id, job_id);

CREATE INDEX IF NOT EXISTS idx_pulse_job_rec_sched_job
  ON public.pulse_job_recognition_schedules (job_id, period_ym);

DROP TRIGGER IF EXISTS trg_pulse_job_recognition_schedules_updated_at ON public.pulse_job_recognition_schedules;
CREATE TRIGGER trg_pulse_job_recognition_schedules_updated_at
  BEFORE UPDATE ON public.pulse_job_recognition_schedules
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_job_recognition_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_job_recognition_schedules FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_job_recognition_schedules_deny_all_anon ON public.pulse_job_recognition_schedules;
CREATE POLICY pulse_job_recognition_schedules_deny_all_anon
  ON public.pulse_job_recognition_schedules
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_job_recognition_schedules FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_job_recognition_schedules TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
