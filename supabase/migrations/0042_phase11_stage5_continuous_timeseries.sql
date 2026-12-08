-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0042: PHASE 11 STAGE 5
-- CONTINUOUS MULTI-YEAR TIME-SERIES ENGINE & INCREMENTAL DAG STATE
-- ============================================================================
-- Introduces coordinate-free continuous time-series tables keyed by
-- `(client_id, scenario_id, metric_key, product_line_key, period_ym)`:
--   1. `public.pulse_metric_series`:
--      Continuous multi-year statement & KPI series across all FYs + Year 0,
--      supporting unlimited product lines (`PL1..PL15+`) and `FY:<yyyy-mm>` totals.
--   2. `public.pulse_job_period_recognitions`:
--      Uncapped per-job monthly recognition, billing, cash & VAT series
--      replacing the fixed 36-month workbook rollup horizon.
--   3. `public.pulse_calc_dag_states`:
--      Per-tenant calculation DAG watermark, `pipeline_date_bucket`,
--      `reconciled_through_ym`, typed `statement_inputs` (removing read/write
--      reliance on raw statement rows for overrides/flags/allocations), and
--      full IEEE-754 float64 `domain_vectors` for zero-penny-drift incremental
--      sub-DAG recalculation.
--
-- Note: Existing 3-FY Bridge statement tables (`pulse_financial_statements`,
-- `pulse_cashflow_lines`, `pulse_vat_schedules`, `pulse_year0_lines`,
-- `pulse_job_monthly_rollups`) are intentionally preserved in Stage 5 so live
-- Google Sheet Bridge projection (`Rule 17`), `verify:stage:live:full`, and
-- Stage 6 deferred Management Reporting consumers remain 100% compatible.
--
-- Security model (AGENTS.md Rule 15):
--   - All new tables enable + force RLS with explicit default-deny policies for
--     `anon` and `authenticated`; runtime access runs exclusively via `service_role`.
--   - All backfills use named UNIQUE constraints and guarded casts (100% idempotent).
-- ============================================================================

-- ============================================================================
-- 1. `public.pulse_metric_series`
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.pulse_metric_series (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  scenario_id TEXT NOT NULL DEFAULT 'base',
  statement_scope TEXT NOT NULL CHECK (
    statement_scope IN (
      'performance',
      'pnl',
      'dashboard',
      'cashflow',
      'vat',
      'gp_by_pl',
      'budget',
      'nb_to_find',
      'year0',
      'calcs'
    )
  ),
  metric_key TEXT NOT NULL,
  product_line_key TEXT NOT NULL DEFAULT '',
  period_ym TEXT NOT NULL,
  row_index INTEGER,
  line_label TEXT NOT NULL DEFAULT '',
  numeric_value NUMERIC(20, 6),
  text_value TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_metric_series_key
    UNIQUE (client_id, scenario_id, statement_scope, metric_key, product_line_key, period_ym)
);

CREATE INDEX IF NOT EXISTS idx_pulse_metric_series_client_scope_ym
  ON public.pulse_metric_series (client_id, scenario_id, statement_scope, period_ym);

CREATE INDEX IF NOT EXISTS idx_pulse_metric_series_client_pl
  ON public.pulse_metric_series (client_id, scenario_id, product_line_key, period_ym)
  WHERE product_line_key <> '';

CREATE INDEX IF NOT EXISTS idx_pulse_metric_series_client_updated
  ON public.pulse_metric_series (client_id, updated_at DESC);

DROP TRIGGER IF EXISTS trg_pulse_metric_series_updated_at ON public.pulse_metric_series;
CREATE TRIGGER trg_pulse_metric_series_updated_at
  BEFORE UPDATE ON public.pulse_metric_series
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_metric_series ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_metric_series FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_metric_series_deny_all_anon ON public.pulse_metric_series;
CREATE POLICY pulse_metric_series_deny_all_anon
  ON public.pulse_metric_series
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_metric_series FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_metric_series TO postgres, service_role;

-- ============================================================================
-- 2. `public.pulse_job_period_recognitions`
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.pulse_job_period_recognitions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  scenario_id TEXT NOT NULL DEFAULT 'base',
  job_id UUID NOT NULL REFERENCES public.pulse_jobs(id) ON DELETE CASCADE,
  tab_type TEXT NOT NULL DEFAULT 'confirmed' CHECK (tab_type IN ('confirmed', 'pipeline')),
  product_line_key TEXT NOT NULL DEFAULT 'PL1',
  is_retainer BOOLEAN NOT NULL DEFAULT FALSE,
  period_ym TEXT NOT NULL,
  recognised_revenue NUMERIC(20, 4) NOT NULL DEFAULT 0,
  recognised_net_income NUMERIC(20, 4) NOT NULL DEFAULT 0,
  recognised_direct_cost NUMERIC(20, 4) NOT NULL DEFAULT 0,
  unweighted_revenue NUMERIC(20, 4) NOT NULL DEFAULT 0,
  booked_revenue NUMERIC(20, 4) NOT NULL DEFAULT 0,
  booked_income NUMERIC(20, 4) NOT NULL DEFAULT 0,
  recharged_amount NUMERIC(20, 4) NOT NULL DEFAULT 0,
  invoiced_raised NUMERIC(20, 4) NOT NULL DEFAULT 0,
  invoiced_cash NUMERIC(20, 4) NOT NULL DEFAULT 0,
  expense_cash NUMERIC(20, 4) NOT NULL DEFAULT 0,
  output_vat_invoiced NUMERIC(20, 4) NOT NULL DEFAULT 0,
  input_vat_cost_rec NUMERIC(20, 4) NOT NULL DEFAULT 0,
  output_vat_cash_in NUMERIC(20, 4) NOT NULL DEFAULT 0,
  input_vat_cost_paid NUMERIC(20, 4) NOT NULL DEFAULT 0,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_job_period_recognitions_key
    UNIQUE (client_id, scenario_id, job_id, period_ym)
);

CREATE INDEX IF NOT EXISTS idx_pulse_job_period_rec_client_ym
  ON public.pulse_job_period_recognitions (client_id, scenario_id, period_ym);

CREATE INDEX IF NOT EXISTS idx_pulse_job_period_rec_job
  ON public.pulse_job_period_recognitions (job_id, period_ym);

CREATE INDEX IF NOT EXISTS idx_pulse_job_period_rec_client_updated
  ON public.pulse_job_period_recognitions (client_id, updated_at DESC);

DROP TRIGGER IF EXISTS trg_pulse_job_period_recognitions_updated_at ON public.pulse_job_period_recognitions;
CREATE TRIGGER trg_pulse_job_period_recognitions_updated_at
  BEFORE UPDATE ON public.pulse_job_period_recognitions
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_job_period_recognitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_job_period_recognitions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_job_period_recognitions_deny_all_anon ON public.pulse_job_period_recognitions;
CREATE POLICY pulse_job_period_recognitions_deny_all_anon
  ON public.pulse_job_period_recognitions
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_job_period_recognitions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_job_period_recognitions TO postgres, service_role;

-- ============================================================================
-- 3. `public.pulse_calc_dag_states`
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.pulse_calc_dag_states (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  scenario_id TEXT NOT NULL DEFAULT 'base',
  fy_start_date TEXT NOT NULL DEFAULT '',
  fy_count INTEGER NOT NULL DEFAULT 3,
  reconciled_through_ym TEXT NOT NULL DEFAULT '',
  pipeline_date_bucket TEXT NOT NULL DEFAULT 'STATIC',
  horizon_fy_idx INTEGER NOT NULL DEFAULT 0,
  statement_inputs JSONB NOT NULL DEFAULT '{}'::jsonb,
  domain_vectors JSONB NOT NULL DEFAULT '{}'::jsonb,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_calc_dag_states_client_scen
    UNIQUE (client_id, scenario_id)
);

CREATE INDEX IF NOT EXISTS idx_pulse_calc_dag_states_client_updated
  ON public.pulse_calc_dag_states (client_id, updated_at DESC);

DROP TRIGGER IF EXISTS trg_pulse_calc_dag_states_updated_at ON public.pulse_calc_dag_states;
CREATE TRIGGER trg_pulse_calc_dag_states_updated_at
  BEFORE UPDATE ON public.pulse_calc_dag_states
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_calc_dag_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_calc_dag_states FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_calc_dag_states_deny_all_anon ON public.pulse_calc_dag_states;
CREATE POLICY pulse_calc_dag_states_deny_all_anon
  ON public.pulse_calc_dag_states
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_calc_dag_states FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_calc_dag_states TO postgres, service_role;

-- ============================================================================
-- 4. IDEMPOTENT BACKFILL OF EXISTING STATEMENTS, CASHFLOW, VAT, YEAR0 & CALCS
-- ============================================================================
DO $$
DECLARE
  cl_rec RECORD;
  v_anchor_start DATE;
  v_bridge_start DATE;
  v_fy_start_raw TEXT;
  v_sheet_start_raw TEXT;
  v_fy_count INTEGER;
  v_roll_ym TEXT;
  v_rec_through_ym TEXT;
  st_rec RECORD;
  cf_rec RECORD;
  vt_rec RECORD;
  y0_rec RECORD;
  rl_rec RECORD;
  kv RECORD;
  v_fy_idx INTEGER;
  v_fy_arr JSONB;
  v_m_idx INTEGER;
  v_elem TEXT;
  v_ym TEXT;
  v_fy_ym TEXT;
  v_num NUMERIC(20, 6);
  v_txt TEXT;
  v_band_arr JSONB;
  v_band_idx INTEGER;
  v_y0_start DATE;
  v_tot_key TEXT;
  v_tot_txt TEXT;
  v_calc_pairs TEXT[][];
  v_idx INTEGER;
BEGIN
  FOR cl_rec IN
    SELECT
      c.id AS client_id,
      c.client_name,
      tki.fy_start_date,
      tki.sheet_fy_start_date,
      tki.fy_count
    FROM public.clients c
    LEFT JOIN public.tenant_key_info tki ON tki.client_id = c.id
  LOOP
    v_anchor_start := NULL;
    v_bridge_start := NULL;
    v_fy_count := GREATEST(3, COALESCE(cl_rec.fy_count, 3));

    -- 1) Look up Month 1 YYYY-MM from pulse_job_monthly_rollups (reflects the 3-FY Bridge window start)
    SELECT iso_month INTO v_roll_ym
    FROM public.pulse_job_monthly_rollups
    WHERE client_id = cl_rec.client_id
      AND month_index = 1
      AND iso_month ~ '^\d{4}-\d{2}$'
    LIMIT 1;

    -- 2) Parse tenant_key_info.fy_start_date first for v_anchor_start (used for fy_months_by_index '0..N' & year0)
    v_fy_start_raw := BTRIM(COALESCE(cl_rec.fy_start_date, ''));
    IF v_fy_start_raw <> '' THEN
      BEGIN
        IF v_fy_start_raw ~ '^\d{4}-\d{2}' THEN
          v_anchor_start := DATE_TRUNC('month', TO_DATE(SUBSTRING(v_fy_start_raw FROM 1 FOR 7) || '-01', 'YYYY-MM-DD'))::DATE;
        ELSIF v_fy_start_raw ~ '^\d{4,5}(\.\d+)?$' THEN
          v_anchor_start := DATE_TRUNC('month', ('1899-12-30'::DATE + FLOOR(v_fy_start_raw::NUMERIC)::INTEGER))::DATE;
        ELSIF v_fy_start_raw ~ '^\d{1,2}-[A-Za-z]{3}-\d{2,4}$' THEN
          v_anchor_start := DATE_TRUNC('month', TO_DATE(v_fy_start_raw, 'DD-Mon-YYYY'))::DATE;
        ELSIF v_fy_start_raw ~ '^\d{1,2}/\d{1,2}/\d{4}$' THEN
          v_anchor_start := DATE_TRUNC('month', TO_DATE(v_fy_start_raw, 'DD/MM/YYYY'))::DATE;
        END IF;
      EXCEPTION WHEN OTHERS THEN
        v_anchor_start := NULL;
      END;
    END IF;
    IF v_anchor_start IS NULL AND v_roll_ym IS NOT NULL THEN
      v_anchor_start := TO_DATE(v_roll_ym || '-01', 'YYYY-MM-DD');
    END IF;

    IF v_anchor_start IS NULL THEN
      CONTINUE;
    END IF;

    -- 3) Resolve Bridge window start (`sheet_fy_start_date` first, then `v_roll_ym`, fallback `v_anchor_start`)
    v_sheet_start_raw := BTRIM(COALESCE(cl_rec.sheet_fy_start_date, ''));
    IF v_sheet_start_raw <> '' THEN
      BEGIN
        IF v_sheet_start_raw ~ '^\d{4}-\d{2}' THEN
          v_bridge_start := DATE_TRUNC('month', TO_DATE(SUBSTRING(v_sheet_start_raw FROM 1 FOR 7) || '-01', 'YYYY-MM-DD'))::DATE;
        ELSIF v_sheet_start_raw ~ '^\d{4,5}(\.\d+)?$' THEN
          v_bridge_start := DATE_TRUNC('month', ('1899-12-30'::DATE + FLOOR(v_sheet_start_raw::NUMERIC)::INTEGER))::DATE;
        ELSIF v_sheet_start_raw ~ '^\d{1,2}-[A-Za-z]{3}-\d{2,4}$' THEN
          v_bridge_start := DATE_TRUNC('month', TO_DATE(v_sheet_start_raw, 'DD-Mon-YYYY'))::DATE;
        ELSIF v_sheet_start_raw ~ '^\d{1,2}/\d{1,2}/\d{4}$' THEN
          v_bridge_start := DATE_TRUNC('month', TO_DATE(v_sheet_start_raw, 'DD/MM/YYYY'))::DATE;
        END IF;
      EXCEPTION WHEN OTHERS THEN
        v_bridge_start := NULL;
      END;
    END IF;
    IF v_bridge_start IS NULL AND v_roll_ym IS NOT NULL THEN
      v_bridge_start := TO_DATE(v_roll_ym || '-01', 'YYYY-MM-DD');
    END IF;
    IF v_bridge_start IS NULL THEN
      v_bridge_start := v_anchor_start;
    END IF;

    -- A) Backfill `pulse_financial_statements` (`performance`, `dashboard`, `gp_by_pl`)
    FOR st_rec IN
      SELECT statement_type, row_index, line_label, fy1_months, fy1_total, fy2_months, fy2_total, fy3_months, fy3_total, fy_months_by_index, fy_totals_by_index
      FROM public.pulse_financial_statements
      WHERE client_id = cl_rec.client_id
    LOOP
      IF st_rec.row_index IS NULL OR st_rec.row_index <= 0 THEN
        CONTINUE;
      END IF;

      IF st_rec.fy_months_by_index IS NOT NULL
         AND jsonb_typeof(st_rec.fy_months_by_index) = 'object'
         AND st_rec.fy_months_by_index <> '{}'::jsonb THEN
        FOR kv IN SELECT key, value FROM jsonb_each(st_rec.fy_months_by_index) LOOP
          IF kv.key !~ '^\d+$' OR jsonb_typeof(kv.value) <> 'array' THEN CONTINUE; END IF;
          v_fy_idx := kv.key::INTEGER;
          v_fy_arr := kv.value;
          FOR v_m_idx IN 0 .. LEAST(11, jsonb_array_length(v_fy_arr) - 1) LOOP
            v_elem := BTRIM(COALESCE(v_fy_arr->>v_m_idx, ''));
            IF v_elem = '' THEN CONTINUE; END IF;
            v_ym := TO_CHAR((v_anchor_start + ((v_fy_idx * 12 + v_m_idx) || ' months')::INTERVAL)::DATE, 'YYYY-MM');
            IF v_elem ~ '^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$' THEN
              v_num := v_elem::NUMERIC(20, 6);
              v_txt := NULL;
            ELSE
              v_num := NULL;
              v_txt := v_elem;
            END IF;
            INSERT INTO public.pulse_metric_series (
              client_id, client_name, scenario_id, statement_scope, metric_key, product_line_key, period_ym, row_index, line_label, numeric_value, text_value
            ) VALUES (
              cl_rec.client_id, cl_rec.client_name, 'base', st_rec.statement_type, 'R' || st_rec.row_index::TEXT, '', v_ym, st_rec.row_index, COALESCE(st_rec.line_label, ''), v_num, v_txt
            )
            ON CONFLICT ON CONSTRAINT uq_pulse_metric_series_key DO UPDATE SET
              row_index = EXCLUDED.row_index,
              line_label = EXCLUDED.line_label,
              numeric_value = EXCLUDED.numeric_value,
              text_value = EXCLUDED.text_value,
              updated_at = NOW();
          END LOOP;
        END LOOP;
      ELSE
        FOR v_band_idx IN 0 .. 2 LOOP
          v_band_arr := CASE v_band_idx WHEN 0 THEN st_rec.fy1_months WHEN 1 THEN st_rec.fy2_months ELSE st_rec.fy3_months END;
          IF v_band_arr IS NULL OR jsonb_typeof(v_band_arr) <> 'array' THEN CONTINUE; END IF;
          FOR v_m_idx IN 0 .. LEAST(11, jsonb_array_length(v_band_arr) - 1) LOOP
            v_elem := BTRIM(COALESCE(v_band_arr->>v_m_idx, ''));
            IF v_elem = '' THEN CONTINUE; END IF;
            v_ym := TO_CHAR((v_bridge_start + ((v_band_idx * 12 + v_m_idx) || ' months')::INTERVAL)::DATE, 'YYYY-MM');
            IF v_elem ~ '^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$' THEN
              v_num := v_elem::NUMERIC(20, 6);
              v_txt := NULL;
            ELSE
              v_num := NULL;
              v_txt := v_elem;
            END IF;
            INSERT INTO public.pulse_metric_series (
              client_id, client_name, scenario_id, statement_scope, metric_key, product_line_key, period_ym, row_index, line_label, numeric_value, text_value
            ) VALUES (
              cl_rec.client_id, cl_rec.client_name, 'base', st_rec.statement_type, 'R' || st_rec.row_index::TEXT, '', v_ym, st_rec.row_index, COALESCE(st_rec.line_label, ''), v_num, v_txt
            )
            ON CONFLICT ON CONSTRAINT uq_pulse_metric_series_key DO UPDATE SET
              row_index = EXCLUDED.row_index,
              line_label = EXCLUDED.line_label,
              numeric_value = EXCLUDED.numeric_value,
              text_value = EXCLUDED.text_value,
              updated_at = NOW();
          END LOOP;
        END LOOP;
      END IF;

      -- FY summary points (`FY:<yyyy-mm>`)
      IF st_rec.fy_totals_by_index IS NOT NULL
         AND jsonb_typeof(st_rec.fy_totals_by_index) = 'object'
         AND st_rec.fy_totals_by_index <> '{}'::jsonb THEN
        FOR kv IN SELECT key, value FROM jsonb_each(st_rec.fy_totals_by_index) LOOP
          IF kv.key !~ '^\d+$' THEN CONTINUE; END IF;
          v_tot_txt := BTRIM(COALESCE(kv.value #>> '{}', ''));
          IF v_tot_txt = '' OR v_tot_txt !~ '^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$' THEN CONTINUE; END IF;
          v_fy_idx := kv.key::INTEGER;
          v_fy_ym := 'FY:' || TO_CHAR((v_anchor_start + ((v_fy_idx * 12) || ' months')::INTERVAL)::DATE, 'YYYY-MM');
          INSERT INTO public.pulse_metric_series (
            client_id, client_name, scenario_id, statement_scope, metric_key, product_line_key, period_ym, row_index, line_label, numeric_value, text_value
          ) VALUES (
            cl_rec.client_id, cl_rec.client_name, 'base', st_rec.statement_type, 'R' || st_rec.row_index::TEXT, '', v_fy_ym, st_rec.row_index, COALESCE(st_rec.line_label, ''), v_tot_txt::NUMERIC(20, 6), NULL
          )
          ON CONFLICT ON CONSTRAINT uq_pulse_metric_series_key DO UPDATE SET
            row_index = EXCLUDED.row_index,
            line_label = EXCLUDED.line_label,
            numeric_value = EXCLUDED.numeric_value,
            updated_at = NOW();
        END LOOP;
      ELSE
        FOR v_band_idx IN 0 .. 2 LOOP
          v_num := CASE v_band_idx WHEN 0 THEN st_rec.fy1_total WHEN 1 THEN st_rec.fy2_total ELSE st_rec.fy3_total END;
          IF v_num IS NULL THEN CONTINUE; END IF;
          v_fy_ym := 'FY:' || TO_CHAR((v_bridge_start + ((v_band_idx * 12) || ' months')::INTERVAL)::DATE, 'YYYY-MM');
          INSERT INTO public.pulse_metric_series (
            client_id, client_name, scenario_id, statement_scope, metric_key, product_line_key, period_ym, row_index, line_label, numeric_value, text_value
          ) VALUES (
            cl_rec.client_id, cl_rec.client_name, 'base', st_rec.statement_type, 'R' || st_rec.row_index::TEXT, '', v_fy_ym, st_rec.row_index, COALESCE(st_rec.line_label, ''), v_num, NULL
          )
          ON CONFLICT ON CONSTRAINT uq_pulse_metric_series_key DO UPDATE SET
            row_index = EXCLUDED.row_index,
            line_label = EXCLUDED.line_label,
            numeric_value = EXCLUDED.numeric_value,
            updated_at = NOW();
        END LOOP;
      END IF;
    END LOOP;

    -- B) Backfill `pulse_cashflow_lines` (`cashflow`)
    FOR cf_rec IN
      SELECT row_index, line_label, monthly_values, fy_months_by_index
      FROM public.pulse_cashflow_lines
      WHERE client_id = cl_rec.client_id
    LOOP
      IF cf_rec.row_index IS NULL OR cf_rec.row_index <= 1 THEN
        CONTINUE;
      END IF;
      IF cf_rec.fy_months_by_index IS NOT NULL
         AND jsonb_typeof(cf_rec.fy_months_by_index) = 'object'
         AND cf_rec.fy_months_by_index <> '{}'::jsonb THEN
        FOR kv IN SELECT key, value FROM jsonb_each(cf_rec.fy_months_by_index) LOOP
          IF kv.key !~ '^\d+$' OR jsonb_typeof(kv.value) <> 'array' THEN CONTINUE; END IF;
          v_fy_idx := kv.key::INTEGER;
          v_fy_arr := kv.value;
          FOR v_m_idx IN 0 .. LEAST(11, jsonb_array_length(v_fy_arr) - 1) LOOP
            v_elem := BTRIM(COALESCE(v_fy_arr->>v_m_idx, ''));
            IF v_elem = '' THEN CONTINUE; END IF;
            v_ym := TO_CHAR((v_anchor_start + ((v_fy_idx * 12 + v_m_idx) || ' months')::INTERVAL)::DATE, 'YYYY-MM');
            IF v_elem ~ '^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$' THEN
              v_num := v_elem::NUMERIC(20, 6);
              v_txt := NULL;
            ELSE
              v_num := NULL;
              v_txt := v_elem;
            END IF;
            INSERT INTO public.pulse_metric_series (
              client_id, client_name, scenario_id, statement_scope, metric_key, product_line_key, period_ym, row_index, line_label, numeric_value, text_value
            ) VALUES (
              cl_rec.client_id, cl_rec.client_name, 'base', 'cashflow', 'R' || cf_rec.row_index::TEXT, '', v_ym, cf_rec.row_index, COALESCE(cf_rec.line_label, ''), v_num, v_txt
            )
            ON CONFLICT ON CONSTRAINT uq_pulse_metric_series_key DO UPDATE SET
              row_index = EXCLUDED.row_index,
              line_label = EXCLUDED.line_label,
              numeric_value = EXCLUDED.numeric_value,
              text_value = EXCLUDED.text_value,
              updated_at = NOW();
          END LOOP;
        END LOOP;
      ELSIF cf_rec.monthly_values IS NOT NULL AND jsonb_typeof(cf_rec.monthly_values) = 'array' THEN
        FOR v_m_idx IN 0 .. LEAST(35, jsonb_array_length(cf_rec.monthly_values) - 1) LOOP
          v_elem := BTRIM(COALESCE(cf_rec.monthly_values->>v_m_idx, ''));
          IF v_elem = '' THEN CONTINUE; END IF;
          v_ym := TO_CHAR((v_bridge_start + (v_m_idx || ' months')::INTERVAL)::DATE, 'YYYY-MM');
          IF v_elem ~ '^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$' THEN
            v_num := v_elem::NUMERIC(20, 6);
            v_txt := NULL;
          ELSE
            v_num := NULL;
            v_txt := v_elem;
          END IF;
          INSERT INTO public.pulse_metric_series (
            client_id, client_name, scenario_id, statement_scope, metric_key, product_line_key, period_ym, row_index, line_label, numeric_value, text_value
          ) VALUES (
            cl_rec.client_id, cl_rec.client_name, 'base', 'cashflow', 'R' || cf_rec.row_index::TEXT, '', v_ym, cf_rec.row_index, COALESCE(cf_rec.line_label, ''), v_num, v_txt
          )
          ON CONFLICT ON CONSTRAINT uq_pulse_metric_series_key DO UPDATE SET
            row_index = EXCLUDED.row_index,
            line_label = EXCLUDED.line_label,
            numeric_value = EXCLUDED.numeric_value,
            text_value = EXCLUDED.text_value,
            updated_at = NOW();
        END LOOP;
      END IF;
    END LOOP;

    -- C) Backfill `pulse_vat_schedules` (`vat`)
    FOR vt_rec IN
      SELECT row_index, line_label, fy1_months, fy2_months, fy3_months, fy_months_by_index
      FROM public.pulse_vat_schedules
      WHERE client_id = cl_rec.client_id
    LOOP
      IF vt_rec.row_index IS NULL OR vt_rec.row_index <= 1 THEN
        CONTINUE;
      END IF;
      IF vt_rec.fy_months_by_index IS NOT NULL
         AND jsonb_typeof(vt_rec.fy_months_by_index) = 'object'
         AND vt_rec.fy_months_by_index <> '{}'::jsonb THEN
        FOR kv IN SELECT key, value FROM jsonb_each(vt_rec.fy_months_by_index) LOOP
          IF kv.key !~ '^\d+$' OR jsonb_typeof(kv.value) <> 'array' THEN CONTINUE; END IF;
          v_fy_idx := kv.key::INTEGER;
          v_fy_arr := kv.value;
          FOR v_m_idx IN 0 .. LEAST(11, jsonb_array_length(v_fy_arr) - 1) LOOP
            v_elem := BTRIM(COALESCE(v_fy_arr->>v_m_idx, ''));
            IF v_elem = '' THEN CONTINUE; END IF;
            v_ym := TO_CHAR((v_anchor_start + ((v_fy_idx * 12 + v_m_idx) || ' months')::INTERVAL)::DATE, 'YYYY-MM');
            IF v_elem ~ '^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$' THEN
              v_num := v_elem::NUMERIC(20, 6);
              v_txt := NULL;
            ELSE
              v_num := NULL;
              v_txt := v_elem;
            END IF;
            INSERT INTO public.pulse_metric_series (
              client_id, client_name, scenario_id, statement_scope, metric_key, product_line_key, period_ym, row_index, line_label, numeric_value, text_value
            ) VALUES (
              cl_rec.client_id, cl_rec.client_name, 'base', 'vat', 'R' || vt_rec.row_index::TEXT, '', v_ym, vt_rec.row_index, COALESCE(vt_rec.line_label, ''), v_num, v_txt
            )
            ON CONFLICT ON CONSTRAINT uq_pulse_metric_series_key DO UPDATE SET
              row_index = EXCLUDED.row_index,
              line_label = EXCLUDED.line_label,
              numeric_value = EXCLUDED.numeric_value,
              text_value = EXCLUDED.text_value,
              updated_at = NOW();
          END LOOP;
        END LOOP;
      ELSE
        FOR v_band_idx IN 0 .. 2 LOOP
          v_band_arr := CASE v_band_idx WHEN 0 THEN vt_rec.fy1_months WHEN 1 THEN vt_rec.fy2_months ELSE vt_rec.fy3_months END;
          IF v_band_arr IS NULL OR jsonb_typeof(v_band_arr) <> 'array' THEN CONTINUE; END IF;
          FOR v_m_idx IN 0 .. LEAST(11, jsonb_array_length(v_band_arr) - 1) LOOP
            v_elem := BTRIM(COALESCE(v_band_arr->>v_m_idx, ''));
            IF v_elem = '' THEN CONTINUE; END IF;
            v_ym := TO_CHAR((v_bridge_start + ((v_band_idx * 12 + v_m_idx) || ' months')::INTERVAL)::DATE, 'YYYY-MM');
            IF v_elem ~ '^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$' THEN
              v_num := v_elem::NUMERIC(20, 6);
              v_txt := NULL;
            ELSE
              v_num := NULL;
              v_txt := v_elem;
            END IF;
            INSERT INTO public.pulse_metric_series (
              client_id, client_name, scenario_id, statement_scope, metric_key, product_line_key, period_ym, row_index, line_label, numeric_value, text_value
            ) VALUES (
              cl_rec.client_id, cl_rec.client_name, 'base', 'vat', 'R' || vt_rec.row_index::TEXT, '', v_ym, vt_rec.row_index, COALESCE(vt_rec.line_label, ''), v_num, v_txt
            )
            ON CONFLICT ON CONSTRAINT uq_pulse_metric_series_key DO UPDATE SET
              row_index = EXCLUDED.row_index,
              line_label = EXCLUDED.line_label,
              numeric_value = EXCLUDED.numeric_value,
              text_value = EXCLUDED.text_value,
              updated_at = NOW();
          END LOOP;
        END LOOP;
      END IF;
    END LOOP;

    -- D) Backfill `pulse_year0_lines` (`year0`)
    v_y0_start := (v_anchor_start - INTERVAL '12 months')::DATE;
    FOR y0_rec IN
      SELECT row_index, line_label, fy0_months, fy0_total
      FROM public.pulse_year0_lines
      WHERE client_id = cl_rec.client_id
    LOOP
      IF y0_rec.row_index IS NULL OR y0_rec.row_index <= 1 THEN
        CONTINUE;
      END IF;
      IF y0_rec.fy0_months IS NOT NULL AND jsonb_typeof(y0_rec.fy0_months) = 'array' THEN
        FOR v_m_idx IN 0 .. LEAST(11, jsonb_array_length(y0_rec.fy0_months) - 1) LOOP
          v_elem := BTRIM(COALESCE(y0_rec.fy0_months->>v_m_idx, ''));
          IF v_elem = '' THEN CONTINUE; END IF;
          v_ym := TO_CHAR((v_y0_start + (v_m_idx || ' months')::INTERVAL)::DATE, 'YYYY-MM');
          IF v_elem ~ '^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$' THEN
            v_num := v_elem::NUMERIC(20, 6);
            v_txt := NULL;
          ELSE
            v_num := NULL;
            v_txt := v_elem;
          END IF;
          INSERT INTO public.pulse_metric_series (
            client_id, client_name, scenario_id, statement_scope, metric_key, product_line_key, period_ym, row_index, line_label, numeric_value, text_value
          ) VALUES (
            cl_rec.client_id, cl_rec.client_name, 'base', 'year0', 'R' || y0_rec.row_index::TEXT, '', v_ym, y0_rec.row_index, COALESCE(y0_rec.line_label, ''), v_num, v_txt
          )
          ON CONFLICT ON CONSTRAINT uq_pulse_metric_series_key DO UPDATE SET
            row_index = EXCLUDED.row_index,
            line_label = EXCLUDED.line_label,
            numeric_value = EXCLUDED.numeric_value,
            text_value = EXCLUDED.text_value,
            updated_at = NOW();
        END LOOP;
      END IF;
      IF y0_rec.fy0_total IS NOT NULL THEN
        v_fy_ym := 'FY:' || TO_CHAR(v_y0_start, 'YYYY-MM');
        INSERT INTO public.pulse_metric_series (
          client_id, client_name, scenario_id, statement_scope, metric_key, product_line_key, period_ym, row_index, line_label, numeric_value, text_value
        ) VALUES (
          cl_rec.client_id, cl_rec.client_name, 'base', 'year0', 'R' || y0_rec.row_index::TEXT, '', v_fy_ym, y0_rec.row_index, COALESCE(y0_rec.line_label, ''), y0_rec.fy0_total, NULL
        )
        ON CONFLICT ON CONSTRAINT uq_pulse_metric_series_key DO UPDATE SET
          row_index = EXCLUDED.row_index,
          line_label = EXCLUDED.line_label,
          numeric_value = EXCLUDED.numeric_value,
          updated_at = NOW();
      END IF;
    END LOOP;

    -- E) Backfill `pulse_job_monthly_rollups` (`calcs`)
    FOR rl_rec IN
      SELECT
        iso_month,
        confirmed_revenue,
        confirmed_net_income,
        confirmed_direct_costs,
        pipeline_revenue,
        pipeline_income,
        pipeline_direct_costs,
        confirmed_cash_in,
        pipeline_cash_in,
        confirmed_direct_costs_out,
        pipeline_direct_costs_out
      FROM public.pulse_job_monthly_rollups
      WHERE client_id = cl_rec.client_id
        AND iso_month ~ '^\d{4}-\d{2}$'
    LOOP
      v_calc_pairs := ARRAY[
        ARRAY['confirmed_revenue', COALESCE(rl_rec.confirmed_revenue, 0)::TEXT],
        ARRAY['confirmed_net_income', COALESCE(rl_rec.confirmed_net_income, 0)::TEXT],
        ARRAY['confirmed_direct_costs', COALESCE(rl_rec.confirmed_direct_costs, 0)::TEXT],
        ARRAY['pipeline_revenue', COALESCE(rl_rec.pipeline_revenue, 0)::TEXT],
        ARRAY['pipeline_income', COALESCE(rl_rec.pipeline_income, 0)::TEXT],
        ARRAY['pipeline_direct_costs', COALESCE(rl_rec.pipeline_direct_costs, 0)::TEXT],
        ARRAY['confirmed_cash_in', COALESCE(rl_rec.confirmed_cash_in, 0)::TEXT],
        ARRAY['pipeline_cash_in', COALESCE(rl_rec.pipeline_cash_in, 0)::TEXT],
        ARRAY['confirmed_direct_costs_out', COALESCE(rl_rec.confirmed_direct_costs_out, 0)::TEXT],
        ARRAY['pipeline_direct_costs_out', COALESCE(rl_rec.pipeline_direct_costs_out, 0)::TEXT]
      ];
      FOR v_idx IN 1 .. ARRAY_LENGTH(v_calc_pairs, 1) LOOP
        v_num := v_calc_pairs[v_idx][2]::NUMERIC(20, 6);
        IF v_num = 0 THEN CONTINUE; END IF;
        INSERT INTO public.pulse_metric_series (
          client_id, client_name, scenario_id, statement_scope, metric_key, product_line_key, period_ym, row_index, line_label, numeric_value, text_value
        ) VALUES (
          cl_rec.client_id, cl_rec.client_name, 'base', 'calcs', v_calc_pairs[v_idx][1], '', rl_rec.iso_month, NULL, v_calc_pairs[v_idx][1], v_num, NULL
        )
        ON CONFLICT ON CONSTRAINT uq_pulse_metric_series_key DO UPDATE SET
          numeric_value = EXCLUDED.numeric_value,
          updated_at = NOW();
      END LOOP;
    END LOOP;

    -- F) Seed `pulse_calc_dag_states` baseline metadata
    SELECT MAX(period_ym) INTO v_rec_through_ym
    FROM public.pulse_metric_series
    WHERE client_id = cl_rec.client_id
      AND scenario_id = 'base'
      AND statement_scope = 'performance'
      AND metric_key = 'R2'
      AND period_ym ~ '^\d{4}-\d{2}$'
      AND LOWER(COALESCE(text_value, '')) = 'actual';

    INSERT INTO public.pulse_calc_dag_states (
      client_id, client_name, scenario_id, fy_start_date, fy_count, reconciled_through_ym, pipeline_date_bucket, horizon_fy_idx, computed_at
    ) VALUES (
      cl_rec.client_id,
      cl_rec.client_name,
      'base',
      TO_CHAR(v_anchor_start, 'YYYY-MM-DD'),
      v_fy_count,
      COALESCE(v_rec_through_ym, ''),
      'STATIC',
      0,
      NOW()
    )
    ON CONFLICT ON CONSTRAINT uq_pulse_calc_dag_states_client_scen DO UPDATE SET
      client_name = EXCLUDED.client_name,
      fy_start_date = EXCLUDED.fy_start_date,
      fy_count = GREATEST(public.pulse_calc_dag_states.fy_count, EXCLUDED.fy_count),
      reconciled_through_ym = COALESCE(NULLIF(EXCLUDED.reconciled_through_ym, ''), public.pulse_calc_dag_states.reconciled_through_ym),
      updated_at = NOW();
  END LOOP;
END $$;
