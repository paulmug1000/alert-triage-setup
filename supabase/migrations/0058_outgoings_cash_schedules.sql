-- ============================================================================
-- PULSE ECOSYSTEM — MIGRATION 0058: OVERHEAD CASH SCHEDULES & EFFECTIVE VAT
-- ============================================================================
-- Phase 3.1 of the Cashflow Forecasting overhaul:
--   Adds optional cash payment schedule and effective recoverable VAT rate
--   columns to `public.pulse_outgoing_items` so non-monthly overheads
--   (annual insurance, quarterly software/rent, custom schedules, mixed-VAT
--   categories) flow accurately into Cash and VAT forecasts while leaving P&L
--   accruals (R227/R228) 100% unchanged.
--
-- Pre-migration safe: runtime code probes `checkOutgoingsCashScheduleSchemaStatus`
-- and degrades cleanly to `raw_scalars._cashSchedule` if this migration has
-- not yet been applied in Supabase.
-- ============================================================================

ALTER TABLE public.pulse_outgoing_items
  ADD COLUMN IF NOT EXISTS cash_schedule_mode TEXT NOT NULL DEFAULT 'follow_pnl';

ALTER TABLE public.pulse_outgoing_items
  ADD COLUMN IF NOT EXISTS cash_schedule_config JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.pulse_outgoing_items
  ADD COLUMN IF NOT EXISTS effective_vat_rate NUMERIC(6,4);

ALTER TABLE public.pulse_outgoing_items
  DROP CONSTRAINT IF EXISTS pulse_outgoing_items_cash_schedule_mode_check;

ALTER TABLE public.pulse_outgoing_items
  ADD CONSTRAINT pulse_outgoing_items_cash_schedule_mode_check CHECK (
    cash_schedule_mode IN ('follow_pnl', 'annual', 'quarterly', 'custom_ym')
  );

ALTER TABLE public.pulse_outgoing_items
  DROP CONSTRAINT IF EXISTS pulse_outgoing_items_effective_vat_rate_check;

ALTER TABLE public.pulse_outgoing_items
  ADD CONSTRAINT pulse_outgoing_items_effective_vat_rate_check CHECK (
    effective_vat_rate IS NULL OR (effective_vat_rate >= 0 AND effective_vat_rate <= 1)
  );

NOTIFY pgrst, 'reload schema';
