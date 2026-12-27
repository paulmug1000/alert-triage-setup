-- Migration 0084: Additive pagination indexes for high-volume relational tables
-- Eliminates in-memory sorts during `.eq("client_id", ...).order("id", { ascending: true })`
-- pagination in recalcs, comparisons, and background watchdogs.

CREATE INDEX IF NOT EXISTS idx_pulse_job_period_rec_client_scen_id
  ON public.pulse_job_period_recognitions (client_id, scenario_id, id);

CREATE INDEX IF NOT EXISTS idx_accounting_direct_costs_client_id_id
  ON public.accounting_direct_costs (client_id, id);

CREATE INDEX IF NOT EXISTS idx_accounting_invoices_client_id_id
  ON public.accounting_invoices (client_id, id);

CREATE INDEX IF NOT EXISTS idx_pulse_jobs_client_id_id
  ON public.pulse_jobs (client_id, id);
