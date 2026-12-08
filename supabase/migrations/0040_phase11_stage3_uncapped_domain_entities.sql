-- ============================================================================
-- Migration 0040: Phase 11 Stage 3 — Uncapped Coordinate-Free Domain Entities,
-- Multi-Year Cashflow Horizon & Normalized Outgoings Actuals / Non-Op Lines
-- ============================================================================
-- Deploy AFTER shipping the Phase 11 Stage 3 runtime bundle (which gates new
-- tables/columns behind `checkStage3SchemaStatus` for pre-DDL safety).
-- Safe & idempotent: guarded DDL + exception-safe PL/pgSQL backfills.
-- ============================================================================

-- 1. Expand `public.pulse_outgoing_items.section` check constraint to include
--    first-class Non-Operating Income & Expense items (formerly trapped in R261..R292 JSONB)
ALTER TABLE public.pulse_outgoing_items
  DROP CONSTRAINT IF EXISTS pulse_outgoing_items_section_check;

ALTER TABLE public.pulse_outgoing_items
  ADD CONSTRAINT pulse_outgoing_items_section_check
  CHECK (section IN (
    'contractor',
    'making_up_cos',
    'dividend',
    'expense',
    'system',
    'non_op_income',
    'non_op_expense'
  ));

-- 2. Normalize Outgoings Rows 304–305 (Cash & Accrual Actual Expense VAT)
--    NOTE: NULL = unfinalized/forecast (use modeled VAT); 0.00 = finalized £0 VAT actual.
CREATE TABLE IF NOT EXISTS public.pulse_vat_period_actuals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  period_ym TEXT NOT NULL CHECK (period_ym ~ '^\d{4}-\d{2}$'),
  cash_vat_actual NUMERIC(14,2),
  accrual_vat_actual NUMERIC(14,2),
  is_reconciled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, period_ym)
);

CREATE INDEX IF NOT EXISTS idx_pulse_vat_period_actuals_client_ym
  ON public.pulse_vat_period_actuals (client_id, period_ym);

DROP TRIGGER IF EXISTS trg_pulse_vat_period_actuals_updated_at ON public.pulse_vat_period_actuals;
CREATE TRIGGER trg_pulse_vat_period_actuals_updated_at
  BEFORE UPDATE ON public.pulse_vat_period_actuals
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_vat_period_actuals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_vat_period_actuals FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_vat_period_actuals_deny_all_anon ON public.pulse_vat_period_actuals;
CREATE POLICY pulse_vat_period_actuals_deny_all_anon
  ON public.pulse_vat_period_actuals
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_vat_period_actuals FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_vat_period_actuals TO postgres, service_role;

-- 3. Normalize Outgoings Row 300 (Per-Month Overhead Transaction Breakdown JSON)
CREATE TABLE IF NOT EXISTS public.pulse_outgoing_period_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  period_ym TEXT NOT NULL CHECK (period_ym ~ '^\d{4}-\d{2}$'),
  txn_index INTEGER NOT NULL CHECK (txn_index >= 0),
  txn_date TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  supplier_desc TEXT NOT NULL DEFAULT '',
  reference TEXT NOT NULL DEFAULT '',
  net_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  vat_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  gross_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  paid_date TEXT NOT NULL DEFAULT '',
  is_unreconciled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, period_ym, txn_index)
);

CREATE INDEX IF NOT EXISTS idx_pulse_outgoing_period_txns_client_ym
  ON public.pulse_outgoing_period_transactions (client_id, period_ym, txn_index);

DROP TRIGGER IF EXISTS trg_pulse_outgoing_period_transactions_updated_at ON public.pulse_outgoing_period_transactions;
CREATE TRIGGER trg_pulse_outgoing_period_transactions_updated_at
  BEFORE UPDATE ON public.pulse_outgoing_period_transactions
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_outgoing_period_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_outgoing_period_transactions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_outgoing_period_transactions_deny_all_anon ON public.pulse_outgoing_period_transactions;
CREATE POLICY pulse_outgoing_period_transactions_deny_all_anon
  ON public.pulse_outgoing_period_transactions
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_outgoing_period_transactions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_outgoing_period_transactions TO postgres, service_role;

-- 4. Multi-Year Dynamic Storage on `public.pulse_cashflow_lines` (matching 0035 financial statements)
ALTER TABLE public.pulse_cashflow_lines
  ADD COLUMN IF NOT EXISTS fy_months_by_index JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 5. Lift `pulse_allocate_sheet_rows` ceilings (max count 200 -> 10000, default max row 5000 -> 50000)
CREATE OR REPLACE FUNCTION public.pulse_allocate_sheet_rows(
  p_client_id UUID,
  p_tab_type TEXT,
  p_count INTEGER DEFAULT 1,
  p_min_row INTEGER DEFAULT 2,
  p_max_row INTEGER DEFAULT 50000
)
RETURNS INTEGER[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tab TEXT := lower(trim(COALESCE(p_tab_type, '')));
  v_occupied INTEGER[];
  v_result INTEGER[] := ARRAY[]::INTEGER[];
  v_candidate INTEGER;
  v_start INTEGER;
  v_run INTEGER;
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;
  IF p_count IS NULL OR p_count < 1 OR p_count > 10000 THEN
    RAISE EXCEPTION 'p_count must be between 1 and 10000';
  END IF;
  IF p_min_row IS NULL OR p_max_row IS NULL OR p_min_row < 1 OR p_max_row < p_min_row THEN
    RAISE EXCEPTION 'Invalid row bounds [%, %]', p_min_row, p_max_row;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(p_client_id::text || ':row_alloc:' || v_tab));

  IF v_tab IN ('confirmed', 'pipeline') THEN
    SELECT COALESCE(array_agg(DISTINCT occ ORDER BY occ), ARRAY[]::INTEGER[])
      INTO v_occupied
    FROM (
      SELECT generate_series(
        j.sheet_row_num,
        j.sheet_row_num + GREATEST(0, COALESCE(j.sheet_child_row_count, 0))
      ) AS occ
      FROM public.pulse_jobs j
      WHERE j.client_id = p_client_id
        AND lower(trim(j.tab_type)) = v_tab
        AND j.sheet_row_num IS NOT NULL
    ) s
    WHERE occ BETWEEN p_min_row AND p_max_row;

    SELECT COALESCE(MAX(occ), p_min_row - 1) + 1
      INTO v_start
    FROM unnest(v_occupied) AS occ;
    IF v_start < p_min_row THEN
      v_start := p_min_row;
    END IF;
  ELSIF v_tab = 'salaries' THEN
    SELECT COALESCE(array_agg(DISTINCT e.sheet_row_num ORDER BY e.sheet_row_num), ARRAY[]::INTEGER[])
      INTO v_occupied
    FROM public.pulse_employees e
    WHERE e.client_id = p_client_id
      AND e.sheet_row_num BETWEEN p_min_row AND p_max_row;
    v_start := p_min_row;
  ELSIF v_tab = 'outgoings' THEN
    SELECT COALESCE(array_agg(DISTINCT o.sheet_row_num ORDER BY o.sheet_row_num), ARRAY[]::INTEGER[])
      INTO v_occupied
    FROM public.pulse_outgoing_items o
    WHERE o.client_id = p_client_id
      AND o.sheet_row_num BETWEEN p_min_row AND p_max_row;
    v_start := p_min_row;
  ELSIF v_tab = 'budget' THEN
    SELECT COALESCE(array_agg(DISTINCT b.sheet_row_num ORDER BY b.sheet_row_num), ARRAY[]::INTEGER[])
      INTO v_occupied
    FROM public.pulse_budget_items b
    WHERE b.client_id = p_client_id
      AND b.sheet_row_num BETWEEN p_min_row AND p_max_row;
    v_start := p_min_row;
  ELSE
    RAISE EXCEPTION 'Unsupported tab_type for row allocation: %', p_tab_type;
  END IF;

  FOR pass_idx IN 1..2 LOOP
    v_candidate := CASE WHEN pass_idx = 1 THEN v_start ELSE p_min_row END;
    v_run := 0;
    v_result := ARRAY[]::INTEGER[];
    WHILE v_candidate <= p_max_row LOOP
      IF v_candidate = ANY(v_occupied) THEN
        v_run := 0;
        v_result := ARRAY[]::INTEGER[];
      ELSE
        v_result := array_append(v_result, v_candidate);
        v_run := v_run + 1;
        IF v_run = p_count THEN
          RETURN v_result;
        END IF;
      END IF;
      v_candidate := v_candidate + 1;
    END LOOP;
    EXIT WHEN v_start = p_min_row;
  END LOOP;

  RAISE EXCEPTION 'No contiguous block of % free row(s) available in [%..%] for %', p_count, p_min_row, p_max_row, p_tab_type;
END;
$$;

REVOKE ALL ON FUNCTION public.pulse_allocate_sheet_rows(UUID, TEXT, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pulse_allocate_sheet_rows(UUID, TEXT, INTEGER, INTEGER, INTEGER) TO postgres, service_role;

-- 6. Idempotent Backfill: Non-Op rows (R261..292), VAT actuals (R304..305), Row 300 transactions,
--    and strip legacy duplicated _outgoingsRollups / _salariesRollups / _budgetRollups from reconciled_rollups
DO $$
DECLARE
  nb_rec RECORD;
  v_raw_fy TEXT;
  v_start_date DATE;
  v_rows JSONB;
  v_row JSONB;
  v_r0 INTEGER;
  v_m INTEGER;
  v_col_idx INTEGER;
  v_col_key TEXT;
  v_ym TEXT;
  v_monthly_cols JSONB;
  v_monthly_ym JSONB;
  v_raw_scalars JSONB;
  v_label TEXT;
  v_has_data BOOLEAN;
  v_cell_txt TEXT;
  v_cell_num NUMERIC(14,2);
  v_row299 JSONB;
  v_row303 JSONB;
  v_row304 JSONB;
  v_r299_txt TEXT;
  v_r303_txt TEXT;
  v_r304_txt TEXT;
  v_cash_vat NUMERIC(14,2);
  v_acc_vat NUMERIC(14,2);
  v_is_reconciled BOOLEAN;
  v_txns JSONB;
  v_txn JSONB;
  v_idx INTEGER;
BEGIN
  FOR nb_rec IN
    SELECT
      nb.client_id,
      COALESCE(nb.client_name, c.client_name, '') AS client_name,
      nb.outgoings_rollups,
      COALESCE(NULLIF(BTRIM(t.sheet_fy_start_date), ''), NULLIF(BTRIM(t.fy_start_date), '')) AS raw_fy_start
    FROM public.pulse_nb_to_find nb
    JOIN public.clients c ON c.id = nb.client_id
    LEFT JOIN public.tenant_key_info t ON t.client_id = nb.client_id
    WHERE nb.outgoings_rollups IS NOT NULL
  LOOP
    v_rows := nb_rec.outgoings_rollups -> 'rows';
    IF v_rows IS NULL OR jsonb_typeof(v_rows) <> 'object' THEN
      CONTINUE;
    END IF;

    -- Parse bridge FY start date safely (serial integer, ISO YYYY-MM-DD, or D-Mon-YYYY)
    v_start_date := NULL;
    v_raw_fy := COALESCE(nb_rec.raw_fy_start, '');
    BEGIN
      IF v_raw_fy ~ '^\d+$' THEN
        v_start_date := DATE '1899-12-30' + v_raw_fy::INTEGER;
      ELSIF v_raw_fy ~ '^\d{4}-\d{2}-\d{2}' THEN
        v_start_date := substring(v_raw_fy FROM 1 FOR 10)::DATE;
      ELSIF v_raw_fy ~ '^\d{1,2}-[A-Za-z]{3}-\d{4}$' THEN
        v_start_date := to_date(v_raw_fy, 'FMDD-Mon-YYYY');
      ELSIF v_raw_fy ~ '^\d{1,2}-[A-Za-z]{3}-\d{2}$' THEN
        v_start_date := to_date(v_raw_fy, 'FMDD-Mon-YY');
      ELSIF v_raw_fy <> '' THEN
        v_start_date := to_date(v_raw_fy, 'DD-Mon-YYYY');
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_start_date := NULL;
    END;

    -- A. Backfill Non-Operating Income (261..270 -> Rows 262..271) & Expenses (281..290 -> Rows 282..291)
    FOR v_r0 IN 261..290 LOOP
      IF v_r0 BETWEEN 271 AND 280 THEN
        CONTINUE;
      END IF;
      v_row := v_rows -> (v_r0::TEXT);
      IF v_row IS NULL OR jsonb_typeof(v_row) <> 'object' THEN
        CONTINUE;
      END IF;

      v_label := BTRIM(COALESCE(v_row->>'0', ''));
      v_monthly_cols := '{}'::jsonb;
      v_monthly_ym := '{}'::jsonb;
      v_raw_scalars := jsonb_build_object(
        '0', COALESCE(v_row->'0', '""'::jsonb),
        '1', COALESCE(v_row->'1', '""'::jsonb),
        '2', COALESCE(v_row->'2', '""'::jsonb),
        '3', COALESCE(v_row->'3', '""'::jsonb),
        '4', COALESCE(v_row->'4', '""'::jsonb),
        '5', COALESCE(v_row->'5', '""'::jsonb)
      );
      v_has_data := (v_label <> '' OR BTRIM(COALESCE(v_row->>'5', '')) <> '');

      FOR v_m IN 0..35 LOOP
        v_col_idx := CASE
          WHEN v_m < 12 THEN 6 + v_m
          WHEN v_m < 24 THEN 21 + (v_m - 12)
          ELSE 36 + (v_m - 24)
        END;
        v_col_key := v_col_idx::TEXT;
        v_cell_txt := BTRIM(COALESCE(v_row->>v_col_key, ''));
        IF v_cell_txt <> '' THEN
          v_has_data := TRUE;
          BEGIN
            v_cell_num := ROUND(replace(v_cell_txt, ',', '')::NUMERIC, 2);
            v_monthly_cols := jsonb_set(v_monthly_cols, ARRAY[v_col_key], to_jsonb(v_cell_num), true);
            IF v_start_date IS NOT NULL THEN
              v_ym := to_char(date_trunc('month', v_start_date) + (v_m || ' months')::INTERVAL, 'YYYY-MM');
              v_monthly_ym := jsonb_set(v_monthly_ym, ARRAY[v_ym], to_jsonb(v_cell_num), true);
            END IF;
          EXCEPTION WHEN OTHERS THEN
            v_monthly_cols := jsonb_set(v_monthly_cols, ARRAY[v_col_key], to_jsonb(v_cell_txt), true);
          END;
        END IF;
      END LOOP;

      IF v_has_data THEN
        UPDATE public.pulse_outgoing_items
        SET
          client_name = nb_rec.client_name,
          section = CASE WHEN v_r0 <= 270 THEN 'non_op_income' ELSE 'non_op_expense' END,
          sort_order = v_r0 + 1,
          name = v_label,
          vat_applicable = COALESCE(NULLIF(BTRIM(v_row->>'1'), ''), 'No'),
          invoice_timing = COALESCE(NULLIF(BTRIM(v_row->>'2'), ''), 'Curr'),
          payment_timing = COALESCE(NULLIF(BTRIM(v_row->>'3'), ''), 'Curr'),
          monthly_amounts = v_monthly_cols,
          monthly_ym_amounts = CASE
            WHEN v_monthly_ym <> '{}'::jsonb THEN COALESCE(public.pulse_outgoing_items.monthly_ym_amounts, '{}'::jsonb) || v_monthly_ym
            ELSE public.pulse_outgoing_items.monthly_ym_amounts
          END,
          raw_scalars = v_raw_scalars,
          updated_at = NOW()
        WHERE client_id = nb_rec.client_id
          AND sheet_row_num = v_r0 + 1;

        IF NOT FOUND THEN
          INSERT INTO public.pulse_outgoing_items (
            client_id, client_name, section, sort_order, sheet_row_num, name,
            vat_applicable, invoice_timing, payment_timing, delivery_pct,
            is_hidden, is_system_row, monthly_amounts, monthly_ym_amounts, raw_scalars, updated_at
          )
          VALUES (
            nb_rec.client_id,
            nb_rec.client_name,
            CASE WHEN v_r0 <= 270 THEN 'non_op_income' ELSE 'non_op_expense' END,
            v_r0 + 1,
            v_r0 + 1,
            v_label,
            COALESCE(NULLIF(BTRIM(v_row->>'1'), ''), 'No'),
            COALESCE(NULLIF(BTRIM(v_row->>'2'), ''), 'Curr'),
            COALESCE(NULLIF(BTRIM(v_row->>'3'), ''), 'Curr'),
            0,
            LOWER(v_label) = 'hide',
            FALSE,
            v_monthly_cols,
            v_monthly_ym,
            v_raw_scalars,
            NOW()
          );
        END IF;
      END IF;
    END LOOP;

    -- B. Backfill VAT Actuals (rows 303/304) & Row 300 Transactions (row 299) per active month
    IF v_start_date IS NOT NULL THEN
      v_row299 := COALESCE(v_rows->'299', '{}'::jsonb);
      v_row303 := COALESCE(v_rows->'303', '{}'::jsonb);
      v_row304 := COALESCE(v_rows->'304', '{}'::jsonb);

      FOR v_m IN 0..35 LOOP
        v_col_idx := CASE
          WHEN v_m < 12 THEN 6 + v_m
          WHEN v_m < 24 THEN 21 + (v_m - 12)
          ELSE 36 + (v_m - 24)
        END;
        v_col_key := v_col_idx::TEXT;
        v_ym := to_char(date_trunc('month', v_start_date) + (v_m || ' months')::INTERVAL, 'YYYY-MM');

        v_r299_txt := BTRIM(COALESCE(v_row299->>v_col_key, ''));
        v_r303_txt := BTRIM(COALESCE(v_row303->>v_col_key, ''));
        v_r304_txt := BTRIM(COALESCE(v_row304->>v_col_key, ''));

        v_cash_vat := NULL;
        v_acc_vat := NULL;
        BEGIN
          IF v_r303_txt <> '' THEN v_cash_vat := ROUND(replace(v_r303_txt, ',', '')::NUMERIC, 2); END IF;
        EXCEPTION WHEN OTHERS THEN v_cash_vat := NULL; END;
        BEGIN
          IF v_r304_txt <> '' THEN v_acc_vat := ROUND(replace(v_r304_txt, ',', '')::NUMERIC, 2); END IF;
        EXCEPTION WHEN OTHERS THEN v_acc_vat := NULL; END;

        v_is_reconciled := (v_r299_txt <> '' OR v_cash_vat IS NOT NULL OR v_acc_vat IS NOT NULL);

        IF v_is_reconciled THEN
          INSERT INTO public.pulse_vat_period_actuals (
            client_id, client_name, period_ym, cash_vat_actual, accrual_vat_actual, is_reconciled, updated_at
          )
          VALUES (
            nb_rec.client_id, nb_rec.client_name, v_ym, v_cash_vat, v_acc_vat, TRUE, NOW()
          )
          ON CONFLICT (client_id, period_ym) DO UPDATE SET
            cash_vat_actual = COALESCE(EXCLUDED.cash_vat_actual, public.pulse_vat_period_actuals.cash_vat_actual),
            accrual_vat_actual = COALESCE(EXCLUDED.accrual_vat_actual, public.pulse_vat_period_actuals.accrual_vat_actual),
            is_reconciled = TRUE,
            updated_at = NOW();
        END IF;

        IF v_r299_txt LIKE '[%' THEN
          BEGIN
            v_txns := v_r299_txt::JSONB;
            IF jsonb_typeof(v_txns) = 'array' AND jsonb_array_length(v_txns) > 0 THEN
              DELETE FROM public.pulse_outgoing_period_transactions
              WHERE client_id = nb_rec.client_id AND period_ym = v_ym;

              v_idx := 0;
              FOR v_txn IN SELECT value FROM jsonb_array_elements(v_txns) LOOP
                INSERT INTO public.pulse_outgoing_period_transactions (
                  client_id, client_name, period_ym, txn_index,
                  txn_date, category, supplier_desc, reference,
                  net_amount, vat_amount, gross_amount, paid_date, is_unreconciled, updated_at
                )
                VALUES (
                  nb_rec.client_id,
                  nb_rec.client_name,
                  v_ym,
                  v_idx,
                  COALESCE(v_txn->>'d', ''),
                  COALESCE(v_txn->>'c', ''),
                  COALESCE(v_txn->>'s', ''),
                  COALESCE(v_txn->>'r', ''),
                  ROUND(COALESCE(NULLIF(BTRIM(replace(COALESCE(v_txn->>'n', ''), ',', '')), '')::NUMERIC, 0), 2),
                  ROUND(COALESCE(NULLIF(BTRIM(replace(COALESCE(v_txn->>'v', ''), ',', '')), '')::NUMERIC, 0), 2),
                  ROUND(COALESCE(NULLIF(BTRIM(replace(COALESCE(v_txn->>'g', ''), ',', '')), '')::NUMERIC, 0), 2),
                  COALESCE(v_txn->>'p', ''),
                  CASE WHEN LOWER(BTRIM(COALESCE(v_txn->>'u', ''))) IN ('true', 't', '1', 'yes') THEN TRUE ELSE FALSE END,
                  NOW()
                );
                v_idx := v_idx + 1;
              END LOOP;
            END IF;
          EXCEPTION WHEN OTHERS THEN
            NULL;
          END;
        END IF;
      END LOOP;
    END IF;
  END LOOP;
END $$;

-- 7. Remove legacy nested duplicate rollup blobs from pulse_nb_to_find.reconciled_rollups
UPDATE public.pulse_nb_to_find
SET
  reconciled_rollups = reconciled_rollups - '_outgoingsRollups' - '_salariesRollups' - '_budgetRollups',
  updated_at = NOW()
WHERE reconciled_rollups IS NOT NULL
  AND (
    reconciled_rollups ? '_outgoingsRollups'
    OR reconciled_rollups ? '_salariesRollups'
    OR reconciled_rollups ? '_budgetRollups'
  );
