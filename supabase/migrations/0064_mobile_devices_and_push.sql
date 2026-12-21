-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0064: MOBILE DEVICE SESSIONS & PUSH DEVICES
-- ============================================================================
-- Introduces hardware-Keychain device refresh sessions and native APNs/FCM
-- push notification device tokens for the multi-role Pulse & PMA Capacitor
-- mobile app (`Admin`, `ClientManager`, `ClientUser`, `Senior (Restricted)`).
--
-- Security model (AGENTS.md Rule 15):
--   - Default-deny RLS enabled + forced for `anon` and `authenticated`.
--   - Runtime access runs exclusively server-side via `service_role`.
--   - Raw device refresh tokens are never stored; only SHA-256 `token_hash`.
--
-- Note: Keep all CREATE TABLE statements at top level so
-- `scripts/lib/supabaseSchemaParser.mjs` indexes every table and column.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.mobile_device_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_email TEXT NOT NULL,
  auth_provider TEXT NOT NULL DEFAULT 'EmailOTP',
  token_hash TEXT NOT NULL UNIQUE,
  platform TEXT NOT NULL DEFAULT 'ios' CHECK (platform IN ('ios', 'android')),
  device_name TEXT NOT NULL DEFAULT '',
  last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mobile_device_sessions_email_active
  ON public.mobile_device_sessions (user_email)
  WHERE revoked_at IS NULL;

DROP TRIGGER IF EXISTS trg_mobile_device_sessions_updated_at ON public.mobile_device_sessions;
CREATE TRIGGER trg_mobile_device_sessions_updated_at
  BEFORE UPDATE ON public.mobile_device_sessions
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.mobile_device_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mobile_device_sessions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS mobile_device_sessions_deny_all_anon ON public.mobile_device_sessions;
CREATE POLICY mobile_device_sessions_deny_all_anon
  ON public.mobile_device_sessions
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.mobile_device_sessions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.mobile_device_sessions TO postgres, service_role;

CREATE TABLE IF NOT EXISTS public.mobile_push_devices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_email TEXT NOT NULL,
  push_token TEXT NOT NULL UNIQUE,
  platform TEXT NOT NULL DEFAULT 'ios' CHECK (platform IN ('ios', 'android')),
  app_version TEXT NOT NULL DEFAULT '',
  notifications_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  disabled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mobile_push_devices_email_active
  ON public.mobile_push_devices (user_email)
  WHERE disabled_at IS NULL;

DROP TRIGGER IF EXISTS trg_mobile_push_devices_updated_at ON public.mobile_push_devices;
CREATE TRIGGER trg_mobile_push_devices_updated_at
  BEFORE UPDATE ON public.mobile_push_devices
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.mobile_push_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mobile_push_devices FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS mobile_push_devices_deny_all_anon ON public.mobile_push_devices;
CREATE POLICY mobile_push_devices_deny_all_anon
  ON public.mobile_push_devices
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.mobile_push_devices FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.mobile_push_devices TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
