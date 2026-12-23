-- ============================================================================
-- Migration 0069: Invoice Line Allocations & Canonical Reference Storage
-- ============================================================================
-- Additive, idempotent, zero-downtime migration supporting:
--   1. Disjoint per-line ownership (`pulse_job_invoices.accounting_line_ids`)
--      linking each job invoice slot to immutable accounting line identifiers
--      (Xero `LineItemID`, QuickBooks `<invId>-L000<lineId>`).
--   2. Canonical whole-invoice ingestion (`tenant_key_info.invoice_method`
--      defaulted to `'Whole'`; `"Lines"` mode retired).
--
-- Pre-migration safe: runtime code probes
-- `services/invoiceLineAllocationsSchemaStatus.js` and falls back cleanly to
-- `field_notes._lineAllocations = { lineIds: [...] }` until this migration is
-- executed in Supabase SQL Editor.
--
-- All ALTER TABLE ... ADD COLUMN statements remain at top level so
-- `scripts/lib/supabaseSchemaParser.mjs` indexes every column.
-- ============================================================================

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS accounting_line_ids JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.tenant_key_info
  ALTER COLUMN invoice_method SET DEFAULT 'Whole';

DO $$
BEGIN
  UPDATE public.tenant_key_info
  SET invoice_method = 'Whole'
  WHERE invoice_method IS NULL OR btrim(invoice_method) = '';
END
$$;

NOTIFY pgrst, 'reload schema';
