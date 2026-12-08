-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0041: PHASE 11 STAGE 4
-- PURE INGESTION, RECONCILIATION & ENTITY-NATIVE TRIAGE
-- ============================================================================
-- Eliminates remaining Master raw_row / bridge / RevComp / Recon / Discrepancy
-- spreadsheet grid dependencies:
--   1. `public.pulse_external_crm_rows` + backfill from
--      `pulse_master_sync_configs.{crm_google_bridge_grid, crm_excel_bridge_grid, crm_excel_copy_grid}`
--   2. `public.time_entries_raw.monthly_overrides` + backfill from `staff_config.raw_row[5+]`
--   3. `public.bank_recon_periods` typed columns (`platform_tag`, `completion_value`, `header_meta`)
--      + `public.bank_recon_items` typed columns (`is_non_cash`, `matched_entity_type`,
--        `matched_entity_id`, `matched_metric_key`, `matched_period_ym`, `cp_flag_value`)
--   4. `public.pulse_bank_recon_breakdowns` + backfill from `bank_recon_periods.breakdowns_json`
--   5. `public.pulse_pl_adjustments` + backfill from `bank_recon_periods.pl_adds_json`
--   6. `public.pulse_discrepancies` typed columns (`period_ym`, `entity_type`) + FK backfill
--
-- Security model (AGENTS.md Rule 15):
--   - All new tables enable RLS with explicit default-deny policies for
--     `anon` and `authenticated`; runtime access runs exclusively via `service_role`.
--   - All backfills use valid UNIQUE constraints / guarded casts and are 100% idempotent.
-- ============================================================================

-- ============================================================================
-- 1. `public.pulse_external_crm_rows` (Typed external CRM bridge rows)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.pulse_external_crm_rows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  source_kind TEXT NOT NULL CHECK (source_kind IN ('google_bridge', 'excel_bridge', 'excel_copy')),
  row_order INTEGER NOT NULL DEFAULT 0,
  is_header BOOLEAN NOT NULL DEFAULT FALSE,
  external_row_id TEXT NOT NULL DEFAULT '',
  row_values JSONB NOT NULL DEFAULT '[]'::jsonb,
  row_object JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_external_crm_rows_client_kind_order
    UNIQUE (client_id, source_kind, row_order)
);

CREATE INDEX IF NOT EXISTS idx_pulse_external_crm_rows_client_kind
  ON public.pulse_external_crm_rows (client_id, source_kind, row_order);

CREATE INDEX IF NOT EXISTS idx_pulse_external_crm_rows_client_updated
  ON public.pulse_external_crm_rows (client_id, updated_at DESC);

DROP TRIGGER IF EXISTS trg_pulse_external_crm_rows_updated_at ON public.pulse_external_crm_rows;
CREATE TRIGGER trg_pulse_external_crm_rows_updated_at
  BEFORE UPDATE ON public.pulse_external_crm_rows
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_external_crm_rows ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_external_crm_rows_deny_all_anon ON public.pulse_external_crm_rows;
CREATE POLICY pulse_external_crm_rows_deny_all_anon
  ON public.pulse_external_crm_rows
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_external_crm_rows FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_external_crm_rows TO postgres, service_role;

DO $$
DECLARE
  cfg_rec RECORD;
  v_kind TEXT;
  v_arr JSONB;
  v_headers JSONB;
  v_row RECORD;
  v_row_order INTEGER;
  v_is_header BOOLEAN;
  v_row_values JSONB;
  v_row_obj JSONB;
  v_hdr TEXT;
  v_ext_id TEXT;
  c INTEGER;
  v_hdr_len INTEGER;
  v_row_len INTEGER;
BEGIN
  FOR cfg_rec IN
    SELECT client_id, client_name, crm_google_bridge_grid, crm_excel_bridge_grid, crm_excel_copy_grid
    FROM public.pulse_master_sync_configs
    WHERE client_id IS NOT NULL
  LOOP
    FOR v_kind, v_arr IN
      SELECT * FROM (VALUES
        ('google_bridge'::text, cfg_rec.crm_google_bridge_grid),
        ('excel_bridge'::text, cfg_rec.crm_excel_bridge_grid),
        ('excel_copy'::text, cfg_rec.crm_excel_copy_grid)
      ) AS src(kind, grid)
    LOOP
      IF v_arr IS NULL OR jsonb_typeof(v_arr) <> 'array' OR jsonb_array_length(v_arr) = 0 THEN
        CONTINUE;
      END IF;

      v_headers := CASE WHEN jsonb_typeof(v_arr->0) = 'array' THEN v_arr->0 ELSE '[]'::jsonb END;
      v_hdr_len := jsonb_array_length(v_headers);

      FOR v_row IN
        SELECT val, ord
        FROM jsonb_array_elements(v_arr) WITH ORDINALITY AS elem(val, ord)
      LOOP
        v_row_order := (v_row.ord - 1)::integer;
        v_is_header := (v_row_order = 0);
        v_row_values := CASE WHEN jsonb_typeof(v_row.val) = 'array' THEN v_row.val ELSE '[]'::jsonb END;
        v_row_len := jsonb_array_length(v_row_values);
        v_row_obj := '{}'::jsonb;

        IF NOT v_is_header AND v_hdr_len > 0 AND v_row_len > 0 THEN
          FOR c IN 0 .. LEAST(v_hdr_len, v_row_len) - 1 LOOP
            v_hdr := BTRIM(COALESCE(v_headers->>c, ''));
            IF v_hdr <> '' AND v_hdr NOT IN ('__proto__', 'constructor', 'prototype') THEN
              v_row_obj := jsonb_set(v_row_obj, ARRAY[v_hdr], COALESCE(v_row_values->c, '""'::jsonb), true);
            END IF;
          END LOOP;
        END IF;

        v_ext_id := CASE
          WHEN NOT v_is_header AND v_row_len > 0 AND jsonb_typeof(v_row_values->0) IN ('string', 'number')
            THEN LEFT(BTRIM(v_row_values->>0), 255)
          ELSE ''
        END;

        INSERT INTO public.pulse_external_crm_rows (
          client_id, client_name, source_kind, row_order, is_header, external_row_id, row_values, row_object, updated_at
        )
        VALUES (
          cfg_rec.client_id,
          COALESCE(cfg_rec.client_name, ''),
          v_kind,
          v_row_order,
          v_is_header,
          v_ext_id,
          v_row_values,
          v_row_obj,
          NOW()
        )
        ON CONFLICT ON CONSTRAINT uq_pulse_external_crm_rows_client_kind_order
        DO UPDATE SET
          client_name = EXCLUDED.client_name,
          is_header = EXCLUDED.is_header,
          external_row_id = EXCLUDED.external_row_id,
          row_values = EXCLUDED.row_values,
          row_object = EXCLUDED.row_object,
          updated_at = NOW();
      END LOOP;
    END LOOP;
  END LOOP;
END $$;

-- ============================================================================
-- 2. `public.time_entries_raw.monthly_overrides` (Staff config month columns)
-- ============================================================================
ALTER TABLE public.time_entries_raw
  ADD COLUMN IF NOT EXISTS monthly_overrides JSONB NOT NULL DEFAULT '{}'::jsonb;

UPDATE public.time_entries_raw t
SET monthly_overrides = COALESCE((
  SELECT jsonb_object_agg((elem.ord - 1)::text, elem.val)
  FROM jsonb_array_elements(t.raw_row) WITH ORDINALITY AS elem(val, ord)
  WHERE (elem.ord - 1) >= 5
    AND elem.val IS NOT NULL
    AND jsonb_typeof(elem.val) <> 'null'
    AND NOT (jsonb_typeof(elem.val) = 'string' AND BTRIM(elem.val #>> '{}') = '')
), '{}'::jsonb)
WHERE t.entry_kind = 'staff_config'
  AND jsonb_typeof(t.raw_row) = 'array'
  AND jsonb_array_length(t.raw_row) > 5
  AND t.monthly_overrides = '{}'::jsonb;

-- ============================================================================
-- 3. `public.bank_recon_periods` & `public.bank_recon_items` TYPED COLUMNS
-- ============================================================================
ALTER TABLE public.bank_recon_periods
  ADD COLUMN IF NOT EXISTS platform_tag TEXT,
  ADD COLUMN IF NOT EXISTS completion_value TEXT,
  ADD COLUMN IF NOT EXISTS header_meta JSONB NOT NULL DEFAULT '{}'::jsonb;

UPDATE public.bank_recon_periods
SET
  platform_tag = COALESCE(platform_tag, NULLIF(BTRIM(raw_da1), '')),
  completion_value = COALESCE(
    completion_value,
    CASE
      WHEN raw_cr2 IS NULL OR jsonb_typeof(raw_cr2) = 'null' THEN NULL
      WHEN jsonb_typeof(raw_cr2) = 'object' THEN NULLIF(BTRIM(COALESCE(raw_cr2->>'value', '')), '')
      ELSE NULLIF(BTRIM(raw_cr2 #>> '{}'), '')
    END
  ),
  header_meta = CASE
    WHEN header_meta = '{}'::jsonb AND jsonb_typeof(period_frame) = 'object' THEN
      jsonb_build_object(
        'hasDa1', COALESCE((period_frame->>'hasDa1') IN ('true', 'TRUE'), FALSE),
        'headerRows', CASE
          WHEN jsonb_typeof(period_frame->'headerRows') = 'array' THEN period_frame->'headerRows'
          ELSE '[]'::jsonb
        END
      )
    ELSE header_meta
  END
WHERE platform_tag IS NULL
   OR completion_value IS NULL
   OR header_meta = '{}'::jsonb;

ALTER TABLE public.bank_recon_items
  ADD COLUMN IF NOT EXISTS is_non_cash BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS matched_entity_type TEXT,
  ADD COLUMN IF NOT EXISTS matched_entity_id UUID,
  ADD COLUMN IF NOT EXISTS matched_metric_key TEXT,
  ADD COLUMN IF NOT EXISTS matched_period_ym TEXT,
  ADD COLUMN IF NOT EXISTS cp_flag_value TEXT;

UPDATE public.bank_recon_items
SET
  is_non_cash = (
    item_type = 'non_cash'
    OR COALESCE(LOWER(BTRIM(metadata->>'isNonCash')) = 'true', FALSE)
  ),
  matched_entity_type = COALESCE(
    matched_entity_type,
    NULLIF(BTRIM(COALESCE(metadata->>'matchedEntityType', '')), '')
  ),
  matched_entity_id = COALESCE(
    matched_entity_id,
    CASE
      WHEN COALESCE(metadata->>'matchedEntityId', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN (metadata->>'matchedEntityId')::uuid
      ELSE NULL
    END
  ),
  matched_metric_key = COALESCE(
    matched_metric_key,
    NULLIF(BTRIM(COALESCE(metadata->>'matchedMetricKey', '')), '')
  ),
  matched_period_ym = COALESCE(
    matched_period_ym,
    NULLIF(BTRIM(COALESCE(metadata->>'matchedPeriodYm', '')), '')
  ),
  cp_flag_value = COALESCE(
    cp_flag_value,
    CASE
      WHEN raw_cp IS NULL OR jsonb_typeof(raw_cp) = 'null' THEN NULL
      WHEN jsonb_typeof(raw_cp) = 'object' THEN NULLIF(BTRIM(COALESCE(raw_cp->>'value', '')), '')
      ELSE NULLIF(BTRIM(raw_cp #>> '{}'), '')
    END
  )
WHERE is_non_cash IS DISTINCT FROM (
    item_type = 'non_cash'
    OR COALESCE(LOWER(BTRIM(metadata->>'isNonCash')) = 'true', FALSE)
  )
   OR (matched_entity_type IS NULL AND COALESCE(metadata->>'matchedEntityType', '') <> '')
   OR (cp_flag_value IS NULL AND raw_cp IS NOT NULL AND jsonb_typeof(raw_cp) <> 'null');

-- ============================================================================
-- 4. `public.pulse_bank_recon_breakdowns` (Uncapped typed breakdown lines)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.pulse_bank_recon_breakdowns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  period_id UUID REFERENCES public.bank_recon_periods(id) ON DELETE CASCADE,
  month_key TEXT NOT NULL,
  breakdown_kind TEXT NOT NULL CHECK (breakdown_kind IN ('revenue', 'contractors', 'direct_costs')),
  line_order INTEGER NOT NULL DEFAULT 0,
  source_row_num INTEGER,
  cells_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  matched_entity_type TEXT,
  matched_entity_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_bank_recon_breakdowns_client_month_kind_order
    UNIQUE (client_id, month_key, breakdown_kind, line_order)
);

CREATE INDEX IF NOT EXISTS idx_pulse_bank_recon_breakdowns_client_month
  ON public.pulse_bank_recon_breakdowns (client_id, month_key, breakdown_kind, line_order);

CREATE INDEX IF NOT EXISTS idx_pulse_bank_recon_breakdowns_period
  ON public.pulse_bank_recon_breakdowns (period_id)
  WHERE period_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_pulse_bank_recon_breakdowns_updated_at ON public.pulse_bank_recon_breakdowns;
CREATE TRIGGER trg_pulse_bank_recon_breakdowns_updated_at
  BEFORE UPDATE ON public.pulse_bank_recon_breakdowns
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_bank_recon_breakdowns ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_bank_recon_breakdowns_deny_all_anon ON public.pulse_bank_recon_breakdowns;
CREATE POLICY pulse_bank_recon_breakdowns_deny_all_anon
  ON public.pulse_bank_recon_breakdowns
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_bank_recon_breakdowns FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_bank_recon_breakdowns TO postgres, service_role;

DO $$
DECLARE
  bp RECORD;
  v_kind TEXT;
  v_arr JSONB;
  elem RECORD;
  v_row_num INTEGER;
  v_cells JSONB;
BEGIN
  FOR bp IN
    SELECT id, client_id, client_name, month_key, breakdowns_json
    FROM public.bank_recon_periods
    WHERE client_id IS NOT NULL
      AND jsonb_typeof(breakdowns_json) = 'object'
  LOOP
    FOR v_kind, v_arr IN
      SELECT * FROM (VALUES
        ('revenue'::text, bp.breakdowns_json->'revenue'),
        ('contractors'::text, bp.breakdowns_json->'contractors'),
        ('direct_costs'::text, COALESCE(bp.breakdowns_json->'directCosts', bp.breakdowns_json->'direct_costs'))
      ) AS b(kind, arr)
    LOOP
      IF v_arr IS NULL OR jsonb_typeof(v_arr) <> 'array' OR jsonb_array_length(v_arr) = 0 THEN
        CONTINUE;
      END IF;

      FOR elem IN
        SELECT val, ord
        FROM jsonb_array_elements(v_arr) WITH ORDINALITY AS rows_src(val, ord)
      LOOP
        v_row_num := CASE
          WHEN jsonb_typeof(elem.val) = 'object' AND COALESCE(elem.val->>'rowNum', elem.val->>'sourceRowNum', '') ~ '^\d{1,7}$'
            THEN COALESCE(elem.val->>'rowNum', elem.val->>'sourceRowNum')::integer
          ELSE NULL
        END;
        v_cells := CASE
          WHEN jsonb_typeof(elem.val) = 'array' THEN elem.val
          WHEN jsonb_typeof(elem.val) = 'object' AND jsonb_typeof(elem.val->'cells') = 'array' THEN elem.val->'cells'
          ELSE '[]'::jsonb
        END;

        INSERT INTO public.pulse_bank_recon_breakdowns (
          client_id, client_name, period_id, month_key, breakdown_kind, line_order, source_row_num, cells_json, updated_at
        )
        VALUES (
          bp.client_id,
          COALESCE(bp.client_name, ''),
          bp.id,
          bp.month_key,
          v_kind,
          (elem.ord - 1)::integer,
          v_row_num,
          v_cells,
          NOW()
        )
        ON CONFLICT ON CONSTRAINT uq_pulse_bank_recon_breakdowns_client_month_kind_order
        DO UPDATE SET
          client_name = EXCLUDED.client_name,
          period_id = EXCLUDED.period_id,
          source_row_num = EXCLUDED.source_row_num,
          cells_json = EXCLUDED.cells_json,
          updated_at = NOW();
      END LOOP;
    END LOOP;
  END LOOP;
END $$;

-- ============================================================================
-- 5. `public.pulse_pl_adjustments` (Typed monthly P&L adjustment rows)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.pulse_pl_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  month_key TEXT NOT NULL,
  period_ym TEXT NOT NULL DEFAULT '',
  line_order INTEGER NOT NULL DEFAULT 0,
  account_name TEXT NOT NULL DEFAULT '',
  amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  raw_amount JSONB NOT NULL DEFAULT 'null'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_pl_adjustments_client_month_order
    UNIQUE (client_id, month_key, line_order)
);

CREATE INDEX IF NOT EXISTS idx_pulse_pl_adjustments_client_month
  ON public.pulse_pl_adjustments (client_id, month_key, line_order);

CREATE INDEX IF NOT EXISTS idx_pulse_pl_adjustments_client_ym
  ON public.pulse_pl_adjustments (client_id, period_ym)
  WHERE period_ym <> '';

DROP TRIGGER IF EXISTS trg_pulse_pl_adjustments_updated_at ON public.pulse_pl_adjustments;
CREATE TRIGGER trg_pulse_pl_adjustments_updated_at
  BEFORE UPDATE ON public.pulse_pl_adjustments
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_pl_adjustments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_pl_adjustments_deny_all_anon ON public.pulse_pl_adjustments;
CREATE POLICY pulse_pl_adjustments_deny_all_anon
  ON public.pulse_pl_adjustments
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_pl_adjustments FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_pl_adjustments TO postgres, service_role;

DO $$
DECLARE
  bp RECORD;
  v_period_ym TEXT;
  elem RECORD;
  v_acc TEXT;
  v_amt_num NUMERIC(14, 2);
  v_amt_str TEXT;
BEGIN
  FOR bp IN
    SELECT client_id, client_name, month_key, iso_month, pl_adds_json
    FROM public.bank_recon_periods
    WHERE client_id IS NOT NULL
      AND jsonb_typeof(pl_adds_json) = 'array'
      AND jsonb_array_length(pl_adds_json) > 0
  LOOP
    v_period_ym := CASE
      WHEN COALESCE(bp.iso_month, '') ~ '^\d{4}-\d{2}' THEN SUBSTRING(bp.iso_month FROM 1 FOR 7)
      WHEN COALESCE(bp.month_key, '') ~ '^\d{4}$' THEN '20' || SUBSTRING(bp.month_key FROM 1 FOR 2) || '-' || SUBSTRING(bp.month_key FROM 3 FOR 2)
      ELSE ''
    END;

    FOR elem IN
      SELECT val, ord
      FROM jsonb_array_elements(bp.pl_adds_json) WITH ORDINALITY AS src(val, ord)
    LOOP
      v_acc := BTRIM(COALESCE(elem.val->>'accountName', elem.val->>'account_name', ''));
      v_amt_str := BTRIM(REPLACE(COALESCE(elem.val->>'amount', ''), ',', ''));
      v_amt_num := CASE
        WHEN jsonb_typeof(elem.val->'amount') = 'number'
          THEN ROUND((elem.val->>'amount')::numeric, 2)
        WHEN v_amt_str ~ '^-?\d+(\.\d+)?$'
          THEN ROUND(v_amt_str::numeric, 2)
        ELSE 0
      END;

      INSERT INTO public.pulse_pl_adjustments (
        client_id, client_name, month_key, period_ym, line_order, account_name, amount, raw_amount, updated_at
      )
      VALUES (
        bp.client_id,
        COALESCE(bp.client_name, ''),
        bp.month_key,
        v_period_ym,
        (elem.ord - 1)::integer,
        v_acc,
        v_amt_num,
        COALESCE(elem.val->'amount', 'null'::jsonb),
        NOW()
      )
      ON CONFLICT ON CONSTRAINT uq_pulse_pl_adjustments_client_month_order
      DO UPDATE SET
        client_name = EXCLUDED.client_name,
        period_ym = EXCLUDED.period_ym,
        account_name = EXCLUDED.account_name,
        amount = EXCLUDED.amount,
        raw_amount = EXCLUDED.raw_amount,
        updated_at = NOW();
    END LOOP;
  END LOOP;
END $$;

-- ============================================================================
-- 6. `public.pulse_discrepancies` TYPED ENTITY METADATA
-- ============================================================================
ALTER TABLE public.pulse_discrepancies
  ADD COLUMN IF NOT EXISTS period_ym TEXT,
  ADD COLUMN IF NOT EXISTS entity_type TEXT;

CREATE INDEX IF NOT EXISTS idx_pulse_discrepancies_entity_type
  ON public.pulse_discrepancies (client_id, entity_type, is_flagged)
  WHERE entity_type IS NOT NULL;

UPDATE public.pulse_discrepancies
SET entity_type = CASE
  WHEN job_invoice_id IS NOT NULL THEN 'job_invoice'
  WHEN job_expense_id IS NOT NULL THEN 'job_expense'
  WHEN outgoing_item_id IS NOT NULL THEN 'outgoing_item'
  WHEN contractor_entry_id IS NOT NULL THEN 'contractor_entry'
  WHEN retainer_period_id IS NOT NULL THEN 'retainer_period'
  WHEN job_id IS NOT NULL THEN 'job'
  WHEN crm_deal_id IS NOT NULL THEN 'crm_deal'
  WHEN accounting_id IS NOT NULL THEN CASE
    WHEN domain = 'inv' THEN 'accounting_invoice'
    WHEN domain = 'dir' THEN 'accounting_direct_cost'
    ELSE 'accounting_record'
  END
  ELSE NULL
END
WHERE entity_type IS NULL
  AND (
    job_invoice_id IS NOT NULL
    OR job_expense_id IS NOT NULL
    OR outgoing_item_id IS NOT NULL
    OR contractor_entry_id IS NOT NULL
    OR retainer_period_id IS NOT NULL
    OR job_id IS NOT NULL
    OR crm_deal_id IS NOT NULL
    OR accounting_id IS NOT NULL
  );
