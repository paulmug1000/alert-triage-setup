-- ============================================================================
-- MIGRATION 0065: Atomic Discrepancy Domain Replace RPC
-- ============================================================================
-- Replaces sequential HTTP DELETE + chunked INSERT on `public.pulse_discrepancies`
-- with a single atomic PostgreSQL transaction guarded by a per-client/domain
-- advisory lock so concurrent readers never observe empty or half-written sets.
--
-- Security invariants (`AGENTS.md` Rule 15):
--   - SECURITY DEFINER with pinned `search_path = public, pg_temp`
--   - Revoked from PUBLIC, anon, authenticated; granted to postgres, service_role
-- ============================================================================

CREATE OR REPLACE FUNCTION public.replace_client_domain_discrepancies_tx(
  p_client_id UUID,
  p_domain TEXT,
  p_crm_mode TEXT DEFAULT NULL,
  p_rows JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_deleted INTEGER := 0;
  v_inserted INTEGER := 0;
BEGIN
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'p_client_id is required';
  END IF;
  IF p_domain IS NULL OR p_domain NOT IN ('inv', 'dir', 'crm') THEN
    RAISE EXCEPTION 'p_domain must be one of inv, dir, crm';
  END IF;
  IF p_crm_mode IS NOT NULL AND p_crm_mode NOT IN ('', 'Pipeline', 'Confirmed') THEN
    RAISE EXCEPTION 'p_crm_mode is invalid';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext(p_client_id::text || ':disc:' || p_domain || ':' || COALESCE(p_crm_mode, '*'))
  );

  DELETE FROM public.pulse_discrepancies
  WHERE client_id = p_client_id
    AND domain = p_domain
    AND (p_crm_mode IS NULL OR crm_mode = p_crm_mode);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  IF p_rows IS NOT NULL
     AND jsonb_typeof(p_rows) = 'array'
     AND jsonb_array_length(p_rows) > 0 THEN
    INSERT INTO public.pulse_discrepancies (
      client_id,
      client_name,
      domain,
      crm_mode,
      side,
      row_index,
      entity_key,
      job_id,
      job_invoice_id,
      job_expense_id,
      outgoing_item_id,
      contractor_entry_id,
      retainer_period_id,
      accounting_id,
      crm_deal_id,
      is_flagged,
      discrepancy_flags,
      app_snapshot,
      pulse_snapshot,
      action_payload,
      ignored,
      computed_at,
      entity_type,
      period_ym
    )
    SELECT
      p_client_id,
      COALESCE(rec.client_name, ''),
      p_domain,
      COALESCE(rec.crm_mode, ''),
      COALESCE(rec.side, 'meta'),
      COALESCE(rec.row_index, 0),
      COALESCE(rec.entity_key, ''),
      rec.job_id,
      rec.job_invoice_id,
      rec.job_expense_id,
      rec.outgoing_item_id,
      rec.contractor_entry_id,
      rec.retainer_period_id,
      rec.accounting_id,
      rec.crm_deal_id,
      COALESCE(rec.is_flagged, FALSE),
      COALESCE(rec.discrepancy_flags, '{}'::jsonb),
      COALESCE(rec.app_snapshot, '{}'::jsonb),
      COALESCE(rec.pulse_snapshot, '{}'::jsonb),
      COALESCE(rec.action_payload, '{}'::jsonb),
      COALESCE(rec.ignored, FALSE),
      COALESCE(rec.computed_at, NOW()),
      rec.entity_type,
      rec.period_ym
    FROM jsonb_to_recordset(p_rows) AS rec(
      client_name TEXT,
      crm_mode TEXT,
      side TEXT,
      row_index INTEGER,
      entity_key TEXT,
      job_id UUID,
      job_invoice_id UUID,
      job_expense_id UUID,
      outgoing_item_id UUID,
      contractor_entry_id UUID,
      retainer_period_id UUID,
      accounting_id UUID,
      crm_deal_id UUID,
      is_flagged BOOLEAN,
      discrepancy_flags JSONB,
      app_snapshot JSONB,
      pulse_snapshot JSONB,
      action_payload JSONB,
      ignored BOOLEAN,
      computed_at TIMESTAMPTZ,
      entity_type TEXT,
      period_ym TEXT
    );
    GET DIAGNOSTICS v_inserted = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'deletedCount', v_deleted,
    'insertedCount', v_inserted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.replace_client_domain_discrepancies_tx(UUID, TEXT, TEXT, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replace_client_domain_discrepancies_tx(UUID, TEXT, TEXT, JSONB)
  TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
