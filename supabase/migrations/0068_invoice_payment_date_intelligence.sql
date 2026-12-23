-- ============================================================================
-- Migration 0068: Multi-Date Invoice Payment Timing & Prediction Intelligence
-- ============================================================================
-- Additive, idempotent, zero-downtime migration supporting the 3-tier invoice
-- payment date model:
--   1. User override date (+ optional note, status active/lapsed, audit meta)
--   2. Predicted payment date (client median slippage vs contractual terms)
--   3. Invoice terms due date (strictly governs credit-control "Overdue")
--   With Actual paid date taking over once status = 'Paid'.
--
-- Pre-migration safe: runtime code probes `services/invoiceTimingSchemaStatus.js`
-- and falls back gracefully to JSONB (`field_notes._paymentTiming` and
-- `tenant_key_info.key_info_extra.invoicePaymentOverrides`) until this
-- migration is executed in Supabase SQL Editor.
--
-- All ALTER TABLE ... ADD COLUMN statements remain at top level so
-- `scripts/lib/supabaseSchemaParser.mjs` indexes every column.
-- ============================================================================

-- 1. Per-client default expected payment date basis ('predicted' default)
ALTER TABLE public.tenant_key_info
  ADD COLUMN IF NOT EXISTS expected_payment_date_mode TEXT NOT NULL DEFAULT 'predicted'
    CHECK (expected_payment_date_mode IN ('predicted', 'terms'));

-- 2. Multi-date timing columns on pulse_job_invoices
ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS terms_due_date TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS terms_days_to_pay INTEGER DEFAULT NULL;

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS predicted_payment_date TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS predicted_days_to_pay INTEGER DEFAULT NULL;

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS override_payment_date TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS override_note TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS override_status TEXT NOT NULL DEFAULT ''
    CHECK (override_status IN ('', 'active', 'lapsed'));

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS override_set_by TEXT NOT NULL DEFAULT '';

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS override_set_at TIMESTAMPTZ DEFAULT NULL;

ALTER TABLE public.pulse_job_invoices
  ADD COLUMN IF NOT EXISTS payment_date_source TEXT NOT NULL DEFAULT ''
    CHECK (payment_date_source IN ('', 'terms', 'predicted', 'override', 'lapsed_override_rolled', 'rolled', 'actual'));

-- 3. Override columns on accounting_invoices (for unassigned & split invoices)
ALTER TABLE public.accounting_invoices
  ADD COLUMN IF NOT EXISTS override_payment_date TEXT NOT NULL DEFAULT '';

ALTER TABLE public.accounting_invoices
  ADD COLUMN IF NOT EXISTS override_note TEXT NOT NULL DEFAULT '';

ALTER TABLE public.accounting_invoices
  ADD COLUMN IF NOT EXISTS override_status TEXT NOT NULL DEFAULT ''
    CHECK (override_status IN ('', 'active', 'lapsed'));

ALTER TABLE public.accounting_invoices
  ADD COLUMN IF NOT EXISTS override_set_by TEXT NOT NULL DEFAULT '';

ALTER TABLE public.accounting_invoices
  ADD COLUMN IF NOT EXISTS override_set_at TIMESTAMPTZ DEFAULT NULL;

-- 4. Backfill all existing tenants to 'predicted' default
DO $$
BEGIN
  UPDATE public.tenant_key_info
  SET
    expected_payment_date_mode = 'predicted',
    automation_config = jsonb_set(
      jsonb_set(
        COALESCE(automation_config, '{}'::jsonb),
        '{invoices}',
        COALESCE(automation_config->'invoices', '{}'::jsonb),
        true
      ),
      '{invoices,expectedPaymentDateMode}',
      '"predicted"'::jsonb,
      true
    ),
    key_info_extra = jsonb_set(
      COALESCE(key_info_extra, '{}'::jsonb),
      '{expectedPaymentDateMode}',
      '"predicted"'::jsonb,
      true
    )
  WHERE expected_payment_date_mode IS NULL
     OR (
       COALESCE(automation_config->'invoices'->>'expectedPaymentDateMode', '') = ''
       AND expected_payment_date_mode = 'predicted'
     );
END
$$;

NOTIFY pgrst, 'reload schema';
