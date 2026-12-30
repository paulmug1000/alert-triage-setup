/**
 * ============================================================================
 * EXPENSE / BILL DETAILS & SECURE ATTACHMENT SERVICE
 * ============================================================================
 * Server-only service powering `/api/portal/expense-details`,
 * `/api/portal/expense-attachment`, `/api/pma/expense-attachment`, and
 * `/api/triage` (`action: "get_expense_details"`).
 *
 * Implements:
 *   - Tier 1: Fast relational lookup on `accounting_direct_costs` + sibling lines
 *   - Tier 2: Rich `bill_details` metadata + on-demand live QBO/Xero enrichment
 *   - Tier 3: Secure SSRF-hardened attachment listing & binary proxy
 * ============================================================================
 */

import { getSupabaseAdmin } from "./supabaseClient.js";
import { extractSheetIdFromUrl } from "./sheetUtils.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { get2TierCache, set2TierCache } from "./cacheService.js";
import {
  resolveMasterSheetIdByClientName,
  assertSetupClientSheetBinding,
  canViewSalariesAndDividends,
  unwrapSheetId,
} from "./userPermissions.js";
import { getSessionUser } from "./authService.js";
import { resolveBrokerTokenInProcess } from "./brokerTokenService.js";
import { hasXeroAttachmentScope } from "./xeroService.js";
import { assertValidQBRealmId, fetchQuickBooksWithRetry_, fetchXeroWithRetry_ } from "./nativeConnectorUtils.js";
import { buildQBBillDetails_, buildXeroBillDetails_ } from "./nativeAccountingPullService.js";
import { extractFreeAgentIdFromUrl, fetchFreeAgentWithRetry_, isAllowedFreeAgentDownloadUrl } from "./freeagentService.js";
import { fetchSageWithRetry_, mapSageEntityToAttachmentContextType_ } from "./sageService.js";
import { formatInvDetailDate_ } from "./sharedHelpers.js";
import { escapeIlikeExact, sanitizeSpreadsheetTerms } from "../utils/helpers.js";
import { resolveMasterSheetIdForClient_ } from "./workspacesShared.js";

const RESTRICTED_EXPENSE_CAT_RE_ = /salar|divid|payroll|wages|remuneration|net pay|director|pension|paye|\bnic\b/i;

function isRestrictedExpenseRowOrText_(row, restrictedNames = new Set()) {
  if (!row || typeof row !== "object") return false;
  const acct = String(row.account_name || row.accountName || "").trim();
  const desc = String(row.description || row.rawDescription || row.reference || "").trim();
  const cat = String(row.category || row.category_name || "").trim();
  if (RESTRICTED_EXPENSE_CAT_RE_.test(acct) || RESTRICTED_EXPENSE_CAT_RE_.test(cat)) return true;
  if (RESTRICTED_EXPENSE_CAT_RE_.test(desc) && /\b(payroll|salary|salaries|dividend|dividends|remuneration|paye|pension|nic|net pay)\b/i.test(desc)) return true;
  const hay = `${acct} ${desc} ${cat}`.toLowerCase();
  for (const nm of restrictedNames) {
    if (nm && nm.length >= 4 && hay.includes(nm)) return true;
  }
  return false;
}

async function loadRestrictedPayrollAndDividendNames_(supabase, clientId) {
  const names = new Set();
  if (!supabase || !clientId) return names;
  try {
    const [empRes, divRes] = await Promise.all([
      supabase.from("pulse_employees").select("employee_name").eq("client_id", clientId).limit(500),
      supabase.from("pulse_outgoing_items").select("name").eq("client_id", clientId).eq("section", "dividend").limit(200),
    ]);
    for (const r of empRes?.data || []) {
      const n = String(r?.employee_name || "").trim().toLowerCase();
      if (n.length >= 4) names.add(n);
    }
    for (const r of divRes?.data || []) {
      const n = String(r?.name || "").trim().toLowerCase();
      if (n.length >= 4) names.add(n);
    }
  } catch { }
  return names;
}

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/expenseDetailsService.js must never run in browser code.");
}

export const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
export const INLINE_SAFE_MIME_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

const ALLOWED_QB_DOWNLOAD_HOST_SUFFIXES = [".intuit.com", ".intuitcdn.net", ".amazonaws.com"];
const ALLOWED_QB_ENTITY_TYPES = new Set(["Bill", "Purchase", "JournalEntry"]);
const XERO_ENTITY_TO_ENDPOINT = {
  ACCPAY: "Invoices",
  SPEND: "BankTransactions",
  ManualJournal: "ManualJournals",
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_WITH_OPT_SUFFIX_REGEX = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:-L[a-zA-Z0-9_]+|-\d{1,3})?$/i;
const QB_NUMERIC_ID_REGEX = /^\d{1,30}$/;
const QB_ID_WITH_OPT_SUFFIX_REGEX = /^(\d{1,30})(?:-L[a-zA-Z0-9_]+|-\d{1,3})?$/i;
const FA_EXT_ID_REGEX = /^FA-(BILL|EXP|BTX|JNL)-([A-Za-z0-9_-]+?)(?:-L[A-Za-z0-9_-]+)?$/i;
const FA_RESOURCE_ID_REGEX = /^[A-Za-z0-9_-]{1,40}$/;
const SAGE_EXT_ID_REGEX = /^SAGE-(BILL|PCN|OPAY|JNL)-([A-Za-z0-9_-]+?)(?:-L[A-Za-z0-9_-]+)?$/i;
const SAGE_RESOURCE_ID_REGEX = /^[A-Za-z0-9_-]{1,80}$/;

function resolveFreeAgentEndpointFromEntity_(externalId = "", entityType = "") {
  const et = String(entityType || "").trim().toUpperCase();
  const extMatch = String(externalId || "").replace(/^'/, "").trim().match(FA_EXT_ID_REGEX);
  const prefix = extMatch ? extMatch[1].toUpperCase() : "";
  if (et === "FA_EXPENSE" || prefix === "EXP") return { entityType: "FA_EXPENSE", pathSeg: "expenses", jsonKey: "expense" };
  if (et === "FA_BANK_SPEND" || prefix === "BTX") return { entityType: "FA_BANK_SPEND", pathSeg: "bank_transaction_explanations", jsonKey: "bank_transaction_explanation" };
  if (et === "FA_JOURNAL" || prefix === "JNL") return { entityType: "FA_JOURNAL", pathSeg: "journal_sets", jsonKey: "journal_set" };
  return { entityType: "FA_BILL", pathSeg: "bills", jsonKey: "bill" };
}

const DC_SELECT_WITH_BD =
  "id, external_id, cost_type, supplier_name, description, account_code, account_name, txn_date, due_date, paid_date, net_amount, vat_amount, gross_amount, amount_paid, amount_due, status, reference, currency_code, currency_rate, source_type, source_id, bill_details";
const DC_SELECT_NO_BD =
  "id, external_id, cost_type, supplier_name, description, account_code, account_name, txn_date, due_date, paid_date, net_amount, vat_amount, gross_amount, amount_paid, amount_due, status, reference, currency_code, currency_rate, source_type, source_id";

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseNum(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  const s = String(val ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!s) return fallback;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : fallback;
}

function isMissingBillDetailsColErr(err) {
  const code = String(err?.code || "");
  const msg = String(err?.message || "");
  return /bill_details/i.test(msg) && (code === "42703" || code === "PGRST204" || /column/i.test(msg));
}

export function sanitizeDownloadFilename_(name) {
  const cleaned = String(name || "")
    .replace(/[\r\n\x00-\x1f\x7f"\\\/<>:|?*]+/g, "_")
    .trim()
    .slice(0, 180);
  return cleaned || "attachment";
}

/**
 * Builds RFC 6266 / RFC 5987 HTTP-header-safe values for Content-Disposition and
 * X-Pulse-Attachment-Filename so non-ASCII supplier filenames (e.g., €, —, accented chars)
 * never trigger Node ERR_INVALID_CHAR HTTP 500 crashes.
 */
export function buildSafeAttachmentHeaders_(rawName, disposition = "inline", allowInline = false) {
  const safeName = sanitizeDownloadFilename_(rawName);
  const asciiName = safeName
    .replace(/[^\x20-\x7e]+/g, "_")
    .replace(/["\\;]+/g, "_")
    .replace(/_+/g, "_")
    .trim() || "attachment";
  const encodedName = encodeURIComponent(safeName)
    .replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const dispType = disposition === "inline" && allowInline ? "inline" : "attachment";
  return {
    asciiName,
    contentDisposition: `${dispType}; filename="${asciiName}"; filename*=UTF-8''${encodedName}`,
    headerFilename: asciiName,
  };
}

export function isAllowedDownloadUrl_(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    if (u.protocol !== "https:") return false;
    if (u.username || u.password) return false;
    const host = String(u.hostname || "").toLowerCase();
    if (!host) return false;
    return ALLOWED_QB_DOWNLOAD_HOST_SUFFIXES.some((sfx) => host === sfx.slice(1) || host.endsWith(sfx));
  } catch {
    return false;
  }
}

export async function readBoundedResponseBuffer_(response, maxBytes = MAX_ATTACHMENT_BYTES) {
  const lenHeader = response?.headers?.get?.("content-length");
  if (lenHeader) {
    const declared = parseInt(String(lenHeader), 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, status: 413, error: "Attachment exceeds the 15 MB download limit." };
    }
  }
  if (response?.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { }
          return { ok: false, status: 413, error: "Attachment exceeds the 15 MB download limit." };
        }
        chunks.push(Buffer.from(value));
      }
    }
    return { ok: true, buffer: Buffer.concat(chunks, total) };
  }
  const arrBuf = await response.arrayBuffer();
  if (arrBuf.byteLength > maxBytes) {
    return { ok: false, status: 413, error: "Attachment exceeds the 15 MB download limit." };
  }
  return { ok: true, buffer: Buffer.from(arrBuf) };
}

export function deriveParentEntityId_(externalId, sourceId = "", provider = "") {
  const cleanSrc = String(sourceId || "").replace(/^'/, "").trim();
  const cleanExt = String(externalId || "").replace(/^'/, "").trim();
  const withoutPart = cleanExt.replace(/-part\d+$/i, "").trim();
  const prov = String(provider || "").trim().toLowerCase();

  if (cleanSrc) {
    const srcFaMatch = cleanSrc.match(FA_EXT_ID_REGEX);
    const srcSageMatch = cleanSrc.match(SAGE_EXT_ID_REGEX);
    if (prov === "sage") {
      if (srcSageMatch) return srcSageMatch[2];
      if (SAGE_RESOURCE_ID_REGEX.test(cleanSrc)) return cleanSrc;
    }
    if (prov === "freeagent") {
      if (srcFaMatch) return srcFaMatch[2];
      if (FA_RESOURCE_ID_REGEX.test(cleanSrc)) return cleanSrc;
    }
    if (prov === "quickbooks" && QB_NUMERIC_ID_REGEX.test(cleanSrc)) return cleanSrc;
    if (prov === "xero" && UUID_REGEX.test(cleanSrc)) return cleanSrc;
    if (!prov && srcSageMatch) return srcSageMatch[2];
    if (!prov && srcFaMatch) return srcFaMatch[2];
    if (!prov && (UUID_REGEX.test(cleanSrc) || QB_NUMERIC_ID_REGEX.test(cleanSrc))) return cleanSrc;
  }

  if (prov === "sage" || (!prov && SAGE_EXT_ID_REGEX.test(withoutPart))) {
    const m = withoutPart.match(SAGE_EXT_ID_REGEX);
    if (m) return m[2];
    if (prov === "sage" && SAGE_RESOURCE_ID_REGEX.test(withoutPart)) return withoutPart;
  }
  if (prov === "freeagent" || (!prov && FA_EXT_ID_REGEX.test(withoutPart))) {
    const m = withoutPart.match(FA_EXT_ID_REGEX);
    if (m) return m[2];
    if (prov === "freeagent" && FA_RESOURCE_ID_REGEX.test(withoutPart)) return withoutPart;
  }
  if (prov === "xero" || (!prov && UUID_WITH_OPT_SUFFIX_REGEX.test(withoutPart))) {
    const m = withoutPart.match(UUID_WITH_OPT_SUFFIX_REGEX);
    if (m) return m[1];
  }
  if (prov === "quickbooks" || (!prov && QB_ID_WITH_OPT_SUFFIX_REGEX.test(withoutPart))) {
    const m = withoutPart.match(QB_ID_WITH_OPT_SUFFIX_REGEX);
    if (m) return m[1];
  }
  return "";
}

function splitSupplierAndRawDesc(combinedDesc, explicitSupplier = "") {
  const cleanCombined = String(combinedDesc || "").replace(/^'/, "").trim();
  const sup = String(explicitSupplier || "").replace(/^'/, "").trim();
  if (sup) {
    return { supplierName: sup, extractedInner: cleanCombined };
  }
  const parenIdx = cleanCombined.indexOf("(");
  if (parenIdx > 0 && cleanCombined.endsWith(")")) {
    return {
      supplierName: cleanCombined.slice(0, parenIdx).trim(),
      extractedInner: cleanCombined.slice(parenIdx + 1, -1).trim(),
    };
  }
  return { supplierName: cleanCombined, extractedInner: "" };
}

function isGenericPlaceholderDesc(val) {
  const s = String(val || "").trim().toLowerCase();
  return !s || s === "bill" || s === "purchase" || s === "no desc" || s === "direct spend";
}

function normalizeProvider(rawTool = "", externalId = "", billDetails = null) {
  const fromBd = String(billDetails?.provider || "").trim().toLowerCase();
  if (fromBd === "xero" || fromBd === "quickbooks" || fromBd === "freeagent" || fromBd === "sage") return fromBd;
  const t = String(rawTool || "").trim().toLowerCase();
  if (t.includes("xero")) return "xero";
  if (t.includes("quickbooks") || t === "qb") return "quickbooks";
  if (t.includes("freeagent")) return "freeagent";
  if (t.includes("sage")) return "sage";
  const ext = String(externalId || "").replace(/^'/, "").trim().replace(/-part\d+$/i, "");
  if (SAGE_EXT_ID_REGEX.test(ext)) return "sage";
  if (FA_EXT_ID_REGEX.test(ext)) return "freeagent";
  if (UUID_WITH_OPT_SUFFIX_REGEX.test(ext)) return "xero";
  if (QB_ID_WITH_OPT_SUFFIX_REGEX.test(ext)) return "quickbooks";
  return "";
}

function normalizeBillDetailsObj(rawBd) {
  if (!rawBd) return null;
  if (typeof rawBd === "string") {
    try {
      const parsed = JSON.parse(rawBd);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return typeof rawBd === "object" && !Array.isArray(rawBd) ? rawBd : null;
}

export function normalizeDirectCostDbRow_(row, siblingRows = [], enrichedBillDetails = null, extraMeta = {}) {
  if (!row || typeof row !== "object") return null;
  const storedBd = normalizeBillDetailsObj(row.bill_details);
  const bd = enrichedBillDetails && Object.keys(enrichedBillDetails).length > 0 ? enrichedBillDetails : storedBd || {};

  const externalId = String(row.external_id || "").replace(/^'/, "").trim();
  const provider = normalizeProvider(extraMeta.accountingTool || "", externalId, bd);
  const parentId = deriveParentEntityId_(externalId, bd.parentId || row.source_id, provider);
  const entityType = String(
    bd.entityType ||
    row.source_type ||
    (provider === "xero" ? "ACCPAY" : provider === "quickbooks" ? "Bill" : provider === "freeagent" ? "FA_BILL" : provider === "sage" ? "SAGE_BILL" : "")
  ).trim();

  const rateRaw = parseNum(bd.parentTotals?.currencyRate ?? row.currency_rate, 1);
  const currencyRate = rateRaw > 0 ? rateRaw : 1;
  const currencyCode = String(bd.parentTotals?.currencyCode || row.currency_code || "GBP").replace(/^'/, "").trim().toUpperCase() || "GBP";
  const isQuickBooks = provider === "quickbooks";
  // QB ExchangeRate is GBP-per-foreign-unit (native * rate = GBP) and accounting_direct_costs stores native values;
  // Xero CurrencyRate is foreign-units-per-GBP (native / rate = GBP) and accounting_direct_costs stores GBP values.
  const toGbp = (nativeVal) =>
    isQuickBooks
      ? round2((Number(nativeVal) || 0) * currencyRate)
      : round2((Number(nativeVal) || 0) / currencyRate);
  const toNativeFromGbp = (gbpVal) =>
    currencyRate === 1
      ? round2(gbpVal)
      : isQuickBooks
        ? round2((Number(gbpVal) || 0) / currencyRate)
        : round2((Number(gbpVal) || 0) * currencyRate);

  const rawNet = round2(parseNum(row.net_amount, 0));
  const rawVat = round2(parseNum(row.vat_amount, 0));
  const rawGross = round2(parseNum(row.gross_amount, 0) || rawNet + rawVat);
  const rawPaid = round2(parseNum(row.amount_paid, 0));
  const rawDue = round2(parseNum(row.amount_due, 0));

  const lineNetNative = isQuickBooks ? rawNet : toNativeFromGbp(rawNet);
  const lineVatNative = isQuickBooks ? rawVat : toNativeFromGbp(rawVat);
  const lineGrossNative = isQuickBooks ? rawGross : toNativeFromGbp(rawGross);
  const linePaidNative = isQuickBooks ? rawPaid : toNativeFromGbp(rawPaid);
  const lineDueNative = isQuickBooks ? rawDue : toNativeFromGbp(rawDue);

  const lineNetGbp = isQuickBooks ? toGbp(rawNet) : rawNet;
  const lineVatGbp = isQuickBooks ? toGbp(rawVat) : rawVat;
  const lineGrossGbp = isQuickBooks ? toGbp(rawGross) : rawGross;
  const linePaidGbp = isQuickBooks ? toGbp(rawPaid) : rawPaid;
  const lineDueGbp = isQuickBooks ? toGbp(rawDue) : rawDue;

  const rawDescription = String(row.description || row.supplier_name || "").replace(/^'/, "").trim();
  const { supplierName: derivedSupplier, extractedInner } = splitSupplierAndRawDesc(rawDescription, bd.supplierName || "");
  const cleanLineDesc = String(bd.lineDescription || "").trim();
  const displayLineDesc = cleanLineDesc || (!isGenericPlaceholderDesc(extractedInner) ? extractedInner : "");

  const bdLines = Array.isArray(bd.billLines) ? bd.billLines : [];
  let lineItems = [];
  if (bdLines.length > 0) {
    lineItems = bdLines.map((bl) => {
      const amtNative = round2(Number(bl.amount) || 0);
      const taxNative = round2(Number(bl.taxAmount) || 0);
      return {
        lineId: String(bl.lineId || "").trim(),
        description: String(bl.description || "").trim(),
        accountCode: String(bl.accountCode || "").trim(),
        accountName: String(bl.accountName || "").trim(),
        amount: amtNative,
        taxAmount: taxNative,
        amountGbp: bl.amountGbp !== undefined ? round2(bl.amountGbp) : toGbp(amtNative),
        taxAmountGbp: bl.taxAmountGbp !== undefined ? round2(bl.taxAmountGbp) : toGbp(taxNative),
        quantity: bl.quantity ?? null,
        unitPrice: bl.unitPrice ?? null,
        itemName: String(bl.itemName || "").trim(),
        customerName: String(bl.customerName || "").trim(),
        className: String(bl.className || "").trim(),
        billableStatus: String(bl.billableStatus || "").trim(),
        taxType: String(bl.taxType || "").trim(),
        tracking: Array.isArray(bl.tracking) ? bl.tracking : [],
        isCurrentLine: Boolean(bl.isCurrentLine),
      };
    });
  } else {
    const rowsToUse = Array.isArray(siblingRows) && siblingRows.length > 0 ? siblingRows : [row];
    lineItems = rowsToUse.slice(0, 40).map((sr) => {
      const srExt = String(sr.external_id || "").replace(/^'/, "").trim();
      const srBd = normalizeBillDetailsObj(sr.bill_details);
      const srRawDesc = String(sr.description || sr.supplier_name || "").replace(/^'/, "").trim();
      const srSplit = splitSupplierAndRawDesc(srRawDesc, srBd?.supplierName || "");
      const srRawNet = round2(parseNum(sr.net_amount, 0));
      const srRawVat = round2(parseNum(sr.vat_amount, 0));
      const srNetGbp = isQuickBooks ? toGbp(srRawNet) : srRawNet;
      const srVatGbp = isQuickBooks ? toGbp(srRawVat) : srRawVat;
      const srNetNative = isQuickBooks ? srRawNet : toNativeFromGbp(srRawNet);
      const srVatNative = isQuickBooks ? srRawVat : toNativeFromGbp(srRawVat);
      const srLineDesc = String(srBd?.lineDescription || "").trim() || (!isGenericPlaceholderDesc(srSplit.extractedInner) ? srSplit.extractedInner : "");
      return {
        lineId: String(srBd?.lineId || srExt).trim(),
        description: srLineDesc,
        accountCode: String(sr.account_code || srBd?.accountCode || "").trim(),
        accountName: String(sr.account_name || srBd?.accountName || "").trim(),
        amount: srNetNative,
        taxAmount: srVatNative,
        amountGbp: srNetGbp,
        taxAmountGbp: srVatGbp,
        quantity: srBd?.quantity ?? null,
        unitPrice: srBd?.unitPrice ?? null,
        itemName: String(srBd?.itemName || "").trim(),
        customerName: String(srBd?.customerName || "").trim(),
        className: String(srBd?.className || "").trim(),
        billableStatus: String(srBd?.billableStatus || "").trim(),
        taxType: String(srBd?.taxType || "").trim(),
        tracking: Array.isArray(srBd?.tracking) ? srBd.tracking : [],
        isCurrentLine: srExt.toLowerCase() === externalId.toLowerCase(),
      };
    });
  }

  let parentTotals;
  if (bd.parentTotals && typeof bd.parentTotals === "object") {
    const pt = bd.parentTotals;
    const pSub = round2(parseNum(pt.subTotal, 0));
    const pTax = round2(parseNum(pt.taxTotal, 0));
    const pTot = round2(parseNum(pt.total, pSub + pTax));
    const pPaid = round2(parseNum(pt.amountPaid, 0));
    const pDue = round2(parseNum(pt.amountDue, 0));
    parentTotals = {
      subTotal: pSub,
      taxTotal: pTax,
      total: pTot,
      amountPaid: pPaid,
      amountDue: pDue,
      subTotalGbp: toGbp(pSub),
      taxTotalGbp: toGbp(pTax),
      totalGbp: toGbp(pTot),
      amountPaidGbp: toGbp(pPaid),
      amountDueGbp: toGbp(pDue),
      isParentBillTotal: lineItems.length > 1 || Math.abs(toGbp(pTot) - lineGrossGbp) > 0.02,
    };
  } else {
    const sumSubGbp = round2(lineItems.reduce((s, li) => s + (Number(li.amountGbp) || 0), 0)) || lineNetGbp;
    const sumTaxGbp = round2(lineItems.reduce((s, li) => s + (Number(li.taxAmountGbp) || 0), 0)) || lineVatGbp;
    const sumTotGbp = round2(sumSubGbp + sumTaxGbp);
    parentTotals = {
      subTotal: toNativeFromGbp(sumSubGbp),
      taxTotal: toNativeFromGbp(sumTaxGbp),
      total: toNativeFromGbp(sumTotGbp),
      amountPaid: linePaidNative,
      amountDue: lineDueNative,
      subTotalGbp: sumSubGbp,
      taxTotalGbp: sumTaxGbp,
      totalGbp: sumTotGbp,
      amountPaidGbp: linePaidGbp,
      amountDueGbp: lineDueGbp,
      isParentBillTotal: lineItems.length > 1,
    };
  }

  return {
    externalId,
    parentId,
    provider,
    entityType,
    costType: String(row.cost_type || "contractor").trim(),
    supplierName: derivedSupplier,
    rawDescription,
    lineDescription: displayLineDesc,
    memo: String(bd.memo || "").trim(),
    reference: String(bd.reference || row.reference || "").replace(/^'/, "").trim(),
    invoiceNumber: String(bd.invoiceNumber || "").trim(),
    accountCode: String(row.account_code || bd.accountCode || "").trim(),
    accountName: String(row.account_name || bd.accountName || "").replace(/^'/, "").trim(),
    status: String(row.status || "").replace(/^'/, "").trim(),
    txnDate: formatInvDetailDate_(row.txn_date),
    dueDate: formatInvDetailDate_(row.due_date),
    paidDate: formatInvDetailDate_(row.paid_date),
    paymentTerms: String(bd.paymentTerms || "").trim(),
    currencyCode,
    currencyRate,
    lineAmounts: {
      net: lineNetNative,
      vat: lineVatNative,
      gross: lineGrossNative,
      netGbp: lineNetGbp,
      vatGbp: lineVatGbp,
      grossGbp: lineGrossGbp,
      amountPaid: linePaidNative,
      amountDue: lineDueNative,
      amountPaidGbp: linePaidGbp,
      amountDueGbp: lineDueGbp,
    },
    parentTotals,
    tags: {
      customerName: String(bd.customerName || "").trim(),
      className: String(bd.className || "").trim(),
      department: String(bd.department || "").trim(),
      billableStatus: String(bd.billableStatus || "").trim(),
      itemName: String(bd.itemName || "").trim(),
      quantity: bd.quantity ?? null,
      unitPrice: bd.unitPrice ?? null,
      taxType: String(bd.taxType || "").trim(),
      tracking: Array.isArray(bd.tracking) ? bd.tracking : [],
    },
    lineItems,
    hasLineBreakdown: lineItems.length > 0,
    lineBreakdownTruncated: Boolean(bd.billLinesTruncated),
    hasAttachments: typeof bd.hasAttachments === "boolean" ? bd.hasAttachments : null,
    attachments: [],
    attachmentsState: "unavailable",
    isSharedXeroGrant: Boolean(extraMeta.isSharedXeroGrant),
  };
}

function findExpenseRowsInJnlsGrid(grid, expenseId, reference = "") {
  if (!Array.isArray(grid) || grid.length < 2) return { row: null, siblings: [] };
  const headers = (grid[0] || []).map((h) => String(h || "").trim().toLowerCase().replace(/\s+/g, ""));
  const findCol = (names, fb) => {
    for (const n of names) {
      const idx = headers.indexOf(n);
      if (idx !== -1) return idx;
    }
    return fb;
  };
  const cDate = findCol(["date", "txndate"], 0);
  const cDesc = findCol(["description", "supplier", "suppliername"], 1);
  const cNet = findCol(["netexclvat", "netamount", "net"], 2);
  const cVat = findCol(["vat", "vatamount"], 3);
  const cGross = findCol(["grossinclvat", "grossamount", "gross"], 4);
  const cRef = findCol(["reference", "ref"], 5);
  const cAcc = findCol(["accountname"], 6);
  const cStatus = findCol(["status"], 7);
  const cId = findCol(["transactionid", "externalid", "id"], 8);
  const cPaid = findCol(["datepaid", "paiddate"], 9);
  const cCurr = findCol(["currencycode", "currency"], 10);
  const cRate = findCol(["currencyrate", "rate"], 11);
  const cDueAmt = findCol(["amountdue"], 12);
  const cPaidAmt = findCol(["amountpaid"], 13);
  const cDueDate = findCol(["duedate"], 14);

  const toRowObj = (raw) => ({
    external_id: String(raw[cId] ?? "").replace(/^'/, "").trim(),
    cost_type: "contractor",
    supplier_name: String(raw[cDesc] ?? "").replace(/^'/, "").trim(),
    description: String(raw[cDesc] ?? "").replace(/^'/, "").trim(),
    account_code: "",
    account_name: String(raw[cAcc] ?? "").replace(/^'/, "").trim(),
    txn_date: raw[cDate] ?? "",
    due_date: raw[cDueDate] ?? "",
    paid_date: raw[cPaid] ?? "",
    net_amount: parseNum(raw[cNet], 0),
    vat_amount: parseNum(raw[cVat], 0),
    gross_amount: parseNum(raw[cGross], 0),
    amount_due: parseNum(raw[cDueAmt], 0),
    amount_paid: parseNum(raw[cPaidAmt], 0),
    status: String(raw[cStatus] ?? "").replace(/^'/, "").trim(),
    reference: String(raw[cRef] ?? "").replace(/^'/, "").trim(),
    currency_code: String(raw[cCurr] ?? "GBP").replace(/^'/, "").trim() || "GBP",
    currency_rate: parseNum(raw[cRate], 1) || 1,
    source_type: "",
    source_id: "",
    bill_details: {},
  });

  const cleanId = String(expenseId || "").replace(/^#/, "").trim().toLowerCase();
  const baseId = cleanId.replace(/-part\d+$/i, "");
  const cleanRef = String(reference || "").trim().toLowerCase();
  let matched = null;
  const allObjs = [];
  for (let r = 1; r < grid.length; r++) {
    const raw = grid[r];
    if (!Array.isArray(raw) || raw.length === 0) continue;
    const obj = toRowObj(raw);
    if (!obj.external_id && !obj.description) continue;
    allObjs.push(obj);
    const idLow = obj.external_id.toLowerCase();
    if (!matched && cleanId && (idLow === cleanId || (baseId && idLow === baseId))) {
      matched = obj;
    }
  }
  if (!matched && cleanRef) {
    const refMatches = allObjs.filter((o) => o.reference.toLowerCase() === cleanRef);
    if (refMatches.length === 1) matched = refMatches[0];
  }
  if (!matched) return { row: null, siblings: [] };
  const pId = deriveParentEntityId_(matched.external_id, matched.source_id, "");
  const siblings = allObjs.filter((o) => {
    if (pId) return deriveParentEntityId_(o.external_id, o.source_id, "") === pId;
    if (matched.reference) return o.reference === matched.reference && String(o.txn_date) === String(matched.txn_date);
    return o.external_id === matched.external_id;
  });
  return { row: matched, siblings };
}

async function queryDirectCostsWithSchemaFallback_(supabase, queryFn) {
  let res = await queryFn(DC_SELECT_WITH_BD);
  if (res?.error && isMissingBillDetailsColErr(res.error)) {
    res = await queryFn(DC_SELECT_NO_BD);
  }
  return res;
}

async function resolveClientRowAndSiblings_({
  supabase,
  sheets,
  sbCtx,
  masterIdClean,
  clientIdClean,
  clientName,
  cleanExpId,
  cleanRef,
  cleanExpUuid = "",
  cleanAcctDcId = "",
}) {
  let matchedRow = null;
  let siblingRows = [];
  let accountingTool = "";

  if (sbCtx?.clientId && (sbCtx.masterReadMode === "relational" || sbCtx.stage1ReadMode === "pure_entity" || cleanExpUuid || cleanAcctDcId) && supabase) {
    try {
      const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
      const tki = await loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null);
      accountingTool = String(tki?.accounting_tool || "").trim();
    } catch { }

    let resolvedExpId = cleanExpId;
    let targetAcctDcId = cleanAcctDcId;
    if (!targetAcctDcId && cleanExpUuid) {
      const { data: jeRec } = await supabase
        .from("pulse_job_expenses")
        .select("id, external_app_id, accounting_direct_cost_id")
        .eq("client_id", sbCtx.clientId)
        .eq("id", cleanExpUuid)
        .maybeSingle();
      if (jeRec?.accounting_direct_cost_id) targetAcctDcId = jeRec.accounting_direct_cost_id;
      if (!resolvedExpId && jeRec?.external_app_id) resolvedExpId = String(jeRec.external_app_id).replace(/^#/, "").trim();
    }

    if (targetAcctDcId) {
      const byDcRes = await queryDirectCostsWithSchemaFallback_(supabase, (cols) =>
        supabase
          .from("accounting_direct_costs")
          .select(cols)
          .eq("client_id", sbCtx.clientId)
          .eq("id", targetAcctDcId)
          .limit(1)
      );
      if (!byDcRes.error && Array.isArray(byDcRes.data) && byDcRes.data.length > 0) {
        matchedRow = byDcRes.data[0];
      }
    }

    if (!matchedRow && resolvedExpId) {
      const exactRes = await queryDirectCostsWithSchemaFallback_(supabase, (cols) =>
        supabase
          .from("accounting_direct_costs")
          .select(cols)
          .eq("client_id", sbCtx.clientId)
          .ilike("external_id", escapeIlikeExact(resolvedExpId))
          .limit(5)
      );
      if (!exactRes.error && Array.isArray(exactRes.data) && exactRes.data.length > 0) {
        matchedRow = exactRes.data[0];
      }

      if (!matchedRow) {
        const baseNoPart = resolvedExpId.replace(/-part\d+$/i, "").trim();
        if (baseNoPart && baseNoPart !== resolvedExpId) {
          const baseRes = await queryDirectCostsWithSchemaFallback_(supabase, (cols) =>
            supabase
              .from("accounting_direct_costs")
              .select(cols)
              .eq("client_id", sbCtx.clientId)
              .ilike("external_id", escapeIlikeExact(baseNoPart))
              .limit(5)
          );
          if (!baseRes.error && Array.isArray(baseRes.data) && baseRes.data.length > 0) {
            matchedRow = baseRes.data[0];
          }
        }
      }
    }

    if (!matchedRow && cleanRef) {
      const refRes = await queryDirectCostsWithSchemaFallback_(supabase, (cols) =>
        supabase
          .from("accounting_direct_costs")
          .select(cols)
          .eq("client_id", sbCtx.clientId)
          .ilike("reference", escapeIlikeExact(cleanRef))
          .limit(15)
      );
      if (!refRes.error && Array.isArray(refRes.data) && refRes.data.length > 0) {
        if (refRes.data.length === 1) {
          matchedRow = refRes.data[0];
        } else {
          const firstKey = `${String(refRes.data[0].supplier_name || "").split("(")[0].trim().toLowerCase()}|${String(refRes.data[0].txn_date || "").trim()}`;
          const allSame = refRes.data.every(
            (r) => `${String(r.supplier_name || "").split("(")[0].trim().toLowerCase()}|${String(r.txn_date || "").trim()}` === firstKey
          );
          if (allSame) matchedRow = refRes.data[0];
        }
      }
    }

    if (matchedRow) {
      const prov = normalizeProvider(accountingTool, matchedRow.external_id, matchedRow.bill_details);
      const pId = deriveParentEntityId_(matchedRow.external_id, matchedRow.source_id, prov);
      if (matchedRow.source_id) {
        const sibRes = await queryDirectCostsWithSchemaFallback_(supabase, (cols) =>
          supabase
            .from("accounting_direct_costs")
            .select(cols)
            .eq("client_id", sbCtx.clientId)
            .eq("source_id", matchedRow.source_id)
            .limit(50)
        );
        if (!sibRes.error && Array.isArray(sibRes.data) && sibRes.data.length > 0) siblingRows = sibRes.data;
      } else if (pId) {
        const sibRes = await queryDirectCostsWithSchemaFallback_(supabase, (cols) =>
          supabase
            .from("accounting_direct_costs")
            .select(cols)
            .eq("client_id", sbCtx.clientId)
            .ilike("external_id", `${escapeIlikeExact(pId)}%`)
            .limit(50)
        );
        if (!sibRes.error && Array.isArray(sibRes.data) && sibRes.data.length > 0) {
          siblingRows = sibRes.data.filter(
            (s) => deriveParentEntityId_(s.external_id, s.source_id, prov) === pId
          );
        }
      } else if (matchedRow.reference) {
        const sibRes = await queryDirectCostsWithSchemaFallback_(supabase, (cols) =>
          supabase
            .from("accounting_direct_costs")
            .select(cols)
            .eq("client_id", sbCtx.clientId)
            .eq("reference", matchedRow.reference)
            .eq("txn_date", matchedRow.txn_date || "")
            .limit(50)
        );
        if (!sibRes.error && Array.isArray(sibRes.data) && sibRes.data.length > 0) siblingRows = sibRes.data;
      }
      if (siblingRows.length === 0) siblingRows = [matchedRow];
      return { matchedRow, siblingRows, accountingTool };
    }

    if (sbCtx.stage1ReadMode === "pure_entity" || sbCtx.gridStorageRetired) {
      return { matchedRow: null, siblingRows: [], accountingTool };
    }

    // Relational mode with existing data -> do not fall back to Sheets unless empty
    const { count } = await supabase
      .from("accounting_direct_costs")
      .select("id", { count: "exact", head: true })
      .eq("client_id", sbCtx.clientId);
    if ((count || 0) > 0) {
      return { matchedRow: null, siblingRows: [], accountingTool };
    }
  }

  let resolvedMasterId = masterIdClean;
  if (!resolvedMasterId && clientName && sheets) {
    try {
      const byName = await resolveMasterSheetIdByClientName(sheets, clientName);
      if (byName) resolvedMasterId = unwrapSheetId(extractSheetIdFromUrl(byName) || byName);
    } catch { }
  }
  if (!resolvedMasterId && clientIdClean && sheets) {
    try {
      const byClient = await resolveMasterSheetIdForClient_(sheets, clientIdClean, clientName);
      if (byClient) resolvedMasterId = unwrapSheetId(extractSheetIdFromUrl(byClient) || byClient);
    } catch { }
  }
  if (!resolvedMasterId || !sheets) {
    return { matchedRow: null, siblingRows: [], accountingTool };
  }

  const resp = await sheets.spreadsheets.values.get({
    spreadsheetId: resolvedMasterId,
    range: "JnlsFromApp!A1:O5000",
  });
  const grid = resp.data?.values || [];
  const found = findExpenseRowsInJnlsGrid(grid, cleanExpId, cleanRef);
  return { matchedRow: found.row, siblingRows: found.siblings, accountingTool };
}

async function fetchLiveQBBillAndAttachments_({
  accessToken,
  realmId,
  parentId,
  entityTypeHint,
  existingBillDetails,
  targetLineId,
  fetchImpl,
}) {
  const safeRealmId = assertValidQBRealmId(realmId);
  if (!QB_NUMERIC_ID_REGEX.test(String(parentId || "").trim())) {
    return { billDetails: null, attachments: [], attachmentsState: "unavailable", entityType: entityTypeHint || "Bill" };
  }

  const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };
  let billDetails = existingBillDetails && Object.keys(existingBillDetails).length > 0 ? existingBillDetails : null;
  let resolvedEntityType = ALLOWED_QB_ENTITY_TYPES.has(entityTypeHint) ? entityTypeHint : "Bill";

  if (!billDetails) {
    const candidateTypes = [resolvedEntityType, ...["Bill", "Purchase", "JournalEntry"].filter((t) => t !== resolvedEntityType)];
    for (const cType of candidateTypes) {
      const pathSeg = cType.toLowerCase();
      const url = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/${pathSeg}/${encodeURIComponent(parentId)}`;
      const resp = await fetchQuickBooksWithRetry_(url, { headers, fetchImpl }, { label: `QB ${cType} detail`, maxRetries: 1, fetchImpl });
      if (resp.ok && resp.json?.[cType]) {
        const entity = resp.json[cType];
        const lines = Array.isArray(entity.Line) ? entity.Line : [];
        const matchedLine =
          (targetLineId && lines.find((l) => String(l?.Id || "").trim() === String(targetLineId).trim())) ||
          lines.find(
            (l) =>
              l.DetailType === "AccountBasedExpenseLineDetail" ||
              l.DetailType === "ItemBasedExpenseLineDetail" ||
              l.DetailType === "JournalEntryLineDetail"
          ) ||
          lines[0];
        if (matchedLine) {
          billDetails = buildQBBillDetails_({
            item: entity,
            line: matchedLine,
            entityType: cType,
          });
        }
        resolvedEntityType = cType;
        break;
      }
    }
  }

  const attachQuery = `SELECT * FROM Attachable WHERE AttachableRef.EntityRef.Type = '${resolvedEntityType}' AND AttachableRef.EntityRef.Value = '${parentId}'`;
  const attachUrl = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(attachQuery)}`;
  const attResp = await fetchQuickBooksWithRetry_(attachUrl, { headers, fetchImpl }, { label: "QB Attachable query", maxRetries: 1, fetchImpl });
  if (!attResp.ok) {
    return { billDetails, attachments: [], attachmentsState: "unavailable", entityType: resolvedEntityType };
  }

  const rawList = Array.isArray(attResp.json?.QueryResponse?.Attachable) ? attResp.json.QueryResponse.Attachable : [];
  const attachments = rawList.map((a) => {
    const fileName = String(a?.FileName || "").trim();
    const note = String(a?.Note || "").trim();
    const isNoteOnly = !fileName && Boolean(note);
    return {
      attachmentId: String(a?.Id || "").trim(),
      fileName: fileName || (isNoteOnly ? "QuickBooks note" : "Attachment"),
      mimeType: String(a?.ContentType || "").trim(),
      sizeBytes: Number.isFinite(Number(a?.Size)) ? Number(a.Size) : null,
      note,
      isNoteOnly,
      downloadable: Boolean(a?.Id && !isNoteOnly && a?.TempDownloadUri),
    };
  });

  return {
    billDetails,
    attachments,
    attachmentsState: attachments.length > 0 ? "available" : "none",
    entityType: resolvedEntityType,
  };
}

async function fetchLiveXeroBillAndAttachments_({
  accessToken,
  tenantId,
  scope,
  parentId,
  entityTypeHint,
  existingBillDetails,
  targetLineId,
  fetchImpl,
}) {
  if (!UUID_REGEX.test(String(parentId || "").trim()) || !tenantId) {
    return { billDetails: null, attachments: [], attachmentsState: "unavailable", entityType: entityTypeHint || "ACCPAY" };
  }
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "xero-tenant-id": tenantId,
    Accept: "application/json",
  };
  let billDetails = existingBillDetails && Object.keys(existingBillDetails).length > 0 ? existingBillDetails : null;
  let resolvedType = XERO_ENTITY_TO_ENDPOINT[entityTypeHint] ? entityTypeHint : "ACCPAY";

  if (!billDetails) {
    const candidateTypes = [resolvedType, ...["ACCPAY", "SPEND", "ManualJournal"].filter((t) => t !== resolvedType)];
    for (const cType of candidateTypes) {
      const ep = XERO_ENTITY_TO_ENDPOINT[cType];
      const url = `https://api.xero.com/api.xro/2.0/${ep}/${encodeURIComponent(parentId)}`;
      const resp = await fetchXeroWithRetry_(url, { headers, fetchImpl }, { label: `Xero ${cType} detail`, maxRetries: 1, fetchImpl });
      if (resp.ok) {
        const arr = resp.json?.[ep];
        const entity = Array.isArray(arr) ? arr[0] : null;
        if (entity) {
          const lines = cType === "ManualJournal"
            ? (entity.JournalLines || entity.Lines || [])
            : (entity.LineItems || []);
          const matchedLine =
            (targetLineId && lines.find((l) => String(l?.LineItemID || "").trim() === String(targetLineId).trim())) ||
            lines[0];
          if (matchedLine) {
            billDetails = buildXeroBillDetails_({
              parent: entity,
              line: matchedLine,
              entityType: cType,
              currencyCode: entity.CurrencyCode || "GBP",
              currencyRate: parseFloat(entity.CurrencyRate) || 1,
            });
          }
          resolvedType = cType;
          break;
        }
      }
    }
  }

  if (billDetails?.hasAttachments === false) {
    return { billDetails, attachments: [], attachmentsState: "none", entityType: resolvedType };
  }

  if (scope && !hasXeroAttachmentScope(scope)) {
    return { billDetails, attachments: [], attachmentsState: "scope_missing", entityType: resolvedType };
  }

  const ep = XERO_ENTITY_TO_ENDPOINT[resolvedType] || "Invoices";
  const attUrl = `https://api.xero.com/api.xro/2.0/${ep}/${encodeURIComponent(parentId)}/Attachments`;
  const attResp = await fetchXeroWithRetry_(attUrl, { headers, fetchImpl }, { label: "Xero Attachments list", maxRetries: 1, fetchImpl });
  if (attResp.status === 401 || attResp.status === 403) {
    return { billDetails, attachments: [], attachmentsState: "scope_missing", entityType: resolvedType };
  }
  if (!attResp.ok) {
    return { billDetails, attachments: [], attachmentsState: "unavailable", entityType: resolvedType };
  }

  const rawAtts = Array.isArray(attResp.json?.Attachments) ? attResp.json.Attachments : [];
  const attachments = rawAtts.map((a) => ({
    attachmentId: String(a?.AttachmentID || "").trim(),
    fileName: String(a?.FileName || "Attachment").trim(),
    mimeType: String(a?.MimeType || "").trim(),
    sizeBytes: Number.isFinite(Number(a?.ContentLength)) ? Number(a.ContentLength) : null,
    note: "",
    isNoteOnly: false,
    downloadable: Boolean(a?.AttachmentID && a?.FileName),
  }));

  return {
    billDetails,
    attachments,
    attachmentsState: attachments.length > 0 ? "available" : "none",
    entityType: resolvedType,
  };
}

async function fetchLiveFreeAgentBillAndAttachments_({
  accessToken,
  parentId,
  externalId,
  entityTypeHint,
  existingBillDetails,
  fetchImpl,
}) {
  const cleanId = String(parentId || "").trim();
  const ep = resolveFreeAgentEndpointFromEntity_(externalId, entityTypeHint);
  if (!FA_RESOURCE_ID_REGEX.test(cleanId)) {
    return { billDetails: existingBillDetails || null, attachments: [], attachmentsState: "unavailable", entityType: ep.entityType };
  }
  if (ep.entityType === "FA_JOURNAL") {
    return { billDetails: existingBillDetails || null, attachments: [], attachmentsState: "none", entityType: ep.entityType };
  }

  const resp = await fetchFreeAgentWithRetry_(
    `/${ep.pathSeg}/${encodeURIComponent(cleanId)}`,
    { method: "GET", headers: { Authorization: `Bearer ${accessToken}` } },
    { label: `FreeAgent ${ep.entityType} detail`, maxRetries: 1, fetchImpl: fetchImpl || null }
  );
  if (!resp.ok) {
    return { billDetails: existingBillDetails || null, attachments: [], attachmentsState: "unavailable", entityType: ep.entityType };
  }

  const entity = resp.json?.[ep.jsonKey] || null;
  if (!entity) {
    return { billDetails: existingBillDetails || null, attachments: [], attachmentsState: "none", entityType: ep.entityType };
  }

  const rawList = [];
  if (entity.attachment && typeof entity.attachment === "object") rawList.push(entity.attachment);
  if (Array.isArray(entity.attachments)) {
    for (const a of entity.attachments) {
      if (a && typeof a === "object") rawList.push(a);
    }
  }

  // FreeAgent bank_transaction_explanations returns stub `attachments: [{ url }]` without metadata/content_src
  let hydratedCount = 0;
  const hydratedList = await Promise.all(
    rawList.map(async (a) => {
      if (a?.content_src || !a?.url || hydratedCount >= 10) return a;
      const attId = extractFreeAgentIdFromUrl(a.url);
      if (!attId || !FA_RESOURCE_ID_REGEX.test(attId)) return a;
      hydratedCount += 1;
      const attResp = await fetchFreeAgentWithRetry_(
        `/attachments/${encodeURIComponent(attId)}`,
        { method: "GET", headers: { Authorization: `Bearer ${accessToken}` } },
        { label: "FreeAgent Attachment detail", maxRetries: 1, fetchImpl: fetchImpl || null }
      ).catch(() => null);
      if (attResp?.ok && attResp.json?.attachment && typeof attResp.json.attachment === "object") {
        return { ...a, ...attResp.json.attachment };
      }
      return a;
    })
  );

  const attachments = hydratedList
    .map((a, idx) => {
      const attId = extractFreeAgentIdFromUrl(a?.url) || `${cleanId}-${idx + 1}`;
      const src = String(a?.content_src || "").trim();
      const fileName = String(a?.file_name || a?.description || "Attachment").trim();
      return {
        attachmentId: String(attId),
        fileName,
        mimeType: String(a?.content_type || "").trim(),
        sizeBytes: Number.isFinite(Number(a?.file_size)) ? Number(a.file_size) : null,
        note: String(a?.description || "").trim(),
        isNoteOnly: false,
        downloadable: Boolean(src && isAllowedFreeAgentDownloadUrl(src)),
      };
    })
    .filter((a) => Boolean(a.attachmentId));

  return {
    billDetails: existingBillDetails || null,
    attachments,
    attachmentsState: attachments.length > 0 ? "available" : "none",
    entityType: ep.entityType,
  };
}

async function fetchLiveSageBillAndAttachments_({
  accessToken,
  businessId,
  parentId,
  entityTypeHint,
  existingBillDetails,
  fetchImpl,
}) {
  const cleanId = String(parentId || "").trim();
  const et = String(entityTypeHint || "SAGE_BILL").trim().toUpperCase();
  if (!SAGE_RESOURCE_ID_REGEX.test(cleanId)) {
    return { billDetails: existingBillDetails || null, attachments: [], attachmentsState: "unavailable", entityType: et };
  }
  if (et === "SAGE_JOURNAL") {
    return { billDetails: existingBillDetails || null, attachments: [], attachmentsState: "none", entityType: et };
  }
  const ctxTypeId = mapSageEntityToAttachmentContextType_(et);
  const resp = await fetchSageWithRetry_(
    `/attachments?attachment_context_id=${encodeURIComponent(cleanId)}&attachment_context_type_id=${encodeURIComponent(ctxTypeId)}&items_per_page=50`,
    { method: "GET", headers: { Authorization: `Bearer ${accessToken}` } },
    { businessId: businessId || "", label: "Sage Attachments list", maxRetries: 1, fetchImpl: fetchImpl || null }
  );
  if (!resp.ok) {
    return { billDetails: existingBillDetails || null, attachments: [], attachmentsState: "unavailable", entityType: et };
  }
  const rawList = Array.isArray(resp.json?.$items)
    ? resp.json.$items
    : Array.isArray(resp.json?.items)
      ? resp.json.items
      : [];

  // Sage v3.1 `/attachments` list returns stubs `{ id, displayed_as: null, $path }`.
  // Hydrate up to 10 items via `/attachments/{id}` to populate file_name, mime_type, and file_size.
  const toHydrate = rawList.slice(0, 10);
  const hydratedList = await Promise.all(
    toHydrate.map(async (a) => {
      const attId = String(a?.id || "").trim();
      if (!attId || !SAGE_RESOURCE_ID_REGEX.test(attId) || a?.file_name) return a;
      const detailResp = await fetchSageWithRetry_(
        `/attachments/${encodeURIComponent(attId)}`,
        { method: "GET", headers: { Authorization: `Bearer ${accessToken}` } },
        { businessId: businessId || "", label: "Sage Attachment detail", maxRetries: 1, fetchImpl: fetchImpl || null }
      ).catch(() => null);
      if (detailResp?.ok && detailResp.json && typeof detailResp.json === "object") {
        return { ...a, ...detailResp.json };
      }
      return a;
    })
  );

  const attachments = [...hydratedList, ...rawList.slice(10)]
    .map((a) => {
      const attId = String(a?.id || "").trim();
      const sizeBytes = Number.isFinite(Number(a?.file_size)) ? Number(a.file_size) : null;
      return {
        attachmentId: attId,
        fileName: String(a?.file_name || a?.displayed_as || "Attachment").trim(),
        mimeType: String(a?.mime_type || "").trim(),
        sizeBytes,
        note: String(a?.description || "").trim(),
        isNoteOnly: false,
        downloadable: Boolean(attId && (sizeBytes === null || sizeBytes <= MAX_ATTACHMENT_BYTES)),
      };
    })
    .filter((a) => Boolean(a.attachmentId));

  return {
    billDetails: existingBillDetails || null,
    attachments,
    attachmentsState: attachments.length > 0 ? "available" : "none",
    entityType: et,
  };
}

function redactPayloadForCaller(payload, isAdmin, canViewSalaries = true, restrictedNames = new Set()) {
  const cloned = structuredClone(payload);
  if (!canViewSalaries && cloned.detail && typeof cloned.detail === "object") {
    if (isRestrictedExpenseRowOrText_(cloned.detail, restrictedNames)) {
      return {
        success: false,
        status: 403,
        error: "Forbidden: You do not have permission to view salary or dividend details.",
      };
    }
    if (Array.isArray(cloned.detail.lineItems) && cloned.detail.lineItems.length > 0) {
      const filteredLines = cloned.detail.lineItems.filter((li) => !isRestrictedExpenseRowOrText_(li, restrictedNames));
      if (filteredLines.length !== cloned.detail.lineItems.length) {
        cloned.detail.lineItems = filteredLines;
        cloned.detail.parentTotals = null;
      }
    }
  }
  if (isAdmin) return cloned;
  if (cloned.detail && typeof cloned.detail === "object") {
    delete cloned.detail.isSharedXeroGrant;
  }
  if (cloned.error) {
    cloned.error = sanitizeSpreadsheetTerms(cloned.error);
  }
  return cloned;
}

export async function fetchExpenseDetailsForClient({
  sheets,
  masterSheetId = "",
  clientSheetId = "",
  clientName = "",
  expenseId = "",
  expenseUuid = "",
  accountingDirectCostId = "",
  reference = "",
  description = "",
  bypassCache = /** @type {boolean | string} */ (false),
  includeLive = true,
  isAdmin = false,
  canViewSalaries = true,
  _deps = /** @type {Record<string, any>} */ ({}),
}) {
  const cleanExpId = String(expenseId || "").replace(/^#/, "").trim();
  const cleanRef = String(reference || "").trim();
  const cleanExpUuid = String(expenseUuid || "").trim();
  const cleanAcctDcId = String(accountingDirectCostId || "").trim();
  if ((!cleanExpId && !cleanRef && !cleanExpUuid && !cleanAcctDcId) || cleanExpId.length > 160 || cleanRef.length > 160 || cleanExpUuid.length > 80 || cleanAcctDcId.length > 80) {
    return { success: false, status: 400, error: "Invalid or missing expense identifier." };
  }

  let masterIdClean = masterSheetId ? unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId) : "";
  const clientIdClean = clientSheetId ? unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId) : "";

  let sbCtx = _deps.sbCtx || null;
  if (!sbCtx) {
    try {
      sbCtx = await resolveSupabaseSheetContext({
        spreadsheetId: masterIdClean || clientIdClean,
        clientName: String(clientName || "").trim(),
      });
      if (!masterIdClean && sbCtx?.masterSheetId) {
        masterIdClean = unwrapSheetId(extractSheetIdFromUrl(sbCtx.masterSheetId) || sbCtx.masterSheetId);
      }
    } catch { }
  }

  const cacheTargetId = masterIdClean || sbCtx?.clientId || clientIdClean;
  const cacheIdentity = cleanAcctDcId
    ? `acct:${cleanAcctDcId}`
    : cleanExpUuid
      ? `uuid:${cleanExpUuid}`
      : cleanExpId
        ? `id:${cleanExpId.toLowerCase()}`
        : `ref:${cleanRef.toLowerCase()}`;
  const cacheKey = cacheTargetId ? `pulse:pma:expense_detail:v1:${cacheTargetId}:${cacheIdentity}` : "";
  const cacheGet = _deps.cacheGet || get2TierCache;
  const cacheSet = _deps.cacheSet || set2TierCache;

  const supabase = _deps.supabase !== undefined ? _deps.supabase : getSupabaseAdmin();
  const restrictedNames = !canViewSalaries
    ? await loadRestrictedPayrollAndDividendNames_(supabase, sbCtx?.clientId)
    : new Set();

  const shouldBypassCache = Boolean(bypassCache && String(bypassCache).trim().toLowerCase() !== "false");
  if (cacheKey && !shouldBypassCache && !_deps.skipCache) {
    const cached = await cacheGet(cacheKey);
    if (cached && cached.success) {
      return redactPayloadForCaller(cached, isAdmin, canViewSalaries, restrictedNames);
    }
  }

  const { matchedRow, siblingRows, accountingTool } = await resolveClientRowAndSiblings_({
    supabase,
    sheets,
    sbCtx,
    masterIdClean,
    clientIdClean,
    clientName: String(clientName || "").trim(),
    cleanExpId,
    cleanRef,
    cleanExpUuid,
    cleanAcctDcId,
  });

  if (!matchedRow) {
    const emptyPayload = { success: true, foundInAccounting: false, detail: null };
    if (cacheKey && !_deps.skipCache) await cacheSet(cacheKey, emptyPayload, 60);
    return emptyPayload;
  }

  const storedBd = normalizeBillDetailsObj(matchedRow.bill_details);
  const provider = normalizeProvider(accountingTool, matchedRow.external_id, storedBd);
  const parentId = deriveParentEntityId_(matchedRow.external_id, storedBd?.parentId || matchedRow.source_id, provider);
  const targetLineId = String(storedBd?.lineId || "").trim() || (() => {
    const m = String(matchedRow.external_id || "").match(/-L([a-zA-Z0-9_]+)$/i);
    if (!m) return "";
    return /^\d+$/.test(m[1]) ? String(parseInt(m[1], 10)) : m[1];
  })();

  let enrichedBd = storedBd;
  let attachments = [];
  let attachmentsState = "unavailable";
  let isSharedXeroGrant = false;

  if (includeLive && parentId && (provider === "quickbooks" || provider === "xero" || provider === "freeagent" || provider === "sage")) {
    try {
      const resolveToken = _deps.resolveToken || resolveBrokerTokenInProcess;
      const tokRes = await resolveToken(
        {
          clientName: sbCtx?.clientName || clientName || "",
          masterSheetId: masterIdClean || "",
        },
        provider
      );
      if (tokRes?.status === 200 && tokRes.body?.accessToken) {
        const tok = tokRes.body;
        isSharedXeroGrant = Boolean(tok.isSharedGrant);
        if (provider === "quickbooks" && tok.realmId) {
          const liveRes = await fetchLiveQBBillAndAttachments_({
            accessToken: tok.accessToken,
            realmId: tok.realmId,
            parentId,
            entityTypeHint: storedBd?.entityType || matchedRow.source_type || "Bill",
            existingBillDetails: storedBd,
            targetLineId,
            fetchImpl: _deps.fetchImpl || null,
          });
          if (liveRes.billDetails) enrichedBd = liveRes.billDetails;
          attachments = liveRes.attachments || [];
          attachmentsState = liveRes.attachmentsState || "unavailable";
        } else if (provider === "xero" && tok.tenantId) {
          const liveRes = await fetchLiveXeroBillAndAttachments_({
            accessToken: tok.accessToken,
            tenantId: tok.tenantId,
            scope: tok.scope || "",
            parentId,
            entityTypeHint: storedBd?.entityType || matchedRow.source_type || "ACCPAY",
            existingBillDetails: storedBd,
            targetLineId,
            fetchImpl: _deps.fetchImpl || null,
          });
          if (liveRes.billDetails) enrichedBd = liveRes.billDetails;
          attachments = liveRes.attachments || [];
          attachmentsState = liveRes.attachmentsState || "unavailable";
        } else if (provider === "freeagent") {
          const liveRes = await fetchLiveFreeAgentBillAndAttachments_({
            accessToken: tok.accessToken,
            parentId,
            externalId: matchedRow.external_id,
            entityTypeHint: storedBd?.entityType || matchedRow.source_type || "FA_BILL",
            existingBillDetails: storedBd,
            fetchImpl: _deps.fetchImpl || null,
          });
          if (liveRes.billDetails) enrichedBd = liveRes.billDetails;
          attachments = liveRes.attachments || [];
          attachmentsState = liveRes.attachmentsState || "unavailable";
        } else if (provider === "sage") {
          const liveRes = await fetchLiveSageBillAndAttachments_({
            accessToken: tok.accessToken,
            businessId: tok.tenantId || "",
            parentId,
            entityTypeHint: storedBd?.entityType || matchedRow.source_type || "SAGE_BILL",
            existingBillDetails: storedBd,
            fetchImpl: _deps.fetchImpl || null,
          });
          if (liveRes.billDetails) enrichedBd = liveRes.billDetails;
          attachments = liveRes.attachments || [];
          attachmentsState = liveRes.attachmentsState || "unavailable";
        }
      }
    } catch (liveErr) {
      console.warn(`[expense-details] Non-fatal live enrichment note (${clientName || sbCtx?.clientName || ""}):`, liveErr?.message);
    }
  }

  const detail = normalizeDirectCostDbRow_(matchedRow, siblingRows, enrichedBd, {
    accountingTool: provider || accountingTool,
    isSharedXeroGrant,
  });
  if (detail) {
    detail.attachments = attachments;
    detail.attachmentsState = attachmentsState;
    if (description && !detail.rawDescription) detail.rawDescription = String(description).trim();
  }

  const payload = {
    success: true,
    foundInAccounting: Boolean(detail),
    detail: detail || null,
  };
  if (cacheKey && !_deps.skipCache) await cacheSet(cacheKey, payload, 60);
  return redactPayloadForCaller(payload, isAdmin, canViewSalaries, restrictedNames);
}

export async function fetchExpenseAttachmentBinaryForClient({
  sheets,
  masterSheetId = "",
  clientSheetId = "",
  clientName = "",
  expenseId = "",
  attachmentId = "",
  canViewSalaries = true,
  _deps = /** @type {Record<string, any>} */ ({}),
}) {
  const cleanExpId = String(expenseId || "").replace(/^#/, "").trim();
  const cleanAttId = String(attachmentId || "").trim();
  if (!cleanExpId || cleanExpId.length > 160 || !cleanAttId || cleanAttId.length > 120) {
    return { ok: false, status: 400, error: "Invalid expense or attachment identifier." };
  }

  let masterIdClean = masterSheetId ? unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId) : "";
  const clientIdClean = clientSheetId ? unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId) : "";

  let sbCtx = _deps.sbCtx || null;
  if (!sbCtx) {
    try {
      sbCtx = await resolveSupabaseSheetContext({
        spreadsheetId: masterIdClean || clientIdClean,
        clientName: String(clientName || "").trim(),
      });
      if (!masterIdClean && sbCtx?.masterSheetId) {
        masterIdClean = unwrapSheetId(extractSheetIdFromUrl(sbCtx.masterSheetId) || sbCtx.masterSheetId);
      }
    } catch { }
  }

  const supabase = _deps.supabase !== undefined ? _deps.supabase : getSupabaseAdmin();
  const { matchedRow, accountingTool } = await resolveClientRowAndSiblings_({
    supabase,
    sheets,
    sbCtx,
    masterIdClean,
    clientIdClean,
    clientName: String(clientName || "").trim(),
    cleanExpId,
    cleanRef: "",
  });

  if (!matchedRow) {
    return { ok: false, status: 404, error: "Expense record not found for this client." };
  }
  if (!canViewSalaries) {
    const restrictedNames = await loadRestrictedPayrollAndDividendNames_(supabase, sbCtx?.clientId);
    if (isRestrictedExpenseRowOrText_(matchedRow, restrictedNames)) {
      return { ok: false, status: 403, error: "Forbidden: You do not have permission to view salary or dividend attachments." };
    }
  }

  const storedBd = normalizeBillDetailsObj(matchedRow.bill_details);
  const provider = normalizeProvider(accountingTool, matchedRow.external_id, storedBd);
  const parentId = deriveParentEntityId_(matchedRow.external_id, storedBd?.parentId || matchedRow.source_id, provider);
  if (!parentId || (provider !== "quickbooks" && provider !== "xero" && provider !== "freeagent" && provider !== "sage")) {
    return { ok: false, status: 404, error: "Attachment download is not available for this expense." };
  }

  const resolveToken = _deps.resolveToken || resolveBrokerTokenInProcess;
  const tokRes = await resolveToken(
    {
      clientName: sbCtx?.clientName || clientName || "",
      masterSheetId: masterIdClean || "",
    },
    provider
  );
  if (tokRes?.status !== 200 || !tokRes.body?.accessToken) {
    return { ok: false, status: 502, error: "Accounting integration is currently unavailable." };
  }
  const tok = tokRes.body;
  const fetchFn = _deps.fetchImpl || fetch;

  if (provider === "quickbooks") {
    const safeRealmId = assertValidQBRealmId(tok.realmId);
    if (!QB_NUMERIC_ID_REGEX.test(parentId)) {
      return { ok: false, status: 400, error: "Invalid QuickBooks bill identifier." };
    }
    const entityType = ALLOWED_QB_ENTITY_TYPES.has(storedBd?.entityType || matchedRow.source_type)
      ? (storedBd?.entityType || matchedRow.source_type)
      : "Bill";
    const headers = { Authorization: `Bearer ${tok.accessToken}`, Accept: "application/json" };
    const attachQuery = `SELECT * FROM Attachable WHERE AttachableRef.EntityRef.Type = '${entityType}' AND AttachableRef.EntityRef.Value = '${parentId}'`;
    const attachUrl = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(attachQuery)}`;
    const attResp = await fetchQuickBooksWithRetry_(attachUrl, { headers, fetchImpl: _deps.fetchImpl || null }, { label: "QB Attachable verify", maxRetries: 1, fetchImpl: _deps.fetchImpl || null });
    if (!attResp.ok) {
      return { ok: false, status: 502, error: "Unable to verify QuickBooks attachment." };
    }
    const list = Array.isArray(attResp.json?.QueryResponse?.Attachable) ? attResp.json.QueryResponse.Attachable : [];
    const verified = list.find((a) => String(a?.Id || "").trim() === cleanAttId);
    if (!verified || !verified.TempDownloadUri) {
      return { ok: false, status: 404, error: "Attachment not found on this bill." };
    }
    if (!isAllowedDownloadUrl_(verified.TempDownloadUri)) {
      return { ok: false, status: 502, error: "Attachment download URL failed security validation." };
    }

    // Never send Authorization headers to Intuit/S3 pre-signed download URLs
    const binResp = await fetchFn(verified.TempDownloadUri, { method: "GET", redirect: "manual" });
    if (!binResp.ok) {
      return { ok: false, status: 502, error: `Failed to download attachment (HTTP ${binResp.status}).` };
    }
    const bounded = await readBoundedResponseBuffer_(binResp, MAX_ATTACHMENT_BYTES);
    if (!bounded.ok) return bounded;

    const rawMime = String(verified.ContentType || binResp.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
    const allowInline = INLINE_SAFE_MIME_TYPES.has(rawMime);
    return {
      ok: true,
      buffer: bounded.buffer,
      mimeType: allowInline ? rawMime : "application/octet-stream",
      fileName: sanitizeDownloadFilename_(verified.FileName || "attachment"),
      allowInline,
    };
  }

  if (provider === "freeagent") {
    if (!FA_RESOURCE_ID_REGEX.test(parentId)) {
      return { ok: false, status: 400, error: "Invalid FreeAgent expense identifier." };
    }
    const ep = resolveFreeAgentEndpointFromEntity_(matchedRow.external_id, storedBd?.entityType || matchedRow.source_type);
    if (ep.entityType === "FA_JOURNAL") {
      return { ok: false, status: 404, error: "Attachment download is not available for journals." };
    }
    // Re-fetch live parent entity so short-lived S3 content_src URL is fresh
    const liveResp = await fetchFreeAgentWithRetry_(
      `/${ep.pathSeg}/${encodeURIComponent(parentId)}`,
      { method: "GET", headers: { Authorization: `Bearer ${tok.accessToken}` } },
      { label: "FreeAgent Attachment verify", maxRetries: 1, fetchImpl: _deps.fetchImpl || null }
    );
    if (!liveResp.ok) {
      return { ok: false, status: 502, error: "Unable to verify FreeAgent attachment." };
    }
    const entity = liveResp.json?.[ep.jsonKey] || {};
    const candidates = [];
    if (entity.attachment && typeof entity.attachment === "object") candidates.push(entity.attachment);
    if (Array.isArray(entity.attachments)) candidates.push(...entity.attachments);
    let verified = candidates.find((a, idx) => {
      const aid = extractFreeAgentIdFromUrl(a?.url) || `${parentId}-${idx + 1}`;
      return String(aid) === cleanAttId;
    });
    if (verified && !String(verified?.content_src || "").trim() && FA_RESOURCE_ID_REGEX.test(cleanAttId)) {
      const attResp = await fetchFreeAgentWithRetry_(
        `/attachments/${encodeURIComponent(cleanAttId)}`,
        { method: "GET", headers: { Authorization: `Bearer ${tok.accessToken}` } },
        { label: "FreeAgent Attachment hydrate", maxRetries: 1, fetchImpl: _deps.fetchImpl || null }
      ).catch(() => null);
      if (attResp?.ok && attResp.json?.attachment && typeof attResp.json.attachment === "object") {
        verified = { ...verified, ...attResp.json.attachment };
      }
    }
    const contentSrc = String(verified?.content_src || "").trim();
    if (!verified || !contentSrc) {
      return { ok: false, status: 404, error: "Attachment not found on this FreeAgent expense." };
    }
    if (!isAllowedFreeAgentDownloadUrl(contentSrc)) {
      return { ok: false, status: 502, error: "Attachment download URL failed security validation." };
    }
    // CRITICAL: Never forward Authorization header to pre-signed S3 content_src URLs
    const binResp = await fetchFn(contentSrc, { method: "GET", redirect: "manual" });
    if (!binResp.ok) {
      return { ok: false, status: 502, error: `Failed to download attachment (HTTP ${binResp.status}).` };
    }
    const bounded = await readBoundedResponseBuffer_(binResp, MAX_ATTACHMENT_BYTES);
    if (!bounded.ok) return bounded;
    const rawMime = String(verified.content_type || binResp.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
    const allowInline = INLINE_SAFE_MIME_TYPES.has(rawMime);
    return {
      ok: true,
      buffer: bounded.buffer,
      mimeType: allowInline ? rawMime : "application/octet-stream",
      fileName: sanitizeDownloadFilename_(verified.file_name || verified.description || "attachment"),
      allowInline,
    };
  }

  if (provider === "sage") {
    if (!SAGE_RESOURCE_ID_REGEX.test(parentId) || !SAGE_RESOURCE_ID_REGEX.test(cleanAttId)) {
      return { ok: false, status: 400, error: "Invalid Sage attachment identifier." };
    }
    // Re-fetch attachment JSON directly (Sage v3.1 returns inline Base64 `file`)
    const attResp = await fetchSageWithRetry_(
      `/attachments/${encodeURIComponent(cleanAttId)}`,
      { method: "GET", headers: { Authorization: `Bearer ${tok.accessToken}` } },
      { businessId: tok.tenantId || "", label: "Sage Attachment download", maxRetries: 1, fetchImpl: _deps.fetchImpl || null }
    );
    if (attResp.status === 404) {
      return { ok: false, status: 404, error: "Attachment not found on this Sage expense." };
    }
    if (!attResp.ok || !attResp.json) {
      return { ok: false, status: 502, error: "Unable to download Sage attachment." };
    }
    const att = attResp.json;
    const ownerId = String(att.attachment_context?.id || att.attachment_context_id || "").trim();
    if (ownerId && ownerId !== parentId) {
      return { ok: false, status: 403, error: "Attachment does not belong to this expense." };
    }
    const declaredSize = Number(att.file_size);
    if (Number.isFinite(declaredSize) && declaredSize > MAX_ATTACHMENT_BYTES) {
      return { ok: false, status: 413, error: "Attachment exceeds the 15 MB download limit." };
    }
    const rawMime = String(att.mime_type || "").split(";")[0].trim().toLowerCase();
    const allowInline = INLINE_SAFE_MIME_TYPES.has(rawMime);
    const fileName = sanitizeDownloadFilename_(att.file_name || att.displayed_as || "attachment");

    // Live Sage API v3.1 serves binary bytes at `$file_path` (`/attachments/{id}/file`)
    // rather than embedding inline Base64 `file`. Support both!
    const b64 = String(att.file || "").replace(/\s+/g, "");
    if (b64) {
      const maxB64Len = Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 64;
      if (b64.length > maxB64Len) {
        return { ok: false, status: 413, error: "Attachment exceeds the 15 MB download limit." };
      }
      const buffer = Buffer.from(b64, "base64");
      if (buffer.byteLength > MAX_ATTACHMENT_BYTES) {
        return { ok: false, status: 413, error: "Attachment exceeds the 15 MB download limit." };
      }
      return {
        ok: true,
        buffer,
        mimeType: allowInline ? rawMime : "application/octet-stream",
        fileName,
        allowInline,
      };
    }

    const rawFilePath = String(att.$file_path || `/attachments/${encodeURIComponent(cleanAttId)}/file`).trim();
    if (!/^\/attachments\/[a-zA-Z0-9_-]{1,80}\/file$/.test(rawFilePath)) {
      return { ok: false, status: 502, error: "Invalid Sage attachment download path." };
    }
    const fileResp = await fetchFn(`https://api.accounting.sage.com/v3.1${rawFilePath}`, {
      method: "GET",
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${tok.accessToken}`,
        Accept: rawMime || "application/octet-stream",
        ...(tok.tenantId ? { "X-Business": tok.tenantId } : {}),
      },
    });
    if (!fileResp.ok) {
      return { ok: false, status: 502, error: `Failed to download Sage attachment (HTTP ${fileResp.status}).` };
    }
    const bounded = await readBoundedResponseBuffer_(fileResp, MAX_ATTACHMENT_BYTES);
    if (!bounded.ok) return bounded;
    const respMime = String(att.mime_type || fileResp.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
    const safeInline = INLINE_SAFE_MIME_TYPES.has(respMime);
    return {
      ok: true,
      buffer: bounded.buffer,
      mimeType: safeInline ? respMime : "application/octet-stream",
      fileName,
      allowInline: safeInline,
    };
  }

  // Xero attachment binary download
  if (!UUID_REGEX.test(parentId) || !tok.tenantId) {
    return { ok: false, status: 400, error: "Invalid Xero bill identifier." };
  }
  if (tok.scope && !hasXeroAttachmentScope(tok.scope)) {
    return { ok: false, status: 403, error: "Xero bill attachments scope is not enabled on this connection." };
  }
  const entityType = XERO_ENTITY_TO_ENDPOINT[storedBd?.entityType || matchedRow.source_type]
    ? (storedBd?.entityType || matchedRow.source_type)
    : "ACCPAY";
  const ep = XERO_ENTITY_TO_ENDPOINT[entityType];
  const headers = {
    Authorization: `Bearer ${tok.accessToken}`,
    "xero-tenant-id": tok.tenantId,
    Accept: "application/json",
  };
  const listUrl = `https://api.xero.com/api.xro/2.0/${ep}/${encodeURIComponent(parentId)}/Attachments`;
  const listResp = await fetchXeroWithRetry_(listUrl, { headers, fetchImpl: _deps.fetchImpl || null }, { label: "Xero Attachment verify", maxRetries: 1, fetchImpl: _deps.fetchImpl || null });
  if (listResp.status === 401 || listResp.status === 403) {
    return { ok: false, status: 403, error: "Xero bill attachments scope is not enabled on this connection." };
  }
  if (!listResp.ok) {
    return { ok: false, status: 502, error: "Unable to verify Xero attachment." };
  }
  const list = Array.isArray(listResp.json?.Attachments) ? listResp.json.Attachments : [];
  const verified = list.find((a) => String(a?.AttachmentID || "").trim() === cleanAttId);
  if (!verified || !verified.FileName) {
    return { ok: false, status: 404, error: "Attachment not found on this bill." };
  }

  const dlUrl = `https://api.xero.com/api.xro/2.0/${ep}/${encodeURIComponent(parentId)}/Attachments/${encodeURIComponent(verified.FileName)}`;
  const binResp = await fetchFn(dlUrl, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${tok.accessToken}`,
      "xero-tenant-id": tok.tenantId,
      Accept: String(verified.MimeType || "application/octet-stream"),
    },
    redirect: "manual",
  });
  if (!binResp.ok) {
    return { ok: false, status: 502, error: `Failed to download attachment (HTTP ${binResp.status}).` };
  }
  const bounded = await readBoundedResponseBuffer_(binResp, MAX_ATTACHMENT_BYTES);
  if (!bounded.ok) return bounded;

  const rawMime = String(verified.MimeType || binResp.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
  const allowInline = INLINE_SAFE_MIME_TYPES.has(rawMime);
  return {
    ok: true,
    buffer: bounded.buffer,
    mimeType: allowInline ? rawMime : "application/octet-stream",
    fileName: sanitizeDownloadFilename_(verified.FileName),
    allowInline,
  };
}

export async function handleGetExpenseDetails(req, res, sheets) {
  const input = { ...(req.query || {}), ...(req.body || {}) };
  const { masterSheetId, clientSheetId, clientName, expenseId, expenseUuid = "", accountingDirectCostId = "", reference, description, bypassCache } = input;
  const cleanExpId = String(expenseId || "").replace(/^#/, "").trim();
  const cleanRef = String(reference || "").trim();
  const cleanExpUuid = String(expenseUuid || "").trim();
  const cleanAcctDcId = String(accountingDirectCostId || "").trim();
  if ((!cleanExpId && !cleanRef && !cleanExpUuid && !cleanAcctDcId) || cleanExpId.length > 160 || cleanRef.length > 160 || cleanExpUuid.length > 80 || cleanAcctDcId.length > 80) {
    return res.status(400).json({ success: false, error: "Invalid or missing expense identifier." });
  }
  const masterIdClean = masterSheetId ? unwrapSheetId(extractSheetIdFromUrl(masterSheetId) || masterSheetId) : "";
  const clientIdClean = clientSheetId ? unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId) : "";
  if (!masterIdClean && !clientIdClean && !String(clientName || "").trim()) {
    return res.status(400).json({ success: false, error: "Missing client or workspace identifier." });
  }

  const sessionUser = getSessionUser(req);
  if (!sessionUser) {
    return res.status(401).json({ success: false, error: "Unauthorized: Active session required." });
  }

  const isSysAdmin = Boolean(!sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));

  try {
    const auth = await assertSetupClientSheetBinding(sessionUser, {
      clientName: clientName || "",
      masterSheetId: masterIdClean,
      clientSheetId: clientIdClean,
      sheets,
    });
    if (!auth.authorized) {
      return res.status(auth.status || 403).json({
        success: false,
        error: isSysAdmin ? (auth.error || "Forbidden") : sanitizeSpreadsheetTerms(auth.error || "Access denied to this client."),
      });
    }

    const payload = await fetchExpenseDetailsForClient({
      sheets,
      masterSheetId: masterIdClean,
      clientSheetId: clientIdClean,
      clientName: auth.clientName || clientName || "",
      expenseId: cleanExpId,
      expenseUuid: cleanExpUuid,
      accountingDirectCostId: cleanAcctDcId,
      reference: cleanRef,
      description: String(description || "").trim(),
      bypassCache: Boolean(bypassCache && bypassCache !== "false"),
      isAdmin: isSysAdmin,
      canViewSalaries: canViewSalariesAndDividends(sessionUser),
    });
    if (!payload.success) {
      return res.status(payload.status || 400).json({
        success: false,
        error: isSysAdmin ? payload.error : sanitizeSpreadsheetTerms(payload.error || "Failed to load expense details."),
      });
    }
    return res.status(200).json(payload);
  } catch (err) {
    console.error("❌ get_expense_details error:", err);
    return res.status(500).json({
      success: false,
      error: isSysAdmin
        ? (err.message || "Failed to load expense details.")
        : sanitizeSpreadsheetTerms(err.message || "Failed to load expense details."),
    });
  }
}
