import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseConfigured } from "./supabaseClient.js";
import { isUserAuthorizedForClient } from "./userPermissions.js";
import { matchesClientName, sanitizeSpreadsheetTerms } from "../utils/helpers.js";
import { convertAccountingInvoiceAmountToBase, matchInvoiceRowByNumberAndRule } from "./sharedHelpers.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/alertsOperationalViewsService.js must never run in browser code.");
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_MAP = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};
const EXCLUDED_INVOICE_STATUSES = new Set(["PAID", "VOIDED", "DELETED", "DRAFT", "SUBMITTED"]);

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
    const cnMeta = parseCnMetaJson_(inv.raw_row);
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

function normalizeLikelihoodPct_(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === "") return 0;
  const s = String(raw).replace("%", "").trim();
  const num = Number(s);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return num > 1 ? Math.min(100, num) : Math.min(100, num * 100);
}

/**
 * Pure evaluator for Stale Pipeline tab (Phase 4.4).
 * Enforces Rule 13: omits `sheetRow` unless `isAdmin === true`.
 */
export function evaluateStalePipelineJobsRows_({
  pipelineJobs = [],
  clientMapById = new Map(),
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

  const items = [];
  let pastStartDateCount = 0;
  let untouched30dCount = 0;
  let totalRevenue = 0;
  let totalWeightedRevenue = 0;

  for (const job of pipelineJobs || []) {
    if (!job || typeof job !== "object") continue;
    if (String(job.tab_type || "").toLowerCase() !== "pipeline") continue;
    if (/^(yes|true|y|1)$/i.test(String(job.copied_to_confirmed || "").trim())) continue;

    const likelihoodPct = normalizeLikelihoodPct_(job.likelihood_pct);
    if (!(likelihoodPct > 0)) continue;

    const startParsed = parseFlexibleDate_(job.start_date);
    const daysPastStart = startParsed ? Math.floor((today.getTime() - startParsed.getTime()) / DAY_MS) : 0;
    const isPastStart = daysPastStart >= 1;

    const updatedRef = job.updated_at || job.created_at || "";
    const updatedParsed = updatedRef ? new Date(updatedRef) : null;
    const updatedMidnight = updatedParsed && !isNaN(updatedParsed.getTime())
      ? new Date(updatedParsed.getFullYear(), updatedParsed.getMonth(), updatedParsed.getDate())
      : null;
    const daysUntouched = updatedMidnight ? Math.floor((today.getTime() - updatedMidnight.getTime()) / DAY_MS) : 0;
    const isUntouched30d = daysUntouched > 30;

    if (!isPastStart && !isUntouched30d) continue;

    const staleReason = isPastStart && isUntouched30d
      ? "both"
      : (isPastStart ? "past_start_date" : "untouched_30d");
    const daysStale = Math.max(isPastStart ? daysPastStart : 0, isUntouched30d ? daysUntouched : 0);

    if (isPastStart) pastStartDateCount++;
    if (isUntouched30d) untouched30dCount++;

    const revenue = Math.round((Number(job.revenue) || 0) * 100) / 100;
    const rechargedExpenses = Math.round((Number(job.recharged_expenses) || 0) * 100) / 100;
    const totalBillable = Math.round((revenue + rechargedExpenses) * 100) / 100;
    const weightedRevenue = Math.round(totalBillable * (likelihoodPct / 100) * 100) / 100;

    totalRevenue = Math.round((totalRevenue + totalBillable) * 100) / 100;
    totalWeightedRevenue = Math.round((totalWeightedRevenue + weightedRevenue) * 100) / 100;

    const clientMeta = clientLookup.get(job.client_id) || null;
    const clientName = clientMeta?.client_name || job.client_name || "";

    items.push({
      id: job.id,
      clientId: job.client_id || "",
      clientName,
      endClientName: String(job.customer_name || "").trim(),
      jobName: String(job.job_name || "").trim(),
      projectCode: String(job.project_code || "").trim(),
      leadOwner: String(job.lead_owner || "").trim(),
      jobType: String(job.job_type || "").trim(),
      startDate: startParsed ? formatIsoDate_(startParsed) : String(job.start_date || ""),
      endDate: String(job.end_date || ""),
      noEndDate: Boolean(job.no_end_date),
      likelihoodPct: Math.round(likelihoodPct * 100) / 100,
      revenue: totalBillable,
      feeRevenue: revenue,
      rechargedExpenses,
      directCosts: Math.round((Number(job.direct_costs) || 0) * 100) / 100,
      weightedRevenue,
      staleReason,
      daysPastStart: isPastStart ? daysPastStart : 0,
      daysUntouched: isUntouched30d ? daysUntouched : 0,
      daysStale,
      lastUpdatedAt: updatedRef ? String(updatedRef) : "",
      ...(isAdmin && job.sheet_row_num ? { sheetRow: job.sheet_row_num, tabName: "Pipeline" } : {}),
    });
  }

  const severityRank = { both: 0, past_start_date: 1, untouched_30d: 2 };
  items.sort((a, b) => {
    const rDiff = (severityRank[a.staleReason] ?? 9) - (severityRank[b.staleReason] ?? 9);
    if (rDiff !== 0) return rDiff;
    return (b.daysStale - a.daysStale) || (b.weightedRevenue - a.weightedRevenue);
  });

  return {
    items,
    summary: {
      totalCount: items.length,
      pastStartDateCount,
      untouched30dCount,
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
    const countOnly = params.countOnly === true || params.countOnly === "true";

    const { sb, isAdmin, targetClients } = await resolveAuthorizedLiveClients_(sessionUser, requestedClient);
    if (targetClients.length === 0) {
      return res.status(200).json({
        success: true,
        items: [],
        summary: {
          totalCount: 0,
          totalAmountDue: 0,
          buckets: {
            "1_30": { count: 0, amount: 0 },
            "31_60": { count: 0, amount: 0 },
            "61_90": { count: 0, amount: 0 },
            "90_plus": { count: 0, amount: 0 },
          },
        },
      });
    }

    const clientMapById = new Map(targetClients.map(c => [c.id, c]));
    const targetClientIds = targetClients.map(c => c.id);

    const [invRes, tkiRes] = await Promise.all([
      fetchAllPagedRows(
        () =>
          sb
            .from("accounting_invoices")
            .select("id, client_id, client_name, external_id, invoice_number, contact_name, description, reference, issue_date, due_date, status, invoice_type, record_kind, total, amount_paid, amount_due, currency_code, currency_rate, raw_row")
            .in("client_id", targetClientIds)
            .eq("record_kind", "invoice")
            .gt("amount_due", 0.01)
            .order("id", { ascending: true }),
        1000
      ),
      fetchAllPagedRows(
        () =>
          sb
            .from("tenant_key_info")
            .select("client_id, accounting_tool, primary_currency, automation_config")
            .in("client_id", targetClientIds),
        1000
      ),
    ]);
    if (invRes.error) throw new Error(invRes.error.message || "Failed to load invoices.");

    const tenantKeyInfoById = new Map();
    for (const row of tkiRes?.data || []) {
      if (row?.client_id) tenantKeyInfoById.set(row.client_id, row);
    }

    let jobInvoices = [];
    const jobsById = new Map();
    if (!countOnly) {
      const [jiRes, jRes] = await Promise.all([
        fetchAllPagedRows(
          () =>
            sb
              .from("pulse_job_invoices")
              .select("id, client_id, job_id, accounting_invoice_id, amount, invoice_ref, send_date, days_to_pay, status, is_placeholder")
              .in("client_id", targetClientIds)
              .order("id", { ascending: true }),
          1000
        ),
        fetchAllPagedRows(
          () =>
            sb
              .from("pulse_jobs")
              .select("id, client_id, client_name, tab_type, sheet_row_num, customer_name, job_name, project_code")
              .in("client_id", targetClientIds)
              .order("id", { ascending: true }),
          1000
        ),
      ]);
      if (!jiRes.error && Array.isArray(jiRes.data)) jobInvoices = jiRes.data;
      if (!jRes.error && Array.isArray(jRes.data)) {
        for (const j of jRes.data) {
          if (j?.id) jobsById.set(j.id, j);
        }
      }
    }

    const evaluated = evaluateOverdueInvoicesRows_({
      accountingInvoices: invRes.data || [],
      jobInvoices,
      jobsById,
      clientMapById,
      tenantKeyInfoById,
      todayDate: new Date(),
      isAdmin,
    });

    return res.status(200).json({
      success: true,
      summary: evaluated.summary,
      ...(countOnly ? {} : { items: evaluated.items }),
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

    const { sb, isAdmin, targetClients } = await resolveAuthorizedLiveClients_(sessionUser, requestedClient);
    if (targetClients.length === 0) {
      return res.status(200).json({
        success: true,
        items: [],
        summary: {
          totalCount: 0,
          pastStartDateCount: 0,
          untouched30dCount: 0,
          totalRevenue: 0,
          totalWeightedRevenue: 0,
        },
      });
    }

    const clientMapById = new Map(targetClients.map(c => [c.id, c]));
    const targetClientIds = targetClients.map(c => c.id);

    const jobsRes = await fetchAllPagedRows(
      () =>
        sb
          .from("pulse_jobs")
          .select("id, client_id, client_name, tab_type, sheet_row_num, customer_name, job_name, project_code, lead_owner, revenue, direct_costs, recharged_expenses, job_type, start_date, end_date, no_end_date, likelihood_pct, copied_to_confirmed, created_at, updated_at")
          .in("client_id", targetClientIds)
          .eq("tab_type", "pipeline")
          .order("id", { ascending: true }),
      1000
    );
    if (jobsRes.error) throw new Error(jobsRes.error.message || "Failed to load pipeline jobs.");

    const evaluated = evaluateStalePipelineJobsRows_({
      pipelineJobs: jobsRes.data || [],
      clientMapById,
      todayDate: new Date(),
      isAdmin,
    });

    return res.status(200).json({
      success: true,
      summary: evaluated.summary,
      ...(countOnly ? {} : { items: evaluated.items }),
    });
  } catch (err) {
    const code = err?.statusCode || 500;
    return res.status(code).json({
      success: false,
      error: code === 403 ? err.message : "Failed to load stale pipeline jobs.",
    });
  }
}
