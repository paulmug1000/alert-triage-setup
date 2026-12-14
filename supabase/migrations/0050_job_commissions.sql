-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0050: JOB & RETAINER COMMISSIONS (STAGE 1)
-- ============================================================================
-- Adds:
--   1. `public.pulse_job_commissions`: 1:N commission agreements attached to
--      Confirmed/Pipeline jobs or Retainer series (fixed, % of fee revenue,
--      or % of gross margin; employee, contractor, or unlinked CRM payee).
--   2. `public.pulse_job_commission_instalments`: Materialized instalment
--      schedule across all 5 payment triggers and retainer duration caps.
--   3. `public.pulse_commission_payee_aliases`: Learned CRM payee alias map
--      resolving CRM referrer/payee strings to Employees or Contractors.
--   4. Extends `public.pulse_contractor_entries` with `managed_by_commissions`
--      and `commission_instalment_id` for idempotent Outgoings/OutgNotes sync.
--
-- Security model (Rule 15):
--   - Default-deny RLS enabled + forced for `anon` and `authenticated`.
--   - All runtime reads/writes run server-side via `service_role`.
-- ============================================================================

-- ============================================================================
-- 1. PULSE JOB COMMISSIONS (Agreement definitions)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.pulse_job_commissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  job_id UUID REFERENCES public.pulse_jobs(id) ON DELETE CASCADE,
  retainer_series_id UUID REFERENCES public.pulse_retainer_series(id) ON DELETE CASCADE,
  tab_type TEXT NOT NULL DEFAULT 'confirmed' CHECK (tab_type IN ('confirmed', 'pipeline')),
  payee_type TEXT NOT NULL DEFAULT 'contractor' CHECK (payee_type IN ('employee', 'contractor', 'unlinked')),
  employee_id UUID REFERENCES public.pulse_employees(id) ON DELETE SET NULL,
  outgoing_item_id UUID REFERENCES public.pulse_outgoing_items(id) ON DELETE SET NULL,
  payee_display_name TEXT NOT NULL DEFAULT '',
  calc_basis TEXT NOT NULL DEFAULT 'pct_fee_revenue'
    CHECK (calc_basis IN ('fixed_amount', 'pct_fee_revenue', 'pct_gross_margin')),
  rate_pct NUMERIC(10, 6) NOT NULL DEFAULT 0,
  fixed_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  payment_trigger TEXT NOT NULL DEFAULT 'on_client_payment'
    CHECK (payment_trigger IN ('on_confirmation', 'on_client_payment', 'on_client_invoice', 'monthly_spread', 'custom_split')),
  spread_months INTEGER NOT NULL DEFAULT 1 CHECK (spread_months >= 1 AND spread_months <= 120),
  spread_anchor TEXT NOT NULL DEFAULT 'confirmation'
    CHECK (spread_anchor IN ('confirmation', 'job_start', 'first_invoice')),
  retainer_duration_mode TEXT NOT NULL DEFAULT 'ongoing'
    CHECK (retainer_duration_mode IN ('ongoing', 'first_x_months', 'one_off')),
  retainer_duration_months INTEGER
    CHECK (retainer_duration_months IS NULL OR (retainer_duration_months >= 1 AND retainer_duration_months <= 120)),
  timing_override_mode TEXT NOT NULL DEFAULT 'inherit'
    CHECK (timing_override_mode IN ('inherit', 'same_month', 'next_month', 'cutoff_day', 'days_after_trigger')),
  timing_cutoff_day INTEGER
    CHECK (timing_cutoff_day IS NULL OR (timing_cutoff_day >= 1 AND timing_cutoff_day <= 31)),
  timing_lag_days INTEGER
    CHECK (timing_lag_days IS NULL OR (timing_lag_days >= 0 AND timing_lag_days <= 365)),
  custom_schedule JSONB NOT NULL DEFAULT '[]'::jsonb,
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'crm', 'lead_source_rule')),
  crm_locked BOOLEAN NOT NULL DEFAULT FALSE,
  crm_raw_payee TEXT NOT NULL DEFAULT '',
  crm_raw_rate TEXT NOT NULL DEFAULT '',
  crm_raw_terms TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_pulse_job_commissions_anchor CHECK (job_id IS NOT NULL OR retainer_series_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_pulse_job_commissions_client_tab
  ON public.pulse_job_commissions (client_id, tab_type);

CREATE INDEX IF NOT EXISTS idx_pulse_job_commissions_job
  ON public.pulse_job_commissions (job_id)
  WHERE job_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_job_commissions_series
  ON public.pulse_job_commissions (retainer_series_id)
  WHERE retainer_series_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_job_commissions_employee
  ON public.pulse_job_commissions (employee_id)
  WHERE employee_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_job_commissions_outgoing
  ON public.pulse_job_commissions (outgoing_item_id)
  WHERE outgoing_item_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_pulse_job_commissions_updated_at ON public.pulse_job_commissions;
CREATE TRIGGER trg_pulse_job_commissions_updated_at
  BEFORE UPDATE ON public.pulse_job_commissions
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_job_commissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_job_commissions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_job_commissions_deny_all_anon ON public.pulse_job_commissions;
CREATE POLICY pulse_job_commissions_deny_all_anon
  ON public.pulse_job_commissions
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_job_commissions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_job_commissions TO postgres, service_role;

-- ============================================================================
-- 2. PULSE JOB COMMISSION INSTALMENTS (Materialized payout schedule)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.pulse_job_commission_instalments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  commission_id UUID NOT NULL REFERENCES public.pulse_job_commissions(id) ON DELETE CASCADE,
  job_id UUID REFERENCES public.pulse_jobs(id) ON DELETE CASCADE,
  retainer_period_id UUID REFERENCES public.pulse_retainer_periods(id) ON DELETE SET NULL,
  job_invoice_id UUID REFERENCES public.pulse_job_invoices(id) ON DELETE SET NULL,
  accounting_direct_cost_id UUID REFERENCES public.accounting_direct_costs(id) ON DELETE SET NULL,
  instalment_index INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('pipeline', 'scheduled', 'payable', 'invoiced', 'paid', 'cancelled')),
  trigger_date TEXT NOT NULL DEFAULT '',
  scheduled_ym TEXT NOT NULL CHECK (scheduled_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  payment_date TEXT NOT NULL DEFAULT '',
  unweighted_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  likelihood_pct NUMERIC(10, 6) NOT NULL DEFAULT 1,
  effective_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  is_manual_override BOOLEAN NOT NULL DEFAULT FALSE,
  override_ym TEXT NOT NULL DEFAULT '',
  override_payment_date TEXT NOT NULL DEFAULT '',
  override_amount NUMERIC(14, 2),
  paid_month_ym TEXT NOT NULL DEFAULT '',
  paid_date TEXT NOT NULL DEFAULT '',
  external_bill_id TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pulse_job_commission_instalments_comm
  ON public.pulse_job_commission_instalments (commission_id, instalment_index);

CREATE INDEX IF NOT EXISTS idx_pulse_job_commission_instalments_client_ym
  ON public.pulse_job_commission_instalments (client_id, scheduled_ym, status);

CREATE INDEX IF NOT EXISTS idx_pulse_job_commission_instalments_job
  ON public.pulse_job_commission_instalments (job_id)
  WHERE job_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_job_commission_instalments_invoice
  ON public.pulse_job_commission_instalments (job_invoice_id)
  WHERE job_invoice_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_pulse_job_commission_instalments_updated_at ON public.pulse_job_commission_instalments;
CREATE TRIGGER trg_pulse_job_commission_instalments_updated_at
  BEFORE UPDATE ON public.pulse_job_commission_instalments
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_job_commission_instalments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_job_commission_instalments FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_job_commission_instalments_deny_all_anon ON public.pulse_job_commission_instalments;
CREATE POLICY pulse_job_commission_instalments_deny_all_anon
  ON public.pulse_job_commission_instalments
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_job_commission_instalments FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_job_commission_instalments TO postgres, service_role;

-- ============================================================================
-- 3. PULSE COMMISSION PAYEE ALIASES (Learned CRM payee resolution)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.pulse_commission_payee_aliases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  alias_normalized TEXT NOT NULL,
  alias_raw TEXT NOT NULL DEFAULT '',
  payee_type TEXT NOT NULL CHECK (payee_type IN ('employee', 'contractor')),
  employee_id UUID REFERENCES public.pulse_employees(id) ON DELETE CASCADE,
  outgoing_item_id UUID REFERENCES public.pulse_outgoing_items(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_commission_payee_aliases UNIQUE (client_id, alias_normalized)
);

CREATE INDEX IF NOT EXISTS idx_pulse_commission_payee_aliases_type
  ON public.pulse_commission_payee_aliases (client_id, payee_type);

DROP TRIGGER IF EXISTS trg_pulse_commission_payee_aliases_updated_at ON public.pulse_commission_payee_aliases;
CREATE TRIGGER trg_pulse_commission_payee_aliases_updated_at
  BEFORE UPDATE ON public.pulse_commission_payee_aliases
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_commission_payee_aliases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_commission_payee_aliases FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_commission_payee_aliases_deny_all_anon ON public.pulse_commission_payee_aliases;
CREATE POLICY pulse_commission_payee_aliases_deny_all_anon
  ON public.pulse_commission_payee_aliases
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_commission_payee_aliases FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_commission_payee_aliases TO postgres, service_role;

-- ============================================================================
-- 4. EXTEND `public.pulse_contractor_entries` WITH COMMISSION LINKAGE
-- ============================================================================
ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS managed_by_commissions BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS commission_instalment_id UUID REFERENCES public.pulse_job_commission_instalments(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_contractor_entries_comm_inst
  ON public.pulse_contractor_entries (commission_instalment_id)
  WHERE commission_instalment_id IS NOT NULL;

NOTIFY pgrst, 'reload schema';
