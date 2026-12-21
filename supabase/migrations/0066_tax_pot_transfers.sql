-- ============================================================================
-- Migration 0066: Manual Tax Pot Transfers
-- ============================================================================
-- Records manual mid-month transfers made from a client's operating bank
-- account into a dedicated tax savings reserve account (Transfers mode).
-- Enables hybrid tax pot adequacy tracking alongside Xero/QuickBooks
-- auto-detected transfers between the last closed month-end and today,
-- with automatic drop-off once the transfer month is closed.
--
-- Security model (AGENTS.md Rule 15):
--   - Default-deny RLS enabled + forced for `anon` and `authenticated`.
--   - All runtime reads/writes run server-side via `service_role`.
--
-- Note: Keep all CREATE TABLE statements at top level so
-- `scripts/lib/supabaseSchemaParser.mjs` indexes every table and column.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.pulse_tax_transfers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  transfer_ym TEXT NOT NULL CHECK (transfer_ym ~ '^\d{4}-\d{2}$'),
  transfer_date DATE NOT NULL,
  source_ym TEXT NOT NULL DEFAULT '' CHECK (source_ym = '' OR source_ym ~ '^\d{4}-\d{2}$'),
  amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
  account_name TEXT NOT NULL DEFAULT '',
  reference TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  recorded_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pulse_tax_transfers_client_ym
  ON public.pulse_tax_transfers (client_id, transfer_ym DESC, transfer_date DESC);

DROP TRIGGER IF EXISTS trg_pulse_tax_transfers_updated_at ON public.pulse_tax_transfers;
CREATE TRIGGER trg_pulse_tax_transfers_updated_at
  BEFORE UPDATE ON public.pulse_tax_transfers
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_tax_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_tax_transfers FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_tax_transfers_deny_all_anon ON public.pulse_tax_transfers;
CREATE POLICY pulse_tax_transfers_deny_all_anon
  ON public.pulse_tax_transfers
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_tax_transfers FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_tax_transfers TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
