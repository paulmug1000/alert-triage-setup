-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0029: PHASE 8E + 8F SEMANTIC KEYS & DECOMMISSION
-- ============================================================================
-- Retires positional (`sheet_row_num`, `sheet_col_idx`) unique constraints on:
--   1. `public.pulse_cash_adjustments`
--   2. `public.accounting_invoices`
--   3. `public.accounting_direct_costs`
--   4. `public.accounting_pl_lines`
--   5. `public.crm_deals_raw`
--   6. `public.time_entries_raw`
-- Replaces them with deterministic semantic unique keys (`section_key` +
-- `period_ym` + `semantic_line_key` on Cash adjustments, and `source_record_key`
-- + `sort_order` on the 5 Master Ingestion tables), makes `sheet_row_num` /
-- `sheet_col_idx` nullable across all 6 tables, and re-asserts full RLS /
-- REVOKE / GRANT hardening (`AGENTS.md` Rule 15).
--
-- Idempotent & zero-downtime safe: can be applied once v2.431+ code is live.
-- ============================================================================

-- ============================================================================
-- 1. `public.pulse_cash_adjustments` -> Semantic Key (`section_key`, `period_ym`, `semantic_line_key`)
-- ============================================================================
ALTER TABLE public.pulse_cash_adjustments
  ADD COLUMN IF NOT EXISTS section_key TEXT NOT NULL DEFAULT 'primary',
  ADD COLUMN IF NOT EXISTS semantic_line_key TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_cash_adjustments
  ALTER COLUMN sheet_row_num DROP NOT NULL,
  ALTER COLUMN sheet_col_idx DROP NOT NULL;

UPDATE public.pulse_cash_adjustments
SET
  section_key = CASE WHEN COALESCE(sheet_row_num, 0) > 44 THEN 'secondary' ELSE 'primary' END,
  semantic_line_key = COALESCE(NULLIF(TRIM(line_key), ''), 'row_' || COALESCE(sheet_row_num::text, id::text)),
  period_ym = COALESCE(NULLIF(TRIM(period_ym), ''), 'col_' || COALESCE(sheet_col_idx::text, '0'))
WHERE semantic_line_key = ''
   OR section_key NOT IN ('primary', 'secondary')
   OR period_ym = '';

WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY client_id, section_key, period_ym, semantic_line_key
           ORDER BY COALESCE(sheet_row_num, 0), COALESCE(sheet_col_idx, 0), id
         ) AS rn
  FROM public.pulse_cash_adjustments
)
UPDATE public.pulse_cash_adjustments t
SET semantic_line_key = t.semantic_line_key || '#' || r.rn::text
FROM ranked r
WHERE t.id = r.id AND r.rn > 1;

DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.pulse_cash_adjustments'::regclass
      AND contype = 'u'
      AND conname <> 'uq_pulse_cash_adjustments_semantic'
  LOOP
    EXECUTE format('ALTER TABLE public.pulse_cash_adjustments DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'pulse_cash_adjustments_section_key_check'
      AND conrelid = 'public.pulse_cash_adjustments'::regclass
  ) THEN
    ALTER TABLE public.pulse_cash_adjustments
      ADD CONSTRAINT pulse_cash_adjustments_section_key_check
      CHECK (section_key IN ('primary', 'secondary'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_pulse_cash_adjustments_semantic'
      AND conrelid = 'public.pulse_cash_adjustments'::regclass
  ) THEN
    ALTER TABLE public.pulse_cash_adjustments
      ADD CONSTRAINT uq_pulse_cash_adjustments_semantic
      UNIQUE (client_id, section_key, period_ym, semantic_line_key);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_pulse_cash_adjustments_client_sec_ym
  ON public.pulse_cash_adjustments (client_id, section_key, period_ym);

-- ============================================================================
-- 2. `public.accounting_invoices` -> Semantic Key (`source_record_key`)
-- ============================================================================
ALTER TABLE public.accounting_invoices
  ADD COLUMN IF NOT EXISTS source_record_key TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;

ALTER TABLE public.accounting_invoices
  ALTER COLUMN sheet_row_num DROP NOT NULL;

UPDATE public.accounting_invoices
SET sort_order = COALESCE(sheet_row_num, 0)
WHERE sort_order = 0 AND sheet_row_num IS NOT NULL;

WITH base_keys AS (
  SELECT id,
         client_id,
         record_kind,
         COALESCE(
           NULLIF(TRIM(external_id), ''),
           CASE WHEN record_kind = 'revenue_line' THEN 'rev_' ELSE 'row_' END || COALESCE(sheet_row_num::text, id::text)
         ) AS base_key,
         COALESCE(sheet_row_num, 0) AS ord_row
  FROM public.accounting_invoices
),
ranked AS (
  SELECT id,
         base_key,
         ROW_NUMBER() OVER (
           PARTITION BY client_id, record_kind, base_key
           ORDER BY ord_row, id
         ) AS rn
  FROM base_keys
)
UPDATE public.accounting_invoices t
SET source_record_key = CASE WHEN r.rn = 1 THEN r.base_key ELSE r.base_key || '#' || r.rn::text END
FROM ranked r
WHERE t.id = r.id
  AND t.source_record_key = '';

DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.accounting_invoices'::regclass
      AND contype = 'u'
      AND conname <> 'uq_accounting_invoices_client_kind_key'
  LOOP
    EXECUTE format('ALTER TABLE public.accounting_invoices DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_accounting_invoices_client_kind_key'
      AND conrelid = 'public.accounting_invoices'::regclass
  ) THEN
    ALTER TABLE public.accounting_invoices
      ADD CONSTRAINT uq_accounting_invoices_client_kind_key
      UNIQUE (client_id, record_kind, source_record_key);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_accounting_invoices_client_kind_sort
  ON public.accounting_invoices (client_id, record_kind, sort_order);

-- ============================================================================
-- 3. `public.accounting_direct_costs` -> Semantic Key (`source_record_key`)
-- ============================================================================
ALTER TABLE public.accounting_direct_costs
  ADD COLUMN IF NOT EXISTS source_record_key TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;

ALTER TABLE public.accounting_direct_costs
  ALTER COLUMN sheet_row_num DROP NOT NULL;

UPDATE public.accounting_direct_costs
SET sort_order = COALESCE(sheet_row_num, 0)
WHERE sort_order = 0 AND sheet_row_num IS NOT NULL;

WITH base_keys AS (
  SELECT id,
         client_id,
         COALESCE(NULLIF(TRIM(external_id), ''), 'no_id')
           || '|' || COALESCE(TRIM(txn_date), '')
           || '|' || LOWER(COALESCE(TRIM(account_name), ''))
           || '|' || TRIM(TO_CHAR(COALESCE(net_amount, 0), 'FM999999999990.00')) AS base_key,
         COALESCE(sheet_row_num, 0) AS ord_row
  FROM public.accounting_direct_costs
),
ranked AS (
  SELECT id,
         base_key,
         ROW_NUMBER() OVER (
           PARTITION BY client_id, base_key
           ORDER BY ord_row, id
         ) AS rn
  FROM base_keys
)
UPDATE public.accounting_direct_costs t
SET source_record_key = CASE WHEN r.rn = 1 THEN r.base_key ELSE r.base_key || '#' || r.rn::text END
FROM ranked r
WHERE t.id = r.id
  AND t.source_record_key = '';

DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.accounting_direct_costs'::regclass
      AND contype = 'u'
      AND conname <> 'uq_accounting_direct_costs_client_key'
  LOOP
    EXECUTE format('ALTER TABLE public.accounting_direct_costs DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_accounting_direct_costs_client_key'
      AND conrelid = 'public.accounting_direct_costs'::regclass
  ) THEN
    ALTER TABLE public.accounting_direct_costs
      ADD CONSTRAINT uq_accounting_direct_costs_client_key
      UNIQUE (client_id, source_record_key);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_accounting_direct_costs_client_sort
  ON public.accounting_direct_costs (client_id, sort_order);

-- ============================================================================
-- 4. `public.accounting_pl_lines` -> Semantic Key (`source_record_key`)
-- ============================================================================
ALTER TABLE public.accounting_pl_lines
  ADD COLUMN IF NOT EXISTS source_record_key TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;

ALTER TABLE public.accounting_pl_lines
  ALTER COLUMN sheet_row_num DROP NOT NULL,
  ALTER COLUMN sheet_row_num DROP DEFAULT;

UPDATE public.accounting_pl_lines
SET sort_order = COALESCE(sheet_row_num, 0)
WHERE sort_order = 0 AND sheet_row_num IS NOT NULL;

WITH base_keys AS (
  SELECT id,
         client_id,
         source_tab,
         COALESCE(NULLIF(TRIM(row_kind), ''), 'account')
           || '|' || LOWER(COALESCE(TRIM(section), ''))
           || '|' || LOWER(COALESCE(TRIM(account_name), '')) AS base_key,
         COALESCE(sheet_row_num, 0) AS ord_row
  FROM public.accounting_pl_lines
),
ranked AS (
  SELECT id,
         base_key,
         ROW_NUMBER() OVER (
           PARTITION BY client_id, source_tab, base_key
           ORDER BY ord_row, id
         ) AS rn
  FROM base_keys
)
UPDATE public.accounting_pl_lines t
SET source_record_key = CASE WHEN r.rn = 1 THEN r.base_key ELSE r.base_key || '#' || r.rn::text END
FROM ranked r
WHERE t.id = r.id
  AND t.source_record_key = '';

DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.accounting_pl_lines'::regclass
      AND contype = 'u'
      AND conname <> 'uq_accounting_pl_lines_client_tab_key'
  LOOP
    EXECUTE format('ALTER TABLE public.accounting_pl_lines DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_accounting_pl_lines_client_tab_key'
      AND conrelid = 'public.accounting_pl_lines'::regclass
  ) THEN
    ALTER TABLE public.accounting_pl_lines
      ADD CONSTRAINT uq_accounting_pl_lines_client_tab_key
      UNIQUE (client_id, source_tab, source_record_key);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_accounting_pl_lines_client_tab_sort
  ON public.accounting_pl_lines (client_id, source_tab, sort_order);

-- ============================================================================
-- 5. `public.crm_deals_raw` -> Semantic Key (`source_record_key`)
-- ============================================================================
ALTER TABLE public.crm_deals_raw
  ADD COLUMN IF NOT EXISTS source_record_key TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;

ALTER TABLE public.crm_deals_raw
  ALTER COLUMN sheet_row_num DROP NOT NULL;

UPDATE public.crm_deals_raw
SET sort_order = COALESCE(sheet_row_num, 0)
WHERE sort_order = 0 AND sheet_row_num IS NOT NULL;

WITH base_keys AS (
  SELECT id,
         client_id,
         COALESCE(NULLIF(TRIM(external_id), ''), 'no_id')
           || '|' || LOWER(COALESCE(TRIM(company_name), ''))
           || '|' || LOWER(COALESCE(TRIM(deal_name), '')) AS base_key,
         COALESCE(sheet_row_num, 0) AS ord_row
  FROM public.crm_deals_raw
),
ranked AS (
  SELECT id,
         base_key,
         ROW_NUMBER() OVER (
           PARTITION BY client_id, base_key
           ORDER BY ord_row, id
         ) AS rn
  FROM base_keys
)
UPDATE public.crm_deals_raw t
SET source_record_key = CASE WHEN r.rn = 1 THEN r.base_key ELSE r.base_key || '#' || r.rn::text END
FROM ranked r
WHERE t.id = r.id
  AND t.source_record_key = '';

DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.crm_deals_raw'::regclass
      AND contype = 'u'
      AND conname <> 'uq_crm_deals_raw_client_key'
  LOOP
    EXECUTE format('ALTER TABLE public.crm_deals_raw DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_crm_deals_raw_client_key'
      AND conrelid = 'public.crm_deals_raw'::regclass
  ) THEN
    ALTER TABLE public.crm_deals_raw
      ADD CONSTRAINT uq_crm_deals_raw_client_key
      UNIQUE (client_id, source_record_key);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_crm_deals_raw_client_sort
  ON public.crm_deals_raw (client_id, sort_order);

-- ============================================================================
-- 6. `public.time_entries_raw` -> Semantic Key (`source_record_key`)
-- ============================================================================
ALTER TABLE public.time_entries_raw
  ADD COLUMN IF NOT EXISTS source_record_key TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;

ALTER TABLE public.time_entries_raw
  ALTER COLUMN sheet_row_num DROP NOT NULL,
  ALTER COLUMN sheet_row_num DROP DEFAULT;

UPDATE public.time_entries_raw
SET sort_order = COALESCE(sheet_row_num, 0)
WHERE sort_order = 0 AND sheet_row_num IS NOT NULL;

WITH base_keys AS (
  SELECT id,
         client_id,
         entry_kind,
         COALESCE(TRIM(month_date), '')
           || '|' || LOWER(COALESCE(TRIM(staff_name), ''))
           || '|' || LOWER(COALESCE(TRIM(client_label), ''))
           || '|' || LOWER(COALESCE(TRIM(job_label), '')) AS base_key,
         COALESCE(sheet_row_num, 0) AS ord_row
  FROM public.time_entries_raw
),
ranked AS (
  SELECT id,
         base_key,
         ROW_NUMBER() OVER (
           PARTITION BY client_id, entry_kind, base_key
           ORDER BY ord_row, id
         ) AS rn
  FROM base_keys
)
UPDATE public.time_entries_raw t
SET source_record_key = CASE WHEN r.rn = 1 THEN r.base_key ELSE r.base_key || '#' || r.rn::text END
FROM ranked r
WHERE t.id = r.id
  AND t.source_record_key = '';

DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.time_entries_raw'::regclass
      AND contype = 'u'
      AND conname <> 'uq_time_entries_raw_client_kind_key'
  LOOP
    EXECUTE format('ALTER TABLE public.time_entries_raw DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_time_entries_raw_client_kind_key'
      AND conrelid = 'public.time_entries_raw'::regclass
  ) THEN
    ALTER TABLE public.time_entries_raw
      ADD CONSTRAINT uq_time_entries_raw_client_kind_key
      UNIQUE (client_id, entry_kind, source_record_key);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_time_entries_raw_client_kind_sort
  ON public.time_entries_raw (client_id, entry_kind, sort_order);

-- ============================================================================
-- 7. RE-ASSERT RLS / REVOKE / GRANT HARDENING ON ALL 6 MODIFIED TABLES
-- ============================================================================
DO $$
DECLARE
  v_tbl TEXT;
  v_pol TEXT;
BEGIN
  FOREACH v_tbl IN ARRAY ARRAY[
    'pulse_cash_adjustments',
    'accounting_invoices',
    'accounting_direct_costs',
    'accounting_pl_lines',
    'crm_deals_raw',
    'time_entries_raw'
  ]
  LOOP
    v_pol := v_tbl || '_deny_all_anon';
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_tbl);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_pol, v_tbl);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR ALL TO anon, authenticated USING (false) WITH CHECK (false)',
      v_pol,
      v_tbl
    );
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', v_tbl);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO postgres, service_role', v_tbl);
  END LOOP;
END $$;

NOTIFY pgrst, 'reload schema';
