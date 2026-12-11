-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0045: CRM SYNC FIELD & STAGE OVERRIDES
-- ============================================================================
-- Adds `public.pulse_crm_overrides` to persist self-healing manual overrides
-- forced in PMA (field edits & Pipeline <-> Confirmed stage promotions) while
-- preserving `project_code` CRM sync identity and enforcing a 14-day grace window.
--
-- Security model (AGENTS.md Rule 15):
--   - Default-deny RLS enabled + forced for `anon` and `authenticated`.
--   - Runtime access runs exclusively server-side via `service_role`.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.pulse_crm_overrides (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  project_code TEXT NOT NULL,
  project_code_norm TEXT NOT NULL,
  job_id UUID REFERENCES public.pulse_jobs(id) ON DELETE SET NULL,
  end_client_name TEXT NOT NULL DEFAULT '',
  job_name TEXT NOT NULL DEFAULT '',
  crm_tool TEXT NOT NULL DEFAULT '',
  field_overrides JSONB NOT NULL DEFAULT '{}'::jsonb,
  stage_override JSONB,
  conflict_state JSONB,
  superseded_events JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_crm_overrides_client_code
    UNIQUE (client_id, project_code_norm)
);

CREATE INDEX IF NOT EXISTS idx_pulse_crm_overrides_client_code
  ON public.pulse_crm_overrides (client_id, project_code_norm);

CREATE INDEX IF NOT EXISTS idx_pulse_crm_overrides_client_updated
  ON public.pulse_crm_overrides (client_id, updated_at DESC);

DROP TRIGGER IF EXISTS trg_pulse_crm_overrides_updated_at ON public.pulse_crm_overrides;
CREATE TRIGGER trg_pulse_crm_overrides_updated_at
  BEFORE UPDATE ON public.pulse_crm_overrides
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_crm_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_crm_overrides FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_crm_overrides_deny_all_anon ON public.pulse_crm_overrides;
CREATE POLICY pulse_crm_overrides_deny_all_anon
  ON public.pulse_crm_overrides
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_crm_overrides FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_crm_overrides TO postgres, service_role;
