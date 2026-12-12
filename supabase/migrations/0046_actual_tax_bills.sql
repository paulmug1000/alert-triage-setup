-- ============================================================================
-- Migration 0046: Actual Tax Bills (VAT & Corporation Tax)
-- ============================================================================
-- Re-sequenced cleanly from 0044 to eliminate version prefix collision with
-- 0044_accounting_cross_check.sql. Remains 100% idempotent.
--
-- Adds `public.pulse_tax_bills` for capturing confirmed actual VAT and
-- Corporation Tax bills with single, moved, or multi-instalment payment
-- schedules (and Transfers-mode tax pot variance / optional rebalance).
-- Extends `public.pulse_cash_adjustments` with ownership markers so auto-
-- projected self-adjusting offsets never overwrite bank-reconciled or manual
-- Cash edits.
--
-- Security model (Rule 15):
--   - Default-deny RLS enabled + forced for `anon` and `authenticated`.
--   - All runtime reads/writes run server-side via `service_role`.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.pulse_tax_bills (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  tax_type TEXT NOT NULL CHECK (tax_type IN ('vat', 'corp_tax')),
  period_key TEXT NOT NULL,
  period_start_ym TEXT NOT NULL CHECK (period_start_ym ~ '^\d{4}-\d{2}$'),
  period_end_ym TEXT NOT NULL CHECK (period_end_ym ~ '^\d{4}-\d{2}$'),
  period_label TEXT NOT NULL DEFAULT '',
  default_due_ym TEXT NOT NULL CHECK (default_due_ym ~ '^\d{4}-\d{2}$'),
  actual_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  modelled_amount_snapshot NUMERIC(14, 2),
  cashflow_mode TEXT NOT NULL DEFAULT 'standard'
    CHECK (cashflow_mode IN ('standard', 'transfers_pot_only', 'transfers_rebalance')),
  payment_schedule JSONB NOT NULL DEFAULT '[]'::jsonb,
  rebalance_schedule JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'paid')),
  source TEXT NOT NULL DEFAULT 'Client',
  reference TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  confirmed_by TEXT NOT NULL DEFAULT '',
  confirmed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_tax_bills_client_type_period UNIQUE (client_id, tax_type, period_key)
);

CREATE INDEX IF NOT EXISTS idx_pulse_tax_bills_client_type
  ON public.pulse_tax_bills (client_id, tax_type, default_due_ym);

DROP TRIGGER IF EXISTS trg_pulse_tax_bills_updated_at ON public.pulse_tax_bills;
CREATE TRIGGER trg_pulse_tax_bills_updated_at
  BEFORE UPDATE ON public.pulse_tax_bills
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_tax_bills ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_tax_bills FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_tax_bills_deny_all_anon ON public.pulse_tax_bills;
CREATE POLICY pulse_tax_bills_deny_all_anon
  ON public.pulse_tax_bills
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_tax_bills FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_tax_bills TO postgres, service_role;

-- Extend `public.pulse_cash_adjustments` with tax-bill ownership markers
ALTER TABLE public.pulse_cash_adjustments
  ADD COLUMN IF NOT EXISTS managed_by_tax_bills BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.pulse_cash_adjustments
  ADD COLUMN IF NOT EXISTS managed_tax_bill_ids JSONB NOT NULL DEFAULT '[]'::jsonb;

NOTIFY pgrst, 'reload schema';
