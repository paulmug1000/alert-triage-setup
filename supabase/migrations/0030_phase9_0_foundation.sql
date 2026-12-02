-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0030: PHASE 9.0 FOUNDATION
--                                   TYPED KEYINFO, SEMANTIC FORMULAS & FLAG
-- ============================================================================
-- Zero-downtime additive migration for Phase 9.0:
--   1. `clients.phase9_calc_mode` ('blueprint_ast' | 'shadow' | 'pure_relational')
--   2. `pulse_cash_adjustments.semantic_formula` (coordinate-free @metric exprs)
--   3. Expand `public.tenant_key_info` with complete typed non-secret KeyInfo,
--      payroll tax tables, accounting mappings, CRM mappings & DataChgAlert rules
--   4. Re-assert RLS deny-all policies and privilege lockdown (Rule 15)
-- ============================================================================

-- ============================================================================
-- 1. PHASE 9 CALCULATION ENGINE FLAG ON `public.clients`
-- ============================================================================
ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS phase9_calc_mode TEXT NOT NULL DEFAULT 'blueprint_ast';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'clients_phase9_calc_mode_check'
      AND conrelid = 'public.clients'::regclass
  ) THEN
    ALTER TABLE public.clients
      ADD CONSTRAINT clients_phase9_calc_mode_check
      CHECK (phase9_calc_mode IN ('blueprint_ast', 'shadow', 'pure_relational'));
  END IF;
END $$;

-- ============================================================================
-- 2. SEMANTIC FORMULA COLUMN ON `public.pulse_cash_adjustments`
-- ============================================================================
ALTER TABLE public.pulse_cash_adjustments
  ADD COLUMN IF NOT EXISTS semantic_formula TEXT NOT NULL DEFAULT '';

-- ============================================================================
-- 3. EXPAND `public.tenant_key_info` WITH TYPED NON-SECRET SETTINGS
-- ============================================================================
ALTER TABLE public.tenant_key_info
  ADD COLUMN IF NOT EXISTS corp_tax_deadline TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS vat_quarters TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS vat_payment_months TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS vat_payment_scheme TEXT NOT NULL DEFAULT 'Accrual',
  ADD COLUMN IF NOT EXISTS vat_rate NUMERIC(10, 6) NOT NULL DEFAULT 0.2,
  ADD COLUMN IF NOT EXISTS tax_payment_method TEXT NOT NULL DEFAULT 'Standard',
  ADD COLUMN IF NOT EXISTS paye_cycle TEXT NOT NULL DEFAULT 'Monthly',
  ADD COLUMN IF NOT EXISTS paye_quarterly_months TEXT NOT NULL DEFAULT 'N/A',
  ADD COLUMN IF NOT EXISTS use_gross_profit_method TEXT NOT NULL DEFAULT 'Yes',
  ADD COLUMN IF NOT EXISTS employment_allowance_eligible TEXT NOT NULL DEFAULT 'No',
  ADD COLUMN IF NOT EXISTS employment_allowance_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cashflow_contractors_method TEXT NOT NULL DEFAULT 'Notes metadata',
  ADD COLUMN IF NOT EXISTS personal_income_tax_managed TEXT NOT NULL DEFAULT 'Yes',
  ADD COLUMN IF NOT EXISTS hours_per_workday NUMERIC(10, 4) NOT NULL DEFAULT 7.5,
  ADD COLUMN IF NOT EXISTS thousands_separator TEXT NOT NULL DEFAULT ',',
  ADD COLUMN IF NOT EXISTS job_costing_style TEXT NOT NULL DEFAULT 'Standard',
  ADD COLUMN IF NOT EXISTS standard_charge_out_rate NUMERIC(14, 2) NOT NULL DEFAULT 2750,
  ADD COLUMN IF NOT EXISTS contractor_day_rate NUMERIC(14, 2) NOT NULL DEFAULT 2000,
  ADD COLUMN IF NOT EXISTS revenue_spread_method TEXT NOT NULL DEFAULT 'EvenByMonth',
  ADD COLUMN IF NOT EXISTS uneven_split TEXT NOT NULL DEFAULT 'Yes',
  ADD COLUMN IF NOT EXISTS no_end_date_retainer_months INTEGER NOT NULL DEFAULT 18,
  ADD COLUMN IF NOT EXISTS recharged_expenses_delivery_pct NUMERIC(10, 6) NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS profit_share_pct NUMERIC(10, 6) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS profit_share_accrual TEXT NOT NULL DEFAULT 'Monthly',
  ADD COLUMN IF NOT EXISTS profit_share_payment TEXT NOT NULL DEFAULT 'None',
  ADD COLUMN IF NOT EXISTS external_sheet_linking TEXT NOT NULL DEFAULT 'No',
  ADD COLUMN IF NOT EXISTS time_tool TEXT NOT NULL DEFAULT 'None',
  ADD COLUMN IF NOT EXISTS making_up_cos_pct NUMERIC(10, 6) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS start_month_pattern JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS date_adjustment_rules JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS payroll_tax_tables JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS bank_account_details JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS accounting_category_mappings JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS chart_of_accounts JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS pl_categories JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS product_line_mappings JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS standard_lead_sources JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS lead_source_mappings JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS crm_status_mappings JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS crm_connection_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS automation_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS key_info_extra JSONB NOT NULL DEFAULT '{}'::jsonb;

-- ============================================================================
-- 4. RE-ASSERT RLS & PRIVILEGE LOCKDOWN (AGENTS.md Rule 15)
-- ============================================================================
DO $$
DECLARE
  tbl TEXT;
  target_tables TEXT[] := ARRAY[
    'clients',
    'tenant_key_info',
    'pulse_cash_adjustments'
  ];
BEGIN
  FOREACH tbl IN ARRAY target_tables LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', tbl || '_deny_all_anon', tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR ALL TO anon, authenticated USING (false) WITH CHECK (false)',
      tbl || '_deny_all_anon',
      tbl
    );
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', tbl);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO postgres, service_role', tbl);
  END LOOP;
END $$;

REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, anon, authenticated;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO postgres, service_role;

NOTIFY pgrst, 'reload schema';

