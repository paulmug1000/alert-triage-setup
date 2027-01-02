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
import { parseMoney } from "../utils/formatMoney.js";
import { resolveDirectCostsSettings } from "./calcEngine/wave10DirectCostsVersion.js";
import { checkDirectCostsV2SchemaStatus, readJobCostingOptOut } from "./directCostsV2SchemaStatus.js";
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
  const n = parseMoney(raw);
  if (Number.isNaN(n) || !Number.isFinite(n) || n < 0) {
    return { hasValue: true, value: null, error: "Monthly direct costs must be a valid non-negative number." };
  }
  return { hasValue: true, value: Math.round(n * 100) / 100, error: null };
}

/**
 * Builds Wave 10-aware child job direct-cost columns (`jc_contractor_costs`,
 * `jc_external_costs`) when splitting a retainer.
 */
export function buildChildDirectCostColumnsFromSplit({
  parentJob = null,
  tenantKeyInfo = null,
  dirCostVal = 0,
  isJobCosting = false,
} = {}) {
  const amt = Math.round((Number(dirCostVal) || 0) * 100) / 100;
  const dcCfg = resolveDirectCostsSettings(tenantKeyInfo || {});
  const valOrNull = amt >= 0 ? amt : null;
  if (isJobCosting) {
    const parentExtRaw = parentJob?.jc_external_costs;
    const parentContrRaw = parentJob?.jc_contractor_costs;
    const hasParentExt = parentExtRaw !== null && parentExtRaw !== undefined && Number(parentExtRaw) > 0;
    const hasParentContr = parentContrRaw !== null && parentContrRaw !== undefined && Number(parentContrRaw) > 0;
    if (dcCfg.wave10Active && !dcCfg.useDirectContractorCosts && dcCfg.useDirectPassthroughCosts) {
      return { jc_contractor_costs: null, jc_external_costs: valOrNull };
    }
    if (dcCfg.wave10Active && dcCfg.useDirectContractorCosts && dcCfg.useDirectPassthroughCosts && hasParentExt && hasParentContr) {
      const pContr = Number(parentContrRaw);
      const pExt = Number(parentExtRaw);
      const contrShare = Math.round(amt * (pContr / (pContr + pExt)) * 100) / 100;
      return { jc_contractor_costs: contrShare, jc_external_costs: Math.round((amt - contrShare) * 100) / 100 };
    }
    if (hasParentExt && !hasParentContr) {
      return { jc_contractor_costs: null, jc_external_costs: valOrNull };
    }
    return { jc_contractor_costs: valOrNull, jc_external_costs: null };
  }
  if (dcCfg.wave10Active) {
    if (dcCfg.useDirectContractorCosts && dcCfg.useDirectPassthroughCosts) {
      const pExt = Number(parentJob?.jc_external_costs) || 0;
      const pContr =
        parentJob?.jc_contractor_costs !== null && parentJob?.jc_contractor_costs !== undefined
          ? Number(parentJob.jc_contractor_costs) || 0
          : (dcCfg.jobCostingPct > 0 && !readJobCostingOptOut(parentJob)
              ? Math.round(Math.max(0, (Number(parentJob?.revenue) || 0) - Math.max(0, pExt)) * dcCfg.jobCostingPct * 100) / 100
              : 0);
      if (pContr > 0 && pExt > 0) {
        const contrShare = Math.round(amt * (pContr / (pContr + pExt)) * 100) / 100;
        return { jc_contractor_costs: contrShare, jc_external_costs: Math.round((amt - contrShare) * 100) / 100 };
      }
      if (pExt > 0 && pContr <= 0) return { jc_contractor_costs: null, jc_external_costs: valOrNull };
      return { jc_contractor_costs: valOrNull, jc_external_costs: null };
    }
    if (dcCfg.useDirectContractorCosts && !dcCfg.useDirectPassthroughCosts) {
      return { jc_contractor_costs: valOrNull, jc_external_costs: null };
    }
    if (!dcCfg.useDirectContractorCosts && dcCfg.useDirectPassthroughCosts) {
      return { jc_contractor_costs: null, jc_external_costs: valOrNull };
    }
  }
  return { jc_contractor_costs: null, jc_external_costs: null };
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
 * and direct costs immediately. Inherits `billing_timing` and `invoice_send_day`
 * from `sourceSeriesId` (or `tenantKeyInfo` / `invoiceTimingOffset`) when unset.
 */
export async function seedBaselineTierForSplitRetainerSeries({
  supabase,
  sbCtx,
  seriesId,
  sourceSeriesId = null,
  tenantKeyInfo = null,
  parentJob = null,
  invoiceTimingOffset = "",
  effectiveFromYm,
  monthlyRevenue,
  monthlyDirectCosts,
  billingIntervalMonths = 1,
  billingTiming = "",
  invoiceSendDay = null,
  productLine = "",
  userEmail = "",
}) {
  if (!supabase || !sbCtx?.clientId || !seriesId || !/^\d{4}-\d{2}$/.test(String(effectiveFromYm || ""))) {
    return;
  }
  const status = await checkRetainerLifecycleSchemaStatus({ supabase }).catch(() => ({ rateTiersTableReady: false }));
  if (!status?.rateTiersTableReady) return;
  const interval = [1, 2, 3, 6, 12].includes(Number(billingIntervalMonths)) ? Number(billingIntervalMonths) : 1;

  let resolvedTiming = String(billingTiming || "").trim().toLowerCase();
  let resolvedDay = invoiceSendDay !== null && invoiceSendDay !== undefined ? parseInt(String(invoiceSendDay), 10) : NaN;
  const tkiExtra = tenantKeyInfo?.key_info_extra && typeof tenantKeyInfo.key_info_extra === "object"
    ? tenantKeyInfo.key_info_extra
    : {};

  if ((!resolvedTiming || !Number.isInteger(resolvedDay)) && sourceSeriesId) {
    const { data: srcTier } = await supabase
      .from("pulse_retainer_rate_tiers")
      .select("billing_timing, invoice_send_day")
      .eq("client_id", sbCtx.clientId)
      .eq("retainer_series_id", sourceSeriesId)
      .order("effective_from_ym", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!resolvedTiming && srcTier?.billing_timing) resolvedTiming = String(srcTier.billing_timing).trim().toLowerCase();
    if (!Number.isInteger(resolvedDay) && srcTier?.invoice_send_day) resolvedDay = Number(srcTier.invoice_send_day);
    if (!resolvedTiming || !Number.isInteger(resolvedDay)) {
      const { data: srcSeries } = await supabase
        .from("pulse_retainer_series")
        .select("metadata")
        .eq("client_id", sbCtx.clientId)
        .eq("id", sourceSeriesId)
        .maybeSingle();
      if (!resolvedTiming && srcSeries?.metadata?.billingTiming) resolvedTiming = String(srcSeries.metadata.billingTiming).trim().toLowerCase();
      if (!Number.isInteger(resolvedDay) && srcSeries?.metadata?.invoiceSendDay) resolvedDay = Number(srcSeries.metadata.invoiceSendDay);
    }
  }
  if (!resolvedTiming) {
    const rawPt = tkiExtra.retainerBillingTiming || tkiExtra.paymentTiming || tenantKeyInfo?.payment_timing;
    if (rawPt) resolvedTiming = String(rawPt).trim().toLowerCase();
  }
  if (!resolvedTiming || !["upfront", "in_month", "arrears"].includes(resolvedTiming)) {
    const offLow = String(invoiceTimingOffset || "").trim().toLowerCase();
    resolvedTiming = offLow === "during" ? "in_month" : offLow === "after" ? "arrears" : "upfront";
  }
  if (!Number.isInteger(resolvedDay) || resolvedDay < 1 || resolvedDay > 31) {
    const rawDay = parseInt(String(tkiExtra.retainerInvoiceDay ?? tenantKeyInfo?.retainer_invoice_day ?? ""), 10);
    resolvedDay = Number.isInteger(rawDay) && rawDay >= 1 && rawDay <= 31 ? rawDay : 28;
  }
  const safeDay = Math.min(31, Math.max(1, resolvedDay));
  const roundedDc = Math.round((Number(monthlyDirectCosts) || 0) * 100) / 100;
  const dcCfgTier = resolveDirectCostsSettings(tenantKeyInfo || {});
  const dcV2Status = dcCfgTier.wave10Active
    ? await checkDirectCostsV2SchemaStatus({ supabase }).catch(() => ({ retainerTiersReady: false }))
    : { retainerTiersReady: false };
  const tierSplit =
    dcCfgTier.wave10Active && dcV2Status?.retainerTiersReady
      ? buildChildDirectCostColumnsFromSplit({ tenantKeyInfo, parentJob, dirCostVal: roundedDc })
      : null;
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
        monthly_direct_costs: roundedDc,
        ...(tierSplit
          ? {
              monthly_contractor_costs: tierSplit.jc_contractor_costs ?? 0,
              monthly_passthrough_costs: tierSplit.jc_external_costs ?? 0,
            }
          : {}),
        billing_interval_months: interval,
        billing_timing: resolvedTiming,
        invoice_send_day: safeDay,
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
