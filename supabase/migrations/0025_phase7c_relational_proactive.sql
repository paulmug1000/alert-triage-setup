-- ============================================================================
-- MIGRATION 0025: Phase 7C — Typed Relational Triage & Proactive Checks
-- ============================================================================
-- Adds `clients.proactive_exec_mode` (`'grid_virtual' | 'shadow' | 'relational'`)
-- and covering indexes so all 20 proactive checks, AutoLog placeholder filters,
-- and cached triage option loaders query typed relational tables directly
-- without reconstructing 2D Confirmed/Pipeline/Salaries/Outgoings grids.
-- ============================================================================

ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS proactive_exec_mode TEXT NOT NULL DEFAULT 'grid_virtual';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'clients_proactive_exec_mode_check'
      AND conrelid = 'public.clients'::regclass
  ) THEN
    ALTER TABLE public.clients
      ADD CONSTRAINT clients_proactive_exec_mode_check
      CHECK (proactive_exec_mode IN ('grid_virtual', 'shadow', 'relational'));
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_pulse_automation_logs_client_seq
  ON public.pulse_automation_logs (client_id, sort_seq DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_pulse_contractor_entries_client_item
  ON public.pulse_contractor_entries (client_id, outgoing_item_id, sheet_col_idx);

CREATE INDEX IF NOT EXISTS idx_pulse_financial_statements_client_type_row
  ON public.pulse_financial_statements (client_id, statement_type, row_index);

NOTIFY pgrst, 'reload schema';
