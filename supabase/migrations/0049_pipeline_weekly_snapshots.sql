-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0049: WEEKLY PIPELINE SNAPSHOTS & ITEMS
-- ============================================================================
-- Captures weekly open-pipeline snapshots (weighted & unweighted, revenue &
-- income modes, plus current-FY New Business to Find coverage context) and
-- compact deal-level snapshot rows for cross-filtering and week-on-week
-- movement analysis (Added, Won, Lost/Removed, Adjusted).
--
-- Security model (Rule 15):
-- 1. Row-Level Security (RLS) is enabled and forced with default-deny policies
--    for `anon` and `authenticated`; runtime access passes through Next.js API
--    routes using `service_role`.
-- 2. `pulse_pipeline_snapshot_items.job_id` intentionally has NO foreign key to
--    `pulse_jobs(id)` so deleted/lost pipeline deals remain preserved in
--    historical snapshots.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.pulse_pipeline_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  week_start_date TEXT NOT NULL CHECK (week_start_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  capture_source TEXT NOT NULL DEFAULT 'weekly_cron' CHECK (capture_source IN ('weekly_cron', 'initial_seed', 'manual')),
  revenue_or_income_mode TEXT NOT NULL DEFAULT 'Revenue',
  no_end_date_retainer_months INTEGER NOT NULL DEFAULT 18,
  deal_count INTEGER NOT NULL DEFAULT 0,
  project_count INTEGER NOT NULL DEFAULT 0,
  retainer_count INTEGER NOT NULL DEFAULT 0,
  unweighted_revenue NUMERIC(14, 2) NOT NULL DEFAULT 0,
  weighted_revenue NUMERIC(14, 2) NOT NULL DEFAULT 0,
  unweighted_income NUMERIC(14, 2) NOT NULL DEFAULT 0,
  weighted_income NUMERIC(14, 2) NOT NULL DEFAULT 0,
  retainer_monthly_unweighted_revenue NUMERIC(14, 2) NOT NULL DEFAULT 0,
  retainer_monthly_weighted_revenue NUMERIC(14, 2) NOT NULL DEFAULT 0,
  retainer_monthly_unweighted_income NUMERIC(14, 2) NOT NULL DEFAULT 0,
  retainer_monthly_weighted_income NUMERIC(14, 2) NOT NULL DEFAULT 0,
  nb_to_find_fy_label TEXT NOT NULL DEFAULT '',
  nb_to_find_fy_remaining NUMERIC(14, 2),
  pipeline_in_fy_weighted NUMERIC(14, 2),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, week_start_date)
);

CREATE INDEX IF NOT EXISTS idx_pulse_pipeline_snapshots_client_week
  ON public.pulse_pipeline_snapshots (client_id, week_start_date DESC);

DROP TRIGGER IF EXISTS trg_pulse_pipeline_snapshots_updated_at ON public.pulse_pipeline_snapshots;
CREATE TRIGGER trg_pulse_pipeline_snapshots_updated_at
  BEFORE UPDATE ON public.pulse_pipeline_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_pipeline_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_pipeline_snapshots FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_pipeline_snapshots_deny_all_anon ON public.pulse_pipeline_snapshots;
CREATE POLICY pulse_pipeline_snapshots_deny_all_anon
  ON public.pulse_pipeline_snapshots
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_pipeline_snapshots FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_pipeline_snapshots TO postgres, service_role;

CREATE TABLE IF NOT EXISTS public.pulse_pipeline_snapshot_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  snapshot_id UUID NOT NULL REFERENCES public.pulse_pipeline_snapshots(id) ON DELETE CASCADE,
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  week_start_date TEXT NOT NULL,
  job_id UUID,
  deal_fingerprint TEXT NOT NULL DEFAULT '',
  customer_name TEXT NOT NULL DEFAULT '',
  job_name TEXT NOT NULL DEFAULT '',
  project_code TEXT NOT NULL DEFAULT '',
  job_type TEXT NOT NULL DEFAULT '',
  product_line TEXT NOT NULL DEFAULT '',
  lead_source TEXT NOT NULL DEFAULT '',
  lead_owner TEXT NOT NULL DEFAULT '',
  date_added TEXT NOT NULL DEFAULT '',
  start_date TEXT NOT NULL DEFAULT '',
  end_date TEXT NOT NULL DEFAULT '',
  no_end_date BOOLEAN NOT NULL DEFAULT FALSE,
  contract_months NUMERIC(10, 2) NOT NULL DEFAULT 0,
  likelihood_pct NUMERIC(10, 6) NOT NULL DEFAULT 0,
  monthly_revenue NUMERIC(14, 2),
  monthly_income NUMERIC(14, 2),
  unweighted_revenue NUMERIC(14, 2) NOT NULL DEFAULT 0,
  weighted_revenue NUMERIC(14, 2) NOT NULL DEFAULT 0,
  unweighted_income NUMERIC(14, 2) NOT NULL DEFAULT 0,
  weighted_income NUMERIC(14, 2) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pulse_pipeline_snapshot_items_snapshot
  ON public.pulse_pipeline_snapshot_items (snapshot_id);

CREATE INDEX IF NOT EXISTS idx_pulse_pipeline_snapshot_items_client_week
  ON public.pulse_pipeline_snapshot_items (client_id, week_start_date);

DROP TRIGGER IF EXISTS trg_pulse_pipeline_snapshot_items_updated_at ON public.pulse_pipeline_snapshot_items;
CREATE TRIGGER trg_pulse_pipeline_snapshot_items_updated_at
  BEFORE UPDATE ON public.pulse_pipeline_snapshot_items
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_pipeline_snapshot_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_pipeline_snapshot_items FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_pipeline_snapshot_items_deny_all_anon ON public.pulse_pipeline_snapshot_items;
CREATE POLICY pulse_pipeline_snapshot_items_deny_all_anon
  ON public.pulse_pipeline_snapshot_items
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_pipeline_snapshot_items FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_pipeline_snapshot_items TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
