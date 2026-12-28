/**
 * Pure Europe/London date/month helpers immune to browser/server local TZ and UTC drift
 * around BST midnight boundaries.
 *
 * Client- & server-safe; zero imports.
 */

const LONDON_DATE_FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/London",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * Returns today's calendar date in Europe/London as `YYYY-MM-DD`.
 */
export function getLondonTodayYmd(now = new Date()) {
  const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const parts = LONDON_DATE_FMT.formatToParts(d);
  const y = parts.find((p) => p.type === "year")?.value || "1970";
  const m = parts.find((p) => p.type === "month")?.value || "01";
  const day = parts.find((p) => p.type === "day")?.value || "01";
  return `${y}-${m}-${day}`;
}

/**
 * Returns the current calendar month in Europe/London as `YYYY-MM`.
 */
export function getLondonCurrentYm(now = new Date()) {
  return getLondonTodayYmd(now).slice(0, 7);
}
