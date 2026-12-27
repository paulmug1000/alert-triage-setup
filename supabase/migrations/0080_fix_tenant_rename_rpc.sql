-- ============================================================================
-- 0080_fix_tenant_rename_rpc.sql
-- ============================================================================
-- Fixes `public.rename_tenant_client_core_tx`:
--   - Replaces 0079's hardcoded incomplete `v_core_id_tables` array (which
--     misspelled 'pulse_tax_pot_transfers' instead of 'pulse_tax_transfers',
--     referenced nonexistent 'master_sync_configs' and retired
--     'pulse_financial_configs', and omitted live client_id + client_name
--     tables) with dynamic discovery over `information_schema`.
--   - Also repairs rows where `client_id IS NULL AND client_name = p_old_name`
--     and returns `'rpc_version', 2` so `tenantRenameService.js` can detect
--     whether the updated RPC is installed.
--
-- Security:
--   - SECURITY DEFINER with pinned `search_path = public, pg_temp`.
--   - Restricted strictly to `postgres` and `service_role`.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.rename_tenant_client_core_tx(
  p_client_id UUID,
  p_old_name TEXT,
  p_new_name TEXT,
  p_old_norm_key TEXT,
  p_new_norm_key TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_updated_tables TEXT[] := ARRAY[]::TEXT[];
  v_table TEXT;
  v_sql TEXT;
  v_cnt BIGINT;
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;
  IF NULLIF(BTRIM(p_new_name), '') IS NULL OR NULLIF(BTRIM(p_new_norm_key), '') IS NULL THEN
    RAISE EXCEPTION 'p_new_name and p_new_norm_key are required';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('tenant_rename:' || p_client_id::text));

  IF EXISTS (
    SELECT 1 FROM public.clients
    WHERE id <> p_client_id
      AND (LOWER(client_name) = LOWER(p_new_name) OR normalized_key = p_new_norm_key)
  ) THEN
    RAISE EXCEPTION 'Target client name or normalized key already exists';
  END IF;

  UPDATE public.clients
  SET client_name = p_new_name,
      normalized_key = p_new_norm_key,
      updated_at = NOW()
  WHERE id = p_client_id;
  v_updated_tables := array_append(v_updated_tables, 'clients');

  IF to_regclass('public.client_setup_state') IS NOT NULL THEN
    UPDATE public.client_setup_state
    SET client_name = p_new_name,
        normalized_key = p_new_norm_key,
        updated_at = NOW()
    WHERE client_id = p_client_id
       OR (
         client_id IS NULL
         AND (
           client_name = p_old_name
           OR (p_old_norm_key IS NOT NULL AND p_old_norm_key <> '' AND normalized_key = p_old_norm_key)
         )
       );
    GET DIAGNOSTICS v_cnt = ROW_COUNT;
    IF v_cnt > 0 THEN
      v_updated_tables := array_append(v_updated_tables, 'client_setup_state');
    END IF;
  END IF;

  IF to_regclass('public.tenant_key_info') IS NOT NULL THEN
    UPDATE public.tenant_key_info
    SET client_name = p_new_name,
        normalized_key = p_new_norm_key,
        updated_at = NOW()
    WHERE client_id = p_client_id
       OR (
         client_id IS NULL
         AND (
           client_name = p_old_name
           OR (p_old_norm_key IS NOT NULL AND p_old_norm_key <> '' AND normalized_key = p_old_norm_key)
         )
       );
    GET DIAGNOSTICS v_cnt = ROW_COUNT;
    IF v_cnt > 0 THEN
      v_updated_tables := array_append(v_updated_tables, 'tenant_key_info');
    END IF;
  END IF;

  FOR v_table IN
    SELECT t.table_name
    FROM information_schema.tables t
    WHERE t.table_schema = 'public'
      AND t.table_type = 'BASE TABLE'
      AND t.table_name NOT IN (
        'clients',
        'client_setup_state',
        'tenant_key_info',
        'alert_memory',
        'pma_tasks',
        'eom_cycles_and_tasks'
      )
      AND EXISTS (
        SELECT 1 FROM information_schema.columns c1
        WHERE c1.table_schema = 'public'
          AND c1.table_name = t.table_name
          AND c1.column_name = 'client_id'
      )
      AND EXISTS (
        SELECT 1 FROM information_schema.columns c2
        WHERE c2.table_schema = 'public'
          AND c2.table_name = t.table_name
          AND c2.column_name = 'client_name'
      )
    ORDER BY t.table_name
  LOOP
    v_sql := format(
      'UPDATE public.%I SET client_name = $1 WHERE (client_id = $2 OR (client_id IS NULL AND client_name = $3)) AND client_name IS DISTINCT FROM $1',
      v_table
    );
    EXECUTE v_sql USING p_new_name, p_client_id, p_old_name;
    GET DIAGNOSTICS v_cnt = ROW_COUNT;
    IF v_cnt > 0 THEN
      v_updated_tables := array_append(v_updated_tables, v_table);
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'rpc_version', 2,
    'client_id', p_client_id,
    'old_name', p_old_name,
    'new_name', p_new_name,
    'updated_tables', to_jsonb(v_updated_tables)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rename_tenant_client_core_tx(UUID, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rename_tenant_client_core_tx(UUID, TEXT, TEXT, TEXT, TEXT) TO postgres, service_role;
