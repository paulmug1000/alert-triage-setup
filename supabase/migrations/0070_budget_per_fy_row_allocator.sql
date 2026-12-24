-- ============================================================================
-- Migration 0070: Per-FY budget row allocation in pulse_allocate_sheet_rows
-- ============================================================================
-- Fixes Item 32: `pulse_allocate_sheet_rows` previously checked `pulse_budget_items`
-- across ALL financial years (`WHERE b.client_id = p_client_id`), causing new
-- budget rows in FY2/FY3 to collide with FY1's occupied `sheet_row_num` band.
--
-- Adds optional `p_fy_start_ym TEXT DEFAULT NULL` (backward-compatible for
-- 5-arg callers). Drops the prior 5-arg signature so 5-arg and 6-arg calls
-- never become ambiguous in PostgreSQL.
-- Preserves SECURITY DEFINER, pinned `search_path = pg_catalog, public`, and
-- least-privilege REVOKE/GRANT from Migration 0067.
-- ============================================================================

DROP FUNCTION IF EXISTS public.pulse_allocate_sheet_rows(UUID, TEXT, INTEGER, INTEGER, INTEGER);

CREATE OR REPLACE FUNCTION public.pulse_allocate_sheet_rows(
  p_client_id UUID,
  p_tab_type TEXT,
  p_count INTEGER DEFAULT 1,
  p_min_row INTEGER DEFAULT 2,
  p_max_row INTEGER DEFAULT 50000,
  p_fy_start_ym TEXT DEFAULT NULL
)
RETURNS INTEGER[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_tab TEXT := lower(trim(COALESCE(p_tab_type, '')));
  v_fy TEXT := NULLIF(trim(COALESCE(p_fy_start_ym, '')), '');
  v_occupied INTEGER[];
  v_layout_occ INTEGER[];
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

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext(
      p_client_id::text || ':row_alloc:' || v_tab || CASE WHEN v_tab = 'budget' AND v_fy IS NOT NULL THEN ':' || v_fy ELSE '' END
    )
  );

  SELECT COALESCE(pg_catalog.array_agg(DISTINCT occ ORDER BY occ), ARRAY[]::INTEGER[])
    INTO v_layout_occ
  FROM (
    SELECT pg_catalog.generate_series(
      lm.sheet_row_num,
      lm.sheet_row_num + GREATEST(0, COALESCE(lm.child_row_count, 0))
    ) AS occ
    FROM public.pulse_sheet_bridge_layout_map lm
    WHERE lm.client_id = p_client_id
      AND lower(trim(lm.tab_name)) = v_tab
      AND lm.sheet_row_num IS NOT NULL
  ) ls
  WHERE occ BETWEEN p_min_row AND p_max_row;

  IF v_tab IN ('confirmed', 'pipeline') THEN
    SELECT COALESCE(pg_catalog.array_agg(DISTINCT occ ORDER BY occ), ARRAY[]::INTEGER[])
      INTO v_occupied
    FROM (
      SELECT pg_catalog.generate_series(
        j.sheet_row_num,
        j.sheet_row_num + GREATEST(0, COALESCE(j.sheet_child_row_count, 0))
      ) AS occ
      FROM public.pulse_jobs j
      WHERE j.client_id = p_client_id
        AND lower(trim(j.tab_type)) = v_tab
        AND j.sheet_row_num IS NOT NULL
      UNION ALL
      SELECT unnest(v_layout_occ) AS occ
    ) s
    WHERE occ BETWEEN p_min_row AND p_max_row;

    SELECT COALESCE(MAX(occ), p_min_row - 1) + 1
      INTO v_start
    FROM unnest(v_occupied) AS occ;
    IF v_start < p_min_row THEN
      v_start := p_min_row;
    END IF;
  ELSIF v_tab = 'salaries' THEN
    SELECT COALESCE(pg_catalog.array_agg(DISTINCT occ ORDER BY occ), ARRAY[]::INTEGER[])
      INTO v_occupied
    FROM (
      SELECT e.sheet_row_num AS occ
      FROM public.pulse_employees e
      WHERE e.client_id = p_client_id
        AND e.sheet_row_num BETWEEN p_min_row AND p_max_row
      UNION ALL
      SELECT unnest(v_layout_occ) AS occ
    ) s;
    v_start := p_min_row;
  ELSIF v_tab = 'outgoings' THEN
    SELECT COALESCE(pg_catalog.array_agg(DISTINCT occ ORDER BY occ), ARRAY[]::INTEGER[])
      INTO v_occupied
    FROM (
      SELECT o.sheet_row_num AS occ
      FROM public.pulse_outgoing_items o
      WHERE o.client_id = p_client_id
        AND o.sheet_row_num BETWEEN p_min_row AND p_max_row
      UNION ALL
      SELECT unnest(v_layout_occ) AS occ
    ) s;
    v_start := p_min_row;
  ELSIF v_tab = 'budget' THEN
    SELECT COALESCE(pg_catalog.array_agg(DISTINCT occ ORDER BY occ), ARRAY[]::INTEGER[])
      INTO v_occupied
    FROM (
      SELECT b.sheet_row_num AS occ
      FROM public.pulse_budget_items b
      WHERE b.client_id = p_client_id
        AND (v_fy IS NULL OR b.fy_start_ym = v_fy)
        AND b.sheet_row_num BETWEEN p_min_row AND p_max_row
      UNION ALL
      SELECT unnest(v_layout_occ) AS occ
    ) s;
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
        v_result := pg_catalog.array_append(v_result, v_candidate);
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

REVOKE ALL ON FUNCTION public.pulse_allocate_sheet_rows(UUID, TEXT, INTEGER, INTEGER, INTEGER, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pulse_allocate_sheet_rows(UUID, TEXT, INTEGER, INTEGER, INTEGER, TEXT) TO postgres, service_role;
