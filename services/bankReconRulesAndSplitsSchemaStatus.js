// @ts-check
/**
 * ============================================================================
 * BANK RECON RULES, SPLITS & EXTENDED LEARNING SCHEMA PROBE
 * ============================================================================
 * Safely detects whether Migration 0078 (`pulse_bank_recon_rules`,
 * `pulse_bank_recon_item_splits`, and extended `bank_recon_learning_map`
 * columns) is live in Supabase so code paths degrade gracefully pre-migration.
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/bankReconRulesAndSplitsSchemaStatus.js must never run in browser code."
  );
}

const POSITIVE_TTL_MS = 60_000;
const NEGATIVE_TTL_MS = 5_000;

let _cache = {
  checkedAt: 0,
  schemaReady: false,
  rulesTableReady: false,
  splitsTableReady: false,
  learningExtendedColsReady: false,
};

export function invalidateBankReconRulesAndSplitsSchemaCache() {
  _cache = {
    checkedAt: 0,
    schemaReady: false,
    rulesTableReady: false,
    splitsTableReady: false,
    learningExtendedColsReady: false,
  };
}

/**
 * @param {{ supabase?: any, forceRefresh?: boolean }} [opts]
 * @returns {Promise<{ schemaReady: boolean, rulesTableReady: boolean, splitsTableReady: boolean, learningExtendedColsReady: boolean }>}
 */
export async function checkBankReconRulesAndSplitsSchemaStatus({
  supabase = null,
  forceRefresh = false,
} = {}) {
  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) {
    return {
      schemaReady: false,
      rulesTableReady: false,
      splitsTableReady: false,
      learningExtendedColsReady: false,
    };
  }

  // Never serve module-global cache when caller supplies an explicit mock/client unless unchanged.
  if (!supabase && !forceRefresh && _cache.checkedAt > 0) {
    const ttl = _cache.schemaReady ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS;
    if (Date.now() - _cache.checkedAt < ttl) {
      return {
        schemaReady: _cache.schemaReady,
        rulesTableReady: _cache.rulesTableReady,
        splitsTableReady: _cache.splitsTableReady,
        learningExtendedColsReady: _cache.learningExtendedColsReady,
      };
    }
  }

  const probeTable = async (table, cols) => {
    try {
      const { error } = await sb.from(table).select(cols).limit(1);
      return !error;
    } catch {
      return false;
    }
  };

  const [rulesTableReady, splitsTableReady, learningExtendedColsReady] = await Promise.all([
    probeTable("pulse_bank_recon_rules", "id, split_template"),
    probeTable("pulse_bank_recon_item_splits", "id, bank_recon_item_id, gross_amount"),
    probeTable("bank_recon_learning_map", "pattern_kind, direction, account_name, pl_category, vat_applies"),
  ]);

  const result = {
    schemaReady: Boolean(rulesTableReady && splitsTableReady && learningExtendedColsReady),
    rulesTableReady: Boolean(rulesTableReady),
    splitsTableReady: Boolean(splitsTableReady),
    learningExtendedColsReady: Boolean(learningExtendedColsReady),
  };

  if (!supabase) {
    _cache = {
      checkedAt: Date.now(),
      ...result,
    };
  }

  return result;
}
