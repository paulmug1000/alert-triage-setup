/**
 * ============================================================================
 * WAVE 9 CLIENT SHEET TEMPLATE FORMULA VERSION GATE (`v9.1` vs `v9.0`)
 * ============================================================================
 * Pure JS module with ZERO server imports (safe for client bundles such as
 * `components/budget/computeBudgetViewModel.js`).
 *
 * Tenants still on pre-`v9.1` bridged Client Sheets (`KeyInfo!A1 = "v9.0"`,
 * golden `v2.458` fixtures, etc.) evaluate verbatim legacy formulas so live
 * Google Sheets parity stays at 0 drift until migrated to `"v9.1"` via
 * `scripts/migrate-wave9-sheet-formulas.mjs --apply`.
 * ============================================================================
 */

const LEGACY_PRE_WAVE9_TEMPLATE_RE = /^v(?:[0-8]\.|9\.0(?:\b|$))/i;

export const WAVE9_TEMPLATE_VERSION = "v9.1";

export function isWave9FormulaV2Active(tenantKeyInfoOrMeta) {
  if (!tenantKeyInfoOrMeta || typeof tenantKeyInfoOrMeta !== "object") return true;
  const extra = tenantKeyInfoOrMeta.key_info_extra;
  if (typeof tenantKeyInfoOrMeta.wave9FormulasMigrated === "boolean") {
    return tenantKeyInfoOrMeta.wave9FormulasMigrated;
  }
  if (extra && typeof extra.wave9FormulasMigrated === "boolean") {
    return extra.wave9FormulasMigrated;
  }
  const tplVer = String(
    extra?.templateVersion ?? tenantKeyInfoOrMeta.templateVersion ?? ""
  ).trim();
  if (tplVer && LEGACY_PRE_WAVE9_TEMPLATE_RE.test(tplVer)) {
    return false;
  }
  return true;
}
