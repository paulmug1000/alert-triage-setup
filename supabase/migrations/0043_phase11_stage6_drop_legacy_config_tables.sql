-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0043: PHASE 11 STAGE 6
-- CONSOLIDATE CONNECTOR / FINANCIAL / RECON METADATA & DROP LEGACY CONFIG TABLES
-- ============================================================================
-- Moves all surviving non-grid metadata onto normalized `public.tenant_key_info`,
-- `public.pulse_year0_lines`, and `public.system_config`, then permanently drops:
--   1. `public.pulse_master_sync_configs`
--   2. `public.pulse_recon_configs`
--   3. `public.pulse_financial_configs`
--
-- Safe & 100% idempotent:
--   - Uses dynamic `EXECUTE` inside `information_schema.tables` checks so this
--     migration can be re-run cleanly even after the 3 tables are dropped.
-- ============================================================================

-- 1. Add surviving metadata columns on `public.tenant_key_info`
ALTER TABLE public.tenant_key_info
  ADD COLUMN IF NOT EXISTS accounting_coa_categories JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS connector_state JSONB NOT NULL DEFAULT '{}'::jsonb;

-- 2. Backfill all surviving metadata into `tenant_key_info`, `pulse_year0_lines`, and `system_config`
DO $$
DECLARE
  has_msc BOOLEAN;
  has_fc BOOLEAN;
  has_rc BOOLEAN;
  msc_rec RECORD;
  fc_rec RECORD;
  rc_rec RECORD;
  v_conn JSONB;
  v_coa JSONB;
  v_y0_forms JSONB;
  v_y0_rows INTEGER;
  v_r0 INTEGER;
  v_row JSONB;
  v_raw_arr JSONB;
  v_fy0_months JSONB;
  v_tot_txt TEXT;
  v_tot_num NUMERIC;
  v_hist_months JSONB;
  v_eom_val JSONB;
  v_cfg_map JSONB;
  v_client_cfg JSONB;
  v_checked JSONB;
  v_cat TEXT;
  v_chk TEXT;
  v_norm TEXT;
  v_occ_counts JSONB;
  v_occ INTEGER;
  v_anchor TEXT;
  v_fin_tab_meta JSONB;
  v_tk TEXT;
  v_tv JSONB;
  v_recon_meta JSONB;
BEGIN
  -- Ensure every tenant has a base `tenant_key_info` row with required `client_name` and `normalized_key`
  INSERT INTO public.tenant_key_info (client_id, client_name, normalized_key)
  SELECT
    c.id,
    BTRIM(c.client_name),
    COALESCE(
      NULLIF(BTRIM(c.normalized_key), ''),
      NULLIF(REGEXP_REPLACE(LOWER(BTRIM(COALESCE(c.client_name, ''))), '[^a-z0-9_-]', '_', 'g'), ''),
      c.id::TEXT
    )
  FROM public.clients c
  WHERE COALESCE(BTRIM(c.client_name), '') <> ''
    AND NOT EXISTS (
      SELECT 1
      FROM public.tenant_key_info t
      WHERE t.client_id = c.id
         OR t.client_name = BTRIM(c.client_name)
         OR t.normalized_key = COALESCE(
              NULLIF(BTRIM(c.normalized_key), ''),
              NULLIF(REGEXP_REPLACE(LOWER(BTRIM(COALESCE(c.client_name, ''))), '[^a-z0-9_-]', '_', 'g'), ''),
              c.id::TEXT
            )
    )
  ON CONFLICT (client_id) DO NOTHING;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'pulse_master_sync_configs'
  ) INTO has_msc;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'pulse_financial_configs'
  ) INTO has_fc;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'pulse_recon_configs'
  ) INTO has_rc;

  -- 2A. Migrate `pulse_master_sync_configs`
  IF has_msc THEN
    SELECT value INTO v_eom_val
    FROM public.system_config
    WHERE key = 'eom_reporting_control_state'
    LIMIT 1;
    v_cfg_map := CASE
      WHEN v_eom_val IS NOT NULL AND jsonb_typeof(v_eom_val->'configsByClient') = 'object'
        THEN v_eom_val->'configsByClient'
      ELSE '{}'::jsonb
    END;

    FOR msc_rec IN EXECUTE
      'SELECT m.client_id, m.client_name,
              m.inv_headers, m.rev_headers, m.jnl_headers, m.pl_headers, m.year0_pl_headers,
              m.crm_raw_headers, m.time_data_headers, m.time_projects_headers,
              m.inv_app_list_meta, m.jnl_app_list_meta,
              m.inv_comp_controls, m.dir_comp_controls, m.crm_list_config, m.crm_comp_controls,
              m.pl_comp_meta, m.time_comp_controls,
              m.accounting_coa_categories, m.script_properties,
              m.master_year0_data_grid, m.master_year0_formulas_grid,
              m.master_starter_pl_grid, m.master_mgmt_rep_grid
       FROM public.pulse_master_sync_configs m
       WHERE m.client_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM public.clients c WHERE c.id = m.client_id)'
    LOOP
      v_y0_forms := NULL;
      IF msc_rec.master_year0_formulas_grid IS NOT NULL
         AND jsonb_typeof(msc_rec.master_year0_formulas_grid) = 'array'
         AND jsonb_array_length(msc_rec.master_year0_formulas_grid) > 0 THEN
        v_y0_forms := jsonb_strip_nulls(jsonb_build_object(
          '6', CASE WHEN jsonb_array_length(msc_rec.master_year0_formulas_grid) > 6 THEN msc_rec.master_year0_formulas_grid->6 ELSE NULL END,
          '14', CASE WHEN jsonb_array_length(msc_rec.master_year0_formulas_grid) > 14 THEN msc_rec.master_year0_formulas_grid->14 ELSE NULL END,
          '24', CASE WHEN jsonb_array_length(msc_rec.master_year0_formulas_grid) > 24 THEN msc_rec.master_year0_formulas_grid->24 ELSE NULL END
        ));
        IF v_y0_forms = '{}'::jsonb THEN
          v_y0_forms := NULL;
        END IF;
      END IF;

      v_conn := jsonb_strip_nulls(jsonb_build_object(
        'script_properties', msc_rec.script_properties,
        'inv_headers', msc_rec.inv_headers,
        'rev_headers', msc_rec.rev_headers,
        'jnl_headers', msc_rec.jnl_headers,
        'pl_headers', msc_rec.pl_headers,
        'year0_pl_headers', msc_rec.year0_pl_headers,
        'crm_raw_headers', msc_rec.crm_raw_headers,
        'time_data_headers', msc_rec.time_data_headers,
        'time_projects_headers', msc_rec.time_projects_headers,
        'inv_app_list_meta', msc_rec.inv_app_list_meta,
        'jnl_app_list_meta', msc_rec.jnl_app_list_meta,
        'inv_comp_controls', msc_rec.inv_comp_controls,
        'dir_comp_controls', msc_rec.dir_comp_controls,
        'crm_list_config', msc_rec.crm_list_config,
        'crm_comp_controls', msc_rec.crm_comp_controls,
        'pl_comp_meta', msc_rec.pl_comp_meta,
        'time_comp_controls', msc_rec.time_comp_controls,
        'year0_formula_rows', v_y0_forms
      ));

      v_coa := CASE
        WHEN msc_rec.accounting_coa_categories IS NOT NULL
             AND jsonb_typeof(msc_rec.accounting_coa_categories) = 'array'
             AND jsonb_array_length(msc_rec.accounting_coa_categories) > 0
          THEN msc_rec.accounting_coa_categories
        ELSE NULL
      END;

      v_hist_months := NULL;
      IF msc_rec.master_starter_pl_grid IS NOT NULL
         AND jsonb_typeof(msc_rec.master_starter_pl_grid) = 'array'
         AND jsonb_array_length(msc_rec.master_starter_pl_grid) > 81
         AND jsonb_typeof(msc_rec.master_starter_pl_grid->81) = 'array' THEN
        SELECT jsonb_agg(COALESCE(elem, '""'::jsonb) ORDER BY idx)
        INTO v_hist_months
        FROM (
          SELECT idx, (msc_rec.master_starter_pl_grid->81)->idx AS elem
          FROM generate_series(16, 27) AS idx
        ) sub;
      END IF;

      UPDATE public.tenant_key_info
      SET
        accounting_coa_categories = CASE
          WHEN (accounting_coa_categories IS NULL OR accounting_coa_categories = '[]'::jsonb) AND v_coa IS NOT NULL
            THEN v_coa
          ELSE COALESCE(accounting_coa_categories, '[]'::jsonb)
        END,
        connector_state = COALESCE(connector_state, '{}'::jsonb) || COALESCE(v_conn, '{}'::jsonb),
        key_info_extra = CASE
          WHEN v_hist_months IS NOT NULL AND NOT (COALESCE(key_info_extra, '{}'::jsonb) ? 'starterPlHistoricalMonths')
            THEN COALESCE(key_info_extra, '{}'::jsonb) || jsonb_build_object('starterPlHistoricalMonths', v_hist_months)
          ELSE COALESCE(key_info_extra, '{}'::jsonb)
        END,
        updated_at = NOW()
      WHERE client_id = msc_rec.client_id;

      -- Preserve Year 0 breakdown rows (cols 55..70 & rows 1..205) onto `pulse_year0_lines`
      IF msc_rec.master_year0_data_grid IS NOT NULL
         AND jsonb_typeof(msc_rec.master_year0_data_grid) = 'array' THEN
        v_y0_rows := LEAST(205, jsonb_array_length(msc_rec.master_year0_data_grid));
        FOR v_r0 IN 0 .. (v_y0_rows - 1) LOOP
          v_row := msc_rec.master_year0_data_grid->v_r0;
          IF v_row IS NULL OR jsonb_typeof(v_row) <> 'array' OR jsonb_array_length(v_row) = 0 THEN
            CONTINUE;
          END IF;

          v_raw_arr := v_row;
          SELECT COALESCE(jsonb_agg(COALESCE(v_row->i, '""'::jsonb) ORDER BY i), '[]'::jsonb)
          INTO v_fy0_months
          FROM generate_series(6, 17) AS i;

          v_tot_txt := BTRIM(COALESCE(v_row->>19, ''));
          IF v_tot_txt ~ '^[-+]?\d{1,15}(\.\d+)?$' THEN
            v_tot_num := v_tot_txt::NUMERIC;
          ELSE
            v_tot_num := NULL;
          END IF;

          INSERT INTO public.pulse_year0_lines (
            client_id, client_name, row_index, line_label, fy0_months, fy0_total, raw_row, updated_at
          ) VALUES (
            msc_rec.client_id,
            COALESCE(msc_rec.client_name, ''),
            v_r0 + 1,
            BTRIM(COALESCE(v_row->>0, '')),
            v_fy0_months,
            v_tot_num,
            v_raw_arr,
            NOW()
          )
          ON CONFLICT (client_id, row_index) DO UPDATE SET
            raw_row = CASE
              WHEN jsonb_array_length(COALESCE(public.pulse_year0_lines.raw_row, '[]'::jsonb)) < jsonb_array_length(EXCLUDED.raw_row)
                THEN EXCLUDED.raw_row
              ELSE public.pulse_year0_lines.raw_row
            END,
            updated_at = NOW();
        END LOOP;
      END IF;

      -- Preserve checked Management Report Overhead categories onto `eom_reporting_control_state`
      IF msc_rec.master_mgmt_rep_grid IS NOT NULL
         AND jsonb_typeof(msc_rec.master_mgmt_rep_grid) = 'array'
         AND jsonb_array_length(msc_rec.master_mgmt_rep_grid) > 371 THEN
        v_client_cfg := COALESCE(v_cfg_map->COALESCE(msc_rec.client_name, ''), '{}'::jsonb);
        IF jsonb_typeof(v_client_cfg->'overheadCheckedCategories') <> 'array' THEN
          v_checked := '[]'::jsonb;
          v_occ_counts := '{}'::jsonb;
          FOR v_r0 IN 371 .. LEAST(492, jsonb_array_length(msc_rec.master_mgmt_rep_grid) - 1) LOOP
            v_row := msc_rec.master_mgmt_rep_grid->v_r0;
            IF v_row IS NULL OR jsonb_typeof(v_row) <> 'array' THEN CONTINUE; END IF;
            v_cat := BTRIM(COALESCE(v_row->>0, ''));
            IF v_cat = '' THEN CONTINUE; END IF;
            v_norm := LOWER(REGEXP_REPLACE(v_cat, '\s+', ' ', 'g'));
            v_occ := COALESCE((v_occ_counts->>v_norm)::INTEGER, 0) + 1;
            v_occ_counts := v_occ_counts || jsonb_build_object(v_norm, v_occ);
            v_chk := UPPER(BTRIM(COALESCE(v_row->>5, '')));
            IF v_chk IN ('TRUE', '1', 'YES') THEN
              v_anchor := CASE WHEN v_occ > 1 THEN v_norm || '::' || v_occ::TEXT ELSE v_norm END;
              v_checked := v_checked || jsonb_build_array(v_anchor);
            END IF;
          END LOOP;
          IF jsonb_array_length(v_checked) > 0 AND COALESCE(msc_rec.client_name, '') <> '' THEN
            v_client_cfg := v_client_cfg || jsonb_build_object('overheadCheckedCategories', v_checked);
            v_cfg_map := v_cfg_map || jsonb_build_object(msc_rec.client_name, v_client_cfg);
          END IF;
        END IF;
      END IF;
    END LOOP;

    IF v_eom_val IS NOT NULL AND jsonb_typeof(v_eom_val) = 'object' AND v_cfg_map <> COALESCE(v_eom_val->'configsByClient', '{}'::jsonb) THEN
      UPDATE public.system_config
      SET
        value = v_eom_val || jsonb_build_object('configsByClient', v_cfg_map),
        updated_at = NOW()
      WHERE key = 'eom_reporting_control_state';
    END IF;
  END IF;

  -- 2B. Migrate `pulse_financial_configs` (`tab_meta` notes/formulas, `client_key_info_notes`)
  IF has_fc THEN
    FOR fc_rec IN EXECUTE
      'SELECT f.client_id, f.client_key_info_notes, f.tab_meta
       FROM public.pulse_financial_configs f
       WHERE f.client_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM public.clients c WHERE c.id = f.client_id)'
    LOOP
      v_fin_tab_meta := '{}'::jsonb;
      IF fc_rec.tab_meta IS NOT NULL AND jsonb_typeof(fc_rec.tab_meta) = 'object' THEN
        FOR v_tk, v_tv IN SELECT key, value FROM jsonb_each(fc_rec.tab_meta) LOOP
          IF jsonb_typeof(v_tv) = 'object' THEN
            v_fin_tab_meta := v_fin_tab_meta || jsonb_build_object(
              v_tk,
              jsonb_strip_nulls(jsonb_build_object(
                'present', v_tv->'present',
                'row_count', v_tv->'row_count',
                'col_count', v_tv->'col_count',
                'notes_grid', CASE WHEN v_tv ? 'notes_grid' AND v_tv->'notes_grid' <> '{}'::jsonb THEN v_tv->'notes_grid' ELSE NULL END,
                'formulas_grid', CASE WHEN v_tv ? 'formulas_grid' AND jsonb_typeof(v_tv->'formulas_grid') = 'array' AND jsonb_array_length(v_tv->'formulas_grid') > 0 THEN v_tv->'formulas_grid' ELSE NULL END,
                'updated_at', v_tv->'updated_at'
              ))
            );
          END IF;
        END LOOP;
      END IF;

      v_conn := jsonb_strip_nulls(jsonb_build_object(
        'financial_tab_meta', CASE WHEN v_fin_tab_meta <> '{}'::jsonb THEN v_fin_tab_meta ELSE NULL END,
        'client_key_info_notes', CASE WHEN fc_rec.client_key_info_notes IS NOT NULL AND fc_rec.client_key_info_notes <> '{}'::jsonb THEN fc_rec.client_key_info_notes ELSE NULL END
      ));
      IF v_conn <> '{}'::jsonb THEN
        UPDATE public.tenant_key_info
        SET
          connector_state = COALESCE(connector_state, '{}'::jsonb) || v_conn,
          updated_at = NOW()
        WHERE client_id = fc_rec.client_id;
      END IF;
    END LOOP;
  END IF;

  -- 2C. Migrate `pulse_recon_configs` (`template_meta`, `data_grid`, `tab_list`)
  IF has_rc THEN
    FOR rc_rec IN EXECUTE
      'SELECT r.client_id, r.data_grid, r.template_meta, r.tab_list
       FROM public.pulse_recon_configs r
       WHERE r.client_id IS NOT NULL
         AND EXISTS (SELECT 1 FROM public.clients c WHERE c.id = r.client_id)'
    LOOP
      v_recon_meta := jsonb_strip_nulls(jsonb_build_object(
        'template_meta', CASE WHEN rc_rec.template_meta IS NOT NULL AND rc_rec.template_meta <> '{}'::jsonb THEN rc_rec.template_meta ELSE NULL END,
        'data_grid', CASE WHEN rc_rec.data_grid IS NOT NULL AND jsonb_typeof(rc_rec.data_grid) = 'array' AND jsonb_array_length(rc_rec.data_grid) > 0 THEN rc_rec.data_grid ELSE NULL END,
        'tab_list', CASE WHEN rc_rec.tab_list IS NOT NULL AND jsonb_typeof(rc_rec.tab_list) = 'array' AND jsonb_array_length(rc_rec.tab_list) > 0 THEN rc_rec.tab_list ELSE NULL END
      ));
      IF v_recon_meta <> '{}'::jsonb THEN
        UPDATE public.tenant_key_info
        SET
          connector_state = COALESCE(connector_state, '{}'::jsonb) || jsonb_build_object('recon_meta', v_recon_meta),
          updated_at = NOW()
        WHERE client_id = rc_rec.client_id;
      END IF;
    END LOOP;
  END IF;
END $$;

-- 3. Drop the 3 retired legacy config tables permanently
DROP TABLE IF EXISTS public.pulse_master_sync_configs CASCADE;
DROP TABLE IF EXISTS public.pulse_recon_configs CASCADE;
DROP TABLE IF EXISTS public.pulse_financial_configs CASCADE;
