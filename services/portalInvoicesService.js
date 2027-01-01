/**
 * ============================================================================
 * PULSE PORTAL INVOICES SERVICE
 * ============================================================================
 * Server-only builder for `/api/portal/invoices`.
 * Assembles unified, deduplicated invoice rows from Confirmed jobs, Pipeline
 * jobs (real invoices only), and relational `accounting_invoices` (including
 * unassigned invoices and credit notes) without reading raw 2D sheet grids
 * on relational clients.
 * ============================================================================
 */

import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { preloadClientRelationalJobsBundle } from "./relationalJobsService.js";
import { buildPortalJobsDirectFromBundle } from "./relationalJobReadService.js";
import { preloadClientRelationalMasterBundle } from "./relationalMasterService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { getExternalSheetLinksMapForClient } from "./externalSheetLinksService.js";
import { loadIgnoredAccountingItemsForClient } from "./ignoredAccountingItemsService.js";
import { loadClientCustomerPaymentStats } from "./customerPaymentStatsService.js";
import { loadClientPaymentTranchesBundle } from "./paymentTranchesSchemaStatus.js";
import { loadClientMatchingLearningBundle } from "./matchingLearningService.js";
import { isSmartMatchingEnabled, serializeLearnedMatchingBundleForClient } from "../utils/matchingLearningEngine.js";
import { isSettledTranche } from "../utils/paymentTranchesEngine.js";
import {
  extractAccountingInvoiceOverrideMeta,
  extractJobInvoiceTimingMeta,
  getFallbackAccountingOverridesMap,
} from "./invoiceTimingSchemaStatus.js";
import { normalizeAccountingInvoiceDbRow } from "./sharedHelpers.js";
import {
  DEFAULT_STALE_PUSH_DAYS,
  hasActiveAccountingIntegration,
  getTodayLocalIsoDate,
  isJobCostingStyle,
  parseStalePushDays,
} from "../utils/helpers.js";
import { resolveExpectedPaymentDateMode } from "../utils/invoicePaymentDateEngine.js";
import {
  assembleUnifiedPortalInvoices,
  computeCurrentFyBounds,
  parseInvoiceDateToYmd,
} from "../utils/portalInvoicesHelpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/portalInvoicesService.js must never run in browser code."
  );
}

function summarizeLineItems(lineItems = []) {
  if (!Array.isArray(lineItems) || lineItems.length === 0) return "";
  const seen = new Set();
  const parts = [];
  for (const li of lineItems) {
    const desc = String(li?.description || "").replace(/\s+/g, " ").trim();
    if (!desc) continue;
    const key = desc.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(desc);
    if (parts.length >= 3) break;
  }
  const joined = parts.join(" · ");
  if (joined.length > 140) {
    return `${joined.slice(0, 137)}...`;
  }
  return joined;
}

function resolveCurrencyMeta(tki) {
  const rawCurr = String(tki?.primary_currency || "").trim().toUpperCase();
  const rawSym = String(tki?.currency_symbol || "").trim();

  let currencySymbol = rawSym || "£";
  if (currencySymbol.toUpperCase() === "EUR" || currencySymbol === "€") currencySymbol = "€";
  else if (currencySymbol.toUpperCase() === "USD" || currencySymbol === "$") currencySymbol = "$";
  else if (currencySymbol.toUpperCase() === "GBP" || currencySymbol === "£") currencySymbol = "£";
  else if (rawCurr === "EUR") currencySymbol = "€";
  else if (rawCurr === "USD") currencySymbol = "$";
  else if (rawCurr === "GBP") currencySymbol = "£";

  const currencyCode =
    rawCurr ||
    (currencySymbol === "€" ? "EUR" : currencySymbol === "$" ? "USD" : "GBP");

  const thousandsSeparator =
    String(tki?.thousands_separator || "").trim() ||
    (currencySymbol === "€" ? "." : ",");

  return { currencySymbol, currencyCode, thousandsSeparator };
}

export async function buildPortalInvoicesPayload({
  sheets,
  clientSheetId,
  clientName = "",
}) {
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId,
    clientName,
  }).catch(() => null);

  let confirmedJobs = [];
  let pipelineJobs = [];
  let accountingInvoices = [];
  let invFormatRule = "";
  let excludeDeleted = true;
  let tki = null;
  let ignoredInvoices = [];
  let customerPaymentStats = {};
  let tranchesBundleRes = { byInvoiceId: new Map() };
  let learnedBundle = null;

  const canUseRelationalJobs = Boolean(
    sbCtx?.clientId && sbCtx?.jobsMode === "relational" && sbCtx?.jobsReadMode === "relational"
  );

  if (sbCtx?.clientId) {
    const [tkiRes, relBundleRes, extLinksRes, masterBundleRes, ignoredInvRes, payStatsRes, trRes, lmRes] = await Promise.all([
      loadTenantKeyInfo(sbCtx.clientId, { includeConnectorState: false }).catch(() => null),
      canUseRelationalJobs
        ? preloadClientRelationalJobsBundle(sbCtx, { includeConfirmed: true, includePipeline: true }).catch(() => null)
        : Promise.resolve(null),
      getExternalSheetLinksMapForClient(sbCtx.clientId).catch(() => ({ byJobId: {}, byTabRow: {} })),
      preloadClientRelationalMasterBundle(sbCtx, { tables: ["invoices"] }).catch(() => null),
      loadIgnoredAccountingItemsForClient(sbCtx.clientId, { itemType: "invoice" }).catch(() => []),
      import("./supabaseClient.js")
        .then(({ getSupabaseAdmin }) => {
          const sb = getSupabaseAdmin();
          return sb ? loadClientCustomerPaymentStats(sb, { clientId: sbCtx.clientId }) : {};
        })
        .catch(() => ({})),
      import("./supabaseClient.js")
        .then(({ getSupabaseAdmin }) => {
          const sb = getSupabaseAdmin();
          return sb ? loadClientPaymentTranchesBundle(sb, sbCtx.clientId) : { byInvoiceId: new Map() };
        })
        .catch(() => ({ byInvoiceId: new Map() })),
      loadClientMatchingLearningBundle(null, { clientId: sbCtx.clientId }).catch(() => null),
    ]);

    tki = tkiRes;
    learnedBundle = isSmartMatchingEnabled(tkiRes) ? lmRes : null;
    ignoredInvoices = Array.isArray(ignoredInvRes) ? ignoredInvRes : [];
    customerPaymentStats = payStatsRes || {};
    tranchesBundleRes = trRes || { byInvoiceId: new Map() };
    invFormatRule = String(tki?.automation_config?.invoiceNumberFormatting || "").trim();

    if (relBundleRes) {
      const hasConf = Boolean(
        relBundleRes.tabHeaders?.Confirmed || (relBundleRes.jobsByTab?.Confirmed || []).length > 0
      );
      const hasPipe = Boolean(
        relBundleRes.tabHeaders?.Pipeline || (relBundleRes.jobsByTab?.Pipeline || []).length > 0
      );
      const isJobCosting = isJobCostingStyle({
        keyInfoD11: tki?.job_costing_style || "",
        headers: [],
      });
      confirmedJobs = hasConf
        ? buildPortalJobsDirectFromBundle(relBundleRes, "Confirmed", {
            isJobCosting,
            extLinksMap: extLinksRes,
          })
        : [];
      pipelineJobs = hasPipe
        ? buildPortalJobsDirectFromBundle(relBundleRes, "Pipeline", {
            isJobCosting,
            extLinksMap: extLinksRes,
          })
        : [];
      const relInvsByUuid = relBundleRes.relLookup?.invoicesByUuid || null;
      const attachTimingMeta = (jobsList) => {
        if (!relInvsByUuid || !Array.isArray(jobsList)) return jobsList;
        return jobsList.map((job) => {
          if (!job || !Array.isArray(job.invoices) || job.invoices.length === 0) return job;
          return {
            ...job,
            invoices: job.invoices.map((inv) => {
              const relInv = inv?.invoiceUuid ? relInvsByUuid.get(inv.invoiceUuid) : null;
              return relInv ? { ...inv, ...extractJobInvoiceTimingMeta(relInv) } : inv;
            }),
          };
        });
      };
      confirmedJobs = attachTimingMeta(confirmedJobs);
      pipelineJobs = attachTimingMeta(pipelineJobs);
    } else if (sheets && clientSheetId) {
      const { buildPortalKeyDataPayload } = await import("../pages/api/portal/key-data.js");
      const kd = await buildPortalKeyDataPayload({ sheets, clientSheetId, clientName });
      confirmedJobs = kd?.jobs?.confirmed || [];
      pipelineJobs = kd?.jobs?.pipeline || [];
    }

    if (masterBundleRes) {
      const cfg = masterBundleRes.config || {};
      invFormatRule = String(
        tki?.automation_config?.invoiceNumberFormatting ||
        cfg?.inv_app_list_meta?.headerRows?.[0]?.[5] ||
        ""
      ).trim();
      const rawCa1Excl =
        cfg?.inv_comp_controls?.ca1Excl ??
        cfg?.inv_app_list_meta?.headerRows?.[0]?.[78] ??
        "Yes";
      excludeDeleted = String(rawCa1Excl).trim().toLowerCase() !== "no";

      const rawAcctRows = (masterBundleRes.accountingInvoices || []).filter(
        (r) => r && String(r.record_kind || "invoice") === "invoice"
      );
      const accountingTool = String(tki?.accounting_tool || "").trim();
      const baseCurrency = String(tki?.primary_currency || "GBP").trim() || "GBP";

      const fallbackAcctOverrides = getFallbackAccountingOverridesMap(tki);

      accountingInvoices = rawAcctRows.map((rec) => {
        const detail = normalizeAccountingInvoiceDbRow(rec, { accountingTool, baseCurrency });
        const lineItems = Array.isArray(detail?.lineItems) ? detail.lineItems : [];
        const ovMeta = extractAccountingInvoiceOverrideMeta(rec, fallbackAcctOverrides);
        return {
          id: rec.id,
          invoiceId: detail?.invoiceId || rec.external_id || "",
          invoiceNumber: detail?.invoiceNumber || rec.invoice_number || "",
          contactName: detail?.contactName || rec.contact_name || "",
          reference: detail?.reference || rec.reference || "",
          job: String(rec.tracking_category || "").trim(),
          lineSummary: summarizeLineItems(lineItems),
          lineCount: lineItems.length,
          lineItems,
          invoiceType: detail?.type || rec.invoice_type || "ACCREC",
          isCreditNote: Boolean(detail?.isCreditNote),
          issueDate: detail?.issueDate || rec.issue_date || "",
          dueDate: detail?.dueDate || rec.due_date || "",
          fullyPaidDate: detail?.fullyPaidDate || rec.fully_paid_date || "",
          status: detail?.status || rec.status || "",
          currencyCode: detail?.currencyCode || rec.currency_code || "GBP",
          currencyRate: detail?.currencyRate || Number(rec.currency_rate || 1) || 1,
          subTotal: detail?.subTotal ?? Number(rec.sub_total || 0),
          taxTotal: detail?.taxTotal ?? Number(rec.tax_total || 0),
          total: detail?.total ?? Number(rec.total || 0),
          amountPaid: detail?.amountPaid ?? Number(rec.amount_paid || 0),
          amountDue: detail?.amountDue ?? Number(rec.amount_due || 0),
          subTotalGbp: detail?.subTotalGbp ?? Number(rec.sub_total || 0),
          taxTotalGbp: detail?.taxTotalGbp ?? Number(rec.tax_total || 0),
          totalGbp: detail?.totalGbp ?? Number(rec.total || 0),
          amountPaidGbp: detail?.amountPaidGbp ?? Number(rec.amount_paid || 0),
          amountDueGbp: detail?.amountDueGbp ?? Number(rec.amount_due || 0),
          rechargedAmountGbp: detail?.rechargedAmountGbp ?? Number(rec.recharged_amount || 0),
          allocatedInvoiceNumbers: Array.isArray(detail?.allocatedInvoiceNumbers) ? detail.allocatedInvoiceNumbers : [],
          overridePaymentDate: ovMeta.overridePaymentDate,
          overrideNote: ovMeta.overrideNote,
          overrideStatus: ovMeta.overrideStatus,
          overrideSetBy: ovMeta.overrideSetBy,
          overrideSetAt: ovMeta.overrideSetAt,
        };
      });
    }
  } else if (sheets && clientSheetId) {
    const { buildPortalKeyDataPayload } = await import("../pages/api/portal/key-data.js");
    const kd = await buildPortalKeyDataPayload({ sheets, clientSheetId, clientName });
    confirmedJobs = kd?.jobs?.confirmed || [];
    pipelineJobs = kd?.jobs?.pipeline || [];
  }

  const accountingTool = String(tki?.accounting_tool || "None").trim() || "None";
  const { currencySymbol, currencyCode, thousandsSeparator } = resolveCurrencyMeta(tki);
  const tenantVatRate =
    tki?.vat_rate !== null && tki?.vat_rate !== undefined && Number.isFinite(Number(tki.vat_rate))
      ? Number(tki.vat_rate)
      : 0.2;
  const todayYmd = getTodayLocalIsoDate();
  const pulseStartYmd = parseInvoiceDateToYmd(tki?.fy_start_date || tki?.sheet_fy_start_date || "");
  const fyBounds = computeCurrentFyBounds(tki?.fy_start_date || tki?.sheet_fy_start_date || "", todayYmd);

  const expectedPaymentDateMode = resolveExpectedPaymentDateMode(tki);
  const defaultDaysToPay = Number.isFinite(Number(tki?.default_days_to_pay))
    ? Number(tki.default_days_to_pay)
    : 30;
  const stalePushDays = parseStalePushDays(
    tki?.automation_config?.invoices?.stalePushDays,
    DEFAULT_STALE_PUSH_DAYS
  );

  const invoices = assembleUnifiedPortalInvoices({
    confirmedJobs,
    pipelineJobs,
    accountingInvoices,
    invFormatRule,
    excludeDeleted,
    tenantVatRate,
    tenantCurrencyCode: currencyCode,
    thousandsSeparator,
    todayYmd,
    pulseStartYmd,
    ignoredInvoices,
    customerPaymentStats,
    expectedPaymentDateMode,
    defaultDaysToPay,
    stalePushDays,
  });
  const tranchesByInvId = tranchesBundleRes?.byInvoiceId instanceof Map ? tranchesBundleRes.byInvoiceId : new Map();
  const enrichedInvoices = invoices.map((inv) => {
    const allSlotUuids = Array.from(
      new Set([
        inv?.primaryInvoiceUuid,
        ...(Array.isArray(inv?.attachedJobs) ? inv.attachedJobs.flatMap((aj) => [aj?.invoiceUuid, ...(Array.isArray(aj?.slotUuids) ? aj.slotUuids : [])]) : []),
      ].filter(Boolean))
    );
    const trList = inv?.primaryInvoiceUuid ? tranchesByInvId.get(inv.primaryInvoiceUuid) : null;
    if (!Array.isArray(trList) || trList.length === 0) return inv;
    const isMultiSlot =
      allSlotUuids.length > 1 ||
      (Array.isArray(inv?.attachedJobs) && inv.attachedJobs.length > 1) ||
      String(inv?.status || "").toLowerCase().includes("part-paid");
    const settledLegs = trList.filter(isSettledTranche);
    const openLegs = trList.filter((t) => !isSettledTranche(t));
    const paidNet = Math.round(settledLegs.reduce((s, t) => s + (Number(t.amount_net) || 0), 0) * 100) / 100;
    const balNet = Math.round(openLegs.reduce((s, t) => s + (Number(t.amount_net) || 0), 0) * 100) / 100;
    const paidGross = Math.round(settledLegs.reduce((s, t) => s + (Number(t.amount_gross ?? (Number(t.amount_net) || 0) + (Number(t.amount_vat) || 0)) || 0), 0) * 100) / 100;
    const balGross = Math.round(openLegs.reduce((s, t) => s + (Number(t.amount_gross ?? (Number(t.amount_net) || 0) + (Number(t.amount_vat) || 0)) || 0), 0) * 100) / 100;
    const nextOpenLeg = [...openLegs]
      .sort((a, b) => String(a.override_payment_date || a.expected_or_paid_date || "9999-99-99").localeCompare(String(b.override_payment_date || b.expected_or_paid_date || "9999-99-99")))[0] || null;
    const nextOpenDate = nextOpenLeg
      ? String(nextOpenLeg.override_payment_date || nextOpenLeg.expected_or_paid_date || "").trim()
      : "";
    if (isMultiSlot) {
      return {
        ...inv,
        paymentDate: nextOpenDate || inv.paymentDate,
        paymentTranches: trList,
        trancheCount: trList.length,
        openTrancheCount: openLegs.length,
      };
    }
    const totalGross = Math.max(0, Math.round((paidGross + balGross) * 100) / 100);
    const totalNet = Math.max(0, Math.round((paidNet + balNet) * 100) / 100);
    const pctPaid = totalNet > 0.005
      ? Math.max(0, Math.min(100, Math.round((paidNet / totalNet) * 100)))
      : totalGross > 0.005
        ? Math.max(0, Math.min(100, Math.round((paidGross / totalGross) * 100)))
        : 0;
    const derivedStatus = openLegs.length === 0 && settledLegs.length > 0
      ? "Paid"
      : settledLegs.length > 0 && openLegs.length > 0
        ? "Part-paid"
        : inv.status;
    return {
      ...inv,
      status: derivedStatus,
      paymentDate: nextOpenDate || inv.paymentDate,
      paidGrossAmount: paidGross,
      balanceGrossAmount: balGross,
      percentPaid: pctPaid,
      paymentTranches: trList,
      trancheCount: trList.length,
      openTrancheCount: openLegs.length,
      paidNetAmount: paidNet,
      balanceNetAmount: balNet,
    };
  });
  const hasPrePulseInvoices = enrichedInvoices.some((inv) => Boolean(inv?.isPrePulse));

  // Provide raw jobs keyed by job.id so the Invoices detail modal can execute
  // save-job / assign-job-items mutations directly without waiting on /api/portal/key-data
  const jobsById = Object.create(null);
  for (const j of [...confirmedJobs, ...pipelineJobs]) {
    if (j?.id && !Object.prototype.hasOwnProperty.call(jobsById, j.id)) {
      jobsById[j.id] = j;
    }
  }

  return {
    _schemaV: 6,
    _cachedAt: new Date().toISOString(),
    accountingTool,
    hasAccountingIntegration: hasActiveAccountingIntegration(accountingTool),
    crmTool: String(tki?.crm_tool || "None").trim() || "None",
    crmDrives: String(tki?.crm_drives || "NA").trim() || "NA",
    currencySymbol,
    currencyCode,
    thousandsSeparator,
    vatRate: tenantVatRate,
    expectedPaymentDateMode,
    defaultDaysToPay,
    pulseStartYmd,
    hasPrePulseInvoices,
    fyStartYmd: fyBounds.fyStartYmd,
    fyEndYmd: fyBounds.fyEndYmd,
    todayYmd,
    invoices: enrichedInvoices,
    ignoredItems: ignoredInvoices,
    jobsById,
    smartMatchingEnabled: isSmartMatchingEnabled(tki),
    learnedMatchingBundle: serializeLearnedMatchingBundleForClient(learnedBundle),
  };
}
