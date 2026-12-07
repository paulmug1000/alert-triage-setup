/**
 * Pure client- and server-safe helper computing effective cell formatting
 * (static template fills + Google Sheets conditional formatting rules) for
 * the Client Sheet `Cash` tab (`1KE0CRs8a92WMzyxy6rMZtr6d9D7cGMpUB3YLV89xjno`).
 */

export const WHITE_RGB = Object.freeze({ red: 1, green: 1, blue: 1 });
export const HEADER_GREEN_RGB = Object.freeze({ red: 56 / 255, green: 118 / 255, blue: 29 / 255 });
export const CLOSING_BLUE_RGB = Object.freeze({ red: 207 / 255, green: 226 / 255, blue: 243 / 255 });
export const GRAY_ROW_RGB = Object.freeze({ red: 239 / 255, green: 239 / 255, blue: 239 / 255 });
export const YELLOW_RGB = Object.freeze({ red: 1, green: 1, blue: 0 });
export const CREAM_ORANGE_RGB = Object.freeze({ red: 1, green: 242 / 255, blue: 204 / 255 });
export const ACTUAL_OPENING_PINK_RGB = Object.freeze({ red: 234 / 255, green: 209 / 255, blue: 220 / 255 });

const CASH_GRAY_ROWS = new Set([6, 8, 10, 12, 14, 16, 19, 21, 24, 26, 28, 29, 35]);
const CASH_STATIC_YELLOW_B_ROWS = new Set([3, 7, 11, 15, 18, 20, 60, 62]);

/**
 * Parses numeric Cash cell values (primitives or formatted currency strings),
 * returning NaN for blanks, booleans, dashes, and non-numeric labels (e.g. "VAT").
 */
export function parseCashCellNumber(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : NaN;
  if (typeof val === "boolean" || val === null || val === undefined) return NaN;
  const s = String(val).trim();
  if (!s || s === "-" || s === "—" || s === "£-" || s === "$-" || s === "€-") return NaN;
  const isParen = s.startsWith("(") && s.endsWith(")");
  const cleaned = s.replace(/[()£$€,\s]/g, "");
  if (!/^[-+]?\d+(\.\d+)?$/.test(cleaned)) return NaN;
  const n = Number(cleaned);
  if (!Number.isFinite(n)) return NaN;
  return isParen ? -Math.abs(n) : n;
}

/**
 * Converts a Google Sheets `{ red, green, blue, alpha? }` object to a CSS color string,
 * returning `null` for pure white.
 */
export function cashRgbToCss(rgbColor) {
  if (!rgbColor) return null;
  const r = Math.round((rgbColor.red ?? 0) * 255);
  const g = Math.round((rgbColor.green ?? 0) * 255);
  const b = Math.round((rgbColor.blue ?? 0) * 255);
  if (r === 255 && g === 255 && b === 255) return null;
  const a = rgbColor.alpha !== undefined ? rgbColor.alpha : 1;
  return a < 1 ? `rgba(${r},${g},${b},${a})` : `rgb(${r},${g},${b})`;
}

/**
 * Detects Cashflow Recon resolved-green CSS shading so dynamic CF updates never
 * overwrite user-marked resolved green cells.
 */
export function isCashResolvedGreenCss(bgCss) {
  if (!bgCss || typeof bgCss !== "string") return false;
  const m = bgCss.trim().match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (!m) return false;
  const r = Number(m[1]) / 255;
  const g = Number(m[2]) / 255;
  const b = Number(m[3]) / 255;
  return g > 0.85 && r < 0.92 && b < 0.92 && g > r && g > b;
}

/**
 * Computes the effective background color and bold state for a 0-indexed Cash cell `(r0, c0)`
 * matching the Client Sheet template's static fills and conditional formatting rules.
 */
export function getCashEffectiveFormat(
  r0,
  c0,
  { cellValue, displayValue, valuesGrid, prevActualClosingVal } = {}
) {
  const isBold =
    r0 === 0 ||
    r0 === 3 ||
    r0 === 33 ||
    r0 === 44 ||
    r0 === 75 ||
    (c0 === 0 && (r0 === 1 || r0 === 35 || r0 === 42));

  let bg = WHITE_RGB;
  if (r0 === 0 && c0 <= 36) {
    bg = HEADER_GREEN_RGB;
  } else if ((r0 === 33 || r0 === 75) && c0 <= 36) {
    bg = CLOSING_BLUE_RGB;
  } else if (CASH_GRAY_ROWS.has(r0) && c0 >= 1 && c0 <= 36) {
    bg = GRAY_ROW_RGB;
  } else if (c0 === 1 && CASH_STATIC_YELLOW_B_ROWS.has(r0)) {
    bg = YELLOW_RGB;
  } else if (r0 === 44 && c0 === 1) {
    bg = ACTUAL_OPENING_PINK_RGB;
  }

  const rawSource = cellValue !== undefined ? cellValue : valuesGrid?.[r0]?.[c0];
  let numVal = parseCashCellNumber(rawSource);
  if (!Number.isFinite(numVal) && displayValue !== undefined) {
    numVal = parseCashCellNumber(displayValue);
  }

  const inRule1Range =
    (r0 >= 19 && r0 <= 20 && (c0 === 0 || (c0 >= 37 && c0 <= 53))) ||
    (r0 === 20 && c0 >= 1 && c0 <= 36) ||
    (r0 >= 66 && r0 <= 67 && c0 >= 0 && c0 <= 53);

  const inCorpTaxVatRange =
    c0 >= 1 && c0 <= 36 && (r0 === 18 || r0 === 20 || (r0 >= 60 && r0 <= 67));

  if (inRule1Range && Number.isFinite(numVal) && Math.abs(numVal - 50000) < 1e-9) {
    bg = YELLOW_RGB;
  } else if (inCorpTaxVatRange && Number.isFinite(numVal) && Math.abs(numVal + 1000000) < 1e-9) {
    bg = YELLOW_RGB;
  } else if (inCorpTaxVatRange && Number.isFinite(numVal) && numVal > 1e-9) {
    bg = CREAM_ORANGE_RGB;
  } else if ((r0 === 3 || r0 === 44) && c0 >= 2 && c0 <= 36) {
    const prevVal = prevActualClosingVal !== undefined ? prevActualClosingVal : valuesGrid?.[35]?.[c0 - 1];
    if (prevVal !== null && prevVal !== undefined && String(prevVal).trim() !== "") {
      bg = ACTUAL_OPENING_PINK_RGB;
    }
  }

  return {
    backgroundColor: { ...bg },
    textFormat: { bold: isBold },
  };
}
