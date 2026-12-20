-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0061: RELATIONAL PULSE ALERTS & SHADOW MODE
-- ============================================================================
-- Introduces `public.pulse_alerts` with dual-key identity:
--   - `UNIQUE (client_id, alert_type, subject_key)` for rename-proof and
--     row-shift-proof entity identity.
--   - `condition_hash` / `handled_condition_hash` for value-change detection.
--   - `legacy_fingerprint_hash` bridge for 1-to-1 shadow parity comparison.
--   - Typed nullable entity foreign keys (`ON DELETE SET NULL`) for indexed
--     auto-resolution and unassign-reopen without summary regex scanning.
--
-- Adds `public.clients.alerts_exec_mode` (default 'legacy') for per-tenant
-- staged cutover ('legacy' | 'shadow' | 'relational_read' | 'relational_only').
--
-- Adds FK / snooze link columns on `public.pma_tasks` (`client_id`,
-- `alert_id`, `subject_key`, `snoozed_until_ts`).
--
-- Security model (AGENTS.md Rule 15):
--   - Default-deny RLS enabled + forced for `anon` and `authenticated`.
--   - Runtime access runs exclusively server-side via `service_role`.
--
-- Note: Keep all CREATE TABLE and ALTER TABLE ... ADD COLUMN statements at
-- top level so `scripts/lib/supabaseSchemaParser.mjs` indexes them cleanly.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.pulse_alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'discrepancy' CHECK (category IN ('discrepancy', 'proactive', 'info')),
  alert_type TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  condition_hash TEXT NOT NULL DEFAULT '',
  handled_condition_hash TEXT NOT NULL DEFAULT '',
  legacy_fingerprint_hash TEXT NOT NULL DEFAULT '',
  legacy_alert_key TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK (
    status IN (
      'active',
      'pending_automation',
      'snoozed',
      'snoozed_resolved',
      'ignored',
      'accepted',
      'auto_resolved'
    )
  ),
  alert_summary TEXT NOT NULL DEFAULT '',
  ignore_reason TEXT NOT NULL DEFAULT '',
  previous_ignore_reason JSONB,
  previous_ack_info JSONB,
  review_after_date TEXT NOT NULL DEFAULT '',
  snoozed_until TIMESTAMPTZ,
  task_note TEXT NOT NULL DEFAULT '',
  further_notes JSONB NOT NULL DEFAULT '[]'::jsonb,
  job_id UUID REFERENCES public.pulse_jobs(id) ON DELETE SET NULL,
  secondary_job_id UUID REFERENCES public.pulse_jobs(id) ON DELETE SET NULL,
  job_invoice_id UUID REFERENCES public.pulse_job_invoices(id) ON DELETE SET NULL,
  job_expense_id UUID REFERENCES public.pulse_job_expenses(id) ON DELETE SET NULL,
  retainer_series_id UUID REFERENCES public.pulse_retainer_series(id) ON DELETE SET NULL,
  retainer_period_id UUID REFERENCES public.pulse_retainer_periods(id) ON DELETE SET NULL,
  outgoing_item_id UUID REFERENCES public.pulse_outgoing_items(id) ON DELETE SET NULL,
  contractor_entry_id UUID REFERENCES public.pulse_contractor_entries(id) ON DELETE SET NULL,
  employee_id UUID REFERENCES public.pulse_employees(id) ON DELETE SET NULL,
  accounting_invoice_id UUID REFERENCES public.accounting_invoices(id) ON DELETE SET NULL,
  accounting_direct_cost_id UUID REFERENCES public.accounting_direct_costs(id) ON DELETE SET NULL,
  crm_deal_id UUID REFERENCES public.crm_deals_raw(id) ON DELETE SET NULL,
  period_ym TEXT NOT NULL DEFAULT '',
  beyond_legacy_grid_cap BOOLEAN NOT NULL DEFAULT FALSE,
  auto_resolved_reason TEXT NOT NULL DEFAULT '',
  was_accepted BOOLEAN NOT NULL DEFAULT FALSE,
  permanently_ignored_in_inbox BOOLEAN NOT NULL DEFAULT FALSE,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  history JSONB NOT NULL DEFAULT '[]'::jsonb,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_rechecked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actioned_at TIMESTAMPTZ,
  actioned_by_email TEXT NOT NULL DEFAULT '',
  actioned_by_name TEXT NOT NULL DEFAULT '',
  action_kind TEXT NOT NULL DEFAULT '',
  action_taken TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_alerts_client_type_subject UNIQUE (client_id, alert_type, subject_key)
);

CREATE INDEX IF NOT EXISTS idx_pulse_alerts_client_status_cat
  ON public.pulse_alerts (client_id, status, category);

CREATE INDEX IF NOT EXISTS idx_pulse_alerts_client_legacy_fp
  ON public.pulse_alerts (client_id, legacy_fingerprint_hash)
  WHERE legacy_fingerprint_hash <> '';

CREATE INDEX IF NOT EXISTS idx_pulse_alerts_snoozed_due
  ON public.pulse_alerts (status, snoozed_until)
  WHERE status = 'snoozed';

CREATE INDEX IF NOT EXISTS idx_pulse_alerts_job_id
  ON public.pulse_alerts (job_id)
  WHERE job_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_alerts_accounting_invoice_id
  ON public.pulse_alerts (accounting_invoice_id)
  WHERE accounting_invoice_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_alerts_accounting_direct_cost_id
  ON public.pulse_alerts (accounting_direct_cost_id)
  WHERE accounting_direct_cost_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_alerts_crm_deal_id
  ON public.pulse_alerts (crm_deal_id)
  WHERE crm_deal_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_alerts_outgoing_item_id
  ON public.pulse_alerts (outgoing_item_id)
  WHERE outgoing_item_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_alerts_employee_id
  ON public.pulse_alerts (employee_id)
  WHERE employee_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_pulse_alerts_updated_at ON public.pulse_alerts;
CREATE TRIGGER trg_pulse_alerts_updated_at
  BEFORE UPDATE ON public.pulse_alerts
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_alerts FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_alerts_deny_all_anon ON public.pulse_alerts;
CREATE POLICY pulse_alerts_deny_all_anon
  ON public.pulse_alerts
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_alerts FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_alerts TO postgres, service_role;

ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS alerts_exec_mode TEXT NOT NULL DEFAULT 'legacy';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'clients_alerts_exec_mode_check'
      AND conrelid = 'public.clients'::regclass
  ) THEN
    ALTER TABLE public.clients
      ADD CONSTRAINT clients_alerts_exec_mode_check
      CHECK (alerts_exec_mode IN ('legacy', 'shadow', 'relational_read', 'relational_only'));
  END IF;
END
$$;

ALTER TABLE public.pma_tasks
  ADD COLUMN IF NOT EXISTS client_id UUID REFERENCES public.clients(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS alert_id UUID REFERENCES public.pulse_alerts(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS subject_key TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS snoozed_until_ts TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_pma_tasks_client_id_status
  ON public.pma_tasks (client_id, status);

UPDATE public.pma_tasks t
SET client_id = c.id
FROM public.clients c
WHERE t.client_id IS NULL
  AND LOWER(BTRIM(t.client_name)) = LOWER(BTRIM(c.client_name));

NOTIFY pgrst, 'reload schema';
