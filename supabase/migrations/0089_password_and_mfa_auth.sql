-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0089: PASSWORD & AUTHENTICATOR 2FA (TOTP)
-- ============================================================================
-- Additive, idempotent, zero-downtime migration adding:
--   1. `public.user_credentials` — isolated scrypt password hashes, AES-256-GCM
--      encrypted TOTP secrets, recovery-code SHA-256 hashes, and replay step
--      tracking (strictly separated from `public.users` so hashes never enter
--      Redis directory caches or admin API payloads).
--   2. `public.password_reset_tokens` — hashed single-use setup/reset link
--      tokens with expiration and consumption timestamps.
--
-- Security model (AGENTS.md Rule 15):
--   - Default-deny RLS enabled + forced for `anon` and `authenticated`.
--   - Runtime access runs exclusively server-side via `service_role`.
--   - Raw passwords, raw TOTP secrets, raw recovery codes, and raw reset
--     tokens are never persisted.
--
-- Note: Keep all CREATE TABLE statements at top level so
-- `scripts/lib/supabaseSchemaParser.mjs` indexes every table and column.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.user_credentials (
  user_email TEXT PRIMARY KEY,
  password_hash TEXT NOT NULL DEFAULT '',
  password_updated_at TIMESTAMPTZ,
  totp_secret_encrypted TEXT NOT NULL DEFAULT '',
  totp_pending_secret_encrypted TEXT NOT NULL DEFAULT '',
  totp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  totp_verified_at TIMESTAMPTZ,
  recovery_code_hashes JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_totp_step BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DROP TRIGGER IF EXISTS trg_user_credentials_updated_at ON public.user_credentials;
CREATE TRIGGER trg_user_credentials_updated_at
  BEFORE UPDATE ON public.user_credentials
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.user_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_credentials FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS user_credentials_deny_all_anon ON public.user_credentials;
CREATE POLICY user_credentials_deny_all_anon
  ON public.user_credentials
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.user_credentials FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.user_credentials TO postgres, service_role;

CREATE TABLE IF NOT EXISTS public.password_reset_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_email TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL DEFAULT 'setup_or_reset' CHECK (purpose IN ('setup_or_reset', 'admin_invite')),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  requested_ip TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_email_active
  ON public.password_reset_tokens (user_email)
  WHERE used_at IS NULL;

ALTER TABLE public.password_reset_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.password_reset_tokens FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS password_reset_tokens_deny_all_anon ON public.password_reset_tokens;
CREATE POLICY password_reset_tokens_deny_all_anon
  ON public.password_reset_tokens
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.password_reset_tokens FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.password_reset_tokens TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
