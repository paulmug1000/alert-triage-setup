/**
 * ============================================================================
 * CLI SAFETY HARNESS (`scripts/lib/cliSafetyHarness.mjs`)
 * ============================================================================
 * Shared guardrails for read-only verification and migration/repair CLIs:
 * - `fetchAllPagedRowsOrThrow`: paginates via `fetchAllPagedRows` and throws
 *   a descriptive error with `label` when Supabase returns an error.
 * - `compareCalcResultsZeroDrift`: compares pure-relational calc outputs across
 *   performance, dashboard, cash, VAT, and outgoings with a non-empty guard.
 * - `loadActiveClientsForCli`: loads active clients honoring
 *   `metadata.statusOverride || status` and optional case-insensitive filter.
 * ============================================================================
 */

import { fetchAllPagedRows } from "../../services/supabaseClient.js";

const INACTIVE_STATUSES = new Set(["inactive", "archived", "suspended"]);

/**
 * Returns true if a `clients` table row is active, honoring `metadata.statusOverride || status`.
 *
 * @param {any} row
 * @returns {boolean}
 */
export function isClientActiveFromRow(row) {
  if (!row || typeof row !== "object") return false;
  const effectiveStatus = String(row?.metadata?.statusOverride || row?.status || "")
    .trim()
    .toLowerCase();
  return !INACTIVE_STATUSES.has(effectiveStatus);
}

/**
 * Fetches all rows from a PostgREST query across pages and throws on error.
 *
 * @param {(from: number, to: number) => any} queryFactory
 * @param {{ label?: string, pageSize?: number }} [opts]
 * @returns {Promise<Array<any>>}
 */
export async function fetchAllPagedRowsOrThrow(queryFactory, { label = "query", pageSize = 1000 } = {}) {
  const res = await fetchAllPagedRows(queryFactory, pageSize);
  if (res?.error) {
    const detail = res.error?.message || String(res.error);
    throw new Error(`Failed loading ${label}: ${detail}`);
  }
  return Array.isArray(res?.data) ? res.data : [];
}

/**
 * @param {any} value
 * @returns {boolean}
 */
function isComparableNumericArray_(value) {
  if (!Array.isArray(value) || value.length === 0) return false;
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (item === null || item === undefined || item === "") continue;
    if (typeof item === "object") return false;
    if (typeof item === "number") return true;
    const parsed = Number(item);
    if (!Number.isNaN(parsed)) return true;
  }
  return false;
}

/**
 * @param {any} raw
 * @returns {number}
 */
function toFiniteNumberOrZero_(raw) {
  if (raw === null || raw === undefined || raw === "") return 0;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Compares two `runPureRelationalCalculation` result objects across
 * `performanceResult`, `dashboardResult`, `cashResult`, `vatResult` (`.rows`)
 * and `outgoingsResult`.
 *
 * Throws if `requireNonEmpty` is true and zero numeric cells were compared.
 *
 * @param {any} before
 * @param {any} after
 * @param {{ tolerance?: number, requireNonEmpty?: boolean, maxDiffs?: number }} [opts]
 * @returns {{ ok: boolean, comparedCellsCount: number, maxDiff: number, diffs: Array<{ metric: string, index: number, before: number, after: number, diff: number }>, worstMetric: string }}
 */
export function compareCalcResultsZeroDrift(
  before,
  after,
  { tolerance = 0.005, requireNonEmpty = true, maxDiffs = 50 } = {}
) {
  const scopes = [
    ["perf", before?.performanceResult?.rows || {}, after?.performanceResult?.rows || {}],
    ["dash", before?.dashboardResult?.rows || {}, after?.dashboardResult?.rows || {}],
    ["cash", before?.cashResult?.rows || {}, after?.cashResult?.rows || {}],
    ["vat", before?.vatResult?.rows || {}, after?.vatResult?.rows || {}],
    ["outg", before?.outgoingsResult || {}, after?.outgoingsResult || {}],
  ];

  let comparedCellsCount = 0;
  let maxDiff = 0;
  let worstMetric = "";
  /** @type {Array<{ metric: string, index: number, before: number, after: number, diff: number }>} */
  const diffs = [];

  for (const [scope, bObj, aObj] of scopes) {
    const keys = new Set([...Object.keys(bObj), ...Object.keys(aObj)]);
    for (const key of keys) {
      const bArr = bObj[key];
      const aArr = aObj[key];
      if (!Array.isArray(bArr) || !Array.isArray(aArr)) continue;
      if (!isComparableNumericArray_(bArr) && !isComparableNumericArray_(aArr)) continue;
      const len = Math.max(bArr.length, aArr.length);
      for (let i = 0; i < len; i++) {
        const va = toFiniteNumberOrZero_(bArr[i]);
        const vb = toFiniteNumberOrZero_(aArr[i]);
        const diff = Math.abs(va - vb);
        comparedCellsCount += 1;
        if (diff > maxDiff) {
          maxDiff = diff;
          worstMetric = `${scope}.${key}[${i}]: ${va.toFixed(2)} -> ${vb.toFixed(2)}`;
        }
        if (diff > tolerance && diffs.length < maxDiffs) {
          diffs.push({
            metric: `${scope}.${key}`,
            index: i,
            before: va,
            after: vb,
            diff,
          });
        }
      }
    }
  }

  if (requireNonEmpty && comparedCellsCount === 0) {
    throw new Error("compareCalcResultsZeroDrift: zero numeric cells compared across calculation results.");
  }

  const roundedMaxDiff = Math.round(maxDiff * 100) / 100;
  return {
    ok: maxDiff <= tolerance,
    comparedCellsCount,
    maxDiff: roundedMaxDiff,
    diffs,
    worstMetric,
  };
}

/**
 * Loads active clients for CLI scripts, filtering out inactive/archived/suspended
 * rows while honoring `metadata.statusOverride || status` and optional
 * case-insensitive `clientFilter`.
 *
 * @param {any} supabase
 * @param {{ clientFilter?: string, selectExtra?: string }} [opts]
 * @returns {Promise<Array<any>>}
 */
export async function loadActiveClientsForCli(supabase, { clientFilter = "", selectExtra = "" } = {}) {
  if (!supabase) {
    throw new Error("loadActiveClientsForCli: supabase client is required.");
  }
  const extra = String(selectExtra || "").trim().replace(/^,+/, "").trim();
  const selectCols = `id, client_name, normalized_key, status, metadata${extra ? `, ${extra}` : ""}`;
  const rows = await fetchAllPagedRowsOrThrow(
    (from, to) =>
      supabase
        .from("clients")
        .select(selectCols)
        .order("client_name", { ascending: true })
        .range(from, to),
    { label: "clients" }
  );

  const needle = String(clientFilter || "").trim().toLowerCase();
  return rows.filter((row) => {
    if (!isClientActiveFromRow(row)) return false;
    if (needle) {
      const name = String(row?.client_name || "").trim().toLowerCase();
      const norm = String(row?.normalized_key || "").trim().toLowerCase();
      return name === needle || norm === needle;
    }
    return true;
  });
}
