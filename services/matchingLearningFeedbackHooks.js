// @ts-check
/**
 * ============================================================================
 * MATCHING LEARNING FEEDBACK HOOKS (`services/matchingLearningFeedbackHooks.js`)
 * ============================================================================
 * Non-blocking positive & negative feedback recorders invoked by Triage cards,
 * invoice/expense assignment modals, Outgoings bill placement, and ignore/
 * unignore handlers across both PMA and Pulse Portal.
 *
 * Respects `tenant_key_info.automation_config.smartMatchingEnabled` (no-ops
 * silently when disabled or when Migration 0099 is not yet applied).
 * Strictly server-only.
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { upsertMatchingAffinityObservation } from "./matchingLearningService.js";
import {
  AFFINITY_KINDS,
  TARGET_KINDS,
  deriveJobLearningTarget,
  deriveRecurringAlertIgnoreDescriptor,
  extractSupplierStemAndContext,
  isSmartMatchingEnabled,
  normalizeInvoiceLineStem,
  normalizeLearningPartyKey,
} from "../utils/matchingLearningEngine.js";
import { scoreClientMatch_ } from "./nativeInvoiceAutomatorService.js";
import { isFuzzyMatch_ } from "./nativeExpenseAutomatorService.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/matchingLearningFeedbackHooks.js must never run in browser code."
  );
}

async function resolveContextIfEnabled_(supabase, { clientId = "", clientName = "", tenantKeyInfo = null } = {}) {
  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) return null;
  let cid = String(clientId || "").trim();
  let cName = String(clientName || "").trim();

  if (!cid && cName) {
    const { data: cl } = await sb
      .from("clients")
      .select("id, client_name")
      .eq("client_name", cName)
      .maybeSingle();
    if (cl?.id) {
      cid = cl.id;
      cName = cl.client_name || cName;
    }
  }
  if (!cid) return null;

  const tki = tenantKeyInfo || (await loadTenantKeyInfo(cid, { includeConnectorState: false, supabase: sb }).catch(() => null));
  if (tki && !isSmartMatchingEnabled(tki)) return null;
  return { sb, clientId: cid, clientName: cName };
}

/**
 * Records positive feedback when an invoice / credit note is placed onto a job.
 */
export async function recordInvoicePlacementFeedback({
  supabase = null,
  clientId = "",
  clientName = "",
  tenantKeyInfo = null,
  invoice = null,
  targetJob = null,
  lineDescriptions = [],
  pinExplicit = false,
  userEmail = "",
} = {}) {
  try {
    const ctx = await resolveContextIfEnabled_(supabase, { clientId, clientName, tenantKeyInfo });
    if (!ctx || !invoice || !targetJob) return;

    const invContact = String(invoice.client || invoice.contactName || "").trim();
    const jobClient = String(targetJob.customer_name || targetJob.client || targetJob.clientName || "").trim();
    const srcKey = normalizeLearningPartyKey(invContact);
    const tgtKey = normalizeLearningPartyKey(jobClient);

    // A: Client alias when accounting contact does not match Pulse client name (or explicitly pinned)
    if (srcKey && tgtKey && (pinExplicit || scoreClientMatch_(invContact, jobClient).score === 0)) {
      await upsertMatchingAffinityObservation(ctx.sb, {
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        affinityKind: AFFINITY_KINDS.INVOICE_CONTACT_TO_CLIENT,
        sourceKey: srcKey,
        sourceDisplay: invContact,
        contextKey: "",
        contextDisplay: "",
        targetKind: TARGET_KINDS.PULSE_CLIENT,
        targetKey: tgtKey,
        targetDisplay: jobClient,
        targetClientName: jobClient,
        deltaPositive: 1,
        pinExplicit,
        userEmail,
      });
    }

    // D1: Multi-line / line-item description stem -> job / retainer series
    const linesToRecord =
      Array.isArray(lineDescriptions) && lineDescriptions.length > 0
        ? lineDescriptions
        : Array.isArray(invoice.lineItems)
          ? invoice.lineItems.map((l) => String(l?.description ?? l?.d ?? "").trim()).filter(Boolean)
          : [];
    const jobTarget = deriveJobLearningTarget(targetJob);
    if (srcKey && jobTarget && linesToRecord.length > 0) {
      const seenStems = new Set();
      for (const desc of linesToRecord.slice(0, 8)) {
        const stem = normalizeInvoiceLineStem(desc);
        if (!stem || stem.length < 4 || seenStems.has(stem)) continue;
        seenStems.add(stem);
        await upsertMatchingAffinityObservation(ctx.sb, {
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          affinityKind: AFFINITY_KINDS.INVOICE_LINE_TO_TARGET,
          sourceKey: srcKey,
          sourceDisplay: invContact,
          contextKey: stem,
          contextDisplay: stem,
          targetKind: jobTarget.targetKind,
          targetKey: jobTarget.targetKey,
          targetDisplay: jobTarget.targetDisplay,
          targetJobId: jobTarget.targetJobId,
          targetRetainerSeriesId: jobTarget.targetRetainerSeriesId,
          targetClientName: jobTarget.targetClientName,
          targetSeriesName: jobTarget.targetSeriesName,
          deltaPositive: 1,
          pinExplicit,
          userEmail,
        });
      }
    }
  } catch (err) {
    console.warn("[matchingLearningFeedbackHooks] recordInvoicePlacementFeedback warning:", err?.message || err);
  }
}

/**
 * Records negative feedback (unlearning) when an invoice is unassigned, cleared, or moved away.
 */
export async function recordInvoiceRemovalFeedback({
  supabase = null,
  clientId = "",
  clientName = "",
  tenantKeyInfo = null,
  invoice = null,
  sourceJob = null,
  lineDescriptions = [],
  userEmail = "",
} = {}) {
  try {
    const ctx = await resolveContextIfEnabled_(supabase, { clientId, clientName, tenantKeyInfo });
    if (!ctx || !invoice || !sourceJob) return;

    const invContact = String(invoice.client || invoice.contactName || "").trim();
    const jobClient = String(sourceJob.customer_name || sourceJob.client || sourceJob.clientName || "").trim();
    const srcKey = normalizeLearningPartyKey(invContact);
    const tgtKey = normalizeLearningPartyKey(jobClient);

    if (srcKey && tgtKey && scoreClientMatch_(invContact, jobClient).score === 0) {
      await upsertMatchingAffinityObservation(ctx.sb, {
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        affinityKind: AFFINITY_KINDS.INVOICE_CONTACT_TO_CLIENT,
        sourceKey: srcKey,
        contextKey: "",
        targetKind: TARGET_KINDS.PULSE_CLIENT,
        targetKey: tgtKey,
        deltaPositive: 0,
        deltaNegative: 1,
        userEmail,
      });
    }

    const jobTarget = deriveJobLearningTarget(sourceJob);
    const lines = Array.isArray(lineDescriptions) && lineDescriptions.length > 0
      ? lineDescriptions
      : Array.isArray(invoice.lineItems)
        ? invoice.lineItems.map((l) => String(l?.description ?? l?.d ?? "").trim()).filter(Boolean)
        : [];
    if (srcKey && jobTarget && lines.length > 0) {
      const seenStems = new Set();
      for (const desc of lines.slice(0, 8)) {
        const stem = normalizeInvoiceLineStem(desc);
        if (!stem || seenStems.has(stem)) continue;
        seenStems.add(stem);
        await upsertMatchingAffinityObservation(ctx.sb, {
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          affinityKind: AFFINITY_KINDS.INVOICE_LINE_TO_TARGET,
          sourceKey: srcKey,
          contextKey: stem,
          targetKind: jobTarget.targetKind,
          targetKey: jobTarget.targetKey,
          deltaPositive: 0,
          deltaNegative: 1,
          userEmail,
        });
      }
    }
  } catch (err) {
    console.warn("[matchingLearningFeedbackHooks] recordInvoiceRemovalFeedback warning:", err?.message || err);
  }
}

/**
 * Records positive feedback when a direct cost bill is placed onto a Confirmed job / retainer.
 */
export async function recordExpenseJobPlacementFeedback({
  supabase = null,
  clientId = "",
  clientName = "",
  tenantKeyInfo = null,
  bill = null,
  targetJob = null,
  pinExplicit = false,
  userEmail = "",
} = {}) {
  try {
    const ctx = await resolveContextIfEnabled_(supabase, { clientId, clientName, tenantKeyInfo });
    if (!ctx || !bill || !targetJob) return;

    const feat = extractSupplierStemAndContext(
      bill.supplier || bill.supplierName || bill.contactName || "",
      bill.description || bill.displayDescription || "",
      bill.reference || ""
    );
    const jobTarget = deriveJobLearningTarget(targetJob);
    if (!feat.supplierKey || !jobTarget) return;

    await upsertMatchingAffinityObservation(ctx.sb, {
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      affinityKind: AFFINITY_KINDS.SUPPLIER_TO_DESTINATION,
      sourceKey: feat.supplierKey,
      sourceDisplay: feat.supplierDisplay,
      contextKey: "",
      targetKind: TARGET_KINDS.EXPENSE_DESTINATION,
      targetKey: "confirmed_job",
      targetDisplay: "Confirmed jobs",
      deltaPositive: 1,
      pinExplicit: false,
      userEmail,
    });

    await upsertMatchingAffinityObservation(ctx.sb, {
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      affinityKind: AFFINITY_KINDS.SUPPLIER_TO_JOB_TARGET,
      sourceKey: feat.supplierKey,
      sourceDisplay: feat.supplierDisplay,
      contextKey: "",
      targetKind: jobTarget.targetKind,
      targetKey: jobTarget.targetKey,
      targetDisplay: jobTarget.targetDisplay,
      targetJobId: jobTarget.targetJobId,
      targetRetainerSeriesId: jobTarget.targetRetainerSeriesId,
      targetClientName: jobTarget.targetClientName,
      targetSeriesName: jobTarget.targetSeriesName,
      deltaPositive: 1,
      pinExplicit,
      userEmail,
    });

    for (const cEntry of feat.allContextKeys.slice(0, 3)) {
      await upsertMatchingAffinityObservation(ctx.sb, {
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        affinityKind: AFFINITY_KINDS.SUPPLIER_PHRASE_TO_TARGET,
        sourceKey: feat.supplierKey,
        sourceDisplay: feat.supplierDisplay,
        contextKey: cEntry.key,
        contextDisplay: cEntry.display,
        targetKind: jobTarget.targetKind,
        targetKey: jobTarget.targetKey,
        targetDisplay: jobTarget.targetDisplay,
        targetJobId: jobTarget.targetJobId,
        targetRetainerSeriesId: jobTarget.targetRetainerSeriesId,
        targetClientName: jobTarget.targetClientName,
        targetSeriesName: jobTarget.targetSeriesName,
        deltaPositive: 1,
        pinExplicit,
        userEmail,
      });
    }
  } catch (err) {
    console.warn("[matchingLearningFeedbackHooks] recordExpenseJobPlacementFeedback warning:", err?.message || err);
  }
}

/**
 * Records negative feedback when a direct cost bill is removed or moved away from a job.
 */
export async function recordExpenseJobRemovalFeedback({
  supabase = null,
  clientId = "",
  clientName = "",
  tenantKeyInfo = null,
  bill = null,
  sourceJob = null,
  userEmail = "",
} = {}) {
  try {
    const ctx = await resolveContextIfEnabled_(supabase, { clientId, clientName, tenantKeyInfo });
    if (!ctx || !bill || !sourceJob) return;

    const feat = extractSupplierStemAndContext(
      bill.supplier || bill.supplierName || bill.contactName || "",
      bill.description || bill.displayDescription || "",
      bill.reference || ""
    );
    const jobTarget = deriveJobLearningTarget(sourceJob);
    if (!feat.supplierKey || !jobTarget) return;

    await upsertMatchingAffinityObservation(ctx.sb, {
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      affinityKind: AFFINITY_KINDS.SUPPLIER_TO_JOB_TARGET,
      sourceKey: feat.supplierKey,
      contextKey: "",
      targetKind: jobTarget.targetKind,
      targetKey: jobTarget.targetKey,
      deltaPositive: 0,
      deltaNegative: 1,
      userEmail,
    });

    for (const cEntry of feat.allContextKeys.slice(0, 3)) {
      await upsertMatchingAffinityObservation(ctx.sb, {
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        affinityKind: AFFINITY_KINDS.SUPPLIER_PHRASE_TO_TARGET,
        sourceKey: feat.supplierKey,
        contextKey: cEntry.key,
        targetKind: jobTarget.targetKind,
        targetKey: jobTarget.targetKey,
        deltaPositive: 0,
        deltaNegative: 1,
        userEmail,
      });
    }
  } catch (err) {
    console.warn("[matchingLearningFeedbackHooks] recordExpenseJobRemovalFeedback warning:", err?.message || err);
  }
}

/**
 * Records positive feedback when a supplier bill is assigned to an Outgoings contractor.
 */
export async function recordOutgoingsContractorBillFeedback({
  supabase = null,
  clientId = "",
  clientName = "",
  tenantKeyInfo = null,
  bill = null,
  contractorName = "",
  outgoingItemId = null,
  pinExplicit = false,
  userEmail = "",
} = {}) {
  try {
    const ctx = await resolveContextIfEnabled_(supabase, { clientId, clientName, tenantKeyInfo });
    if (!ctx || !bill || (!contractorName && !outgoingItemId)) return;

    const feat = extractSupplierStemAndContext(
      bill.supplier || bill.supplierName || bill.contactName || "",
      bill.description || bill.displayDescription || "",
      bill.reference || ""
    );
    if (!feat.supplierKey) return;

    await upsertMatchingAffinityObservation(ctx.sb, {
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      affinityKind: AFFINITY_KINDS.SUPPLIER_TO_DESTINATION,
      sourceKey: feat.supplierKey,
      sourceDisplay: feat.supplierDisplay,
      contextKey: "",
      targetKind: TARGET_KINDS.EXPENSE_DESTINATION,
      targetKey: "outgoings_contractor",
      targetDisplay: "Outgoings contractors",
      deltaPositive: 1,
      pinExplicit: false,
      userEmail,
    });

    const targetKey = outgoingItemId
      ? `contractor:${outgoingItemId}`
      : `contractor_name:${normalizeLearningPartyKey(contractorName)}`;
    const rawMatchText = `${bill.supplier || bill.supplierName || ""} ${bill.description || ""}`.trim();
    const isNonFuzzy = Boolean(contractorName && !isFuzzyMatch_(rawMatchText, String(contractorName).toLowerCase()));

    if (pinExplicit || isNonFuzzy) {
      await upsertMatchingAffinityObservation(ctx.sb, {
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        affinityKind: AFFINITY_KINDS.SUPPLIER_TO_CONTRACTOR,
        sourceKey: feat.supplierKey,
        sourceDisplay: feat.supplierDisplay,
        contextKey: "",
        targetKind: TARGET_KINDS.OUTGOING_CONTRACTOR,
        targetKey,
        targetDisplay: contractorName || "Contractor",
        targetOutgoingItemId: outgoingItemId,
        targetSeriesName: contractorName || "",
        deltaPositive: 1,
        pinExplicit,
        userEmail,
      });
    }

    for (const cEntry of feat.allContextKeys.slice(0, 2)) {
      await upsertMatchingAffinityObservation(ctx.sb, {
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        affinityKind: AFFINITY_KINDS.SUPPLIER_PHRASE_TO_TARGET,
        sourceKey: feat.supplierKey,
        sourceDisplay: feat.supplierDisplay,
        contextKey: cEntry.key,
        contextDisplay: cEntry.display,
        targetKind: TARGET_KINDS.OUTGOING_CONTRACTOR,
        targetKey,
        targetDisplay: contractorName || "Contractor",
        targetOutgoingItemId: outgoingItemId,
        targetSeriesName: contractorName || "",
        deltaPositive: 1,
        pinExplicit,
        userEmail,
      });
    }
  } catch (err) {
    console.warn("[matchingLearningFeedbackHooks] recordOutgoingsContractorBillFeedback warning:", err?.message || err);
  }
}

/**
 * Records Domain D2 VAT default feedback (`Yes` / `No`) for an accounting contact or supplier.
 */
export async function recordVatResolutionFeedback({
  supabase = null,
  clientId = "",
  clientName = "",
  tenantKeyInfo = null,
  partyScope = "exp_supplier",
  partyName = "",
  vatApplicable = "",
  pinExplicit = false,
  userEmail = "",
} = {}) {
  try {
    const ctx = await resolveContextIfEnabled_(supabase, { clientId, clientName, tenantKeyInfo });
    if (!ctx || !partyName) return;
    const partyKey = normalizeLearningPartyKey(partyName);
    if (!partyKey) return;
    const vNorm = String(vatApplicable || "").trim().toLowerCase() === "yes" ? "yes" : "no";
    await upsertMatchingAffinityObservation(ctx.sb, {
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      affinityKind: AFFINITY_KINDS.PARTY_VAT_DEFAULT,
      sourceKey: `${partyScope === "inv_contact" ? "inv_contact" : "exp_supplier"}:${partyKey}`,
      sourceDisplay: String(partyName).trim(),
      contextKey: "",
      targetKind: TARGET_KINDS.VAT_APPLICABLE,
      targetKey: vNorm,
      targetDisplay: vNorm === "yes" ? "Yes" : "No",
      deltaPositive: 1,
      pinExplicit,
      userEmail,
    });
  } catch (err) {
    console.warn("[matchingLearningFeedbackHooks] recordVatResolutionFeedback warning:", err?.message || err);
  }
}

/**
 * Records Domain D3 recurring ignore pattern when a user ignores a CRM or draft-invoice alert.
 */
export async function recordAlertIgnoreFeedback({
  supabase = null,
  clientId = "",
  clientName = "",
  tenantKeyInfo = null,
  alert = null,
  ignoreReason = "",
  pinExplicit = false,
  userEmail = "",
} = {}) {
  try {
    const ctx = await resolveContextIfEnabled_(supabase, { clientId, clientName: clientName || alert?.clientName || "", tenantKeyInfo });
    if (!ctx || !alert) return;
    const desc = deriveRecurringAlertIgnoreDescriptor(alert);
    if (!desc) return;
    const reason = String(ignoreReason || "Ignored by learned rule").trim();
    if (/transition issue|alert approach/i.test(reason) && !pinExplicit) return;

    await upsertMatchingAffinityObservation(ctx.sb, {
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      affinityKind: AFFINITY_KINDS.RECURRING_ALERT_IGNORE,
      sourceKey: desc.sourceKey,
      sourceDisplay: desc.sourceDisplay,
      contextKey: desc.contextKey,
      contextDisplay: desc.contextDisplay,
      targetKind: TARGET_KINDS.IGNORE_POLICY,
      targetKey: "auto_ignore",
      targetDisplay: reason,
      deltaPositive: 1,
      pinExplicit,
      userEmail,
      metadataPatch: { ignoreReason: reason },
    });
  } catch (err) {
    console.warn("[matchingLearningFeedbackHooks] recordAlertIgnoreFeedback warning:", err?.message || err);
  }
}

/**
 * Records negative feedback when a user un-ignores a previously ignored alert.
 */
export async function recordAlertUnignoreFeedback({
  supabase = null,
  clientId = "",
  clientName = "",
  tenantKeyInfo = null,
  alert = null,
  userEmail = "",
} = {}) {
  try {
    const ctx = await resolveContextIfEnabled_(supabase, { clientId, clientName: clientName || alert?.clientName || "", tenantKeyInfo });
    if (!ctx || !alert) return;
    const desc = deriveRecurringAlertIgnoreDescriptor(alert);
    if (!desc) return;
    await upsertMatchingAffinityObservation(ctx.sb, {
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      affinityKind: AFFINITY_KINDS.RECURRING_ALERT_IGNORE,
      sourceKey: desc.sourceKey,
      contextKey: desc.contextKey,
      targetKind: TARGET_KINDS.IGNORE_POLICY,
      targetKey: "auto_ignore",
      deltaPositive: 0,
      deltaNegative: 1,
      userEmail,
    });
  } catch (err) {
    console.warn("[matchingLearningFeedbackHooks] recordAlertUnignoreFeedback warning:", err?.message || err);
  }
}

/**
 * Compact wrapper for `batchAssignOrUnassignJobItems` so callers add only 1-2 lines.
 */
export async function recordCatalogBatchAssignFeedback({
  clientName = "",
  itemType = "invoice",
  targetJob = null,
  assignItems = [],
  unassignKeys = [],
  pinExplicit = false,
  userEmail = "",
} = {}) {
  try {
    if (Array.isArray(assignItems) && assignItems.length > 0 && targetJob) {
      for (const it of assignItems) {
        if (!it) continue;
        if (itemType === "invoice") {
          await recordInvoicePlacementFeedback({ clientName, invoice: it, targetJob, pinExplicit, userEmail });
        } else {
          await recordExpenseJobPlacementFeedback({ clientName, bill: it, targetJob, pinExplicit, userEmail });
        }
      }
    }
    if (Array.isArray(unassignKeys) && unassignKeys.length > 0 && targetJob) {
      for (const u of unassignKeys) {
        const obj = typeof u === "object" && u ? u : null;
        if (!obj) continue;
        if (itemType === "invoice") {
          await recordInvoiceRemovalFeedback({ clientName, invoice: obj, sourceJob: targetJob, userEmail });
        } else {
          await recordExpenseJobRemovalFeedback({ clientName, bill: obj, sourceJob: targetJob, userEmail });
        }
      }
    }
  } catch (err) {
    console.warn("[matchingLearningFeedbackHooks] recordCatalogBatchAssignFeedback warning:", err?.message || err);
  }
}

/**
 * Compact wrapper for `moveAccountingItemToJob` (negative on sourceJob, positive on targetJob).
 */
export async function recordCatalogMoveItemFeedback({
  clientName = "",
  itemType = "invoice",
  item = null,
  sourceJob = null,
  targetJob = null,
  pinExplicit = false,
  userEmail = "",
} = {}) {
  try {
    if (!item) return;
    if (itemType === "invoice") {
      if (sourceJob) await recordInvoiceRemovalFeedback({ clientName, invoice: item, sourceJob, userEmail });
      if (targetJob) await recordInvoicePlacementFeedback({ clientName, invoice: item, targetJob, pinExplicit, userEmail });
    } else {
      if (sourceJob) await recordExpenseJobRemovalFeedback({ clientName, bill: item, sourceJob, userEmail });
      if (targetJob) await recordExpenseJobPlacementFeedback({ clientName, bill: item, targetJob, pinExplicit, userEmail });
    }
  } catch (err) {
    console.warn("[matchingLearningFeedbackHooks] recordCatalogMoveItemFeedback warning:", err?.message || err);
  }
}

/**
 * Compact wrapper invoked when a Triage option is accepted.
 */
export async function recordTriageOptionAcceptedFeedback({
  clientId = "",
  clientName = "",
  alert = null,
  option = null,
  pinExplicit = false,
  userEmail = "",
} = {}) {
  try {
    if (!alert || !option || option.matchType === "ignore" || option.matchType === "info") return;
    const isExp = alert.type === "expense" || alert.sheetName === "DirComp";
    const isInv = alert.type === "invoice" || alert.sheetName === "InvComp";
    if (option.outgoingsData && isExp) {
      await recordOutgoingsContractorBillFeedback({
        clientId,
        clientName: clientName || alert.clientName || "",
        bill: {
          supplier: alert.summary?.supplier || alert.data?.accounting?.[0] || "",
          description: option.outgoingsData.description || alert.summary?.description || alert.data?.accounting?.[1] || "",
          reference: alert.summary?.reference || "",
        },
        contractorName: option.outgoingsData.categoryName || option.jobName || "",
        outgoingItemId: option.outgoingsData.outgoingItemId || option.outgoingItemUuid || null,
        pinExplicit,
        userEmail,
      });
      if (option.outgoingsData.vatCharged) {
        await recordVatResolutionFeedback({
          clientId,
          clientName: clientName || alert.clientName || "",
          partyScope: "exp_supplier",
          partyName: alert.summary?.supplier || option.outgoingsData.description || option.outgoingsData.categoryName || "",
          vatApplicable: option.outgoingsData.vatCharged,
          pinExplicit,
          userEmail,
        });
      }
      return;
    }
    if (option.vatUpdate?.newValue !== undefined) {
      await recordVatResolutionFeedback({
        clientId,
        clientName: clientName || alert.clientName || "",
        partyScope: isInv ? "inv_contact" : "exp_supplier",
        partyName: isInv ? (alert.summary?.client || alert.data?.accounting?.[0] || "") : (alert.summary?.supplier || alert.summary?.description || option.jobName || ""),
        vatApplicable: option.vatUpdate.newValue,
        pinExplicit,
        userEmail,
      });
    }
    if (isInv && option.matchType === "split_invoice" && Array.isArray(option.splitAllocations)) {
      const invContact = alert.summary?.client || alert.data?.accounting?.[0] || "";
      for (const alloc of option.splitAllocations) {
        if (!alloc) continue;
        await recordInvoicePlacementFeedback({
          clientId,
          clientName: clientName || alert.clientName || "",
          invoice: { client: invContact, lineItems: [] },
          lineDescriptions: Array.isArray(alloc.lineDescriptions) ? alloc.lineDescriptions : [],
          targetJob: { id: alloc.jobUuid || null, client: alloc.clientName || "", jobName: alloc.jobName || "" },
          pinExplicit,
          userEmail,
        });
      }
      return;
    }
    if (isInv && (option.matchType === "existing_job" || option.matchType === "job")) {
      await recordInvoicePlacementFeedback({
        clientId,
        clientName: clientName || alert.clientName || "",
        invoice: {
          client: alert.summary?.client || alert.data?.accounting?.[0] || "",
          lineItems: alert.summary?.lineItems || alert.invoiceLineItems || [],
        },
        targetJob: {
          id: option.jobUuid || null,
          client: option.jobDetails?.clientName || "",
          jobName: option.jobName || option.jobDetails?.jobName || "",
        },
        pinExplicit,
        userEmail,
      });
    } else if (isExp && (option.matchType === "existing_job" || option.matchType === "job")) {
      await recordExpenseJobPlacementFeedback({
        clientId,
        clientName: clientName || alert.clientName || "",
        bill: {
          supplier: alert.summary?.supplier || alert.data?.accounting?.[0] || "",
          description: alert.summary?.description || alert.data?.accounting?.[1] || "",
          reference: alert.summary?.reference || "",
        },
        targetJob: {
          id: option.jobUuid || null,
          client: option.jobDetails?.clientName || "",
          jobName: option.jobName || option.jobDetails?.jobName || "",
        },
        pinExplicit,
        userEmail,
      });
    }
  } catch (err) {
    console.warn("[matchingLearningFeedbackHooks] recordTriageOptionAcceptedFeedback warning:", err?.message || err);
  }
}

/**
 * Compact wrapper for manual `/api/triage` slot and Outgoings placements
 * (`update_invoice_slot`, `assign_invoice_to_job`, `update_expense_slot`,
 * `assign_expense_to_job`, `update_outgoing_note`).
 */
export async function recordManualTriageSlotFeedback({
  supabase = null,
  action = "",
  body = null,
  userEmail = "",
} = {}) {
  try {
    if (!body || typeof body !== "object") return;
    const pinExplicit = Boolean(body.rememberMapping);
    const clientId = String(body.clientId || "").trim();
    const clientName = String(body.clientName || "").trim();

    if (action === "update_invoice_slot" || action === "assign_invoice_to_job") {
      const inv = body.invoice && typeof body.invoice === "object" ? body.invoice : null;
      const invNo = String(inv?.invoiceNo || "").trim();
      if (!invNo || /^PLACE-INV|^MANUAL-INV/i.test(invNo)) return;
      await recordInvoicePlacementFeedback({
        supabase,
        clientId,
        clientName,
        invoice: {
          client: body.invoiceClient || body.newClientName || inv?.client || "",
          lineItems: Array.isArray(body.lineItems) ? body.lineItems : [],
        },
        targetJob: {
          id: body.jobUuid || null,
          client: body.jobClient || "",
          jobName: body.jobName || "",
        },
        pinExplicit,
        userEmail,
      });
      return;
    }

    if (action === "update_expense_slot" || action === "assign_expense_to_job") {
      const exp = body.expense && typeof body.expense === "object" ? body.expense : null;
      const txId = String(exp?.transactionId || exp?.appId || "").trim();
      const desc = String(exp?.description || "").trim();
      if ((!txId && !desc) || /^PLACE-EXP|^MANUAL-EXP/i.test(txId)) return;
      await recordExpenseJobPlacementFeedback({
        supabase,
        clientId,
        clientName,
        bill: {
          supplier: body.supplierName || desc,
          description: desc,
          reference: txId,
        },
        targetJob: {
          id: body.jobUuid || null,
          client: body.jobClient || "",
          jobName: body.jobName || "",
        },
        pinExplicit,
        userEmail,
      });
      return;
    }

    if (action === "update_outgoing_note" && body.contractorName && Array.isArray(body.blocks)) {
      const contractorName = String(body.contractorName).trim();
      const outgoingItemId = body.outgoingItemUuid || body.outgoingItemId || null;
      for (const blk of body.blocks) {
        const appId = String(blk?.appId || "").trim();
        const desc = String(blk?.description || "").trim();
        if (!appId || /^PLACE-|^MANUAL-|^UNRECON-GAP/i.test(appId)) continue;
        await recordOutgoingsContractorBillFeedback({
          supabase,
          clientId,
          clientName,
          bill: { supplier: desc, description: desc, reference: appId },
          contractorName,
          outgoingItemId,
          pinExplicit,
          userEmail,
        });
      }
    }
  } catch (err) {
    console.warn("[matchingLearningFeedbackHooks] recordManualTriageSlotFeedback warning:", err?.message || err);
  }
}
