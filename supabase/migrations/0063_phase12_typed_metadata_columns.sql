-- ============================================================================
-- Migration 0063: Phase 12 Stage 2 — Typed Metadata Columns & Metric Scopes
-- ============================================================================
-- Additive, idempotent, zero-downtime migration:
--   1. `public.accounting_invoices.credit_note_meta` JSONB (replaces raw_row[19])
--   2. `public.pulse_year0_lines.breakdown_label`, `breakdown_months`, `breakdown_total`
--      (replaces positional raw_row[55..68])
--   3. `public.pulse_employees.metadata`, `public.pulse_outgoing_items.metadata`,
--      `public.pulse_budget_items.metadata` JSONB (promotes `_`-prefixed runtime
--      metadata out of `raw_scalars`)
--   4. Widens `public.pulse_metric_series.statement_scope` CHECK constraint to
--      include `'outgoings'` and `'salaries'`.
--
-- Pre-migration safe: runtime code probes `services/phase12SchemaStatus.js`
-- and falls back gracefully to legacy JSONB fields until this migration is run.
-- All ALTER TABLE ... ADD COLUMN statements sit at top level for static schema indexing.
-- ============================================================================

ALTER TABLE public.accounting_invoices
  ADD COLUMN IF NOT EXISTS credit_note_meta JSONB DEFAULT NULL;

ALTER TABLE public.pulse_year0_lines
  ADD COLUMN IF NOT EXISTS breakdown_label TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_year0_lines
  ADD COLUMN IF NOT EXISTS breakdown_months JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.pulse_year0_lines
  ADD COLUMN IF NOT EXISTS breakdown_total NUMERIC(20, 4) DEFAULT NULL;

ALTER TABLE public.pulse_employees
  ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_outgoing_items
  ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_budget_items
  ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Widen `pulse_metric_series.statement_scope` CHECK constraint safely
DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'pulse_metric_series'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ILIKE '%statement_scope%'
  LOOP
    EXECUTE format('ALTER TABLE public.pulse_metric_series DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;
END
$$;

ALTER TABLE public.pulse_metric_series
  DROP CONSTRAINT IF EXISTS pulse_metric_series_statement_scope_check;

ALTER TABLE public.pulse_metric_series
  ADD CONSTRAINT pulse_metric_series_statement_scope_check CHECK (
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
      'calcs',
      'outgoings',
      'salaries'
    )
  );

-- Safe JSON object parser backfill for `accounting_invoices.credit_note_meta`
DO $$
DECLARE
  v_rec RECORD;
  v_clean TEXT;
  v_parsed JSONB;
BEGIN
  FOR v_rec IN
    SELECT id, raw_row->>19 AS raw_cell
    FROM public.accounting_invoices
    WHERE credit_note_meta IS NULL
      AND raw_row IS NOT NULL
      AND jsonb_typeof(raw_row) = 'array'
      AND jsonb_array_length(raw_row) >= 20
      AND LTRIM(COALESCE(raw_row->>19, ''), ''' ') LIKE '{%'
  LOOP
    BEGIN
      v_clean := LTRIM(v_rec.raw_cell, ''' ');
      v_parsed := v_clean::jsonb;
      IF jsonb_typeof(v_parsed) = 'object' THEN
        UPDATE public.accounting_invoices
        SET credit_note_meta = v_parsed
        WHERE id = v_rec.id;
      END IF;
    EXCEPTION WHEN others THEN
      NULL;
    END;
  END LOOP;
END
$$;

-- Backfill `pulse_year0_lines` breakdown columns from raw_row[55..68]
DO $$
BEGIN
  UPDATE public.pulse_year0_lines
  SET
    breakdown_label = CASE
      WHEN breakdown_label = '' THEN COALESCE(raw_row->>55, '')
      ELSE breakdown_label
    END,
    breakdown_months = CASE
      WHEN breakdown_months = '[]'::jsonb AND jsonb_array_length(raw_row) >= 57 THEN
        jsonb_build_array(
          COALESCE(raw_row->56, '""'::jsonb),
          COALESCE(raw_row->57, '""'::jsonb),
          COALESCE(raw_row->58, '""'::jsonb),
          COALESCE(raw_row->59, '""'::jsonb),
          COALESCE(raw_row->60, '""'::jsonb),
          COALESCE(raw_row->61, '""'::jsonb),
          COALESCE(raw_row->62, '""'::jsonb),
          COALESCE(raw_row->63, '""'::jsonb),
          COALESCE(raw_row->64, '""'::jsonb),
          COALESCE(raw_row->65, '""'::jsonb),
          COALESCE(raw_row->66, '""'::jsonb),
          COALESCE(raw_row->67, '""'::jsonb)
        )
      ELSE breakdown_months
    END,
    breakdown_total = CASE
      WHEN breakdown_total IS NULL
        AND jsonb_array_length(raw_row) >= 69
        AND (raw_row->>68) ~ '^[+-]?\d+(?:\.\d+)?$'
      THEN (raw_row->>68)::NUMERIC(20, 4)
      ELSE breakdown_total
    END
  WHERE raw_row IS NOT NULL
    AND jsonb_typeof(raw_row) = 'array'
    AND jsonb_array_length(raw_row) >= 56;
END
$$;

-- Backfill `_`-prefixed runtime keys from `raw_scalars` into `metadata`
DO $$
BEGIN
  UPDATE public.pulse_employees e
  SET metadata = COALESCE(sub.extracted, '{}'::jsonb) || COALESCE(e.metadata, '{}'::jsonb)
  FROM (
    SELECT id, jsonb_object_agg(kv.key, kv.value) AS extracted
    FROM public.pulse_employees,
         LATERAL jsonb_each(COALESCE(raw_scalars, '{}'::jsonb)) AS kv(key, value)
    WHERE jsonb_typeof(raw_scalars) = 'object'
      AND kv.key LIKE '\_%' ESCAPE '\'
    GROUP BY id
  ) sub
  WHERE e.id = sub.id;

  UPDATE public.pulse_outgoing_items o
  SET metadata = COALESCE(sub.extracted, '{}'::jsonb) || COALESCE(o.metadata, '{}'::jsonb)
  FROM (
    SELECT id, jsonb_object_agg(kv.key, kv.value) AS extracted
    FROM public.pulse_outgoing_items,
         LATERAL jsonb_each(COALESCE(raw_scalars, '{}'::jsonb)) AS kv(key, value)
    WHERE jsonb_typeof(raw_scalars) = 'object'
      AND kv.key LIKE '\_%' ESCAPE '\'
    GROUP BY id
  ) sub
  WHERE o.id = sub.id;

  UPDATE public.pulse_budget_items b
  SET metadata = COALESCE(sub.extracted, '{}'::jsonb) || COALESCE(b.metadata, '{}'::jsonb)
  FROM (
    SELECT id, jsonb_object_agg(kv.key, kv.value) AS extracted
    FROM public.pulse_budget_items,
         LATERAL jsonb_each(COALESCE(raw_scalars, '{}'::jsonb)) AS kv(key, value)
    WHERE jsonb_typeof(raw_scalars) = 'object'
      AND kv.key LIKE '\_%' ESCAPE '\'
    GROUP BY id
  ) sub
  WHERE b.id = sub.id;
END
$$;

NOTIFY pgrst, 'reload schema';
