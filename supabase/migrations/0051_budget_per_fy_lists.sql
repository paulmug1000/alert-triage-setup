-- ============================================================================
-- Migration 0051: Per-Financial-Year Budget Lists (`pulse_budget_items.fy_start_ym`)
-- ============================================================================
-- Enables independent per-FY item lists on Budget for `salary` (rows 58..112),
-- `contractor` (rows 126..141), and `expense` (rows 149..251) by tagging each
-- row with its financial year start month (`"YYYY-MM"`, e.g. `"2026-04"`).
--
-- Shared singleton rows (`revenue` 5..9, `direct_cost` 13..17, `income` 24..25,
-- `dividend` 118..120, `making_up_cos` 142, and row 143) keep `fy_start_ym = NULL`.
-- Existing pre-migration rows also keep `NULL` until backfilled so legacy
-- shared-list tenants and fixtures continue working with zero breakage.
-- ============================================================================

ALTER TABLE public.pulse_budget_items
  ADD COLUMN IF NOT EXISTS fy_start_ym TEXT DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_pulse_budget_items_client_fy_section
  ON public.pulse_budget_items (client_id, fy_start_ym, section, sort_order);
