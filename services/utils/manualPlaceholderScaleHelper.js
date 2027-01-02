/**
 * Proportional scaling helper for manual placeholder invoices in
 * `revenue_mismatch` quick actions ("Match placeholders to revenue").
 *
 * Strictly server-only (`AGENTS.md` Rule 15).
 */

import { getSupabaseAdmin } from "../supabaseClient.js";
import { classifyRevenueMismatchInvoiceSlot } from "../../utils/helpers.js";
import { resolveAuthoritativeJobAnchor } from "../relationalJobsService.js";
import {
  isDirectRelationalWriteEnabled,
  resolveDirectWriteContext_,
} from "../relationalWorkspaceCore.js";
import { executePureJobMutationDirect_ } from "../relationalJobWriteEngine.js";
import { buildCompatRawCellsForInvoice } from "../domain/jobItemsDomainService.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/utils/manualPlaceholderScaleHelper.js must never run in browser code."
  );
}

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function round2_(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function toPence_(n) {
  return Math.round((Number(n) || 0) * 100);
}

/**
 * Proportionally apportions `targetTotal` across non-negative `amounts` using
 * exact BigInt largest-remainder penny distribution so the output sums
 * identically to `round2_(targetTotal)` and satisfies `0 <= out[i] <= amounts[i]`
 * whenever `0 <= targetTotal <= sum(amounts)`.
 *
 * @param {number[]} amounts
 * @param {number} targetTotal
 * @returns {number[]}
 */
export function apportionAmountProportionally(amounts, targetTotal) {
  const src = Array.isArray(amounts) ? amounts : [];
  if (src.length === 0) return [];

  const amtPenceList = src.map((v) => Math.max(0, toPence_(v)));
  const totalPence = amtPenceList.reduce((acc, p) => acc + BigInt(p), 0n);
  const clampedTargetPence = BigInt(Math.max(0, toPence_(targetTotal)));

  if (totalPence <= 0n || clampedTargetPence <= 0n) {
    return src.map(() => 0);
  }

  const rows = amtPenceList.map((p, index) => {
    const num = clampedTargetPence * BigInt(p);
    const floorPence = num / totalPence;
    const remainder = num % totalPence;
    return {
      index,
      amtPence: BigInt(p),
      floorPence,
      remainder,
    };
  });

  const sumFloor = rows.reduce((acc, r) => acc + r.floorPence, 0n);
  let remaining = clampedTargetPence - sumFloor;

  if (remaining > 0n) {
    const ranked = [...rows].sort((a, b) => {
      if (b.remainder !== a.remainder) return b.remainder > a.remainder ? 1 : -1;
      if (b.amtPence !== a.amtPence) return b.amtPence > a.amtPence ? 1 : -1;
      return a.index - b.index;
    });
    for (let i = 0; i < ranked.length && remaining > 0n; i++) {
      // Never exceed an item's original amount when scaling down
      if (clampedTargetPence <= totalPence && ranked[i].floorPence >= ranked[i].amtPence) {
        continue;
      }
      ranked[i].floorPence += 1n;
      remaining -= 1n;
    }
  }

  return rows.map((r) => Number(r.floorPence) / 100);
}

/**
 * Pure calculator for `computeQuickProactiveJobAdjustment_` when
 * `mode === "match_placeholders_to_revenue"`.
 */
export function computeMatchPlaceholdersAdjustment_({
  currentFeeRevenue = 0,
  currentRechargedExpenses = 0,
  liveActualTotalInvoiced = 0,
  liveActualFeeInvoiced = 0,
  liveActualRechargedInvoiced = 0,
  liveManualPlaceholderCount = 0,
  liveManualPlaceholderTotal = 0,
  liveManualPlaceholderRecharged = 0,
} = {}) {
  const billableBudget = round2_(currentFeeRevenue + currentRechargedExpenses);
  const actualTotal = round2_(liveActualTotalInvoiced);
  const actualRech = round2_(liveActualRechargedInvoiced);
  const manualCount = Number(liveManualPlaceholderCount) || 0;
  const manualTotal = round2_(liveManualPlaceholderTotal);
  const manualRech = round2_(liveManualPlaceholderRecharged);
  const targetPlaceholderTotal = round2_(billableBudget - actualTotal);

  if (manualCount <= 0 || manualTotal <= 0.01) {
    return { valid: false, error: "No manual placeholder invoices found to adjust." };
  }
  if (targetPlaceholderTotal <= 0.01) {
    return {
      valid: false,
      error: "Actual invoices already meet or exceed the job revenue budget. Remove placeholders instead.",
    };
  }
  if (manualTotal <= targetPlaceholderTotal + 0.01) {
    return {
      valid: false,
      error: "Manual placeholders do not exceed the remaining job revenue budget.",
    };
  }

  let nextManualRech = 0;
  if (manualRech > 0.005) {
    const targetRechGap = Math.max(0, round2_(currentRechargedExpenses - actualRech));
    nextManualRech = round2_(Math.min(manualRech, targetRechGap, targetPlaceholderTotal));
  }

  const nextTotalInvoiced = round2_(actualTotal + targetPlaceholderTotal);
  const nextRechInvoiced = round2_(actualRech + nextManualRech);
  const nextFeeInvoiced = round2_(nextTotalInvoiced - nextRechInvoiced);
  const billableDiff = Math.abs(round2_(nextTotalInvoiced - billableBudget));
  const rechargedDiff = Math.abs(round2_(nextRechInvoiced - round2_(currentRechargedExpenses)));

  return {
    valid: true,
    updates: /** @type {{ feeRevenue?: number, rechargedExpenses?: number, directCosts?: number }} */ ({}),
    scaleManualPlaceholders: true,
    billableBudget,
    totalInvoiced: nextTotalInvoiced,
    feeInvoiced: nextFeeInvoiced,
    rechargedInvoiced: nextRechInvoiced,
    manualPlaceholderCount: manualCount,
    manualPlaceholderTotal: targetPlaceholderTotal,
    manualPlaceholderFee: round2_(targetPlaceholderTotal - nextManualRech),
    manualPlaceholderRecharged: nextManualRech,
    actualTotalInvoiced: actualTotal,
    actualFeeInvoiced: round2_(liveActualFeeInvoiced),
    actualRechargedInvoiced: actualRech,
    resolved: billableDiff <= 1.0 && rechargedDiff <= 1.0,
    diff: billableDiff,
  };
}

/**
 * Computes exact per-invoice mutations to proportionally scale positive manual
 * placeholder invoices so that `actuals + manual placeholders === billableBudget`.
 * Auto placeholders (`PLACE-INV-...`) are queued for clean removal.
 */
export function planManualPlaceholderProportionalScaling({
  invoices = [],
  billableBudget = 0,
  rechargedExpenses = 0,
  tabName = "Confirmed",
} = {}) {
  const isConfTab = String(tabName || "Confirmed").trim().toLowerCase() !== "pipeline";
  const budget = round2_(billableBudget);
  const rechBudget = isConfTab ? round2_(rechargedExpenses) : 0;

  const autoPlaceholderIndices = [];
  const positiveManualEntries = [];
  const nonPositiveManualEntries = [];
  let actualTotal = 0;
  let actualRecharged = 0;

  for (let idx = 0; idx < (invoices || []).length; idx++) {
    const inv = invoices[idx];
    const amt = Number(inv?.amount) || 0;
    const rech = isConfTab ? (Number(inv?.of_which_recharged) || 0) : 0;
    const ref = String(inv?.invoice_ref ?? "").trim();
    const sent = String(inv?.send_date ?? "").trim();
    const status = String(inv?.status ?? "").trim();

    if (!ref && Math.abs(amt) < 0.005 && Math.abs(rech) < 0.005 && !sent && !status) {
      continue;
    }

    const cls = classifyRevenueMismatchInvoiceSlot(ref, status);
    if (cls.isAutoPlaceholder) {
      autoPlaceholderIndices.push(idx);
    } else if (cls.isManualPlaceholder) {
      if (amt > 0.004) {
        positiveManualEntries.push({ idx, inv, amt, rech });
      } else {
        nonPositiveManualEntries.push({ idx, inv, amt, rech });
      }
    } else {
      actualTotal += amt;
      actualRecharged += rech;
    }
  }

  actualTotal = round2_(actualTotal);
  actualRecharged = round2_(actualRecharged);

  const positiveManualTotal = round2_(positiveManualEntries.reduce((s, e) => s + e.amt, 0));
  const nonPositiveManualTotal = round2_(nonPositiveManualEntries.reduce((s, e) => s + e.amt, 0));
  const targetPositiveManualTotal = round2_(budget - actualTotal - nonPositiveManualTotal);

  if (positiveManualEntries.length === 0 || positiveManualTotal <= 0.005) {
    return { valid: false, error: "No manual placeholder invoices found to adjust." };
  }
  if (targetPositiveManualTotal <= 0.005) {
    return {
      valid: false,
      error: "Actual invoices already meet or exceed the job revenue budget. Remove placeholders instead.",
    };
  }
  if (positiveManualTotal <= targetPositiveManualTotal + 0.01) {
    return {
      valid: false,
      error: "Manual placeholders do not exceed the remaining job revenue budget.",
    };
  }

  const scaledAmounts = apportionAmountProportionally(
    positiveManualEntries.map((e) => e.amt),
    targetPositiveManualTotal
  );

  const posManualRechTotal = round2_(
    positiveManualEntries.reduce((s, e) => s + Math.max(0, e.rech), 0)
  );
  const nonPosManualRechTotal = round2_(
    nonPositiveManualEntries.reduce((s, e) => s + e.rech, 0)
  );
  const targetPosManualRech = isConfTab
    ? Math.max(0, round2_(rechBudget - actualRecharged - nonPosManualRechTotal))
    : 0;

  /** @type {number[]} */
  let scaledRecharged;
  if (!isConfTab || posManualRechTotal <= 0.005 || targetPosManualRech <= 0.005) {
    scaledRecharged = positiveManualEntries.map(() => 0);
  } else if (posManualRechTotal > targetPosManualRech + 0.005) {
    const rawScaledRech = apportionAmountProportionally(
      positiveManualEntries.map((e) => Math.max(0, e.rech)),
      targetPosManualRech
    );
    scaledRecharged = rawScaledRech.map((r, i) => round2_(Math.min(r, scaledAmounts[i])));
  } else {
    scaledRecharged = positiveManualEntries.map((e, i) =>
      round2_(Math.min(Math.max(0, e.rech), scaledAmounts[i]))
    );
  }

  const updates = positiveManualEntries.map((entry, i) => {
    const newAmount = scaledAmounts[i];
    const newRecharged = isConfTab ? scaledRecharged[i] : 0;
    const rechargedChanged = isConfTab && Math.abs(newRecharged - entry.rech) >= 0.005;
    return {
      index: entry.idx,
      id: entry.inv?.id || null,
      oldAmount: round2_(entry.amt),
      newAmount,
      oldRecharged: round2_(entry.rech),
      newRecharged,
      rechargedChanged,
    };
  });

  const manualPlaceholderCount =
    positiveManualEntries.length +
    nonPositiveManualEntries.filter(
      (e) => Math.abs(e.amt) > 0.004 || Math.abs(e.rech) > 0.004
    ).length;
  const manualPlaceholderTotal = round2_(
    updates.reduce((s, u) => s + u.newAmount, 0) + nonPositiveManualTotal
  );
  const manualPlaceholderRecharged = round2_(
    updates.reduce((s, u) => s + u.newRecharged, 0) + nonPosManualRechTotal
  );
  const manualPlaceholderFee = round2_(manualPlaceholderTotal - manualPlaceholderRecharged);
  const totalInvoiced = round2_(actualTotal + manualPlaceholderTotal);
  const rechargedInvoiced = round2_(actualRecharged + manualPlaceholderRecharged);
  const feeInvoiced = round2_(totalInvoiced - rechargedInvoiced);
  const actualFeeInvoiced = round2_(actualTotal - actualRecharged);
  const billableDiff = Math.abs(round2_(totalInvoiced - budget));
  const rechargedDiff = Math.abs(round2_(rechargedInvoiced - rechBudget));

  return {
    valid: true,
    updates,
    autoPlaceholderIndices,
    scaledCount: updates.length,
    removedAutoCount: autoPlaceholderIndices.length,
    billableBudget: budget,
    totalInvoiced,
    feeInvoiced,
    rechargedInvoiced,
    manualPlaceholderCount,
    manualPlaceholderTotal,
    manualPlaceholderFee,
    manualPlaceholderRecharged,
    actualTotalInvoiced: actualTotal,
    actualFeeInvoiced,
    actualRechargedInvoiced: actualRecharged,
    diff: billableDiff,
    resolved: billableDiff <= 1.0 && rechargedDiff <= 1.0,
  };
}

function cloneSafeMap_(obj) {
  /** @type {Record<string, any>} */
  const out = {};
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Strips amount (and optionally recharged) formula overrides from an invoice
 * entity so `syncAndEvaluatePureJobFormulas_` does not overwrite newly scaled
 * static values. Preserves all `fg:*` formatting keys and cell notes.
 */
export function clearInvoiceAmountFormulas_(inv, { clearRecharged = false } = {}) {
  if (!inv || typeof inv !== "object") return inv;

  if (inv.field_formulas && typeof inv.field_formulas === "object" && !Array.isArray(inv.field_formulas)) {
    const nextFf = cloneSafeMap_(inv.field_formulas);
    delete nextFf.amount;
    if (clearRecharged) delete nextFf.of_which_recharged;
    inv.field_formulas = nextFf;
  }

  if (inv.custom_formulas && typeof inv.custom_formulas === "object" && !Array.isArray(inv.custom_formulas)) {
    const nextCf = cloneSafeMap_(inv.custom_formulas);
    for (const fk of Object.keys(nextCf)) {
      if (fk.startsWith("fg:")) continue;
      if (fk === "0" || fk.endsWith(":0")) {
        delete nextCf[fk];
      } else if (clearRecharged && (fk === "5" || fk.endsWith(":5"))) {
        delete nextCf[fk];
      }
    }
    inv.custom_formulas = nextCf;
  }

  if (inv.semantic_formulas && typeof inv.semantic_formulas === "object" && !Array.isArray(inv.semantic_formulas)) {
    const nextSf = cloneSafeMap_(inv.semantic_formulas);
    delete nextSf.amount;
    if (clearRecharged) delete nextSf.of_which_recharged;
    if (nextSf._exact && typeof nextSf._exact === "object" && !Array.isArray(nextSf._exact)) {
      const nextExact = cloneSafeMap_(nextSf._exact);
      delete nextExact.amount;
      if (clearRecharged) delete nextExact.of_which_recharged;
      if (Object.keys(nextExact).length > 0) nextSf._exact = nextExact;
      else delete nextSf._exact;
    }
    inv.semantic_formulas = nextSf;
  }

  return inv;
}

async function resolveJobForScaling_({ sbCtx, supabase, tabName, jobUuid, rowNum }) {
  const tabType = tabName === "Pipeline" ? "pipeline" : "confirmed";
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const cleanUuid = String(jobUuid || "").trim();

  if (cleanUuid && UUID_RE.test(cleanUuid)) {
    const anchor = await resolveAuthoritativeJobAnchor({
      spreadsheetId: sbCtx.clientSheetId || "",
      clientName: sbCtx.clientName,
      jobUuid: cleanUuid,
      expectedTabName: tabName,
      fallbackRowNum: rowNum,
    });
    const lookupId = anchor?.resolved && anchor.jobUuid ? anchor.jobUuid : cleanUuid;
    const { data } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("id", lookupId)
      .eq("client_id", sbCtx.clientId)
      .maybeSingle();
    if (data?.id) return data;
  }

  const parsedRow = parseInt(rowNum, 10);
  if (Number.isInteger(parsedRow) && parsedRow >= 2) {
    const { data: candidates } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", tabType)
      .lte("sheet_row_num", parsedRow)
      .order("sheet_row_num", { ascending: false })
      .limit(1);
    const cand = candidates?.[0];
    if (cand && parsedRow <= cand.sheet_row_num + Math.max(0, cand.sheet_child_row_count || 0)) {
      return cand;
    }
  }
  return null;
}

/**
 * Proportionally reduces manual placeholder invoices on a non-retainer job so
 * `actuals + manual placeholders === billableBudget`, removes stale auto
 * placeholders, syncs Supabase + live Google Sheet Bridge, and commits the
 * projection.
 */
export async function scaleManualPlaceholderInvoicesDirect({
  clientId = "",
  clientSheetId = "",
  masterSheetId = "",
  clientName = "",
  tabName = "Confirmed",
  jobUuid = null,
  rowNum = null,
}) {
  const sbCtx = await resolveDirectWriteContext_({
    clientId,
    spreadsheetId: clientSheetId,
    clientName,
  });
  if (!isDirectRelationalWriteEnabled(sbCtx, "jobs")) return { handled: false };
  if (masterSheetId && !sbCtx.masterSheetId) sbCtx.masterSheetId = masterSheetId;

  const supabase = getSupabaseAdmin();
  const job = await resolveJobForScaling_({
    sbCtx,
    supabase,
    tabName,
    jobUuid,
    rowNum,
  });
  if (!job?.id) return { handled: false };

  const isRetainerJob = Boolean(
    job.retainer_series_id || String(job.job_type || "").toLowerCase().includes("retainer")
  );
  if (isRetainerJob) {
    return {
      handled: true,
      success: false,
      statusCode: 400,
      error: "Quick placeholder scaling is not supported for retainers.",
    };
  }

  const isConfTab = String(tabName || "Confirmed").trim().toLowerCase() !== "pipeline";
  const rawRev = Number(job.revenue) || 0;
  const currentFeeRevenue = round2_(
    job.is_job_costing && rawRev === 0 && Number(job.jc_job_revenue)
      ? Number(job.jc_job_revenue)
      : rawRev
  );
  const currentRechargedExpenses = isConfTab ? round2_(Number(job.recharged_expenses) || 0) : 0;
  const billableBudget = round2_(currentFeeRevenue + currentRechargedExpenses);

  // IMPORTANT: pass normalizeKind: null so jobItemsDomainService does not treat
  // MANUAL-INV-* refs as auto placeholders and clobber proportionally scaled amounts.
  // repackSlots: true still compacts slots via sortPackableSlots3Tier_ in the bridge sync.
  const reconcRes = await executePureJobMutationDirect_({
    sbCtx,
    supabase,
    tabName,
    job,
    normalizeKind: null,
    repackSlots: true,
    mutateEntitiesFn: async ({ invoices }) => {
      const plan = planManualPlaceholderProportionalScaling({
        invoices,
        billableBudget,
        rechargedExpenses: currentRechargedExpenses,
        tabName,
      });
      if (!plan.valid) {
        return {
          shortCircuitResult: {
            handled: true,
            success: false,
            statusCode: 400,
            error: plan.error,
          },
        };
      }

      for (const upd of plan.updates) {
        const inv = invoices[upd.index];
        if (!inv) continue;
        inv.amount = upd.newAmount;
        if (isConfTab && upd.rechargedChanged) {
          inv.of_which_recharged = upd.newRecharged;
        }
        clearInvoiceAmountFormulas_(inv, { clearRecharged: upd.rechargedChanged });
        inv.raw_cells = buildCompatRawCellsForInvoice(inv, isConfTab);
      }

      let notesChanged = false;
      const autoIdxDesc = [...plan.autoPlaceholderIndices].sort((a, b) => b - a);
      for (const idx of autoIdxDesc) {
        const inv = invoices[idx];
        const hadNotes =
          (inv?.cell_notes && Object.values(inv.cell_notes).some((v) => String(v || "").trim() !== "")) ||
          (inv?.field_notes && Object.values(inv.field_notes).some((v) => String(v || "").trim() !== ""));
        if (hadNotes) notesChanged = true;
        invoices.splice(idx, 1);
      }

      return {
        notesChanged,
        metrics: {
          scaledCount: plan.scaledCount,
          removedAutoCount: plan.removedAutoCount,
          billableBudget: plan.billableBudget,
          totalInvoiced: plan.totalInvoiced,
          feeInvoiced: plan.feeInvoiced,
          rechargedInvoiced: plan.rechargedInvoiced,
          manualPlaceholderCount: plan.manualPlaceholderCount,
          manualPlaceholderTotal: plan.manualPlaceholderTotal,
          manualPlaceholderFee: plan.manualPlaceholderFee,
          manualPlaceholderRecharged: plan.manualPlaceholderRecharged,
          actualTotalInvoiced: plan.actualTotalInvoiced,
          actualFeeInvoiced: plan.actualFeeInvoiced,
          actualRechargedInvoiced: plan.actualRechargedInvoiced,
          diff: plan.diff,
          resolved: plan.resolved,
        },
      };
    },
  });

  if (!reconcRes?.handled) return { handled: false };
  if (reconcRes.success === false) return reconcRes;

  const metrics = reconcRes.mutRes?.metrics || {};
  return {
    handled: true,
    success: true,
    jobUuid: reconcRes.job?.id || job.id,
    ...metrics,
  };
}
