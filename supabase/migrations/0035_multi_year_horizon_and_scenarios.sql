-- ============================================================================
-- PHASE 2 HORIZON EXTENSION & MULTI-YEAR SCENARIOS (Local Migration Only)
-- ============================================================================
-- 1. Dual Start Dates & Horizon Metadata on `public.tenant_key_info`
-- 2. Dynamic N-Year Storage on `pulse_financial_statements` & `pulse_vat_schedules`
-- 3. Persistent Multi-Year P&L & Cash Runway Scenarios (`public.pulse_scenarios`)
--    with default-deny RLS (`postgres` / `service_role` only, Rule 15).
-- ============================================================================

ALTER TABLE public.tenant_key_info
  ADD COLUMN IF NOT EXISTS sheet_fy_start_date TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS fy_count INTEGER NOT NULL DEFAULT 3,
  ADD COLUMN IF NOT EXISTS extended_fy_meta JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_financial_statements
  ADD COLUMN IF NOT EXISTS fy_months_by_index JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS fy_totals_by_index JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.pulse_vat_schedules
  ADD COLUMN IF NOT EXISTS fy_months_by_index JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS public.pulse_scenarios (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_private BOOLEAN NOT NULL DEFAULT false,
  is_pinned BOOLEAN NOT NULL DEFAULT false,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by_email TEXT NOT NULL DEFAULT '',
  updated_by_email TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pulse_scenarios_client_list
  ON public.pulse_scenarios (client_id, is_pinned DESC, updated_at DESC);

DROP TRIGGER IF EXISTS trg_pulse_scenarios_updated_at ON public.pulse_scenarios;
CREATE TRIGGER trg_pulse_scenarios_updated_at
  BEFORE UPDATE ON public.pulse_scenarios
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_scenarios ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_scenarios FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_scenarios_deny_all_anon ON public.pulse_scenarios;
CREATE POLICY pulse_scenarios_deny_all_anon
  ON public.pulse_scenarios
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_scenarios FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_scenarios TO postgres, service_role;
