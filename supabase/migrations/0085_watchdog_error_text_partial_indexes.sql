-- Migration 0085: Additive partial text_pattern_ops indexes for watchdog `#%` error-token probes
-- Eliminates full client heap scans on high-volume tables during Stage 5 integrity sweeps
-- (`pulse_metric_series` ~496k rows / only ~0.8% non-null text_value).
-- All three target tables already enforce default-deny RLS.

CREATE INDEX IF NOT EXISTS idx_pulse_metric_series_client_text_pattern
  ON public.pulse_metric_series (client_id, scenario_id, text_value text_pattern_ops)
  WHERE text_value IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_pl_adjustments_client_acct_pattern
  ON public.pulse_pl_adjustments (client_id, account_name text_pattern_ops)
  WHERE account_name IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_outg_period_txns_client_cat_pattern
  ON public.pulse_outgoing_period_transactions (client_id, category text_pattern_ops)
  WHERE category IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_outg_period_txns_client_sup_pattern
  ON public.pulse_outgoing_period_transactions (client_id, supplier_desc text_pattern_ops)
  WHERE supplier_desc IS NOT NULL;
