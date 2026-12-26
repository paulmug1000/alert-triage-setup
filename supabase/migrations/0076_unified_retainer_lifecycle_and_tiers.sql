-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0076: UNIFIED RETAINER LIFECYCLE, EFFECTIVE-
-- DATED RATE TIERS, PAUSE MONTHS & DECOUPLED BILLING CADENCES
-- ============================================================================
-- Additive, idempotent, zero-downtime migration unifying Fixed and Variable
-- retainers onto `pulse_retainer_series` + `pulse_retainer_rate_tiers` +
-- `pulse_retainer_periods`.
--
-- Pre-migration safe: runtime code probes
-- `services/retainerLifecycleSchemaStatus.js` and degrades cleanly to
-- `pulse_retainer_series.metadata._rateTiers` and
-- `pulse_retainer_periods.metadata._lifecycle` until this migration is
-- executed in Supabase SQL Editor.
--
-- All CREATE TABLE and ALTER TABLE ... ADD COLUMN statements remain at top
-- level so `scripts/lib/supabaseSchemaParser.mjs` indexes every column.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.pulse_retainer_rate_tiers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  retainer_series_id UUID NOT NULL REFERENCES public.pulse_retainer_series(id) ON DELETE CASCADE,
  effective_from_ym TEXT NOT NULL CHECK (effective_from_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  effective_to_ym TEXT CHECK (effective_to_ym IS NULL OR effective_to_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  monthly_revenue NUMERIC(14,2) NOT NULL DEFAULT 0,
  monthly_direct_costs NUMERIC(14,2) NOT NULL DEFAULT 0,
  billing_interval_months INTEGER NOT NULL DEFAULT 1 CHECK (billing_interval_months IN (1, 2, 3, 6, 12)),
  billing_timing TEXT NOT NULL DEFAULT 'upfront' CHECK (billing_timing IN ('upfront', 'in_month', 'arrears')),
  invoice_send_day INTEGER NOT NULL DEFAULT 28 CHECK (invoice_send_day BETWEEN 1 AND 31),
  tier_status TEXT NOT NULL DEFAULT 'active' CHECK (tier_status IN ('active', 'paused')),
  product_line TEXT NOT NULL DEFAULT '',
  change_reason TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_retainer_rate_tiers_key UNIQUE (client_id, retainer_series_id, effective_from_ym)
);

CREATE INDEX IF NOT EXISTS idx_pulse_ret_rate_tiers_client
  ON public.pulse_retainer_rate_tiers (client_id, retainer_series_id);

CREATE INDEX IF NOT EXISTS idx_pulse_ret_rate_tiers_series
  ON public.pulse_retainer_rate_tiers (retainer_series_id, effective_from_ym);

DROP TRIGGER IF EXISTS trg_pulse_retainer_rate_tiers_updated_at ON public.pulse_retainer_rate_tiers;
CREATE TRIGGER trg_pulse_retainer_rate_tiers_updated_at
  BEFORE UPDATE ON public.pulse_retainer_rate_tiers
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_retainer_rate_tiers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_retainer_rate_tiers FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_retainer_rate_tiers_deny_all_anon ON public.pulse_retainer_rate_tiers;
CREATE POLICY pulse_retainer_rate_tiers_deny_all_anon
  ON public.pulse_retainer_rate_tiers
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_retainer_rate_tiers FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_retainer_rate_tiers TO postgres, service_role;

ALTER TABLE public.pulse_retainer_periods
  ADD COLUMN IF NOT EXISTS rate_tier_id UUID REFERENCES public.pulse_retainer_rate_tiers(id) ON DELETE SET NULL;

ALTER TABLE public.pulse_retainer_periods
  ADD COLUMN IF NOT EXISTS period_status TEXT NOT NULL DEFAULT 'active'
    CHECK (period_status IN ('active', 'paused', 'closed_pin'));

ALTER TABLE public.pulse_retainer_periods
  ADD COLUMN IF NOT EXISTS is_manual_override BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.pulse_retainer_periods
  ADD COLUMN IF NOT EXISTS billing_group_key TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_pulse_retainer_periods_rate_tier
  ON public.pulse_retainer_periods (rate_tier_id)
  WHERE rate_tier_id IS NOT NULL;

NOTIFY pgrst, 'reload schema';
