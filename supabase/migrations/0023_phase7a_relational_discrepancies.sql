-- ============================================================================
-- MIGRATION 0023: Phase 7A — Relational Discrepancy Engine
-- ============================================================================
-- Adds `clients.comparison_exec_mode` (`'grid_virtual' | 'shadow' | 'relational'`)
-- and `public.pulse_discrepancies` to compute & query InvComp, DirComp, and
-- CRMComp comparison alerts natively from typed Postgres tables rather than
-- persisting multi-MB 2D helper & comparison JSONB grids.
-- ============================================================================

ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS comparison_exec_mode TEXT NOT NULL DEFAULT 'grid_virtual';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'clients_comparison_exec_mode_check'
      AND conrelid = 'public.clients'::regclass
  ) THEN
    ALTER TABLE public.clients
      ADD CONSTRAINT clients_comparison_exec_mode_check
      CHECK (comparison_exec_mode IN ('grid_virtual', 'shadow', 'relational'));
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS public.pulse_discrepancies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL,
  domain TEXT NOT NULL CHECK (domain IN ('inv', 'dir', 'crm')),
  crm_mode TEXT NOT NULL DEFAULT '' CHECK (crm_mode IN ('', 'Pipeline', 'Confirmed')),
  side TEXT NOT NULL CHECK (side IN ('app_vs_pulse', 'pulse_vs_app', 'meta')),
  row_index INTEGER NOT NULL DEFAULT 0,
  entity_key TEXT NOT NULL DEFAULT '',
  job_id UUID REFERENCES public.pulse_jobs(id) ON DELETE SET NULL,
  accounting_id UUID,
  crm_deal_id UUID REFERENCES public.crm_deals_raw(id) ON DELETE SET NULL,
  is_flagged BOOLEAN NOT NULL DEFAULT FALSE,
  discrepancy_flags JSONB NOT NULL DEFAULT '{}'::jsonb,
  app_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  pulse_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  action_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  ignored BOOLEAN NOT NULL DEFAULT FALSE,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, domain, crm_mode, side, row_index)
);

CREATE INDEX IF NOT EXISTS idx_pulse_discrepancies_client_domain_flagged
  ON public.pulse_discrepancies (client_id, domain, crm_mode, side)
  WHERE is_flagged = TRUE;

CREATE INDEX IF NOT EXISTS idx_pulse_discrepancies_entity_key
  ON public.pulse_discrepancies (client_id, domain, entity_key);

DROP TRIGGER IF EXISTS trg_pulse_discrepancies_updated_at
  ON public.pulse_discrepancies;
CREATE TRIGGER trg_pulse_discrepancies_updated_at
  BEFORE UPDATE ON public.pulse_discrepancies
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_discrepancies ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_discrepancies_deny_public_access
  ON public.pulse_discrepancies;
CREATE POLICY pulse_discrepancies_deny_public_access
  ON public.pulse_discrepancies
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_discrepancies FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_discrepancies TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
