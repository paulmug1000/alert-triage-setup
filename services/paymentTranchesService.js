// @ts-check
/**
 * ============================================================================
 * UNIFIED 1:N PAYMENT TRANCHES SERVICE (`services/paymentTranchesService.js`)
 * ============================================================================
 * Server-only orchestration service for reading, saving, and resetting
 * canonical `1:N` payment/receipt schedules (`pulse_payment_tranches`) on:
 *   - `ar_invoice`          -> `pulse_job_invoices`
 *   - `ap_job_expense`      -> `pulse_job_expenses`
 *   - `ap_contractor_entry` -> `pulse_contractor_entries`
 *
 * Pre-migration safe via `paymentTranchesSchemaStatus.js` JSONB fallbacks.
 * Keeps parent row timing (`days_to_pay` / `payment_date`), OutgNotes blocks,
 * pure-relational calculations, caches, and the paired Google Sheet Bridge
 * 100% synchronized.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15, 17). Zero `sheetsClient` imports.
 * ============================================================================
 */

import { getSupabaseAdmin } from "./supabaseClient.js";
import { isQuickBooksAccountingTool } from "../utils/accountingProviderRegistry.js";
import { normalizePositiveFxRate, toHomeCurrencyFromProviderRaw, toHomeCurrencyFromStoredDbColumn } from "../utils/accountingFx.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { invalidateClientRelationalMasterCache } from "./relationalMasterService.js";
import { markClientRelationalInputsDirty, recalculateClientPureRelational } from "./calcEngine/pureRelationalCalcEngine.js";
import { scheduleOutboundSheetBridgeSync } from "./clientSheetBridgeService.js";
import { syncOutgoingItemNotesAndTotalsForMonths } from "./contractorCommitmentsService.js";
import {
  buildFallbackEntityTranchesPatch,
  checkPaymentTranchesSchemaStatus,
  extractFallbackEntityTranches,
  getFallbackContractorTranchesMap,
  isMissingPaymentTranchesSchemaError,
} from "./paymentTranchesSchemaStatus.js";
import { isMissingStage7RpcError } from "./stage7SchemaStatus.js";
import {
  MAX_PAYMENT_TRANCHES,
  compileAccountingPaymentsToTranches,
  isSettledTranche,
  normalizePaymentTranches,
  resolveEffectiveTrancheDateYmd,
} from "../utils/paymentTranchesEngine.js";
import {
  addDaysYmd,
  diffDaysYmd,
  normalizePaymentDateYmd,
} from "../utils/expensePaymentDateEngine.js";
import { getTodayLocalIsoDate, toSheetDateFormat } from "../utils/helpers.js";
import { convertAccountingInvoiceAmountToBase } from "./sharedHelpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/paymentTranchesService.js must never run in browser code."
  );
}

const VALID_DOMAINS = new Set(["ar_invoice", "ap_job_expense", "ap_contractor_entry"]);
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function isCreditNoteAcctRow_(acct) {
  if (!acct) return false;
  const invType = String(acct.invoice_type || acct.record_kind || acct.source_type || "").trim().toUpperCase();
  if (invType === "ACCRECCREDIT" || invType === "ACCPAYCREDIT" || invType === "CREDITMEMO" || invType === "CREDIT_NOTE" || invType === "CREDITNOTE") {
    return true;
  }
  const totalVal = Number(acct.total ?? acct.gross_amount ?? 0);
  return Number.isFinite(totalVal) && totalVal < -0.005;
}

function isPartPaidSubSlotStatus_(statusStr) {
  const s = String(statusStr || "").trim().toLowerCase();
  return s.includes("part-paid (received)") || s.includes("part-paid (paid)") || s.includes("part-paid (balance)");
}

function isSettledPartPaidSubSlotStatus_(statusStr) {
  const s = String(statusStr || "").trim().toLowerCase();
  return s.includes("part-paid (received)") || s.includes("part-paid (paid)");
}

function isYesFlag(val) {
  const s = String(val ?? "").trim().toLowerCase();
  return s === "yes" || s === "y" || s === "true" || s === "1";
}

function updateRawBlockPayDate(rawBlock, sheetPayDateStr) {
  const s = String(rawBlock || "");
  if (!s || !sheetPayDateStr) return s;
  if (/\{Pay date:\s*[^}]*\}/i.test(s)) {
    return s.replace(/\{Pay date:\s*[^}]*\}/i, `{Pay date: ${sheetPayDateStr}}`);
  }
  return s;
}

function normalizeDomain(raw) {
  const d = String(raw || "").trim().toLowerCase();
  if (VALID_DOMAINS.has(d)) return d;
  if (d === "invoice" || d === "ar") return "ar_invoice";
  if (d === "expense" || d === "direct_cost" || d === "job_expense") return "ap_job_expense";
  if (d === "contractor" || d === "contractor_entry") return "ap_contractor_entry";
  return "";
}

function parentFkCol(domain) {
  if (domain === "ar_invoice") return "job_invoice_id";
  if (domain === "ap_job_expense") return "job_expense_id";
  return "contractor_entry_id";
}

async function patchContractorTranchesFallback(supabase, clientId, contractorEntryId, tranches) {
  const { data: rows } = await supabase
    .from("tenant_key_info")
    .select("key_info_extra")
    .eq("client_id", clientId)
    .limit(1);
  const currentExtra =
    rows?.[0]?.key_info_extra && typeof rows[0].key_info_extra === "object"
      ? { ...rows[0].key_info_extra }
      : {};
  const map =
    currentExtra.contractorPaymentTranches && typeof currentExtra.contractorPaymentTranches === "object"
      ? { ...currentExtra.contractorPaymentTranches }
      : {};
  if (!PROTOTYPE_KEYS.has(String(contractorEntryId))) {
    if (Array.isArray(tranches) && tranches.length > 0) map[contractorEntryId] = tranches;
    else delete map[contractorEntryId];
  }
  currentExtra.contractorPaymentTranches = map;
  const { error } = await supabase
    .from("tenant_key_info")
    .update({ key_info_extra: currentExtra })
    .eq("client_id", clientId);
  if (error) throw new Error(`Failed saving contractor tranche fallback: ${error.message}`);
}

async function loadParentAndAccounting(supabase, clientId, domain, { jobInvoiceId, jobExpenseId, contractorEntryId, invoiceRef, externalAppId }, status) {
  if (domain === "ar_invoice") {
    let parent = null;
    if (jobInvoiceId) {
      const { data } = await supabase
        .from("pulse_job_invoices")
        .select("id, client_id, job_id, accounting_invoice_id, invoice_ref, status, amount, of_which_recharged, send_date, days_to_pay, raw_cells, field_notes")
        .eq("client_id", clientId)
        .eq("id", jobInvoiceId)
        .maybeSingle();
      parent = data || null;
    } else if (invoiceRef) {
      const { data } = await supabase
        .from("pulse_job_invoices")
        .select("id, client_id, job_id, accounting_invoice_id, invoice_ref, status, amount, of_which_recharged, send_date, days_to_pay, raw_cells, field_notes")
        .eq("client_id", clientId)
        .eq("invoice_ref", String(invoiceRef).trim())
        .limit(5);
      parent = (data || [])[0] || null;
    }
    if (!parent) return { parent: null, acct: null, vatApplicable: true };
    let acct = null;
    const baseAcctCols = "id, invoice_number, status, invoice_type, record_kind, sub_total, tax_total, total, amount_paid, amount_due, fully_paid_date, due_date, currency_code, currency_rate";
    const acctCols = status.acctInvoicesPaymentsReady ? `${baseAcctCols}, payments` : baseAcctCols;
    if (parent.accounting_invoice_id) {
      const { data } = await supabase.from("accounting_invoices").select(acctCols).eq("client_id", clientId).eq("id", parent.accounting_invoice_id).maybeSingle();
      acct = data || null;
    }
    let jobVat = true;
    let jobTabType = "confirmed";
    if (parent.job_id) {
      const { data: jobRow } = await supabase.from("pulse_jobs").select("vat_applicable, tab_type").eq("client_id", clientId).eq("id", parent.job_id).maybeSingle();
      if (jobRow?.tab_type) jobTabType = String(jobRow.tab_type).toLowerCase();
      if (jobRow && jobRow.vat_applicable !== undefined && jobRow.vat_applicable !== null && String(jobRow.vat_applicable).trim() !== "") {
        jobVat = isYesFlag(jobRow.vat_applicable);
      }
    }
    const vatApplicable =
      parent.vat_applicable !== undefined && parent.vat_applicable !== null && String(parent.vat_applicable).trim() !== ""
        ? isYesFlag(parent.vat_applicable)
        : jobVat;
    return { parent: { ...parent, jobTabType }, acct, vatApplicable };
  }

  if (domain === "ap_job_expense") {
    let parent = null;
    if (jobExpenseId) {
      const { data } = await supabase
        .from("pulse_job_expenses")
        .select("id, client_id, job_id, accounting_direct_cost_id, external_app_id, status, amount, vat_applicable, received_date, days_to_pay, raw_cells, field_notes")
        .eq("client_id", clientId)
        .eq("id", jobExpenseId)
        .maybeSingle();
      parent = data || null;
    } else if (externalAppId) {
      const { data } = await supabase
        .from("pulse_job_expenses")
        .select("id, client_id, job_id, accounting_direct_cost_id, external_app_id, status, amount, vat_applicable, received_date, days_to_pay, raw_cells, field_notes")
        .eq("client_id", clientId)
        .eq("external_app_id", String(externalAppId).trim())
        .limit(5);
      parent = (data || [])[0] || null;
    }
    if (!parent) return { parent: null, acct: null, vatApplicable: true };
    let acct = null;
    const baseAcctCols = "id, external_id, status, source_type, net_amount, vat_amount, gross_amount, amount_paid, amount_due, paid_date, due_date, bill_details, currency_code, currency_rate";
    const acctCols = status.acctDirectCostsPaymentsReady ? `${baseAcctCols}, payments` : baseAcctCols;
    if (parent.accounting_direct_cost_id) {
      const { data } = await supabase.from("accounting_direct_costs").select(acctCols).eq("client_id", clientId).eq("id", parent.accounting_direct_cost_id).maybeSingle();
      acct = data || null;
    }
    let jobTabType = "confirmed";
    if (parent.job_id) {
      const { data: jobRow } = await supabase.from("pulse_jobs").select("tab_type").eq("client_id", clientId).eq("id", parent.job_id).maybeSingle();
      if (jobRow?.tab_type) jobTabType = String(jobRow.tab_type).toLowerCase();
    }
    return { parent: { ...parent, jobTabType }, acct, vatApplicable: isYesFlag(parent.vat_applicable) };
  }

  // ap_contractor_entry
  let parent = null;
  if (contractorEntryId) {
    const { data } = await supabase
      .from("pulse_contractor_entries")
      .select("id, client_id, outgoing_item_id, accounting_direct_cost_id, period_ym, external_app_id, status, amount, received_date, payment_date, description, raw_block")
      .eq("client_id", clientId)
      .eq("id", contractorEntryId)
      .maybeSingle();
    parent = data || null;
  } else if (externalAppId) {
    const { data } = await supabase
      .from("pulse_contractor_entries")
      .select("id, client_id, outgoing_item_id, accounting_direct_cost_id, period_ym, external_app_id, status, amount, received_date, payment_date, description, raw_block")
      .eq("client_id", clientId)
      .eq("external_app_id", String(externalAppId).trim())
      .limit(5);
    parent = (data || [])[0] || null;
  }
  if (!parent) return { parent: null, acct: null, vatApplicable: true };
  let acct = null;
  const baseAcctCols = "id, external_id, status, source_type, net_amount, vat_amount, gross_amount, amount_paid, amount_due, paid_date, due_date, bill_details, currency_code, currency_rate";
  const acctCols = status.acctDirectCostsPaymentsReady ? `${baseAcctCols}, payments` : baseAcctCols;
  if (parent.accounting_direct_cost_id) {
    const { data } = await supabase.from("accounting_direct_costs").select(acctCols).eq("client_id", clientId).eq("id", parent.accounting_direct_cost_id).maybeSingle();
    acct = data || null;
  }
  let vatApplicable = true;
  if (parent.outgoing_item_id) {
    const { data: oi } = await supabase.from("pulse_outgoing_items").select("vat_applicable").eq("client_id", clientId).eq("id", parent.outgoing_item_id).maybeSingle();
    if (oi) vatApplicable = isYesFlag(oi.vat_applicable);
  }
  return { parent, acct, vatApplicable };
}

async function readPersistedTranchesForParent(supabase, clientId, domain, parent, status, tki) {
  if (status.tranchesTableReady) {
    const fk = parentFkCol(domain);
    const { data, error } = await supabase
      .from("pulse_payment_tranches")
      .select(
        "id, domain, job_invoice_id, job_expense_id, contractor_entry_id, accounting_invoice_id, accounting_direct_cost_id, external_payment_id, tranche_index, tranche_kind, amount_net, amount_vat, amount_gross, of_which_recharged, expected_or_paid_date, override_payment_date, status, notes"
      )
      .eq("client_id", clientId)
      .eq("domain", domain)
      .eq(fk, parent.id)
      .order("tranche_index", { ascending: true })
      .order("id", { ascending: true })
      .limit(100);
    if (!error && Array.isArray(data)) return data;
    if (error && !isMissingPaymentTranchesSchemaError(error)) {
      throw new Error(`Failed loading payment tranches: ${error.message}`);
    }
  }
  if (domain === "ap_contractor_entry") {
    const fbMap = getFallbackContractorTranchesMap(tki);
    return Array.isArray(fbMap[parent.id]) ? fbMap[parent.id] : [];
  }
  return extractFallbackEntityTranches(parent);
}

/**
 * Loads canonical payment tranches + paid/remaining summary for a single
 * invoice, job expense, or contractor bill. Synthesizes an accurate preview
 * from accounting partial payments if no rows have been persisted yet.
 *
 * @param {object} params
 * @param {string} [params.clientId]
 * @param {string} [params.clientSheetId]
 * @param {string} [params.clientName]
 * @param {string} params.domain
 * @param {string | null} [params.jobInvoiceId]
 * @param {string | null} [params.jobExpenseId]
 * @param {string | null} [params.contractorEntryId]
 * @param {string} [params.invoiceRef]
 * @param {string} [params.externalAppId]
 */
export async function getEntityPaymentTranches({
  clientId = "",
  clientSheetId = "",
  clientName = "",
  domain: rawDomain,
  jobInvoiceId = null,
  jobExpenseId = null,
  contractorEntryId = null,
  invoiceRef = "",
  externalAppId = "",
}) {
  const domain = normalizeDomain(rawDomain);
  if (!domain) throw new Error("Invalid payment schedule domain.");

  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Database is not configured.");
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId || clientId,
    clientName,
  });
  if (!sbCtx?.clientId) throw new Error("Client workspace could not be resolved.");
  const cid = sbCtx.clientId;
  const todayYmd = getTodayLocalIsoDate();

  const [status, tki] = await Promise.all([
    checkPaymentTranchesSchemaStatus({ supabase }),
    loadTenantKeyInfo(cid, { supabase }).catch(() => null),
  ]);
  const vatRate = Number.isFinite(Number(tki?.vat_rate)) ? Number(tki.vat_rate) : 0.2;

  const { parent, acct, vatApplicable } = await loadParentAndAccounting(
    supabase,
    cid,
    domain,
    { jobInvoiceId, jobExpenseId, contractorEntryId, invoiceRef, externalAppId },
    status
  );
  if (!parent) {
    return {
      success: true,
      found: false,
      domain,
      parentId: null,
      tranches: [],
      paidNetAmount: 0,
      balanceNetAmount: 0,
      paidGrossAmount: 0,
      balanceGrossAmount: 0,
      sumNetAmount: 0,
      sumDiffNet: 0,
      sumMatchesParent: true,
      settledCount: 0,
      openCount: 0,
      nextOpenDateYmd: "",
    };
  }

  const persisted = await readPersistedTranchesForParent(supabase, cid, domain, parent, status, tki);
  const parentNet = ROUND2(Number(parent.amount) || 0);
  const parentRech = domain === "ar_invoice" ? ROUND2(Number(parent.of_which_recharged) || 0) : 0;

  let summary;
  if (persisted.length > 0) {
    summary = normalizePaymentTranches(persisted, {
      parentNetAmount: parentNet,
      vatRate,
      vatApplicable,
      parentRecharged: parentRech,
      todayYmd,
    });
  } else if (
    acct &&
    !isPartPaidSubSlotStatus_(parent.status) &&
    Number(acct.amount_paid) > 0.01 &&
    Number(acct.amount_due) > 0.01 &&
    String(acct.status || "").toUpperCase() !== "PAID"
  ) {
    const rawPays = Array.isArray(acct.payments)
      ? acct.payments
      : Array.isArray(acct.bill_details?.payments)
        ? acct.bill_details.payments
        : [];
    const baseCurrency = String(tki?.primary_currency || tki?.currency_code || "GBP").trim().toUpperCase() || "GBP";
    const acctTool = String(tki?.accounting_tool || "").trim();
    const acctCurr = String(acct.bill_details?.parentTotals?.currencyCode || acct.currency_code || baseCurrency)
      .replace(/^'/, "")
      .trim()
      .toUpperCase() || baseCurrency;
    const acctRate = normalizePositiveFxRate(acct.bill_details?.parentTotals?.currencyRate ?? acct.currency_rate);
    const isQbCost =
      domain !== "ar_invoice" &&
      (isQuickBooksAccountingTool(acctTool) ||
        String(acct.bill_details?.provider || "").trim().toLowerCase() === "quickbooks" ||
        /quickbooks/i.test(String(acct.source_type || "")));
    const effProviderTool = isQbCost || isQuickBooksAccountingTool(acctTool) ? "quickbooks" : (acctTool || "xero");
    const toBaseAmt = (val, colName = "") => {
      const n = Number(val) || 0;
      if (domain === "ar_invoice") {
        return convertAccountingInvoiceAmountToBase(n, {
          currencyCode: acctCurr,
          baseCurrency,
          currencyRate: acctRate,
          accountingTool: acctTool,
          invoiceType: acct.invoice_type || "",
        });
      }
      if (acctCurr === baseCurrency || acctRate === 1) return ROUND2(n);
      if (colName) {
        return toHomeCurrencyFromStoredDbColumn(n, {
          table: "accounting_direct_costs",
          column: colName,
          tool: effProviderTool,
          rate: acctRate,
        });
      }
      return toHomeCurrencyFromProviderRaw(n, acctRate, effProviderTool);
    };
    const rawGrossVal = domain === "ar_invoice" ? acct.total : (acct.gross_amount ?? acct.total);
    const rawTaxVal = domain === "ar_invoice" ? acct.tax_total : (acct.vat_amount ?? acct.tax_total);
    const rawAcctTotal = rawGrossVal !== null && rawGrossVal !== undefined && rawGrossVal !== "" ? Number(rawGrossVal) : NaN;
    const rawAcctTax = rawTaxVal !== null && rawTaxVal !== undefined && rawTaxVal !== "" ? Number(rawTaxVal) : NaN;
    const parentGross = Number.isFinite(rawAcctTotal) && Math.abs(rawAcctTotal) > 0.005
      ? toBaseAmt(rawAcctTotal, domain === "ar_invoice" ? "" : "gross_amount")
      : Number.isFinite(rawAcctTax)
        ? ROUND2(parentNet + toBaseAmt(rawAcctTax, domain === "ar_invoice" ? "" : "vat_amount"))
        : ROUND2(parentNet * (vatApplicable ? 1 + vatRate : 1));
    // Per-payment entries in `acct.payments` / `acct.bill_details.payments` are stored in native foreign currency across all 4 providers.
    const basePayments = rawPays.map((p) => {
      if (!p || typeof p !== "object") return p;
      const pRate = normalizePositiveFxRate(p.currencyRate ?? p.CurrencyRate ?? acctRate);
      const pAmt = p.amount !== undefined
        ? (acctCurr !== baseCurrency && pRate !== 1
            ? toHomeCurrencyFromProviderRaw(p.amount, pRate, effProviderTool)
            : ROUND2(Number(p.amount) || 0))
        : p.amount;
      return { ...p, amount: pAmt };
    });
    const remDueYmd =
      normalizePaymentDateYmd(acct.due_date || "") ||
      (domain === "ap_contractor_entry"
        ? normalizePaymentDateYmd(parent.payment_date || "")
        : addDaysYmd(
            normalizePaymentDateYmd(domain === "ar_invoice" ? parent.send_date : parent.received_date),
            Number(parent.days_to_pay) || 30
          ));
    summary = compileAccountingPaymentsToTranches({
      parentNetAmount: parentNet,
      parentGrossAmount: parentGross,
      parentRecharged: parentRech,
      vatRate,
      vatApplicable,
      payments: basePayments,
      amountPaidGross: toBaseAmt(acct.amount_paid, domain === "ar_invoice" ? "" : "amount_paid"),
      amountDueGross: toBaseAmt(acct.amount_due),
      fallbackPaidDateYmd: normalizePaymentDateYmd(acct.fully_paid_date || acct.paid_date || ""),
      remainingDueDateYmd: remDueYmd,
      todayYmd,
    });
  } else {
    summary = normalizePaymentTranches([], {
      parentNetAmount: parentNet,
      vatRate,
      vatApplicable,
      parentRecharged: parentRech,
      todayYmd,
    });
  }

  return {
    success: true,
    found: true,
    domain,
    parentId: parent.id,
    parentStatus: String(parent.status || "").trim(),
    parentNetAmount: parentNet,
    vatApplicable,
    vatRate,
    schemaReady: status.tranchesTableReady,
    ...summary,
  };
}

/**
 * Saves or resets the `1:N` payment/receipt schedule on a canonical invoice,
 * job expense, or contractor bill. Locked `actual_settled` tranches are always
 * preserved. Updates parent `days_to_pay` / `payment_date`, recalculates
 * cashflow, and schedules outbound Google Sheet Bridge sync.
 *
 * @param {object} params
 * @param {any} params.sessionUser
 * @param {string} [params.clientId]
 * @param {string} [params.clientSheetId]
 * @param {string} [params.clientName]
 * @param {string} params.domain
 * @param {string | null} [params.jobInvoiceId]
 * @param {string | null} [params.jobExpenseId]
 * @param {string | null} [params.contractorEntryId]
 * @param {import("../types/pulse-domain.js").PaymentTrancheInput[]} [params.tranches]
 * @param {string} [params.mode]
 */
export async function saveEntityPaymentTranches({
  sessionUser,
  clientId = "",
  clientSheetId = "",
  clientName = "",
  domain: rawDomain,
  jobInvoiceId = null,
  jobExpenseId = null,
  contractorEntryId = null,
  tranches = [],
  mode = "save",
}) {
  const domain = normalizeDomain(rawDomain);
  if (!domain) throw new Error("Invalid payment schedule domain.");

  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Database is not configured.");
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId || clientId,
    clientName,
  });
  if (!sbCtx?.clientId) throw new Error("Client workspace could not be resolved.");
  const cid = sbCtx.clientId;
  const resolvedClientName = sbCtx.clientName || clientName;
  const actor = String(sessionUser?.email || sessionUser?.name || "Portal user").slice(0, 120);
  const todayYmd = getTodayLocalIsoDate();

  const [status, tki] = await Promise.all([
    checkPaymentTranchesSchemaStatus({ supabase }),
    loadTenantKeyInfo(cid, { supabase }).catch(() => null),
  ]);
  const vatRate = Number.isFinite(Number(tki?.vat_rate)) ? Number(tki.vat_rate) : 0.2;

  const { parent, acct, vatApplicable } = await loadParentAndAccounting(
    supabase,
    cid,
    domain,
    { jobInvoiceId, jobExpenseId, contractorEntryId, invoiceRef: "", externalAppId: "" },
    status
  );
  if (!parent) throw new Error("Could not find the target invoice or bill.");

  const stLower = String(parent.status || "").trim().toLowerCase();
  if (stLower === "paid" || stLower === "complete") {
    throw new Error("Cannot modify payment instalments on a fully paid item.");
  }
  if (isSettledPartPaidSubSlotStatus_(stLower)) {
    throw new Error("Cannot modify payment instalments on a part-paid received or paid entry.");
  }
  const extUpper = String(parent.external_app_id || parent.invoice_ref || "").trim().toUpperCase();
  if (extUpper.startsWith("PLACE-COMM-")) {
    throw new Error("Cannot split system-managed commission entries.");
  }

  const parentNet = ROUND2(Number(parent.amount) || 0);
  const parentRech = domain === "ar_invoice" ? ROUND2(Number(parent.of_which_recharged) || 0) : 0;
  if (parentNet < -0.005 || isCreditNoteAcctRow_(acct)) {
    throw new Error("Payment instalments cannot be configured on credit notes.");
  }
  if (Math.abs(parentNet) < 0.01) {
    throw new Error("Cannot configure instalments for a zero-value item.");
  }

  const existing = await readPersistedTranchesForParent(supabase, cid, domain, parent, status, tki);
  const lockedSettled = existing.filter(isSettledTranche);

  let nextNormalized;
  if (mode === "clear" || mode === "reset") {
    if (lockedSettled.length > 0) {
      const settledNet = ROUND2(lockedSettled.reduce((s, t) => s + (Number(t.amount_net ?? t.amountNet) || 0), 0));
      const remNet = ROUND2(parentNet - settledNet);
      const baseDueYmd =
        normalizePaymentDateYmd(acct?.due_date || "") ||
        (domain === "ap_contractor_entry"
          ? normalizePaymentDateYmd(parent.payment_date || "")
          : addDaysYmd(
              normalizePaymentDateYmd(domain === "ar_invoice" ? parent.send_date : parent.received_date),
              Number(parent.days_to_pay) || 30
            )) ||
        todayYmd;
      const openList =
        Math.abs(remNet) > 0.01
          ? [
              {
                trancheKind: "remaining_balance",
                amountNet: remNet,
                expectedOrPaidDate: baseDueYmd,
                status: "scheduled",
                notes: "Remaining balance",
              },
            ]
          : [];
      nextNormalized = normalizePaymentTranches([...lockedSettled, ...openList], {
        parentNetAmount: parentNet,
        vatRate,
        vatApplicable,
        parentRecharged: parentRech,
        todayYmd,
      });
    } else {
      nextNormalized = normalizePaymentTranches([], {
        parentNetAmount: parentNet,
        vatRate,
        vatApplicable,
        parentRecharged: parentRech,
        todayYmd,
      });
    }
  } else {
    if (!Array.isArray(tranches) || tranches.length === 0) {
      throw new Error("Please include at least one payment instalment.");
    }
    if (tranches.length > MAX_PAYMENT_TRANCHES) {
      throw new Error(`A payment schedule can contain at most ${MAX_PAYMENT_TRANCHES} instalments.`);
    }
    const openInput = tranches.filter((t) => !isSettledTranche(t));
    for (const leg of openInput) {
      const d = normalizePaymentDateYmd(leg.overridePaymentDate || leg.expectedOrPaidDate);
      if (!d) throw new Error("Every instalment must have a valid date (YYYY-MM-DD).");
      const a = ROUND2(Number(leg.amountNet) || 0);
      if (Math.abs(a) < 0.01) throw new Error("Every instalment must have a non-zero amount.");
      if (Math.sign(a) !== Math.sign(parentNet)) {
        throw new Error("Instalment amounts must match the sign of the parent invoice or bill.");
      }
    }

    nextNormalized = normalizePaymentTranches([...lockedSettled, ...openInput], {
      parentNetAmount: parentNet,
      vatRate,
      vatApplicable,
      parentRecharged: parentRech,
      todayYmd,
    });
    if (!nextNormalized.sumMatchesParent) {
      throw new Error(
        `Instalment amounts must sum to ${parentNet.toFixed(2)} (currently ${nextNormalized.sumNetAmount.toFixed(2)}, difference ${nextNormalized.sumDiffNet.toFixed(2)}).`
      );
    }
  }

  const fk = parentFkCol(domain);
  const rowsToPersist = nextNormalized.tranches.map((t) => ({
    client_id: cid,
    client_name: resolvedClientName,
    domain,
    job_invoice_id: domain === "ar_invoice" ? parent.id : null,
    job_expense_id: domain === "ap_job_expense" ? parent.id : null,
    contractor_entry_id: domain === "ap_contractor_entry" ? parent.id : null,
    accounting_invoice_id: domain === "ar_invoice" ? parent.accounting_invoice_id || acct?.id || null : null,
    accounting_direct_cost_id: domain !== "ar_invoice" ? parent.accounting_direct_cost_id || acct?.id || null : null,
    external_payment_id: t.externalPaymentId || "",
    tranche_index: t.trancheIndex,
    tranche_kind: t.trancheKind,
    amount_net: t.amountNet,
    amount_vat: t.amountVat,
    amount_gross: t.amountGross,
    of_which_recharged: t.ofWhichRecharged,
    expected_or_paid_date: t.expectedOrPaidDate,
    override_payment_date: t.overridePaymentDate,
    status: t.status,
    notes: t.notes,
    created_by: actor,
  }));

  const prevTrancheSnapshots = Array.isArray(existing) ? existing.map((t) => ({ ...t })) : [];
  let usedRpcReplace = false;
  let wroteTranchesDirect = false;
  const restorePrevTranches_ = async () => {
    try {
      if (status.tranchesTableReady) {
        const { error: rbDelErr } = await supabase.from("pulse_payment_tranches").delete().eq("client_id", cid).eq("domain", domain).eq(fk, parent.id);
        if (rbDelErr) console.warn("[paymentTranchesService] Rollback delete warning:", rbDelErr.message);
        if (prevTrancheSnapshots.length > 0) {
          const { error: rbInsErr } = await supabase.from("pulse_payment_tranches").insert(
            prevTrancheSnapshots.map((t) => ({
              client_id: cid,
              client_name: t.client_name ?? resolvedClientName,
              domain: t.domain || domain,
              job_invoice_id: t.job_invoice_id ?? (domain === "ar_invoice" ? parent.id : null),
              job_expense_id: t.job_expense_id ?? (domain === "ap_job_expense" ? parent.id : null),
              contractor_entry_id: t.contractor_entry_id ?? (domain === "ap_contractor_entry" ? parent.id : null),
              accounting_invoice_id: t.accounting_invoice_id ?? null,
              accounting_direct_cost_id: t.accounting_direct_cost_id ?? null,
              external_payment_id: t.external_payment_id || "",
              tranche_index: t.tranche_index ?? 0,
              tranche_kind: t.tranche_kind || "scheduled_instalment",
              amount_net: t.amount_net ?? 0,
              amount_vat: t.amount_vat ?? 0,
              amount_gross: t.amount_gross ?? 0,
              of_which_recharged: t.of_which_recharged ?? 0,
              expected_or_paid_date: t.expected_or_paid_date || "",
              override_payment_date: t.override_payment_date || "",
              status: t.status || "scheduled",
              notes: t.notes || "",
              created_by: t.created_by || "",
            }))
          );
          if (rbInsErr) console.warn("[paymentTranchesService] Rollback restore warning:", rbInsErr.message);
        }
      } else if (domain === "ap_contractor_entry") {
        await patchContractorTranchesFallback(supabase, cid, parent.id, prevTrancheSnapshots);
      } else {
        const tableName = domain === "ar_invoice" ? "pulse_job_invoices" : "pulse_job_expenses";
        const rbPatch = buildFallbackEntityTranchesPatch(prevTrancheSnapshots, parent.field_notes);
        const { error: rbFbErr } = await supabase.from(tableName).update(rbPatch).eq("client_id", cid).eq("id", parent.id);
        if (rbFbErr) console.warn("[paymentTranchesService] Rollback fallback warning:", rbFbErr.message);
      }
    } catch (rbErr) {
      console.error("[paymentTranchesService] Rollback warning:", rbErr?.message || rbErr);
    }
  };

  // Precompute parent row timing patch so Migration 0081 commits tranches + parent atomically
  const isClearOrEmptyOpen =
    mode === "clear" ||
    mode === "reset" ||
    !Array.isArray(nextNormalized.tranches) ||
    nextNormalized.tranches.every((t) => isSettledTranche(t));
  const defaultTenantDays = Number.isFinite(Number(tki?.default_days_to_pay))
    ? Math.max(0, Math.round(Number(tki.default_days_to_pay)))
    : 30;
  const acctDueYmd = normalizePaymentDateYmd(acct?.due_date || "");
  const nextPayYmd = nextNormalized.nextOpenDateYmd || "";
  let parentPatch = null;
  const syncTabs = [];
  if (domain === "ar_invoice") {
    const sendYmd = normalizePaymentDateYmd(parent.send_date);
    const effectiveYmd = nextPayYmd || (isClearOrEmptyOpen ? acctDueYmd : "");
    const nextDays = effectiveYmd && sendYmd
      ? Math.max(0, Math.round(diffDaysYmd(sendYmd, effectiveYmd)))
      : isClearOrEmptyOpen
        ? defaultTenantDays
        : null;
    if (nextDays !== null) {
      const nextRawCells = Array.isArray(parent.raw_cells) ? [...parent.raw_cells] : [];
      if (nextRawCells.length > 0) {
        while (nextRawCells.length <= 3) nextRawCells.push("");
        nextRawCells[3] = nextDays;
      }
      parentPatch = {
        days_to_pay: nextDays,
        ...(nextRawCells.length > 0 ? { raw_cells: nextRawCells } : {}),
      };
    }
    syncTabs.push(String(parent?.jobTabType || parent?.tab_type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed");
  } else if (domain === "ap_job_expense") {
    const recYmd = normalizePaymentDateYmd(parent.received_date);
    const effectiveYmd = nextPayYmd || (isClearOrEmptyOpen ? acctDueYmd : "");
    const nextDays = effectiveYmd && recYmd
      ? Math.max(0, Math.round(diffDaysYmd(recYmd, effectiveYmd)))
      : isClearOrEmptyOpen
        ? defaultTenantDays
        : null;
    if (nextDays !== null) {
      const nextRawCells = Array.isArray(parent.raw_cells) ? [...parent.raw_cells] : [];
      if (nextRawCells.length > 0) {
        while (nextRawCells.length <= 4) nextRawCells.push("");
        nextRawCells[4] = nextDays;
      }
      parentPatch = {
        days_to_pay: nextDays,
        ...(nextRawCells.length > 0 ? { raw_cells: nextRawCells } : {}),
      };
    }
    syncTabs.push(String(parent?.jobTabType || parent?.tab_type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed");
  } else {
    const effectivePayYmd =
      nextPayYmd ||
      (isClearOrEmptyOpen
        ? acctDueYmd ||
          addDaysYmd(normalizePaymentDateYmd(parent.received_date), defaultTenantDays) ||
          normalizePaymentDateYmd(parent.payment_date || "")
        : "");
    if (effectivePayYmd) {
      const sheetPay = toSheetDateFormat(effectivePayYmd) || effectivePayYmd;
      parentPatch = {
        payment_date: sheetPay,
        raw_block: updateRawBlockPayDate(parent.raw_block, sheetPay),
      };
    }
    syncTabs.push("Outgoings", "OutgNotes");
  }

  let usedAtomicCombinedRpc = false;
  if (status.tranchesTableReady) {
    if (typeof supabase.rpc === "function") {
      const combinedRes = await supabase.rpc("replace_payment_tranches_and_parent_tx", {
        p_client_id: cid,
        p_domain: domain,
        p_fk_col: fk,
        p_parent_id: parent.id,
        p_rows: rowsToPersist,
        p_expected_parent_net: parentNet,
        p_enforce_sum: rowsToPersist.length > 0,
        p_parent_patch: parentPatch,
      });
      if (!combinedRes?.error) {
        usedRpcReplace = true;
        usedAtomicCombinedRpc = true;
      } else if (!isMissingStage7RpcError(combinedRes.error)) {
        throw new Error(`Failed saving payment schedule atomically: ${String(combinedRes.error?.message || "")}`);
      } else {
        const rpcRes = await supabase.rpc("replace_payment_tranches_tx", {
          p_client_id: cid,
          p_domain: domain,
          p_fk_col: fk,
          p_parent_id: parent.id,
          p_rows: rowsToPersist,
        });
        if (!rpcRes?.error) {
          usedRpcReplace = true;
        } else if (!isMissingStage7RpcError(rpcRes.error)) {
          throw new Error(`Failed saving payment schedule atomically: ${String(rpcRes.error?.message || "")}`);
        }
      }
    }
    if (!usedRpcReplace) {
      const { error: delErr } = await supabase
        .from("pulse_payment_tranches")
        .delete()
        .eq("client_id", cid)
        .eq("domain", domain)
        .eq(fk, parent.id);
      if (delErr) throw new Error(`Failed clearing previous payment schedule: ${delErr.message}`);
      wroteTranchesDirect = true;
      if (rowsToPersist.length > 0) {
        const { error: insErr } = await supabase.from("pulse_payment_tranches").insert(rowsToPersist);
        if (insErr) {
          await restorePrevTranches_();
          throw new Error(`Failed saving payment schedule: ${insErr.message}`);
        }
      }
    }
  } else if (domain === "ap_contractor_entry") {
    await patchContractorTranchesFallback(supabase, cid, parent.id, rowsToPersist);
    wroteTranchesDirect = true;
  } else {
    const tableName = domain === "ar_invoice" ? "pulse_job_invoices" : "pulse_job_expenses";
    const fbPatch = buildFallbackEntityTranchesPatch(rowsToPersist, parent.field_notes);
    const { error: fbErr } = await supabase
      .from(tableName)
      .update(fbPatch)
      .eq("client_id", cid)
      .eq("id", parent.id);
    if (fbErr) throw new Error(`Failed saving payment schedule fallback: ${fbErr.message}`);
    wroteTranchesDirect = true;
  }

  // Keep parent row effective payment date aligned to earliest open tranche
  try {
    if (!usedAtomicCombinedRpc && parentPatch) {
      if (domain === "ar_invoice") {
        const { error: updErr } = await supabase
          .from("pulse_job_invoices")
          .update(parentPatch)
          .eq("client_id", cid)
          .eq("id", parent.id);
        if (updErr) throw new Error(`Failed updating invoice timing: ${updErr.message}`);
      } else if (domain === "ap_job_expense") {
        const { error: updErr } = await supabase
          .from("pulse_job_expenses")
          .update(parentPatch)
          .eq("client_id", cid)
          .eq("id", parent.id);
        if (updErr) throw new Error(`Failed updating expense timing: ${updErr.message}`);
      } else {
        const { error: updErr } = await supabase
          .from("pulse_contractor_entries")
          .update(parentPatch)
          .eq("client_id", cid)
          .eq("id", parent.id);
        if (updErr) throw new Error(`Failed updating contractor timing: ${updErr.message}`);
      }
    }
    if (domain === "ap_contractor_entry" && parent.outgoing_item_id && parent.period_ym) {
      await syncOutgoingItemNotesAndTotalsForMonths({
        supabase,
        clientId: cid,
        outgoingItemId: parent.outgoing_item_id,
        touchedMonths: [String(parent.period_ym)],
        updateAmounts: false,
      }).catch(() => {});
    }
  } catch (parentErr) {
    if (wroteTranchesDirect || usedRpcReplace) {
      await restorePrevTranches_();
    }
    throw parentErr;
  }

  const isPipeJobParent =
    domain !== "ap_contractor_entry" &&
    String(parent?.jobTabType || parent?.tab_type || "").toLowerCase() === "pipeline";

  try {
    await markClientRelationalInputsDirty(cid).catch(() => {});
    await recalculateClientPureRelational({
      clientId: cid,
      clientName: resolvedClientName,
      persist: true,
      dirtyDomains:
        domain === "ap_contractor_entry"
          ? ["outgoings", "cash"]
          : [isPipeJobParent ? "pipeline" : "confirmed", "cash"],
    });
  } finally {
    invalidateClientRelationalMasterCache(resolvedClientName);
    await invalidatePmaClientCache(
      sbCtx.clientSheetId,
      sbCtx.masterSheetId,
      ["jobs", "invoices", "directcosts", "outgoings", "cash", "views"]
    ).catch(() => {});
  }
  if (syncTabs.length > 0 && sbCtx.clientSheetId && sbCtx.sheetBridgeMode === "live" && resolvedClientName) {
    try {
      scheduleOutboundSheetBridgeSync(resolvedClientName, syncTabs);
    } catch {
      // Non-fatal outbound bridge sync
    }
  }

  return {
    success: true,
    domain,
    parentId: parent.id,
    effectiveNextDateYmd: resolveEffectiveTrancheDateYmd(nextNormalized.tranches.find((t) => !isSettledTranche(t))),
    ...nextNormalized,
  };
}
