-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0055: TEMPORARY SALARY ADJUSTMENTS & STATUTORY LEAVE
-- ============================================================================
-- Adds `public.pulse_employee_adjustments` to track dated temporary salary
-- adjustments and UK statutory/enhanced leave periods across both live
-- `Salaries` (`scope = 'live'`) and `Budget` (`scope = 'budget'`):
--   - Maternity leave (SMP + enhanced tiers)
--   - Adoption leave (SAP + enhanced tiers)
--   - Paternity leave (SPP + enhanced tiers)
--   - Shared parental leave (ShPP + enhanced tiers)
--   - Long-term sick leave (SSP + company sick pay)
--   - Unpaid leave (calendar days, working days, or specific unpaid days count)
--   - Temporary FTE / hours change
--   - Temporary pay adjustment (%, fixed monthly/annual, or target FTE salary)
--
-- Pre-migration safe: runtime code probes table readiness via
-- `employeeAdjustmentsSchemaStatus.js` and degrades cleanly to `[]` before DDL
-- is executed.
--
-- Security model (Rule 15):
--   - Default-deny RLS enabled + forced for `anon` and `authenticated`.
--   - All runtime reads/writes run server-side via `service_role`.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.pulse_employee_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'live' CHECK (scope IN ('live', 'budget')),
  employee_id UUID REFERENCES public.pulse_employees(id) ON DELETE CASCADE,
  budget_item_id UUID REFERENCES public.pulse_budget_items(id) ON DELETE CASCADE,
  sheet_row_num INTEGER,
  fy_start_ym TEXT NOT NULL DEFAULT '',
  adjustment_type TEXT NOT NULL CHECK (
    adjustment_type IN (
      'maternity',
      'adoption',
      'paternity',
      'shared_parental',
      'sick_leave',
      'unpaid_leave',
      'temp_fte',
      'temp_pay'
    )
  ),
  label TEXT NOT NULL DEFAULT '',
  start_date TEXT NOT NULL CHECK (start_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  end_date TEXT NOT NULL CHECK (end_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_pulse_emp_adj_dates CHECK (end_date >= start_date),
  CONSTRAINT chk_pulse_emp_adj_target CHECK (
    (scope = 'live' AND employee_id IS NOT NULL)
    OR (scope = 'budget' AND budget_item_id IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_pulse_employee_adjustments_client_scope
  ON public.pulse_employee_adjustments (client_id, scope, enabled);

CREATE INDEX IF NOT EXISTS idx_pulse_employee_adjustments_employee
  ON public.pulse_employee_adjustments (employee_id)
  WHERE employee_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_employee_adjustments_budget_item
  ON public.pulse_employee_adjustments (budget_item_id)
  WHERE budget_item_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_pulse_employee_adjustments_updated_at ON public.pulse_employee_adjustments;
CREATE TRIGGER trg_pulse_employee_adjustments_updated_at
  BEFORE UPDATE ON public.pulse_employee_adjustments
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_employee_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_employee_adjustments FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_employee_adjustments_deny_all_anon ON public.pulse_employee_adjustments;
CREATE POLICY pulse_employee_adjustments_deny_all_anon
  ON public.pulse_employee_adjustments
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_employee_adjustments FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_employee_adjustments TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
