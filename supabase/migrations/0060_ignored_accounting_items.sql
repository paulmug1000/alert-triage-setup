-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0060: PERMANENTLY IGNORED ACCOUNTING ITEMS
-- ============================================================================
-- Adds `public.pulse_ignored_accounting_items` to durably suppress specific
-- accounting invoices / credit notes (`item_type = 'invoice'`) and direct cost
-- bills (`item_type = 'direct_cost'`) from:
--   - Unassigned inboxes (PMA & Pulse Portal)
--   - Portal Invoices & Direct Costs KPI counts
--   - Cross-client Overdue Invoices operational view
--   - Missing-item triage alerts (InvComp / DirComp)
--
-- Accounting Cross-Check keeps `accounting_invoices` intact for faithful P&L
-- and AR reconciliation against Xero / QuickBooks, and tags permanently ignored
-- items with `Ignored in Pulse` + reason inside the Invoiced Revenue drilldown.
--
-- Pre-migration safe: runtime code probes readiness via
-- `services/ignoredAccountingItemsSchemaStatus.js` and degrades cleanly to
-- `tenant_key_info.connector_state.ignored_accounting_items` before DDL runs.
--
-- Security model (AGENTS.md Rule 15):
--   - Default-deny RLS enabled + forced for `anon` and `authenticated`.
--   - Runtime access runs exclusively server-side via `service_role`.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.pulse_ignored_accounting_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  item_type TEXT NOT NULL CHECK (item_type IN ('invoice', 'direct_cost')),
  item_key TEXT NOT NULL,
  external_id TEXT NOT NULL DEFAULT '',
  accounting_record_id UUID,
  display_ref TEXT NOT NULL DEFAULT '',
  party_name TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  txn_date TEXT NOT NULL DEFAULT '',
  net_amount NUMERIC(16, 2) NOT NULL DEFAULT 0,
  gross_amount NUMERIC(16, 2) NOT NULL DEFAULT 0,
  currency_code TEXT NOT NULL DEFAULT 'GBP',
  is_credit_note BOOLEAN NOT NULL DEFAULT FALSE,
  cost_subtype TEXT NOT NULL DEFAULT '' CHECK (cost_subtype IN ('', 'contractors', 'passthrough')),
  ignore_reason TEXT NOT NULL DEFAULT '',
  ignored_by TEXT NOT NULL DEFAULT '',
  ignored_by_name TEXT NOT NULL DEFAULT '',
  ignored_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_ignored_accounting_items_key UNIQUE (client_id, item_type, item_key)
);

CREATE INDEX IF NOT EXISTS idx_ignored_accounting_items_client_type
  ON public.pulse_ignored_accounting_items (client_id, item_type);

CREATE INDEX IF NOT EXISTS idx_ignored_accounting_items_client_ext
  ON public.pulse_ignored_accounting_items (client_id, item_type, external_id);

DROP TRIGGER IF EXISTS trg_pulse_ignored_accounting_items_updated_at ON public.pulse_ignored_accounting_items;
CREATE TRIGGER trg_pulse_ignored_accounting_items_updated_at
  BEFORE UPDATE ON public.pulse_ignored_accounting_items
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_ignored_accounting_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_ignored_accounting_items FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_ignored_accounting_items_deny_all_anon ON public.pulse_ignored_accounting_items;
CREATE POLICY pulse_ignored_accounting_items_deny_all_anon
  ON public.pulse_ignored_accounting_items
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_ignored_accounting_items FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_ignored_accounting_items TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
