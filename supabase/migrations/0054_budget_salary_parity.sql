-- ============================================================================
-- Migration 0054: Budget Salary Parity (`fte_salary`, `fte`, `pension_opt_in`)
-- ============================================================================
-- Adds explicit `fte_salary`, `fte`, and `pension_opt_in` columns on
-- `public.pulse_budget_items` so Budget salary rows support full FTE +
-- pension parity with `pulse_employees` (`Salaries`), while keeping
-- `equiv_salary` automatically maintained for backward compatibility.
--
-- Pre-migration safe: runtime code dual-writes `raw_scalars` (`_fteSalary`,
-- `_fte`, `_pensionOptIn`) and probes column availability before querying.
-- ============================================================================

ALTER TABLE public.pulse_budget_items
  ADD COLUMN IF NOT EXISTS fte_salary NUMERIC DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS fte NUMERIC DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS pension_opt_in BOOLEAN DEFAULT TRUE;

DO $$
BEGIN
  UPDATE public.pulse_budget_items
  SET
    fte_salary = CASE
      WHEN fte_salary IS NULL
        AND raw_scalars IS NOT NULL
        AND (raw_scalars->>'_fteSalary') ~ '^[+-]?\d+(?:\.\d+)?$'
      THEN (raw_scalars->>'_fteSalary')::NUMERIC
      ELSE fte_salary
    END,
    fte = CASE
      WHEN fte IS NULL
        AND raw_scalars IS NOT NULL
        AND (raw_scalars->>'_fte') ~ '^[+-]?\d+(?:\.\d+)?$'
        AND (raw_scalars->>'_fte')::NUMERIC > 0
      THEN (raw_scalars->>'_fte')::NUMERIC
      ELSE fte
    END,
    pension_opt_in = CASE
      WHEN raw_scalars IS NOT NULL AND raw_scalars ? '_pensionOptIn'
      THEN NOT (
        LOWER(COALESCE(raw_scalars->>'_pensionOptIn', 'true')) IN ('false', 'no', '0')
      )
      ELSE COALESCE(pension_opt_in, TRUE)
    END
  WHERE section = 'salary'
     OR (sheet_row_num >= 58 AND sheet_row_num <= 112);
END
$$;

NOTIFY pgrst, 'reload schema';
