-- ============================================================================
-- MIGRATION 0026: Phase 7D — Incremental Relational Calc & V2 Blueprints
-- ============================================================================
-- Adds `clients.calc_exec_mode` (`'grid_virtual' | 'shadow' | 'relational'`)
-- and blueprint compaction metadata (`blueprint_format_version`, `compacted_at`)
-- plus covering indexes for Phase 5 relational financial output tables.
-- ============================================================================

ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS calc_exec_mode TEXT NOT NULL DEFAULT 'grid_virtual';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'clients_calc_exec_mode_check'
      AND conrelid = 'public.clients'::regclass
  ) THEN
    ALTER TABLE public.clients
      ADD CONSTRAINT clients_calc_exec_mode_check
      CHECK (calc_exec_mode IN ('grid_virtual', 'shadow', 'relational'));
  END IF;
END
$$;

ALTER TABLE public.pulse_client_tab_blueprints
  ADD COLUMN IF NOT EXISTS blueprint_format_version SMALLINT NOT NULL DEFAULT 1;

ALTER TABLE public.pulse_client_tab_blueprints
  ADD COLUMN IF NOT EXISTS compacted_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_pulse_job_monthly_rollups_client_month
  ON public.pulse_job_monthly_rollups (client_id, month_index);

CREATE INDEX IF NOT EXISTS idx_pulse_vat_schedules_client_row
  ON public.pulse_vat_schedules (client_id, row_index);

CREATE INDEX IF NOT EXISTS idx_pulse_cashflow_lines_client_row
  ON public.pulse_cashflow_lines (client_id, row_index);

NOTIFY pgrst, 'reload schema';
