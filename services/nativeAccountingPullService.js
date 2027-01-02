/**
 * nativeAccountingPullService.js (Phase 6C)
 *
 * 100% verbatim Node.js replacement for GAS Accounting Pull Engines:
 *   - 1_Core_and_Xero.gs (Xero Invoices Whole/Lines + Net-of-Credit + Recharged R:S + Slot Reuse + Rolling P&L)
 *   - 3_QuickBooks_and_Starters.gs (QB Invoices Whole/Lines + Payment Dates + TaxCode VAT + CreditMemo + Rolling P&L + Year0 P&L)
 *   - 7_Cost_Sync.gs (Direct Costs 13m Sync, COA Refresh, Single-Month P&L)
 *
 * Persists directly into Phase 4 Postgres tables (`accounting_invoices`,
 * `accounting_direct_costs`, `accounting_pl_lines`, `pulse_master_sync_configs`)
 * and maintains DataChgAlert + ScriptProperties state without touching master_sheet_grids
 * when a tenant runs in `connector_pull_mode = 'native'`.
 */

import crypto from "node:crypto";
import { getSupabaseAdmin } from "./supabaseClient.js";
import { resolveBrokerTokenInProcess } from "./brokerTokenService.js";
import { serialToDate } from "./utils/sheetValueUtils.js";
import { parseInvFromAppGrid, parseJnlsFromAppGrid, projectAccountingInvoicesToGrid, projectDirectCostsToGrid, preloadClientRelationalMasterBundle, invalidateClientRelationalMasterCache, syncMasterIngestionRowsAdaptive_, relinkAccountingForeignKeysForClient_ } from "./relationalMasterService.js";
import { computeAndPersistNativeMasterComparisons } from "./nativeMasterComparisonService.js";
import { sanitizeSheetMatrix_, normalizeDateToYmd_, formatLogDate_, formatLogAmount_, valuesAreDifferent_, assertValidQBRealmId, fetchQuickBooksWithRetry_, fetchXeroWithRetry_, applySlotReuseDeltaGrid, readKeyInfoCellRaw, readKeyInfoDateCell, loadConnectorContextState, saveConnectorConfigPatch, persistConnectorScriptProperties, stampMasterCompTimestamp, normalizeVirtualMasterGrid, defaultSleepMs } from "./nativeConnectorUtils.js";
import { persistMasterAccountingOrgIdDirect } from "./tenantKeyInfoService.js";
import {
  fetchFreeAgentCostTransactions_,
  fetchFreeAgentInvoicesRows_,
} from "./freeagentAccountingPullService.js";
import { fetchSageCostTransactions_, fetchSageInvoicesRows_ } from "./sageAccountingPullService.js";
import { fetchAndMapXeroSupplierCreditCostRows_, fetchAndMapQBSupplierCreditCostRows_ } from "./utils/supplierCreditPullHelpers.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/nativeAccountingPullService.js must never run in browser code.");
}

/**
 * nativeAccountingPullService.js (Phase 6C)
 *
 * 100% verbatim Node.js replacement for GAS Accounting Pull Engines:
 *   - 1_Core_and_Xero.gs (Xero Invoices Whole/Lines + Net-of-Credit + Recharged R:S + Slot Reuse + Rolling P&L)
 *   - 3_QuickBooks_and_Starters.gs (QB Invoices Whole/Lines + Payment Dates + TaxCode VAT + CreditMemo + Rolling P&L + Year0 P&L)
 *   - 7_Cost_Sync.gs (Direct Costs 13m Sync, COA Refresh, Single-Month P&L)
 *
 * Persists directly into Phase 4 Postgres tables (`accounting_invoices`,
 * `accounting_direct_costs`, `accounting_pl_lines`, `pulse_master_sync_configs`)
 * and maintains DataChgAlert + ScriptProperties state without touching master_sheet_grids
 * when a tenant runs in `connector_pull_mode = 'native'`.
 */


// ============================================================================
// SHARED CONSTANTS & HELPERS (100% VERBATIM 1_Core_and_Xero.gs & 7_Cost_Sync.gs)
// ============================================================================

export const NATIVE_INVOICE_DEFAULT_HEADERS = [
  "InvoiceID",
  "ContactName",
  "InvoiceNumber",
  "Reference",
  "Type",
  "Date",
  "DueDate",
  "Status",
  "AmountDue",
  "AmountPaid",
  "Total",
  "FullyPaidOnDate",
  "SentToContact",
  "SubTotal",
  "TotalTax",
  "CurrencyCode",
  "CurrencyRate",
  "RechargedAmount",
  "LineBreakdown",
  "CreditNoteMeta",
  "Payments",
];

export const INVOICE_LOG_HEADERS_MAP = [
  "Invoice ID",
  "Client Name",
  "Invoice Number",
  "Description",
  "Type",
  "Sent Date",
  "Due Date",
  "Status",
  "Amount Due",
  "Amount Paid",
  "Total",
  "Fully Paid Date",
  "Sent To Contact",
  "SubTotal (Excl VAT)",
  "Total Tax (VAT)",
  "Currency",
  "Currency Rate",
  "Recharged Amount",
  "Line Breakdown",
];

const INV_TEXT_COLS = new Set([0, 2, 3, 18]);

export const NATIVE_COST_CONFIG = {
  TARGET_SHEET_NAME: "JnlsFromApp",
  HISTORY_MONTHS: 13,
  HEADERS: [
    "Date",
    "Description",
    "Net (Excl VAT)",
    "VAT",
    "Gross (Incl VAT)",
    "Reference",
    "Account Name",
    "Status",
    "Transaction ID",
    "Date Paid",
    "Currency Code",
    "Currency Rate",
    "Amount Due",
    "Amount Paid",
    "Due Date",
  ],
};

const COST_TEXT_COLS = new Set([1, 5, 6, 7, 8, 10]);

function normalizeAccountingToolName_(rawTool) {
  const s = String(rawTool || "").trim().toLowerCase();
  if (s === "quickbooks" || s === "qb" || s.includes("quickbook") || s === "qbo") {
    return "quickbooks";
  }
  if (s === "xero") return "xero";
  if (s === "freeagent" || s === "free_agent" || s.includes("freeagent")) return "freeagent";
  if (s === "sage" || s.includes("sage")) return "sage";
  return s || "";
}

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseDateSafe_(raw) {
  if (!raw) return null;
  if (raw instanceof Date) return isNaN(raw.getTime()) ? null : raw;
  if (typeof raw === "number" && raw > 20000 && raw < 70000) {
    return serialToDate(raw);
  }
  const s = String(raw).trim();
  if (!s) return null;
  const xeroMatch = s.match(/\/Date\((-?\d+)/);
  if (xeroMatch) {
    const ms = parseInt(xeroMatch[1], 10);
    if (!isNaN(ms)) return new Date(ms);
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function formatDateYmdTz_(dateObj, timeZone = "Europe/London") {
  if (!(dateObj instanceof Date) || isNaN(dateObj.getTime())) return "";
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(dateObj);
    const get = (t) => parts.find((p) => p.type === t)?.value || "";
    return `${get("year")}-${get("month")}-${get("day")}`;
  } catch {
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, "0");
    const d = String(dateObj.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
}

function formatDateUtcYmd_(dateObj) {
  if (!(dateObj instanceof Date) || isNaN(dateObj.getTime())) return "";
  const y = dateObj.getUTCFullYear();
  const m = String(dateObj.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dateObj.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatDateLocalYmd_(dateObj) {
  if (!(dateObj instanceof Date) || isNaN(dateObj.getTime())) return "";
  const y = dateObj.getFullYear();
  const m = String(dateObj.getMonth() + 1).padStart(2, "0");
  const d = String(dateObj.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function normalizeTextCompare_(v) {
  return String(v === null || v === undefined ? "" : v).trim().toLowerCase();
}

/**
 * 100% verbatim port of classifyInvoiceRechargedLine_ (`1_Core_and_Xero.gs:294-319`).
 */
export function classifyInvoiceRechargedLine_({
  description = undefined,
  accountCode = undefined,
  accountName = undefined,
  accountType = undefined,
  accountClass = undefined,
  itemName = undefined,
  isLinkedExpense = undefined,
} = {}) {
  if (isLinkedExpense) {
    return { isRecharged: true, reason: "linked_expense" };
  }
  const acctOrItemText = `${String(accountName || "").trim()} ${String(itemName || "").trim()}`.trim();
  if (
    acctOrItemText &&
    /\b(recharg\w*|disbursement\w*|billable\s+expense\w*|reimburs\w*|pass[- ]?through|client\s+expense\w*|expense\s+recover\w*)\b/i.test(
      acctOrItemText
    )
  ) {
    return { isRecharged: true, reason: "account" };
  }
  const normClass = String(accountClass || "").trim().toUpperCase();
  const normType = String(accountType || "").trim().toUpperCase();
  if (
    normClass === "EXPENSE" ||
    normType === "DIRECTCOSTS" ||
    normType === "EXPENSE" ||
    normType === "OVERHEADS" ||
    normType === "COST OF GOODS SOLD" ||
    normType === "OTHER EXPENSE"
  ) {
    return { isRecharged: true, reason: "expense_account" };
  }
  const descText = String(description || "").trim();
  if (
    descText &&
    /\b(recharg\w*|disbursement\w*|reimburs\w*|billable\s+expense\w*|client\s+expense\w*|out[- ]of[- ]pocket|pass[- ]?through|expenses?\s*[:\-]|travel\s*(?:&|and)?\s*(?:subsistence|hotel|accommodation|expenses?)|hotel\s+expenses?|mileage|flights?|train\s+(?:ticket|fare)s?|courier|postage|subsistence)\b/i.test(
      descText
    )
  ) {
    return { isRecharged: true, reason: "description" };
  }
  return { isRecharged: false, reason: "" };
}

/**
 * 100% verbatim port of summarizeInvoiceLineBreakdown_ (`1_Core_and_Xero.gs:325-350`).
 */
export function summarizeInvoiceLineBreakdown_(lineEntries = [], { allowNegative = false } = {}) {
  if (!Array.isArray(lineEntries) || lineEntries.length === 0) {
    return { rechargedAmount: 0, lineBreakdownJson: "" };
  }
  let rechargedSum = 0;
  for (const e of lineEntries) {
    const netAmt = Math.round((Number(e?.netAmount) || 0) * 100) / 100;
    if (Boolean(e?.isRecharged) && netAmt !== 0) {
      rechargedSum += netAmt;
    }
  }
  const compact = lineEntries.slice(0, 500).map((e) => {
    const netAmt = Math.round((Number(e?.netAmount) || 0) * 100) / 100;
    const isRech = Boolean(e?.isRecharged);
    const row = {
      d: String(e?.description || "").trim().slice(0, 120),
      a: netAmt,
      ac: String(e?.accountCode || "").trim().slice(0, 30),
      an: String(e?.accountName || "").trim().slice(0, 60),
      r: isRech ? 1 : 0,
    };
    if (e?.reason) row.rr = String(e.reason);
    if (e?.lineId) row.id = String(e.lineId).trim().slice(0, 80);
    if (e?.taxAmount !== undefined && e?.taxAmount !== null && Number.isFinite(Number(e.taxAmount)) && Math.abs(Number(e.taxAmount)) > 0.0001) {
      row.t = Math.round(Number(e.taxAmount) * 100) / 100;
    }
    return row;
  });
  const roundedRech = Math.round(rechargedSum * 100) / 100;
  return {
    rechargedAmount: allowNegative ? roundedRech : Math.max(0, roundedRech),
    lineBreakdownJson: JSON.stringify(compact),
  };
}

function getLatestCreditNoteSettledDate_(cn) {
  if (cn?.FullyPaidOnDate) return cn.FullyPaidOnDate;

  const parseEpoch = (raw) => {
    if (!raw) return 0;
    const match = String(raw).match(/\/Date\((\d+)/);
    if (match) return parseInt(match[1], 10);
    const d = new Date(raw);
    return isNaN(d.getTime()) ? 0 : d.getTime();
  };

  let latestDateRaw = "";
  let latestMs = 0;

  if (Array.isArray(cn?.Payments)) {
    cn.Payments.forEach((p) => {
      if (p?.Status === "DELETED") return;
      const ms = parseEpoch(p?.Date || p?.DateString);
      if (ms > latestMs) {
        latestMs = ms;
        latestDateRaw = p?.DateString || p?.Date || "";
      }
    });
  }

  if (Array.isArray(cn?.Allocations)) {
    cn.Allocations.forEach((alloc) => {
      const ms = parseEpoch(alloc?.DateString || alloc?.Date);
      if (ms > latestMs) {
        latestMs = ms;
        latestDateRaw = alloc?.DateString || alloc?.Date || "";
      }
    });
  }

  if (!latestDateRaw && String(cn?.Status || "").toUpperCase() === "PAID") {
    latestDateRaw = cn?.DateString || cn?.Date || "";
  }
  return latestDateRaw;
}

function buildXeroCreditNoteMetaJson_(cn) {
  const allocations = Array.isArray(cn?.Allocations) ? cn.Allocations : [];
  const allocatedInvoiceNumbers = [];
  const allocatedInvoiceIds = [];
  const allocationDates = [];
  for (const alloc of allocations) {
    const invNo = String(alloc?.Invoice?.InvoiceNumber || "").trim();
    const invId = String(alloc?.Invoice?.InvoiceID || "").trim();
    const aDate = String(alloc?.DateString || alloc?.Date || "").trim();
    if (invNo && !allocatedInvoiceNumbers.includes(invNo)) allocatedInvoiceNumbers.push(invNo);
    if (invId && !allocatedInvoiceIds.includes(invId)) allocatedInvoiceIds.push(invId);
    if (aDate && !allocationDates.includes(aDate)) allocationDates.push(aDate);
  }
  const payments = Array.isArray(cn?.Payments)
    ? cn.Payments.filter((p) => String(p?.Status || "").toUpperCase() !== "DELETED")
    : [];
  const refundPaymentDates = payments
    .map((p) => String(p?.DateString || p?.Date || "").trim())
    .filter(Boolean);
  return JSON.stringify({
    isCreditNote: true,
    allocatedInvoiceNumbers,
    allocatedInvoiceIds,
    allocationDates,
    hasCashRefund: refundPaymentDates.length > 0,
    refundPaymentDates,
    remainingCredit: Math.max(0, Math.round((parseFloat(cn?.RemainingCredit) || 0) * 100) / 100),
  });
}

/**
 * 100% verbatim port of getLatestInvoicePaymentDate_ (`1_Core_and_Xero.gs:469-517`).
 */
function getLatestInvoicePaymentDate_(inv) {
  if (inv?.FullyPaidOnDate) return inv.FullyPaidOnDate;

  const parseEpoch = (raw) => {
    if (!raw) return 0;
    const match = String(raw).match(/\/Date\((\d+)/);
    if (match) return parseInt(match[1], 10);
    const d = new Date(raw);
    return isNaN(d.getTime()) ? 0 : d.getTime();
  };

  let latestDateRaw = "";
  let latestMs = 0;

  if (Array.isArray(inv?.Payments)) {
    inv.Payments.forEach((p) => {
      if (p.Status === "DELETED") return;
      const ms = parseEpoch(p.Date);
      if (ms > latestMs) {
        latestMs = ms;
        latestDateRaw = p.Date;
      }
    });
  }

  if (Array.isArray(inv?.CreditNotes)) {
    inv.CreditNotes.forEach((cn) => {
      const ms = parseEpoch(cn.AppliedDate || cn.Date);
      if (ms > latestMs) {
        latestMs = ms;
        latestDateRaw = cn.AppliedDate || cn.Date;
      }
    });
  }

  const otherAllocations = [...(inv?.Prepayments || []), ...(inv?.Overpayments || [])];
  otherAllocations.forEach((alloc) => {
    const ms = parseEpoch(alloc.AppliedDate || alloc.Date);
    if (ms > latestMs) {
      latestMs = ms;
      latestDateRaw = alloc.AppliedDate || alloc.Date;
    }
  });

  return latestDateRaw;
}

// ============================================================================
// SUPABASE CHUNK UPSERT / STALE CLEANUP / AUTH HELPERS
// ============================================================================

async function upsertRowsInChunks_(supabase, table, rows, onConflict) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  for (let i = 0; i < rows.length; i += 250) {
    const chunk = rows.slice(i, i + 250);
    const { error } = await supabase.from(table).upsert(chunk, { onConflict });
    if (error) {
      throw new Error(`${table} upsert failed: ${error.message}`);
    }
  }
}

async function fetchAllClientIdsRows_(supabase, table, selectCols, clientId, extraEq = {}) {
  const all = [];
  let from = 0;
  const pageSize = 1000;
  const MAX_DB_PAGES = 200;
  for (let pageIdx = 0; pageIdx < MAX_DB_PAGES; pageIdx++) {
    let q = supabase
      .from(table)
      .select(selectCols)
      .eq("client_id", clientId)
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1);
    for (const [k, v] of Object.entries(extraEq)) {
      q = q.eq(k, v);
    }
    const { data, error } = await q;
    if (error) throw new Error(`${table} select failed: ${error.message}`);
    const batch = Array.isArray(data) ? data : [];
    all.push(...batch);
    if (batch.length < pageSize) break;
    from += pageSize;
    if (pageIdx === MAX_DB_PAGES - 1) {
      console.warn(`[fetchAllClientIdsRows_] Hit MAX_DB_PAGES (${MAX_DB_PAGES}) on ${table} for client ${clientId}.`);
    }
  }
  return all;
}

function readTkiOrOverrideAccountingOrgId_(tki, keyInfoOverride, tool) {
  if (Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0) {
    if (tool === "freeagent" || tool === "sage") return "";
    const cellCoord = tool === "quickbooks" ? "X3" : "X2";
    return String(readKeyInfoCellRaw(keyInfoOverride, cellCoord, "")).trim();
  }
  const extra = tki?.key_info_extra && typeof tki.key_info_extra === "object" ? tki.key_info_extra : {};
  if (tool === "freeagent") return String(extra.freeagentSubdomain || "").trim();
  if (tool === "sage") return String(extra.sageBusinessId || "").trim();
  return String(tool === "quickbooks" ? extra.qbRealmId || "" : extra.xeroTenantId || "").trim();
}

function readTkiOrOverrideStartDate_(tki, keyInfoOverride) {
  if (Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0) {
    return readKeyInfoDateCell(keyInfoOverride, "B2");
  }
  const raw = tki?.fy_start_date;
  if (!raw) return null;
  if (typeof raw === "number" || /^\d{5}$/.test(String(raw).trim())) {
    const d = serialToDate(Number(raw));
    if (d && !isNaN(d.getTime())) return d;
  }
  return parseDateSafe_(raw);
}

async function resolveAccountingAuth_(ctx, stateOrGrid, tool, tokenOverride = null) {
  const isRawGrid = Array.isArray(stateOrGrid);
  const keyInfoOverride = isRawGrid
    ? stateOrGrid
    : Array.isArray(stateOrGrid?.keyInfoOverride) && stateOrGrid.keyInfoOverride.length > 0
      ? stateOrGrid.keyInfoOverride
      : null;
  const tki = !isRawGrid ? stateOrGrid?.tki || null : null;
  const rawId = readTkiOrOverrideAccountingOrgId_(tki, keyInfoOverride, tool);

  if (tokenOverride && typeof tokenOverride === "object" && tokenOverride.accessToken) {
    const resolvedId = String(
      rawId ||
      tokenOverride.tenantOrRealmId ||
      (tool === "quickbooks"
        ? tokenOverride.realmId || tokenOverride.tenantId || ""
        : tokenOverride.tenantId || tokenOverride.realmId || "")
    ).trim();
    return {
      accessToken: tokenOverride.accessToken,
      tenantOrRealmId: resolvedId,
      shouldHealOrgId: !keyInfoOverride && !rawId && Boolean(resolvedId),
    };
  }

  const brokerRes = await resolveBrokerTokenInProcess(ctx, tool);
  if (!brokerRes || brokerRes.status !== 200 || !brokerRes.body?.accessToken) {
    const errMsg = brokerRes?.body?.error || `Failed to obtain ${tool} token from Pulse Vault.`;
    const err = new Error(errMsg);
    err.reconnectRequired = Boolean(brokerRes?.body?.reconnectRequired);
    throw err;
  }

  const brokerId = String(
    tool === "quickbooks"
      ? brokerRes.body.realmId || brokerRes.body.tenantId || ""
      : brokerRes.body.tenantId || brokerRes.body.realmId || ""
  ).trim();
  const tenantOrRealmId = rawId || brokerId;

  return {
    accessToken: brokerRes.body.accessToken,
    tenantOrRealmId,
    shouldHealOrgId: !keyInfoOverride && !rawId && Boolean(tenantOrRealmId),
  };
}

// ============================================================================
// INVOICE DELTA LOG FORMATTING (100% VERBATIM 1_Core_and_Xero.gs:930-1005)
// ============================================================================

function formatNewInvoiceLogEntry_(row, tz = "Europe/London") {
  const invNum = String(row[2] || "N/A").trim();
  const clientName = String(row[1] || "Unknown Client").trim();
  const desc = String(row[3] || "No description").trim();
  const invType = String(row[4] || "").trim().toUpperCase();
  const isCn = invType === "ACCRECCREDIT" || invType === "CREDITMEMO";
  const subTotal = parseFloat(row[13]) || 0;
  const tax = parseFloat(row[14]) || 0;
  const vatMark = Math.abs(tax) > 0.005 ? " +VAT" : "";
  const sentDate = formatLogDate_(row[5], tz);
  const dueDate = formatLogDate_(row[6], tz);
  const amtStr = formatLogAmount_(subTotal);
  return `${isCn ? "CN" : "Inv"} #${invNum} (${clientName} | ${desc}) - Amount: £${amtStr}${vatMark} | Sent: ${sentDate || "N/A"} | Due: ${dueDate || "N/A"}`;
}

function getInvoiceFieldChanges_(oldRow, newRow, headersMap = INVOICE_LOG_HEADERS_MAP, tz = "Europe/London") {
  const changes = [];
  const maxCols = Math.max(oldRow.length, newRow.length);
  for (let c = 1; c < maxCols; c++) {
    // Skip LineBreakdown (idx 18), CreditNoteMeta (idx 19), and Payments (idx 20) JSON metadata columns from AutoLog noise
    if (c === 18 || c === 19 || c === 20) continue;
    const oldVal = oldRow[c];
    const newVal = newRow[c];

    // Dates: Sent Date (5), Due Date (6), Fully Paid Date (11)
    if (c === 5 || c === 6 || c === 11) {
      const oldYmd = normalizeDateToYmd_(oldVal, tz);
      const newYmd = normalizeDateToYmd_(newVal, tz);
      if (oldYmd === newYmd) continue;
      const headerName = headersMap[c] || `Col ${c}`;
      const oldFormatted = formatLogDate_(oldVal, tz) || (oldVal ? String(oldVal) : "Blank");
      const newFormatted = formatLogDate_(newVal, tz) || (newVal ? String(newVal) : "Blank");
      if (oldFormatted !== newFormatted) {
        changes.push(`${headerName}: '${oldFormatted}' -> '${newFormatted}'`);
      }
      continue;
    }

    // Amounts: Amount Due (8), Amount Paid (9), Total (10), SubTotal (13), Total Tax (14), Recharged Amount (17)
    if (c === 8 || c === 9 || c === 10 || c === 13 || c === 14 || c === 17) {
      let cleanOld = oldVal;
      if (cleanOld instanceof Date) {
        const epochZero = new Date(1899, 11, 30).getTime();
        cleanOld = Math.round(((cleanOld.getTime() - epochZero) / 86400000) * 100) / 100;
      }
      let cleanNew = newVal;
      if (cleanNew instanceof Date) {
        const epochZero = new Date(1899, 11, 30).getTime();
        cleanNew = Math.round(((cleanNew.getTime() - epochZero) / 86400000) * 100) / 100;
      }
      const n1 = cleanOld === null || cleanOld === undefined || cleanOld === "" ? 0 : Number(cleanOld);
      const n2 = cleanNew === null || cleanNew === undefined || cleanNew === "" ? 0 : Number(cleanNew);
      if (!isNaN(n1) && !isNaN(n2) && Math.abs(n1 - n2) < 0.005) continue;
      const headerName = headersMap[c] || `Col ${c}`;
      const oldFormatted = formatLogAmount_(cleanOld);
      const newFormatted = formatLogAmount_(cleanNew);
      if (oldFormatted !== newFormatted) {
        changes.push(`${headerName}: '${oldFormatted}' -> '${newFormatted}'`);
      }
      continue;
    }

    const stripFormulaEscape = (v) => (typeof v === "string" && /^'[=+\-@]/.test(v) ? v.slice(1) : v);
    const cmpOld = stripFormulaEscape(oldVal);
    const cmpNew = stripFormulaEscape(newVal);
    if (valuesAreDifferent_(cmpOld, cmpNew)) {
      const headerName = headersMap[c] || `Col ${c}`;
      const oldFormatted =
        cmpOld === null || cmpOld === undefined || String(cmpOld).trim() === "" ? "Blank" : String(cmpOld).trim();
      const newFormatted =
        cmpNew === null || cmpNew === undefined || String(cmpNew).trim() === "" ? "Blank" : String(cmpNew).trim();
      if (oldFormatted !== newFormatted) {
        changes.push(`${headerName}: '${oldFormatted}' -> '${newFormatted}'`);
      }
    }
  }
  return changes;
}

function normalizePaymentsJsonCell_(rawVal) {
  const cleaned = String(rawVal ?? "").replace(/^'/, "").trim();
  return !cleaned || cleaned === "[]" ? "" : cleaned;
}

export function compareInvoiceRowsEqual_(oldRowRead, newRowRaw) {
  const changes = getInvoiceFieldChanges_(oldRowRead, newRowRaw, INVOICE_LOG_HEADERS_MAP, "Europe/London");
  const oldBk = String(oldRowRead?.[18] || "").replace(/^'/, "").trim();
  const newBk = String(newRowRaw?.[18] || "").replace(/^'/, "").trim();
  const oldMeta = String(oldRowRead?.[19] || "").replace(/^'/, "").trim();
  const newMeta = String(newRowRaw?.[19] || "").replace(/^'/, "").trim();
  const oldPay = normalizePaymentsJsonCell_(oldRowRead?.[20]);
  const newPay = normalizePaymentsJsonCell_(newRowRaw?.[20]);
  return changes.length === 0 && oldBk === newBk && oldMeta === newMeta && oldPay === newPay;
}

// ============================================================================
// XERO & QUICKBOOKS INVOICE PULLS (100% VERBATIM)
// ============================================================================

async function fetchXeroInvoicesRows_({
  accessToken,
  tenantId,
  importMode,
  cutoffDate,
  fetchImpl,
  sleepImpl,
}) {
  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const xeroCutoffDtExpr =
    cutoffDate instanceof Date && !Number.isNaN(cutoffDate.getTime())
      ? `DateTime(${cutoffDate.getFullYear()},${cutoffDate.getMonth() + 1},${cutoffDate.getDate()})`
      : null;
  const invWhere = xeroCutoffDtExpr
    ? `Type=="ACCREC" AND Status!="VOIDED" AND Status!="DELETED" AND (Status=="AUTHORISED" OR Date>=${xeroCutoffDtExpr} OR FullyPaidOnDate>=${xeroCutoffDtExpr})`
    : `Type=="ACCREC" AND Status!="VOIDED" AND Status!="DELETED"`;
  const baseUrl = `https://api.xero.com/api.xro/2.0/Invoices?where=${encodeURIComponent(invWhere)}&order=Date%20DESC`;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "xero-tenant-id": tenantId,
    Accept: "application/json",
  };

  // Non-fatal Chart of Accounts fetch to classify recharged expense line items
  const xeroAccountMap = Object.create(null);
  try {
    const acctRes = await fetchXeroWithRetry_(
      "https://api.xero.com/api.xro/2.0/Accounts",
      { headers },
      { label: "Xero Chart of Accounts", fetchImpl, sleepImpl: sleeper }
    );
    if (acctRes.ok && Array.isArray(acctRes.json?.Accounts)) {
      for (const acc of acctRes.json.Accounts) {
        const code = String(acc?.Code || "").trim();
        if (code) {
          xeroAccountMap[code] = {
            name: acc.Name || "",
            type: String(acc.Type || "").toUpperCase(),
            class: String(acc.Class || "").toUpperCase(),
          };
        }
      }
    }
  } catch {
    // Non-fatal
  }

  let allInvoices = [];
  let page = 1;
  let keepFetching = true;
  while (keepFetching) {
    if (page > 1) await sleeper(350);
    const res = await fetchXeroWithRetry_(
      `${baseUrl}&page=${page}`,
      { headers },
      { label: `Xero ACCREC Invoices p${page}`, fetchImpl, sleepImpl: sleeper }
    );
    if (!res.ok) {
      throw new Error(`Xero API Error on Page ${page}: ${res.text || res.status}`);
    }
    const pageInvoices = Array.isArray(res.json?.Invoices) ? res.json.Invoices : [];
    if (pageInvoices.length > 0) {
      allInvoices = allInvoices.concat(pageInvoices);
      if (pageInvoices.length < 100) keepFetching = false;
      else page++;
    } else {
      keepFetching = false;
    }
    if (keepFetching && page > 200) {
      throw new Error("Xero invoice pagination exceeded 200-page safety limit; aborting sync to prevent partial truncation.");
    }
  }

  const invoices = allInvoices.filter((inv) => {
    const rawStatus = String(inv?.Status || "").trim().toUpperCase();
    if (rawStatus === "VOIDED" || rawStatus === "DELETED") return false;
    const invDate = new Date(inv.DateString || inv.Date);
    if (!(invDate < cutoffDate)) return true;
    const amtDue = parseFloat(inv.AmountDue) || 0;
    if (rawStatus === "AUTHORISED" && amtDue > 0.01) return true;
    if (inv.FullyPaidOnDate) {
      const m = String(inv.FullyPaidOnDate).match(/\d+/);
      const paidMs = m ? parseInt(m[0], 10) : Date.parse(inv.FullyPaidOnDate);
      if (Number.isFinite(paidMs) && paidMs >= cutoffDate.getTime()) return true;
    }
    return false;
  });

  const getEffectiveValues = (inv) => {
    // First-class credit notes are ingested as standalone negative ACCRECCREDIT rows,
    // so keep ACCREC invoices at their original gross amounts (do not subtract AmountCredited).
    const originalTotal = parseFloat(inv.Total) || 0;
    return {
      total: originalTotal,
      subTotal: parseFloat(inv.SubTotal) || 0,
      tax: parseFloat(inv.TotalTax) || 0,
      ratio: 1,
    };
  };

  const buildXeroLineEntries = (inv, eff, sign = 1, parentId = "") => {
    if (!Array.isArray(inv.LineItems) || inv.LineItems.length === 0) return [];
    const type = String(inv.LineAmountTypes || "Exclusive").toUpperCase();
    return inv.LineItems.map((line, idx) => {
      const rawLineAmt = parseFloat(line.LineAmount) || 0;
      const rawLineTax = parseFloat(line.TaxAmount) || 0;
      const effectiveLineAmt = rawLineAmt * eff.ratio;
      const effectiveLineTax = rawLineTax * eff.ratio;
      const lineSubTotal = type === "INCLUSIVE" ? effectiveLineAmt - effectiveLineTax : effectiveLineAmt;
      const acctCode = String(line.AccountCode || "").trim();
      const acctMeta = acctCode ? xeroAccountMap[acctCode] : null;
      const cls = classifyInvoiceRechargedLine_({
        description: line.Description || "",
        accountCode: acctCode,
        accountName: acctMeta?.name || "",
        accountType: acctMeta?.type || "",
        accountClass: acctMeta?.class || "",
        itemName: line.Item?.Name || line.ItemCode || "",
        isLinkedExpense: false,
      });
      const rawLineItemId = String(line.LineItemID || "").trim();
      const lineId = rawLineItemId || (parentId ? `${parentId}-idx-${idx + 1}` : "");
      return {
        lineId,
        description: line.Description || "",
        netAmount: lineSubTotal * sign,
        taxAmount: Math.round(effectiveLineTax * sign * 100) / 100,
        accountCode: acctCode,
        accountName: acctMeta?.name || "",
        isRecharged: cls.isRecharged,
        reason: cls.reason,
      };
    });
  };

  const mappedData = [];

  if (importMode === "Lines") {
    for (const inv of invoices) {
      const invStatusUpper = String(inv.Status || "").trim().toUpperCase();
      const isUnauthorisedDraft = invStatusUpper === "DRAFT" || invStatusUpper === "SUBMITTED";
      const isPaid = !isUnauthorisedDraft && invStatusUpper === "PAID";
      const parentRef = inv.Reference || "";
      const eff = getEffectiveValues(inv);
      const lineEntries = buildXeroLineEntries(inv, eff, 1, String(inv.InvoiceID || "").trim());
      const rawAmountDue = isUnauthorisedDraft
        ? Math.max(0, eff.total)
        : inv.AmountDue !== undefined && inv.AmountDue !== null && inv.AmountDue !== ""
          ? Math.max(0, parseFloat(inv.AmountDue) || 0)
          : Math.max(0, Math.round((eff.total - (parseFloat(inv.AmountPaid) || 0)) * 100) / 100);
      const settledTotal = isUnauthorisedDraft
        ? 0
        : isPaid
          ? eff.total
          : Math.max(0, Math.round((eff.total - rawAmountDue) * 100) / 100);
      const currentBalance = isUnauthorisedDraft
        ? Math.max(0, eff.total)
        : isPaid
          ? 0
          : rawAmountDue;

      if (Array.isArray(inv.LineItems) && inv.LineItems.length > 0) {
        const type = String(inv.LineAmountTypes || "Exclusive").toUpperCase();
        const rawLineFinancials = inv.LineItems.map((line) => {
          const rawLineAmt = line.LineAmount || 0;
          const rawLineTax = line.TaxAmount || 0;
          const effectiveLineAmt = rawLineAmt * eff.ratio;
          const effectiveLineTax = rawLineTax * eff.ratio;
          let lineTotal = 0;
          let lineSubTotal = 0;
          if (type === "INCLUSIVE") {
            lineTotal = effectiveLineAmt;
            lineSubTotal = effectiveLineAmt - effectiveLineTax;
          } else {
            lineSubTotal = effectiveLineAmt;
            lineTotal = effectiveLineAmt + effectiveLineTax;
          }
          return {
            lineTotal: Math.round(lineTotal * 100) / 100,
            lineSubTotal,
            effectiveLineTax,
          };
        });

        const rawLinePaids = rawLineFinancials.map((fin) => {
          if (isPaid || currentBalance <= 0.005) return fin.lineTotal;
          if (settledTotal <= 0.005) return 0;
          const lineRatio = eff.total > 0 ? fin.lineTotal / eff.total : 1 / inv.LineItems.length;
          return Math.round(settledTotal * lineRatio * 100) / 100;
        });

        if (!isPaid && currentBalance > 0.005 && settledTotal > 0.005 && inv.LineItems.length > 0) {
          const sumLinePaids = rawLinePaids.reduce((s, p) => s + p, 0);
          const paidDiff = Math.round((settledTotal - sumLinePaids) * 100) / 100;
          if (Math.abs(paidDiff) > 0 && Math.abs(paidDiff) <= 0.05) {
            let maxIdx = 0;
            for (let li = 1; li < rawLinePaids.length; li++) {
              if (rawLinePaids[li] > rawLinePaids[maxIdx]) maxIdx = li;
            }
            if (rawLinePaids[maxIdx] + paidDiff >= 0) {
              rawLinePaids[maxIdx] = Math.round((rawLinePaids[maxIdx] + paidDiff) * 100) / 100;
            }
          }
        }

        inv.LineItems.forEach((line, index) => {
          const lineId = `${inv.InvoiceID}-${index + 1}`;
          const lineInvNumber = `${inv.InvoiceNumber}-${index + 1}`;
          const lineDesc = line.Description || "";
          const combinedRef = [parentRef, lineDesc].filter(Boolean).join(" - ");
          const fin = rawLineFinancials[index];
          const lineAmountPaid = rawLinePaids[index];
          const lineAmountDue = Math.max(0, Math.round((fin.lineTotal - lineAmountPaid) * 100) / 100);
          const linePaidDate = getLatestInvoicePaymentDate_(inv);
          const lineSummary = summarizeInvoiceLineBreakdown_(lineEntries[index] ? [lineEntries[index]] : []);

          mappedData.push([
            lineId,
            inv.Contact?.Name,
            lineInvNumber,
            combinedRef,
            inv.Type,
            inv.DateString,
            inv.DueDateString,
            inv.Status,
            lineAmountDue,
            lineAmountPaid,
            fin.lineTotal,
            linePaidDate,
            inv.SentToContact,
            fin.lineSubTotal,
            fin.effectiveLineTax,
            inv.CurrencyCode,
            inv.CurrencyRate,
            lineSummary.rechargedAmount,
            lineSummary.lineBreakdownJson,
            "",
            JSON.stringify(
              Array.isArray(inv.Payments)
                ? inv.Payments
                    .filter((p) => p && String(p.Status || "").toUpperCase() !== "DELETED")
                    .map((p) => ({
                      paymentId: String(p.PaymentID || "").trim(),
                      date: normalizeDateToYmd_(p.DateString || p.Date || ""),
                      amount: Math.round((Number(p.Amount) || 0) * 100) / 100,
                    }))
                    .filter((p) => Math.abs(p.amount) > 0.005)
                : []
            ),
          ]);
        });
      }
    }
  } else {
    for (const invoice of invoices) {
      const eff = getEffectiveValues(invoice);
      const invStatusUpper = String(invoice.Status || "").trim().toUpperCase();
      const isUnauthorisedDraft = invStatusUpper === "DRAFT" || invStatusUpper === "SUBMITTED";
      const lineSummary = summarizeInvoiceLineBreakdown_(buildXeroLineEntries(invoice, eff, 1, String(invoice.InvoiceID || "").trim()));
      const newBalance = isUnauthorisedDraft
        ? Math.max(0, eff.total)
        : invoice.AmountDue !== undefined && invoice.AmountDue !== null && invoice.AmountDue !== ""
          ? Math.max(0, parseFloat(invoice.AmountDue) || 0)
          : Math.max(0, Math.round((eff.total - (parseFloat(invoice.AmountPaid) || 0)) * 100) / 100);
      const cashPaid = isUnauthorisedDraft ? 0 : Math.max(0, Math.round((eff.total - newBalance) * 100) / 100);
      const invoicePaidDate = isUnauthorisedDraft ? "" : getLatestInvoicePaymentDate_(invoice);

      mappedData.push([
        invoice.InvoiceID,
        invoice.Contact?.Name,
        invoice.InvoiceNumber,
        invoice.Reference,
        invoice.Type,
        invoice.DateString,
        invoice.DueDateString,
        invoice.Status,
        newBalance,
        cashPaid,
        eff.total,
        invoicePaidDate,
        invoice.SentToContact,
        eff.subTotal,
        eff.tax,
        invoice.CurrencyCode,
        invoice.CurrencyRate,
        lineSummary.rechargedAmount,
        lineSummary.lineBreakdownJson,
        "",
        JSON.stringify(
          Array.isArray(invoice.Payments)
            ? invoice.Payments
                .filter((p) => p && String(p.Status || "").toUpperCase() !== "DELETED")
                .map((p) => ({
                  paymentId: String(p.PaymentID || "").trim(),
                  date: normalizeDateToYmd_(p.DateString || p.Date || ""),
                  amount: Math.round((Number(p.Amount) || 0) * 100) / 100,
                }))
                .filter((p) => Math.abs(p.amount) > 0.005)
            : []
        ),
      ]);
    }
  }

  // Pull customer credit notes (`ACCRECCREDIT`) as first-class negative rows dated on each credit note's own issue date
  let allCreditNotes = [];
  let cnPage = 1;
  let keepFetchingCn = true;
  const cnBaseUrl = "https://api.xero.com/api.xro/2.0/CreditNotes?where=Type%3d%3d%22ACCRECCREDIT%22&order=Date%20DESC";
  while (keepFetchingCn) {
    if (cnPage > 1 || allInvoices.length > 0) await sleeper(350);
    const cnRes = await fetchXeroWithRetry_(
      `${cnBaseUrl}&page=${cnPage}`,
      { headers },
      { label: `Xero ACCRECCREDIT CreditNotes p${cnPage}`, fetchImpl, sleepImpl: sleeper }
    );
    if (!cnRes.ok) {
      throw new Error(`Xero CreditNotes API Error on Page ${cnPage}: ${cnRes.text || cnRes.status}`);
    }
    const pageCns = Array.isArray(cnRes.json?.CreditNotes) ? cnRes.json.CreditNotes : [];
    if (pageCns.length > 0) {
      allCreditNotes = allCreditNotes.concat(pageCns);
      const lastCn = pageCns[pageCns.length - 1];
      const lastCnDate = new Date(lastCn.DateString || lastCn.Date);
      if (lastCnDate < cutoffDate || pageCns.length < 100) keepFetchingCn = false;
      else cnPage++;
    } else {
      keepFetchingCn = false;
    }
    if (keepFetchingCn && cnPage > 200) {
      throw new Error("Xero credit note pagination exceeded 200-page safety limit; aborting sync to prevent partial truncation.");
    }
  }

  const creditNotes = allCreditNotes.filter((cn) => {
    const cnDate = new Date(cn.DateString || cn.Date);
    return !(cnDate < cutoffDate);
  });

  for (const cn of creditNotes) {
    const rawStatus = String(cn.Status || "").trim().toUpperCase();
    const isVoidOrDeleted = rawStatus === "VOIDED" || rawStatus === "DELETED";
    if (isVoidOrDeleted) continue;
    const isPaidCn = rawStatus === "PAID";
    const sentToContactFlag = Boolean(cn.SentToContact === true || rawStatus === "AUTHORISED" || isPaidCn);
    const absTotal = Math.abs(parseFloat(cn.Total) || 0);
    const absSubTotal = Math.abs(parseFloat(cn.SubTotal) || 0);
    const absTax = Math.abs(parseFloat(cn.TotalTax) || 0);
    const remCredit = isVoidOrDeleted || rawStatus === "DRAFT"
      ? 0
      : Math.min(absTotal, Math.max(0, parseFloat(cn.RemainingCredit) || 0));
    const appliedOrRefunded = Math.max(0, Math.round((absTotal - remCredit) * 100) / 100);
    const cnDateStr = cn.DateString || cn.Date || "";
    const settledDate = getLatestCreditNoteSettledDate_(cn);
    const cnMetaJson = buildXeroCreditNoteMetaJson_(cn);
    const cnMetaObj = JSON.parse(cnMetaJson);
    const allocLabel = cnMetaObj.allocatedInvoiceNumbers.length > 0
      ? `Credit for ${cnMetaObj.allocatedInvoiceNumbers.join(", ")}`
      : "";
    const parentRef = String(cn.Reference || "").trim() || allocLabel;
    const cnNumber = String(cn.CreditNoteNumber || cn.CreditNoteID || "").trim();
    const lineEntries = buildXeroLineEntries(cn, { ratio: 1 }, -1, String(cn.CreditNoteID || "").trim());

    if (importMode === "Lines" && Array.isArray(cn.LineItems) && cn.LineItems.length > 0) {
      const type = String(cn.LineAmountTypes || "Exclusive").toUpperCase();
      const rawLineFinancials = cn.LineItems.map((line) => {
        const rawLineAmt = Math.abs(parseFloat(line.LineAmount) || 0);
        const rawLineTax = Math.abs(parseFloat(line.TaxAmount) || 0);
        let lineTotal = 0;
        let lineSubTotal = 0;
        if (type === "INCLUSIVE") {
          lineTotal = rawLineAmt;
          lineSubTotal = rawLineAmt - rawLineTax;
        } else {
          lineSubTotal = rawLineAmt;
          lineTotal = rawLineAmt + rawLineTax;
        }
        return {
          lineTotal: Math.round(lineTotal * 100) / 100,
          lineSubTotal,
          lineTax: rawLineTax,
        };
      });

      const rawLinePaids = rawLineFinancials.map((fin) => {
        if (isPaidCn || remCredit <= 0.005) return fin.lineTotal;
        if (appliedOrRefunded <= 0.005) return 0;
        const lineRatio = absTotal > 0 ? fin.lineTotal / absTotal : 1 / cn.LineItems.length;
        return Math.round(appliedOrRefunded * lineRatio * 100) / 100;
      });

      cn.LineItems.forEach((line, index) => {
        const lineId = `${cn.CreditNoteID}-${index + 1}`;
        const lineCnNumber = `${cnNumber}-${index + 1}`;
        const lineDesc = String(line.Description || "").trim();
        const combinedRef = [parentRef, lineDesc].filter(Boolean).join(" - ");
        const fin = rawLineFinancials[index];
        const linePaid = rawLinePaids[index];
        const lineDue = Math.max(0, Math.round((fin.lineTotal - linePaid) * 100) / 100);
        const lineSummary = summarizeInvoiceLineBreakdown_(lineEntries[index] ? [lineEntries[index]] : [], { allowNegative: true });

        mappedData.push([
          lineId,
          cn.Contact?.Name,
          lineCnNumber,
          combinedRef,
          "ACCRECCREDIT",
          cnDateStr,
          cnDateStr,
          cn.Status,
          lineDue > 0 ? -lineDue : 0,
          linePaid > 0 ? -linePaid : 0,
          fin.lineTotal > 0 ? -fin.lineTotal : 0,
          settledDate,
          sentToContactFlag,
          fin.lineSubTotal > 0 ? -fin.lineSubTotal : 0,
          fin.lineTax > 0 ? -fin.lineTax : 0,
          cn.CurrencyCode,
          cn.CurrencyRate,
          lineSummary.rechargedAmount,
          lineSummary.lineBreakdownJson,
          cnMetaJson,
          JSON.stringify(Array.isArray(cn.Payments) ? cn.Payments : []),
        ]);
      });
    } else {
      const lineSummary = summarizeInvoiceLineBreakdown_(lineEntries, { allowNegative: true });
      mappedData.push([
        cn.CreditNoteID,
        cn.Contact?.Name,
        cnNumber,
        parentRef,
        "ACCRECCREDIT",
        cnDateStr,
        cnDateStr,
        cn.Status,
        remCredit > 0 ? -remCredit : 0,
        appliedOrRefunded > 0 ? -appliedOrRefunded : 0,
        absTotal > 0 ? -absTotal : 0,
        settledDate,
        sentToContactFlag,
        absSubTotal > 0 ? -absSubTotal : 0,
        absTax > 0 ? -absTax : 0,
        cn.CurrencyCode,
        cn.CurrencyRate,
        lineSummary.rechargedAmount,
        lineSummary.lineBreakdownJson,
        cnMetaJson,
        JSON.stringify(Array.isArray(cn.Payments) ? cn.Payments : []),
      ]);
    }
  }

  return mappedData;
}

async function fetchQBTaxCodeRateMap_({ accessToken, realmId, fetchImpl }) {
  assertValidQBRealmId(realmId);
  const map = Object.create(null);
  const baseUrl = "https://quickbooks.api.intuit.com";
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };

  try {
    const query = encodeURIComponent("SELECT * FROM TaxCode MAXRESULTS 100");
    const res = await fetchQuickBooksWithRetry_(
      `${baseUrl}/v3/company/${realmId}/query?query=${query}`,
      { headers },
      { label: "QB TaxCode", fetchImpl }
    );
    if (res.ok) {
      const taxCodes = res.json?.QueryResponse?.TaxCode || [];
      for (const tc of taxCodes) {
        const id = String(tc?.Id || "").trim();
        const name = String(tc?.Name || "").trim().toLowerCase();
        const desc = String(tc?.Description || "").trim().toLowerCase();
        let rate = null;

        let searchString = `${tc?.Name || ""} ${desc}`;
        if (Array.isArray(tc?.SalesTaxRateList?.TaxRateDetail)) {
          for (const detail of tc.SalesTaxRateList.TaxRateDetail) {
            if (detail?.TaxRateRef?.name) searchString += ` ${detail.TaxRateRef.name}`;
          }
        }

        const pctMatch = searchString.match(/(\d+(?:\.\d+)?)%/);
        if (pctMatch) {
          rate = parseFloat(pctMatch[1]) / 100;
        } else if (
          tc?.Taxable === false ||
          name === "non" ||
          name === "no vat" ||
          name.includes("no vat") ||
          name.includes("exempt") ||
          name.includes("zero") ||
          desc.includes("exempt") ||
          desc.includes("no vat")
        ) {
          rate = 0;
        } else if (
          name === "tax" ||
          name === "standard" ||
          name === "standard rate" ||
          name === "standard vat" ||
          desc.includes("standard")
        ) {
          rate = 0.2;
        }

        if (id && rate !== null) {
          map[id] = rate;
        }
      }
    }
  } catch {
    // Non-fatal
  }
  return map;
}

export function extractQuickBooksPaymentAllocations_(paymentDocs, targetTxnType = "Invoice") {
  const dateMap = new Map(), amountByPaymentAndTarget = new Map();
  const targetTypeLower = String(targetTxnType || "Invoice").trim().toLowerCase();
  for (const p of Array.isArray(paymentDocs) ? paymentDocs : []) {
    if (!p || typeof p !== "object") continue;
    const pid = String(p.Id ?? "").trim();
    if (!pid) continue;
    if (p.TxnDate) dateMap.set(pid, p.TxnDate);
    for (const line of Array.isArray(p.Line) ? p.Line : []) {
      const lineAmt = Number(line?.Amount);
      if (!Number.isFinite(lineAmt) || Math.abs(lineAmt) <= 0.005) continue;
      const targets = (Array.isArray(line?.LinkedTxn) ? line.LinkedTxn : [])
        .filter((lt) => String(lt?.TxnType || "").trim().toLowerCase() === targetTypeLower && String(lt?.TxnId ?? "").trim() !== "")
        .map((lt) => String(lt.TxnId).trim());
      if (targets.length === 0) continue;
      const shareAmt = lineAmt / targets.length;
      for (const tid of targets) amountByPaymentAndTarget.set(`${pid}::${tid}`, Math.round(((amountByPaymentAndTarget.get(`${pid}::${tid}`) || 0) + shareAmt) * 100) / 100);
    }
  }
  return { dateMap, amountByPaymentAndTarget };
}

export function buildQuickBooksLinkedPaymentsList_({
  linkedTxns, txnType = "Payment", targetDocId = "", dateMap = null, amountByPaymentAndTarget = null, scaleRatio = 1, currencyRate = undefined,
}) {
  if (!Array.isArray(linkedTxns) || linkedTxns.length === 0) return [];
  const isBillPayment = txnType === "BillPayment", docId = String(targetDocId ?? "").trim(), seenPids = new Set(), out = [];
  for (const txn of linkedTxns) {
    if (!txn || typeof txn !== "object") continue;
    const tType = String(txn.TxnType || "");
    if (!(isBillPayment ? tType.startsWith("BillPayment") : tType === txnType)) continue;
    const pid = String(txn.TxnId ?? "").trim();
    if (pid) { if (seenPids.has(pid)) continue; seenPids.add(pid); }
    const date = normalizeDateToYmd_((dateMap instanceof Map ? (dateMap.get(pid) ?? dateMap.get(txn.TxnId) ?? "") : "") || "");
    const allocAmt = amountByPaymentAndTarget instanceof Map && pid && docId ? amountByPaymentAndTarget.get(`${pid}::${docId}`) : undefined;
    const amount = Math.round((allocAmt !== undefined ? allocAmt : (Number(txn.Amount) || 0)) * (Number(scaleRatio) || 1) * 100) / 100;
    if (!pid && !date && Math.abs(amount) <= 0.005) continue;
    const entry = { paymentId: pid, date, amount };
    if (currencyRate !== undefined) entry.currencyRate = currencyRate;
    out.push(entry);
  }
  return out;
}

async function fetchQuickBooksPaymentDates_({ paymentIds, accessToken, realmId, fetchImpl, sleepImpl }) {
  const uniqueIds = Array.from(new Set((paymentIds || []).map((id) => String(id).trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return { dateMap: new Map(), amountByPaymentAndTarget: new Map() };
  const safeRealmId = assertValidQBRealmId(realmId);
  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const baseUrl = "https://quickbooks.api.intuit.com";
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };

  const allPayments = [];
  for (let i = 0; i < uniqueIds.length; i += 30) {
    const batch = uniqueIds.slice(i, i + 30);
    const idList = batch.map((id) => `'${String(id).replace(/[^0-9a-zA-Z_-]/g, "")}'`).join(",");
    const query = encodeURIComponent(`SELECT * FROM Payment WHERE Id IN (${idList})`);
    const res = await fetchQuickBooksWithRetry_(
      `${baseUrl}/v3/company/${safeRealmId}/query?query=${query}`,
      { headers, fetchImpl, sleepImpl: sleeper },
      { label: "QB Invoices Query", fetchImpl, sleepImpl: sleeper }
    );
    if (!res.ok) {
      throw new Error(
        `QuickBooks Payment query failed (HTTP ${res.status}): ${String(res.text || "").slice(0, 300)}`
      );
    }
    const payments = res.json?.QueryResponse?.Payment || [];
    for (const p of payments) {
      if (p && typeof p === "object") allPayments.push(p);
    }
    if (i + 30 < uniqueIds.length) await sleeper(100);
  }
  return extractQuickBooksPaymentAllocations_(allPayments, "Invoice");
}

function isQuickBooksVoidedDoc_(doc) {
  if (!doc || typeof doc !== "object") return false;
  const totalAmt = Math.abs(parseFloat(doc.TotalAmt) || 0);
  const balAmt = Math.abs(parseFloat(doc.Balance ?? doc.RemainingCredit) || 0);
  if (totalAmt >= 0.005 || balAmt >= 0.005) return false;
  return /\bvoided\b/i.test(String(doc.PrivateNote || ""));
}

async function fetchQuickBooksInvoicesRows_({
  accessToken,
  realmId,
  importMode,
  cutoffDate,
  nowDate,
  fetchImpl,
  sleepImpl,
}) {
  const safeRealmId = assertValidQBRealmId(realmId);
  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const baseUrl = "https://quickbooks.api.intuit.com";
  const dateStr = formatDateUtcYmd_(cutoffDate);
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };

  const pageSize = 500;
  const MAX_QB_PAGES = 100;
  const queryPaginatedQbInvoices = async (whereClause, label) => {
    const collected = [];
    let startPosition = 1;
    let pagesFetched = 0;
    while (pagesFetched < MAX_QB_PAGES) {
      const query = encodeURIComponent(
        `SELECT * FROM Invoice WHERE ${whereClause} STARTPOSITION ${startPosition} MAXRESULTS ${pageSize}`
      );
      const res = await fetchQuickBooksWithRetry_(
        `${baseUrl}/v3/company/${safeRealmId}/query?query=${query}`,
        { headers, fetchImpl, sleepImpl: sleeper },
        { label, fetchImpl, sleepImpl: sleeper }
      );
      if (!res.ok) {
        throw new Error(`API request failed: ${res.text || res.status}`);
      }
      const invoicesOnPage = res.json?.QueryResponse?.Invoice;
      if (Array.isArray(invoicesOnPage) && invoicesOnPage.length > 0) {
        collected.push(...invoicesOnPage);
        startPosition += invoicesOnPage.length;
        pagesFetched += 1;
        if (invoicesOnPage.length < pageSize) break;
        if (pagesFetched >= MAX_QB_PAGES) {
          console.warn(`[${label}] Hit MAX_QB_PAGES (${MAX_QB_PAGES}) safety cap (${collected.length} rows).`);
          break;
        }
      } else {
        break;
      }
      await sleeper(200);
    }
    return collected;
  };

  const [recentInvoices, openInvoices, updatedInvoices] = await Promise.all([
    queryPaginatedQbInvoices(`TxnDate >= '${dateStr}'`, "QB Invoices Query"),
    queryPaginatedQbInvoices("Balance > '0'", "QB Open Invoices Query"),
    queryPaginatedQbInvoices(`MetaData.LastUpdatedTime >= '${dateStr}'`, "QB Updated Invoices Query"),
  ]);

  const seenInvIds = new Set();
  const seenInvObjs = new Set();
  const allInvoices = [];
  for (const inv of [...recentInvoices, ...openInvoices, ...updatedInvoices]) {
    if (!inv || typeof inv !== "object") continue;
    const invId = String(inv.Id || "").trim();
    if (invId) {
      if (seenInvIds.has(invId)) continue;
      seenInvIds.add(invId);
    } else {
      if (seenInvObjs.has(inv)) continue;
      seenInvObjs.add(inv);
    }
    if (isQuickBooksVoidedDoc_(inv)) continue;
    allInvoices.push(inv);
  }

  let allCreditMemos = [];
  let cmStartPosition = 1;
  let cmPagesFetched = 0;
  while (cmPagesFetched < MAX_QB_PAGES) {
    const cmQuery = encodeURIComponent(
      `SELECT * FROM CreditMemo WHERE TxnDate >= '${dateStr}' STARTPOSITION ${cmStartPosition} MAXRESULTS ${pageSize}`
    );
    const cmRes = await fetchQuickBooksWithRetry_(
      `${baseUrl}/v3/company/${safeRealmId}/query?query=${cmQuery}`,
      { headers, fetchImpl, sleepImpl: sleeper },
      { label: "QB CreditMemos Query", fetchImpl, sleepImpl: sleeper }
    );
    if (!cmRes.ok) {
      throw new Error(`API CreditMemo request failed: ${cmRes.text || cmRes.status}`);
    }
    const cmsOnPage = cmRes.json?.QueryResponse?.CreditMemo;
    if (Array.isArray(cmsOnPage) && cmsOnPage.length > 0) {
      allCreditMemos = allCreditMemos.concat(cmsOnPage.filter((cm) => !isQuickBooksVoidedDoc_(cm)));
      cmStartPosition += cmsOnPage.length;
      cmPagesFetched += 1;
      if (cmsOnPage.length < pageSize) break;
      if (cmPagesFetched >= MAX_QB_PAGES) {
        console.warn(`[QB CreditMemos Query] Hit MAX_QB_PAGES (${MAX_QB_PAGES}) safety cap (${allCreditMemos.length} rows).`);
        break;
      }
    } else {
      break;
    }
    await sleeper(200);
  }

  if (allInvoices.length === 0 && allCreditMemos.length === 0) {
    return [];
  }

  const creditMemoDateById = new Map();
  const allocatedInvByCmId = new Map();
  for (const cm of allCreditMemos) {
    if (cm?.Id) {
      creditMemoDateById.set(String(cm.Id), cm.TxnDate || "");
      allocatedInvByCmId.set(String(cm.Id), { invNos: [], invIds: [] });
    }
  }
  for (const inv of allInvoices) {
    if (Array.isArray(inv?.LinkedTxn)) {
      for (const txn of inv.LinkedTxn) {
        if (txn?.TxnType === "CreditMemo" && txn?.TxnId) {
          const cid = String(txn.TxnId);
          if (!allocatedInvByCmId.has(cid)) allocatedInvByCmId.set(cid, { invNos: [], invIds: [] });
          const entry = allocatedInvByCmId.get(cid);
          const docNo = String(inv.DocNumber || "").trim();
          const iid = String(inv.Id || "").trim();
          if (docNo && !entry.invNos.includes(docNo)) entry.invNos.push(docNo);
          if (iid && !entry.invIds.includes(iid)) entry.invIds.push(iid);
        }
      }
    }
  }

  const paymentIdsToFetch = [];
  for (const inv of allInvoices) {
    if (Array.isArray(inv?.LinkedTxn)) {
      for (const txn of inv.LinkedTxn) {
        if (txn?.TxnType === "Payment" && txn?.TxnId) paymentIdsToFetch.push(txn.TxnId);
      }
    }
  }
  for (const cm of allCreditMemos) {
    if (Array.isArray(cm?.LinkedTxn)) {
      for (const txn of cm.LinkedTxn) {
        if (txn?.TxnType === "Payment" && txn?.TxnId) paymentIdsToFetch.push(txn.TxnId);
      }
    }
  }

  const { dateMap: paymentDateMap, amountByPaymentAndTarget: paymentAmountMap } = await fetchQuickBooksPaymentDates_({
    paymentIds: paymentIdsToFetch,
    accessToken,
    realmId: safeRealmId,
    fetchImpl,
    sleepImpl: sleeper,
  });

  const taxCodeRateMap =
    importMode === "Lines"
      ? await fetchQBTaxCodeRateMap_({ accessToken, realmId: safeRealmId, fetchImpl })
      : {};

  const qbAccountMap = Object.create(null);
  const qbItemMap = Object.create(null);
  const fetchQbCatalogMap_ = async (entityName, targetMap, label) => {
    const catalogPageSize = 1000;
    const maxCatalogPages = 10;
    let startPos = 1;
    for (let pageIdx = 0; pageIdx < maxCatalogPages; pageIdx++) {
      const catRes = await fetchQuickBooksWithRetry_(
        `${baseUrl}/v3/company/${safeRealmId}/query?query=${encodeURIComponent(`SELECT * FROM ${entityName} STARTPOSITION ${startPos} MAXRESULTS ${catalogPageSize}`)}`,
        { headers, fetchImpl, sleepImpl: sleeper },
        { label, fetchImpl, sleepImpl: sleeper }
      );
      if (!catRes.ok) break;
      const rows = catRes.json?.QueryResponse?.[entityName] || [];
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const row of rows) {
        if (row?.Id) targetMap[String(row.Id)] = row;
      }
      startPos += rows.length;
      if (rows.length < catalogPageSize) break;
    }
  };
  try {
    await fetchQbCatalogMap_("Account", qbAccountMap, "QB Accounts");
  } catch {
    // Non-fatal
  }
  try {
    await fetchQbCatalogMap_("Item", qbItemMap, "QB Items");
  } catch {
    // Non-fatal
  }

  const buildQBLineEntry = (line, ratioVal, sign = 1, parentId = "", lineIndex = 0) => {
    const netAmount = Math.round((parseFloat(line.Amount) || 0) * ratioVal * sign * 100) / 100;
    const itemRef = line.SalesItemLineDetail?.ItemRef || {};
    const itemObj = qbItemMap[String(itemRef.value || "")] || null;
    const acctId = String(line.SalesItemLineDetail?.ItemAccountRef?.value || itemObj?.IncomeAccountRef?.value || "");
    const acctObj = qbAccountMap[acctId] || null;
    const acctName =
      line.SalesItemLineDetail?.ItemAccountRef?.name || acctObj?.Name || itemObj?.IncomeAccountRef?.name || "";
    const isLinkedExpense =
      Array.isArray(line.LinkedTxn) &&
      line.LinkedTxn.some((t) => ["Purchase", "Bill", "Expense", "ReimburseCharge"].includes(String(t?.TxnType || "")));
    const descText = line.Description || itemRef.name || "";
    const cls = classifyInvoiceRechargedLine_({
      description: descText,
      accountCode: acctObj?.AcctNum || acctId,
      accountName: acctName,
      accountType: acctObj?.AccountType || "",
      accountClass: acctObj?.Classification || "",
      itemName: itemRef.name || "",
      isLinkedExpense,
    });
    const rawLid = String(line?.Id ?? "").trim();
    const lineId =
      parentId && rawLid
        ? formatQBStableLineId_(parentId, rawLid)
        : parentId
          ? `${parentId}-idx-${lineIndex + 1}`
          : "";
    return {
      lineId,
      description: descText,
      netAmount,
      accountCode: acctObj?.AcctNum || acctId,
      accountName: acctName,
      isRecharged: cls.isRecharged,
      reason: cls.reason,
    };
  };

  const todayMidnight = new Date(nowDate);
  todayMidnight.setHours(0, 0, 0, 0);

  const getStatus = (invoice) => {
    const balance = parseFloat(invoice.Balance);
    if (balance <= 0) return "PAID";
    const dueDate = new Date(invoice.DueDate);
    if (dueDate < todayMidnight) return "OVERDUE";
    return "AWAITING_PAYMENT";
  };

  const mappedData = [];

  for (const inv of allInvoices) {
    // First-class CreditMemos are emitted separately; keep Invoice rows at gross original values
    const originalTotal = parseFloat(inv.TotalAmt) || 0;
    const effectiveTotal = originalTotal;
    const ratio = 1;
    const originalTax = parseFloat(inv.TxnTaxDetail?.TotalTax) || 0;
    const effectiveTax = originalTax;

    const status = getStatus(inv);
    const isPaid = status === "PAID";

    let fullyPaidDate = "";
    if (Array.isArray(inv.LinkedTxn)) {
      let latestDate = "";
      for (const txn of inv.LinkedTxn) {
        if (txn.TxnType === "Payment" && paymentDateMap.has(String(txn.TxnId))) {
          const pDate = paymentDateMap.get(String(txn.TxnId));
          if (pDate > latestDate) latestDate = pDate;
        } else if (txn.TxnType === "CreditMemo" && creditMemoDateById.has(String(txn.TxnId))) {
          const cmDate = creditMemoDateById.get(String(txn.TxnId));
          if (cmDate && cmDate > latestDate) latestDate = cmDate;
        }
      }
      fullyPaidDate = latestDate;
    }

    const txnYmd = String(inv.TxnDate || "").trim().slice(0, 10);
    if (txnYmd && txnYmd < dateStr) {
      const openBal = parseFloat(inv.Balance) || 0;
      const paidSinceCutoff = Boolean(fullyPaidDate && String(fullyPaidDate).slice(0, 10) >= dateStr);
      if (!(openBal > 0.005 || paidSinceCutoff)) continue;
    }

    const currentBalance = isPaid ? 0 : Math.max(0, parseFloat(inv.Balance) || 0);
    const cashPaid = Math.max(0, Math.round((effectiveTotal - currentBalance) * 100) / 100);

    if (importMode === "Lines") {
      if (Array.isArray(inv.Line)) {
        const validLines = inv.Line.filter((l) => l.DetailType === "SalesItemLineDetail");
        const totalLineNet = validLines.reduce((sum, line) => sum + (line.Amount || 0), 0);

        let rawLineTaxes = validLines.map((line) => {
          if (effectiveTax === 0) return 0;
          const originalLineAmt = line.Amount || 0;
          const effectiveLineAmt = originalLineAmt * ratio;
          const taxCodeId = String(line.SalesItemLineDetail?.TaxCodeRef?.value || line.TaxCodeRef?.value || "").trim();
          if (taxCodeId && taxCodeRateMap && taxCodeRateMap[taxCodeId] !== undefined) {
            return Math.round(effectiveLineAmt * taxCodeRateMap[taxCodeId] * 100) / 100;
          }
          return totalLineNet > 0 ? (originalLineAmt / totalLineNet) * effectiveTax : 0;
        });

        const initialSum = rawLineTaxes.reduce((sum, t) => sum + t, 0);
        if (effectiveTax > 0 && initialSum === 0 && totalLineNet > 0) {
          rawLineTaxes = validLines.map((line) => ((line.Amount || 0) / totalLineNet) * effectiveTax);
        }

        const sumLineTaxes = rawLineTaxes.reduce((sum, t) => sum + t, 0);
        const taxDiff = Math.round((effectiveTax - sumLineTaxes) * 100) / 100;
        if (Math.abs(taxDiff) > 0 && Math.abs(taxDiff) <= 0.05 && validLines.length > 0) {
          let maxIdx = 0;
          for (let li = 1; li < rawLineTaxes.length; li++) {
            if (rawLineTaxes[li] > rawLineTaxes[maxIdx]) maxIdx = li;
          }
          if (rawLineTaxes[maxIdx] + taxDiff >= 0) {
            rawLineTaxes[maxIdx] = Math.round((rawLineTaxes[maxIdx] + taxDiff) * 100) / 100;
          }
        }

        const rawLineTotals = validLines.map((line, idx) => {
          const effectiveLineAmt = (line.Amount || 0) * ratio;
          const lineTax = rawLineTaxes[idx] || 0;
          return Math.round((effectiveLineAmt + lineTax) * 100) / 100;
        });

        const rawLinePaids = rawLineTotals.map((lineTotal) => {
          if (isPaid || currentBalance <= 0.005) return lineTotal;
          if (cashPaid <= 0.005) return 0;
          const lineRatio = effectiveTotal > 0 ? lineTotal / effectiveTotal : 1 / validLines.length;
          return Math.round(cashPaid * lineRatio * 100) / 100;
        });

        if (!isPaid && currentBalance > 0.005 && cashPaid > 0.005 && validLines.length > 0) {
          const sumLinePaids = rawLinePaids.reduce((sum, p) => sum + p, 0);
          const paidDiff = Math.round((cashPaid - sumLinePaids) * 100) / 100;
          if (Math.abs(paidDiff) > 0 && Math.abs(paidDiff) <= 0.05) {
            let maxIdx = 0;
            for (let li = 1; li < rawLinePaids.length; li++) {
              if (rawLinePaids[li] > rawLinePaids[maxIdx]) maxIdx = li;
            }
            if (rawLinePaids[maxIdx] + paidDiff >= 0) {
              rawLinePaids[maxIdx] = Math.round((rawLinePaids[maxIdx] + paidDiff) * 100) / 100;
            }
          }
        }

        validLines.forEach((line, index) => {
          const lineId = `${inv.Id}-${index + 1}`;
          const lineInvNumber = `${inv.DocNumber}-${index + 1}`;
          const parentRef = inv.PrivateNote || "";
          const lineDesc = line.Description || "";
          const combinedRef = [parentRef, lineDesc].filter(Boolean).join(" - ");
          const lineSubTotal = (line.Amount || 0) * ratio;
          const lineTax = rawLineTaxes[index] || 0;
          const lineTotal = rawLineTotals[index];
          const lineAmountPaid = rawLinePaids[index];
          const lineAmountDue = Math.max(0, Math.round((lineTotal - lineAmountPaid) * 100) / 100);
          const lineSummary = summarizeInvoiceLineBreakdown_([buildQBLineEntry(line, ratio, 1, String(inv.Id || "").trim(), index)]);

          mappedData.push([
            lineId,
            inv.CustomerRef?.name || "N/A",
            lineInvNumber,
            combinedRef,
            "INVOICE",
            inv.TxnDate,
            inv.DueDate,
            status,
            lineAmountDue,
            lineAmountPaid,
            lineTotal,
            fullyPaidDate,
            inv.EmailStatus === "EmailSent",
            lineSubTotal,
            lineTax,
            inv.CurrencyRef?.value,
            inv.ExchangeRate || 1,
            lineSummary.rechargedAmount,
            lineSummary.lineBreakdownJson,
            "",
            JSON.stringify(
              buildQuickBooksLinkedPaymentsList_({
                linkedTxns: inv.LinkedTxn,
                txnType: "Payment",
                targetDocId: inv.Id,
                dateMap: paymentDateMap,
                amountByPaymentAndTarget: paymentAmountMap,
                scaleRatio: effectiveTotal > 0 ? lineTotal / effectiveTotal : 1 / validLines.length,
              })
            ),
          ]);
        });
      }
    } else {
      const rawBal = Math.max(0, parseFloat(inv.Balance) || 0);
      const wholeCashPaid = effectiveTotal - rawBal;
      const validWholeLines = Array.isArray(inv.Line)
        ? inv.Line.filter((l) => l.DetailType === "SalesItemLineDetail")
        : [];
      const wholeSummary = summarizeInvoiceLineBreakdown_(validWholeLines.map((l, idx) => buildQBLineEntry(l, ratio, 1, String(inv.Id || "").trim(), idx)));

      mappedData.push([
        inv.Id,
        inv.CustomerRef?.name || "N/A",
        inv.DocNumber,
        inv.PrivateNote || "",
        "INVOICE",
        inv.TxnDate,
        inv.DueDate,
        status,
        rawBal,
        wholeCashPaid.toFixed(2),
        effectiveTotal,
        fullyPaidDate,
        inv.EmailStatus === "EmailSent",
        (effectiveTotal - effectiveTax).toFixed(2),
        effectiveTax,
        inv.CurrencyRef?.value,
        inv.ExchangeRate || 1,
        wholeSummary.rechargedAmount,
        wholeSummary.lineBreakdownJson,
        "",
        JSON.stringify(
          buildQuickBooksLinkedPaymentsList_({
            linkedTxns: inv.LinkedTxn,
            txnType: "Payment",
            targetDocId: inv.Id,
            dateMap: paymentDateMap,
            amountByPaymentAndTarget: paymentAmountMap,
            scaleRatio: 1,
          })
        ),
      ]);
    }
  }

  for (const cm of allCreditMemos) {
    const absTotal = Math.abs(parseFloat(cm.TotalAmt) || 0);
    const absTax = Math.abs(parseFloat(cm.TxnTaxDetail?.TotalTax) || 0);
    const absSubTotal = Math.max(0, Math.round((absTotal - absTax) * 100) / 100);
    const remCredit = Math.min(absTotal, Math.max(0, parseFloat(cm.RemainingCredit ?? cm.Balance) || 0));
    const appliedAmt = Math.max(0, Math.round((absTotal - remCredit) * 100) / 100);
    const cmStatus = remCredit <= 0.005 ? "PAID" : "AWAITING_PAYMENT";
    let cmSettledDate = "";
    if (Array.isArray(cm.LinkedTxn)) {
      let latestDate = "";
      for (const txn of cm.LinkedTxn) {
        if (txn?.TxnType === "Payment" && paymentDateMap.has(String(txn.TxnId))) {
          const pDate = paymentDateMap.get(String(txn.TxnId));
          if (pDate > latestDate) latestDate = pDate;
        }
      }
      cmSettledDate = latestDate;
    }
    if (!cmSettledDate && cmStatus === "PAID") cmSettledDate = cm.TxnDate || "";

    const cmAlloc = allocatedInvByCmId.get(String(cm.Id || "")) || { invNos: [], invIds: [] };
    // In QuickBooks Online API v3, LinkedTxn TxnType="Payment" on a CreditMemo is an invoice credit application, not a cash refund.
    const hasCashRefund = Boolean(
      Array.isArray(cm.LinkedTxn) &&
        cm.LinkedTxn.some((t) =>
          ["RefundReceipt", "Check", "CashPurchase", "Expense", "JournalEntry"].includes(String(t?.TxnType || "").trim())
        )
    );
    const cmMetaJson = JSON.stringify({
      isCreditNote: true,
      allocatedInvoiceNumbers: cmAlloc.invNos,
      allocatedInvoiceIds: cmAlloc.invIds,
      allocationDates: cm.TxnDate ? [cm.TxnDate] : [],
      hasCashRefund,
      refundPaymentDates: hasCashRefund && cmSettledDate ? [cmSettledDate] : [],
      remainingCredit: Math.round(remCredit * 100) / 100,
    });
    const cmNumber = String(cm.DocNumber || `CM-${cm.Id}`).trim();
    const allocLabel = cmAlloc.invNos.length > 0 ? `Credit for ${cmAlloc.invNos.join(", ")}` : "";
    const parentRef = String(cm.PrivateNote || "").trim() || allocLabel;
    const validCmLines = Array.isArray(cm.Line)
      ? cm.Line.filter((l) => l.DetailType === "SalesItemLineDetail")
      : [];

    if (importMode === "Lines" && validCmLines.length > 0) {
      const totalLineNet = validCmLines.reduce((sum, l) => sum + Math.abs(parseFloat(l.Amount) || 0), 0);
      let rawLineTaxes = validCmLines.map((line) => {
        if (absTax === 0) return 0;
        const origLineAmt = Math.abs(parseFloat(line.Amount) || 0);
        const taxCodeId = String(line.SalesItemLineDetail?.TaxCodeRef?.value || line.TaxCodeRef?.value || "").trim();
        if (taxCodeId && taxCodeRateMap && taxCodeRateMap[taxCodeId] !== undefined) {
          return Math.round(origLineAmt * taxCodeRateMap[taxCodeId] * 100) / 100;
        }
        return totalLineNet > 0 ? (origLineAmt / totalLineNet) * absTax : 0;
      });
      const sumLineTaxes = rawLineTaxes.reduce((s, t) => s + t, 0);
      const taxDiff = Math.round((absTax - sumLineTaxes) * 100) / 100;
      if (Math.abs(taxDiff) > 0 && Math.abs(taxDiff) <= 0.05 && validCmLines.length > 0) {
        rawLineTaxes[0] = Math.round(((rawLineTaxes[0] || 0) + taxDiff) * 100) / 100;
      }

      const rawLineTotals = validCmLines.map((line, idx) =>
        Math.round((Math.abs(parseFloat(line.Amount) || 0) + (rawLineTaxes[idx] || 0)) * 100) / 100
      );
      const rawLinePaids = rawLineTotals.map((lt) => {
        if (cmStatus === "PAID" || remCredit <= 0.005) return lt;
        if (appliedAmt <= 0.005) return 0;
        const lr = absTotal > 0 ? lt / absTotal : 1 / validCmLines.length;
        return Math.round(appliedAmt * lr * 100) / 100;
      });

      validCmLines.forEach((line, index) => {
        const lineId = `CM-${cm.Id}-${index + 1}`;
        const lineNumber = `${cmNumber}-${index + 1}`;
        const lineDesc = String(line.Description || "").trim();
        const combinedRef = [parentRef, lineDesc].filter(Boolean).join(" - ");
        const lineSub = Math.abs(parseFloat(line.Amount) || 0);
        const lineTax = rawLineTaxes[index] || 0;
        const lineTotal = rawLineTotals[index];
        const linePaid = rawLinePaids[index];
        const lineDue = Math.max(0, Math.round((lineTotal - linePaid) * 100) / 100);
        const lineSummary = summarizeInvoiceLineBreakdown_([buildQBLineEntry(line, 1, -1, `CM-${cm.Id}`, index)], { allowNegative: true });

        mappedData.push([
          lineId,
          cm.CustomerRef?.name || "N/A",
          lineNumber,
          combinedRef,
          "CREDITMEMO",
          cm.TxnDate,
          cm.TxnDate,
          cmStatus,
          lineDue > 0 ? -lineDue : 0,
          linePaid > 0 ? -linePaid : 0,
          lineTotal > 0 ? -lineTotal : 0,
          cmSettledDate,
          true,
          lineSub > 0 ? -lineSub : 0,
          lineTax > 0 ? -lineTax : 0,
          cm.CurrencyRef?.value,
          cm.ExchangeRate || 1,
          lineSummary.rechargedAmount,
          lineSummary.lineBreakdownJson,
          cmMetaJson,
          "[]",
        ]);
      });
    } else {
      const wholeSummary = summarizeInvoiceLineBreakdown_(
        validCmLines.map((l, idx) => buildQBLineEntry(l, 1, -1, `CM-${cm.Id}`, idx)),
        { allowNegative: true }
      );
      mappedData.push([
        `CM-${cm.Id}`,
        cm.CustomerRef?.name || "N/A",
        cmNumber,
        parentRef,
        "CREDITMEMO",
        cm.TxnDate,
        cm.TxnDate,
        cmStatus,
        remCredit > 0 ? -remCredit : 0,
        appliedAmt > 0 ? -appliedAmt : 0,
        absTotal > 0 ? -absTotal : 0,
        cmSettledDate,
        true,
        absSubTotal > 0 ? -absSubTotal : 0,
        absTax > 0 ? -absTax : 0,
        cm.CurrencyRef?.value,
        cm.ExchangeRate || 1,
        wholeSummary.rechargedAmount,
        wholeSummary.lineBreakdownJson,
        cmMetaJson,
        "[]",
      ]);
    }
  }

  return mappedData;
}

// ============================================================================
// PUBLIC ENGINE #1: NATIVE ACCOUNTING INVOICES PULL (`InvFromApp`)
// ============================================================================

export async function pullNativeAccountingInvoices(ctx, options = {}) {
  const {
    tokenOverride = null,
    fetchImpl = null,
    sleepImpl = null,
    persistToDb = true,
    skipComparisonRecompute = false,
    keyInfoOverride = null,
    existingGridOverride = null,
    scriptPropsOverride = null,
    nowDate = new Date(),
  } = options;

  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;
  const scriptProps = scriptPropsOverride ? { ...scriptPropsOverride } : { ...state.scriptProps };

  const toolRaw = hasExplicitKeyInfo
    ? readKeyInfoCellRaw(keyInfoOverride, "Q4", "Xero")
    : String(tki?.accounting_tool || "Xero").trim() || "Xero";
  const tool = normalizeAccountingToolName_(toolRaw);
  const rawDate = readTkiOrOverrideStartDate_(tki, hasExplicitKeyInfo ? keyInfoOverride : null);
  if (!rawDate) {
    return {
      success: false,
      newInvoices: [],
      updatedInvoices: [],
      dataChanged: false,
      lastError: "FY start date (fy_start_date) must contain a valid date.",
    };
  }
  const cutoffDate = new Date(rawDate);
  cutoffDate.setMonth(cutoffDate.getMonth() - 12);

  const modeVal = hasExplicitKeyInfo
    ? readKeyInfoCellRaw(keyInfoOverride, "F8", "Whole")
    : String(tki?.invoice_method || "Whole").trim() || "Whole";
  const resolvedMode = String(modeVal).trim().toLowerCase() === "lines" ? "Lines" : "Whole";
  // "Lines" invoice ingestion is retired: always ingest 1 whole canonical document per invoice/credit note.
  const importMode = options._legacyAllowLinesModeForTest ? resolvedMode : "Whole";

  let auth;
  try {
    auth = await resolveAccountingAuth_(ctx, { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null }, tool, tokenOverride);
  } catch (err) {
    return {
      success: false,
      newInvoices: [],
      updatedInvoices: [],
      dataChanged: false,
      lastError: err.message || String(err),
      reconnectRequired: Boolean(err.reconnectRequired),
    };
  }

  if (!auth.tenantOrRealmId && tool !== "freeagent" && tool !== "sage") {
    return {
      success: false,
      newInvoices: [],
      updatedInvoices: [],
      dataChanged: false,
      lastError: `Missing ${tool === "quickbooks" ? "QuickBooks Realm ID" : "Xero Tenant ID"}.`,
    };
  }

  if (auth.shouldHealOrgId && persistToDb && ctx?.clientId && auth.tenantOrRealmId) {
    await persistMasterAccountingOrgIdDirect(
      ctx,
      tool === "quickbooks"
        ? { qbRealmId: auth.tenantOrRealmId }
        : tool === "freeagent"
          ? { freeagentSubdomain: auth.tenantOrRealmId }
          : tool === "sage"
            ? { sageBusinessId: auth.tenantOrRealmId }
            : { xeroTenantId: auth.tenantOrRealmId }
    ).catch(() => { });
  }

  let rawMappedData = [];
  if (tool === "quickbooks") {
    rawMappedData = await fetchQuickBooksInvoicesRows_({
      accessToken: auth.accessToken,
      realmId: auth.tenantOrRealmId,
      importMode,
      cutoffDate,
      nowDate,
      fetchImpl,
      sleepImpl,
    });
  } else if (tool === "freeagent") {
    rawMappedData = await fetchFreeAgentInvoicesRows_({
      accessToken: auth.accessToken,
      cutoffDate,
      classifyInvoiceRechargedLineFn: classifyInvoiceRechargedLine_,
      summarizeInvoiceLineBreakdownFn: summarizeInvoiceLineBreakdown_,
      fetchImpl,
      sleepImpl,
    });
  } else if (tool === "sage") {
    rawMappedData = await fetchSageInvoicesRows_({
      accessToken: auth.accessToken,
      businessId: auth.tenantOrRealmId || "",
      cutoffDate,
      classifyInvoiceRechargedLineFn: classifyInvoiceRechargedLine_,
      summarizeInvoiceLineBreakdownFn: summarizeInvoiceLineBreakdown_,
      fetchImpl,
      sleepImpl,
    });
  } else {
    rawMappedData = await fetchXeroInvoicesRows_({
      accessToken: auth.accessToken,
      tenantId: auth.tenantOrRealmId,
      importMode,
      cutoffDate,
      fetchImpl,
      sleepImpl,
    });
  }

  // Matches writeToGoogleSheet (`1_Core_and_Xero.gs:747`)
  const finalData = sanitizeSheetMatrix_(rawMappedData);

  // Load existing InvFromApp virtual grid from Postgres (or override / virtual sheet)
  let existingGrid = Array.isArray(existingGridOverride) ? existingGridOverride : null;
  let invLoadErr = null;
  if (!existingGrid) {
    if (ctx?.connectorPullMode === "native") {
      try {
        const bundle = await preloadClientRelationalMasterBundle(ctx, {
          source: "db",
          tables: ["invoices"],
        });
        if (bundle) {
          const invRows = (bundle.accountingInvoices || []).filter(
            (r) => String(r.record_kind || "invoice") === "invoice"
          );
          const savedHeaders =
            Array.isArray(bundle.config?.inv_headers) &&
              bundle.config.inv_headers.length > 0
              ? bundle.config.inv_headers
              : NATIVE_INVOICE_DEFAULT_HEADERS;
          existingGrid = projectAccountingInvoicesToGrid({
            headers: savedHeaders,
            records: invRows,
            recordKind: "invoice",
          });
        }
      } catch (err) {
        invLoadErr = err?.message || String(err);
      }
    }
    if ((!existingGrid || existingGrid.length === 0) && invLoadErr) {
      const errMsg = `Failed loading existing InvFromApp baseline (${invLoadErr}); aborting invoice sync.`;
      import("./systemHealthWatchdog.js")
        .then(({ recordCircuitBreakerTripTelemetry }) =>
          recordCircuitBreakerTripTelemetry({
            clientName: ctx?.clientName || "",
            subsystem: "accounting_invoices",
            tabName: "InvFromApp",
            reason: errMsg,
          })
        )
        .catch(() => {});
      throw new Error(errMsg);
    }
    if (!existingGrid) existingGrid = [];
  }

  const lastMode = scriptProps.INV_LAST_IMPORT_MODE ?? null;
  const lastRow = existingGrid.length;
  const needsModeOverwrite = lastMode !== importMode || lastRow <= 1;
  const isLinesToWholeSwitch = lastMode === "Lines" && importMode === "Whole";

  const existingInvCount = Math.max(0, (Array.isArray(existingGrid) ? existingGrid.length : 0) - 1);
  if (existingInvCount >= 10 && finalData.length === 0 && !options.allowEmptyWipe) {
    const errMsg = `Accounting invoice pull returned 0 invoices against ${existingInvCount} existing rows; aborting to prevent wiping accounting_invoices.`;
    import("./systemHealthWatchdog.js")
      .then(({ recordCircuitBreakerTripTelemetry }) =>
        recordCircuitBreakerTripTelemetry({
          clientName: ctx?.clientName || "",
          subsystem: "accounting_invoices",
          tabName: "InvFromApp",
          reason: errMsg,
        })
      )
      .catch(() => {});
    throw new Error(errMsg);
  }
  if (existingInvCount >= 20 && finalData.length < existingInvCount * 0.25 && !isLinesToWholeSwitch && !options.allowEmptyWipe) {
    const errMsg = `Accounting invoice pull returned only ${finalData.length} invoices vs ${existingInvCount} existing rows (<25%); aborting partial truncation.`;
    import("./systemHealthWatchdog.js")
      .then(({ recordCircuitBreakerTripTelemetry }) =>
        recordCircuitBreakerTripTelemetry({
          clientName: ctx?.clientName || "",
          subsystem: "accounting_invoices",
          tabName: "InvFromApp",
          reason: errMsg,
        })
      )
      .catch(() => {});
    throw new Error(errMsg);
  }

  const newInvoices = [];
  const updatedInvoices = [];

  const headerSelfHealFn = (hdrRow) => {
    const out = [...hdrRow];
    while (out.length < 21) out.push("");
    if (!String(out[17] || "").trim() || !String(out[18] || "").trim()) {
      out[17] = "RechargedAmount";
      out[18] = "LineBreakdown";
    }
    if (!String(out[19] || "").trim()) {
      out[19] = "CreditNoteMeta";
    }
    if (!String(out[20] || "").trim()) {
      out[20] = "Payments";
    }
    return out;
  };

  const { nextGrid, dataChanged } = applySlotReuseDeltaGrid({
    existingGrid,
    headers: NATIVE_INVOICE_DEFAULT_HEADERS,
    incomingRows: finalData,
    textColsSet: INV_TEXT_COLS,
    tabName: "InvFromApp",
    idColIdx: 0,
    forceFullOverwrite: needsModeOverwrite,
    preserveExistingHeadersIfPresent: true,
    headerSelfHealFn,
    compareRowsEqualFn: compareInvoiceRowsEqual_,
    onNewRow: (row) => {
      newInvoices.push(formatNewInvoiceLogEntry_(row, state.timeZone));
    },
    onUpdatedRow: (oldRowRead, newRowRaw) => {
      const changes = getInvoiceFieldChanges_(oldRowRead, newRowRaw, INVOICE_LOG_HEADERS_MAP, state.timeZone);
      if (changes.length > 0) {
        const invNum = String(newRowRaw[2] || oldRowRead[2] || "N/A").trim();
        const cName = String(newRowRaw[1] || oldRowRead[1] || "Unknown Client").trim();
        const desc = String(newRowRaw[3] || oldRowRead[3] || "No description").trim();
        updatedInvoices.push(`Inv #${invNum} (${cName} | ${desc}) - ${changes.join(", ")}`);
      }
    },
  });

  if (persistToDb && ctx?.clientId) {
    const supabase = getSupabaseAdmin();
    if (supabase) {
      const parsedInv = parseInvFromAppGrid({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        grid: nextGrid,
      });
      await syncMasterIngestionRowsAdaptive_(supabase, {
        table: "accounting_invoices",
        clientId: ctx.clientId,
        rows: parsedInv.rows,
        partitionFilter: { record_kind: "invoice" },
        semanticOnConflict: "client_id,record_kind,source_record_key",
        legacyOnConflict: "client_id,record_kind,sheet_row_num",
        staleKeyFnSemantic: (r) => r.source_record_key,
        staleKeyFnLegacy: (r) => String(r.sheet_row_num),
        selectColsSemantic: "id, source_record_key",
        selectColsLegacy: "id, sheet_row_num",
      });
      await relinkAccountingForeignKeysForClient_(supabase, ctx.clientId, { domains: ["inv"] }).catch((fkErr) => {
        console.warn(`[nativeAccountingPull] Invoice FK relink warning (${ctx.clientName}):`, fkErr?.message);
      });
      await saveConnectorConfigPatch(ctx, {
        inv_headers: nextGrid[0] || NATIVE_INVOICE_DEFAULT_HEADERS,
      });
    }

    if (lastMode !== importMode) {
      await persistConnectorScriptProperties(ctx, { INV_LAST_IMPORT_MODE: importMode });
    }
    await stampMasterCompTimestamp(ctx, "InvComp", "L2", nowDate);

    invalidateClientRelationalMasterCache(ctx.clientName);
    if (!skipComparisonRecompute && (ctx.masterComputeMode === "native" || ctx.masterComputeMode === "shadow" || ctx.comparisonExecMode === "relational")) {
      await computeAndPersistNativeMasterComparisons(ctx, { domains: ["inv"] }).catch(() => { });
    }
  }

  return {
    success: true,
    tool,
    importMode,
    newInvoices,
    updatedInvoices,
    dataChanged,
    rowsCount: Math.max(0, nextGrid.length - 1),
    headers: nextGrid[0] || NATIVE_INVOICE_DEFAULT_HEADERS,
    nextGrid,
    lastError: "",
  };
}

// ============================================================================
// DIRECT COSTS HELPERS (100% VERBATIM PORT OF 7_Cost_Sync.gs:316-420, 3269-3842)
// ============================================================================

function extractLegacyParentId_(rawId) {
  const s = String(rawId || "").trim();
  if (!s || /^(PLACE-|MANUAL-|UNRECON-)/i.test(s)) return "";
  const withoutPart = s.replace(/(?:-P1|-bal)$/i, "");
  if (/-L[a-zA-Z0-9_]+$/i.test(withoutPart)) return "";
  const m = withoutPart.match(/^(.+)-(\d{1,3})$/);
  if (m && Number(m[2]) >= 2) {
    return m[1].toLowerCase();
  }
  return withoutPart.toLowerCase();
}

function formatQBStableLineId_(txnId, lineId) {
  const parent = String(txnId || "").trim();
  const lid = String(lineId || "").trim();
  if (!parent || !lid) return "";
  const safeLine = /^\d+$/.test(lid) ? lid.padStart(4, "0") : lid.replace(/[^a-zA-Z0-9_]/g, "");
  return safeLine ? `${parent}-L${safeLine}` : "";
}

function resolveCostLineId_({ parentId, stableLineId, legacyParentIds }) {
  const parent = String(parentId || "").trim();
  const stable = String(stableLineId || "").trim();
  if (!parent) return stable;
  const isLegacy =
    legacyParentIds instanceof Set &&
    legacyParentIds.size > 0 &&
    legacyParentIds.has(parent.toLowerCase());
  return isLegacy || !stable ? parent : stable;
}

function buildLegacyParentIdSet_({ existingGrid = [], extraAppIds = [] } = {}) {
  const legacyParents = new Set();
  const addId = (rawId) => {
    const parent = extractLegacyParentId_(rawId);
    if (parent) legacyParents.add(parent);
  };
  if (Array.isArray(existingGrid)) {
    for (let r = 1; r < existingGrid.length; r++) {
      addId(existingGrid[r]?.[8]);
    }
  }
  if (extraAppIds) {
    for (const rawId of extraAppIds) {
      addId(rawId);
    }
  }
  return legacyParents;
}

export {
  extractLegacyParentId_,
  formatQBStableLineId_,
  resolveCostLineId_,
  buildLegacyParentIdSet_,
};

function finiteNumOrNull_(val) {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function parseXeroLineAmounts_(line, typeString) {
  const rawAmt = Number(line?.LineAmount) || 0;
  const taxAmt = Number(line?.TaxAmount) || 0;
  const type = String(typeString || "Exclusive").toUpperCase();
  if (type === "INCLUSIVE") {
    return { net: rawAmt - taxAmt, vat: taxAmt, gross: rawAmt };
  }
  return { net: rawAmt, vat: taxAmt, gross: rawAmt + taxAmt };
}

export function buildXeroBillDetails_({
  parent,
  line,
  entityType = "ACCPAY",
  accountNameMap = null,
  currencyCode = "GBP",
  currencyRate = 1,
  creditRatio = 1,
  parseXeroAmounts = parseXeroLineAmounts_,
}) {
  if (!parent || !line) return {};
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const rate = Number(currencyRate) > 0 ? Number(currencyRate) : 1;
  const convFactor = rate > 0 && rate !== 1 ? 1 / rate : 1;
  const toGbp = (n) => round2((Number(n) || 0) * convFactor);
  const lookupAccountName = (code, fallback) => {
    if (fallback) return String(fallback).trim();
    if (!code) return "";
    if (accountNameMap instanceof Map) return String(accountNameMap.get(code) || "").trim();
    if (accountNameMap && typeof accountNameMap === "object") return String(accountNameMap[code] || "").trim();
    return "";
  };

  const isJournal = entityType === "ManualJournal";
  const parentId = isJournal
    ? String(parent.ManualJournalID || "").trim()
    : entityType === "SPEND"
      ? String(parent.BankTransactionID || "").trim()
      : String(parent.InvoiceID || "").trim();
  const rawLines = isJournal
    ? (Array.isArray(parent.JournalLines) ? parent.JournalLines : (Array.isArray(parent.Lines) ? parent.Lines : []))
    : (Array.isArray(parent.LineItems) ? parent.LineItems : []);

  const lineId = String(line.LineItemID || "").trim();
  const mapTracking = (arr) =>
    Array.isArray(arr)
      ? arr
          .map((t) => ({ name: String(t?.Name || "").trim(), option: String(t?.Option || "").trim() }))
          .filter((t) => t.name || t.option)
      : [];

  const cappedLines = rawLines.slice(0, 40);
  const billLines = cappedLines.map((l) => {
    const lCode = String(l?.AccountCode || "").trim();
    const lName = lookupAccountName(lCode, l?.AccountName);
    const lId = String(l?.LineItemID || "").trim();
    const isCurrentLine = Boolean(
      (lineId && lId && lId === lineId) ||
      l === line ||
      (!lineId && !lId && String(l?.Description || "") === String(line?.Description || "") && lCode === String(line?.AccountCode || "").trim())
    );
    let netAmt = 0;
    let taxAmt = 0;
    if (isJournal) {
      netAmt = Number(l?.LineAmount) || 0;
      taxAmt = Number(l?.TaxAmount) || 0;
    } else {
      const parsed = parseXeroAmounts(l, parent.LineAmountTypes);
      netAmt = (Number(parsed?.net) || 0) * creditRatio;
      taxAmt = (Number(parsed?.vat) || 0) * creditRatio;
    }
    return {
      lineId: lId,
      description: String(l?.Description || "").replace(/[\r\n]+/g, " - ").trim(),
      accountCode: lCode,
      accountName: lName,
      amount: round2(netAmt),
      taxAmount: round2(taxAmt),
      amountGbp: toGbp(netAmt),
      taxAmountGbp: toGbp(taxAmt),
      quantity: finiteNumOrNull_(l?.Quantity),
      unitPrice: finiteNumOrNull_(l?.UnitAmount),
      itemName: String(l?.ItemCode || "").trim(),
      taxType: String(l?.TaxType || "").trim(),
      tracking: mapTracking(l?.Tracking),
      isCurrentLine,
    };
  });

  const accCode = String(line.AccountCode || "").trim();
  const accName = lookupAccountName(accCode, line.AccountName);
  const curr = String(currencyCode || parent.CurrencyCode || "GBP").trim().toUpperCase() || "GBP";

  let parentTotals;
  if (isJournal) {
    const sumNet = billLines.reduce((s, bl) => s + (Number(bl.amount) || 0), 0);
    const sumTax = billLines.reduce((s, bl) => s + (Number(bl.taxAmount) || 0), 0);
    parentTotals = {
      subTotal: round2(sumNet),
      taxTotal: round2(sumTax),
      total: round2(sumNet + sumTax),
      amountPaid: round2(sumNet + sumTax),
      amountDue: 0,
      amountCredited: 0,
      currencyCode: curr,
      currencyRate: rate,
    };
  } else {
    const subTotal = round2(parent.SubTotal ?? billLines.reduce((s, bl) => s + (Number(bl.amount) || 0), 0));
    const taxTotal = round2(parent.TotalTax ?? billLines.reduce((s, bl) => s + (Number(bl.taxAmount) || 0), 0));
    const total = round2(parent.Total ?? subTotal + taxTotal);
    const amountPaid = entityType === "SPEND" ? total : round2(parent.AmountPaid ?? 0);
    const amountDue = entityType === "SPEND" ? 0 : round2(parent.AmountDue ?? 0);
    const amountCredited = entityType === "SPEND" ? 0 : round2(parent.AmountCredited ?? 0);
    parentTotals = {
      subTotal,
      taxTotal,
      total,
      amountPaid,
      amountDue,
      amountCredited,
      currencyCode: curr,
      currencyRate: rate,
    };
  }

  return {
    provider: "xero",
    entityType,
    parentId,
    lineId,
    supplierName: isJournal ? "" : String(parent.Contact?.Name || "").trim(),
    lineDescription: String(line.Description || "").replace(/[\r\n]+/g, " - ").trim(),
    memo: isJournal ? String(parent.Narration || "").replace(/[\r\n]+/g, " - ").trim() : "",
    invoiceNumber: String(parent.InvoiceNumber || "").trim(),
    reference: isJournal ? "Manual Journal" : String(parent.Reference || "").trim(),
    accountCode: accCode,
    accountName: accName,
    itemName: String(line.ItemCode || "").trim(),
    quantity: finiteNumOrNull_(line.Quantity),
    unitPrice: finiteNumOrNull_(line.UnitAmount),
    taxType: String(line.TaxType || "").trim(),
    tracking: mapTracking(line.Tracking),
    hasAttachments: typeof parent.HasAttachments === "boolean" ? parent.HasAttachments : null,
    payments: Array.isArray(parent.Payments)
      ? parent.Payments
          .filter((p) => p && String(p.Status || "").toUpperCase() !== "DELETED")
          .map((p) => ({
            paymentId: String(p.PaymentID || "").trim(),
            date: normalizeDateToYmd_(p.DateString || p.Date || ""),
            amount: round2(Number(p.Amount) || 0),
            currencyRate: Number(p.CurrencyRate || currencyRate || 1) || 1,
          }))
          .filter((p) => Math.abs(p.amount) > 0.005)
      : [],
    parentTotals,
    billLines,
    billLinesTruncated: rawLines.length > 40,
  };
}

export function buildQBBillDetails_({
  item,
  line,
  entityType = "Bill",
  accountMap = null,
  itemExpenseAccountMap = null,
  taxCodeRateMap = null,
  totalLineNet = null,
  totalTax = null,
  creditRatio = 1,
  paymentDatesMap = null,
  paymentAmountMap = null,
}) {
  if (!item || !line) return {};
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const currencyCode = String(item.CurrencyRef?.value || "GBP").trim().toUpperCase() || "GBP";
  const rateRaw = parseFloat(item.ExchangeRate);
  const currencyRate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 1;
  // QuickBooks ExchangeRate is GBP-per-foreign-unit (native * ExchangeRate = GBP)
  const toGbp = (n) => round2((Number(n) || 0) * currencyRate);

  const allLines = Array.isArray(item.Line) ? item.Line : [];
  const isDeposit = entityType === "Deposit";
  const hasExpenseAccount = (acctId) => {
    if (!acctId) return false;
    const key = String(acctId);
    if (accountMap instanceof Map) return accountMap.has(key);
    if (accountMap && typeof accountMap === "object") return Object.prototype.hasOwnProperty.call(accountMap, key);
    return true;
  };
  const expenseLines = allLines.filter(
    (l) =>
      l &&
      (l.DetailType === "AccountBasedExpenseLineDetail" ||
        l.DetailType === "ItemBasedExpenseLineDetail" ||
        l.DetailType === "JournalEntryLineDetail" ||
        (isDeposit &&
          l.DetailType === "DepositLineDetail" &&
          hasExpenseAccount(l.DepositLineDetail?.AccountRef?.value)))
  );
  const computedLineNet =
    totalLineNet !== null && totalLineNet !== undefined
      ? Number(totalLineNet) || 0
      : expenseLines.reduce(
          (s, l) =>
            s +
            (isDeposit || isQBJournalCreditLine_(l)
              ? -(Number(l.Amount) || 0)
              : Number(l.Amount) || 0),
          0
        );
  const computedTotalTax =
    totalTax !== null && totalTax !== undefined
      ? Number(totalTax) || 0
      : isDeposit
        ? -(Number(item.TxnTaxDetail?.TotalTax) || 0)
        : Number(item.TxnTaxDetail?.TotalTax) || 0;

  let totalCredit = 0;
  if (entityType === "Bill" && Array.isArray(item.LinkedTxn)) {
    for (const txn of item.LinkedTxn) {
      if (txn?.TxnType === "VendorCredit") totalCredit += parseFloat(txn.Amount) || 0;
    }
  }
  const rawTotal = parseFloat(item.TotalAmt) || computedLineNet + computedTotalTax;
  const effectiveTotal = Math.max(0, rawTotal - totalCredit);
  const effectiveCreditRatio =
    creditRatio !== null && creditRatio !== undefined
      ? creditRatio
      : rawTotal > 0
        ? effectiveTotal / rawTotal
        : 1;

  const lookupAccountCode = (acctId, fallback) => {
    if (!acctId) return String(fallback || "").trim();
    if (accountMap instanceof Map) return String(accountMap.get(acctId) || fallback || "").trim();
    if (accountMap && typeof accountMap === "object") return String(accountMap[acctId] || fallback || "").trim();
    return String(fallback || "").trim();
  };

  const extractLineMeta = (l) => {
    let acctRef = null;
    let customerName = "";
    let className = "";
    let billableStatus = "";
    let itemName = "";
    let quantity = null;
    let unitPrice = null;
    let taxType = "";

    if (l.DetailType === "AccountBasedExpenseLineDetail") {
      const d = l.AccountBasedExpenseLineDetail || {};
      acctRef = d.AccountRef || null;
      customerName = String(d.CustomerRef?.name || "").trim();
      className = String(d.ClassRef?.name || "").trim();
      billableStatus = String(d.BillableStatus || "").trim();
      taxType = String(d.TaxCodeRef?.value || "").trim();
    } else if (l.DetailType === "ItemBasedExpenseLineDetail") {
      const d = l.ItemBasedExpenseLineDetail || {};
      const itemId = String(d.ItemRef?.value || "").trim();
      const mapped =
        itemId && itemExpenseAccountMap instanceof Map
          ? itemExpenseAccountMap.get(itemId)
          : itemId && itemExpenseAccountMap && typeof itemExpenseAccountMap === "object"
            ? itemExpenseAccountMap[itemId]
            : null;
      acctRef = mapped?.value ? mapped : d.ItemRef || null;
      itemName = String(d.ItemRef?.name || "").trim();
      quantity = finiteNumOrNull_(d.Qty);
      unitPrice = finiteNumOrNull_(d.UnitPrice);
      customerName = String(d.CustomerRef?.name || "").trim();
      className = String(d.ClassRef?.name || "").trim();
      billableStatus = String(d.BillableStatus || "").trim();
      taxType = String(d.TaxCodeRef?.value || "").trim();
    } else if (l.DetailType === "JournalEntryLineDetail") {
      const d = l.JournalEntryLineDetail || {};
      acctRef = d.AccountRef || null;
      customerName = String(d.Entity?.EntityRef?.name || "").trim();
      className = String(d.ClassRef?.name || "").trim();
      taxType = String(d.TaxCodeRef?.value || "").trim();
    } else if (l.DetailType === "DepositLineDetail") {
      const d = l.DepositLineDetail || {};
      acctRef = d.AccountRef || null;
      customerName = String(d.Entity?.name || "").trim();
      className = String(d.ClassRef?.name || "").trim();
      taxType = String(d.TaxCodeRef?.value || "").trim();
    }

    const accountCode = acctRef?.value ? lookupAccountCode(acctRef.value, acctRef.name) : "";
    const accountName = String(acctRef?.name || itemName || "").trim();
    const rawLineAmt =
      isDeposit || isQBJournalCreditLine_(l)
        ? -(Number(l.Amount) || 0)
        : Number(l.Amount) || 0;
    const net = round2(rawLineAmt * effectiveCreditRatio);
    let vat = 0;
    if (computedTotalTax !== 0) {
      if (taxType && taxCodeRateMap && taxCodeRateMap[taxType] !== undefined) {
        vat = round2(net * taxCodeRateMap[taxType]);
        if (vat === 0 && computedTotalTax > 0 && expenseLines.filter((x) => (x.Amount || 0) > 0).length === 1) {
          vat = round2(computedTotalTax * effectiveCreditRatio);
        }
      } else if (computedLineNet > 0) {
        vat = round2((net / computedLineNet) * computedTotalTax);
      } else if (computedTotalTax > 0) {
        const validLines = expenseLines.filter((x) => (x.Amount || 0) > 0).length || 1;
        vat = round2((computedTotalTax * effectiveCreditRatio) / validLines);
      }
    }

    return {
      accountCode,
      accountName,
      customerName,
      className,
      billableStatus,
      itemName,
      quantity,
      unitPrice,
      taxType,
      net,
      vat,
    };
  };

  const targetLineId = String(line.Id || "").trim();
  const cappedLines = expenseLines.slice(0, 40);
  const billLines = cappedLines.map((l) => {
    const m = extractLineMeta(l);
    const lId = String(l.Id || "").trim();
    const isCurrentLine = Boolean((targetLineId && lId && lId === targetLineId) || l === line);
    return {
      lineId: lId,
      description: String(l.Description || "").replace(/[\r\n]+/g, " - ").trim(),
      accountCode: m.accountCode,
      accountName: m.accountName,
      amount: m.net,
      taxAmount: m.vat,
      amountGbp: toGbp(m.net),
      taxAmountGbp: toGbp(m.vat),
      quantity: m.quantity,
      unitPrice: m.unitPrice,
      itemName: m.itemName,
      customerName: m.customerName,
      className: m.className,
      billableStatus: m.billableStatus,
      taxType: m.taxType,
      isCurrentLine,
    };
  });

  const curMeta = extractLineMeta(line);
  const rawDue = entityType === "Bill" ? parseFloat(item.Balance) || 0 : 0;
  const rawPaid = entityType === "Bill" ? Math.max(0, effectiveTotal - rawDue) : computedLineNet + computedTotalTax;
  const docNum = String(item.DocNumber || "").trim();

  return {
    provider: "quickbooks",
    entityType,
    parentId: String(item.Id || "").trim(),
    lineId: targetLineId,
    supplierName: String(
      item.VendorRef?.name || item.EntityRef?.name || (isDeposit ? line.DepositLineDetail?.Entity?.name : "") || ""
    ).trim(),
    lineDescription: String(line.Description || "").replace(/[\r\n]+/g, " - ").trim(),
    memo: String(item.PrivateNote || "").replace(/[\r\n]+/g, " - ").trim(),
    invoiceNumber: docNum,
    reference:
      entityType === "Journal" || entityType === "JournalEntry"
        ? docNum
          ? `Manual Journal - ${docNum}`
          : "Manual Journal"
        : isDeposit
          ? docNum
            ? `Deposit - ${docNum}`
            : "Deposit"
          : docNum,
    paymentTerms: String(item.SalesTermRef?.name || "").trim(),
    department: String(item.DepartmentRef?.name || "").trim(),
    accountCode: curMeta.accountCode,
    accountName: curMeta.accountName,
    customerName: curMeta.customerName,
    className: curMeta.className,
    billableStatus: curMeta.billableStatus,
    itemName: curMeta.itemName,
    quantity: curMeta.quantity,
    unitPrice: curMeta.unitPrice,
    taxType: curMeta.taxType,
    hasAttachments: null,
    payments: buildQuickBooksLinkedPaymentsList_({ linkedTxns: item.LinkedTxn, txnType: "BillPayment", targetDocId: item.Id, dateMap: paymentDatesMap, amountByPaymentAndTarget: paymentAmountMap, currencyRate }),
    parentTotals: {
      subTotal: round2(computedLineNet * effectiveCreditRatio),
      taxTotal: round2(computedTotalTax * effectiveCreditRatio),
      total: round2(effectiveTotal),
      amountPaid: round2(rawPaid),
      amountDue: round2(rawDue),
      amountCredited: round2(totalCredit),
      currencyCode,
      currencyRate,
    },
    billLines,
    billLinesTruncated: expenseLines.length > 40,
  };
}

function isQBJournalCreditLine_(line) {
  return (
    line?.DetailType === "JournalEntryLineDetail" &&
    String(line?.JournalEntryLineDetail?.PostingType || "").trim().toLowerCase() === "credit"
  );
}

function makeIdsUnique_(rows, rowMetaWeakMap = null, metaByExternalId = null) {
  const idCounts = Object.create(null);
  const idIndex = 8;
  return rows.map((row) => {
    const out = [...row];
    if (row?._journalMeta) {
      Object.defineProperty(out, "_journalMeta", {
        value: row._journalMeta,
        enumerable: false,
        configurable: true,
      });
    }
    const id = out[idIndex];
    if (idCounts[id]) {
      idCounts[id]++;
      out[idIndex] = `${id}-${idCounts[id]}`;
    } else {
      idCounts[id] = 1;
    }
    if (rowMetaWeakMap && metaByExternalId instanceof Map) {
      const meta = rowMetaWeakMap.get(row);
      if (meta && out[idIndex]) {
        metaByExternalId.set(String(out[idIndex]).trim(), meta);
      }
    }
    return out;
  });
}

function formatNewExpenseLogEntry_(row, tz = "Europe/London") {
  const id = String(row[8] || "N/A").trim();
  const desc = String(row[1] || "No description").trim();
  const net = parseFloat(row[2]) || 0;
  const vat = parseFloat(row[3]) || 0;
  const vatMark = vat > 0 ? " +VAT" : "";
  const netStr = formatLogAmount_(net);
  const dateStr = formatLogDate_(row[0], tz);
  const ref = String(row[5] || "").trim();
  const refStr = ref ? ` | Ref: ${ref}` : "";
  const account = String(row[6] || "").trim();
  const acctStr = account ? ` | Acct: ${account}` : "";
  const status = String(row[7] || "").trim();
  const statusStr = status ? ` | Status: ${status}` : "";
  const currCode = String(row[10] || "").trim();
  const currRate = parseFloat(row[11]);
  const currStr = currCode && currCode !== "GBP" ? ` | Curr: ${currCode} (Rate: ${currRate || 1})` : "";
  return `[ID: ${id}] ${desc} - Amount: £${netStr}${vatMark} | Date: ${dateStr || "N/A"}${refStr}${acctStr}${statusStr}${currStr}`;
}

function getExpenseFieldChanges_(oldRow, newRow, tz = "Europe/London") {
  const EXP_HEADERS_MAP = {
    0: "Date",
    1: "Description",
    2: "Net Amount",
    3: "VAT",
    4: "Gross Amount",
    5: "Reference",
    6: "Account",
    7: "Status",
    9: "Date Paid",
    10: "Currency Code",
    11: "Currency Rate",
  };
  const changes = [];
  const colsToCheck = [0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 11];
  for (const c of colsToCheck) {
    const oldVal = oldRow[c];
    const newVal = newRow[c];

    if (c === 0 || c === 9) {
      const oldYmd = normalizeDateToYmd_(oldVal, tz);
      const newYmd = normalizeDateToYmd_(newVal, tz);
      if (oldYmd && newYmd && oldYmd === newYmd) continue;
      const header = EXP_HEADERS_MAP[c];
      const oldFormatted = formatLogDate_(oldVal, tz) || (oldVal ? String(oldVal) : "Blank");
      const newFormatted = formatLogDate_(newVal, tz) || (newVal ? String(newVal) : "Blank");
      if (oldFormatted !== newFormatted) {
        changes.push(`${header}: '${oldFormatted}' -> '${newFormatted}'`);
      }
      continue;
    }

    if (c === 2 || c === 3 || c === 4) {
      let cleanOld = oldVal;
      if (cleanOld instanceof Date) {
        const epochZero = new Date(1899, 11, 30).getTime();
        cleanOld = Math.round(((cleanOld.getTime() - epochZero) / 86400000) * 100) / 100;
      }
      let cleanNew = newVal;
      if (cleanNew instanceof Date) {
        const epochZero = new Date(1899, 11, 30).getTime();
        cleanNew = Math.round(((cleanNew.getTime() - epochZero) / 86400000) * 100) / 100;
      }
      const n1 = cleanOld === null || cleanOld === undefined || cleanOld === "" ? 0 : Number(cleanOld);
      const n2 = cleanNew === null || cleanNew === undefined || cleanNew === "" ? 0 : Number(cleanNew);
      if (!isNaN(n1) && !isNaN(n2) && Math.abs(n1 - n2) < 0.005) continue;
      const header = EXP_HEADERS_MAP[c];
      const oldFormatted = formatLogAmount_(cleanOld);
      const newFormatted = formatLogAmount_(cleanNew);
      if (oldFormatted !== newFormatted) {
        changes.push(`${header}: '${oldFormatted}' -> '${newFormatted}'`);
      }
      continue;
    }

    if (c === 11) {
      const n1 = oldVal === null || oldVal === undefined || oldVal === "" ? 0 : Number(oldVal);
      const n2 = newVal === null || newVal === undefined || newVal === "" ? 0 : Number(newVal);
      if (!isNaN(n1) && !isNaN(n2) && Math.abs(n1 - n2) < 0.0001) continue;
      const header = EXP_HEADERS_MAP[c];
      changes.push(`${header}: '${oldVal || "Blank"}' -> '${newVal || "Blank"}'`);
      continue;
    }

    if (valuesAreDifferent_(oldVal, newVal)) {
      const header = EXP_HEADERS_MAP[c] || `Col ${c}`;
      const oldFormatted = oldVal === null || oldVal === undefined || String(oldVal).trim() === "" ? "Blank" : String(oldVal).trim();
      const newFormatted = newVal === null || newVal === undefined || String(newVal).trim() === "" ? "Blank" : String(newVal).trim();
      if (oldFormatted !== newFormatted) {
        changes.push(`${header}: '${oldFormatted}' -> '${newFormatted}'`);
      }
    }
  }
  return changes;
}

async function fetchXeroExpenseAccountsList_({ accessToken, tenantId, fetchImpl, sleepImpl }) {
  const url =
    'https://api.xero.com/api.xro/2.0/Accounts?where=Class%3d%3d%22EXPENSE%22%20OR%20Class%3d%3d%22DIRECTCOSTS%22';
  const res = await fetchXeroWithRetry_(
    url,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "xero-tenant-id": tenantId,
        Accept: "application/json",
      },
    },
    { label: "Xero Expense Accounts", fetchImpl, sleepImpl }
  );
  if (!res.ok) {
    throw new Error(`Xero API Error: ${res.text || res.status}`);
  }
  return (res.json?.Accounts || []).map((a) => ({ code: a.Code, name: a.Name }));
}

async function fetchQBExpenseAccountsList_({ accessToken, realmId, fetchImpl }) {
  const safeRealmId = assertValidQBRealmId(realmId);
  const query =
    "SELECT Id, Name, AcctNum FROM Account WHERE AccountType IN ('Expense', 'Cost of Goods Sold', 'Other Expense') AND Active = true MAXRESULTS 1000";
  const url = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(query)}`;
  const res = await fetchQuickBooksWithRetry_(
    url,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    },
    { label: "QB Expense Accounts", fetchImpl }
  );
  if (!res.ok) {
    throw new Error(`QB API Error: ${res.text || res.status}`);
  }
  return (res.json?.QueryResponse?.Account || []).map((a) => ({
    code: a.AcctNum ? a.AcctNum : a.Name,
    name: a.Name,
    id: a.Id,
  }));
}

async function fetchXeroCostTransactions_({
  targetCodes,
  accessToken,
  tenantId,
  timeZone,
  cutoffDate = null,
  legacyParentIds = null,
  metaByExternalId = null,
  fetchImpl,
  sleepImpl,
}) {
  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const allRows = [];
  const rowMetaWeakMap = metaByExternalId instanceof Map ? new WeakMap() : null;
  const accountList = await fetchXeroExpenseAccountsList_({
    accessToken,
    tenantId,
    fetchImpl,
    sleepImpl: sleeper,
  });
  const accountNameMap = new Map();
  accountList.forEach((acc) => accountNameMap.set(acc.code, acc.name));

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "xero-tenant-id": tenantId,
    Accept: "application/json",
  };

  const xeroCutoffDtExpr =
    cutoffDate instanceof Date && !Number.isNaN(cutoffDate.getTime())
      ? `DateTime(${cutoffDate.getFullYear()},${cutoffDate.getMonth() + 1},${cutoffDate.getDate()})`
      : null;

  const parseXeroAmounts = (line, typeString) => {
    const rawAmt = line.LineAmount || 0;
    const taxAmt = line.TaxAmount || 0;
    let net = 0;
    const vat = taxAmt;
    let gross = 0;
    const type = String(typeString || "Exclusive").toUpperCase();
    if (type === "INCLUSIVE") {
      gross = rawAmt;
      net = rawAmt - taxAmt;
    } else {
      net = rawAmt;
      gross = rawAmt + taxAmt;
    }
    return { net, vat, gross };
  };

  const fetchAllExpenses = true;
  const fetchedXeroBillIds = new Set();

  // 1. ACCPAY Bills (include open/part-paid historical bills via Status=="AUTHORISED" to match DirComp lookback parity)
  let page = 1;
  let keepFetching = true;
  const billsWhere = xeroCutoffDtExpr
    ? `Type=="ACCPAY" AND Status!="DELETED" AND (Status=="AUTHORISED" OR Date>=${xeroCutoffDtExpr} OR FullyPaidOnDate>=${xeroCutoffDtExpr})`
    : `Type=="ACCPAY" AND Status!="DELETED"`;
  while (keepFetching) {
    const invUrl = `https://api.xero.com/api.xro/2.0/Invoices?where=${encodeURIComponent(billsWhere)}&statuses=AUTHORISED,PAID,SUBMITTED&page=${page}`;
    if (page > 1) await sleeper(350);
    const invResp = await fetchXeroWithRetry_(
      invUrl,
      { headers },
      { label: `Xero Bills p${page}`, fetchImpl, sleepImpl: sleeper }
    );
    if (!invResp.ok) {
      throw new Error(`Xero Bills API Error (HTTP ${invResp.status}) on page ${page}: ${invResp.text?.slice(0, 300) || ""}`);
    }
    const invoices = invResp.json?.Invoices || [];
    if (invoices.length > 0) {
      for (const inv of invoices) {
        if (inv?.InvoiceID) fetchedXeroBillIds.add(String(inv.InvoiceID).trim());
        for (const line of inv.LineItems || []) {
          const shouldInclude = fetchAllExpenses
            ? accountNameMap.has(line.AccountCode)
            : targetCodes && targetCodes.includes(line.AccountCode);
          if (!shouldInclude) continue;

          const accName = line.AccountName || accountNameMap.get(line.AccountCode) || "";
          const rawDue = parseFloat(inv.AmountDue) || 0;
          const rawPaid = parseFloat(inv.AmountPaid) || 0;
          const rawCredit = parseFloat(inv.AmountCredited) || 0;
          const originalTotal = parseFloat(inv.Total) || rawDue + rawPaid + rawCredit;
          const effectiveTotal = Math.max(0, originalTotal - rawCredit);
          const creditRatio = originalTotal > 0 ? effectiveTotal / originalTotal : 1;

          let datePaid = "";
          let maxPaymentMs = 0;
          if (rawPaid > 0 && Array.isArray(inv.Payments) && inv.Payments.length > 0) {
            for (const p of inv.Payments) {
              if (p.Status && String(p.Status).toUpperCase() === "DELETED") continue;
              const rawD = p.DateString || p.Date;
              if (rawD) {
                const match = String(rawD).match(/\/Date\((\d+)/);
                const ms = match ? parseInt(match[1], 10) : parseDateSafe_(rawD)?.getTime() || 0;
                if (ms > maxPaymentMs) {
                  maxPaymentMs = ms;
                  datePaid = formatDateYmdTz_(new Date(ms), timeZone);
                }
              }
            }
          }
          if (!datePaid && inv.FullyPaidOnDate && (rawCredit <= 0 || rawPaid > 0)) {
            const match = String(inv.FullyPaidOnDate).match(/\d+/);
            if (match) {
              datePaid = formatDateYmdTz_(new Date(parseInt(match[0], 10)), timeZone);
            }
          }

          let dueDateStr = "";
          const rawDueD = inv.DueDateString || inv.DueDate;
          if (rawDueD) {
            if (typeof rawDueD === "string" && rawDueD.includes("-")) {
              dueDateStr = rawDueD.split("T")[0].split(" ")[0];
            } else if (String(rawDueD).includes("/Date(")) {
              const dMatch = String(rawDueD).match(/\d+/);
              if (dMatch) dueDateStr = formatDateYmdTz_(new Date(parseInt(dMatch[0], 10)), timeZone);
            } else {
              const parsedDue = parseDateSafe_(rawDueD);
              if (parsedDue) dueDateStr = formatDateYmdTz_(parsedDue, timeZone);
            }
          }

          const { net: rawLineNet, vat: rawLineVat, gross: rawLineGross } = parseXeroAmounts(line, inv.LineAmountTypes);
          const lineNet = rawLineNet * creditRatio;
          const lineVat = rawLineVat * creditRatio;
          const lineGross = rawLineGross * creditRatio;

          const rawDesc = String(line.Description || "No Desc").replace(/[\r\n]+/g, " - ").trim();
          const supplier = (inv.Contact?.Name || "").trim();
          const desc =
            supplier && rawDesc.toLowerCase().startsWith(supplier.toLowerCase())
              ? rawDesc
              : supplier
                ? `${supplier} (${rawDesc})`
                : rawDesc;

          const currencyCode = inv.CurrencyCode || "";
          const currencyRate = parseFloat(inv.CurrencyRate) || 1;
          const convFactor = currencyRate > 0 && currencyRate !== 1 ? 1 / currencyRate : 1;
          const baseNet = Math.round(lineNet * convFactor * 100) / 100;
          const baseVat = Math.round(lineVat * convFactor * 100) / 100;
          const baseGross = Math.round(lineGross * convFactor * 100) / 100;

          const lineRatio = effectiveTotal > 0 && Math.abs(lineGross - effectiveTotal) > 0.01 ? lineGross / effectiveTotal : 1;
          const baseDue = Math.round(rawDue * lineRatio * convFactor * 100) / 100;
          const basePaid = Math.round(rawPaid * lineRatio * convFactor * 100) / 100;

          const rowArr = [
            inv.DateString || inv.Date,
            desc,
            baseNet,
            baseVat,
            baseGross,
            inv.Reference || inv.InvoiceNumber || "",
            `${line.AccountCode} - ${accName}`,
            inv.Status,
            resolveCostLineId_({
              parentId: inv.InvoiceID,
              stableLineId: line.LineItemID,
              legacyParentIds,
            }),
            datePaid,
            currencyCode,
            currencyRate,
            baseDue,
            basePaid,
            dueDateStr,
          ];
          if (rowMetaWeakMap) {
            rowMetaWeakMap.set(rowArr, {
              entityType: "ACCPAY",
              parentId: String(inv.InvoiceID || "").trim(),
              accountCode: String(line.AccountCode || "").trim(),
              billDetails: buildXeroBillDetails_({
                parent: inv,
                line,
                entityType: "ACCPAY",
                accountNameMap,
                currencyCode: currencyCode || "GBP",
                currencyRate,
                creditRatio,
                parseXeroAmounts,
              }),
            });
          }
          allRows.push(rowArr);
        }
      }
      if (invoices.length >= 100 && page >= 200) {
        throw new Error(`Xero Invoices cost pagination exceeded 200 pages (truncated); aborting pull to prevent partial overwrite.`);
      }
      if (invoices.length < 100) keepFetching = false;
      else page++;
    } else {
      keepFetching = false;
    }
  }

  allRows.push(...(await fetchAndMapXeroSupplierCreditCostRows_({ fetchedBillIdSet: fetchedXeroBillIds, accountNameMap, targetCodes, fetchAllExpenses, xeroCutoffDtExpr, headers, timeZone, legacyParentIds, rowMetaWeakMap, fetchXeroWithRetry: fetchXeroWithRetry_, parseXeroAmounts, resolveCostLineId: resolveCostLineId_, formatDateYmdTz: formatDateYmdTz_, parseDateSafe: parseDateSafe_, fetchImpl, sleepImpl: sleeper })));

  // 2. SPEND BankTransactions
  page = 1;
  keepFetching = true;
  const bankWhere = xeroCutoffDtExpr
    ? `Type=="SPEND" AND Status!="DELETED" AND Date>=${xeroCutoffDtExpr}`
    : `Type=="SPEND" AND Status!="DELETED"`;
  while (keepFetching) {
    const bankUrl = `https://api.xero.com/api.xro/2.0/BankTransactions?where=${encodeURIComponent(bankWhere)}&page=${page}`;
    if (page > 1) await sleeper(350);
    const bankResp = await fetchXeroWithRetry_(
      bankUrl,
      { headers },
      { label: `Xero BankTransactions p${page}`, fetchImpl, sleepImpl: sleeper }
    );
    if (!bankResp.ok) {
      throw new Error(
        `Xero BankTransactions API Error (HTTP ${bankResp.status}) on page ${page}: ${bankResp.text?.slice(0, 300) || ""}`
      );
    }
    const bankTxns = bankResp.json?.BankTransactions || [];
    if (bankTxns.length > 0) {
      for (const txn of bankTxns) {
        for (const line of txn.LineItems || []) {
          const shouldInclude = fetchAllExpenses
            ? accountNameMap.has(line.AccountCode)
            : targetCodes && targetCodes.includes(line.AccountCode);
          if (!shouldInclude) continue;

          const accName = line.AccountName || accountNameMap.get(line.AccountCode) || "";
          const datePaid = txn.DateString || txn.Date || "";
          const { net, vat, gross } = parseXeroAmounts(line, txn.LineAmountTypes);

          const rawDesc = String(line.Description || "Direct Spend").replace(/[\r\n]+/g, " - ").trim();
          const supplier = (txn.Contact?.Name || "").trim();
          const desc =
            supplier && rawDesc.toLowerCase().startsWith(supplier.toLowerCase())
              ? rawDesc
              : supplier
                ? `${supplier} (${rawDesc})`
                : rawDesc;

          const currencyCode = txn.CurrencyCode || "";
          const currencyRate = parseFloat(txn.CurrencyRate) || 1;
          const convFactor = currencyRate > 0 && currencyRate !== 1 ? 1 / currencyRate : 1;
          const baseNet = Math.round(net * convFactor * 100) / 100;
          const baseVat = Math.round(vat * convFactor * 100) / 100;
          const baseGross = Math.round(gross * convFactor * 100) / 100;

          const rowArr = [
            txn.DateString || txn.Date,
            desc,
            baseNet,
            baseVat,
            baseGross,
            txn.Reference || "",
            `${line.AccountCode} - ${accName}`,
            "PAID",
            resolveCostLineId_({
              parentId: txn.BankTransactionID,
              stableLineId: line.LineItemID,
              legacyParentIds,
            }),
            datePaid,
            currencyCode,
            currencyRate,
            0,
            baseGross,
            datePaid,
          ];
          if (rowMetaWeakMap) {
            rowMetaWeakMap.set(rowArr, {
              entityType: "SPEND",
              parentId: String(txn.BankTransactionID || "").trim(),
              accountCode: String(line.AccountCode || "").trim(),
              billDetails: buildXeroBillDetails_({
                parent: txn,
                line,
                entityType: "SPEND",
                accountNameMap,
                currencyCode: currencyCode || "GBP",
                currencyRate,
                creditRatio: 1,
                parseXeroAmounts,
              }),
            });
          }
          allRows.push(rowArr);
        }
      }
      if (bankTxns.length >= 100 && page >= 200) {
        throw new Error(`Xero BankTransactions pagination exceeded 200 pages (truncated); aborting pull to prevent partial overwrite.`);
      }
      if (bankTxns.length < 100) keepFetching = false;
      else page++;
    } else {
      keepFetching = false;
    }
  }

  // 3. POSTED ManualJournals (401/403-safe)
  page = 1;
  keepFetching = true;
  const jnlWhere = xeroCutoffDtExpr
    ? `Status=="POSTED" AND Date>=${xeroCutoffDtExpr}`
    : `Status=="POSTED"`;
  while (keepFetching) {
    const jnlUrl = `https://api.xero.com/api.xro/2.0/ManualJournals?where=${encodeURIComponent(jnlWhere)}&page=${page}`;
    if (page > 1) await sleeper(350);
    const jnlResp = await fetchXeroWithRetry_(
      jnlUrl,
      { headers },
      { label: `Xero ManualJournals p${page}`, fetchImpl, sleepImpl: sleeper }
    );
    const statusCode = jnlResp.status;
    if (statusCode === 200) {
      const journals = jnlResp.json?.ManualJournals || [];
      if (journals.length > 0) {
        for (const mj of journals) {
          const jLines = mj.JournalLines || mj.Lines || [];
          if (!Array.isArray(jLines) || jLines.length === 0) continue;
          const mjDupCounts = new Map();
          for (const line of jLines) {
            const shouldInclude = fetchAllExpenses
              ? accountNameMap.has(line.AccountCode)
              : targetCodes && targetCodes.includes(line.AccountCode);
            if (!shouldInclude) continue;

            const accName = accountNameMap.get(line.AccountCode) || "";
            const lineAmt = parseFloat(line.LineAmount) || 0;
            if (Math.abs(lineAmt) > 0.001) {
              const taxAmt = parseFloat(line.TaxAmount) || 0;
              const net = lineAmt;
              const vat = taxAmt;
              const gross = net + vat;

              const rawDesc = String(line.Description || mj.Narration || "Manual Journal").replace(/[\r\n]+/g, " - ").trim();
              const narration = String(mj.Narration || "").trim();
              const desc =
                narration && rawDesc.toLowerCase() !== narration.toLowerCase()
                  ? `${narration} (${rawDesc})`
                  : rawDesc;

              let mjDateStr = "";
              if (mj.Date) {
                const dateMatch = String(mj.Date).match(/\d+/);
                if (dateMatch) {
                  mjDateStr = new Date(parseInt(dateMatch[0], 10)).toISOString().split("T")[0];
                }
              }
              if (!mjDateStr) mjDateStr = mj.DateString || mj.Date || "";

              const nativeLineId = String(line.JournalLineID || line.LineItemID || "").trim();
              let stableJnlLineId = nativeLineId ? `${mj.ManualJournalID}-L${nativeLineId.replace(/[^a-zA-Z0-9_]/g, "").slice(0, 12)}` : "";
              if (!stableJnlLineId) {
                const tupleSig = `${String(line.AccountCode || "").trim()}|${net.toFixed(2)}|${vat.toFixed(2)}|${rawDesc.toLowerCase().slice(0, 80)}`;
                const occ = (mjDupCounts.get(tupleSig) || 0) + 1;
                mjDupCounts.set(tupleSig, occ);
                const hash8 = crypto.createHash("sha256").update(`${tupleSig}|${occ}`).digest("hex").slice(0, 8);
                stableJnlLineId = `${mj.ManualJournalID}-LJ${hash8}`;
              }

              const rowArr = [
                mjDateStr,
                desc,
                net,
                vat,
                gross,
                "Manual Journal",
                `${line.AccountCode} - ${accName}`,
                mj.Status || "POSTED",
                resolveCostLineId_({
                  parentId: mj.ManualJournalID,
                  stableLineId: stableJnlLineId,
                  legacyParentIds,
                }),
                mjDateStr,
                "",
                1,
                0,
                gross,
                mjDateStr,
              ];
              Object.defineProperty(rowArr, "_journalMeta", {
                value: {
                  isManualJournal: true,
                  tool: "xero",
                  journalId: String(mj.ManualJournalID || "").trim(),
                  docNumber: String(mj.ManualJournalID || "").trim().slice(0, 8),
                  narration: String(mj.Narration || "").trim(),
                  lineDescription: String(line.Description || "").trim(),
                  lineId: String(line.JournalLineID || "").trim(),
                  isAdjusting: false,
                  txnDate: mjDateStr,
                },
                enumerable: false,
                configurable: true,
              });
              if (rowMetaWeakMap) {
                rowMetaWeakMap.set(rowArr, {
                  entityType: "ManualJournal",
                  parentId: String(mj.ManualJournalID || "").trim(),
                  accountCode: String(line.AccountCode || "").trim(),
                  billDetails: buildXeroBillDetails_({
                    parent: mj,
                    line,
                    entityType: "ManualJournal",
                    accountNameMap,
                    currencyCode: "GBP",
                    currencyRate: 1,
                  }),
                });
              }
              allRows.push(rowArr);
            }
          }
        }
        if (journals.length >= 100 && page >= 200) {
          throw new Error(`Xero ManualJournals pagination exceeded 200 pages (truncated); aborting pull to prevent partial overwrite.`);
        }
        if (journals.length < 100) keepFetching = false;
        else page++;
      } else {
        keepFetching = false;
      }
    } else if (statusCode === 401 || statusCode === 403) {
      console.warn(
        `[Xero ManualJournals] Skipping ManualJournals pull (HTTP ${statusCode} - missing accounting.journals.read scope).`
      );
      keepFetching = false;
    } else {
      throw new Error(`Xero ManualJournals API Error (HTTP ${statusCode}) on page ${page}: ${jnlResp.text?.slice(0, 300) || ""}`);
    }
  }

  return makeIdsUnique_(allRows, rowMetaWeakMap, metaByExternalId);
}

async function fetchQBBillPaymentDates_({ paymentIds, accessToken, realmId, fetchImpl, sleepImpl }) {
  const safeRealmId = assertValidQBRealmId(realmId);
  const uniqueIds = Array.from(new Set((paymentIds || []).map((id) => String(id).trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return { dateMap: new Map(), amountByPaymentAndTarget: new Map() };
  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const baseUrl = "https://quickbooks.api.intuit.com";
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };

  const allBillPayments = [];
  for (let i = 0; i < uniqueIds.length; i += 30) {
    const batch = uniqueIds.slice(i, i + 30);
    const idList = batch.map((id) => `'${String(id).replace(/[^0-9a-zA-Z_-]/g, "")}'`).join(",");
    const query = encodeURIComponent(`SELECT * FROM BillPayment WHERE Id IN (${idList})`);
    const res = await fetchQuickBooksWithRetry_(
      `${baseUrl}/v3/company/${safeRealmId}/query?query=${query}`,
      { headers, fetchImpl, sleepImpl: sleeper },
      { label: "QB Invoices Query", fetchImpl, sleepImpl: sleeper }
    );
    if (!res.ok) {
      throw new Error(`QuickBooks BillPayment lookup failed (HTTP ${res.status}): ${res.text?.slice(0, 200) || ""}`);
    }
    for (const p of res.json?.QueryResponse?.BillPayment || []) {
      if (p && typeof p === "object") allBillPayments.push(p);
    }
    if (i + 30 < uniqueIds.length) await sleeper(50);
  }
  return extractQuickBooksPaymentAllocations_(allBillPayments, "Bill");
}

async function fetchQBCostTransactions_({
  targetCodes,
  accessToken,
  realmId,
  cutoffDate = null,
  legacyParentIds = null,
  metaByExternalId = null,
  fetchImpl,
  sleepImpl,
}) {
  const safeRealmId = assertValidQBRealmId(realmId);
  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };
  const taxCodeRateMap = await fetchQBTaxCodeRateMap_({ accessToken, realmId: safeRealmId, fetchImpl });
  const allRows = [];
  const rowMetaWeakMap = metaByExternalId instanceof Map ? new WeakMap() : null;

  const accountList = await fetchQBExpenseAccountsList_({ accessToken, realmId: safeRealmId, fetchImpl });
  const accountMap = new Map();
  accountList.forEach((acc) => accountMap.set(String(acc.id), acc.code));

  const itemExpenseAccountMap = new Map();
  try {
    const qItems = "SELECT Id, Name, ExpenseAccountRef FROM Item MAXRESULTS 1000";
    const rItems = await fetchQuickBooksWithRetry_(
      `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(qItems)}`,
      { headers, fetchImpl },
      { label: "QB Items Query", fetchImpl, sleepImpl: sleeper }
    );
    if (rItems.ok) {
      for (const it of rItems.json?.QueryResponse?.Item || []) {
        if (it?.Id && it?.ExpenseAccountRef?.value) {
          itemExpenseAccountMap.set(String(it.Id), {
            value: String(it.ExpenseAccountRef.value),
            name: it.ExpenseAccountRef.name || it.Name || "",
          });
        }
      }
    }
  } catch {
    // Non-fatal
  }

  const paymentDatesMap = new Map();
  const billPaymentAmountMap = new Map();
  const fetchAllExpenses = true;
  const fetchedXeroBillIds = new Set();

  const getPaymentIdsFromBills = (bills) => {
    const ids = [];
    for (const bill of bills || []) {
      for (const txn of bill.LinkedTxn || []) {
        if (txn?.TxnType && txn.TxnType.startsWith("BillPayment")) ids.push(txn.TxnId);
      }
    }
    return ids;
  };

  const processQBLines = (items, type) => {
    for (const item of items || []) {
      let status = "PAID";
      let datePaid = "";
      if (type === "Bill") {
        status = parseFloat(item.Balance) === 0 ? "PAID" : "UNPAID";
        if (Array.isArray(item.LinkedTxn)) {
          let latestDate = "";
          for (const txn of item.LinkedTxn) {
            if (txn.TxnType && txn.TxnType.startsWith("BillPayment")) {
              const pDate = paymentDatesMap.get(String(txn.TxnId));
              if (pDate && (!latestDate || pDate > latestDate)) latestDate = pDate;
            }
          }
          datePaid = latestDate;
        }
      } else {
        datePaid = item.TxnDate;
      }

      const isDeposit = type === "Deposit";
      const vendorName = item.VendorRef?.name || item.EntityRef?.name || "";
      const totalTax = isDeposit
        ? -(parseFloat(item.TxnTaxDetail?.TotalTax) || 0)
        : item.TxnTaxDetail?.TotalTax || 0;
      let totalLineNet = 0;
      for (const l of item.Line || []) {
        if (
          l.DetailType === "AccountBasedExpenseLineDetail" ||
          l.DetailType === "ItemBasedExpenseLineDetail"
        ) {
          totalLineNet += l.Amount || 0;
        } else if (l.DetailType === "JournalEntryLineDetail") {
          totalLineNet += isQBJournalCreditLine_(l)
            ? -(parseFloat(l.Amount) || 0)
            : (parseFloat(l.Amount) || 0);
        } else if (
          isDeposit &&
          l.DetailType === "DepositLineDetail" &&
          l.DepositLineDetail?.AccountRef?.value &&
          accountMap.has(String(l.DepositLineDetail.AccountRef.value))
        ) {
          totalLineNet += -(parseFloat(l.Amount) || 0);
        }
      }

      let totalCredit = 0;
      if (type === "Bill" && Array.isArray(item.LinkedTxn)) {
        for (const txn of item.LinkedTxn) {
          if (txn.TxnType === "VendorCredit") totalCredit += parseFloat(txn.Amount) || 0;
        }
      }
      const rawTotal = parseFloat(item.TotalAmt) || totalLineNet + totalTax;
      const effectiveTotal = Math.max(0, rawTotal - totalCredit);
      const creditRatio = rawTotal > 0 ? effectiveTotal / rawTotal : 1;
      const rawDue = type === "Bill" ? parseFloat(item.Balance) || 0 : 0;
      const rawPaid = type === "Bill" ? Math.max(0, effectiveTotal - rawDue) : totalLineNet + totalTax;
      const dueDateStr = type === "Bill" && item.DueDate ? String(item.DueDate).split("T")[0] : item.TxnDate || "";
      const baseDue = Math.round(rawDue * 100) / 100;
      const basePaid = Math.round(rawPaid * 100) / 100;

      const parsedLines = [];
      let totalPositiveGross = 0;
      let totalAbsGross = 0;

      for (const line of item.Line || []) {
        let acctRef = null;
        let isItemBased = false;

        const rawDesc = String(line.Description || item.PrivateNote || type || "Direct Spend")
          .replace(/[\r\n]+/g, " - ")
          .trim();
        const lineEntityName = isDeposit ? String(line.DepositLineDetail?.Entity?.name || "").trim() : "";
        const supplier = (lineEntityName || vendorName || "").trim();
        const fullDesc =
          supplier && rawDesc.toLowerCase().startsWith(supplier.toLowerCase())
            ? rawDesc
            : supplier
              ? `${supplier} (${rawDesc})`
              : rawDesc;

        if (line.DetailType === "AccountBasedExpenseLineDetail") {
          acctRef = line.AccountBasedExpenseLineDetail.AccountRef;
        } else if (line.DetailType === "JournalEntryLineDetail") {
          acctRef = line.JournalEntryLineDetail.AccountRef;
        } else if (isDeposit && line.DetailType === "DepositLineDetail") {
          const depAcctRef = line.DepositLineDetail?.AccountRef || null;
          if (depAcctRef?.value && accountMap.has(String(depAcctRef.value))) {
            acctRef = depAcctRef;
          }
        } else if (line.DetailType === "ItemBasedExpenseLineDetail") {
          const itemId = String(line.ItemBasedExpenseLineDetail.ItemRef?.value || "");
          const mappedExpenseAcct = itemId ? itemExpenseAccountMap.get(itemId) : null;
          if (mappedExpenseAcct && mappedExpenseAcct.value) {
            acctRef = mappedExpenseAcct;
          } else {
            acctRef = {
              value: line.ItemBasedExpenseLineDetail.ItemRef.value,
              name: line.ItemBasedExpenseLineDetail.ItemRef.name,
            };
            isItemBased = true;
          }
        }

        if (acctRef && acctRef.value) {
          const matchedCode = accountMap.get(String(acctRef.value)) || acctRef.name;
          const shouldInclude = fetchAllExpenses || (targetCodes && targetCodes.includes(matchedCode)) || isItemBased;
          if (!shouldInclude) continue;

          const rawAmtNum = parseFloat(line.Amount) || 0;
          const rawLineNet = isDeposit
            ? -rawAmtNum
            : isQBJournalCreditLine_(line)
              ? -rawAmtNum
              : rawAmtNum;
          if (isDeposit && Math.abs(rawLineNet) < 0.001) continue;
          const net = Math.round(rawLineNet * creditRatio * 100) / 100;
          const lineTaxCodeId = String(
            line.AccountBasedExpenseLineDetail?.TaxCodeRef?.value ||
            line.ItemBasedExpenseLineDetail?.TaxCodeRef?.value ||
            line.DepositLineDetail?.TaxCodeRef?.value ||
            line.TaxCodeRef?.value ||
            ""
          ).trim();

          let vat = 0;
          if (totalTax === 0) {
            vat = 0;
          } else if (isDeposit) {
            if (lineTaxCodeId && taxCodeRateMap && taxCodeRateMap[lineTaxCodeId] !== undefined) {
              vat = Math.round(net * taxCodeRateMap[lineTaxCodeId] * 100) / 100;
            } else if (Math.abs(totalLineNet) > 0.001) {
              vat = Math.round((net / totalLineNet) * totalTax * 100) / 100;
            }
          } else if (lineTaxCodeId && taxCodeRateMap && taxCodeRateMap[lineTaxCodeId] !== undefined) {
            vat = Math.round(net * taxCodeRateMap[lineTaxCodeId] * 100) / 100;
            if (vat === 0 && totalTax > 0 && (item.Line || []).filter((l) => (l.Amount || 0) > 0).length === 1) {
              vat = Math.round(totalTax * creditRatio * 100) / 100;
            }
          } else if (totalLineNet > 0) {
            vat = Math.round((net / totalLineNet) * totalTax * 100) / 100;
          } else if (totalTax > 0) {
            const validLines = (item.Line || []).filter((l) => l.Amount > 0).length || 1;
            vat = Math.round(((totalTax * creditRatio) / validLines) * 100) / 100;
          }
          const gross = Math.round((net + vat) * 100) / 100;
          const cleanMatchedCode = String(matchedCode || "").trim();
          const cleanAcctName = String(acctRef.name || "").trim();
          const displayAccName = isItemBased
            ? `[Item] ${acctRef.name}`
            : cleanMatchedCode &&
                cleanAcctName &&
                cleanMatchedCode !== cleanAcctName &&
                !cleanAcctName.startsWith(`${cleanMatchedCode} - `)
              ? `${cleanMatchedCode} - ${cleanAcctName}`
              : cleanAcctName || cleanMatchedCode;
          const qbCurrencyCode = item.CurrencyRef?.value || "";
          const qbCurrencyRate = parseFloat(item.ExchangeRate) || 1;
          const qbRef =
            type === "Journal"
              ? item.DocNumber
                ? `Manual Journal - ${item.DocNumber}`
                : "Manual Journal"
              : isDeposit
                ? item.DocNumber
                  ? `Deposit - ${item.DocNumber}`
                  : "Deposit"
                : item.DocNumber || "";

          if (gross > 0) totalPositiveGross += gross;
          totalAbsGross += Math.abs(gross);
          parsedLines.push({
            line,
            acctRef,
            matchedCode,
            fullDesc,
            net,
            vat,
            gross,
            qbRef,
            displayAccName,
            qbCurrencyCode,
            qbCurrencyRate,
          });
        }
      }

      const billTotalGross = Math.round(Math.max(0, effectiveTotal) * 100) / 100;
      const lineAllocDenom =
        type === "Bill" && billTotalGross > 0.005
          ? billTotalGross
          : totalPositiveGross > 0.005
            ? totalPositiveGross
            : totalAbsGross;
      const coversFullBill =
        type === "Bill" &&
        parsedLines.length > 0 &&
        lineAllocDenom > 0.005 &&
        Math.abs((totalPositiveGross > 0.005 ? totalPositiveGross : totalAbsGross) - lineAllocDenom) <= 0.05;
      let remDue = baseDue;
      let remPaid = basePaid;

      for (let li = 0; li < parsedLines.length; li++) {
        const pl = parsedLines[li];
        let lineDue = baseDue;
        let linePaid = basePaid;
        if (type === "Bill" && parsedLines.length > 1) {
          if (coversFullBill && li === parsedLines.length - 1) {
            lineDue = Math.round(remDue * 100) / 100;
            linePaid = Math.round(remPaid * 100) / 100;
          } else if (lineAllocDenom > 0.005) {
            const share = Math.max(0, Math.abs(pl.gross) / lineAllocDenom);
            lineDue = Math.round(baseDue * share * 100) / 100;
            linePaid = Math.round(basePaid * share * 100) / 100;
            remDue -= lineDue;
            remPaid -= linePaid;
          } else {
            lineDue = 0;
            linePaid = 0;
          }
        }
        const {
          line,
          acctRef,
          matchedCode,
          fullDesc,
          net,
          vat,
          gross,
          qbRef,
          displayAccName,
          qbCurrencyCode,
          qbCurrencyRate,
        } = pl;
        const stableCostLineId =
          type === "Journal"
            ? (() => {
                const nativeLid = String(line.Id || "").trim();
                if (nativeLid) return formatQBStableLineId_(item.Id, nativeLid);
                const sig = `${String(matchedCode || "").trim()}|${Number(net || 0).toFixed(2)}|${Number(vat || 0).toFixed(2)}|${String(fullDesc || "").toLowerCase().slice(0, 80)}`;
                const hash8 = crypto.createHash("sha256").update(sig).digest("hex").slice(0, 8);
                return `${item.Id}-LJ${hash8}`;
              })()
            : formatQBStableLineId_(item.Id, line.Id);
        const rowArr = [
          item.TxnDate,
          fullDesc,
          net,
          vat,
          gross,
          qbRef,
          displayAccName,
          status,
          resolveCostLineId_({
            parentId: item.Id,
            stableLineId: stableCostLineId,
            legacyParentIds,
          }),
          datePaid,
          qbCurrencyCode,
          qbCurrencyRate,
          lineDue,
          linePaid,
          dueDateStr,
        ];
        if (type === "Journal") {
          Object.defineProperty(rowArr, "_journalMeta", {
            value: {
              isManualJournal: true,
              tool: "quickbooks",
              journalId: String(item.Id || "").trim(),
              docNumber: String(item.DocNumber || item.Id || "").trim(),
              narration: String(item.PrivateNote || "").trim(),
              lineDescription: String(line.Description || "").trim(),
              lineId: String(line.Id || "").trim(),
              postingType: String(line.JournalEntryLineDetail?.PostingType || "").trim(),
              isAdjusting: Boolean(item.Adjustment),
              isPlExpenseAccount: accountMap.has(String(acctRef.value)),
              txnDate: String(item.TxnDate || "").split("T")[0],
            },
            enumerable: false,
            configurable: true,
          });
        }
        if (rowMetaWeakMap) {
          const normalizedEntityType = type === "Journal" ? "JournalEntry" : type;
          rowMetaWeakMap.set(rowArr, {
            entityType: normalizedEntityType,
            parentId: String(item.Id || "").trim(),
            accountCode: String(matchedCode || "").trim(),
            billDetails: buildQBBillDetails_({
              item,
              line,
              entityType: normalizedEntityType,
              accountMap,
              itemExpenseAccountMap,
              taxCodeRateMap,
              totalLineNet,
              totalTax,
              paymentDatesMap,
              paymentAmountMap: billPaymentAmountMap,
              creditRatio,
            }),
          });
        }
        allRows.push(rowArr);
      }
    }
  };

  const effectiveCutoffDate =
    cutoffDate instanceof Date && !isNaN(cutoffDate.getTime())
      ? cutoffDate
      : new Date(new Date().getFullYear(), new Date().getMonth() - NATIVE_COST_CONFIG.HISTORY_MONTHS, 1);
  const cutoffYmd = formatDateUtcYmd_(effectiveCutoffDate);
  const queryPaginatedQbEntity = async (entityName, whereClause = `TxnDate >= '${cutoffYmd}'`) => {
    const collected = [];
    let startPos = 1;
    const pageSize = 500;
    const maxPages = 40;
    for (let page = 1; page <= maxPages; page++) {
      const q = `SELECT * FROM ${entityName} WHERE ${whereClause} STARTPOSITION ${startPos} MAXRESULTS ${pageSize}`;
      const resp = await fetchQuickBooksWithRetry_(
        `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(q)}`,
        { headers, fetchImpl },
        { label: `QB ${entityName} p${page}`, fetchImpl, sleepImpl: sleeper }
      );
      if (!resp.ok) {
        throw new Error(`QuickBooks ${entityName} query failed (HTTP ${resp.status}): ${resp.text?.slice(0, 200) || ""}`);
      }
      const pageItems = resp.json?.QueryResponse?.[entityName];
      if (!Array.isArray(pageItems) || pageItems.length === 0) break;
      collected.push(...pageItems);
      if (pageItems.length < pageSize) break;
      if (page === maxPages) {
        throw new Error(`QuickBooks ${entityName} pagination exceeded ${maxPages * pageSize} rows safety cap.`);
      }
      startPos += pageItems.length;
      await sleeper(150);
    }
    return collected;
  };

  // Include recent bills, still-open/part-paid historical bills (Balance > '0'), and older bills paid/updated in window
  const [recentBills, openBills, updatedBills] = await Promise.all([
    queryPaginatedQbEntity("Bill", `TxnDate >= '${cutoffYmd}'`),
    queryPaginatedQbEntity("Bill", "Balance > '0'"),
    queryPaginatedQbEntity("Bill", `MetaData.LastUpdatedTime >= '${cutoffYmd}'`),
  ]);
  const billsById = new Map();
  for (const b of [...recentBills, ...openBills, ...updatedBills]) {
    const bId = String(b?.Id || "").trim();
    if (bId && !billsById.has(bId)) billsById.set(bId, b);
  }
  const bills = Array.from(billsById.values());
  const paymentIds = getPaymentIdsFromBills(bills);
  const fetchedBillPayments = await fetchQBBillPaymentDates_({ paymentIds, accessToken, realmId: safeRealmId, fetchImpl, sleepImpl: sleeper });
  fetchedBillPayments.dateMap.forEach((v, k) => paymentDatesMap.set(String(k), v));
  fetchedBillPayments.amountByPaymentAndTarget.forEach((v, k) => billPaymentAmountMap.set(k, v));
  processQBLines(bills, "Bill");

  const purchases = await queryPaginatedQbEntity("Purchase");
  processQBLines(purchases, "Purchase");

  const journals = await queryPaginatedQbEntity("JournalEntry");
  processQBLines(journals, "Journal");

  const deposits = await queryPaginatedQbEntity("Deposit");
  processQBLines(deposits, "Deposit");
  allRows.push(...(await fetchAndMapQBSupplierCreditCostRows_({ bills, billsById, queryPaginatedQbEntity, accountMap, itemExpenseAccountMap, taxCodeRateMap, targetCodes, fetchAllExpenses, cutoffYmd, legacyParentIds, rowMetaWeakMap, formatQBStableLineId: formatQBStableLineId_, resolveCostLineId: resolveCostLineId_ })));

  return makeIdsUnique_(allRows, rowMetaWeakMap, metaByExternalId);
}

// ============================================================================
// PUBLIC ENGINE #2: NATIVE DIRECT COSTS SYNC (`JnlsFromApp`)
// ============================================================================

async function loadPlacedDirectCostAppIds_(supabase, clientId) {
  if (!supabase || !clientId) return [];
  const ids = [];
  for (const table of ["pulse_job_expenses", "pulse_contractor_entries"]) {
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabase
        .from(table)
        .select("id, external_app_id")
        .eq("client_id", clientId)
        .neq("external_app_id", "")
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (error) {
        throw new Error(`${table} legacy ID lookup failed: ${error.message}`);
      }
      if (!Array.isArray(data) || data.length === 0) break;
      for (const row of data) {
        const val = String(row?.external_app_id || "").trim();
        if (val) ids.push(val);
      }
      if (data.length < 1000) break;
    }
  }
  return ids;
}

export async function pullNativeAccountingDirectCosts(ctx, options = {}) {
  const {
    tokenOverride = null,
    fetchImpl = null,
    sleepImpl = null,
    persistToDb = true,
    skipComparisonRecompute = false,
    keyInfoOverride = null,
    existingGridOverride = null,
    legacyParentIdsOverride = null,
    includeDbLegacyIds = false,
    nowDate = new Date(),
  } = options;

  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;

  // Target direct cost categories (`contractor_categories` + `passthrough_categories` in tenant_key_info, or KeyInfo!AT4:AT40 when keyInfoOverride supplied)
  const rawTargets = [];
  if (hasExplicitKeyInfo) {
    for (let r = 3; r <= 39; r++) {
      const val = keyInfoOverride?.[r]?.[45];
      if (val !== undefined && val !== null && String(val).trim() !== "") {
        rawTargets.push(String(val));
      }
    }
  } else {
    const combinedTargets = [
      ...(Array.isArray(tki?.contractor_categories) ? tki.contractor_categories : []),
      ...(Array.isArray(tki?.passthrough_categories) ? tki.passthrough_categories : []),
    ];
    for (const val of combinedTargets) {
      if (val !== undefined && val !== null && String(val).trim() !== "") {
        rawTargets.push(String(val));
      }
    }
  }
  const targetCodes = rawTargets
    .filter(String)
    .map((s) => s.split(" - ")[0].trim());

  if (targetCodes.length === 0) {
    return {
      success: true,
      newExpenses: [],
      updatedExpenses: [],
      allExpenseData: [],
      dataChanged: false,
      lastError: "",
    };
  }

  const rawToolName = hasExplicitKeyInfo
    ? readKeyInfoCellRaw(keyInfoOverride, "Q4", "")
    : String(tki?.accounting_tool || "").trim();
  const tool = normalizeAccountingToolName_(rawToolName);
  if (tool !== "xero" && tool !== "quickbooks" && tool !== "freeagent" && tool !== "sage") {
    return {
      success: false,
      newExpenses: [],
      updatedExpenses: [],
      allExpenseData: [],
      dataChanged: false,
      lastError: `Accounting Tool (Q4) is set to "${rawToolName}".`,
    };
  }

  let auth;
  try {
    auth = await resolveAccountingAuth_(ctx, { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null }, tool, tokenOverride);
  } catch (err) {
    return {
      success: false,
      newExpenses: [],
      updatedExpenses: [],
      allExpenseData: [],
      dataChanged: false,
      lastError: err.message || String(err),
      reconnectRequired: Boolean(err.reconnectRequired),
    };
  }

  if (!auth.tenantOrRealmId && tool !== "freeagent" && tool !== "sage") {
    return {
      success: false,
      newExpenses: [],
      updatedExpenses: [],
      allExpenseData: [],
      dataChanged: false,
      lastError: `Missing ${tool === "quickbooks" ? "QuickBooks Realm ID" : "Xero Tenant ID"}.`,
    };
  }

  if (auth.shouldHealOrgId && persistToDb && ctx?.clientId && auth.tenantOrRealmId) {
    await persistMasterAccountingOrgIdDirect(
      ctx,
      tool === "quickbooks"
        ? { qbRealmId: auth.tenantOrRealmId }
        : tool === "freeagent"
          ? { freeagentSubdomain: auth.tenantOrRealmId }
          : tool === "sage"
            ? { sageBusinessId: auth.tenantOrRealmId }
            : { xeroTenantId: auth.tenantOrRealmId }
    ).catch(() => { });
  }

  // Load existing JnlsFromApp grid + placed App IDs BEFORE fetching so legacy bills preserve their IDs
  let existingGrid = Array.isArray(existingGridOverride) ? existingGridOverride : null;
  let costLoadErr = null;
  if (!existingGrid) {
    if (ctx?.connectorPullMode === "native") {
      try {
        const bundle = await preloadClientRelationalMasterBundle(ctx, {
          source: "db",
          tables: ["directCosts"],
        });
        if (bundle) {
          existingGrid = projectDirectCostsToGrid({
            headers: NATIVE_COST_CONFIG.HEADERS,
            records: bundle.accountingDirectCosts || [],
          });
        }
      } catch (err) {
        costLoadErr = err?.message || String(err);
      }
    }
    if ((!existingGrid || existingGrid.length === 0) && costLoadErr) {
      const errMsg = `Failed loading existing JnlsFromApp baseline (${costLoadErr}); aborting direct cost sync.`;
      import("./systemHealthWatchdog.js")
        .then(({ recordCircuitBreakerTripTelemetry }) =>
          recordCircuitBreakerTripTelemetry({
            clientName: ctx?.clientName || "",
            subsystem: "accounting_direct_costs",
            tabName: NATIVE_COST_CONFIG.TARGET_SHEET_NAME,
            reason: errMsg,
          })
        )
        .catch(() => {});
      throw new Error(errMsg);
    }
    if (!existingGrid) existingGrid = [];
  }

  let extraLegacyIds = [];
  if (legacyParentIdsOverride != null) {
    extraLegacyIds = Array.from(legacyParentIdsOverride);
  } else if (!Array.isArray(existingGridOverride) && ctx?.clientId && (persistToDb || includeDbLegacyIds === true)) {
    const supabase = getSupabaseAdmin();
    if (supabase) {
      try {
        extraLegacyIds = await loadPlacedDirectCostAppIds_(supabase, ctx.clientId);
      } catch (legErr) {
        const errMsg = `Failed loading placed direct cost legacy IDs (${legErr?.message || legErr}); aborting direct cost sync.`;
        import("./systemHealthWatchdog.js")
          .then(({ recordCircuitBreakerTripTelemetry }) =>
            recordCircuitBreakerTripTelemetry({
              clientName: ctx?.clientName || "",
              subsystem: "accounting_direct_costs",
              tabName: NATIVE_COST_CONFIG.TARGET_SHEET_NAME,
              reason: errMsg,
            })
          )
          .catch(() => {});
        throw new Error(errMsg);
      }
    }
  }
  const legacyParentIds = buildLegacyParentIdSet_({
    existingGrid,
    extraAppIds: extraLegacyIds,
  });

  const costCutoffDate = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth() - NATIVE_COST_CONFIG.HISTORY_MONTHS,
    1
  );
  const xeroCostCutoffDate = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth() - (NATIVE_COST_CONFIG.HISTORY_MONTHS + 1),
    1
  );
  const metaByExternalId = new Map();
  const allExpenseData =
    tool === "quickbooks"
      ? await fetchQBCostTransactions_({
        targetCodes,
        accessToken: auth.accessToken,
        realmId: auth.tenantOrRealmId,
        cutoffDate: costCutoffDate,
        legacyParentIds,
        metaByExternalId,
        fetchImpl,
        sleepImpl,
      })
      : tool === "freeagent"
        ? await fetchFreeAgentCostTransactions_({
          targetCodes,
          accessToken: auth.accessToken,
          cutoffDate: costCutoffDate,
          legacyParentIds,
          metaByExternalId,
          fetchImpl,
          sleepImpl,
        })
        : tool === "sage"
          ? await fetchSageCostTransactions_({
            targetCodes,
            accessToken: auth.accessToken,
            businessId: auth.tenantOrRealmId || "",
            cutoffDate: costCutoffDate,
            legacyParentIds,
            metaByExternalId,
            fetchImpl,
            sleepImpl,
          })
          : await fetchXeroCostTransactions_({
          targetCodes,
          accessToken: auth.accessToken,
          tenantId: auth.tenantOrRealmId,
          timeZone: state.timeZone,
          cutoffDate: xeroCostCutoffDate,
          legacyParentIds,
          metaByExternalId,
          fetchImpl,
          sleepImpl,
        });

  const transactionData = allExpenseData.filter((row) => {
    const ref = String(row[5] || "").trim().toLowerCase();
    if (ref === "manual journal" || ref.startsWith("manual journal")) return false;
    if (ref === "deposit" || ref.startsWith("deposit -")) return false;
    const rawAccount = String(row[6] || "").trim();
    if (rawAccount.startsWith("[Item]")) return targetCodes.length === 0;
    const parts = rawAccount.split(" - ");
    const code = parts[0].trim();
    const namePart = parts.slice(1).join(" - ").trim();
    return (
      targetCodes.includes(code) ||
      targetCodes.includes(rawAccount) ||
      (namePart !== "" && targetCodes.includes(namePart))
    );
  });

  const cutoffDate = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth() - NATIVE_COST_CONFIG.HISTORY_MONTHS,
    1
  );
  const recentData = transactionData.filter((row) => {
    const txnDate = new Date(row[0]);
    if (!Number.isNaN(txnDate.getTime()) && txnDate >= cutoffDate) return true;
    const statusLower = String(row[7] || "").trim().toLowerCase();
    if (statusLower && statusLower !== "paid" && statusLower !== "voided" && statusLower !== "deleted") {
      return true;
    }
    if (Math.abs(Number(row[12])) > 0.005) return true;
    if (row[9]) {
      const paidDt = new Date(row[9]);
      if (!Number.isNaN(paidDt.getTime()) && paidDt >= cutoffDate) return true;
    }
    return false;
  });

  const existingCostCount = Math.max(0, (Array.isArray(existingGrid) ? existingGrid.length : 0) - 1);
  if (recentData.length === 0 && existingCostCount === 0) {
    return {
      success: true,
      tool,
      newExpenses: [],
      updatedExpenses: [],
      allExpenseData,
      dataChanged: false,
      rowsCount: 0,
      nextGrid: [NATIVE_COST_CONFIG.HEADERS],
      lastError: "",
    };
  }

  if (existingCostCount >= 10 && recentData.length === 0 && !options.allowEmptyWipe) {
    const errMsg = `Accounting direct cost pull returned 0 rows against ${existingCostCount} existing rows; aborting to prevent wiping accounting_direct_costs.`;
    import("./systemHealthWatchdog.js")
      .then(({ recordCircuitBreakerTripTelemetry }) =>
        recordCircuitBreakerTripTelemetry({
          clientName: ctx?.clientName || "",
          subsystem: "accounting_direct_costs",
          tabName: NATIVE_COST_CONFIG.TARGET_SHEET_NAME,
          reason: errMsg,
        })
      )
      .catch(() => {});
    throw new Error(errMsg);
  }

  if (existingCostCount >= 20 && recentData.length < existingCostCount * 0.25 && !options.allowEmptyWipe) {
    const errMsg = `Accounting direct cost pull returned only ${recentData.length} rows vs ${existingCostCount} existing rows (<25%); aborting partial truncation.`;
    import("./systemHealthWatchdog.js")
      .then(({ recordCircuitBreakerTripTelemetry }) =>
        recordCircuitBreakerTripTelemetry({
          clientName: ctx?.clientName || "",
          subsystem: "accounting_direct_costs",
          tabName: NATIVE_COST_CONFIG.TARGET_SHEET_NAME,
          reason: errMsg,
        })
      )
      .catch(() => {});
    throw new Error(errMsg);
  }

  const oldMap = new Map();
  for (let r = 1; r < existingGrid.length; r++) {
    const row = existingGrid[r] || [];
    const id = String(row[8] || "").trim();
    if (id) oldMap.set(id, row);
  }

  recentData.sort((a, b) => new Date(b[0]).getTime() - new Date(a[0]).getTime());
  const safeRecentData = sanitizeSheetMatrix_(recentData);

  const newExpenses = [];
  const updatedExpenses = [];
  for (const newRow of recentData) {
    const id = String(newRow[8] || "").trim();
    if (!id) continue;
    if (!oldMap.has(id)) {
      newExpenses.push(formatNewExpenseLogEntry_(newRow, state.timeZone));
    } else {
      const oldRow = oldMap.get(id);
      const changes = getExpenseFieldChanges_(oldRow, newRow, state.timeZone);
      if (changes.length > 0) {
        const desc = String(newRow[1] || oldRow[1] || "No description").trim();
        const ref = String(newRow[5] || oldRow[5] || "").trim();
        const refStr = ref ? ` (${ref})` : "";
        updatedExpenses.push(`[ID: ${id}] ${desc}${refStr} - ${changes.join(", ")}`);
      }
    }
  }

  const nextGrid = normalizeVirtualMasterGrid(
    NATIVE_COST_CONFIG.TARGET_SHEET_NAME,
    [NATIVE_COST_CONFIG.HEADERS, ...safeRecentData],
    COST_TEXT_COLS
  );

  if (persistToDb && ctx?.clientId) {
    const supabase = getSupabaseAdmin();
    if (supabase) {
      const parsedDir = parseJnlsFromAppGrid({
        clientId: ctx.clientId,
        clientName: ctx.clientName,
        grid: nextGrid,
        passthroughCategories: !hasExplicitKeyInfo && Array.isArray(tki?.passthrough_categories)
          ? tki.passthrough_categories
          : null,
        keyInfoGrid: hasExplicitKeyInfo ? keyInfoOverride : null,
        metaByExternalId,
      });
      await syncMasterIngestionRowsAdaptive_(supabase, {
        table: "accounting_direct_costs",
        clientId: ctx.clientId,
        rows: parsedDir.rows,
        semanticOnConflict: "client_id,source_record_key",
        legacyOnConflict: "client_id,sheet_row_num",
        staleKeyFnSemantic: (r) => r.source_record_key,
        staleKeyFnLegacy: (r) => String(r.sheet_row_num),
        selectColsSemantic: "id, source_record_key",
        selectColsLegacy: "id, sheet_row_num",
      });
      await relinkAccountingForeignKeysForClient_(supabase, ctx.clientId, { domains: ["dir"] }).catch((fkErr) => {
        console.warn(`[nativeAccountingPull] Direct cost FK relink warning (${ctx.clientName}):`, fkErr?.message);
      });
      await saveConnectorConfigPatch(ctx, {
        jnl_headers: nextGrid[0] || parsedDir.headers || [],
      });
    }

    await stampMasterCompTimestamp(ctx, "DirComp", "K2", nowDate);

    invalidateClientRelationalMasterCache(ctx.clientName);
    if (!skipComparisonRecompute && (ctx.masterComputeMode === "native" || ctx.masterComputeMode === "shadow" || ctx.comparisonExecMode === "relational")) {
      await computeAndPersistNativeMasterComparisons(ctx, { domains: ["dir"] }).catch(() => { });
    }
  }

  return {
    success: true,
    tool,
    newExpenses,
    updatedExpenses,
    allExpenseData,
    dataChanged: newExpenses.length > 0 || updatedExpenses.length > 0,
    rowsCount: safeRecentData.length,
    nextGrid,
    lastError: "",
  };
}

/**
 * Fetches all raw expense rows (unfiltered across all nominal accounts) from Xero or QuickBooks
 * for use by Phase 7E native expense transaction breakdown & VAT sync.
 */

export { fetchQBCostTransactions_, fetchQBExpenseAccountsList_, fetchXeroCostTransactions_, fetchXeroExpenseAccountsList_, formatDateLocalYmd_, normalizeAccountingToolName_, parseDateSafe_, readTkiOrOverrideStartDate_, resolveAccountingAuth_, round2_ };

export {
  extractDashboardRevenueDataFromRelationalJobs,
  fetchNativeAllCostTransactions,
  fetchNativeSingleMonthPLReport,
  fetchTargetedBoundaryManualJournals,
  pullHistoricalMonthsProfitAndLossArchive,
  pullNativeProfitAndLoss,
  pullNativeYear0ProfitAndLoss,
  refreshNativeChartOfAccountsDirect,
  runNativeRevenueComparisonDirect,
  syncTenantPlCategoriesFromDb_,
  updateNativeSingleMonthPL,
} from "./nativeAccountingPlAndJournalsService.js";
