-- ============================================================================
-- Migration 0099: Graduated Matching & Triage Learning Affinities
-- ============================================================================
-- Stores tenant-isolated learned & explicitly pinned matching affinities
-- across Domains A-D:
--   - A: invoice_contact_to_client
--   - B: supplier_to_contractor
--   - C: supplier_to_destination, supplier_to_job_target,
--        supplier_phrase_to_target
--   - D: invoice_line_to_target, party_vat_default, recurring_alert_ignore
--
-- Security model (AGENTS.md Rule 15):
--   - Default-deny RLS enabled + forced for `anon` and `authenticated`.
--   - Runtime access runs exclusively server-side via `service_role`.
--
-- Note: Keep CREATE TABLE at top level so `scripts/lib/supabaseSchemaParser.mjs`
-- indexes every column cleanly.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.pulse_matching_affinities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  affinity_kind TEXT NOT NULL CHECK (
    affinity_kind IN (
      'invoice_contact_to_client',
      'supplier_to_contractor',
      'supplier_to_destination',
      'supplier_to_job_target',
      'supplier_phrase_to_target',
      'invoice_line_to_target',
      'party_vat_default',
      'recurring_alert_ignore'
    )
  ),
  source_key TEXT NOT NULL,
  source_display TEXT NOT NULL DEFAULT '',
  context_key TEXT NOT NULL DEFAULT '',
  context_display TEXT NOT NULL DEFAULT '',
  target_kind TEXT NOT NULL CHECK (
    target_kind IN (
      'pulse_client',
      'outgoing_contractor',
      'expense_destination',
      'retainer_series',
      'var_retainer_series',
      'pulse_client_job',
      'vat_applicable',
      'ignore_policy'
    )
  ),
  target_key TEXT NOT NULL,
  target_display TEXT NOT NULL DEFAULT '',
  target_job_id UUID REFERENCES public.pulse_jobs(id) ON DELETE SET NULL,
  target_retainer_series_id UUID REFERENCES public.pulse_retainer_series(id) ON DELETE SET NULL,
  target_outgoing_item_id UUID REFERENCES public.pulse_outgoing_items(id) ON DELETE SET NULL,
  target_client_name TEXT NOT NULL DEFAULT '',
  target_series_name TEXT NOT NULL DEFAULT '',
  positive_count INTEGER NOT NULL DEFAULT 1,
  negative_count INTEGER NOT NULL DEFAULT 0,
  is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  origin TEXT NOT NULL DEFAULT 'learned' CHECK (origin IN ('learned', 'explicit_rule', 'backfill')),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_matched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_matching_affinities_tuple
    UNIQUE (client_id, affinity_kind, source_key, context_key, target_kind, target_key)
);

CREATE INDEX IF NOT EXISTS idx_pulse_matching_affinities_client_active_kind
  ON public.pulse_matching_affinities (client_id, is_active, affinity_kind);

CREATE INDEX IF NOT EXISTS idx_pulse_matching_affinities_client_kind_source
  ON public.pulse_matching_affinities (client_id, affinity_kind, source_key);

CREATE INDEX IF NOT EXISTS idx_pulse_matching_affinities_target_job_id
  ON public.pulse_matching_affinities (target_job_id)
  WHERE target_job_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_matching_affinities_target_series_id
  ON public.pulse_matching_affinities (target_retainer_series_id)
  WHERE target_retainer_series_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_matching_affinities_target_outgoing_id
  ON public.pulse_matching_affinities (target_outgoing_item_id)
  WHERE target_outgoing_item_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_pulse_matching_affinities_updated_at ON public.pulse_matching_affinities;
CREATE TRIGGER trg_pulse_matching_affinities_updated_at
  BEFORE UPDATE ON public.pulse_matching_affinities
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_matching_affinities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_matching_affinities FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_matching_affinities_deny_all_anon ON public.pulse_matching_affinities;
CREATE POLICY pulse_matching_affinities_deny_all_anon
  ON public.pulse_matching_affinities
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_matching_affinities FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_matching_affinities TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
