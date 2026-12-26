-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0077: EFFECTIVE-DATED EMPLOYEE TERMS,
-- UK DIRECTOR CUMULATIVE NIC & PER-DIRECTOR DIVIDEND SCHEDULES
-- ============================================================================
-- Additive, idempotent, zero-downtime migration introducing:
--   1. `public.pulse_employee_terms` — effective-dated salary, FTE, role,
--      delivery %, pension, student loan, and UK NI calculation method history
--   2. Additive NI columns on `public.pulse_employees`
--   3. `public.pulse_director_dividend_schedules` &
--      `public.pulse_director_dividend_items` — per-director dividend schedules
--      compiling deterministically into `Outgoings` rows 118–119
--
-- Pre-migration safe: runtime code probes
-- `services/employeeTermsAndDividendsSchemaStatus.js` and degrades cleanly to
-- `pulse_employees.metadata._employeeTerms` and `raw_scalars._directorDividendSchedules`
-- until this migration is executed in Supabase SQL Editor.
--
-- All CREATE TABLE and ALTER TABLE ... ADD COLUMN statements remain at top
-- level so `scripts/lib/supabaseSchemaParser.mjs` indexes every column.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.pulse_employee_terms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  employee_id UUID NOT NULL REFERENCES public.pulse_employees(id) ON DELETE CASCADE,
  effective_from_date TEXT NOT NULL CHECK (effective_from_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  effective_to_date TEXT NOT NULL DEFAULT '' CHECK (effective_to_date = '' OR effective_to_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  role_title TEXT NOT NULL DEFAULT '',
  fte_salary NUMERIC(14,2) NOT NULL DEFAULT 0,
  fte NUMERIC(8,4) NOT NULL DEFAULT 1,
  delivery_pct NUMERIC(8,6) NOT NULL DEFAULT 0,
  pension_pct TEXT NOT NULL DEFAULT 'Yes',
  student_loan_plan TEXT NOT NULL DEFAULT 'No',
  ni_calculation_method TEXT NOT NULL DEFAULT 'standard'
    CHECK (ni_calculation_method IN ('standard', 'director_annual', 'director_alternative', 'ni_exempt')),
  director_appointed_date TEXT NOT NULL DEFAULT ''
    CHECK (director_appointed_date = '' OR director_appointed_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  change_type TEXT NOT NULL DEFAULT 'initial'
    CHECK (change_type IN ('initial', 'pay_review', 'promotion', 'fte_change', 'role_transfer', 'pension_or_tax_change')),
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_employee_terms_key UNIQUE (client_id, employee_id, effective_from_date)
);

CREATE INDEX IF NOT EXISTS idx_pulse_employee_terms_client
  ON public.pulse_employee_terms (client_id, employee_id);

CREATE INDEX IF NOT EXISTS idx_pulse_employee_terms_emp_date
  ON public.pulse_employee_terms (employee_id, effective_from_date);

DROP TRIGGER IF EXISTS trg_pulse_employee_terms_updated_at ON public.pulse_employee_terms;
CREATE TRIGGER trg_pulse_employee_terms_updated_at
  BEFORE UPDATE ON public.pulse_employee_terms
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_employee_terms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_employee_terms FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_employee_terms_deny_all_anon ON public.pulse_employee_terms;
CREATE POLICY pulse_employee_terms_deny_all_anon
  ON public.pulse_employee_terms
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_employee_terms FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_employee_terms TO postgres, service_role;

ALTER TABLE public.pulse_employees
  ADD COLUMN IF NOT EXISTS ni_calculation_method TEXT NOT NULL DEFAULT 'standard'
    CHECK (ni_calculation_method IN ('standard', 'director_annual', 'director_alternative', 'ni_exempt'));

ALTER TABLE public.pulse_employees
  ADD COLUMN IF NOT EXISTS director_appointed_date TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS public.pulse_director_dividend_schedules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  director_name TEXT NOT NULL,
  employee_id UUID REFERENCES public.pulse_employees(id) ON DELETE SET NULL,
  delivery_pct NUMERIC(8,6) NOT NULL DEFAULT 0,
  frequency TEXT NOT NULL DEFAULT 'monthly'
    CHECK (frequency IN ('monthly', 'quarterly', 'annual', 'custom')),
  default_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  start_ym TEXT NOT NULL DEFAULT '' CHECK (start_ym = '' OR start_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  end_ym TEXT NOT NULL DEFAULT '' CHECK (end_ym = '' OR end_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT '',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pulse_dir_div_sched_client
  ON public.pulse_director_dividend_schedules (client_id, sort_order);

CREATE INDEX IF NOT EXISTS idx_pulse_dir_div_sched_emp
  ON public.pulse_director_dividend_schedules (employee_id);

DROP TRIGGER IF EXISTS trg_pulse_dir_div_sched_updated_at ON public.pulse_director_dividend_schedules;
CREATE TRIGGER trg_pulse_dir_div_sched_updated_at
  BEFORE UPDATE ON public.pulse_director_dividend_schedules
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_director_dividend_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_director_dividend_schedules FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_dir_div_sched_deny_all_anon ON public.pulse_director_dividend_schedules;
CREATE POLICY pulse_dir_div_sched_deny_all_anon
  ON public.pulse_director_dividend_schedules
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_director_dividend_schedules FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_director_dividend_schedules TO postgres, service_role;

CREATE TABLE IF NOT EXISTS public.pulse_director_dividend_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  schedule_id UUID NOT NULL REFERENCES public.pulse_director_dividend_schedules(id) ON DELETE CASCADE,
  period_ym TEXT NOT NULL CHECK (period_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  delivery_pct NUMERIC(8,6) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'declared', 'paid')),
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_dir_div_items_key UNIQUE (client_id, schedule_id, period_ym)
);

CREATE INDEX IF NOT EXISTS idx_pulse_dir_div_items_client
  ON public.pulse_director_dividend_items (client_id, period_ym);

CREATE INDEX IF NOT EXISTS idx_pulse_dir_div_items_sched
  ON public.pulse_director_dividend_items (schedule_id, period_ym);

DROP TRIGGER IF EXISTS trg_pulse_dir_div_items_updated_at ON public.pulse_director_dividend_items;
CREATE TRIGGER trg_pulse_dir_div_items_updated_at
  BEFORE UPDATE ON public.pulse_director_dividend_items
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_director_dividend_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_director_dividend_items FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_dir_div_items_deny_all_anon ON public.pulse_director_dividend_items;
CREATE POLICY pulse_dir_div_items_deny_all_anon
  ON public.pulse_director_dividend_items
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_director_dividend_items FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_director_dividend_items TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
