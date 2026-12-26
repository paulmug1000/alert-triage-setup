-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0073: AP LINE ALLOCATIONS, PAYMENT TIMING &
-- CONTRACTOR COMMITMENTS
-- ============================================================================
-- Additive, idempotent, zero-downtime migration bringing Accounts Payable
-- (direct costs, supplier bills, and monthly contractors) to parity with
-- Migrations 0068 (AR invoice timing) and 0069 (AR line allocations):
--   1. Per-line supplier bill ownership (`accounting_line_ids`) on
--      `pulse_job_expenses` and `pulse_contractor_entries`, plus cross-domain
--      allocation records (`public.pulse_direct_cost_allocations`) across
--      jobs, contractors, and overheads.
--   2. 3-tier AP payment timing columns on `pulse_job_expenses`,
--      `pulse_contractor_entries`, and `accounting_direct_costs`, plus
--      `tenant_key_info.ap_payment_run_config`.
--   3. Structured recurring contractor commitments
--      (`public.pulse_contractor_commitments`) linked from
--      `pulse_contractor_entries.commitment_id`.
--
-- Pre-migration safe: runtime code probes
-- `services/apTimingAndAllocationsSchemaStatus.js` and degrades cleanly to
-- JSONB fallbacks until this migration is executed in Supabase SQL Editor.
--
-- All CREATE TABLE and ALTER TABLE ... ADD COLUMN statements remain at top
-- level so `scripts/lib/supabaseSchemaParser.mjs` indexes every column.
--
-- Security model (Rule 15):
--   - Default-deny RLS enabled + forced for `anon` and `authenticated`.
--   - All runtime reads/writes run server-side via `service_role`.
--   - Every foreign key has a covering index with the FK as leading column.
-- ============================================================================

-- 1. Per-line supplier bill ownership columns (mirroring 0069)
ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS accounting_line_ids JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS accounting_line_ids JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 2. Cross-domain supplier bill allocation records
CREATE TABLE IF NOT EXISTS public.pulse_direct_cost_allocations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  accounting_direct_cost_id UUID NOT NULL REFERENCES public.accounting_direct_costs(id) ON DELETE CASCADE,
  external_app_id TEXT NOT NULL DEFAULT '',
  accounting_line_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  target_domain TEXT NOT NULL CHECK (
    target_domain IN ('job_expense', 'contractor_entry', 'outgoing_overhead')
  ),
  job_expense_id UUID REFERENCES public.pulse_job_expenses(id) ON DELETE CASCADE,
  contractor_entry_id UUID REFERENCES public.pulse_contractor_entries(id) ON DELETE CASCADE,
  outgoing_item_id UUID REFERENCES public.pulse_outgoing_items(id) ON DELETE SET NULL,
  period_ym TEXT NOT NULL DEFAULT '',
  net_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  vat_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  gross_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  vat_applicable TEXT NOT NULL DEFAULT 'Yes',
  description TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pulse_dc_alloc_client
  ON public.pulse_direct_cost_allocations (client_id, target_domain);

CREATE INDEX IF NOT EXISTS idx_pulse_dc_alloc_acct_dc
  ON public.pulse_direct_cost_allocations (accounting_direct_cost_id);

CREATE INDEX IF NOT EXISTS idx_pulse_dc_alloc_job_expense
  ON public.pulse_direct_cost_allocations (job_expense_id);

CREATE INDEX IF NOT EXISTS idx_pulse_dc_alloc_contr_entry
  ON public.pulse_direct_cost_allocations (contractor_entry_id);

CREATE INDEX IF NOT EXISTS idx_pulse_dc_alloc_outgoing_item
  ON public.pulse_direct_cost_allocations (outgoing_item_id);

DROP TRIGGER IF EXISTS trg_pulse_direct_cost_allocations_updated_at ON public.pulse_direct_cost_allocations;
CREATE TRIGGER trg_pulse_direct_cost_allocations_updated_at
  BEFORE UPDATE ON public.pulse_direct_cost_allocations
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_direct_cost_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_direct_cost_allocations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_direct_cost_allocations_deny_all_anon ON public.pulse_direct_cost_allocations;
CREATE POLICY pulse_direct_cost_allocations_deny_all_anon
  ON public.pulse_direct_cost_allocations
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_direct_cost_allocations FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_direct_cost_allocations TO postgres, service_role;

-- 3. 3-tier AP payment timing configuration & columns (mirroring 0068)
ALTER TABLE public.tenant_key_info
  ADD COLUMN IF NOT EXISTS ap_payment_run_config JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS terms_due_date TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS terms_days_to_pay INTEGER DEFAULT NULL;

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS override_payment_date TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS override_note TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS override_status TEXT NOT NULL DEFAULT ''
    CHECK (override_status IN ('', 'active', 'lapsed'));

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS override_set_by TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS override_set_at TIMESTAMPTZ DEFAULT NULL;

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS payment_date_source TEXT NOT NULL DEFAULT ''
    CHECK (payment_date_source IN ('', 'terms', 'scheduled_run', 'override', 'lapsed_override_rolled', 'rolled', 'actual'));

ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS terms_due_date TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS override_payment_date TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS override_note TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS override_status TEXT NOT NULL DEFAULT ''
    CHECK (override_status IN ('', 'active', 'lapsed'));

ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS override_set_by TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS override_set_at TIMESTAMPTZ DEFAULT NULL;

ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS payment_date_source TEXT NOT NULL DEFAULT ''
    CHECK (payment_date_source IN ('', 'terms', 'scheduled_run', 'override', 'lapsed_override_rolled', 'rolled', 'actual'));

ALTER TABLE public.accounting_direct_costs
  ADD COLUMN IF NOT EXISTS override_payment_date TEXT NOT NULL DEFAULT '';

ALTER TABLE public.accounting_direct_costs
  ADD COLUMN IF NOT EXISTS override_note TEXT NOT NULL DEFAULT '';

ALTER TABLE public.accounting_direct_costs
  ADD COLUMN IF NOT EXISTS override_status TEXT NOT NULL DEFAULT ''
    CHECK (override_status IN ('', 'active', 'lapsed'));

ALTER TABLE public.accounting_direct_costs
  ADD COLUMN IF NOT EXISTS override_set_by TEXT NOT NULL DEFAULT '';

ALTER TABLE public.accounting_direct_costs
  ADD COLUMN IF NOT EXISTS override_set_at TIMESTAMPTZ DEFAULT NULL;

-- 4. Structured recurring contractor commitments
CREATE TABLE IF NOT EXISTS public.pulse_contractor_commitments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  outgoing_item_id UUID NOT NULL REFERENCES public.pulse_outgoing_items(id) ON DELETE CASCADE,
  supplier_match_name TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  commitment_type TEXT NOT NULL DEFAULT 'fixed_monthly'
    CHECK (commitment_type IN ('fixed_monthly', 'day_rate')),
  day_rate NUMERIC(14,2) NOT NULL DEFAULT 0,
  days_per_month NUMERIC(6,2) NOT NULL DEFAULT 0,
  monthly_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  vat_applicable TEXT NOT NULL DEFAULT 'Yes',
  invoice_timing TEXT NOT NULL DEFAULT 'Curr',
  payment_lag_days INTEGER NOT NULL DEFAULT 30,
  start_ym TEXT NOT NULL CHECK (start_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  end_ym TEXT DEFAULT NULL CHECK (end_ym IS NULL OR end_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pulse_contr_commit_client
  ON public.pulse_contractor_commitments (client_id, is_active);

CREATE INDEX IF NOT EXISTS idx_pulse_contr_commit_outgoing_item
  ON public.pulse_contractor_commitments (outgoing_item_id);

DROP TRIGGER IF EXISTS trg_pulse_contractor_commitments_updated_at ON public.pulse_contractor_commitments;
CREATE TRIGGER trg_pulse_contractor_commitments_updated_at
  BEFORE UPDATE ON public.pulse_contractor_commitments
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_contractor_commitments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_contractor_commitments FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_contractor_commitments_deny_all_anon ON public.pulse_contractor_commitments;
CREATE POLICY pulse_contractor_commitments_deny_all_anon
  ON public.pulse_contractor_commitments
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_contractor_commitments FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_contractor_commitments TO postgres, service_role;

ALTER TABLE public.pulse_contractor_entries
  ADD COLUMN IF NOT EXISTS commitment_id UUID REFERENCES public.pulse_contractor_commitments(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_contractor_entries_commitment
  ON public.pulse_contractor_entries (commitment_id);

NOTIFY pgrst, 'reload schema';
