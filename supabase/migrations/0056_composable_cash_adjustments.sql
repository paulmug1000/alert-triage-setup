-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0056: COMPOSABLE CASHFLOW ADJUSTMENTS
-- ============================================================================
-- Replaces single-cell-offset cashflow adjustments with first-class, composable
-- adjustment records that deterministically compile into `pulse_cash_adjustments`:
--   - `public.pulse_cash_adjustment_schedules`: parent records for multi-month
--     patterns (`timing_shift`, `recurring`, `instalments`).
--   - `public.pulse_cash_adjustment_items`: individual named adjustments per
--     `(target_row_key, period_ym)` supporting `delta`, `pin_total`, `recon_pin`,
--     and legacy `formula` expressions with separate `client_note` and
--     `internal_note` visibility.
--
-- Pre-migration safe: runtime code probes table readiness via
-- `services/cashAdjustmentsSchemaStatus.js` and degrades cleanly to legacy
-- `pulse_cash_adjustments` reads before DDL is applied.
--
-- Security model (Rule 15):
--   - Default-deny RLS enabled + forced for `anon` and `authenticated`.
--   - All runtime reads/writes run server-side via `service_role`.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.pulse_cash_adjustment_schedules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  schedule_type TEXT NOT NULL CHECK (schedule_type IN ('timing_shift', 'recurring', 'instalments')),
  target_row_key TEXT NOT NULL,
  title TEXT NOT NULL,
  pipeline_scope TEXT NOT NULL DEFAULT 'both' CHECK (pipeline_scope IN ('both', 'excl_only', 'incl_only')),
  frequency TEXT NOT NULL DEFAULT 'monthly' CHECK (frequency IN ('once', 'monthly', 'quarterly', 'annual')),
  start_ym TEXT NOT NULL CHECK (start_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  end_ym TEXT CHECK (end_ym IS NULL OR end_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  default_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  total_amount NUMERIC(14,2),
  client_note TEXT NOT NULL DEFAULT '',
  internal_note TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.pulse_cash_adjustment_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  schedule_id UUID REFERENCES public.pulse_cash_adjustment_schedules(id) ON DELETE CASCADE,
  target_row_key TEXT NOT NULL,
  period_ym TEXT NOT NULL CHECK (period_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  pipeline_scope TEXT NOT NULL DEFAULT 'both' CHECK (pipeline_scope IN ('both', 'excl_only', 'incl_only')),
  effect_mode TEXT NOT NULL DEFAULT 'delta' CHECK (effect_mode IN ('delta', 'pin_total', 'recon_pin', 'formula')),
  source_kind TEXT NOT NULL DEFAULT 'manual' CHECK (
    source_kind IN ('manual', 'timing_shift', 'recurring', 'recon_override', 'legacy_backfill')
  ),
  leg_role TEXT CHECK (leg_role IS NULL OR leg_role IN ('shift_from', 'shift_to', 'instalment')),
  amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  formula_expr TEXT NOT NULL DEFAULT '',
  semantic_formula TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  client_note TEXT NOT NULL DEFAULT '',
  internal_note TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cash_adj_sched_client
  ON public.pulse_cash_adjustment_schedules (client_id, is_active);

CREATE INDEX IF NOT EXISTS idx_cash_adj_items_client_ym
  ON public.pulse_cash_adjustment_items (client_id, period_ym, target_row_key);

CREATE INDEX IF NOT EXISTS idx_cash_adj_items_schedule
  ON public.pulse_cash_adjustment_items (schedule_id)
  WHERE schedule_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_cash_adj_items_single_active_pin
  ON public.pulse_cash_adjustment_items (client_id, target_row_key, period_ym)
  WHERE is_active = TRUE AND effect_mode IN ('pin_total', 'recon_pin');

DROP TRIGGER IF EXISTS trg_pulse_cash_adj_schedules_updated_at ON public.pulse_cash_adjustment_schedules;
CREATE TRIGGER trg_pulse_cash_adj_schedules_updated_at
  BEFORE UPDATE ON public.pulse_cash_adjustment_schedules
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

DROP TRIGGER IF EXISTS trg_pulse_cash_adj_items_updated_at ON public.pulse_cash_adjustment_items;
CREATE TRIGGER trg_pulse_cash_adj_items_updated_at
  BEFORE UPDATE ON public.pulse_cash_adjustment_items
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_cash_adjustment_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_cash_adjustment_schedules FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_cash_adj_schedules_deny_all_anon ON public.pulse_cash_adjustment_schedules;
CREATE POLICY pulse_cash_adj_schedules_deny_all_anon
  ON public.pulse_cash_adjustment_schedules
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_cash_adjustment_schedules FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_cash_adjustment_schedules TO postgres, service_role;

ALTER TABLE public.pulse_cash_adjustment_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_cash_adjustment_items FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_cash_adj_items_deny_all_anon ON public.pulse_cash_adjustment_items;
CREATE POLICY pulse_cash_adj_items_deny_all_anon
  ON public.pulse_cash_adjustment_items
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_cash_adjustment_items FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_cash_adjustment_items TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
