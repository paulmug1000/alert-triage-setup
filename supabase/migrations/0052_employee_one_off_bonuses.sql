-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0052: EMPLOYEE ONE-OFF BONUSES
-- ============================================================================
-- Adds `public.pulse_employee_bonuses` to track one-off employee bonuses
-- (separate from Profit Share and Job Commissions). Bonuses compose additively
-- onto each employee's monthly forecast salary (pensionable) and materialize into
-- `pulse_employees` overrides + cell notes so UK PAYE/NIC/Pension, Employment
-- Allowance, P&L delivery/non-delivery splits, Cashflow timing, and Google Sheet
-- Bridge projection update seamlessly without double-counting on Payroll Import.
--
-- Security model (Rule 15):
--   - Default-deny RLS enabled + forced for `anon` and `authenticated`.
--   - All runtime reads/writes run server-side via `service_role`.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.pulse_employee_bonuses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  employee_id UUID NOT NULL REFERENCES public.pulse_employees(id) ON DELETE CASCADE,
  period_ym TEXT NOT NULL CHECK (period_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0 AND amount <= 10000000),
  label TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  batch_id UUID,
  source TEXT NOT NULL DEFAULT 'manual'
    CHECK (source IN ('manual', 'paste', 'spreadsheet', 'image_ai', 'pdf_ai', 'text_ai')),
  status TEXT NOT NULL DEFAULT 'forecast'
    CHECK (status IN ('forecast', 'settled')),
  settled_at TIMESTAMPTZ,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pulse_employee_bonuses_client_ym
  ON public.pulse_employee_bonuses (client_id, period_ym, status);

CREATE INDEX IF NOT EXISTS idx_pulse_employee_bonuses_employee_ym
  ON public.pulse_employee_bonuses (employee_id, period_ym);

CREATE INDEX IF NOT EXISTS idx_pulse_employee_bonuses_batch
  ON public.pulse_employee_bonuses (client_id, batch_id)
  WHERE batch_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_pulse_employee_bonuses_updated_at ON public.pulse_employee_bonuses;
CREATE TRIGGER trg_pulse_employee_bonuses_updated_at
  BEFORE UPDATE ON public.pulse_employee_bonuses
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_employee_bonuses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_employee_bonuses FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_employee_bonuses_deny_all_anon ON public.pulse_employee_bonuses;
CREATE POLICY pulse_employee_bonuses_deny_all_anon
  ON public.pulse_employee_bonuses
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_employee_bonuses FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_employee_bonuses TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
