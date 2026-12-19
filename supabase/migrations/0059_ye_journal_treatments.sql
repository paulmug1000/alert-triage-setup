-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0059: YEAR-END MANUAL JOURNAL TREATMENTS
-- ============================================================================
-- Adds `public.pulse_ye_journal_treatments` to store per-line user decisions
-- for manual journals (`JournalEntry` in QuickBooks, `ManualJournal` in Xero)
-- dated in Month 12 (`fy_end`) or Month 1 (`fy_start_reverse`) of a client's
-- financial year.
--
-- Supported per-line treatments:
--   - `pending`:   Held out of Pulse Outgoings pending PMA review
--   - `apply`:     Kept in its posted month as-is
--   - `exclude`:   Backed out of its posted month in Pulse Outgoings
--   - `spread_fy`: Backed out of posted month & spread 1/12th across the FY
--
-- Pre-migration safe: runtime code probes readiness via
-- `services/yeJournalTreatmentsSchemaStatus.js` and degrades cleanly to
-- `tenant_key_info.connector_state.ye_journal_treatments` before DDL runs.
--
-- Security model (AGENTS.md Rule 15):
--   - Default-deny RLS enabled + forced for `anon` and `authenticated`.
--   - Runtime access runs exclusively server-side via `service_role`.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.pulse_ye_journal_treatments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  period_ym TEXT NOT NULL CHECK (period_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  fy_start_ym TEXT NOT NULL CHECK (fy_start_ym ~ '^[0-9]{4}-[0-9]{2}$'),
  period_role TEXT NOT NULL DEFAULT 'fy_end' CHECK (period_role IN ('fy_end', 'fy_start_reverse')),
  journal_id TEXT NOT NULL,
  line_key TEXT NOT NULL,
  doc_number TEXT NOT NULL DEFAULT '',
  txn_date TEXT NOT NULL DEFAULT '',
  narration TEXT NOT NULL DEFAULT '',
  line_description TEXT NOT NULL DEFAULT '',
  account_name TEXT NOT NULL,
  normalized_account TEXT NOT NULL,
  pl_bucket TEXT NOT NULL DEFAULT 'overheads' CHECK (
    pl_bucket IN ('overheads', 'cos', 'depreciation', 'non_op_income', 'non_op_expense', 'other')
  ),
  signed_net_amount NUMERIC(16, 2) NOT NULL DEFAULT 0,
  vat_amount NUMERIC(16, 2) NOT NULL DEFAULT 0,
  is_adjusting BOOLEAN NOT NULL DEFAULT FALSE,
  treatment TEXT NOT NULL DEFAULT 'pending' CHECK (
    treatment IN ('pending', 'apply', 'exclude', 'spread_fy')
  ),
  note_text TEXT NOT NULL DEFAULT '',
  decided_by TEXT NOT NULL DEFAULT '',
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_ye_journal_treatments_line UNIQUE (client_id, period_ym, line_key)
);

CREATE INDEX IF NOT EXISTS idx_ye_journal_treatments_client_ym
  ON public.pulse_ye_journal_treatments (client_id, period_ym);

CREATE INDEX IF NOT EXISTS idx_ye_journal_treatments_client_fy
  ON public.pulse_ye_journal_treatments (client_id, fy_start_ym);

CREATE INDEX IF NOT EXISTS idx_ye_journal_treatments_client_status
  ON public.pulse_ye_journal_treatments (client_id, treatment);

DROP TRIGGER IF EXISTS trg_pulse_ye_journal_treatments_updated_at ON public.pulse_ye_journal_treatments;
CREATE TRIGGER trg_pulse_ye_journal_treatments_updated_at
  BEFORE UPDATE ON public.pulse_ye_journal_treatments
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_ye_journal_treatments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_ye_journal_treatments FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_ye_journal_treatments_deny_all_anon ON public.pulse_ye_journal_treatments;
CREATE POLICY pulse_ye_journal_treatments_deny_all_anon
  ON public.pulse_ye_journal_treatments
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_ye_journal_treatments FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_ye_journal_treatments TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
