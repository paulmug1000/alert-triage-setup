/**
 * Pure integer / row-number / column-index coercion helpers that reject
 * `null`, `undefined`, `""`, and booleans (unlike `Number.isInteger(Number(null))`,
 * which silently coerces `null` and `""` to `0`).
 *
 * Client- & server-safe; zero imports.
 */

/**
 * Parses a strictly positive 1-indexed spreadsheet/entity row number (>= 1),
 * returning `null` for `null`, `undefined`, `""`, booleans, `0`, negatives, floats, or NaN.
 */
export function toPositiveRowNum(v) {
  if (v === null || v === undefined || typeof v === "boolean" || Array.isArray(v)) return null;
  if (typeof v === "string" && v.trim() === "") return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/**
 * Parses an optional integer with optional inclusive `min`/`max` bounds,
 * returning `null` for `null`, `undefined`, `""`, booleans, arrays, floats, NaN, unsafe ints, or out-of-range values.
 */
export function toOptionalInt(v, { min = null, max = null } = {}) {
  if (v === null || v === undefined || typeof v === "boolean" || Array.isArray(v)) return null;
  if (typeof v === "string" && v.trim() === "") return null;
  const n = Number(v);
  if (!Number.isSafeInteger(n)) return null;
  if (min !== null && n < min) return null;
  if (max !== null && n > max) return null;
  return n;
}

/**
 * Parses a non-negative 0-indexed column index (>= 0),
 * returning `null` for `null`, `undefined`, `""`, booleans, negatives, floats, or NaN.
 */
export function toNonNegativeColIdx(v) {
  return toOptionalInt(v, { min: 0 });
}
