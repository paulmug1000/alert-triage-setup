/**
 * ============================================================================
 * ZERO-SAFE DAYS-TO-PAY HELPERS (utils/daysToPayHelpers.js)
 * ============================================================================
 * Pure browser-and-Node-safe helpers for parsing payment-term days where `0`
 * (due immediately / same day) is a legitimate business value and MUST NOT be
 * clobbered by truthy `|| 30` fallbacks (`AGENTS.md` Rule 21).
 * ============================================================================
 */

/**
 * Parses a days-to-pay value preserving `0` as valid.
 * Returns `fallback` only for null, undefined, blank strings, NaN, negative
 * numbers, or values exceeding `max`.
 *
 * @param {any} val
 * @param {number} [fallback=30]
 * @param {{ max?: number }} [options]
 * @returns {number}
 */
export function resolveZeroSafeDaysToPay(val, fallback = 30, { max = 365 } = {}) {
  if (val === null || val === undefined) return fallback;
  if (typeof val === "number") {
    if (!Number.isFinite(val) || val < 0 || val > max) return fallback;
    return Math.round(val);
  }
  const s = String(val).trim();
  if (!s) return fallback;
  const cleaned = s.replace(/[^\d.-]/g, "");
  if (!cleaned || cleaned === "-" || cleaned === ".") return fallback;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n < 0 || n > max) return fallback;
  return Math.round(n);
}

/**
 * Parses a days-to-pay value preserving `"0"` as a string.
 *
 * @param {any} val
 * @param {string} [fallback="30"]
 * @param {{ max?: number }} [options]
 * @returns {string}
 */
export function resolveZeroSafeDaysString(val, fallback = "30", { max = 365 } = {}) {
  const fbNum = resolveZeroSafeDaysToPay(fallback, 30, { max });
  return String(resolveZeroSafeDaysToPay(val, fbNum, { max }));
}
