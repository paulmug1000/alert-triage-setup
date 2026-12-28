-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0088: BOOKING ADJUSTMENTS LEDGER & EXCLUSIONS
-- ============================================================================
-- Additive, idempotent, zero-downtime migration adding:
--   1. `public.pulse_booking_adjustments` — locked-past-month ledger tracking
--      dated positive Bookings additions and negative Booking reductions
--      (retainer extensions, rolling conversions, rate uplifts/reductions,
--      pauses, monthly overrides, project scope changes, and cancellations).
--   2. Exclusion & locked baseline columns on `public.pulse_jobs`:
--      - `exclude_from_bookings` / `exclude_from_bookings_reason`
--      - `bookings_baseline_revenue` / `bookings_baseline_income` /
--        `bookings_baseline_months`
--
-- Pre-migration safe: runtime code probes
-- `services/bookingAdjustmentsSchemaStatus.js` and degrades cleanly to
-- `pulse_jobs.extra_fields._bookingsMeta` and
-- `pulse_jobs.extra_fields._bookingAdjustments` until this migration is
-- executed in Supabase SQL Editor.
--
-- All CREATE TABLE and ALTER TABLE ... ADD COLUMN statements remain at top
-- level so `scripts/lib/supabaseSchemaParser.mjs` indexes every column.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.pulse_booking_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  job_id UUID REFERENCES public.pulse_jobs(id) ON DELETE SET NULL,
  retainer_series_id UUID REFERENCES public.pulse_retainer_series(id) ON DELETE SET NULL,
  tab_type TEXT NOT NULL DEFAULT 'confirmed' CHECK (tab_type IN ('confirmed', 'pipeline')),
  customer_name TEXT NOT NULL DEFAULT '',
  job_name TEXT NOT NULL DEFAULT '',
  job_type TEXT NOT NULL DEFAULT 'Retainer',
  adjustment_kind TEXT NOT NULL CHECK (adjustment_kind IN ('addition', 'reduction')),
  reason_code TEXT NOT NULL DEFAULT 'other' CHECK (reason_code IN (
    'retainer_extension',
    'retainer_rolling_conversion',
    'rate_uplift',
    'monthly_override_up',
    'pause_resumed',
    'project_scope_increase',
    'retainer_ended_early',
    'paused_months',
    'rate_reduction',
    'monthly_override_down',
    'project_reduction',
    'project_cancelled',
    'retainer_cancelled',
    'other'
  )),
  reason_label TEXT NOT NULL DEFAULT '',
  effective_date TEXT NOT NULL DEFAULT '',
  effective_ym TEXT NOT NULL CHECK (effective_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  revenue_delta NUMERIC(14,2) NOT NULL DEFAULT 0,
  income_delta NUMERIC(14,2) NOT NULL DEFAULT 0,
  lead_source TEXT NOT NULL DEFAULT '',
  original_lead_source TEXT NOT NULL DEFAULT '',
  months_delta INTEGER NOT NULL DEFAULT 0,
  source_origin TEXT NOT NULL DEFAULT 'portal' CHECK (source_origin IN (
    'portal',
    'pma',
    'sheet_bridge',
    'crm_sync',
    'retainer_lifecycle',
    'manual'
  )),
  is_ignored BOOLEAN NOT NULL DEFAULT FALSE,
  ignore_reason TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pulse_booking_adj_client_ym
  ON public.pulse_booking_adjustments (client_id, effective_ym);

CREATE INDEX IF NOT EXISTS idx_pulse_booking_adj_job_id
  ON public.pulse_booking_adjustments (job_id)
  WHERE job_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_booking_adj_series_id
  ON public.pulse_booking_adjustments (retainer_series_id)
  WHERE retainer_series_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_pulse_booking_adjustments_updated_at ON public.pulse_booking_adjustments;
CREATE TRIGGER trg_pulse_booking_adjustments_updated_at
  BEFORE UPDATE ON public.pulse_booking_adjustments
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_booking_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_booking_adjustments FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_booking_adjustments_deny_all_anon ON public.pulse_booking_adjustments;
CREATE POLICY pulse_booking_adjustments_deny_all_anon
  ON public.pulse_booking_adjustments
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_booking_adjustments FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_booking_adjustments TO postgres, service_role;

ALTER TABLE public.pulse_jobs
  ADD COLUMN IF NOT EXISTS exclude_from_bookings BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.pulse_jobs
  ADD COLUMN IF NOT EXISTS exclude_from_bookings_reason TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_jobs
  ADD COLUMN IF NOT EXISTS bookings_baseline_revenue NUMERIC(14,2);

ALTER TABLE public.pulse_jobs
  ADD COLUMN IF NOT EXISTS bookings_baseline_income NUMERIC(14,2);

ALTER TABLE public.pulse_jobs
  ADD COLUMN IF NOT EXISTS bookings_baseline_months INTEGER;

NOTIFY pgrst, 'reload schema';
