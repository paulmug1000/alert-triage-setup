-- ============================================================================
-- Migration 0047: Explicit AI Usage Logs RLS Policy & Private Storage Hardening
-- ============================================================================
-- 1. Ensures `public.ai_usage_logs` has an explicit default-deny policy
--    for `anon` and `authenticated` alongside forced RLS.
-- 2. Declaratively enforces private (`public = false`) configuration and
--    restrictive default-deny `storage.objects` policies for `pulse-backups`
--    and `eom-report-charts` when Supabase Storage schemas are present.
-- ============================================================================

ALTER TABLE IF EXISTS public.ai_usage_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.ai_usage_logs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_usage_logs_deny_all_anon ON public.ai_usage_logs;
CREATE POLICY ai_usage_logs_deny_all_anon
  ON public.ai_usage_logs
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.ai_usage_logs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.ai_usage_logs TO postgres, service_role;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'storage' AND table_name = 'buckets'
  ) THEN
    INSERT INTO storage.buckets (id, name, public)
    VALUES
      ('pulse-backups', 'pulse-backups', false),
      ('eom-report-charts', 'eom-report-charts', false)
    ON CONFLICT (id) DO UPDATE SET public = false;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'storage' AND table_name = 'objects'
  ) THEN
    EXECUTE 'DROP POLICY IF EXISTS pulse_private_buckets_deny_client_roles ON storage.objects';
    EXECUTE $pol$
      CREATE POLICY pulse_private_buckets_deny_client_roles
        ON storage.objects
        AS RESTRICTIVE
        FOR ALL
        TO anon, authenticated
        USING (bucket_id NOT IN ('pulse-backups', 'eom-report-charts'))
        WITH CHECK (bucket_id NOT IN ('pulse-backups', 'eom-report-charts'))
    $pol$;
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';
