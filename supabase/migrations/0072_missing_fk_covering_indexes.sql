-- ============================================================================
-- MIGRATION 0072: Missing Foreign Key Covering Indexes
-- ============================================================================
-- Adds partial B-tree indexes (leading FK column) on the 7 active foreign-key
-- columns identified by the Sweep 3 Postgres catalog & migration audit so
-- parent DELETE/UPDATE cascades avoid full sequential scans.
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_tenant_integrations_client_id
  ON public.tenant_integrations (client_id)
  WHERE client_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_client_setup_state_client_id
  ON public.client_setup_state (client_id)
  WHERE client_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_crm_overrides_job_id
  ON public.pulse_crm_overrides (job_id)
  WHERE job_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_job_commission_instalments_retainer_period
  ON public.pulse_job_commission_instalments (retainer_period_id)
  WHERE retainer_period_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_job_commission_instalments_direct_cost
  ON public.pulse_job_commission_instalments (accounting_direct_cost_id)
  WHERE accounting_direct_cost_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_commission_payee_aliases_employee
  ON public.pulse_commission_payee_aliases (employee_id)
  WHERE employee_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_commission_payee_aliases_outgoing_item
  ON public.pulse_commission_payee_aliases (outgoing_item_id)
  WHERE outgoing_item_id IS NOT NULL;

NOTIFY pgrst, 'reload schema';
