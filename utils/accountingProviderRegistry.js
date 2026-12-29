/**
 * ============================================================================
 * ACCOUNTING PROVIDER REGISTRY (`utils/accountingProviderRegistry.js`)
 * ============================================================================
 * Pure browser- and server-safe single source of truth for supported
 * accounting platforms, canonical tool keys, org-ID metadata keys, and
 * provider-aware home-currency conversion helpers.
 *
 * Strictly preserves 100% verbatim Xero and QuickBooks storage conventions:
 *   - Xero: `currency_rate` is foreign-units-per-home (`native / rate = home`);
 *     `accounting_direct_costs` stores pre-converted home-currency amounts.
 *   - QuickBooks: `currency_rate` is home-per-foreign (`native * rate = home`);
 *     `accounting_direct_costs` stores native foreign-currency amounts.
 *   - FreeAgent: normalized at ingestion to match Xero's storage convention
 *     (`currency_rate = 1 / faExchangeRate`, direct costs pre-converted to home).
 *   - Sage Business Cloud Accounting (v3.1): `exchange_rate` is already
 *     foreign-units-per-base-currency (`native / rate = home`), matching Xero;
 *     direct costs are pre-converted to base currency at ingestion.
 * ============================================================================
 */

export const SUPPORTED_ACCOUNTING_TOOL_KEYS = Object.freeze([
  "xero",
  "quickbooks",
  "freeagent",
  "sage",
]);

/**
 * Feature gate controlling whether Sage Business Cloud Accounting is exposed
 * as a selectable accounting tool in Pulse/PMA UIs and OAuth initiation.
 * Enabled now that Sage developer app registration (`SAGE_CLIENT_ID` /
 * `SAGE_CLIENT_SECRET`) is configured.
 */
export const SAGE_ACCOUNTING_UI_ENABLED = true;

/**
 * Normalizes any accounting tool label/enum to its canonical lowercase key.
 * Returns `""` for empty, `"none"`, `"na"`, `"false"`, or unrecognized values.
 *
 * @param {any} rawTool
 * @returns {"" | "xero" | "quickbooks" | "freeagent" | "sage"}
 */
export function normalizeAccountingToolKey(rawTool) {
  const s = String(rawTool ?? "").trim().toLowerCase();
  if (!s || s === "none" || s === "na" || s === "n/a" || s === "false") {
    return "";
  }
  if (s === "quickbooks" || s === "qb" || s === "qbo" || s.includes("quickbook")) {
    return "quickbooks";
  }
  if (s === "xero" || s.includes("xero")) {
    return "xero";
  }
  if (s === "freeagent" || s === "free_agent" || s === "free agent" || s.includes("freeagent")) {
    return "freeagent";
  }
  if (s === "sage" || s === "sage_accounting" || s === "sage business cloud" || s.includes("sage")) {
    return "sage";
  }
  return "";
}

/**
 * Returns `true` when the supplied tool identifier refers to a supported
 * active accounting integration (`xero`, `quickbooks`, or `freeagent`).
 *
 * @param {any} rawTool
 * @returns {boolean}
 */
export function isSupportedAccountingTool(rawTool) {
  return Boolean(normalizeAccountingToolKey(rawTool));
}

/**
 * Returns `true` when the supplied tool identifier refers to QuickBooks Online.
 *
 * @param {any} rawTool
 * @returns {boolean}
 */
export function isQuickBooksAccountingTool(rawTool) {
  return normalizeAccountingToolKey(rawTool) === "quickbooks";
}

/**
 * Returns the canonical UI display label for an accounting platform key/string.
 *
 * @param {any} rawTool
 * @param {string} [fallback="None"]
 * @returns {string}
 */
export function formatAccountingToolCanonical(rawTool, fallback = "None") {
  const key = normalizeAccountingToolKey(rawTool);
  if (key === "xero") return "Xero";
  if (key === "quickbooks") return "QuickBooks";
  if (key === "freeagent") return "FreeAgent";
  if (key === "sage") return "Sage";
  const clean = String(rawTool ?? "").trim();
  return clean || fallback;
}

/**
 * Returns the `tenant_key_info.key_info_extra` property storing the
 * organisation/company identifier for each accounting platform.
 *
 * @param {any} rawTool
 * @returns {"" | "xeroTenantId" | "qbRealmId" | "freeagentSubdomain" | "sageBusinessId"}
 */
export function getAccountingOrgIdExtraKey(rawTool) {
  const key = normalizeAccountingToolKey(rawTool);
  if (key === "xero") return "xeroTenantId";
  if (key === "quickbooks") return "qbRealmId";
  if (key === "freeagent") return "freeagentSubdomain";
  if (key === "sage") return "sageBusinessId";
  return "";
}

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Converts a FreeAgent API `exchange_rate` (home-currency-per-foreign-unit,
 * where `native * faRate = home`) into Pulse's canonical Xero-compatible
 * `currency_rate` (foreign-units-per-home, where `native / currencyRate = home`).
 *
 * @param {any} faExchangeRate
 * @returns {number}
 */
export function toCanonicalForeignPerHomeRateFromFreeAgent(faExchangeRate) {
  const n = Number(faExchangeRate);
  if (!Number.isFinite(n) || n <= 0) return 1;
  if (Math.abs(n - 1) <= 1e-9) return 1;
  return Number((1 / n).toFixed(6));
}

/**
 * Normalizes Sage v3.1 `exchange_rate` (already foreign-units-per-base-currency,
 * where `native / rate = home`) and optional `inverse_exchange_rate` fallback
 * into Pulse's canonical Xero-compatible `currency_rate`.
 *
 * @param {any} sageExchangeRate
 * @param {any} [sageInverseExchangeRate=null]
 * @returns {number}
 */
export function toCanonicalForeignPerHomeRateFromSage(sageExchangeRate, sageInverseExchangeRate = null) {
  const r = Number(sageExchangeRate);
  if (Number.isFinite(r) && r > 0) {
    return Math.abs(r - 1) <= 1e-9 ? 1 : Number(r.toFixed(6));
  }
  const inv = Number(sageInverseExchangeRate);
  if (Number.isFinite(inv) && inv > 0) {
    return Math.abs(inv - 1) <= 1e-9 ? 1 : Number((1 / inv).toFixed(6));
  }
  return 1;
}

/**
 * Converts a stored `accounting_invoices` amount to the client's home currency.
 * - QuickBooks: `amount * rate` (verbatim existing behavior)
 * - Xero / FreeAgent: `amount / rate` (verbatim Xero behavior; FreeAgent normalized on pull)
 *
 * @param {any} rawAmt
 * @param {any} currencyRate
 * @param {any} rawTool
 * @returns {number}
 */
export function convertStoredInvoiceAmountToHome(rawAmt, currencyRate, rawTool) {
  const amt = Number(rawAmt) || 0;
  const r = parseFloat(String(currencyRate ?? ""));
  const rate = Number.isFinite(r) && r > 0 ? r : 1;
  return round2_(isQuickBooksAccountingTool(rawTool) ? amt * rate : amt / rate);
}

/**
 * Converts a stored `accounting_direct_costs` amount to the client's home currency.
 * - QuickBooks: `amount * rate` (native stored; verbatim existing behavior)
 * - Xero / FreeAgent: `amount` (already stored in home currency)
 *
 * @param {any} rawAmt
 * @param {any} currencyRate
 * @param {any} rawTool
 * @returns {number}
 */
export function convertStoredDirectCostAmountToHome(rawAmt, currencyRate, rawTool) {
  const amt = Number(rawAmt) || 0;
  const r = parseFloat(String(currencyRate ?? ""));
  const rate = Number.isFinite(r) && r > 0 ? r : 1;
  return round2_(isQuickBooksAccountingTool(rawTool) ? amt * rate : amt);
}
