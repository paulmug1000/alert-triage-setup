-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0028: PHASE 8A PURE RELATIONAL FOUNDATION,
--                                   BRIDGE LAYOUT MAP & RETAINER PERIODS
-- ============================================================================
-- Zero-downtime additive migration establishing the Phase 8 foundation:
--   1. `clients.phase8_mode` ('legacy_hybrid' | 'shadow' | 'pure_relational')
--   2. `public.pulse_sheet_bridge_layout_map` (isolates sheet row/slot/offset
--      coordinates, Google-Sheet coordinate formulas, and quiet-window repack
--      state strictly inside the Sheet Bridge boundary)
--   3. `public.pulse_retainer_periods` (first-class fixed-schedule retainer
--      monthly periods replacing hidden `extra_fields["off:col"]` child rows)
--   4. Non-breaking semantic columns (`field_formulas`, `field_notes`,
--      `retainer_period_id`, `monthly_ym_*`, `ym_*`, split rollups) and nullable
--      positional constraints (`slot_index` uncapped, `sheet_row_num` nullable)
--      while keeping all existing `UNIQUE` constraints intact for live safety.
--
-- Security model (`AGENTS.md` Rule 15):
--   - RLS enabled with default-deny policies for `anon` and `authenticated`
--   - `REVOKE ALL ... FROM PUBLIC, anon, authenticated`
--   - `GRANT ALL ... TO postgres, service_role`
-- ============================================================================

-- ============================================================================
-- 1. PHASE 8 ROLLOUT FLAG ON `public.clients`
-- ============================================================================
ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS phase8_mode TEXT NOT NULL DEFAULT 'legacy_hybrid';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'clients_phase8_mode_check'
      AND conrelid = 'public.clients'::regclass
  ) THEN
    ALTER TABLE public.clients
      ADD CONSTRAINT clients_phase8_mode_check
      CHECK (phase8_mode IN ('legacy_hybrid', 'shadow', 'pure_relational'));
  END IF;
END $$;

-- ============================================================================
-- 2. PULSE SHEET BRIDGE LAYOUT MAP (`entity_uuid <-> sheet row/slot/formula`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.pulse_sheet_bridge_layout_map (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  tab_name TEXT NOT NULL,
  entity_type TEXT NOT NULL CHECK (
    entity_type IN (
      'job',
      'job_invoice',
      'job_expense',
      'retainer_period',
      'employee',
      'outgoing_item',
      'contractor_entry',
      'budget_item',
      'nb_to_find',
      'cash_adjustment'
    )
  ),
  entity_id UUID NOT NULL,
  parent_entity_id UUID,
  sheet_row_num INTEGER NOT NULL,
  child_row_count INTEGER NOT NULL DEFAULT 0,
  row_offset INTEGER NOT NULL DEFAULT 0,
  slot_index INTEGER,
  sheet_cell_formulas JSONB NOT NULL DEFAULT '{}'::jsonb,
  sheet_cell_notes JSONB NOT NULL DEFAULT '{}'::jsonb,
  needs_repack BOOLEAN NOT NULL DEFAULT FALSE,
  last_human_edit_at TIMESTAMPTZ,
  layout_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, tab_name, entity_type, entity_id)
);

CREATE INDEX IF NOT EXISTS idx_pulse_bridge_layout_coords
  ON public.pulse_sheet_bridge_layout_map (client_id, tab_name, sheet_row_num, row_offset, slot_index);

CREATE INDEX IF NOT EXISTS idx_pulse_bridge_layout_parent
  ON public.pulse_sheet_bridge_layout_map (client_id, parent_entity_id)
  WHERE parent_entity_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_bridge_layout_repack
  ON public.pulse_sheet_bridge_layout_map (client_id)
  WHERE needs_repack = TRUE;

DROP TRIGGER IF EXISTS trg_pulse_sheet_bridge_layout_map_updated_at
  ON public.pulse_sheet_bridge_layout_map;
CREATE TRIGGER trg_pulse_sheet_bridge_layout_map_updated_at
  BEFORE UPDATE ON public.pulse_sheet_bridge_layout_map
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_sheet_bridge_layout_map ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_sheet_bridge_layout_map_deny_all_anon
  ON public.pulse_sheet_bridge_layout_map;
CREATE POLICY pulse_sheet_bridge_layout_map_deny_all_anon
  ON public.pulse_sheet_bridge_layout_map
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_sheet_bridge_layout_map FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_sheet_bridge_layout_map TO postgres, service_role;

-- ============================================================================
-- 3. PULSE RETAINER PERIODS (Typed monthly schedules for fixed retainers)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.pulse_retainer_periods (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  tab_type TEXT NOT NULL CHECK (tab_type IN ('confirmed', 'pipeline')),
  retainer_series_id UUID REFERENCES public.pulse_retainer_series(id) ON DELETE CASCADE,
  job_id UUID NOT NULL REFERENCES public.pulse_jobs(id) ON DELETE CASCADE,
  period_index INTEGER NOT NULL DEFAULT 0,
  period_ym TEXT NOT NULL DEFAULT '',
  customer_name TEXT NOT NULL DEFAULT '',
  job_name TEXT NOT NULL DEFAULT '',
  project_code TEXT NOT NULL DEFAULT '',
  start_date TEXT NOT NULL DEFAULT '',
  end_date TEXT NOT NULL DEFAULT '',
  revenue NUMERIC(14, 2) NOT NULL DEFAULT 0,
  direct_costs NUMERIC(14, 2) NOT NULL DEFAULT 0,
  vat_applicable TEXT NOT NULL DEFAULT '',
  job_type TEXT NOT NULL DEFAULT 'Retainer',
  product_line TEXT NOT NULL DEFAULT '',
  likelihood_pct NUMERIC(10, 6),
  field_formulas JSONB NOT NULL DEFAULT '{}'::jsonb,
  field_notes JSONB NOT NULL DEFAULT '{}'::jsonb,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (job_id, period_index)
);

CREATE INDEX IF NOT EXISTS idx_pulse_retainer_periods_series_ym
  ON public.pulse_retainer_periods (client_id, retainer_series_id, period_ym);

CREATE INDEX IF NOT EXISTS idx_pulse_retainer_periods_job
  ON public.pulse_retainer_periods (client_id, tab_type, job_id);

DROP TRIGGER IF EXISTS trg_pulse_retainer_periods_updated_at
  ON public.pulse_retainer_periods;
CREATE TRIGGER trg_pulse_retainer_periods_updated_at
  BEFORE UPDATE ON public.pulse_retainer_periods
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_retainer_periods ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_retainer_periods_deny_all_anon
  ON public.pulse_retainer_periods;
CREATE POLICY pulse_retainer_periods_deny_all_anon
  ON public.pulse_retainer_periods
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_retainer_periods FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_retainer_periods TO postgres, service_role;

-- ============================================================================
-- 4. ADDITIVE SEMANTIC COLUMNS & NON-BREAKING CONSTRAINT RELAXATIONS
-- ============================================================================

-- 4a. `pulse_jobs`
ALTER TABLE public.pulse_jobs
  ALTER COLUMN sheet_row_num DROP NOT NULL;

ALTER TABLE public.pulse_jobs
  ADD COLUMN IF NOT EXISTS field_formulas JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_jobs
  ADD COLUMN IF NOT EXISTS field_notes JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 4b. `pulse_job_invoices` (remove 0..2 slot cap while preserving column for legacy readers)
ALTER TABLE public.pulse_job_invoices
  ALTER COLUMN row_offset DROP NOT NULL;

ALTER TABLE public.pulse_job_invoices
  ALTER COLUMN slot_index DROP NOT NULL;

DO $$
DECLARE
  con_name TEXT;
BEGIN
  FOR con_name IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_attribute a
      ON a.attrelid = c.conrelid
     AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'public.pulse_job_invoices'::regclass
      AND c.contype = 'c'
      AND a.attname = 'slot_index'
      AND c.conname <> 'pulse_job_invoices_slot_index_phase8_check'
  LOOP
    EXECUTE format('ALTER TABLE public.pulse_job_invoices DROP CONSTRAINT %I', con_name);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'pulse_job_invoices_slot_index_phase8_check'
      AND conrelid = 'public.pulse_job_invoices'::regclass
  ) THEN
    ALTER TABLE public.pulse_job_invoices
      ADD CONSTRAINT pulse_job_invoices_slot_index_phase8_check
      CHECK (slot_index IS NULL OR slot_index >= 0);
  END IF;
END $$;

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS retainer_period_id UUID REFERENCES public.pulse_retainer_periods(id) ON DELETE SET NULL;

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS field_formulas JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS field_notes JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_pulse_job_invoices_retainer_period
  ON public.pulse_job_invoices (retainer_period_id)
  WHERE retainer_period_id IS NOT NULL;

-- 4c. `pulse_job_expenses` (remove 0..2 slot cap while preserving column for legacy readers)
ALTER TABLE public.pulse_job_expenses
  ALTER COLUMN row_offset DROP NOT NULL;

ALTER TABLE public.pulse_job_expenses
  ALTER COLUMN slot_index DROP NOT NULL;

DO $$
DECLARE
  con_name TEXT;
BEGIN
  FOR con_name IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_attribute a
      ON a.attrelid = c.conrelid
     AND a.attnum = ANY (c.conkey)
    WHERE c.conrelid = 'public.pulse_job_expenses'::regclass
      AND c.contype = 'c'
      AND a.attname = 'slot_index'
      AND c.conname <> 'pulse_job_expenses_slot_index_phase8_check'
  LOOP
    EXECUTE format('ALTER TABLE public.pulse_job_expenses DROP CONSTRAINT %I', con_name);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'pulse_job_expenses_slot_index_phase8_check'
      AND conrelid = 'public.pulse_job_expenses'::regclass
  ) THEN
    ALTER TABLE public.pulse_job_expenses
      ADD CONSTRAINT pulse_job_expenses_slot_index_phase8_check
      CHECK (slot_index IS NULL OR slot_index >= 0);
  END IF;
END $$;

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS retainer_period_id UUID REFERENCES public.pulse_retainer_periods(id) ON DELETE SET NULL;

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS field_formulas JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS field_notes JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_pulse_job_expenses_retainer_period
  ON public.pulse_job_expenses (retainer_period_id)
  WHERE retainer_period_id IS NOT NULL;

-- 4d. `pulse_discrepancies` typed foreign keys for Phase 8C triage
ALTER TABLE public.pulse_discrepancies
  ADD COLUMN IF NOT EXISTS job_invoice_id UUID REFERENCES public.pulse_job_invoices(id) ON DELETE SET NULL;

ALTER TABLE public.pulse_discrepancies
  ADD COLUMN IF NOT EXISTS job_expense_id UUID REFERENCES public.pulse_job_expenses(id) ON DELETE SET NULL;

ALTER TABLE public.pulse_discrepancies
  ADD COLUMN IF NOT EXISTS outgoing_item_id UUID REFERENCES public.pulse_outgoing_items(id) ON DELETE SET NULL;

ALTER TABLE public.pulse_discrepancies
  ADD COLUMN IF NOT EXISTS contractor_entry_id UUID REFERENCES public.pulse_contractor_entries(id) ON DELETE SET NULL;

ALTER TABLE public.pulse_discrepancies
  ADD COLUMN IF NOT EXISTS retainer_period_id UUID REFERENCES public.pulse_retainer_periods(id) ON DELETE SET NULL;

-- 4e. Operating input semantic YYYY-MM & formula/note columns (preserving live UNIQUE keys)
ALTER TABLE public.pulse_employees
  ADD COLUMN IF NOT EXISTS monthly_ym_overrides JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_employees
  ADD COLUMN IF NOT EXISTS monthly_ym_forecasts JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_employees
  ADD COLUMN IF NOT EXISTS monthly_ym_effective JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_employees
  ADD COLUMN IF NOT EXISTS field_formulas JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_employees
  ADD COLUMN IF NOT EXISTS field_notes JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_outgoing_items
  ADD COLUMN IF NOT EXISTS monthly_ym_amounts JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_outgoing_items
  ADD COLUMN IF NOT EXISTS field_formulas JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_outgoing_items
  ADD COLUMN IF NOT EXISTS field_notes JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_contractor_entries
  ALTER COLUMN sheet_row_num DROP NOT NULL;

ALTER TABLE public.pulse_contractor_entries
  ALTER COLUMN sheet_col_idx DROP NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_contractor_entries_semantic
  ON public.pulse_contractor_entries (client_id, outgoing_item_id, period_ym, block_order);

ALTER TABLE public.pulse_budget_items
  ADD COLUMN IF NOT EXISTS monthly_ym_values JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_budget_items
  ADD COLUMN IF NOT EXISTS field_formulas JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_budget_items
  ADD COLUMN IF NOT EXISTS field_notes JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_nb_to_find
  ADD COLUMN IF NOT EXISTS ym_manual_revenue_targets JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_nb_to_find
  ADD COLUMN IF NOT EXISTS ym_manual_direct_costs JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_nb_to_find
  ADD COLUMN IF NOT EXISTS ym_total_income_targets JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_nb_to_find
  ADD COLUMN IF NOT EXISTS ym_budget_targets JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_nb_to_find
  ADD COLUMN IF NOT EXISTS ym_use_nb_flags JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_nb_to_find
  ADD COLUMN IF NOT EXISTS salaries_rollups JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_nb_to_find
  ADD COLUMN IF NOT EXISTS outgoings_rollups JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_nb_to_find
  ADD COLUMN IF NOT EXISTS budget_rollups JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_nb_to_find
  ADD COLUMN IF NOT EXISTS field_formulas JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_nb_to_find
  ADD COLUMN IF NOT EXISTS field_notes JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_cash_adjustments
  ALTER COLUMN sheet_row_num DROP NOT NULL;

ALTER TABLE public.pulse_cash_adjustments
  ALTER COLUMN sheet_col_idx DROP NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_cash_adjustments_semantic
  ON public.pulse_cash_adjustments (client_id, period_ym, line_key);

NOTIFY pgrst, 'reload schema';
