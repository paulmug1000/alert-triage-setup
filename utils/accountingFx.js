/**
 * ============================================================================
 * CANONICAL ACCOUNTING FX & CREDIT-NOTE HELPERS (`utils/accountingFx.js`)
 * ============================================================================
 * Pure isomorphic (browser- and server-safe) single source of truth for:
 *   - Canonical accounting provider normalization
 *   - Positive FX rate sanitization
 *   - Provider raw-currency <-> home-currency conversion
 *   - Stored DB column currency-basis registry (home vs native foreign)
 *   - Positive invoice/bill & negative credit-note due/paid clamping
 *
 * Strictly preserves existing provider conventions:
 *   - `quickbooks`: `rate` is home-per-foreign (`native * rate = home`).
 *     `accounting_direct_costs` stores native foreign-currency amounts.
 *   - `xero` / `freeagent` / `sage`: `rate` is foreign-per-home (`native / rate = home`).
 *     `accounting_direct_costs` (`net_amount`, `gross_amount`, `vat_amount`)
 *     stores pre-converted home-currency amounts.
 *   - `accounting_invoices` (`total`, `sub_total`, `tax_total`, `amount_due`,
 *     `amount_paid`) stores native foreign-currency amounts for all providers.
 * ============================================================================
 */

import { normalizeAccountingToolKey } from "./accountingProviderRegistry.js";

/** @typedef {"xero" | "quickbooks" | "freeagent" | "sage" | "none"} AccountingProvider */

/** @type {Readonly<Record<string, ReadonlySet<string>>>} */
const HOME_STORED_DIRECT_COST_COLUMNS = Object.freeze({
  accounting_direct_costs: Object.freeze(
    new Set(["net_amount", "gross_amount", "vat_amount", "amount_due", "amount_paid"])
  ),
});

/** @type {ReadonlySet<string>} */
const HOME_STORED_DIRECT_COST_PROVIDERS = Object.freeze(
  new Set(["xero", "freeagent", "sage"])
);

/**
 * Rounds a number to 2 decimal places, normalizing `-0` to `0`.
 *
 * @param {any} value
 * @returns {number}
 */
function round2_(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const rounded = Math.round(n * 100) / 100;
  return rounded === 0 ? 0 : rounded;
}

/**
 * Parses any numeric-like input into a finite number, returning `fallback` if invalid.
 *
 * @param {any} value
 * @param {number} [fallback=0]
 * @returns {number}
 */
function toFiniteNumber_(value, fallback = 0) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") {
    return fallback;
  }
  const n = typeof value === "number" ? value : Number(String(value).trim());
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Normalizes any accounting tool label/enum to a canonical provider key.
 *
 * @param {any} tool
 * @returns {AccountingProvider}
 */
export function normalizeAccountingProvider(tool) {
  const normalized = normalizeAccountingToolKey(tool);
  return normalized || "none";
}

/**
 * Sanitizes an FX exchange rate to a strictly positive finite number,
 * defaulting to `1` for missing, zero, negative, or non-finite inputs.
 *
 * @param {any} rate
 * @returns {number}
 */
export function normalizePositiveFxRate(rate) {
  if (rate === null || rate === undefined || rate === "" || typeof rate === "boolean") {
    return 1;
  }
  const parsed = typeof rate === "number" ? rate : parseFloat(String(rate).trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

/**
 * Converts a raw foreign-currency amount returned by a provider into home currency.
 * - `quickbooks`: `round2(amount * rate)`
 * - `xero` / `sage`: `round2(amount / rate)`
 * - `freeagent`: expects the **canonical normalized foreign-per-home `currency_rate`**
 *   (`1 / rawFaExchangeRate` as produced by `toCanonicalForeignPerHomeRateFromFreeAgent`).
 *   For raw FreeAgent API `exchange_rate`, use `toHomeCurrencyFromFreeAgentRawApi()`.
 * - `none` or `rate === 1`: `round2(amount)`
 *
 * @param {any} amount
 * @param {any} rate
 * @param {any} tool
 * @returns {number}
 */
export function toHomeCurrencyFromProviderRaw(amount, rate, tool) {
  const amt = toFiniteNumber_(amount, 0);
  const r = normalizePositiveFxRate(rate);
  const provider = normalizeAccountingProvider(tool);
  if (provider === "none" || r === 1) {
    return round2_(amt);
  }
  if (provider === "quickbooks") {
    return round2_(amt * r);
  }
  return round2_(amt / r);
}

/**
 * Converts a raw FreeAgent API amount using FreeAgent's **raw** `exchange_rate`
 * (home-per-foreign: `home = native * rawFaExchangeRate`).
 * Do NOT pass a canonical stored DB `currency_rate` (`1 / rawFaExchangeRate`) here.
 *
 * @param {any} amount
 * @param {any} rawFaExchangeRate
 * @returns {number}
 */
export function toHomeCurrencyFromFreeAgentRawApi(amount, rawFaExchangeRate) {
  const amt = toFiniteNumber_(amount, 0);
  const r = normalizePositiveFxRate(rawFaExchangeRate);
  if (r === 1) return round2_(amt);
  return round2_(amt * r);
}

/**
 * Converts a home-currency amount back into the provider's native foreign currency.
 * Exact inverse of `toHomeCurrencyFromProviderRaw`.
 * - `quickbooks`: `round2(homeAmount / rate)`
 * - `xero` / `freeagent` / `sage`: `round2(homeAmount * rate)`
 * - `none` or `rate === 1`: `round2(homeAmount)`
 *
 * @param {any} homeAmount
 * @param {any} rate
 * @param {any} tool
 * @returns {number}
 */
export function fromHomeToProviderForeignCurrency(homeAmount, rate, tool) {
  const amt = toFiniteNumber_(homeAmount, 0);
  const r = normalizePositiveFxRate(rate);
  const provider = normalizeAccountingProvider(tool);
  if (provider === "none" || r === 1) {
    return round2_(amt);
  }
  if (provider === "quickbooks") {
    return round2_(amt / r);
  }
  return round2_(amt * r);
}

/**
 * Authoritative registry indicating whether a stored database column is already
 * persisted in the tenant's home currency for the given accounting provider.
 *
 * @param {string} table
 * @param {string} column
 * @param {any} tool
 * @returns {boolean}
 */
export function isStoredDbColumnAlreadyHomeCurrency(table, column, tool) {
  const tableKey = String(table || "").trim().toLowerCase();
  const columnKey = String(column || "").trim().toLowerCase();
  if (!tableKey || !columnKey) return false;
  if (!Object.prototype.hasOwnProperty.call(HOME_STORED_DIRECT_COST_COLUMNS, tableKey)) {
    return false;
  }
  if (!HOME_STORED_DIRECT_COST_COLUMNS[tableKey].has(columnKey)) {
    return false;
  }
  const provider = normalizeAccountingProvider(tool);
  return HOME_STORED_DIRECT_COST_PROVIDERS.has(provider);
}

/**
 * Converts a value read from a stored accounting DB column into home currency,
 * consulting `isStoredDbColumnAlreadyHomeCurrency` to avoid double-conversion.
 *
 * @param {any} amount
 * @param {{ table?: string, column?: string, tool?: any, rate?: any }} [options]
 * @returns {number}
 */
export function toHomeCurrencyFromStoredDbColumn(
  amount,
  { table = "", column = "", tool = "none", rate = 1 } = {}
) {
  const amt = toFiniteNumber_(amount, 0);
  if (isStoredDbColumnAlreadyHomeCurrency(table, column, tool)) {
    return round2_(amt);
  }
  return toHomeCurrencyFromProviderRaw(amt, rate, tool);
}

/**
 * Clamps `amountDue` and derives `amountPaid` consistently for both positive
 * invoices/bills (`total >= 0`) and negative credit notes (`total < 0`).
 *
 * @param {any} totalAmount
 * @param {any} rawAmountDue
 * @returns {{ amountDue: number, amountPaid: number }}
 */
export function clampCreditNoteDueAndPaid(totalAmount, rawAmountDue) {
  const total = round2_(toFiniteNumber_(totalAmount, 0));
  const rawDue = toFiniteNumber_(rawAmountDue, total);
  const amountDue =
    total < 0
      ? round2_(Math.max(total, Math.min(0, rawDue)))
      : round2_(Math.max(0, Math.min(total, rawDue)));
  const amountPaid = round2_(total - amountDue);
  return {
    amountDue: amountDue === 0 ? 0 : amountDue,
    amountPaid: amountPaid === 0 ? 0 : amountPaid,
  };
}
