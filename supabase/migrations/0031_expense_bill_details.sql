-- ============================================================================
-- MIGRATION 0031: Rich Bill Metadata (`bill_details`) for Expense Details Viewer
-- ============================================================================
-- Adds `bill_details` JSONB to `public.accounting_direct_costs` to store
-- Tier 2 parent-bill metadata (memo, customer/project/class/department/tracking
-- tags, qty/unit price, full parent-bill line items, and Xero HasAttachments).
--
-- Note: RLS default-deny policies (`accounting_direct_costs_deny_all_anon`) and
-- `REVOKE ALL ON TABLE public.accounting_direct_costs FROM PUBLIC, anon, authenticated`
-- / `GRANT ALL ... TO postgres, service_role` are already enforced by
-- migrations 0014_phase4ab_master_ingestion.sql and 0021_rls_and_privilege_lockdown.sql.
-- ============================================================================

ALTER TABLE public.accounting_direct_costs
  ADD COLUMN IF NOT EXISTS bill_details JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_accounting_direct_costs_client_source_id
  ON public.accounting_direct_costs (client_id, source_id)
  WHERE source_id <> '';
