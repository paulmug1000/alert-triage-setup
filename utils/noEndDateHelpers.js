/**
 * Pure date-sentinel helpers extracted from `utils/helpersJobsAndAlerts.js` so
 * lightweight math/UI modules (`deepDiveHelper.js`, Portal views) do not pull
 * the full `helpers.js` <-> `helpersJobsAndAlerts.js` barrel into initial bundles.
 */

export const NO_END_DATE_SHEET_VALUE = "31-Dec-2050";
export const NO_END_DATE_DISPLAY_LABEL = "No end date";

/**
 * Checks whether an end-date value represents the canonical "No end date" sentinel (31-Dec-2050).
 * Only 31-Dec-2050 (in its various formatted representations) or "No end date" matches.
 */
export function isNoEndDateSentinel(val) {
  if (!val) return false;
  if (typeof val === "number") {
    return Number.isFinite(val) && Math.abs(val - 55153) < 1e-6;
  }
  if (val instanceof Date && !isNaN(val.getTime())) {
    return val.getFullYear() === 2050 && val.getMonth() === 11 && val.getDate() === 31;
  }
  const s = String(val).trim().toLowerCase();
  if (!s) return false;
  if (s === "no end date" || s === "55153") return true;
  if (
    s === "31-dec-2050" ||
    s === "31-dec-50" ||
    s === "31 dec 2050" ||
    s === "31 dec 50" ||
    s === "31 december 2050" ||
    s === "2050-12-31" ||
    s === "2050/12/31" ||
    s === "31/12/2050" ||
    s === "31/12/50" ||
    s === "12/31/2050" ||
    s.startsWith("2050-12-31t")
  ) {
    return true;
  }
  return false;
}
