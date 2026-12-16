-- ============================================================================
-- Migration 0053: Per-FY Visibility (`pulse_outgoing_items.fy_visibility`)
-- ============================================================================
-- Adds `fy_visibility` JSONB column on `public.pulse_outgoing_items` storing
-- per-financial-year visibility overrides (`{ "YYYY-MM": "pinned" | "hidden" }`)
-- while keeping a single canonical master list per client.
-- ============================================================================

ALTER TABLE public.pulse_outgoing_items
  ADD COLUMN IF NOT EXISTS fy_visibility JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  UPDATE public.pulse_outgoing_items
  SET fy_visibility = raw_scalars->'_fyVisibility'
  WHERE fy_visibility = '{}'::jsonb
    AND raw_scalars IS NOT NULL
    AND jsonb_typeof(raw_scalars->'_fyVisibility') = 'object';
END
$$;

NOTIFY pgrst, 'reload schema';
