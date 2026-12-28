import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseConfigured } from "./supabaseClient.js";
import { isUserAuthorizedForClient } from "./userPermissions.js";
import {
  canonicalizeInvoiceStatus,
  getTodayLocalIsoDate,
  matchesClientName,
  parseVariableRetainerTag,
  sanitizeSpreadsheetTerms,
} from "../utils/helpers.js";
import {
  convertAccountingInvoiceAmountToBase,
  matchInvoiceRowByNumberAndRule,
  normalizeAccountingInvoiceDbRow,
} from "./sharedHelpers.js";
import {
  assembleUnifiedPortalInvoices,
  parseInvoiceDateToYmd,
} from "../utils/portalInvoicesHelpers.js";
import { loadIgnoredAccountingItemsBatchForClients } from "./ignoredAccountingItemsService.js";
import { checkPhase12Stage2SchemaStatus, extractCreditNoteMetaFromInvoiceRow } from "./phase12SchemaStatus.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/alertsOperationalViewsService.js must never run in browser code.");
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_MAP = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};
const EXCLUDED_INVOICE_STATUSES = new Set(["PAID", "VOIDED", "DELETED", "DRAFT", "SUBMITTED"]);

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function resolveCurrencyMeta_(tki) {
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

function parseFlexibleDate_(raw) {
  if (!raw) return null;
  if (raw instanceof Date) {
    if (isNaN(raw.getTime())) return null;
    return new Date(raw.getFullYear(), raw.getMonth(), raw.getDate());
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const utc = new Date(Math.round((raw - 25569) * DAY_MS));
    return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
  }
  const s = String(raw).trim();
  if (!s || /^none$/i.test(s)) return null;
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const num = parseFloat(s);
    if (num > 20000 && num < 90000) {
      const utc = new Date(Math.round((num - 25569) * DAY_MS));
      return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
    }
  }
  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    return new Date(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]));
  }
  const ukMatch = s.match(/^(\d{1,2})[-/\s]([A-Za-z]{3})[-/\s](\d{2,4})$/);
  if (ukMatch) {
    const yr = ukMatch[3].length === 2 ? 2000 + parseInt(ukMatch[3], 10) : parseInt(ukMatch[3], 10);
    const mon = MONTH_MAP[ukMatch[2].toLowerCase()];
    if (mon !== undefined) {
      return new Date(yr, mon, parseInt(ukMatch[1], 10));
    }
  }
  const d = new Date(s);
  if (isNaN(d.getTime())) return null;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function formatIsoDate_(d) {
  if (!d || isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseCnMetaJson_(rawRow) {
  if (!Array.isArray(rawRow) || rawRow.length < 20) return null;
  const rawMeta = rawRow[19];
  if (!rawMeta) return null;
  if (typeof rawMeta === "object" && !Array.isArray(rawMeta)) return rawMeta;
  if (typeof rawMeta === "string" && rawMeta.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawMeta);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function normRef_(val) {
  return String(val ?? "").replace(/^'/, "").replace(/^#/, "").trim().toLowerCase();
}

function normalizeInvoiceRefWithRule_(raw, rule = "") {
  const clean = normRef_(raw).replace(/^0+(?=\d)/, "");
  if (!clean) return "";
  const r = String(rule || "").trim().toLowerCase();
  if (r === "strippre") return clean.replace(/^[^-]+-/, "").replace(/^0+(?=\d)/, "");
  if (r === "right3" || r === "right4" || r === "right5") {
    const n = parseInt(r.replace("right", ""), 10);
    return n > 0 && clean.length >= n ? clean.slice(-n).replace(/^0+(?=\d)/, "") : clean;
  }
  return clean;
}

export function classifyAgingBucket_(daysOverdue) {
  const days = Number(daysOverdue) || 0;
  if (days <= 30) return "1_30";
  if (days <= 60) return "31_60";
  if (days <= 90) return "61_90";
  return "90_plus";
}

/**
 * Pure evaluator for Overdue Invoices tab (Phase 4.2).
 * Enforces Rule 13: strips `sheetRow` and internal coordinates unless `isAdmin === true`.
 */
export function evaluateOverdueInvoicesRows_({
  accountingInvoices = [],
  jobInvoices = [],
  jobsById = new Map(),
  clientMapById = new Map(),
  tenantKeyInfoById = new Map(),
  todayDate = new Date(),
  isAdmin = false,
} = {}) {
  const today = todayDate instanceof Date && !isNaN(todayDate.getTime())
    ? new Date(todayDate.getFullYear(), todayDate.getMonth(), todayDate.getDate())
    : new Date();
  today.setHours(0, 0, 0, 0);

  const jobLookup = jobsById instanceof Map
    ? jobsById
    : new Map(Object.entries(jobsById || {}));
  const clientLookup = clientMapById instanceof Map
    ? clientMapById
    : new Map(Object.entries(clientMapById || {}));
  const tkiLookup = tenantKeyInfoById instanceof Map
    ? tenantKeyInfoById
    : new Map(Object.entries(tenantKeyInfoById || {}));

  const jobInvByAccId = new Map();
  const jobInvByClientRef = new Map();
  const jobInvByClientList = new Map();
  for (const ji of jobInvoices || []) {
    if (!ji || ji.is_placeholder) continue;
    if (ji.accounting_invoice_id && !jobInvByAccId.has(ji.accounting_invoice_id)) {
      jobInvByAccId.set(ji.accounting_invoice_id, ji);
    }
    const r = normRef_(ji.invoice_ref);
    if (r && ji.client_id) {
      const key = `${ji.client_id}|${r}`;
      if (!jobInvByClientRef.has(key)) jobInvByClientRef.set(key, ji);
    }
    if (ji.client_id) {
      if (!jobInvByClientList.has(ji.client_id)) jobInvByClientList.set(ji.client_id, []);
      jobInvByClientList.get(ji.client_id).push(ji);
    }
  }

  const buckets = {
    "1_30": { count: 0, amount: 0 },
    "31_60": { count: 0, amount: 0 },
    "61_90": { count: 0, amount: 0 },
    "90_plus": { count: 0, amount: 0 },
  };
  const items = [];
  let totalAmountDue = 0;

  for (const inv of accountingInvoices || []) {
    if (!inv || typeof inv !== "object") continue;
    if (inv.record_kind && inv.record_kind !== "invoice") continue;

    const invType = String(inv.invoice_type || "").trim().toUpperCase();
    const cnMeta = extractCreditNoteMetaFromInvoiceRow(inv);
    if (invType === "ACCRECCREDIT" || invType === "CREDITMEMO" || cnMeta?.isCreditNote) continue;

    const statusUpper = String(inv.status || "").trim().toUpperCase();
    if (EXCLUDED_INVOICE_STATUSES.has(statusUpper)) continue;

    const rawAmountDue = Number(inv.amount_due) || 0;
    if (!(rawAmountDue > 0.01)) continue;

    const dueParsed = parseFlexibleDate_(inv.due_date);
    if (!dueParsed) continue;
    const daysOverdue = Math.floor((today.getTime() - dueParsed.getTime()) / DAY_MS);
    if (!(daysOverdue >= 1)) continue;

    const agingBucket = classifyAgingBucket_(daysOverdue);
    const clientMeta = clientLookup.get(inv.client_id) || null;
    const clientName = clientMeta?.client_name || inv.client_name || "";
    const clientTki = tkiLookup.get(inv.client_id) || null;
    const invFormatRule = String(clientTki?.automation_config?.invoiceNumberFormatting || "StripPre").trim();
    const clientJobInvs = jobInvByClientList.get(inv.client_id) || [];
    const normInvWithRule = normalizeInvoiceRefWithRule_(inv.invoice_number, invFormatRule);

    const matchedJobInv =
      (inv.id ? jobInvByAccId.get(inv.id) : null) ||
      jobInvByClientRef.get(`${inv.client_id}|${normRef_(inv.invoice_number)}`) ||
      clientJobInvs.find((ji) => {
        const refNorm = normalizeInvoiceRefWithRule_(ji?.invoice_ref, invFormatRule);
        return Boolean(normInvWithRule && refNorm && normInvWithRule === refNorm);
      }) ||
      matchInvoiceRowByNumberAndRule(
        clientJobInvs,
        invFormatRule,
        inv.invoice_number,
        (r) => r?.invoice_ref
      ) ||
      null;
    const linkedJob = matchedJobInv?.job_id ? (jobLookup.get(matchedJobInv.job_id) || null) : null;

    let pulseExpectedPayDate = "";
    const sendParsed = parseFlexibleDate_(matchedJobInv?.send_date);
    const daysToPayNum = matchedJobInv?.days_to_pay !== null && matchedJobInv?.days_to_pay !== undefined
      ? Number(matchedJobInv.days_to_pay)
      : NaN;
    if (sendParsed && Number.isFinite(daysToPayNum)) {
      const exp = new Date(sendParsed.getTime() + Math.round(daysToPayNum) * DAY_MS);
      pulseExpectedPayDate = formatIsoDate_(exp);
    }

    const baseCurrency = String(clientTki?.primary_currency || "GBP").trim().toUpperCase() || "GBP";
    const acctTool = String(clientTki?.accounting_tool || "").trim();
    const docCurrency = String(inv.currency_code || baseCurrency).trim().toUpperCase() || baseCurrency;
    const totalAmt = convertAccountingInvoiceAmountToBase(inv.total, {
      currencyCode: docCurrency,
      baseCurrency,
      currencyRate: inv.currency_rate,
      accountingTool: acctTool,
      invoiceType: inv.invoice_type,
    });
    const amountPaid = convertAccountingInvoiceAmountToBase(inv.amount_paid, {
      currencyCode: docCurrency,
      baseCurrency,
      currencyRate: inv.currency_rate,
      accountingTool: acctTool,
      invoiceType: inv.invoice_type,
    });
    const roundedDue = convertAccountingInvoiceAmountToBase(rawAmountDue, {
      currencyCode: docCurrency,
      baseCurrency,
      currencyRate: inv.currency_rate,
      accountingTool: acctTool,
      invoiceType: inv.invoice_type,
    });
    const nativeAmountDue = Math.round(rawAmountDue * 100) / 100;

    totalAmountDue = Math.round((totalAmountDue + roundedDue) * 100) / 100;
    buckets[agingBucket].count += 1;
    buckets[agingBucket].amount = Math.round((buckets[agingBucket].amount + roundedDue) * 100) / 100;

    const issueParsed = parseFlexibleDate_(inv.issue_date);
    const item = {
      id: inv.id || `${inv.client_id}:${inv.invoice_number || inv.external_id}`,
      clientId: inv.client_id || "",
      clientName,
      invoiceNo: String(inv.invoice_number || "").trim() || String(inv.external_id || "").trim(),
      externalId: String(inv.external_id || "").trim(),
      contactName: String(inv.contact_name || "").trim(),
      endClientName: linkedJob?.customer_name || String(inv.contact_name || "").trim(),
      jobId: linkedJob?.id || matchedJobInv?.job_id || null,
      jobName: linkedJob?.job_name || "",
      projectCode: linkedJob?.project_code || "",
      description: sanitizeSpreadsheetTerms(String(inv.description || "").trim()),
      issueDate: issueParsed ? formatIsoDate_(issueParsed) : String(inv.issue_date || ""),
      dueDate: formatIsoDate_(dueParsed),
      pulseExpectedPayDate,
      daysOverdue,
      agingBucket,
      status: String(inv.status || "").trim(),
      total: totalAmt,
      amountPaid,
      amountDue: roundedDue,
      ...(docCurrency !== baseCurrency ? { nativeAmountDue } : {}),
      currencyCode: docCurrency,
      baseCurrency,
      ...(isAdmin && linkedJob?.sheet_row_num ? { sheetRow: linkedJob.sheet_row_num } : {}),
    };
    items.push(item);
  }

  items.sort((a, b) => (b.daysOverdue - a.daysOverdue) || (b.amountDue - a.amountDue));

  return {
    items,
    summary: {
      totalCount: items.length,
      totalAmountDue,
      buckets,
    },
  };
}

/**
 * Per-client Overdue Invoices evaluator with 100% parity to Data -> Invoices -> By invoice no.
 * Uses `assembleUnifiedPortalInvoices` (pre-Pulse excluded by default, supports both accounting-linked
 * and manual clients, and computes both Net and Gross open balances).
 * Enforces Rule 13: emits zero `sheetRow` or internal spreadsheet identifiers.
 */
export function evaluateOverdueInvoicesByClient_({
  clients = [],
  jobs = [],
  jobInvoices = [],
  accountingInvoices = [],
  tenantKeyInfoById = new Map(),
  ignoredInvoicesByClientId = new Map(),
  todayDate = new Date(),
} = {}) {
  const today = todayDate instanceof Date && !isNaN(todayDate.getTime())
    ? new Date(todayDate.getFullYear(), todayDate.getMonth(), todayDate.getDate())
    : new Date();
  today.setHours(0, 0, 0, 0);
  const todayYmd = formatIsoDate_(today) || getTodayLocalIsoDate();

  const tkiLookup = tenantKeyInfoById instanceof Map
    ? tenantKeyInfoById
    : new Map(Object.entries(tenantKeyInfoById || {}));

  const jobsByClientId = new Map();
  for (const job of jobs || []) {
    if (!job || !job.client_id) continue;
    if (!jobsByClientId.has(job.client_id)) jobsByClientId.set(job.client_id, []);
    jobsByClientId.get(job.client_id).push(job);
  }

  const jobInvoicesByJobId = new Map();
  for (const pji of jobInvoices || []) {
    if (!pji || !pji.job_id) continue;
    if (!jobInvoicesByJobId.has(pji.job_id)) jobInvoicesByJobId.set(pji.job_id, []);
    jobInvoicesByJobId.get(pji.job_id).push(pji);
  }
  for (const list of jobInvoicesByJobId.values()) {
    list.sort(
      (a, b) =>
        (Number(a.row_offset) || 0) - (Number(b.row_offset) || 0) ||
        (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0) ||
        (Number(a.slot_index) || 0) - (Number(b.slot_index) || 0)
    );
  }

  const acctByClientId = new Map();
  for (const rec of accountingInvoices || []) {
    if (!rec || !rec.client_id) continue;
    if (rec.record_kind && rec.record_kind !== "invoice") continue;
    if (!acctByClientId.has(rec.client_id)) acctByClientId.set(rec.client_id, []);
    acctByClientId.get(rec.client_id).push(rec);
  }

  const buckets = {
    "1_30": { count: 0, netAmount: 0, grossAmount: 0, amount: 0 },
    "31_60": { count: 0, netAmount: 0, grossAmount: 0, amount: 0 },
    "61_90": { count: 0, netAmount: 0, grossAmount: 0, amount: 0 },
    "90_plus": { count: 0, netAmount: 0, grossAmount: 0, amount: 0 },
  };

  const byClient = [];
  let totalCount = 0;
  let totalNetAmountDue = 0;
  let totalGrossAmountDue = 0;

  for (const client of clients || []) {
    const clientId = client?.id || "";
    const clientName = String(client?.client_name || client?.clientName || "").trim();
    if (!clientId || !clientName) continue;

    const tki = tkiLookup.get(clientId) || null;
    const { currencySymbol, currencyCode, thousandsSeparator } = resolveCurrencyMeta_(tki);
    const accountingTool = String(tki?.accounting_tool || "None").trim() || "None";
    const connectorState = tki?.connector_state && typeof tki.connector_state === "object" ? tki.connector_state : {};
    const invFormatRule = String(
      tki?.automation_config?.invoiceNumberFormatting ||
      connectorState?.inv_app_list_meta?.headerRows?.[0]?.[5] ||
      ""
    ).trim();
    const rawCa1Excl =
      connectorState?.inv_comp_controls?.ca1Excl ??
      connectorState?.inv_app_list_meta?.headerRows?.[0]?.[78] ??
      "Yes";
    const excludeDeleted = String(rawCa1Excl).trim().toLowerCase() !== "no";
    const tenantVatRate =
      tki?.vat_rate !== null && tki?.vat_rate !== undefined && Number.isFinite(Number(tki.vat_rate))
        ? Number(tki.vat_rate)
        : 0.2;
    const pulseStartYmd = parseInvoiceDateToYmd(tki?.fy_start_date || tki?.sheet_fy_start_date || "");

    const rawAcctRows = acctByClientId.get(clientId) || [];
    const clientAcctRows = rawAcctRows.map((rec) => {
      const detail = normalizeAccountingInvoiceDbRow(rec, { accountingTool, baseCurrency: currencyCode });
      return {
        id: rec.id,
        invoiceId: detail?.invoiceId || rec.external_id || "",
        invoiceNumber: detail?.invoiceNumber || rec.invoice_number || "",
        contactName: detail?.contactName || rec.contact_name || "",
        reference: detail?.reference || rec.reference || "",
        job: String(rec.tracking_category || "").trim(),
        lineSummary: "",
        lineCount: Array.isArray(detail?.lineItems) ? detail.lineItems.length : 0,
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
      };
    });

    const confirmedJobs = [];
    const pipelineJobs = [];
    for (const job of jobsByClientId.get(clientId) || []) {
      const customerName = String(job.customer_name || "").trim();
      const jobName = String(job.job_name || "").trim();
      if (!customerName && !jobName) continue;

      const tabLower = String(job.tab_type || "confirmed").trim().toLowerCase();
      const isConfirmed = tabLower === "confirmed";
      if (!isConfirmed && /^(yes|true|y|1)$/i.test(String(job.copied_to_confirmed || "").trim())) {
        continue;
      }

      const revNum = Number(job.revenue) || 0;
      const dcNum = Number(job.direct_costs) || 0;
      const rechNum = isConfirmed ? (Number(job.recharged_expenses) || 0) : 0;
      const isParent = Math.abs(revNum) > 0.001 || Math.abs(dcNum) > 0.001 || Math.abs(rechNum) > 0.001;
      if (!isParent) continue;

      const projectRetainer = job.job_type || "Project";
      const isRetainer = projectRetainer.toLowerCase().includes("retainer");
      const varRetainerMeta = isRetainer ? parseVariableRetainerTag(job.uneven_split || "") : null;
      const isVariableRetainer = Boolean(isRetainer && varRetainerMeta);

      const jobInvs = (jobInvoicesByJobId.get(job.id) || []).map((pji) => ({
        ref: String(pji.invoice_ref || "").trim(),
        amount: pji.amount,
        sendDate: pji.send_date || "",
        days: pji.days_to_pay ?? 30,
        status: canonicalizeInvoiceStatus(pji.status || ""),
        ofWhichRechgd: isConfirmed ? (pji.of_which_recharged ?? 0) : 0,
        costMonth: isConfirmed ? (pji.cost_month || "") : "",
        isChild: Number(pji.row_offset || 0) > 0,
        invoiceUuid: pji.id,
        accountingInvoiceId: pji.accounting_invoice_id || null,
        description: pji.description || "",
      }));

      const jobObj = {
        id: job.id,
        jobUuid: job.id,
        retainerSeriesId: job.retainer_series_id || null,
        rowNumber: job.sheet_row_num ?? null,
        type: isConfirmed ? "Confirmed" : "Pipeline",
        client: customerName,
        jobName,
        projectRetainer,
        isVariableRetainer,
        varRetainerMeta,
        projectCode: job.project_code || "",
        startDate: job.start_date || "",
        endDate: job.end_date || "",
        noEndDate: Boolean(job.no_end_date),
        vat: job.vat_applicable || "Yes",
        revNum,
        dcNum,
        rechargedExpenses: rechNum,
        invoices: jobInvs,
      };
      if (isConfirmed) confirmedJobs.push(jobObj);
      else pipelineJobs.push(jobObj);
    }

    const unified = assembleUnifiedPortalInvoices({
      confirmedJobs,
      pipelineJobs,
      accountingInvoices: clientAcctRows,
      invFormatRule,
      excludeDeleted,
      tenantVatRate,
      tenantCurrencyCode: currencyCode,
      thousandsSeparator,
      todayYmd,
      pulseStartYmd,
      ignoredInvoices:
        ignoredInvoicesByClientId instanceof Map
          ? (ignoredInvoicesByClientId.get(clientId) || [])
          : [],
    });

    let count = 0;
    let netAmountDue = 0;
    let grossAmountDue = 0;
    let maxDaysOverdue = 0;
    let severeCount = 0;

    for (const inv of unified) {
      if (!inv || inv.isPrePulse || !inv.isOverdue) continue;
      const net = round2_(inv.balanceNetAmount ?? inv.netAmount);
      const gross = round2_(inv.balanceGrossAmount ?? inv.grossAmount);
      const days = Number(inv.overdueDays) || 0;
      const bucketKey = classifyAgingBucket_(days);

      count += 1;
      netAmountDue = round2_(netAmountDue + net);
      grossAmountDue = round2_(grossAmountDue + gross);
      if (days > maxDaysOverdue) maxDaysOverdue = days;
      if (days > 60) severeCount += 1;

      buckets[bucketKey].count += 1;
      buckets[bucketKey].netAmount = round2_(buckets[bucketKey].netAmount + net);
      buckets[bucketKey].grossAmount = round2_(buckets[bucketKey].grossAmount + gross);
      buckets[bucketKey].amount = buckets[bucketKey].grossAmount;
    }

    if (count > 0) {
      totalCount += count;
      totalNetAmountDue = round2_(totalNetAmountDue + netAmountDue);
      totalGrossAmountDue = round2_(totalGrossAmountDue + grossAmountDue);
      byClient.push({
        clientId,
        clientName,
        count,
        netAmountDue,
        grossAmountDue,
        maxDaysOverdue,
        severeCount,
        currencyCode,
        currencySymbol,
        thousandsSeparator,
      });
    }
  }

  byClient.sort(
    (a, b) =>
      (b.maxDaysOverdue - a.maxDaysOverdue) ||
      (b.grossAmountDue - a.grossAmountDue) ||
      a.clientName.localeCompare(b.clientName)
  );

  return {
    byClient,
    summary: {
      totalCount,
      clientCount: byClient.length,
      totalNetAmountDue,
      totalGrossAmountDue,
      totalAmountDue: totalGrossAmountDue,
      buckets,
    },
  };
}

function normalizeLikelihoodPct_(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return 0;
  const s = String(raw).replace("%", "").trim();
  const num = Number(s);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num > 1 ? Math.min(100, num) : Math.min(100, num * 100);
}

/**
 * Pure evaluator for Stale Pipeline jobs (active pipeline jobs whose start date has passed).
 * Enforces Rule 13: omits `sheetRow` from `items` unless `isAdmin === true`, and never emits coordinates in `byClient`.
 */
export function evaluateStalePipelineJobsRows_({
  pipelineJobs = [],
  clientMapById = new Map(),
  tenantKeyInfoById = new Map(),
  todayDate = new Date(),
  isAdmin = false,
} = {}) {
  const today = todayDate instanceof Date && !isNaN(todayDate.getTime())
    ? new Date(todayDate.getFullYear(), todayDate.getMonth(), todayDate.getDate())
    : new Date();
  today.setHours(0, 0, 0, 0);

  const clientLookup = clientMapById instanceof Map
    ? clientMapById
    : new Map(Object.entries(clientMapById || {}));
  const tkiLookup = tenantKeyInfoById instanceof Map
    ? tenantKeyInfoById
    : new Map(Object.entries(tenantKeyInfoById || {}));

  const items = [];
  const clientAggMap = new Map();
  let pastStartDateCount = 0;
  let totalRevenue = 0;
  let totalWeightedRevenue = 0;

  for (const job of pipelineJobs || []) {
    if (!job || typeof job !== "object") continue;
    if (String(job.tab_type || "").toLowerCase() !== "pipeline") continue;
    if (!String(job.customer_name || "").trim() && !String(job.job_name || "").trim()) continue;
    if (/^(yes|true|y|1)$/i.test(String(job.copied_to_confirmed || "").trim())) continue;

    const likelihoodPct = normalizeLikelihoodPct_(job.likelihood_pct);
    if (!(likelihoodPct > 0)) continue;

    const startParsed = parseFlexibleDate_(job.start_date);
    const daysPastStart = startParsed ? Math.floor((today.getTime() - startParsed.getTime()) / DAY_MS) : 0;
    if (!(daysPastStart >= 1)) continue;

    pastStartDateCount++;

    const revenue = round2_(job.revenue);
    const rechargedExpenses = round2_(job.recharged_expenses);
    const totalBillable = round2_(revenue + rechargedExpenses);
    const weightedRevenue = round2_(totalBillable * (likelihoodPct / 100));

    totalRevenue = round2_(totalRevenue + totalBillable);
    totalWeightedRevenue = round2_(totalWeightedRevenue + weightedRevenue);

    const clientMeta = clientLookup.get(job.client_id) || null;
    const clientName = clientMeta?.client_name || job.client_name || "";
    const tki = tkiLookup.get(job.client_id) || null;
    const { currencySymbol, currencyCode, thousandsSeparator } = resolveCurrencyMeta_(tki);

    if (job.client_id && clientName) {
      let agg = clientAggMap.get(job.client_id);
      if (!agg) {
        agg = {
          clientId: job.client_id,
          clientName,
          count: 0,
          totalRevenue: 0,
          totalWeightedRevenue: 0,
          maxDaysPastStart: 0,
          currencyCode,
          currencySymbol,
          thousandsSeparator,
        };
        clientAggMap.set(job.client_id, agg);
      }
      agg.count += 1;
      agg.totalRevenue = round2_(agg.totalRevenue + totalBillable);
      agg.totalWeightedRevenue = round2_(agg.totalWeightedRevenue + weightedRevenue);
      if (daysPastStart > agg.maxDaysPastStart) agg.maxDaysPastStart = daysPastStart;
    }

    items.push({
      id: job.id,
      clientId: job.client_id || "",
      clientName,
      endClientName: String(job.customer_name || "").trim(),
      jobName: String(job.job_name || "").trim(),
      projectCode: String(job.project_code || "").trim(),
      leadOwner: String(job.lead_owner || "").trim(),
      jobType: String(job.job_type || "").trim(),
      startDate: formatIsoDate_(startParsed),
      endDate: String(job.end_date || ""),
      noEndDate: Boolean(job.no_end_date),
      likelihoodPct: round2_(likelihoodPct),
      revenue: totalBillable,
      feeRevenue: revenue,
      rechargedExpenses,
      directCosts: round2_(job.direct_costs),
      weightedRevenue,
      staleReason: "past_start_date",
      daysPastStart,
      daysStale: daysPastStart,
      ...(isAdmin && job.sheet_row_num ? { sheetRow: job.sheet_row_num, tabName: "Pipeline" } : {}),
    });
  }

  items.sort((a, b) => (b.daysPastStart - a.daysPastStart) || (b.weightedRevenue - a.weightedRevenue));
  const byClient = Array.from(clientAggMap.values()).sort(
    (a, b) =>
      (b.maxDaysPastStart - a.maxDaysPastStart) ||
      (b.totalWeightedRevenue - a.totalWeightedRevenue) ||
      a.clientName.localeCompare(b.clientName)
  );

  return {
    items,
    byClient,
    summary: {
      totalCount: items.length,
      clientCount: byClient.length,
      pastStartDateCount,
      totalRevenue,
      totalWeightedRevenue,
    },
  };
}

async function resolveAuthorizedLiveClients_(sessionUser, requestedClientName = "") {
  const sb = getSupabaseAdmin();
  if (!sb || !isSupabaseConfigured()) {
    throw new Error("Supabase is not configured.");
  }
  const isAdmin = Boolean(sessionUser && !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));
  const isGlobal = isAdmin || sessionUser?.assignedClients === "*";

  const { data: liveClients, error: clErr } = await fetchAllPagedRows(
    () => sb.from("clients").select("id, client_name, status").eq("status", "live").order("client_name", { ascending: true }),
    1000
  );
  if (clErr) throw new Error(clErr.message || "Failed to load active clients.");

  const authorized = (liveClients || []).filter(c =>
    isGlobal || isUserAuthorizedForClient(sessionUser, c.client_name)
  );

  const reqClient = String(requestedClientName || "").trim();
  if (reqClient) {
    const match = authorized.find(c => matchesClientName(c.client_name, reqClient));
    if (!match) {
      const err = new Error("Forbidden: Access denied to this client.");
      err.statusCode = 403;
      throw err;
    }
    return { sb, isAdmin, targetClients: [match] };
  }

  return { sb, isAdmin, targetClients: authorized };
}

export async function handleGetOverdueInvoices(req, res, sessionUser) {
  try {
    const params = req.method === "GET" ? (req.query || {}) : (req.body || {});
    const requestedClient = String(params.clientName || "").trim();

    const { sb, targetClients } = await resolveAuthorizedLiveClients_(sessionUser, requestedClient);
    if (targetClients.length === 0) {
      return res.status(200).json({
        success: true,
        byClient: [],
        summary: {
          totalCount: 0,
          clientCount: 0,
          totalNetAmountDue: 0,
          totalGrossAmountDue: 0,
          totalAmountDue: 0,
          buckets: {
            "1_30": { count: 0, netAmount: 0, grossAmount: 0, amount: 0 },
            "31_60": { count: 0, netAmount: 0, grossAmount: 0, amount: 0 },
            "61_90": { count: 0, netAmount: 0, grossAmount: 0, amount: 0 },
            "90_plus": { count: 0, netAmount: 0, grossAmount: 0, amount: 0 },
          },
        },
      });
    }

    const targetClientIds = targetClients.map(c => c.id);
    const p12Status = await checkPhase12Stage2SchemaStatus({ supabase: sb });
    const acctInvCols = p12Status.creditNoteMetaReady
      ? "id, client_id, client_name, external_id, invoice_number, contact_name, description, reference, tracking_category, issue_date, due_date, fully_paid_date, status, invoice_type, record_kind, sub_total, tax_total, total, amount_paid, amount_due, recharged_amount, currency_code, currency_rate, line_items, credit_note_meta, raw_row"
      : "id, client_id, client_name, external_id, invoice_number, contact_name, description, reference, tracking_category, issue_date, due_date, fully_paid_date, status, invoice_type, record_kind, sub_total, tax_total, total, amount_paid, amount_due, recharged_amount, currency_code, currency_rate, line_items, raw_row";

    const [tkiRes, invRes, jobsRes, jiRes] = await Promise.all([
      fetchAllPagedRows(
        () =>
          sb
            .from("tenant_key_info")
            .select("client_id, accounting_tool, primary_currency, currency_symbol, thousands_separator, vat_rate, fy_start_date, sheet_fy_start_date, automation_config, connector_state")
            .in("client_id", targetClientIds)
            .order("client_id", { ascending: true }),
        1000
      ),
      fetchAllPagedRows(
        () =>
          sb
            .from("accounting_invoices")
            .select(acctInvCols)
            .in("client_id", targetClientIds)
            .eq("record_kind", "invoice")
            .order("id", { ascending: true }),
        1000
      ),
      fetchAllPagedRows(
        () =>
          sb
            .from("pulse_jobs")
            .select("id, client_id, client_name, tab_type, retainer_series_id, sheet_row_num, customer_name, job_name, project_code, revenue, direct_costs, recharged_expenses, vat_applicable, job_type, start_date, end_date, no_end_date, uneven_split, copied_to_confirmed")
            .in("client_id", targetClientIds)
            .order("id", { ascending: true }),
        1000
      ),
      fetchAllPagedRows(
        () =>
          sb
            .from("pulse_job_invoices")
            .select("id, client_id, job_id, accounting_invoice_id, slot_order, row_offset, slot_index, amount, invoice_ref, send_date, days_to_pay, status, of_which_recharged, cost_month, description, is_placeholder")
            .in("client_id", targetClientIds)
            .order("id", { ascending: true }),
        1000
      ),
    ]);
    if (invRes.error) throw new Error(invRes.error.message || "Failed to load invoices.");
    if (jobsRes.error) throw new Error(jobsRes.error.message || "Failed to load jobs.");
    if (jiRes.error) throw new Error(jiRes.error.message || "Failed to load job invoices.");

    const tenantKeyInfoById = new Map();
    for (const row of tkiRes?.data || []) {
      if (row?.client_id) tenantKeyInfoById.set(row.client_id, row);
    }

    const ignoredInvoicesByClientId = await loadIgnoredAccountingItemsBatchForClients(targetClientIds, {
      itemType: "invoice",
      supabase: sb,
      tkiByClientId: tenantKeyInfoById,
    }).catch(() => new Map());

    const evaluated = evaluateOverdueInvoicesByClient_({
      clients: targetClients,
      jobs: jobsRes.data || [],
      jobInvoices: jiRes.data || [],
      accountingInvoices: invRes.data || [],
      tenantKeyInfoById,
      ignoredInvoicesByClientId,
      todayDate: new Date(),
    });

    return res.status(200).json({
      success: true,
      summary: evaluated.summary,
      byClient: evaluated.byClient,
    });
  } catch (err) {
    const code = err?.statusCode || 500;
    return res.status(code).json({
      success: false,
      error: code === 403 ? err.message : "Failed to load overdue invoices.",
    });
  }
}

export async function handleGetStalePipelineJobs(req, res, sessionUser) {
  try {
    const params = req.method === "GET" ? (req.query || {}) : (req.body || {});
    const requestedClient = String(params.clientName || "").trim();
    const countOnly = params.countOnly === true || params.countOnly === "true";
    const summaryOnly = params.summaryOnly === true || params.summaryOnly === "true";

    const { sb, isAdmin, targetClients } = await resolveAuthorizedLiveClients_(sessionUser, requestedClient);
    if (targetClients.length === 0) {
      return res.status(200).json({
        success: true,
        ...(countOnly || summaryOnly ? {} : { items: [] }),
        byClient: [],
        summary: {
          totalCount: 0,
          clientCount: 0,
          pastStartDateCount: 0,
          totalRevenue: 0,
          totalWeightedRevenue: 0,
        },
      });
    }

    const clientMapById = new Map(targetClients.map(c => [c.id, c]));
    const targetClientIds = targetClients.map(c => c.id);
    const p12Status = await checkPhase12Stage2SchemaStatus({ supabase: sb });
    const acctInvCols = p12Status.creditNoteMetaReady
      ? "id, client_id, client_name, external_id, invoice_number, contact_name, description, reference, tracking_category, issue_date, due_date, fully_paid_date, status, invoice_type, record_kind, sub_total, tax_total, total, amount_paid, amount_due, recharged_amount, currency_code, currency_rate, line_items, credit_note_meta, raw_row"
      : "id, client_id, client_name, external_id, invoice_number, contact_name, description, reference, tracking_category, issue_date, due_date, fully_paid_date, status, invoice_type, record_kind, sub_total, tax_total, total, amount_paid, amount_due, recharged_amount, currency_code, currency_rate, line_items, raw_row";

    const [jobsRes, tkiRes] = await Promise.all([
      fetchAllPagedRows(
        () =>
          sb
            .from("pulse_jobs")
            .select("id, client_id, client_name, tab_type, sheet_row_num, customer_name, job_name, project_code, lead_owner, revenue, direct_costs, recharged_expenses, job_type, start_date, end_date, no_end_date, likelihood_pct, copied_to_confirmed")
            .in("client_id", targetClientIds)
            .eq("tab_type", "pipeline")
            .order("id", { ascending: true }),
        1000
      ),
      fetchAllPagedRows(
        () =>
          sb
            .from("tenant_key_info")
            .select("client_id, primary_currency, currency_symbol, thousands_separator")
            .in("client_id", targetClientIds)
            .order("client_id", { ascending: true }),
        1000
      ),
    ]);
    if (jobsRes.error) throw new Error(jobsRes.error.message || "Failed to load pipeline jobs.");

    const tenantKeyInfoById = new Map();
    for (const row of tkiRes?.data || []) {
      if (row?.client_id) tenantKeyInfoById.set(row.client_id, row);
    }

    const evaluated = evaluateStalePipelineJobsRows_({
      pipelineJobs: jobsRes.data || [],
      clientMapById,
      tenantKeyInfoById,
      todayDate: new Date(),
      isAdmin,
    });

    return res.status(200).json({
      success: true,
      summary: evaluated.summary,
      byClient: evaluated.byClient,
      ...(countOnly || summaryOnly ? {} : { items: evaluated.items }),
    });
  } catch (err) {
    const code = err?.statusCode || 500;
    return res.status(code).json({
      success: false,
      error: code === 403 ? err.message : "Failed to load stale pipeline jobs.",
    });
  }
}
