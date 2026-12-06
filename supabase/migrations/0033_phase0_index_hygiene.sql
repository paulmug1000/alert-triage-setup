-- ============================================================================
-- MIGRATION 0033: Phase 0 Index Hygiene (Drop Redundant, Add Hot-Path & FK)
-- ============================================================================
-- 1. Drops 14 redundant B-tree indexes already covered by UNIQUE constraints
--    with identical leading columns.
-- 2. Recreates `idx_pulse_automation_logs_client_seq` with `(client_id, sort_seq DESC, id DESC)`.
-- 3. Adds critical missing `(client_id, id)` pagination indexes on
--    `pulse_job_invoices`, `pulse_job_expenses`, and `pulse_notes`, plus
--    `(client_id, side)` and FK indexes on `pulse_discrepancies`.
-- ============================================================================

-- 1. Drop redundant B-tree indexes covered by UNIQUE constraints
DROP INDEX IF EXISTS public.idx_pulse_job_monthly_rollups_client_id;
DROP INDEX IF EXISTS public.idx_pulse_job_monthly_rollups_client_month;
DROP INDEX IF EXISTS public.idx_pulse_year0_lines_client_id;
DROP INDEX IF EXISTS public.idx_pulse_financial_statements_client_type;
DROP INDEX IF EXISTS public.idx_pulse_financial_statements_client_type_row;
DROP INDEX IF EXISTS public.idx_pulse_vat_schedules_client_id;
DROP INDEX IF EXISTS public.idx_pulse_vat_schedules_client_row;
DROP INDEX IF EXISTS public.idx_pulse_cashflow_lines_client_id;
DROP INDEX IF EXISTS public.idx_pulse_cashflow_lines_client_row;
DROP INDEX IF EXISTS public.idx_pulse_cash_bank_balances_client;
DROP INDEX IF EXISTS public.idx_pulse_client_tab_blueprints_client_id;
DROP INDEX IF EXISTS public.idx_pulse_master_comparisons_client_id;
DROP INDEX IF EXISTS public.idx_bank_recon_periods_client_id_month;
DROP INDEX IF EXISTS public.idx_bank_recon_items_client_id_month;

-- 2. Recreate `idx_pulse_automation_logs_client_seq` with id tie-breaker
DROP INDEX IF EXISTS public.idx_pulse_automation_logs_client_seq;
CREATE INDEX IF NOT EXISTS idx_pulse_automation_logs_client_seq
  ON public.pulse_automation_logs (client_id, sort_seq DESC, id DESC);

-- 3. Add missing hot-path pagination & foreign-key indexes
CREATE INDEX IF NOT EXISTS idx_pulse_job_invoices_client_id_id
  ON public.pulse_job_invoices (client_id, id);

CREATE INDEX IF NOT EXISTS idx_pulse_job_expenses_client_id_id
  ON public.pulse_job_expenses (client_id, id);

CREATE INDEX IF NOT EXISTS idx_pulse_notes_client_id_id
  ON public.pulse_notes (client_id, id)
  WHERE client_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_discrepancies_client_side
  ON public.pulse_discrepancies (client_id, side);

CREATE INDEX IF NOT EXISTS idx_pulse_discrepancies_job_invoice_id
  ON public.pulse_discrepancies (job_invoice_id)
  WHERE job_invoice_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_discrepancies_job_expense_id
  ON public.pulse_discrepancies (job_expense_id)
  WHERE job_expense_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_discrepancies_outgoing_item_id
  ON public.pulse_discrepancies (outgoing_item_id)
  WHERE outgoing_item_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_discrepancies_contractor_entry_id
  ON public.pulse_discrepancies (contractor_entry_id)
  WHERE contractor_entry_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_discrepancies_retainer_period_id
  ON public.pulse_discrepancies (retainer_period_id)
  WHERE retainer_period_id IS NOT NULL;
