-- ============================================================================
-- Migration 0048: First-Class Contractor Categories on pulse_outgoing_items
-- ============================================================================
-- 1. Adds `row_type` ('item' | 'header') and `category_name` columns to
--    `public.pulse_outgoing_items`.
-- 2. Adds index `(client_id, section, row_type, sort_order)`.
-- 3. Idempotently backfills existing contractor category header rows (blank
--    VAT/Invoice/Payment metadata in raw_scalars, zero monthly/FY amounts,
--    no cell/field notes, and no pulse_contractor_entries) and propagates
--    `category_name` to subsequent contractor items per client.
-- ============================================================================

ALTER TABLE public.pulse_outgoing_items
  ADD COLUMN IF NOT EXISTS row_type TEXT NOT NULL DEFAULT 'item'
    CHECK (row_type IN ('item', 'header'));

ALTER TABLE public.pulse_outgoing_items
  ADD COLUMN IF NOT EXISTS category_name TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_pulse_outgoing_items_client_sec_rowtype
  ON public.pulse_outgoing_items (client_id, section, row_type, sort_order);

DO $$
DECLARE
  v_client_rec RECORD;
  v_row RECORD;
  v_cur_cat TEXT;
BEGIN
  -- Step 1: Mark legacy category header rows in section = 'contractor'
  UPDATE public.pulse_outgoing_items o
  SET
    row_type = 'header',
    category_name = ''
  WHERE o.section = 'contractor'
    AND BTRIM(COALESCE(o.name, '')) <> ''
    AND LOWER(BTRIM(COALESCE(o.name, ''))) <> 'hide'
    AND BTRIM(COALESCE(o.raw_scalars->>'1', '')) = ''
    AND BTRIM(COALESCE(o.raw_scalars->>'2', '')) = ''
    AND BTRIM(COALESCE(o.raw_scalars->>'3', '')) = ''
    AND COALESCE(o.cell_notes, '{}'::jsonb) = '{}'::jsonb
    AND COALESCE(o.field_notes, '{}'::jsonb) = '{}'::jsonb
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_each_text(COALESCE(o.monthly_amounts, '{}'::jsonb)) kv
      WHERE BTRIM(kv.value) ~ '^-?[0-9]+(\.[0-9]+)?$'
        AND BTRIM(kv.value)::numeric <> 0
    )
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_each_text(COALESCE(o.monthly_ym_amounts, '{}'::jsonb)) kv
      WHERE BTRIM(kv.value) ~ '^-?[0-9]+(\.[0-9]+)?$'
        AND BTRIM(kv.value)::numeric <> 0
    )
    AND NOT EXISTS (
      SELECT 1
      FROM jsonb_each_text(COALESCE(o.fy_totals, '{}'::jsonb)) kv
      WHERE BTRIM(kv.value) ~ '^-?[0-9]+(\.[0-9]+)?$'
        AND BTRIM(kv.value)::numeric <> 0
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.pulse_contractor_entries ce
      WHERE ce.outgoing_item_id = o.id
    );

  -- Step 2: Propagate category_name to contractor items per client having headers
  FOR v_client_rec IN
    SELECT DISTINCT client_id
    FROM public.pulse_outgoing_items
    WHERE section = 'contractor'
      AND row_type = 'header'
  LOOP
    v_cur_cat := '';
    FOR v_row IN
      SELECT id, row_type, name
      FROM public.pulse_outgoing_items
      WHERE client_id = v_client_rec.client_id
        AND section = 'contractor'
      ORDER BY sheet_row_num ASC NULLS LAST, sort_order ASC, created_at ASC
    LOOP
      IF v_row.row_type = 'header' THEN
        v_cur_cat := BTRIM(COALESCE(v_row.name, ''));
        UPDATE public.pulse_outgoing_items
        SET category_name = ''
        WHERE id = v_row.id AND category_name <> '';
      ELSIF BTRIM(COALESCE(v_row.name, '')) <> '' THEN
        UPDATE public.pulse_outgoing_items
        SET category_name = v_cur_cat
        WHERE id = v_row.id AND category_name <> v_cur_cat;
      END IF;
    END LOOP;
  END LOOP;
END
$$;

NOTIFY pgrst, 'reload schema';
