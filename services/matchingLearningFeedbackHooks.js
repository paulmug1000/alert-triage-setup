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
import { normalizeEditableClientName } from "../utils/noClientNameHelpers.js";
import { escapeIlikeExact } from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/matchingLearningFeedbackHooks.js must never run in browser code."
  );
}

async function hydrateJobForLearning_(sb, clientId, jobStub) {
  if (!jobStub || typeof jobStub !== "object") return jobStub;
  const hasRetMeta =
    jobStub.retainer_series_id !== undefined ||
    jobStub.retainerSeriesId !== undefined ||
    jobStub.uneven_split !== undefined ||
    jobStub.splitStr !== undefined ||
    jobStub.isVariableRetainer ||
    jobStub.isVariableRetainerSeries;
  if (hasRetMeta) return jobStub;
  const jId = String(jobStub.id || jobStub.jobUuid || "").trim();
  if (!sb || !clientId || !jId || !/^[0-9a-f-]{36}$/i.test(jId)) return jobStub;
  try {
    const { data } = await sb
      .from("pulse_jobs")
      .select("id, customer_name, job_name, job_type, retainer_series_id, uneven_split, tab_type")
      .eq("client_id", clientId)
      .eq("id", jId)
      .maybeSingle();
    if (!data) return jobStub;
    return {
      ...jobStub,
      id: data.id,
      customer_name:
        normalizeEditableClientName(data?.customer_name) ||
        normalizeEditableClientName(jobStub?.customer_name || jobStub?.client || jobStub?.clientName || ""),
      job_name: data.job_name || jobStub.job_name || jobStub.jobName || "",
      job_type: data.job_type || jobStub.job_type || jobStub.projectRetainer || "",
      retainer_series_id: data.retainer_series_id || null,
      uneven_split: data.uneven_split || "",
      tab_type: data.tab_type || "",
    };
  } catch {
    return jobStub;
  }
}

function buildCaseInsensitiveKeyVariants_(rawKey) {
  const k = String(rawKey || "").trim();
  if (!k) return [];
  const lower = k.toLowerCase();
  const upper = k.toUpperCase();
  return [...new Set([k, lower, upper, `'${k}`, `'${lower}`, `'${upper}`])];
}

async function queryRowByKeyCaseInsensitive_(sb, table, keyCol, selectCols, clientId, cleanKey) {
  const variants = buildCaseInsensitiveKeyVariants_(cleanKey);
  if (variants.length === 0) return null;
  const { data: exactHit } = await sb
    .from(table)
    .select(selectCols)
    .eq("client_id", clientId)
    .in(keyCol, variants)
    .limit(1)
    .maybeSingle();
  if (exactHit) return exactHit;
  const { data: ciHit } = await sb
    .from(table)
    .select(selectCols)
    .eq("client_id", clientId)
    .ilike(keyCol, escapeIlikeExact(cleanKey))
    .limit(1)
    .maybeSingle();
  return ciHit || null;
}

async function hydrateAccountingDocForLearning_(sb, clientId, itemType, rawItemOrKey) {
  const obj = rawItemOrKey && typeof rawItemOrKey === "object" ? rawItemOrKey : { key: String(rawItemOrKey || "").trim() };
  const rawKey = String(
    itemType === "invoice"
      ? (obj.invoiceNo || obj.invoice_number || obj.key || "")
      : (obj.appId || obj.transactionId || obj.external_id || obj.key || "")
  ).trim();
  const hasInvParty = Boolean(obj.client || obj.contactName || obj.contact_name);
  const hasInvLines = Array.isArray(obj.lineItems);
  const hasExpParty = Boolean(obj.supplier || obj.supplierName || obj.supplier_name || obj.contactName);
  const needsHydrate = itemType === "invoice" ? (!hasInvParty || !hasInvLines) : !hasExpParty;
  if (!sb || !clientId || !rawKey || !needsHydrate) {
    return obj;
  }
  const cleanKey = rawKey.replace(/-(?:P1|bal)$/i, "");
  try {
    if (itemType === "invoice") {
      const data = await queryRowByKeyCaseInsensitive_(
        sb,
        "accounting_invoices",
        "invoice_number",
        "invoice_number, contact_name, line_items",
        clientId,
        cleanKey
      );
      if (data) {
        let lines = data.line_items;
        if (typeof lines === "string") {
          try { lines = JSON.parse(lines); } catch { lines = []; }
        }
        return {
          ...obj,
          invoiceNo: data.invoice_number || cleanKey,
          client: data.contact_name || obj.client || obj.contactName || obj.contact_name || "",
          lineItems: hasInvLines ? obj.lineItems : (Array.isArray(lines) ? lines : []),
        };
      }
    } else {
      const data = await queryRowByKeyCaseInsensitive_(
        sb,
        "accounting_direct_costs",
        "external_id",
        "external_id, supplier_name, description, reference",
        clientId,
        cleanKey
      );
      if (data) {
        return {
          ...obj,
          appId: data.external_id || cleanKey,
          supplier: data.supplier_name || "",
          supplierName: data.supplier_name || "",
          description: data.description || obj.description || "",
          reference: data.reference || cleanKey,
        };
      }
    }
  } catch {
    // Non-fatal fallback
  }
  return obj;
}

async function lookupBillSupplierByExtId_(sb, clientId, extId) {
  const cleanId = String(extId || "").trim().replace(/-(?:P1|bal)$/i, "");
  if (!sb || !clientId || !cleanId || /^PLACE-|^MANUAL-|^UNRECON-GAP/i.test(cleanId)) return null;
  try {
    return await queryRowByKeyCaseInsensitive_(
      sb,
      "accounting_direct_costs",
      "external_id",
      "external_id, supplier_name, description, reference",
      clientId,
      cleanId
    );
  } catch {
    return null;
  }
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
    const hydJob = await hydrateJobForLearning_(ctx.sb, ctx.clientId, targetJob);
    const invDocId = String(invoice.invoiceNo || invoice.invoice_number || invoice.key || "").trim();
    const invContact = String(invoice.client || invoice.contactName || "").trim();
    const jobClient = String(hydJob.customer_name || hydJob.client || hydJob.clientName || "").trim();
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
        docId: invDocId,
        userEmail,
      });
    }

    // D1: Learn line-item description stems only from explicit split lines or single-line invoices
    const linesToRecord =
      Array.isArray(lineDescriptions) && lineDescriptions.length > 0
        ? lineDescriptions
        : Array.isArray(invoice.lineItems) && invoice.lineItems.length === 1
          ? invoice.lineItems.map((l) => String(l?.description ?? l?.d ?? "").trim()).filter(Boolean)
          : [];
    const jobTarget = deriveJobLearningTarget(hydJob);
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
          docId: invDocId,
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
    const hydJob = await hydrateJobForLearning_(ctx.sb, ctx.clientId, sourceJob);
    const invDocId = String(invoice.invoiceNo || invoice.invoice_number || invoice.key || "").trim();
    const invContact = String(invoice.client || invoice.contactName || "").trim();
    const jobClient = String(hydJob.customer_name || hydJob.client || hydJob.clientName || "").trim();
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
        docId: invDocId,
        userEmail,
      });
    }

    const jobTarget = deriveJobLearningTarget(hydJob);
    const lines = Array.isArray(lineDescriptions) && lineDescriptions.length > 0
      ? lineDescriptions
      : Array.isArray(invoice.lineItems) && invoice.lineItems.length === 1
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
          docId: invDocId,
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
    const hydJob = await hydrateJobForLearning_(ctx.sb, ctx.clientId, targetJob);
    const billDocId = String(bill.appId || bill.transactionId || bill.external_id || bill.key || "").trim();

    const feat = extractSupplierStemAndContext(
      bill.supplier || bill.supplierName || bill.contactName || "",
      bill.description || bill.displayDescription || "",
      bill.reference || ""
    );
    const jobTarget = deriveJobLearningTarget(hydJob);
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
      docId: billDocId,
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
      docId: billDocId,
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
        docId: billDocId,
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
    const hydJob = await hydrateJobForLearning_(ctx.sb, ctx.clientId, sourceJob);
    const billDocId = String(bill.appId || bill.transactionId || bill.external_id || bill.key || "").trim();

    const feat = extractSupplierStemAndContext(
      bill.supplier || bill.supplierName || bill.contactName || "",
      bill.description || bill.displayDescription || "",
      bill.reference || ""
    );
    const jobTarget = deriveJobLearningTarget(hydJob);
    if (!feat.supplierKey || !jobTarget) return;

    await upsertMatchingAffinityObservation(ctx.sb, {
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      affinityKind: AFFINITY_KINDS.SUPPLIER_TO_DESTINATION,
      sourceKey: feat.supplierKey,
      contextKey: "",
      targetKind: TARGET_KINDS.EXPENSE_DESTINATION,
      targetKey: "confirmed_job",
      deltaPositive: 0,
      deltaNegative: 1,
      docId: billDocId,
      userEmail,
    });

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
      docId: billDocId,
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
        docId: billDocId,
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
    const billDocId = String(bill.appId || bill.transactionId || bill.external_id || bill.key || "").trim();

    if (outgoingItemId && /^[0-9a-f-]{36}$/i.test(String(outgoingItemId))) {
      const { data: outRow } = await ctx.sb
        .from("pulse_outgoing_items")
        .select("id, section")
        .eq("client_id", ctx.clientId)
        .eq("id", String(outgoingItemId))
        .maybeSingle();
      if (outRow && String(outRow.section || "").trim().toLowerCase() !== "contractor") return;
    }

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
      targetDisplay: "Monthly contractors",
      deltaPositive: 1,
      pinExplicit: false,
      docId: billDocId,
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
        docId: billDocId,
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
        docId: billDocId,
        userEmail,
      });
    }
  } catch (err) {
    console.warn("[matchingLearningFeedbackHooks] recordOutgoingsContractorBillFeedback warning:", err?.message || err);
  }
}

/**
 * Records negative feedback when a supplier bill is removed or moved out of a contractor row.
 */
export async function recordOutgoingsContractorRemovalFeedback({
  supabase = null,
  clientId = "",
  clientName = "",
  tenantKeyInfo = null,
  bill = null,
  contractorName = "",
  outgoingItemId = null,
  userEmail = "",
} = {}) {
  try {
    const ctx = await resolveContextIfEnabled_(supabase, { clientId, clientName, tenantKeyInfo });
    if (!ctx || !bill || (!contractorName && !outgoingItemId)) return;
    const billDocId = String(bill.appId || bill.transactionId || bill.external_id || bill.key || "").trim();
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
      contextKey: "",
      targetKind: TARGET_KINDS.EXPENSE_DESTINATION,
      targetKey: "outgoings_contractor",
      deltaPositive: 0,
      deltaNegative: 1,
      docId: billDocId,
      userEmail,
    });
    const targetKey = outgoingItemId
      ? `contractor:${outgoingItemId}`
      : `contractor_name:${normalizeLearningPartyKey(contractorName)}`;
    await upsertMatchingAffinityObservation(ctx.sb, {
      clientId: ctx.clientId,
      clientName: ctx.clientName,
      affinityKind: AFFINITY_KINDS.SUPPLIER_TO_CONTRACTOR,
      sourceKey: feat.supplierKey,
      contextKey: "",
      targetKind: TARGET_KINDS.OUTGOING_CONTRACTOR,
      targetKey,
      deltaPositive: 0,
      deltaNegative: 1,
      docId: billDocId,
      userEmail,
    });
    for (const cEntry of feat.allContextKeys.slice(0, 2)) {
      await upsertMatchingAffinityObservation(ctx.sb, {
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        affinityKind: AFFINITY_KINDS.SUPPLIER_PHRASE_TO_TARGET,
        sourceKey: feat.supplierKey,
        contextKey: cEntry.key,
        contextDisplay: cEntry.display,
        targetKind: TARGET_KINDS.OUTGOING_CONTRACTOR,
        targetKey,
        deltaPositive: 0,
        deltaNegative: 1,
        docId: billDocId,
        userEmail,
      });
    }
  } catch (err) {
    console.warn("[matchingLearningFeedbackHooks] recordOutgoingsContractorRemovalFeedback warning:", err?.message || err);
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
  clientId = "",
  clientName = "",
  itemType = "invoice",
  targetJob = null,
  assignItems = [],
  unassignKeys = [],
  pinExplicit = false,
  userEmail = "",
} = {}) {
  try {
    const ctx = await resolveContextIfEnabled_(null, { clientId, clientName });
    if (!ctx || !targetJob) return;
    if (Array.isArray(assignItems) && assignItems.length > 0) {
      for (const it of assignItems) {
        if (!it) continue;
        const hyd = await hydrateAccountingDocForLearning_(ctx.sb, ctx.clientId, itemType, it);
        if (itemType === "invoice") {
          await recordInvoicePlacementFeedback({ supabase: ctx.sb, clientId: ctx.clientId, clientName: ctx.clientName, invoice: hyd, targetJob, pinExplicit, userEmail });
        } else {
          await recordExpenseJobPlacementFeedback({ supabase: ctx.sb, clientId: ctx.clientId, clientName: ctx.clientName, bill: hyd, targetJob, pinExplicit, userEmail });
        }
      }
    }
    if (Array.isArray(unassignKeys) && unassignKeys.length > 0) {
      for (const u of unassignKeys) {
        if (!u) continue;
        const hyd = await hydrateAccountingDocForLearning_(ctx.sb, ctx.clientId, itemType, u);
        if (itemType === "invoice") {
          await recordInvoiceRemovalFeedback({ supabase: ctx.sb, clientId: ctx.clientId, clientName: ctx.clientName, invoice: hyd, sourceJob: targetJob, userEmail });
        } else {
          await recordExpenseJobRemovalFeedback({ supabase: ctx.sb, clientId: ctx.clientId, clientName: ctx.clientName, bill: hyd, sourceJob: targetJob, userEmail });
        }
      }
    }
  } catch (err) {
    console.warn("[matchingLearningFeedbackHooks] recordCatalogBatchAssignFeedback warning:", err?.message || err);
  }
}

/**
 * Compact wrapper for `moveAccountingItemToJob` (negative on sourceJob/outgoings, positive on targetJob).
 */
export async function recordCatalogMoveItemFeedback({
  clientId = "",
  clientName = "",
  itemType = "invoice",
  item = null,
  sourceJob = null,
  targetJob = null,
  movedFrom = "",
  sourceContractorName = "",
  sourceOutgoingItemId = null,
  pinExplicit = false,
  userEmail = "",
} = {}) {
  try {
    if (!item) return;
    const ctx = await resolveContextIfEnabled_(null, { clientId, clientName });
    if (!ctx) return;
    const hydItem = await hydrateAccountingDocForLearning_(ctx.sb, ctx.clientId, itemType, item);
    if (itemType === "invoice") {
      if (sourceJob) await recordInvoiceRemovalFeedback({ supabase: ctx.sb, clientId: ctx.clientId, clientName: ctx.clientName, invoice: hydItem, sourceJob, userEmail });
      if (targetJob) await recordInvoicePlacementFeedback({ supabase: ctx.sb, clientId: ctx.clientId, clientName: ctx.clientName, invoice: hydItem, targetJob, pinExplicit, userEmail });
    } else {
      if (movedFrom === "outgoings" && (sourceContractorName || sourceOutgoingItemId)) {
        await recordOutgoingsContractorRemovalFeedback({
          supabase: ctx.sb,
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          bill: hydItem,
          contractorName: sourceContractorName,
          outgoingItemId: sourceOutgoingItemId,
          userEmail,
        });
      } else if (sourceJob) {
        await recordExpenseJobRemovalFeedback({ supabase: ctx.sb, clientId: ctx.clientId, clientName: ctx.clientName, bill: hydItem, sourceJob, userEmail });
      }
      if (targetJob) await recordExpenseJobPlacementFeedback({ supabase: ctx.sb, clientId: ctx.clientId, clientName: ctx.clientName, bill: hydItem, targetJob, pinExplicit, userEmail });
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
    const ctx = isExp ? await resolveContextIfEnabled_(null, { clientId, clientName: clientName || alert.clientName || "" }) : null;
    const expTxId = isExp ? String(alert.summary?.transactionId || alert.data?.accounting?.[6] || "").trim() : "";
    const lookedUpExp = isExp && ctx && expTxId ? await lookupBillSupplierByExtId_(ctx.sb, ctx.clientId, expTxId) : null;
    // Never read `alert.data.accounting[0]` as supplier on DirComp alerts — col 0 is the expense date!
    const expSupplier = isExp ? String(lookedUpExp?.supplier_name || alert.summary?.supplier || "").trim() : "";
    const expDesc = isExp ? String(option.outgoingsData?.description || alert.summary?.description || lookedUpExp?.description || alert.data?.accounting?.[1] || "").trim() : "";
    const expRef = isExp ? String(alert.summary?.reference || lookedUpExp?.reference || expTxId || "").trim() : "";

    if (option.outgoingsData && isExp) {
      await recordOutgoingsContractorBillFeedback({
        clientId: ctx?.clientId || clientId,
        clientName: ctx?.clientName || clientName || alert.clientName || "",
        bill: {
          supplier: expSupplier,
          description: expDesc,
          reference: expRef,
          appId: expTxId,
        },
        contractorName: option.outgoingsData.categoryName || option.jobName || "",
        outgoingItemId: option.outgoingsData.outgoingItemId || option.outgoingItemUuid || null,
        pinExplicit,
        userEmail,
      });
      if (option.outgoingsData.vatCharged && expSupplier) {
        await recordVatResolutionFeedback({
          clientId: ctx?.clientId || clientId,
          clientName: ctx?.clientName || clientName || alert.clientName || "",
          partyScope: "exp_supplier",
          partyName: expSupplier,
          vatApplicable: option.outgoingsData.vatCharged,
          pinExplicit: false,
          userEmail,
        });
      }
      return;
    }
    if (option.vatUpdate?.newValue !== undefined) {
      const vatParty = isInv
        ? (alert.summary?.client || alert.data?.accounting?.[0] || "")
        : (expSupplier || extractSupplierStemAndContext("", expDesc, expRef).supplierDisplay || "");
      if (vatParty) {
        await recordVatResolutionFeedback({
          clientId: ctx?.clientId || clientId,
          clientName: ctx?.clientName || clientName || alert.clientName || "",
          partyScope: isInv ? "inv_contact" : "exp_supplier",
          partyName: vatParty,
          vatApplicable: option.vatUpdate.newValue,
          pinExplicit,
          userEmail,
        });
      }
    }
    if (isInv && option.matchType === "split_invoice" && Array.isArray(option.splitAllocations)) {
      const invContact = alert.summary?.client || alert.data?.accounting?.[0] || "";
      const invNo = String(alert.summary?.invoiceNo || alert.data?.accounting?.[1] || "").trim();
      for (const alloc of option.splitAllocations) {
        if (!alloc) continue;
        await recordInvoicePlacementFeedback({
          clientId,
          clientName: clientName || alert.clientName || "",
          invoice: { invoiceNo: invNo, client: invContact, lineItems: [] },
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
          invoiceNo: String(alert.summary?.invoiceNo || alert.data?.accounting?.[1] || "").trim(),
          client: alert.summary?.client || alert.data?.accounting?.[0] || "",
          lineItems: alert.summary?.lineItems || alert.invoiceLineItems || [],
        },
        targetJob: {
          id: option.jobUuid || null,
          client: option.jobDetails?.clientName || "",
          jobName: option.jobName || option.jobDetails?.jobName || "",
          projectRetainer: option.jobDetails?.projectRetainer || "",
          retainerSeriesId: option.jobDetails?.retainerSeriesId || null,
        },
        pinExplicit,
        userEmail,
      });
    } else if (isExp && (option.matchType === "existing_job" || option.matchType === "job")) {
      await recordExpenseJobPlacementFeedback({
        clientId: ctx?.clientId || clientId,
        clientName: ctx?.clientName || clientName || alert.clientName || "",
        bill: {
          supplier: expSupplier,
          description: expDesc,
          reference: expRef,
          appId: expTxId,
        },
        targetJob: {
          id: option.jobUuid || null,
          client: option.jobDetails?.clientName || "",
          jobName: option.jobName || option.jobDetails?.jobName || "",
          projectRetainer: option.jobDetails?.projectRetainer || "",
          retainerSeriesId: option.jobDetails?.retainerSeriesId || null,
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
    const isDeleteSlot = Boolean(body.deleteSlot);

    if (action === "update_invoice_slot" || action === "assign_invoice_to_job") {
      const inv = body.invoice && typeof body.invoice === "object" ? body.invoice : null;
      const invNo = String(inv?.invoiceNo || "").trim();
      if (!invNo || /^PLACE-INV|^MANUAL-INV/i.test(invNo)) return;
      const invPayload = {
        invoiceNo: invNo,
        client: body.invoiceClient || body.newClientName || inv?.client || "",
        lineItems: Array.isArray(body.lineItems) ? body.lineItems : [],
      };
      const jobPayload = {
        id: body.jobUuid || null,
        client: body.jobClient || "",
        jobName: body.jobName || "",
      };
      if (isDeleteSlot) {
        await recordInvoiceRemovalFeedback({ supabase, clientId, clientName, invoice: invPayload, sourceJob: jobPayload, userEmail });
        return;
      }
      await recordInvoicePlacementFeedback({ supabase, clientId, clientName, invoice: invPayload, targetJob: jobPayload, pinExplicit, userEmail });
      return;
    }

    if (action === "update_expense_slot" || action === "assign_expense_to_job") {
      const exp = body.expense && typeof body.expense === "object" ? body.expense : null;
      const txId = String(exp?.transactionId || exp?.appId || "").trim();
      const desc = String(exp?.description || "").trim();
      if ((!txId && !desc) || /^PLACE-EXP|^MANUAL-EXP/i.test(txId)) return;
      const ctx = await resolveContextIfEnabled_(supabase, { clientId, clientName });
      const lookedUp = ctx && txId ? await lookupBillSupplierByExtId_(ctx.sb, ctx.clientId, txId) : null;
      const billPayload = {
        appId: txId,
        supplier: lookedUp?.supplier_name || body.supplierName || "",
        description: desc || lookedUp?.description || "",
        reference: lookedUp?.reference || txId,
      };
      const jobPayload = {
        id: body.jobUuid || null,
        client: body.jobClient || "",
        jobName: body.jobName || "",
      };
      if (isDeleteSlot) {
        await recordExpenseJobRemovalFeedback({ supabase, clientId, clientName, bill: billPayload, sourceJob: jobPayload, userEmail });
        return;
      }
      await recordExpenseJobPlacementFeedback({ supabase, clientId, clientName, bill: billPayload, targetJob: jobPayload, pinExplicit, userEmail });
      return;
    }

    if (action === "update_outgoing_note" && body.contractorName && Array.isArray(body.blocks)) {
      const contractorName = String(body.contractorName).trim();
      const outgoingItemId = body.outgoingItemUuid || body.outgoingItemId || null;
      const ctx = await resolveContextIfEnabled_(supabase, { clientId, clientName });
      if (!ctx) return;
      const addedList = Array.isArray(body.addedBlocks) ? body.addedBlocks : [];
      const removedList = Array.isArray(body.removedBlocks) ? body.removedBlocks : [];
      for (const blk of addedList) {
        const appId = String(blk?.appId || "").trim();
        const desc = String(blk?.description || "").trim();
        if (!appId || /^PLACE-|^MANUAL-|^UNRECON-GAP/i.test(appId)) continue;
        const lookedUp = await lookupBillSupplierByExtId_(ctx.sb, ctx.clientId, appId);
        await recordOutgoingsContractorBillFeedback({
          supabase: ctx.sb,
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          bill: { appId, supplier: lookedUp?.supplier_name || "", description: desc || lookedUp?.description || "", reference: lookedUp?.reference || appId },
          contractorName,
          outgoingItemId,
          pinExplicit,
          userEmail,
        });
      }
      for (const blk of removedList) {
        const appId = String(blk?.appId || "").trim();
        const desc = String(blk?.description || "").trim();
        if (!appId || /^PLACE-|^MANUAL-|^UNRECON-GAP/i.test(appId)) continue;
        const lookedUp = await lookupBillSupplierByExtId_(ctx.sb, ctx.clientId, appId);
        await recordOutgoingsContractorRemovalFeedback({
          supabase: ctx.sb,
          clientId: ctx.clientId,
          clientName: ctx.clientName,
          bill: { appId, supplier: lookedUp?.supplier_name || "", description: desc || lookedUp?.description || "", reference: lookedUp?.reference || appId },
          contractorName,
          outgoingItemId,
          userEmail,
        });
      }
    }
  } catch (err) {
    console.warn("[matchingLearningFeedbackHooks] recordManualTriageSlotFeedback warning:", err?.message || err);
  }
}
