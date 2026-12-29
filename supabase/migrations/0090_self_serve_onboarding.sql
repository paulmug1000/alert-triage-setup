-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0090: SELF-SERVE ONBOARDING & MEMBERSHIPS
-- ============================================================================
-- Additive, idempotent, zero-downtime migration adding:
--   1. `public.client_workspace_memberships` — UUID-bound workspace ownership
--      and delegated collaborator/viewer roles preventing client-name collisions.
--   2. `public.workspace_onboarding_invites` — hashed single-use bookkeeper /
--      colleague setup invite tokens scoped to a specific client workspace.
--   3. `public.onboarding_ingestion_runs` — idempotent checkpointed background
--      backfill state machine for accounting, CRM, and go-live phases.
--
-- Security model (AGENTS.md Rule 15):
--   - Default-deny RLS enabled + forced for `anon` and `authenticated`.
--   - Runtime access runs exclusively server-side via `service_role`.
--   - Raw invite tokens are never stored (SHA-256 `token_hash` only).
--
-- Note: Keep all CREATE TABLE statements at top level so
-- `scripts/lib/supabaseSchemaParser.mjs` indexes every table and column.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.client_workspace_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  user_email TEXT NOT NULL CHECK (user_email = lower(btrim(user_email))),
  membership_role TEXT NOT NULL DEFAULT 'owner' CHECK (membership_role IN ('owner', 'collaborator', 'viewer')),
  onboarding_scope TEXT NOT NULL DEFAULT 'full_setup' CHECK (onboarding_scope IN ('connect_accounting', 'connect_crm', 'full_setup')),
  invited_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (client_id, user_email)
);

ALTER TABLE public.client_workspace_memberships
  ADD COLUMN IF NOT EXISTS onboarding_scope TEXT NOT NULL DEFAULT 'full_setup'
  CHECK (onboarding_scope IN ('connect_accounting', 'connect_crm', 'full_setup'));

CREATE INDEX IF NOT EXISTS idx_client_workspace_memberships_user_email
  ON public.client_workspace_memberships (user_email);

CREATE INDEX IF NOT EXISTS idx_client_workspace_memberships_client_id
  ON public.client_workspace_memberships (client_id);

DROP TRIGGER IF EXISTS trg_client_workspace_memberships_updated_at ON public.client_workspace_memberships;
CREATE TRIGGER trg_client_workspace_memberships_updated_at
  BEFORE UPDATE ON public.client_workspace_memberships
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.client_workspace_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.client_workspace_memberships FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS client_workspace_memberships_deny_all_anon ON public.client_workspace_memberships;
CREATE POLICY client_workspace_memberships_deny_all_anon
  ON public.client_workspace_memberships
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.client_workspace_memberships FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.client_workspace_memberships TO postgres, service_role;

CREATE TABLE IF NOT EXISTS public.workspace_onboarding_invites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  invited_email TEXT NOT NULL CHECK (invited_email = lower(btrim(invited_email))),
  invited_name TEXT NOT NULL DEFAULT '',
  token_hash TEXT NOT NULL UNIQUE,
  scope TEXT NOT NULL DEFAULT 'connect_accounting' CHECK (scope IN ('connect_accounting', 'connect_crm', 'full_setup')),
  invited_by_email TEXT NOT NULL CHECK (invited_by_email = lower(btrim(invited_by_email))),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  expires_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  accepted_by_email TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_workspace_onboarding_invites_client_status
  ON public.workspace_onboarding_invites (client_id, status);

CREATE INDEX IF NOT EXISTS idx_workspace_onboarding_invites_invited_email
  ON public.workspace_onboarding_invites (invited_email);

CREATE UNIQUE INDEX IF NOT EXISTS uq_workspace_onboarding_invites_pending_email
  ON public.workspace_onboarding_invites (client_id, invited_email)
  WHERE status = 'pending';

DROP TRIGGER IF EXISTS trg_workspace_onboarding_invites_updated_at ON public.workspace_onboarding_invites;
CREATE TRIGGER trg_workspace_onboarding_invites_updated_at
  BEFORE UPDATE ON public.workspace_onboarding_invites
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.workspace_onboarding_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workspace_onboarding_invites FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS workspace_onboarding_invites_deny_all_anon ON public.workspace_onboarding_invites;
CREATE POLICY workspace_onboarding_invites_deny_all_anon
  ON public.workspace_onboarding_invites
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.workspace_onboarding_invites FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.workspace_onboarding_invites TO postgres, service_role;

CREATE TABLE IF NOT EXISTS public.onboarding_ingestion_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  phase TEXT NOT NULL CHECK (phase IN ('accounting_backfill', 'crm_backfill', 'go_live_finalize')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'action_required', 'completed', 'failed')),
  current_stage TEXT NOT NULL DEFAULT '',
  checkpoints_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_code TEXT NOT NULL DEFAULT '',
  error_message_safe TEXT NOT NULL DEFAULT '',
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_onboarding_ingestion_runs_client_phase
  ON public.onboarding_ingestion_runs (client_id, phase, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_onboarding_ingestion_runs_active_phase
  ON public.onboarding_ingestion_runs (client_id, phase)
  WHERE status IN ('queued', 'running');

DROP TRIGGER IF EXISTS trg_onboarding_ingestion_runs_updated_at ON public.onboarding_ingestion_runs;
CREATE TRIGGER trg_onboarding_ingestion_runs_updated_at
  BEFORE UPDATE ON public.onboarding_ingestion_runs
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.onboarding_ingestion_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.onboarding_ingestion_runs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS onboarding_ingestion_runs_deny_all_anon ON public.onboarding_ingestion_runs;
CREATE POLICY onboarding_ingestion_runs_deny_all_anon
  ON public.onboarding_ingestion_runs
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.onboarding_ingestion_runs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.onboarding_ingestion_runs TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
