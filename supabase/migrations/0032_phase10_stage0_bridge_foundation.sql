-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0032: PHASE 10 STAGE 0 BRIDGE FOUNDATION
-- ============================================================================
-- Zero-downtime additive migration for Stage 0 (Decouple & Strengthen Bridge):
--   1. `clients.bridge_codec_mode` ('legacy_virtual' | 'shadow' | 'direct_sql')
--   2. `semantic_formulas JSONB NOT NULL DEFAULT '{}'::jsonb` on
--      `pulse_jobs`, `pulse_job_invoices`, `pulse_job_expenses`,
--      and `pulse_retainer_periods` for coordinate-free intra-job formulas
--   3. `public.commit_sheet_bridge_repack_tx(...)` transactional RPC for atomic
--      ghost-slot cleanup + stale/updated bridge layout pin commit
--   4. Re-assert RLS deny-all policies & privilege lockdown (`AGENTS.md` Rule 15)
-- ============================================================================

-- ============================================================================
-- 1. BRIDGE CODEC MODE FLAG ON `public.clients`
-- ============================================================================
ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS bridge_codec_mode TEXT NOT NULL DEFAULT 'legacy_virtual';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'clients_bridge_codec_mode_check'
      AND conrelid = 'public.clients'::regclass
  ) THEN
    ALTER TABLE public.clients
      ADD CONSTRAINT clients_bridge_codec_mode_check
      CHECK (bridge_codec_mode IN ('legacy_virtual', 'shadow', 'direct_sql'));
  END IF;
END $$;

-- ============================================================================
-- 2. SEMANTIC FORMULAS COLUMN ON JOB / ITEM / RETAINER PERIOD TABLES
-- ============================================================================
ALTER TABLE public.pulse_jobs
  ADD COLUMN IF NOT EXISTS semantic_formulas JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS semantic_formulas JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_job_expenses
  ADD COLUMN IF NOT EXISTS semantic_formulas JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_retainer_periods
  ADD COLUMN IF NOT EXISTS semantic_formulas JSONB NOT NULL DEFAULT '{}'::jsonb;

-- ============================================================================
-- 3. TRANSACTIONAL BRIDGE REPACK RPC (`commit_sheet_bridge_repack_tx`)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.commit_sheet_bridge_repack_tx(
  p_client_id UUID,
  p_ghost_inv_ids UUID[] DEFAULT ARRAY[]::UUID[],
  p_ghost_exp_ids UUID[] DEFAULT ARRAY[]::UUID[],
  p_stale_layout_ids UUID[] DEFAULT ARRAY[]::UUID[],
  p_layout_upserts JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_ghost_inv_deleted INTEGER := 0;
  v_ghost_exp_deleted INTEGER := 0;
  v_stale_layout_deleted INTEGER := 0;
  v_layout_upserted INTEGER := 0;
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext(p_client_id::text || ':sheet_bridge_repack'));

  IF p_ghost_inv_ids IS NOT NULL AND array_length(p_ghost_inv_ids, 1) > 0 THEN
    DELETE FROM public.pulse_job_invoices
    WHERE client_id = p_client_id
      AND id = ANY (p_ghost_inv_ids);
    GET DIAGNOSTICS v_ghost_inv_deleted = ROW_COUNT;
  END IF;

  IF p_ghost_exp_ids IS NOT NULL AND array_length(p_ghost_exp_ids, 1) > 0 THEN
    DELETE FROM public.pulse_job_expenses
    WHERE client_id = p_client_id
      AND id = ANY (p_ghost_exp_ids);
    GET DIAGNOSTICS v_ghost_exp_deleted = ROW_COUNT;
  END IF;

  IF p_stale_layout_ids IS NOT NULL AND array_length(p_stale_layout_ids, 1) > 0 THEN
    DELETE FROM public.pulse_sheet_bridge_layout_map
    WHERE client_id = p_client_id
      AND id = ANY (p_stale_layout_ids);
    GET DIAGNOSTICS v_stale_layout_deleted = ROW_COUNT;
  END IF;

  IF p_layout_upserts IS NOT NULL
     AND jsonb_typeof(p_layout_upserts) = 'array'
     AND jsonb_array_length(p_layout_upserts) > 0 THEN
    INSERT INTO public.pulse_sheet_bridge_layout_map (
      client_id,
      client_name,
      tab_name,
      entity_type,
      entity_id,
      parent_entity_id,
      sheet_row_num,
      child_row_count,
      row_offset,
      slot_index,
      sheet_cell_formulas,
      sheet_cell_notes,
      needs_repack,
      last_human_edit_at,
      layout_metadata
    )
    SELECT
      p_client_id,
      COALESCE(rec.client_name, ''),
      rec.tab_name,
      rec.entity_type,
      rec.entity_id,
      rec.parent_entity_id,
      rec.sheet_row_num,
      COALESCE(rec.child_row_count, 0),
      COALESCE(rec.row_offset, 0),
      rec.slot_index,
      COALESCE(rec.sheet_cell_formulas, '{}'::jsonb),
      COALESCE(rec.sheet_cell_notes, '{}'::jsonb),
      COALESCE(rec.needs_repack, FALSE),
      rec.last_human_edit_at,
      COALESCE(rec.layout_metadata, '{}'::jsonb)
    FROM jsonb_to_recordset(p_layout_upserts) AS rec(
      client_name TEXT,
      tab_name TEXT,
      entity_type TEXT,
      entity_id UUID,
      parent_entity_id UUID,
      sheet_row_num INTEGER,
      child_row_count INTEGER,
      row_offset INTEGER,
      slot_index INTEGER,
      sheet_cell_formulas JSONB,
      sheet_cell_notes JSONB,
      needs_repack BOOLEAN,
      last_human_edit_at TIMESTAMPTZ,
      layout_metadata JSONB
    )
    ON CONFLICT (client_id, tab_name, entity_type, entity_id)
    DO UPDATE SET
      client_name = EXCLUDED.client_name,
      parent_entity_id = EXCLUDED.parent_entity_id,
      sheet_row_num = EXCLUDED.sheet_row_num,
      child_row_count = EXCLUDED.child_row_count,
      row_offset = EXCLUDED.row_offset,
      slot_index = EXCLUDED.slot_index,
      sheet_cell_formulas = EXCLUDED.sheet_cell_formulas,
      sheet_cell_notes = EXCLUDED.sheet_cell_notes,
      needs_repack = EXCLUDED.needs_repack,
      last_human_edit_at = COALESCE(EXCLUDED.last_human_edit_at, public.pulse_sheet_bridge_layout_map.last_human_edit_at),
      layout_metadata = EXCLUDED.layout_metadata,
      updated_at = NOW();
    GET DIAGNOSTICS v_layout_upserted = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'ghostInvDeleted', v_ghost_inv_deleted,
    'ghostExpDeleted', v_ghost_exp_deleted,
    'staleLayoutDeleted', v_stale_layout_deleted,
    'layoutUpserted', v_layout_upserted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.commit_sheet_bridge_repack_tx(UUID, UUID[], UUID[], UUID[], JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commit_sheet_bridge_repack_tx(UUID, UUID[], UUID[], UUID[], JSONB) TO postgres, service_role;

-- ============================================================================
-- 4. RE-ASSERT RLS & PRIVILEGE LOCKDOWN (AGENTS.md Rule 15)
-- ============================================================================
DO $$
DECLARE
  tbl TEXT;
  target_tables TEXT[] := ARRAY[
    'clients',
    'pulse_jobs',
    'pulse_job_invoices',
    'pulse_job_expenses',
    'pulse_retainer_periods',
    'pulse_sheet_bridge_layout_map',
    'pulse_sheet_bridge_baselines'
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
