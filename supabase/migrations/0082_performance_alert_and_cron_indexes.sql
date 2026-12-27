-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0082: ALERT PAGINATION & CRON INDEXES
-- ============================================================================
-- Purely additive composite indexes to eliminate full-client heap sorts and
-- speed up interactive alert mirroring / targeted triage queries:
--   1. public.pulse_alerts (client_id, id)
--      Eliminates sorting TOASTed payload/history rows on client pagination.
--   2. public.pulse_alerts (client_id, alert_type, legacy_fingerprint_hash)
--      Partial index for targeted single/batch fingerprint mirroring.
--   3. public.alert_memory (client_name, id)
--      Speeds up client-scoped alert_memory lookups.
--   4. public.alert_memory (status, category, id)
--      Speeds up targeted cached/pending_automation/task queries.
--
-- Tables already have forced default-deny RLS (Migrations 0001 & 0061).
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_pulse_alerts_client_id_id
  ON public.pulse_alerts (client_id, id);

CREATE INDEX IF NOT EXISTS idx_pulse_alerts_client_type_fp
  ON public.pulse_alerts (client_id, alert_type, legacy_fingerprint_hash)
  WHERE legacy_fingerprint_hash <> '';

CREATE INDEX IF NOT EXISTS idx_alert_memory_client_id_id
  ON public.alert_memory (client_name, id);

CREATE INDEX IF NOT EXISTS idx_alert_memory_status_cat_id
  ON public.alert_memory (status, category, id);
