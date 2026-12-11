-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0044: ADMIN ACCOUNTING CROSS-CHECK & BALANCE SHEET
-- ============================================================================
-- Adds two tenant-scoped tables supporting the Admin-only Accounting
-- cross-check audit workspace (`/pma?nav=crosscheck`) and background safety
-- watchdog (`accounting_cross_check_drift`):
--   1. `public.accounting_balance_sheet_snapshots`:
--      Monthly Xero / QuickBooks Balance Sheet anchor snapshots per client and
--      `YYYY-MM` period (bank accounts, AR, AP, VAT liability, Corp Tax
--      liability, Equity Dividends & Director's Loan / Drawings movements).
--   2. `public.pulse_cross_check_signoffs`:
--      Admin variance sign-offs with `signed_off_variance` baseline so alerts
--      stay suppressed unless the variance subsequently drifts by > £1.00.
--
-- Security model (AGENTS.md Rule 15):
--   - Default-deny RLS enabled + forced for `anon` and `authenticated`.
--   - Runtime access runs exclusively server-side via `service_role`.
-- ============================================================================

-- ============================================================================
-- 1. `public.accounting_balance_sheet_snapshots`
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.accounting_balance_sheet_snapshots (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  period_ym TEXT NOT NULL CHECK (period_ym ~ '^\d{4}-\d{2}$'),
  as_of_date TEXT NOT NULL DEFAULT '',
  accounting_tool TEXT NOT NULL DEFAULT '',
  basis TEXT NOT NULL DEFAULT 'Accrual',
  bank_total NUMERIC(16, 2) NOT NULL DEFAULT 0,
  bank_accounts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ar_total NUMERIC(16, 2),
  ap_total NUMERIC(16, 2),
  vat_liability NUMERIC(16, 2),
  corp_tax_liability NUMERIC(16, 2),
  dividends_equity_balance NUMERIC(16, 2),
  dividends_period_movement NUMERIC(16, 2),
  dla_balance NUMERIC(16, 2),
  dla_period_movement NUMERIC(16, 2),
  equity_accounts_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  raw_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  pulled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_accounting_bs_snapshots_client_ym
    UNIQUE (client_id, period_ym)
);

CREATE INDEX IF NOT EXISTS idx_accounting_bs_snapshots_client_ym
  ON public.accounting_balance_sheet_snapshots (client_id, period_ym);

CREATE INDEX IF NOT EXISTS idx_accounting_bs_snapshots_client_updated
  ON public.accounting_balance_sheet_snapshots (client_id, updated_at DESC);

DROP TRIGGER IF EXISTS trg_accounting_balance_sheet_snapshots_updated_at ON public.accounting_balance_sheet_snapshots;
CREATE TRIGGER trg_accounting_balance_sheet_snapshots_updated_at
  BEFORE UPDATE ON public.accounting_balance_sheet_snapshots
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.accounting_balance_sheet_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.accounting_balance_sheet_snapshots FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS accounting_bs_snapshots_deny_all_anon ON public.accounting_balance_sheet_snapshots;
CREATE POLICY accounting_bs_snapshots_deny_all_anon
  ON public.accounting_balance_sheet_snapshots
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.accounting_balance_sheet_snapshots FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.accounting_balance_sheet_snapshots TO postgres, service_role;

-- ============================================================================
-- 2. `public.pulse_cross_check_signoffs`
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.pulse_cross_check_signoffs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  period_ym TEXT NOT NULL,
  check_domain TEXT NOT NULL CHECK (
    check_domain IN ('profit_bridge', 'pnl_line', 'balance_sheet', 'job_lifetime')
  ),
  item_key TEXT NOT NULL,
  signed_off_pulse_amount NUMERIC(16, 2) NOT NULL DEFAULT 0,
  signed_off_accounting_amount NUMERIC(16, 2) NOT NULL DEFAULT 0,
  signed_off_variance NUMERIC(16, 2) NOT NULL DEFAULT 0,
  reason_tag TEXT NOT NULL DEFAULT '',
  note_text TEXT NOT NULL DEFAULT '',
  signed_off_by TEXT NOT NULL DEFAULT '',
  signed_off_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_cross_check_signoffs_key
    UNIQUE (client_id, period_ym, check_domain, item_key)
);

CREATE INDEX IF NOT EXISTS idx_pulse_cross_check_signoffs_client_ym
  ON public.pulse_cross_check_signoffs (client_id, period_ym);

CREATE INDEX IF NOT EXISTS idx_pulse_cross_check_signoffs_client_updated
  ON public.pulse_cross_check_signoffs (client_id, updated_at DESC);

DROP TRIGGER IF EXISTS trg_pulse_cross_check_signoffs_updated_at ON public.pulse_cross_check_signoffs;
CREATE TRIGGER trg_pulse_cross_check_signoffs_updated_at
  BEFORE UPDATE ON public.pulse_cross_check_signoffs
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_cross_check_signoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_cross_check_signoffs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_cross_check_signoffs_deny_all_anon ON public.pulse_cross_check_signoffs;
CREATE POLICY pulse_cross_check_signoffs_deny_all_anon
  ON public.pulse_cross_check_signoffs
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_cross_check_signoffs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_cross_check_signoffs TO postgres, service_role;
