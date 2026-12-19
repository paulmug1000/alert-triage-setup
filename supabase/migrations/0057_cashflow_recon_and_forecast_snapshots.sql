-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0057: CASHFLOW RECON DECOUPLING & SNAPSHOTS
-- ============================================================================
-- Phase 2 of the Cashflow Forecasting overhaul:
--   1. Extends `public.pulse_cash_adjustment_items`:
--      - Adds `metadata JSONB NOT NULL DEFAULT '{}'::jsonb` for EoM recon
--        provenance snapshots (`modelledBaseSnapshot`, `permanentFxImpact`,
--        `sourcePeriodYm`, `reconKind`, `offsetMode`,
--        `unreconciledFingerprints`, etc.).
--      - Widens `source_kind` CHECK constraint to include `recon_carryover`
--        and `commission_auto`.
--   2. Creates `public.pulse_cashflow_snapshots` storing `month_start` and
--      `pre_recon` forecast baselines for Forecast vs Actuals tracking.
--
-- Pre-migration safe: runtime code probes `itemsMetadataReady` and
-- `snapshotsTableReady` via `services/cashAdjustmentsSchemaStatus.js` and
-- `services/cashflowSnapshotsSchemaStatus.js`, degrading gracefully if this
-- migration has not yet been applied in Supabase.
--
-- Security model (Rule 15):
--   - Default-deny RLS enabled + forced for `anon` and `authenticated`.
--   - All runtime reads/writes run server-side via `service_role`.
-- ============================================================================

ALTER TABLE public.pulse_cash_adjustment_items
  ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_cash_adjustment_items
  DROP CONSTRAINT IF EXISTS pulse_cash_adjustment_items_source_kind_check;

ALTER TABLE public.pulse_cash_adjustment_items
  ADD CONSTRAINT pulse_cash_adjustment_items_source_kind_check CHECK (
    source_kind IN (
      'manual',
      'timing_shift',
      'recurring',
      'recon_override',
      'recon_carryover',
      'legacy_backfill',
      'commission_auto'
    )
  );

CREATE TABLE IF NOT EXISTS public.pulse_cashflow_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  period_ym TEXT NOT NULL CHECK (period_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  snapshot_kind TEXT NOT NULL CHECK (snapshot_kind IN ('month_start', 'pre_recon')),
  opening_balance_excl NUMERIC(14,2) NOT NULL DEFAULT 0,
  net_movement_excl NUMERIC(14,2) NOT NULL DEFAULT 0,
  closing_balance_excl NUMERIC(14,2) NOT NULL DEFAULT 0,
  opening_balance_incl NUMERIC(14,2) NOT NULL DEFAULT 0,
  net_movement_incl NUMERIC(14,2) NOT NULL DEFAULT 0,
  closing_balance_incl NUMERIC(14,2) NOT NULL DEFAULT 0,
  category_breakdown JSONB NOT NULL DEFAULT '{}'::jsonb,
  captured_by TEXT NOT NULL DEFAULT 'system',
  captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, period_ym, snapshot_kind)
);

CREATE INDEX IF NOT EXISTS idx_pulse_cashflow_snapshots_client_ym
  ON public.pulse_cashflow_snapshots (client_id, period_ym);

DROP TRIGGER IF EXISTS trg_pulse_cashflow_snapshots_updated_at ON public.pulse_cashflow_snapshots;
CREATE TRIGGER trg_pulse_cashflow_snapshots_updated_at
  BEFORE UPDATE ON public.pulse_cashflow_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_cashflow_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_cashflow_snapshots FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_cashflow_snapshots_deny_all_anon ON public.pulse_cashflow_snapshots;
CREATE POLICY pulse_cashflow_snapshots_deny_all_anon
  ON public.pulse_cashflow_snapshots
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_cashflow_snapshots FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_cashflow_snapshots TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
