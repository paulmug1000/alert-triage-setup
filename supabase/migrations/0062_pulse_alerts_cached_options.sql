-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0062: PULSE ALERTS CACHED OPTIONS
-- ============================================================================
-- Adds `cached_options_json` directly on `public.pulse_alerts` so relational
-- triage read/write cutover stores option payloads alongside each alert row
-- without falling back to `payload._cachedOptionsJson` or `alert_memory`.
--
-- Note: Keep ALTER TABLE ... ADD COLUMN at top level so
-- `scripts/lib/supabaseSchemaParser.mjs` indexes the column cleanly.
-- ============================================================================

ALTER TABLE public.pulse_alerts
  ADD COLUMN IF NOT EXISTS cached_options_json TEXT NOT NULL DEFAULT '';

NOTIFY pgrst, 'reload schema';
