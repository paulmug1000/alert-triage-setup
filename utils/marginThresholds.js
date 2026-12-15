/**
 * Shared verbatim threshold background & text color helper for Pulse margin KPI rows.
 * Matches legacy GAS WebApp.html / Client Sheet KeyInfo thresholds:
 *   - indices [0, 1]: Gross profit margin green / amber thresholds (defaults 0.495 / 0.445)
 *   - indices [5, 6]: Overheads % red / green thresholds (defaults 0.309 / 0)
 *   - indices [10, 11]: Operating profit % green / amber thresholds (defaults 0.145 / 0.05)
 *   - indices [15, 16, 17]: Staff ratio red / green / amber thresholds (defaults 0.705 / 0.66 / 0.54)
 */

export function parseThresholdPct(thresholds, idx, defaultVal) {
  const v = Array.isArray(thresholds) ? thresholds[idx] : undefined;
  if (v === undefined || v === null || v === "") return defaultVal;
  if (typeof v === "number") return v > 1 ? v / 100 : v;
  const raw = String(v).trim();
  const n = parseFloat(raw.replace(/%/g, "").trim());
  if (Number.isNaN(n)) return defaultVal;
  return raw.includes("%") || n > 1 ? n / 100 : n;
}

/**
 * Resolves background and text styling for a margin KPI ratio.
 * Accepts either a decimal ratio (e.g. 0.48) or a percent string (e.g. "48%").
 * @returns {{ bg: string, color: string } | null}
 */
export function getMarginThresholdStyle(label, val, thresholds = [], rowIndex = null) {
  let numVal = val;
  if (typeof numVal !== "number") {
    const s = String(val || "").trim();
    if (!s || !s.includes("%")) return null;
    const parsed = parseFloat(s.replace(/[%£$€,]/g, ""));
    if (Number.isNaN(parsed)) return null;
    numVal = parsed / 100;
  } else if (Number.isNaN(numVal)) {
    return null;
  }

  const l = String(label || "").toLowerCase().trim();

  if (rowIndex === 19 || l.includes("gross profit margin") || l.includes("gross profit %")) {
    const z42 = parseThresholdPct(thresholds, 0, 0.495);
    const z43 = parseThresholdPct(thresholds, 1, 0.445);
    if (numVal < z43) return { bg: "#f4cccc", color: "#0047AB" };
    if (numVal <= z42) return { bg: "#fce5cd", color: "#0047AB" };
    return { bg: "#d9ead3", color: "#0047AB" };
  }

  if (rowIndex === 27 || l.includes("overheads as %") || l.includes("overheads %") || l.includes("outgoings as %") || l.includes("outgoings %")) {
    const z47 = parseThresholdPct(thresholds, 5, 0.309);
    const z48 = parseThresholdPct(thresholds, 6, 0);
    if (numVal > z47) return { bg: "#f4cccc", color: "#0047AB" };
    if (numVal >= z48) return { bg: "#d9ead3", color: "#0047AB" };
    return { bg: "#fce5cd", color: "#0047AB" };
  }

  if (rowIndex === 31 || l.includes("operating profit %") || l.includes("operating profit margin")) {
    const z52 = parseThresholdPct(thresholds, 10, 0.145);
    const z53 = parseThresholdPct(thresholds, 11, 0.05);
    if (numVal < z53) return { bg: "#f4cccc", color: "#0047AB" };
    if (numVal <= z52) return { bg: "#fce5cd", color: "#0047AB" };
    return { bg: "#d9ead3", color: "#0047AB" };
  }

  if (rowIndex === 33 || l.includes("staff costs to") || l.includes("staff ratio")) {
    const z57 = parseThresholdPct(thresholds, 15, 0.705);
    const z58 = parseThresholdPct(thresholds, 16, 0.66);
    const z59 = parseThresholdPct(thresholds, 17, 0.54);
    if (numVal < z59) return { bg: "#fce5cd", color: "#0047AB" };
    if (numVal <= z58) return { bg: "#d9ead3", color: "#0047AB" };
    if (numVal <= z57) return { bg: "#fce5cd", color: "#0047AB" };
    return { bg: "#f4cccc", color: "#0047AB" };
  }

  return null;
}

/**
 * Convenience helper returning just the background hex color (or null).
 */
export function getMarginThresholdColor(label, val, thresholds = [], rowIndex = null) {
  const res = getMarginThresholdStyle(label, val, thresholds, rowIndex);
  return res ? res.bg : null;
}
