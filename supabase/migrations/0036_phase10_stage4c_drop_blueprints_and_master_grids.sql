-- Phase 10 Stage 4C-2b: Drop retired 2D JSONB grid & tab-blueprint storage tables
-- `pulse_client_tab_blueprints` and `master_sheet_grids` have zero runtime readers/writers
-- (Client Portal + PMA operate purely on typed relational tables and pulse_financial_configs / pulse_master_sync_configs).

DROP TABLE IF EXISTS public.pulse_client_tab_blueprints;
DROP TABLE IF EXISTS public.master_sheet_grids;

NOTIFY pgrst, 'reload schema';
