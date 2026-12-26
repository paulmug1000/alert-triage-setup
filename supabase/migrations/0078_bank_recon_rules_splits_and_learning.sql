-- ============================================================================
-- Migration 0078: Bank Recon Rules, 1:N Transaction Splits & Contextual Learning
-- ============================================================================
-- Phase 6 of 6 — Relational Workflow Modernization:
--   1. public.pulse_bank_recon_rules: priority multi-condition rules for
--      single-category or 1:N split auto-categorisation (no user regexes).
--   2. public.pulse_bank_recon_item_splits: 1:N split legs attached to
--      reconciled or unreconciled bank_recon_items rows.
--   3. Extend public.bank_recon_learning_map with contextual phrase &
--      P&L/VAT learning columns and composite unique constraint.
-- ============================================================================

-- 1. Priority multi-condition bank recon rules
CREATE TABLE IF NOT EXISTS public.pulse_bank_recon_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  rule_name TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  direction TEXT NOT NULL DEFAULT 'any' CHECK (direction IN ('any', 'outflow', 'inflow')),
  account_name_match TEXT NOT NULL DEFAULT '',
  payee_match_mode TEXT NOT NULL DEFAULT 'contains' CHECK (payee_match_mode IN ('any', 'exact', 'contains', 'prefix')),
  payee_pattern TEXT NOT NULL DEFAULT '',
  reference_match_mode TEXT NOT NULL DEFAULT 'any' CHECK (reference_match_mode IN ('any', 'exact', 'contains', 'prefix', 'hmrc_vat', 'hmrc_paye', 'hmrc_corp_tax')),
  reference_pattern TEXT NOT NULL DEFAULT '',
  particulars_pattern TEXT NOT NULL DEFAULT '',
  amount_min NUMERIC(14, 2),
  amount_max NUMERIC(14, 2),
  day_of_month_min INTEGER CHECK (day_of_month_min IS NULL OR (day_of_month_min >= 1 AND day_of_month_min <= 31)),
  day_of_month_max INTEGER CHECK (day_of_month_max IS NULL OR (day_of_month_max >= 1 AND day_of_month_max <= 31)),
  action_mode TEXT NOT NULL DEFAULT 'single' CHECK (action_mode IN ('single', 'split')),
  target_cash_category TEXT NOT NULL DEFAULT '',
  target_pl_category TEXT NOT NULL DEFAULT '',
  target_vat_applies TEXT NOT NULL DEFAULT '',
  split_template JSONB NOT NULL DEFAULT '[]'::jsonb,
  times_matched INTEGER NOT NULL DEFAULT 0,
  last_matched_at TIMESTAMPTZ,
  created_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_pulse_bank_recon_rules_client_priority
  ON public.pulse_bank_recon_rules (client_id, is_active, priority);

DROP TRIGGER IF EXISTS trg_pulse_bank_recon_rules_updated_at ON public.pulse_bank_recon_rules;
CREATE TRIGGER trg_pulse_bank_recon_rules_updated_at
  BEFORE UPDATE ON public.pulse_bank_recon_rules
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_bank_recon_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_bank_recon_rules FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_bank_recon_rules_deny_all_anon ON public.pulse_bank_recon_rules;
CREATE POLICY pulse_bank_recon_rules_deny_all_anon
  ON public.pulse_bank_recon_rules
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_bank_recon_rules FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_bank_recon_rules TO postgres, service_role;

-- 2. 1:N split allocations on bank reconciliation items
CREATE TABLE IF NOT EXISTS public.pulse_bank_recon_item_splits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id UUID NOT NULL REFERENCES public.clients(id) ON DELETE CASCADE,
  client_name TEXT NOT NULL DEFAULT '',
  bank_recon_item_id UUID NOT NULL REFERENCES public.bank_recon_items(id) ON DELETE CASCADE,
  month_key TEXT NOT NULL,
  split_index INTEGER NOT NULL,
  cash_category TEXT NOT NULL,
  pl_category TEXT NOT NULL DEFAULT '',
  vat_applies TEXT NOT NULL DEFAULT 'No',
  net_amount NUMERIC(14, 2) NOT NULL,
  vat_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  gross_amount NUMERIC(14, 2) NOT NULL,
  matched_entity_type TEXT,
  matched_entity_id UUID,
  note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_pulse_bank_recon_item_splits_client_item_idx
    UNIQUE (client_id, bank_recon_item_id, split_index)
);

CREATE INDEX IF NOT EXISTS idx_pulse_bank_recon_item_splits_client_month
  ON public.pulse_bank_recon_item_splits (client_id, month_key);

CREATE INDEX IF NOT EXISTS idx_pulse_bank_recon_item_splits_item
  ON public.pulse_bank_recon_item_splits (bank_recon_item_id, split_index);

DROP TRIGGER IF EXISTS trg_pulse_bank_recon_item_splits_updated_at ON public.pulse_bank_recon_item_splits;
CREATE TRIGGER trg_pulse_bank_recon_item_splits_updated_at
  BEFORE UPDATE ON public.pulse_bank_recon_item_splits
  FOR EACH ROW EXECUTE FUNCTION public.pulse_set_updated_at();

ALTER TABLE public.pulse_bank_recon_item_splits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pulse_bank_recon_item_splits FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS pulse_bank_recon_item_splits_deny_all_anon ON public.pulse_bank_recon_item_splits;
CREATE POLICY pulse_bank_recon_item_splits_deny_all_anon
  ON public.pulse_bank_recon_item_splits
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.pulse_bank_recon_item_splits FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.pulse_bank_recon_item_splits TO postgres, service_role;

-- 3. Contextual phrase & P&L/VAT learning columns on bank_recon_learning_map
ALTER TABLE public.bank_recon_learning_map
  ADD COLUMN IF NOT EXISTS pattern_kind TEXT NOT NULL DEFAULT 'token'
    CHECK (pattern_kind IN ('payee_account_dir', 'payee_ref_dir', 'payee_dir', 'token')),
  ADD COLUMN IF NOT EXISTS direction TEXT NOT NULL DEFAULT 'any'
    CHECK (direction IN ('any', 'outflow', 'inflow')),
  ADD COLUMN IF NOT EXISTS account_name TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS pl_category TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS vat_applies TEXT NOT NULL DEFAULT '';

DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.bank_recon_learning_map'::regclass
      AND contype = 'u'
      AND conname <> 'uq_bank_recon_learning_client_ctx_pattern'
  LOOP
    EXECUTE format('ALTER TABLE public.bank_recon_learning_map DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_bank_recon_learning_client_ctx_pattern'
      AND conrelid = 'public.bank_recon_learning_map'::regclass
  ) THEN
    ALTER TABLE public.bank_recon_learning_map
      ADD CONSTRAINT uq_bank_recon_learning_client_ctx_pattern
      UNIQUE (client_id, pattern_kind, direction, account_name, match_pattern);
  END IF;
END $$;

ALTER TABLE public.bank_recon_learning_map ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bank_recon_learning_map FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS bank_recon_learning_map_deny_all_anon ON public.bank_recon_learning_map;
CREATE POLICY bank_recon_learning_map_deny_all_anon
  ON public.bank_recon_learning_map
  FOR ALL
  TO anon, authenticated
  USING (false)
  WITH CHECK (false);

REVOKE ALL ON TABLE public.bank_recon_learning_map FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.bank_recon_learning_map TO postgres, service_role;

NOTIFY pgrst, 'reload schema';
