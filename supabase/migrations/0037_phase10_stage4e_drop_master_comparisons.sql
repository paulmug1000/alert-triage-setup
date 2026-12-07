-- Phase 10 Stage 4E: Drop retired pulse_master_comparisons table and unused master_starter_inv_grid column.
-- Inv/Dir/CRM discrepancies reside in public.pulse_discrepancies; PLComp, TimeComp, and Master Outgoings
-- are evaluated directly from normalized relational tables via relationalMasterPlTimeService.js.

DROP TABLE IF EXISTS public.pulse_master_comparisons;

ALTER TABLE public.pulse_master_sync_configs
  DROP COLUMN IF EXISTS master_starter_inv_grid;

NOTIFY pgrst, 'reload schema';
