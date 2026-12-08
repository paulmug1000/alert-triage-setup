-- ============================================================================
-- Migration 0039: Phase 11 Stage 2 — Retire Master/Client Config Grids &
-- Legacy Onboarding Template Snapshots
-- ============================================================================
-- Run AFTER deploying Phase 11 Stage 2 application bundle.
-- Safe & idempotent: guards backfill blocks against already-dropped columns
-- and uses IF EXISTS on every DROP COLUMN.
-- ============================================================================

-- 1. Backfill Master KeyInfo X-column metadata (`X2`, `X3`, `X5`..`X11`) into
--    `tenant_key_info.key_info_extra` before dropping `master_key_info_grid`
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'pulse_master_sync_configs'
      AND column_name = 'master_key_info_grid'
  ) THEN
    UPDATE public.tenant_key_info t
    SET
      key_info_extra = jsonb_strip_nulls(
        COALESCE(t.key_info_extra, '{}'::jsonb) ||
        jsonb_build_object(
          'xeroTenantId', COALESCE(NULLIF(BTRIM(t.key_info_extra->>'xeroTenantId'), ''), NULLIF(BTRIM(s.master_key_info_grid->1->>23), '')),
          'qboRealmId', COALESCE(NULLIF(BTRIM(t.key_info_extra->>'qboRealmId'), ''), NULLIF(BTRIM(s.master_key_info_grid->2->>23), '')),
          'qboRegion', COALESCE(NULLIF(BTRIM(t.key_info_extra->>'qboRegion'), ''), NULLIF(BTRIM(s.master_key_info_grid->4->>23), '')),
          'qbTaxRegion', COALESCE(NULLIF(BTRIM(t.key_info_extra->>'qbTaxRegion'), ''), NULLIF(BTRIM(s.master_key_info_grid->4->>23), '')),
          'qboRefreshDummy', COALESCE(NULLIF(BTRIM(t.key_info_extra->>'qboRefreshDummy'), ''), NULLIF(BTRIM(s.master_key_info_grid->5->>23), '')),
          'qboDefaultIncomeAccount', COALESCE(NULLIF(BTRIM(t.key_info_extra->>'qboDefaultIncomeAccount'), ''), NULLIF(BTRIM(s.master_key_info_grid->6->>23), '')),
          'qboInvoicePrefix', COALESCE(NULLIF(BTRIM(t.key_info_extra->>'qboInvoicePrefix'), ''), NULLIF(BTRIM(s.master_key_info_grid->7->>23), '')),
          'qboAutoNumber', COALESCE(NULLIF(BTRIM(t.key_info_extra->>'qboAutoNumber'), ''), NULLIF(BTRIM(s.master_key_info_grid->8->>23), '')),
          'qboTaxCodeStd', COALESCE(NULLIF(BTRIM(t.key_info_extra->>'qboTaxCodeStd'), ''), NULLIF(BTRIM(s.master_key_info_grid->9->>23), '')),
          'qboTaxCodeZero', COALESCE(NULLIF(BTRIM(t.key_info_extra->>'qboTaxCodeZero'), ''), NULLIF(BTRIM(s.master_key_info_grid->10->>23), ''))
        )
      ),
      updated_at = NOW()
    FROM public.pulse_master_sync_configs s
    WHERE s.client_id = t.client_id
      AND s.master_key_info_grid IS NOT NULL;
  END IF;
END $$;

-- 2. Sanitize stray short non-URL tokens (`"NON"`, etc.) leaked into
--    `crm_connection_config->>'googleSheetUrl'` when `crm_tool = 'None'`
UPDATE public.tenant_key_info
SET
  crm_connection_config = jsonb_set(crm_connection_config, '{googleSheetUrl}', '""'::jsonb, true),
  updated_at = NOW()
WHERE crm_tool = 'None'
  AND NULLIF(BTRIM(crm_connection_config->>'googleSheetUrl'), '') IS NOT NULL
  AND LOWER(crm_connection_config->>'googleSheetUrl') NOT LIKE '%docs.google.com%'
  AND LOWER(crm_connection_config->>'googleSheetUrl') NOT LIKE 'http%'
  AND LENGTH(BTRIM(crm_connection_config->>'googleSheetUrl')) < 20;

-- 3. Migrate any currently active `"YES"` sequence locks from `data_chg_alert_grid`
--    into `sync_schedules.flags.sequence_locks` before dropping `data_chg_alert_grid`
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'pulse_master_sync_configs'
      AND column_name = 'data_chg_alert_grid'
  ) THEN
    UPDATE public.sync_schedules ss
    SET
      flags = jsonb_set(
        COALESCE(ss.flags, '{}'::jsonb),
        '{sequence_locks}',
        COALESCE(ss.flags->'sequence_locks', '{}'::jsonb) ||
        jsonb_strip_nulls(
          jsonb_build_object(
            'invoice',
            CASE WHEN UPPER(BTRIM(COALESCE(s.data_chg_alert_grid->3->>1, ''))) = 'YES'
              THEN jsonb_build_object('locked', true, 'locked_at', COALESCE(NULLIF(BTRIM(s.data_chg_alert_grid->3->>2), ''), NOW()::text))
              ELSE NULL END,
            'expense',
            CASE WHEN UPPER(BTRIM(COALESCE(s.data_chg_alert_grid->3->>5, ''))) = 'YES'
              THEN jsonb_build_object('locked', true, 'locked_at', COALESCE(NULLIF(BTRIM(s.data_chg_alert_grid->3->>6), ''), NOW()::text))
              ELSE NULL END,
            'crm',
            CASE WHEN UPPER(BTRIM(COALESCE(s.data_chg_alert_grid->3->>7, ''))) = 'YES'
              THEN jsonb_build_object('locked', true, 'locked_at', COALESCE(NULLIF(BTRIM(s.data_chg_alert_grid->3->>8), ''), NOW()::text))
              ELSE NULL END
          )
        ),
        true
      ),
      updated_at = NOW()
    FROM public.pulse_master_sync_configs s
    WHERE s.client_id = ss.client_id
      AND s.data_chg_alert_grid IS NOT NULL
      AND (
        UPPER(BTRIM(COALESCE(s.data_chg_alert_grid->3->>1, ''))) = 'YES'
        OR UPPER(BTRIM(COALESCE(s.data_chg_alert_grid->3->>5, ''))) = 'YES'
        OR UPPER(BTRIM(COALESCE(s.data_chg_alert_grid->3->>7, ''))) = 'YES'
      );
  END IF;
END $$;

-- 4. Drop retired Master & Client config/error JSONB grid columns
ALTER TABLE public.pulse_master_sync_configs
  DROP COLUMN IF EXISTS master_key_info_grid,
  DROP COLUMN IF EXISTS data_chg_alert_grid;

ALTER TABLE public.pulse_financial_configs
  DROP COLUMN IF EXISTS client_key_info_grid,
  DROP COLUMN IF EXISTS error_check_grid;

-- 5. Remove retired provisioning template snapshots from `system_config`
DELETE FROM public.system_config
WHERE key = 'template_snapshot_meta'
   OR key LIKE 'template_snapshot::%';
