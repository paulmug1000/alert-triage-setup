/**
 * ============================================================================
 * SHEET BRIDGE RETAINER INBOUND GUARD
 * ============================================================================
 * Detects, quarantines/reverts, logs, and alerts direct Google Sheet edits
 * on fixed-schedule retainer child invoice rows (`Confirmed` tab, row_offset >= 1).
 * Extracted from `services/clientSheetBridgeService.js` to keep module size
 * well under the 5000-line ceiling.
 * ============================================================================
 */

import { fetchAllPagedRows } from "../supabaseClient.js";
import {
  analyzeRetainerInvoiceMixedLines_,
  buildAccountingInvoiceLineItemsIndex_,
  lookupAccountingInvoiceLineItems_,
} from "../proactiveEntityChecks.js";
import {
  computeInclusiveRetainerMonths,
  isNoEndDateSentinel,
  isPlaceholderInvoice,
  parseSheetDate,
} from "../../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/sheetBridge/retainerInboundGuard.js must never run in browser code.");
}

const BRIDGE_INV_SLOTS = [
  { slotIndex: 0, amountCol: 41, refCol: 42, sendCol: 43, daysCol: 44, statusCol: 45, rechCol: 46 },
  { slotIndex: 1, amountCol: 48, refCol: 49, sendCol: 50, daysCol: 51, statusCol: 52, rechCol: 53 },
  { slotIndex: 2, amountCol: 55, refCol: 56, sendCol: 57, daysCol: 58, statusCol: 59, rechCol: 60 },
];

function parseBridgeMoney_(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const s = String(v ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!s) return 0;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}

function getBridgeSlotForCol_(col0) {
  return BRIDGE_INV_SLOTS.find((s) => col0 >= s.amountCol && col0 <= s.rechCol + 1) || null;
}

/**
 * Pure helper inspecting inbound Google Sheet edits on the `Confirmed` tab
 * for fixed-schedule retainer child rows (`rowOffset >= 1`).
 */
export function inspectInboundRetainerInvoiceEdits_({
  confirmedMergeResult = null,
  confirmedJobs = [],
  invoicesByJobId = new Map(),
  retainerSeriesById = new Map(),
  accountingInvoices = [],
  bridgeLayoutByRow = new Map(),
  openMissingInvRefs = new Set(),
} = {}) {
  const changes = confirmedMergeResult?.merge?.inboundCellChanges;
  if (!Array.isArray(changes) || changes.length === 0) return [];

  const lineItemsIndex = buildAccountingInvoiceLineItemsIndex_({ accountingInvoices });
  const invsByRow = new Map();
  const jobByRow = new Map();

  for (const job of confirmedJobs || []) {
    const jt = String(job?.job_type || "").toLowerCase();
    const isFixedRet = jt.includes("retainer") && !/\bvariable\b/i.test(jt);
    if (!isFixedRet) continue;
    const baseRow = Number(job.sheet_row_num || 0);
    const childCount = Math.max(0, Number(job.sheet_child_row_count || 0));
    const jobInvs = invoicesByJobId instanceof Map ? (invoicesByJobId.get(job.id) || []) : [];
    for (const inv of jobInvs) {
      const off = Number(inv.row_offset || 0);
      if (off < 1) continue;
      const r1 = baseRow >= 2 ? baseRow + off : 0;
      if (r1 >= 2) {
        if (!invsByRow.has(r1)) invsByRow.set(r1, []);
        invsByRow.get(r1).push(inv);
        jobByRow.set(r1, { job, rowOffset: off });
      }
    }
    if (baseRow >= 2 && childCount >= 1) {
      for (let off = 1; off <= childCount; off++) {
        const r1 = baseRow + off;
        if (!jobByRow.has(r1)) jobByRow.set(r1, { job, rowOffset: off });
      }
    }
  }

  for (const [r1, meta] of (bridgeLayoutByRow instanceof Map ? bridgeLayoutByRow.entries() : [])) {
    if (!jobByRow.has(r1) && meta?.job && Number(meta.rowOffset) >= 1) {
      jobByRow.set(r1, { job: meta.job, rowOffset: Number(meta.rowOffset) });
    }
  }

  const sheetValues = Array.isArray(confirmedMergeResult?.merge?.mergedValues)
    ? confirmedMergeResult.merge.mergedValues
    : (Array.isArray(confirmedMergeResult?.sheetTab?.values) ? confirmedMergeResult.sheetTab.values : []);

  const missingRefsLower = new Set(
    Array.from(openMissingInvRefs || []).map((r) => String(r || "").trim().toLowerCase()).filter(Boolean)
  );

  const findings = [];
  const seenKeys = new Set();

  const grouped = new Map();
  for (const chg of changes) {
    const slot = getBridgeSlotForCol_(Number(chg?.col0));
    if (!slot) continue;
    const r1 = Number(chg.row0) + 1;
    const owner = jobByRow.get(r1);
    if (!owner) continue;
    const gKey = `${r1}|${slot.slotIndex}`;
    if (!grouped.has(gKey)) grouped.set(gKey, { r1, row0: Number(chg.row0), slot, owner, changes: [] });
    grouped.get(gKey).changes.push(chg);
  }

  for (const g of grouped.values()) {
    const { r1, row0, slot, owner, changes: slotChanges } = g;
    const { job, rowOffset } = owner;
    const rowVals = Array.isArray(sheetValues[row0]) ? sheetValues[row0] : [];
    const existingInvs = invsByRow.get(r1) || [];
    const prevInv = existingInvs.find((i) => Number(i.slot_index) === slot.slotIndex) || null;

    const amtChg = slotChanges.find((c) => Number(c.col0) === slot.amountCol) || null;
    const refChg = slotChanges.find((c) => Number(c.col0) === slot.refCol) || null;
    const sendChg = slotChanges.find((c) => Number(c.col0) === slot.sendCol) || null;

    const newAmountRaw = amtChg ? amtChg.to : (rowVals[slot.amountCol] ?? prevInv?.amount ?? "");
    const newRechRaw = rowVals[slot.rechCol] ?? prevInv?.of_which_recharged ?? 0;
    const newAmount = Math.round((parseBridgeMoney_(newAmountRaw) - parseBridgeMoney_(newRechRaw)) * 100) / 100;
    const newRef = String((refChg ? refChg.to : (rowVals[slot.refCol] ?? prevInv?.invoice_ref ?? "")) || "").trim();
    const oldRef = String((refChg ? refChg.from : (prevInv?.invoice_ref ?? "")) || "").trim();
    const feeBudget = Math.round(parseBridgeMoney_(job.revenue) * 100) / 100;
    const series = job.retainer_series_id && retainerSeriesById instanceof Map
      ? retainerSeriesById.get(job.retainer_series_id)
      : null;
    const seriesInterval = Math.max(1, Number(series?.billing_interval_months || 1));

    const startDate = job.start_date ? parseSheetDate(job.start_date) : null;
    const endDate = job.end_date && !isNoEndDateSentinel(job.end_date) && !job.no_end_date ? parseSheetDate(job.end_date) : null;
    const contractMonths =
      startDate && endDate && endDate.getFullYear() < 2035
        ? Math.max(1, computeInclusiveRetainerMonths(startDate, endDate))
        : null;

    const rawLineItems = lookupAccountingInvoiceLineItems_(
      { invoiceRef: newRef, accountingInvoiceId: prevInv?.accounting_invoice_id || null },
      job.customer_name,
      lineItemsIndex
    );
    const mixedAnalysis = rawLineItems && feeBudget > 0 ? analyzeRetainerInvoiceMixedLines_(rawLineItems, feeBudget) : null;

    let editKind = "";
    let oldVal = "";
    let newVal = "";
    let message = "";

    const isNewRealRef = Boolean(newRef && !isPlaceholderInvoice(newRef, rowVals[slot.statusCol] || prevInv?.status || ""));
    const wasOldRealRef = Boolean(oldRef && !isPlaceholderInvoice(oldRef, prevInv?.status || ""));
    const causesOverflow =
      contractMonths !== null &&
      feeBudget > 0 &&
      Math.max(1, Math.round(newAmount / feeBudget)) > 1 &&
      Math.max(1, Math.round(newAmount / feeBudget)) + Math.max(0, Number(job.sheet_child_row_count || 1) - 1) > contractMonths;

    if (
      (amtChg || refChg) &&
      feeBudget > 0 &&
      newAmount > feeBudget + 1.0 &&
      (mixedAnalysis?.isMixedRetainerInvoice || seriesInterval <= 1 || causesOverflow)
    ) {
      editKind = "mixed_or_overbilled_invoice";
      oldVal = String(amtChg?.from ?? prevInv?.amount ?? "");
      newVal = String(newAmountRaw ?? "");
      const pCode = job.project_code ? ` [${job.project_code}]` : "";
      message = mixedAnalysis?.isMixedRetainerInvoice
        ? `${job.customer_name} | ${job.job_name}${pCode}: invoice ${newRef || "(blank)"} (£${newAmount.toFixed(2)}) was edited directly in the Google Sheet on a retainer billing row and contains mixed lines (£${mixedAnalysis.retainerTotal.toFixed(2)} retainer + £${mixedAnalysis.extraTotal.toFixed(2)} extra).`
        : `${job.customer_name} | ${job.job_name}${pCode}: invoice ${newRef || "(blank)"} (£${newAmount.toFixed(2)}) was edited directly in the Google Sheet on a retainer billing row, exceeding the expected monthly fee (£${feeBudget.toFixed(2)}).`;
    } else if (refChg && isNewRealRef && missingRefsLower.has(newRef.toLowerCase()) && feeBudget > 0 && newAmount > feeBudget + 1.0) {
      editKind = "unmatched_invoice_attached";
      oldVal = oldRef;
      newVal = newRef;
      const pCode = job.project_code ? ` [${job.project_code}]` : "";
      message = `${job.customer_name} | ${job.job_name}${pCode}: unmatched invoice ${newRef} (£${newAmount.toFixed(2)}) was entered directly in the Google Sheet on a retainer billing row above the monthly fee (£${feeBudget.toFixed(2)}).`;
    } else if (refChg && wasOldRealRef && newRef && oldRef.toLowerCase() !== newRef.toLowerCase() && isNewRealRef) {
      editKind = "invoice_overwritten_or_shifted";
      oldVal = oldRef;
      newVal = newRef;
      const pCode = job.project_code ? ` [${job.project_code}]` : "";
      message = `${job.customer_name} | ${job.job_name}${pCode}: retainer billing row invoice reference was changed directly in the Google Sheet from ${oldRef} to ${newRef}.`;
    } else if (sendChg) {
      const oldDt = parseSheetDate(sendChg.from);
      const newDt = parseSheetDate(sendChg.to);
      if (oldDt && newDt && Math.abs(Math.round((newDt.getTime() - oldDt.getTime()) / 86400000)) >= 25) {
        const diffDays = Math.round((newDt.getTime() - oldDt.getTime()) / 86400000);
        editKind = "invoice_overwritten_or_shifted";
        oldVal = String(sendChg.from || "");
        newVal = String(sendChg.to || "");
        const pCode = job.project_code ? ` [${job.project_code}]` : "";
        message = `${job.customer_name} | ${job.job_name}${pCode}: invoice ${newRef || "(blank)"} send date was shifted by ${diffDays} days directly in the Google Sheet (${oldVal} to ${newVal}).`;
      }
    }

    if (!editKind) continue;
    const dedupeKey = `${job.id}|${newRef.toLowerCase()}|${rowOffset}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    findings.push({
      jobId: job.id,
      customerName: job.customer_name || "",
      jobName: job.job_name || "",
      projectCode: job.project_code || "",
      rowOffset,
      sheetRow: r1,
      invRef: newRef,
      oldVal,
      newVal,
      editKind,
      feeBudget,
      newAmount,
      causesOverflow,
      shouldQuarantineRevert: Boolean(
        editKind === "mixed_or_overbilled_invoice" &&
        amtChg &&
        (mixedAnalysis?.isMixedRetainerInvoice || causesOverflow)
      ),
      blockedAmountCell: amtChg
        ? { row0: Number(amtChg.row0), col0: Number(amtChg.col0), from: amtChg.from, to: amtChg.to }
        : null,
      mixedRetainerSplit: mixedAnalysis?.isMixedRetainerInvoice ? mixedAnalysis : null,
      message,
    });
  }

  return findings;
}

export function applyRetainerInboundQuarantineToMerge_(confMr, findings = []) {
  const merge = confMr?.merge;
  if (!merge || !Array.isArray(findings) || findings.length === 0) {
    return { revertedCount: 0, revertedFindings: [] };
  }
  const revertedFindings = [];
  const revertedCoords = new Set();

  for (const f of findings) {
    if (!f?.shouldQuarantineRevert || !f?.blockedAmountCell) continue;
    const row0 = Number(f.blockedAmountCell.row0);
    const col0 = Number(f.blockedAmountCell.col0);
    if (!Number.isInteger(row0) || row0 < 0 || !Number.isInteger(col0) || col0 < 0) continue;
    const coordKey = `${row0}:${col0}`;
    if (revertedCoords.has(coordKey)) continue;
    revertedCoords.add(coordKey);

    const fromVal = f.blockedAmountCell.from;
    const toVal = f.blockedAmountCell.to;

    if (Array.isArray(merge.mergedValues)) {
      if (!Array.isArray(merge.mergedValues[row0])) merge.mergedValues[row0] = [];
      merge.mergedValues[row0][col0] = fromVal;
    }
    if (Array.isArray(merge.nextBaselineValues)) {
      if (!Array.isArray(merge.nextBaselineValues[row0])) merge.nextBaselineValues[row0] = [];
      merge.nextBaselineValues[row0][col0] = fromVal;
    }
    const supaForm = confMr?.supaRec?.formulas_grid?.[row0]?.[col0];
    if (Array.isArray(merge.mergedFormulas) && supaForm !== undefined) {
      if (!Array.isArray(merge.mergedFormulas[row0])) merge.mergedFormulas[row0] = [];
      merge.mergedFormulas[row0][col0] = supaForm;
    }

    if (Array.isArray(merge.inboundCellChanges)) {
      merge.inboundCellChanges = merge.inboundCellChanges.filter(
        (c) => !(Number(c?.row0) === row0 && Number(c?.col0) === col0)
      );
    }
    if (!Array.isArray(merge.outboundCellChanges)) merge.outboundCellChanges = [];
    const hasExistingOut = merge.outboundCellChanges.some(
      (c) => Number(c?.row0) === row0 && Number(c?.col0) === col0
    );
    if (!hasExistingOut) {
      merge.outboundCellChanges.push({
        tabName: "Confirmed",
        row0,
        col0,
        from: toVal,
        to: fromVal,
        direction: "out",
        reason: "retainer_guard_revert",
      });
    }
    if (!Array.isArray(merge.revertedOutboundOnlyEdits)) merge.revertedOutboundOnlyEdits = [];
    merge.revertedOutboundOnlyEdits.push({
      tabName: "Confirmed",
      row0,
      col0,
      from: fromVal,
      to: toVal,
      reason: f.message,
    });
    revertedFindings.push(f);
  }

  return { revertedCount: revertedFindings.length, revertedFindings };
}

async function loadAndInspectInboundRetainerInvoiceEdits_(supabase, ctx, confMr) {
  const changes = confMr?.merge?.inboundCellChanges;
  if (!Array.isArray(changes) || changes.length === 0) return [];
  const hasInvSlotChange = changes.some((c) => Boolean(getBridgeSlotForCol_(Number(c?.col0))));
  if (!hasInvSlotChange) return [];

  const [jobsRes, invsRes, serRes, layoutRes, acctRes] = await Promise.all([
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select("id, sheet_row_num, sheet_child_row_count, customer_name, job_name, project_code, revenue, job_type, start_date, end_date, retainer_series_id")
        .eq("client_id", ctx.clientId)
        .eq("tab_type", "confirmed")
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("id, job_id, accounting_invoice_id, row_offset, slot_index, amount, invoice_ref, send_date, days_to_pay, status, of_which_recharged")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
    ),
    supabase
      .from("pulse_retainer_series")
      .select("id, billing_interval_months")
      .eq("client_id", ctx.clientId),
    fetchAllPagedRows(() =>
      supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("entity_type, entity_id, sheet_row_num, row_offset")
        .eq("client_id", ctx.clientId)
        .eq("tab_name", "Confirmed")
        .eq("entity_type", "job")
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      supabase
        .from("accounting_invoices")
        .select("id, contact_name, invoice_number, line_items")
        .eq("client_id", ctx.clientId)
        .eq("record_kind", "invoice")
        .order("id", { ascending: true })
    ),
  ]);

  const confirmedJobs = jobsRes?.data || [];
  const jobById = new Map(confirmedJobs.map((j) => [j.id, j]));
  const invoicesByJobId = new Map();
  for (const inv of invsRes?.data || []) {
    if (!invoicesByJobId.has(inv.job_id)) invoicesByJobId.set(inv.job_id, []);
    invoicesByJobId.get(inv.job_id).push(inv);
  }
  const retainerSeriesById = new Map((serRes?.data || []).map((s) => [s.id, s]));
  const bridgeLayoutByRow = new Map();
  for (const lm of layoutRes?.data || []) {
    const j = jobById.get(lm.entity_id);
    if (j && Number(lm.sheet_row_num) >= 2) {
      bridgeLayoutByRow.set(Number(lm.sheet_row_num), { job: j, rowOffset: Number(lm.row_offset || 0) });
    }
  }

  return inspectInboundRetainerInvoiceEdits_({
    confirmedMergeResult: confMr,
    confirmedJobs,
    invoicesByJobId,
    retainerSeriesById,
    accountingInvoices: acctRes?.data || [],
    bridgeLayoutByRow,
  });
}

async function persistInboundRetainerGuardAlerts_(supabase, ctx, findings = [], { reverted = false } = {}) {
  if (!Array.isArray(findings) || findings.length === 0) return 0;
  const nowIso = new Date().toISOString();
  const safeSan = (s) => String(s || "").replace(/[|\r\n]+/g, " ").trim();
  const suffix = reverted ? " (blocked and reverted to previous value)." : "";
  const logEntries = findings.map((f) => ({
    loggedAt: nowIso,
    timestampDisplay: nowIso.slice(0, 16).replace("T", " "),
    category: "Sheet Bridge",
    summary: reverted ? "Blocked direct sheet edit on retainer invoice" : "Direct sheet edit on retainer invoice",
    details: `[Sheet Bridge Retainer Guard] job=${f.jobId}|inv=${safeSan(f.invRef)}|off=${f.rowOffset}|kind=${f.editKind}|client=${safeSan(f.customerName)}|name=${safeSan(f.jobName)}|code=${safeSan(f.projectCode)}|msg=${safeSan(`${f.message}${suffix}`)}`,
  }));

  const { insertAutomationLogEntries } = await import("../nativeSyncOrchestratorService.js");
  await insertAutomationLogEntries(ctx, logEntries, { source: "sheet_bridge" }).catch(() => { });

  const { checkPulseAlertsSchemaStatus } = await import("../pulseAlertsSchemaStatus.js");
  const schema = await checkPulseAlertsSchemaStatus(supabase).catch(() => ({ alertsTableReady: false }));
  if (schema?.alertsTableReady) {
    const { deriveAlertSubjectAndCondition } = await import("../relationalAlertsIdentityService.js");
    const upsertRows = findings.map((f) => {
      const displayMsg = `${f.message}${suffix}`;
      const alertObj = {
        alertType: "sheet_bridge_retainer_edit",
        alertKey: `sheet_bridge_retainer_edit|${ctx.clientName}|${f.jobId}|${f.invRef}|off:${f.rowOffset}`,
        legacyAlertKey: `sheet_bridge_retainer_edit|${ctx.clientName}|${f.jobId}|${f.invRef}|off:${f.rowOffset}`,
        jobUuid: f.jobId,
        jobType: "Retainer",
        isRetainer: true,
        isFixedRetainerPeriod: true,
        confirmedRow: f.sheetRow,
        rowOffset: f.rowOffset,
        jobName: f.jobName,
        endClientName: f.customerName,
        projectCode: f.projectCode,
        invoiceRef: f.invRef,
        primaryInvoiceRef: f.invRef,
        revenue: f.feeBudget.toFixed(2),
        totalInvoiced: f.newAmount.toFixed(2),
        editKind: f.editKind,
        revertedByGuard: Boolean(reverted),
        ...(f.mixedRetainerSplit ? { mixedRetainerSplit: f.mixedRetainerSplit } : {}),
        heading: reverted ? "Blocked direct sheet edit on retainer invoice" : "Direct sheet edit on retainer invoice",
        detail: displayMsg,
        metadata: {
          jobUuid: f.jobId,
          jobClient: f.customerName,
          endClientName: f.customerName,
          jobName: f.jobName,
          projectCode: f.projectCode,
          confirmedRow: f.sheetRow,
          rowOffset: f.rowOffset,
          invoiceRef: f.invRef,
          primaryInvoiceRef: f.invRef,
          revenue: f.feeBudget.toFixed(2),
          totalInvoiced: f.newAmount.toFixed(2),
          editKind: f.editKind,
          revertedByGuard: Boolean(reverted),
          ...(f.mixedRetainerSplit ? { mixedRetainerSplit: f.mixedRetainerSplit } : {}),
          jobType: "Retainer",
          isRetainer: true,
          isFixedRetainerPeriod: true,
        },
      };
      const derived = deriveAlertSubjectAndCondition(alertObj, {
        clientId: ctx.clientId,
        clientName: ctx.clientName,
      });
      return {
        client_id: derived.clientId,
        client_name: derived.clientName,
        category: derived.category,
        alert_type: derived.alertType,
        subject_key: derived.subjectKey,
        condition_hash: derived.conditionHash,
        legacy_fingerprint_hash: derived.legacyFingerprintHash || "",
        legacy_alert_key: derived.legacyAlertKey || "",
        status: "active",
        alert_summary: displayMsg.slice(0, 1000),
        job_id: f.jobId || null,
        payload: { ...alertObj, detectedAt: nowIso },
        history: [{ at: nowIso, event: "created", status: "active", source: "sheet_bridge_retainer_guard" }],
        first_seen_at: nowIso,
        last_seen_at: nowIso,
        last_rechecked_at: nowIso,
      };
    });
    const { error: upErr } = await supabase
      .from("pulse_alerts")
      .upsert(upsertRows, { onConflict: "client_id,alert_type,subject_key" });
    if (upErr) {
      console.warn(`[clientSheetBridge] pulse_alerts upsert skipped for ${ctx.clientName}:`, upErr.message);
    }
  }
  return findings.length;
}

export async function quarantineBlockedInboundRetainerEdits_(supabase, ctx, mergeResults = []) {
  if (!supabase || !ctx?.clientId) return { revertedCount: 0, revertedFindings: [] };
  const confMr = (mergeResults || []).find((mr) => mr?.tabName === "Confirmed");
  if (!confMr) return { revertedCount: 0, revertedFindings: [] };
  const findings = await loadAndInspectInboundRetainerInvoiceEdits_(supabase, ctx, confMr);
  if (findings.length === 0) return { revertedCount: 0, revertedFindings: [] };
  const qRes = applyRetainerInboundQuarantineToMerge_(confMr, findings);
  if (qRes.revertedCount > 0) {
    await persistInboundRetainerGuardAlerts_(supabase, ctx, qRes.revertedFindings, { reverted: true });
  }
  return qRes;
}

export async function recordAndAlertInboundRetainerInvoiceEdits_(supabase, ctx, mergeResults = []) {
  if (!supabase || !ctx?.clientId) return 0;
  const confMr = (mergeResults || []).find((mr) => mr?.tabName === "Confirmed");
  if (!confMr) return 0;
  const findings = await loadAndInspectInboundRetainerInvoiceEdits_(supabase, ctx, confMr);
  if (findings.length === 0) return 0;
  return persistInboundRetainerGuardAlerts_(supabase, ctx, findings, { reverted: false });
}
