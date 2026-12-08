-- ============================================================================
-- Migration 0038: Phase 11 Stage 1 — Prune Zombie Stage-4 Tables, Cutover
-- Mode Columns, Legacy GAS/URL Columns, and `sheet_bridge_baseline`
-- ============================================================================
-- Run AFTER deploying the Phase 11 Stage 1 application bundle.
-- Safe & idempotent: uses IF EXISTS across every DROP TABLE / DROP COLUMN.
-- ============================================================================

-- 1. Drop the 5 retired Stage-4 tabular mirror tables (never written or read)
DROP TABLE IF EXISTS public.client_jobs CASCADE;
DROP TABLE IF EXISTS public.client_outgoings CASCADE;
DROP TABLE IF EXISTS public.client_salaries CASCADE;
DROP TABLE IF EXISTS public.client_budgets_and_targets CASCADE;
DROP TABLE IF EXISTS public.client_cash_balances CASCADE;

-- 2. Drop the 25 retired cutover mode columns + 11 obsolete GAS/URL/tracker columns on public.clients
--    NOTE: Keeps `master_sheet_id` and `recon_sheet_id` until Stage 7, and keeps
--    `client_sheet_id`, `client_sheet_url`, `client_script_id`, `version_in_use`,
--    `drive_folder_id`, `reports_folder_id`, and `metadata` permanently for the Client Sheet Bridge.
ALTER TABLE public.clients
  DROP COLUMN IF EXISTS master_mode,
  DROP COLUMN IF EXISTS client_mode,
  DROP COLUMN IF EXISTS jobs_mode,
  DROP COLUMN IF EXISTS jobs_read_mode,
  DROP COLUMN IF EXISTS jobs_write_mode,
  DROP COLUMN IF EXISTS inputs_mode,
  DROP COLUMN IF EXISTS inputs_read_mode,
  DROP COLUMN IF EXISTS master_ingestion_mode,
  DROP COLUMN IF EXISTS master_read_mode,
  DROP COLUMN IF EXISTS recon_mode,
  DROP COLUMN IF EXISTS recon_read_mode,
  DROP COLUMN IF EXISTS financials_mode,
  DROP COLUMN IF EXISTS financials_read_mode,
  DROP COLUMN IF EXISTS client_compute_mode,
  DROP COLUMN IF EXISTS master_compute_mode,
  DROP COLUMN IF EXISTS connector_pull_mode,
  DROP COLUMN IF EXISTS sync_orchestrator_mode,
  DROP COLUMN IF EXISTS automator_exec_mode,
  DROP COLUMN IF EXISTS comparison_exec_mode,
  DROP COLUMN IF EXISTS proactive_exec_mode,
  DROP COLUMN IF EXISTS calc_exec_mode,
  DROP COLUMN IF EXISTS grid_storage_retired,
  DROP COLUMN IF EXISTS phase8_mode,
  DROP COLUMN IF EXISTS phase9_calc_mode,
  DROP COLUMN IF EXISTS bridge_codec_mode,
  DROP COLUMN IF EXISTS master_script_id,
  DROP COLUMN IF EXISTS master_deployment_url,
  DROP COLUMN IF EXISTS recon_script_id,
  DROP COLUMN IF EXISTS web_app_url,
  DROP COLUMN IF EXISTS webapp_version,
  DROP COLUMN IF EXISTS tracker_row_index,
  DROP COLUMN IF EXISTS auto_updates_row_index,
  DROP COLUMN IF EXISTS backup_sheet_url,
  DROP COLUMN IF EXISTS master_sheet_url,
  DROP COLUMN IF EXISTS recon_sheet_url,
  DROP COLUMN IF EXISTS grid_retired_at;

-- 3. Drop legacy baseline column on public.pulse_master_sync_configs (live baselines use pulse_sheet_bridge_baselines)
ALTER TABLE public.pulse_master_sync_configs
  DROP COLUMN IF EXISTS sheet_bridge_baseline;
