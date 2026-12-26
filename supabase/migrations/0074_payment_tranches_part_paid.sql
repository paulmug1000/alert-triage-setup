-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0074: UNIFIED 1:N PAYMENT TRANCHES (PART-PAID)
-- ============================================================================
-- Additive, idempotent, zero-downtime migration replacing cloned sibling rows
-- (`Part-paid (received)/(paid)` + `Part-paid (balance)`) with canonical
-- `1:N` payment/receipt tranches attached to a single parent entity:
--   1. Persisted accounting `payments` arrays on `accounting_invoices` and
--      `accounting_direct_costs` so multi-payment history is exact.
--   2. `public.pulse_payment_tranches` supporting:
--        - `ar_invoice`          -> `pulse_job_invoices.id`
--        - `ap_job_expense`      -> `pulse_job_expenses.id`
--        - `ap_contractor_entry` -> `pulse_contractor_entries.id`
--      with a strict single-parent CHECK constraint, default-deny RLS, and
--      leading-column covering indexes on every foreign key.
--
-- Pre-migration safe: runtime code probes
-- `services/paymentTranchesSchemaStatus.js` and degrades cleanly to JSONB
-- fallbacks until this migration is executed in Supabase SQL Editor.
--
-- All CREATE TABLE and ALTER TABLE ... ADD COLUMN statements remain at top
-- level so `scripts/lib/supabaseSchemaParser.mjs` indexes every column.
-- ============================================================================

-- 1. Persisted multi-payment history arrays on accounting parent records
ALTER TABLE public.accounting_invoices
  ADD COLUMN IF NOT EXISTS payments JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.accounting_direct_costs
  ADD COLUMN IF NOT EXISTS payments JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 2. Unified 1:N payment/receipt tranches table
CREATE TABLE IF NOT EXISTS public.pulse_payment_tranches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  domain TEXT NOT NULL CHECK (domain IN ('ar_invoice', 'ap_job_expense', 'ap_contractor_entry')),
  job_invoice_id UUID REFERENCES public.pulse_job_invoices(id) ON DELETE CASCADE,
  job_expense_id UUID REFERENCES public.pulse_job_expenses(id) ON DELETE CASCADE,
  contractor_entry_id UUID REFERENCES public.pulse_contractor_entries(id) ON DELETE CASCADE,
  accounting_invoice_id UUID REFERENCES public.accounting_invoices(id) ON DELETE SET NULL,
  accounting_direct_cost_id UUID REFERENCES public.accounting_direct_costs(id) ON DELETE SET NULL,
  external_payment_id TEXT NOT NULL DEFAULT '',
  tranche_index INTEGER NOT NULL DEFAULT 0,
  tranche_kind TEXT NOT NULL DEFAULT 'scheduled_instalment' CHECK (
    tranche_kind IN ('actual_settled', 'scheduled_instalment', 'remaining_balance')
  ),
  amount_net NUMERIC(14,2) NOT NULL DEFAULT 0,
  amount_vat NUMERIC(14,2) NOT NULL DEFAULT 0,
  amount_gross NUMERIC(14,2) NOT NULL DEFAULT 0,
  of_which_recharged NUMERIC(14,2) NOT NULL DEFAULT 0,
  expected_or_paid_date TEXT NOT NULL DEFAULT '',
  override_payment_date TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('paid', 'scheduled', 'overdue')),
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT pulse_payment_tranches_single_parent_chk CHECK (
    ((job_invoice_id IS NOT NULL)::int + (job_expense_id IS NOT NULL)::int + (contractor_entry_id IS NOT NULL)::int) = 1
  )
);

CREATE INDEX IF NOT EXISTS idx_pulse_payment_tranches_client
  ON public.pulse_payment_tranches (client_id, domain);

CREATE INDEX IF NOT EXISTS idx_pulse_payment_tranches_job_invoice
  ON public.pulse_payment_tranches (job_invoice_id, tranche_index);

CREATE INDEX IF NOT EXISTS idx_pulse_payment_tranches_job_expense
  ON public.pulse_payment_tranches (job_expense_id, tranche_index);

CREATE INDEX IF NOT EXISTS idx_pulse_payment_tranches_contractor_entry
  ON public.pulse_payment_tranches (contractor_entry_id, tranche_index);

CREATE INDEX IF NOT EXISTS idx_pulse_payment_tranches_acct_invoice
  ON public.pulse_payment_tranches (accounting_invoice_id);

CREATE INDEX IF NOT EXISTS idx_pulse_payment_tranches_acct_direct_cost
  ON public.pulse_payment_tranches (accounting_direct_cost_id);

DROP TRIGGER IF EXISTS trg_pulse_payment_tranches_updated_at ON public.pulse_payment_tranches;
CREATE TRIGGER trg_pulse_payment_tranches_updated_at
  BEFORE UPDATE ON public.pulse_payment_tranches
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_payment_tranches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_payment_tranches FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_payment_tranches_deny_all_anon ON public.pulse_payment_tranches;
CREATE POLICY pulse_payment_tranches_deny_all_anon
  ON public.pulse_payment_tranches
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_payment_tranches FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_payment_tranches TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
