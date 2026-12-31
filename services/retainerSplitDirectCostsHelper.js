// @ts-check
/**
 * ============================================================================
 * RETAINER SPLIT DIRECT COSTS HELPER
 * (`services/retainerSplitDirectCostsHelper.js`)
 * ============================================================================
 * Shared server-side helpers extending fixed-retainer splits
 * (`changeRetainerMonthlyAmountDirect` / `handleChangeRetainerMonthlyAmount`)
 * to also update monthly direct costs on unbilled placeholder expenses and
 * seed the matching baseline rate tier on the split-off retainer series.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15, 17).
 * ============================================================================
 */

import { isPlaceholderExpense } from "../utils/helpers.js";
import { checkRetainerLifecycleSchemaStatus } from "./retainerLifecycleSchemaStatus.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/retainerSplitDirectCostsHelper.js must never run in browser code."
  );
}

/**
 * Parses and validates optional `newMonthlyDirectCosts`.
 * @param {any} raw
 * @returns {{ hasValue: boolean, value: number | null, error: string | null }}
 */
export function parseOptionalSplitDirectCosts(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { hasValue: false, value: null, error: null };
  }
  const n = parseFloat(String(raw));
  if (Number.isNaN(n) || !Number.isFinite(n) || n < 0) {
    return { hasValue: true, value: null, error: "Monthly direct costs must be a valid non-negative number." };
  }
  return { hasValue: true, value: Math.round(n * 100) / 100, error: null };
}

/**
 * Applies a split retainer's new monthly direct cost onto an unbilled child row's
 * placeholder direct-cost slot 1 (`BX:CD`, cols `75..81`). Real expenses and
 * formula cells are never touched.
 */
export function applySplitDirectCostsToChildRow({
  srcV,
  srcF,
  dstR0,
  dirCostVal,
  intervalMonths,
  vatFallback,
  fallbackDate,
  writeCell,
}) {
  const dcFormula = String(srcF?.[76] ?? "").trim().startsWith("=");
  if (dcFormula) return;

  const desc = String(srcV?.[75] ?? "").trim();
  const amtRaw = srcV?.[76];
  const st = String(srcV?.[80] ?? "").trim();
  const appId = String(srcV?.[81] ?? "").trim();
  const isEmpty = !desc && (amtRaw === "" || amtRaw === null || amtRaw === undefined) && !appId && !st;
  const isPh = !isEmpty && isPlaceholderExpense(appId, desc, st);

  if (!isEmpty && !isPh) return;

  const perPeriodDc = Math.round((Number(dirCostVal) || 0) * Math.max(1, Number(intervalMonths) || 1) * 100) / 100;
  if (perPeriodDc <= 0.005) {
    if (isPh) {
      for (let c = 75; c <= 81; c++) writeCell(dstR0, c, "");
    }
    return;
  }

  if (isPh) {
    writeCell(dstR0, 76, perPeriodDc);
  } else {
    const dt = String(srcV?.[43] || fallbackDate || "").trim();
    writeCell(dstR0, 75, "Placeholder - Direct cost");
    writeCell(dstR0, 76, perPeriodDc);
    writeCell(dstR0, 77, String(vatFallback || "Yes"));
    writeCell(dstR0, 78, dt);
    writeCell(dstR0, 79, 30);
    writeCell(dstR0, 80, "");
    writeCell(dstR0, 81, "PLACE-EXP-SPLIT");
  }
}

/**
 * Seeds a matching baseline `pulse_retainer_rate_tiers` row on a newly split
 * retainer series so its Retainer contract timeline reflects the new revenue
 * and direct costs immediately.
 */
export async function seedBaselineTierForSplitRetainerSeries({
  supabase,
  sbCtx,
  seriesId,
  effectiveFromYm,
  monthlyRevenue,
  monthlyDirectCosts,
  billingIntervalMonths = 1,
  productLine = "",
  userEmail = "",
}) {
  if (!supabase || !sbCtx?.clientId || !seriesId || !/^\d{4}-\d{2}$/.test(String(effectiveFromYm || ""))) {
    return;
  }
  const status = await checkRetainerLifecycleSchemaStatus({ supabase }).catch(() => ({ rateTiersTableReady: false }));
  if (!status?.rateTiersTableReady) return;
  const interval = [1, 2, 3, 6, 12].includes(Number(billingIntervalMonths)) ? Number(billingIntervalMonths) : 1;
  const { error } = await supabase
    .from("pulse_retainer_rate_tiers")
    .upsert(
      {
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName || "",
        retainer_series_id: seriesId,
        effective_from_ym: String(effectiveFromYm).trim(),
        effective_to_ym: null,
        monthly_revenue: Math.round((Number(monthlyRevenue) || 0) * 100) / 100,
        monthly_direct_costs: Math.round((Number(monthlyDirectCosts) || 0) * 100) / 100,
        billing_interval_months: interval,
        billing_timing: "upfront",
        invoice_send_day: 28,
        tier_status: "active",
        product_line: String(productLine || "").trim(),
        change_reason: "Split retainer",
        created_by: String(userEmail || ""),
      },
      { onConflict: "client_id,retainer_series_id,effective_from_ym" }
    );
  if (error) {
    console.warn("[retainerSplitDirectCostsHelper] Failed seeding split baseline tier:", error.message);
  }
}
