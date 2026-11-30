-- ============================================================================
-- MIGRATION 0027: Phase 7E — Native Automator & Outgoings Sync
-- ============================================================================
-- Adds `clients.automator_exec_mode` (`'gas_vm' | 'shadow' | 'native'`)
-- so tenants can cut over from the compiled GAS VM (`compiledMasterGas.js` +
-- `gasEnvironment.js`) to pure Node/SQL execution incrementally and reversibly.
-- ============================================================================

ALTER TABLE public.clients
  ADD COLUMN IF NOT EXISTS automator_exec_mode TEXT NOT NULL DEFAULT 'gas_vm';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'clients_automator_exec_mode_check'
      AND conrelid = 'public.clients'::regclass
  ) THEN
    ALTER TABLE public.clients
      ADD CONSTRAINT clients_automator_exec_mode_check
      CHECK (automator_exec_mode IN ('gas_vm', 'shadow', 'native'));
  END IF;
END
$$;

NOTIFY pgrst, 'reload schema';
