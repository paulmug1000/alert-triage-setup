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

import { getSupabaseAdmin } from "./supabaseClient.js";
import { resolveBrokerTokenInProcess } from "./brokerTokenService.js";
import { dateToSerial, serialToDate, formatGasDate } from "./utils/sheetValueUtils.js";
import {
  compactGrid2D,
  utcDateToSerial,
  serialToYMD as serialToYmdObj,
  serialToYmdTuple as serialToYMD,
  strictEomonthSerial as eomonthSerial,
  strictEdateSerial as edateSerial,
  datedifSerial,
  roundHalfAwayFromZero,
  parseDateValueString,
} from "./utils/sheetPrimitives.js";
import {
  parseInvFromAppGrid,
  parseJnlsFromAppGrid,
  parsePLTabGrid,
  projectAccountingInvoicesToGrid,
  projectDirectCostsToGrid,
  projectPLLinesToGrid,
  preloadClientRelationalMasterBundle,
  invalidateClientRelationalMasterCache,
  reconcileClientMasterIngestionFromGrids,
  syncMasterIngestionRowsAdaptive_,
  relinkAccountingForeignKeysForClient_,
} from "./relationalMasterService.js";
import { preloadClientRelationalJobsBundle } from "./relationalJobsService.js";
import { isPlaceholderInvoice, parseSheetDate } from "../utils/helpers.js";
import { computeAndPersistNativeMasterComparisons } from "./nativeMasterComparisonService.js";
import {
  sanitizeSheetCell_,
  sanitizeSheetMatrix_,
  normalizeDateToYmd_,
  formatLogDate_,
  formatLogAmount_,
  valuesAreDifferent_,
  assertValidQBRealmId,
  connectorFetch,
  fetchQuickBooksWithRetry_,
  fetchXeroWithRetry_,
  applySlotReuseDeltaGrid,
  patchGrid2DCell,
  readKeyInfoCellRaw,
  readKeyInfoDateCell,
  loadConnectorContextState,
  saveConnectorConfigPatch,
  persistConnectorScriptProperties,
  stampMasterCompTimestamp,
  normalizeVirtualMasterGrid,
  defaultSleepMs,
} from "./nativeConnectorUtils.js";
import {
  derivePlCategoriesFromLines,
  invalidateTenantKeyInfoCache,
  loadTenantKeyInfo,
  persistMasterAccountingOrgIdDirect,
  upsertTenantKeyInfo,
} from "./tenantKeyInfoService.js";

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
  description,
  accountCode,
  accountName,
  accountType,
  accountClass,
  itemName,
  isLinkedExpense,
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
  const compact = lineEntries.slice(0, 25).map((e) => {
    const netAmt = Math.round((Number(e?.netAmount) || 0) * 100) / 100;
    const isRech = Boolean(e?.isRecharged);
    if (isRech && (allowNegative ? netAmt !== 0 : netAmt > 0)) {
      rechargedSum += netAmt;
    }
    const row = {
      d: String(e?.description || "").trim().slice(0, 120),
      a: netAmt,
      ac: String(e?.accountCode || "").trim().slice(0, 30),
      an: String(e?.accountName || "").trim().slice(0, 60),
      r: isRech ? 1 : 0,
    };
    if (e?.reason) row.rr = String(e.reason);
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
  while (true) {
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
  }
  return all;
}

function readTkiOrOverrideAccountingOrgId_(tki, keyInfoOverride, tool) {
  if (Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0) {
    const cellCoord = tool === "quickbooks" ? "X3" : "X2";
    return String(readKeyInfoCellRaw(keyInfoOverride, cellCoord, "")).trim();
  }
  const extra = tki?.key_info_extra && typeof tki.key_info_extra === "object" ? tki.key_info_extra : {};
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
    // Skip LineBreakdown (idx 18) and CreditNoteMeta (idx 19) JSON metadata columns from AutoLog noise
    if (c === 18 || c === 19) continue;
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

function compareInvoiceRowsEqual_(oldRowRead, newRowRaw) {
  const changes = getInvoiceFieldChanges_(oldRowRead, newRowRaw, INVOICE_LOG_HEADERS_MAP, "Europe/London");
  const oldBk = String(oldRowRead?.[18] || "").replace(/^'/, "").trim();
  const newBk = String(newRowRaw?.[18] || "").replace(/^'/, "").trim();
  const oldMeta = String(oldRowRead?.[19] || "").replace(/^'/, "").trim();
  const newMeta = String(newRowRaw?.[19] || "").replace(/^'/, "").trim();
  return changes.length === 0 && oldBk === newBk && oldMeta === newMeta;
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
  const baseUrl = "https://api.xero.com/api.xro/2.0/Invoices?where=Type%3d%3d%22ACCREC%22&order=Date%20DESC";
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
      const last = pageInvoices[pageInvoices.length - 1];
      const lastInvDate = new Date(last.DateString || last.Date);
      if (lastInvDate < cutoffDate || pageInvoices.length < 100) keepFetching = false;
      else page++;
    } else {
      keepFetching = false;
    }
    if (keepFetching && page > 200) {
      throw new Error("Xero invoice pagination exceeded 200-page safety limit; aborting sync to prevent partial truncation.");
    }
  }

  const invoices = allInvoices.filter((inv) => {
    const invDate = new Date(inv.DateString || inv.Date);
    return !(invDate < cutoffDate);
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

  const buildXeroLineEntries = (inv, eff, sign = 1) => {
    if (!Array.isArray(inv.LineItems) || inv.LineItems.length === 0) return [];
    const type = String(inv.LineAmountTypes || "Exclusive").toUpperCase();
    return inv.LineItems.map((line) => {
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
      return {
        description: line.Description || "",
        netAmount: lineSubTotal * sign,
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
      const isPaid = inv.Status === "PAID";
      const parentRef = inv.Reference || "";
      const eff = getEffectiveValues(inv);
      const lineEntries = buildXeroLineEntries(inv, eff, 1);
      const rawAmountDue =
        inv.AmountDue !== undefined && inv.AmountDue !== null && inv.AmountDue !== ""
          ? Math.max(0, parseFloat(inv.AmountDue) || 0)
          : Math.max(0, Math.round((eff.total - (parseFloat(inv.AmountPaid) || 0)) * 100) / 100);
      const settledTotal = isPaid ? eff.total : Math.max(0, Math.round((eff.total - rawAmountDue) * 100) / 100);
      const currentBalance = isPaid ? 0 : rawAmountDue;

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
          ]);
        });
      }
    }
  } else {
    for (const invoice of invoices) {
      const eff = getEffectiveValues(invoice);
      const lineSummary = summarizeInvoiceLineBreakdown_(buildXeroLineEntries(invoice, eff, 1));
      const newBalance =
        invoice.AmountDue !== undefined && invoice.AmountDue !== null && invoice.AmountDue !== ""
          ? Math.max(0, parseFloat(invoice.AmountDue) || 0)
          : Math.max(0, Math.round((eff.total - (parseFloat(invoice.AmountPaid) || 0)) * 100) / 100);
      const cashPaid = Math.max(0, Math.round((eff.total - newBalance) * 100) / 100);
      const invoicePaidDate = getLatestInvoicePaymentDate_(invoice);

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
    const lineEntries = buildXeroLineEntries(cn, { ratio: 1 }, -1);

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

async function fetchQuickBooksPaymentDates_({ paymentIds, accessToken, realmId, fetchImpl, sleepImpl }) {
  const dateMap = new Map();
  const uniqueIds = Array.from(new Set(paymentIds || []));
  if (uniqueIds.length === 0) return dateMap;
  const safeRealmId = assertValidQBRealmId(realmId);
  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const baseUrl = "https://quickbooks.api.intuit.com";
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };

  for (let i = 0; i < uniqueIds.length; i += 30) {
    const batch = uniqueIds.slice(i, i + 30);
    const idList = batch.map((id) => `'${String(id).replace(/[^0-9a-zA-Z_-]/g, "")}'`).join(",");
    const query = encodeURIComponent(`SELECT Id, TxnDate FROM Payment WHERE Id IN (${idList})`);
    const res = await fetchQuickBooksWithRetry_(
      `${baseUrl}/v3/company/${safeRealmId}/query?query=${query}`,
      { headers, fetchImpl, sleepImpl: sleeper },
      { label: "QB Invoices Query", fetchImpl, sleepImpl: sleeper }
    );
    if (res.ok) {
      const payments = res.json?.QueryResponse?.Payment || [];
      for (const p of payments) {
        if (p?.Id && p?.TxnDate) dateMap.set(p.Id, p.TxnDate);
      }
    }
    if (i + 30 < uniqueIds.length) await sleeper(100);
  }
  return dateMap;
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

  let allInvoices = [];
  let startPosition = 1;
  const pageSize = 500;
  while (true) {
    const query = encodeURIComponent(
      `SELECT * FROM Invoice WHERE TxnDate >= '${dateStr}' STARTPOSITION ${startPosition} MAXRESULTS ${pageSize}`
    );
    const res = await fetchQuickBooksWithRetry_(
      `${baseUrl}/v3/company/${safeRealmId}/query?query=${query}`,
      { headers, fetchImpl, sleepImpl: sleeper },
      { label: "QB Invoices Query", fetchImpl, sleepImpl: sleeper }
    );
    if (!res.ok) {
      throw new Error(`API request failed: ${res.text || res.status}`);
    }
    const invoicesOnPage = res.json?.QueryResponse?.Invoice;
    if (Array.isArray(invoicesOnPage) && invoicesOnPage.length > 0) {
      allInvoices = allInvoices.concat(invoicesOnPage);
      startPosition += invoicesOnPage.length;
      if (invoicesOnPage.length < pageSize) break;
    } else {
      break;
    }
    await sleeper(200);
  }

  let allCreditMemos = [];
  let cmStartPosition = 1;
  while (true) {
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
      allCreditMemos = allCreditMemos.concat(cmsOnPage);
      cmStartPosition += cmsOnPage.length;
      if (cmsOnPage.length < pageSize) break;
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

  const paymentDateMap = await fetchQuickBooksPaymentDates_({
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
  try {
    const acctRes = await fetchQuickBooksWithRetry_(
      `${baseUrl}/v3/company/${safeRealmId}/query?query=${encodeURIComponent("SELECT * FROM Account MAXRESULTS 1000")}`,
      { headers },
      { label: "QB Accounts", fetchImpl }
    );
    if (acctRes.ok) {
      for (const a of acctRes.json?.QueryResponse?.Account || []) {
        if (a?.Id) qbAccountMap[String(a.Id)] = a;
      }
    }
  } catch {
    // Non-fatal
  }
  try {
    const itemRes = await fetchQuickBooksWithRetry_(
      `${baseUrl}/v3/company/${safeRealmId}/query?query=${encodeURIComponent("SELECT * FROM Item MAXRESULTS 1000")}`,
      { headers },
      { label: "QB Items", fetchImpl }
    );
    if (itemRes.ok) {
      for (const it of itemRes.json?.QueryResponse?.Item || []) {
        if (it?.Id) qbItemMap[String(it.Id)] = it;
      }
    }
  } catch {
    // Non-fatal
  }

  const buildQBLineEntry = (line, ratioVal, sign = 1) => {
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
    return {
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
        if (txn.TxnType === "Payment" && paymentDateMap.has(txn.TxnId)) {
          const pDate = paymentDateMap.get(txn.TxnId);
          if (pDate > latestDate) latestDate = pDate;
        } else if (txn.TxnType === "CreditMemo" && creditMemoDateById.has(String(txn.TxnId))) {
          const cmDate = creditMemoDateById.get(String(txn.TxnId));
          if (cmDate && cmDate > latestDate) latestDate = cmDate;
        }
      }
      fullyPaidDate = latestDate;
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
          const lineSummary = summarizeInvoiceLineBreakdown_([buildQBLineEntry(line, ratio, 1)]);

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
          ]);
        });
      }
    } else {
      const rawBal = Math.max(0, parseFloat(inv.Balance) || 0);
      const wholeCashPaid = effectiveTotal - rawBal;
      const validWholeLines = Array.isArray(inv.Line)
        ? inv.Line.filter((l) => l.DetailType === "SalesItemLineDetail")
        : [];
      const wholeSummary = summarizeInvoiceLineBreakdown_(validWholeLines.map((l) => buildQBLineEntry(l, ratio, 1)));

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
        if (txn?.TxnType === "Payment" && paymentDateMap.has(txn.TxnId)) {
          const pDate = paymentDateMap.get(txn.TxnId);
          if (pDate > latestDate) latestDate = pDate;
        }
      }
      cmSettledDate = latestDate;
    }
    if (!cmSettledDate && cmStatus === "PAID") cmSettledDate = cm.TxnDate || "";

    const cmAlloc = allocatedInvByCmId.get(String(cm.Id || "")) || { invNos: [], invIds: [] };
    const cmMetaJson = JSON.stringify({
      isCreditNote: true,
      allocatedInvoiceNumbers: cmAlloc.invNos,
      allocatedInvoiceIds: cmAlloc.invIds,
      allocationDates: cm.TxnDate ? [cm.TxnDate] : [],
      hasCashRefund: Boolean(Array.isArray(cm.LinkedTxn) && cm.LinkedTxn.some((t) => t?.TxnType === "Payment")),
      refundPaymentDates: cmSettledDate ? [cmSettledDate] : [],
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
        const lineSummary = summarizeInvoiceLineBreakdown_([buildQBLineEntry(line, 1, -1)], { allowNegative: true });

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
        ]);
      });
    } else {
      const wholeSummary = summarizeInvoiceLineBreakdown_(
        validCmLines.map((l) => buildQBLineEntry(l, 1, -1)),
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
  const importMode = String(modeVal).trim().toLowerCase() === "lines" ? "Lines" : "Whole";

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

  if (!auth.tenantOrRealmId) {
    return {
      success: false,
      newInvoices: [],
      updatedInvoices: [],
      dataChanged: false,
      lastError: `Missing ${tool === "quickbooks" ? "QuickBooks Realm ID" : "Xero Tenant ID"}.`,
    };
  }

  if (auth.shouldHealOrgId && persistToDb && ctx?.clientId) {
    await persistMasterAccountingOrgIdDirect(
      ctx,
      tool === "quickbooks" ? { qbRealmId: auth.tenantOrRealmId } : { xeroTenantId: auth.tenantOrRealmId }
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
    while (out.length < 20) out.push("");
    if (!String(out[17] || "").trim() || !String(out[18] || "").trim()) {
      out[17] = "RechargedAmount";
      out[18] = "LineBreakdown";
    }
    if (!String(out[19] || "").trim()) {
      out[19] = "CreditNoteMeta";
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
      if (invoices.length < 100 || page >= 200) keepFetching = false;
      else page++;
    } else {
      keepFetching = false;
    }
  }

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
      if (bankTxns.length < 100 || page >= 200) keepFetching = false;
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

              const rowArr = [
                mjDateStr,
                desc,
                net,
                vat,
                gross,
                "Manual Journal",
                `${line.AccountCode} - ${accName}`,
                mj.Status || "POSTED",
                mj.ManualJournalID,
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
        if (journals.length < 100 || page >= 200) keepFetching = false;
        else page++;
      } else {
        keepFetching = false;
      }
    } else if (statusCode === 401 || statusCode === 403) {
      keepFetching = false;
    } else {
      throw new Error(`Xero ManualJournals API Error (HTTP ${statusCode}) on page ${page}: ${jnlResp.text?.slice(0, 300) || ""}`);
    }
  }

  return makeIdsUnique_(allRows, rowMetaWeakMap, metaByExternalId);
}

async function fetchQBBillPaymentDates_({ paymentIds, accessToken, realmId, fetchImpl, sleepImpl }) {
  const dateMap = new Map();
  const safeRealmId = assertValidQBRealmId(realmId);
  const uniqueIds = Array.from(new Set(paymentIds || []));
  if (uniqueIds.length === 0) return dateMap;
  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const baseUrl = "https://quickbooks.api.intuit.com";
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };

  for (let i = 0; i < uniqueIds.length; i += 30) {
    const batch = uniqueIds.slice(i, i + 30);
    const idList = batch.map((id) => `'${String(id).replace(/[^0-9a-zA-Z_-]/g, "")}'`).join(",");
    const query = encodeURIComponent(`SELECT Id, TxnDate FROM BillPayment WHERE Id IN (${idList})`);
    const res = await fetchQuickBooksWithRetry_(
      `${baseUrl}/v3/company/${safeRealmId}/query?query=${query}`,
      { headers, fetchImpl, sleepImpl: sleeper },
      { label: "QB Invoices Query", fetchImpl, sleepImpl: sleeper }
    );
    if (res.ok) {
      for (const p of res.json?.QueryResponse?.BillPayment || []) {
        if (p?.Id && p?.TxnDate) dateMap.set(p.Id, p.TxnDate);
      }
    }
    if (i + 30 < uniqueIds.length) await sleeper(50);
  }
  return dateMap;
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
  const fetchAllExpenses = true;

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
              const pDate = paymentDatesMap.get(txn.TxnId);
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
          const displayAccName = isItemBased ? `[Item] ${acctRef.name}` : acctRef.name;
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
              stableLineId: type === "Journal" ? "" : formatQBStableLineId_(item.Id, line.Id),
              legacyParentIds,
            }),
            datePaid,
            qbCurrencyCode,
            qbCurrencyRate,
            baseDue,
            basePaid,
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
                creditRatio,
              }),
            });
          }
          allRows.push(rowArr);
        }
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
  const fetchedMap = await fetchQBBillPaymentDates_({
    paymentIds,
    accessToken,
    realmId: safeRealmId,
    fetchImpl,
    sleepImpl: sleeper,
  });
  fetchedMap.forEach((v, k) => paymentDatesMap.set(k, v));
  processQBLines(bills, "Bill");

  const purchases = await queryPaginatedQbEntity("Purchase");
  processQBLines(purchases, "Purchase");

  const journals = await queryPaginatedQbEntity("JournalEntry");
  processQBLines(journals, "Journal");

  const deposits = await queryPaginatedQbEntity("Deposit");
  processQBLines(deposits, "Deposit");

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
  if (tool !== "xero" && tool !== "quickbooks") {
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

  if (!auth.tenantOrRealmId) {
    return {
      success: false,
      newExpenses: [],
      updatedExpenses: [],
      allExpenseData: [],
      dataChanged: false,
      lastError: `Missing ${tool === "quickbooks" ? "QuickBooks Realm ID" : "Xero Tenant ID"}.`,
    };
  }

  if (auth.shouldHealOrgId && persistToDb && ctx?.clientId) {
    await persistMasterAccountingOrgIdDirect(
      ctx,
      tool === "quickbooks" ? { qbRealmId: auth.tenantOrRealmId } : { xeroTenantId: auth.tenantOrRealmId }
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
    if (rawAccount.startsWith("[Item]")) return true;
    const code = rawAccount.split(" - ")[0].trim();
    return targetCodes.includes(code);
  });

  const cutoffDate = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth() - NATIVE_COST_CONFIG.HISTORY_MONTHS,
    1
  );
  const recentData = transactionData.filter((row) => new Date(row[0]) >= cutoffDate);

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

  recentData.sort((a, b) => new Date(b[0]) - new Date(a[0]));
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
export async function fetchNativeAllCostTransactions(ctx, options = {}) {
  const {
    tokenOverride = null,
    fetchImpl = null,
    sleepImpl = null,
    keyInfoOverride = null,
    nowDate = new Date(),
  } = options;

  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;
  const rawToolName = hasExplicitKeyInfo
    ? readKeyInfoCellRaw(keyInfoOverride, "Q4", "")
    : String(tki?.accounting_tool || "").trim();
  const tool = normalizeAccountingToolName_(rawToolName);
  if (tool !== "xero" && tool !== "quickbooks") {
    return { success: false, rows: [], error: `Unsupported accounting tool: ${rawToolName}` };
  }

  let auth;
  try {
    auth = await resolveAccountingAuth_(ctx, { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null }, tool, tokenOverride);
  } catch (err) {
    return {
      success: false,
      rows: [],
      error: err.message || String(err),
      reconnectRequired: Boolean(err.reconnectRequired),
    };
  }

  if (!auth?.tenantOrRealmId) {
    return {
      success: false,
      rows: [],
      error: `Missing ${tool === "quickbooks" ? "Realm ID (KeyInfo!X3)" : "Tenant ID (KeyInfo!X2)"}.`,
    };
  }

  try {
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
    const rows =
      tool === "quickbooks"
        ? await fetchQBCostTransactions_({
          targetCodes: [],
          accessToken: auth.accessToken,
          realmId: auth.tenantOrRealmId,
          cutoffDate: costCutoffDate,
          fetchImpl,
          sleepImpl,
        })
        : await fetchXeroCostTransactions_({
          targetCodes: [],
          accessToken: auth.accessToken,
          tenantId: auth.tenantOrRealmId,
          timeZone: state.timeZone,
          cutoffDate: xeroCostCutoffDate,
          fetchImpl,
          sleepImpl,
        });
    return { success: true, rows: Array.isArray(rows) ? rows : [] };
  } catch (err) {
    return { success: false, rows: [], error: err.message || String(err) };
  }
}

// ============================================================================
// P&L MERGE + FETCH HELPERS (100% VERBATIM 1_Core_and_Xero.gs & 3_QuickBooks)
// ============================================================================

function mergeMonthRowOrder_(masterOrder, monthRowOrder) {
  if (masterOrder.length === 0) return [...monthRowOrder];
  const out = [...masterOrder];
  const masterTitles = new Set(out.map((r) => r.title));
  monthRowOrder.forEach((monthRow, index) => {
    if (!masterTitles.has(monthRow.title)) {
      let predecessorIndex = -1;
      for (let j = index - 1; j >= 0; j--) {
        const predTitle = monthRowOrder[j].title;
        const idx = out.findIndex((r) => r.title === predTitle);
        if (idx !== -1) {
          predecessorIndex = idx;
          break;
        }
      }
      if (predecessorIndex !== -1) {
        out.splice(predecessorIndex + 1, 0, monthRow);
      } else {
        let successorIndex = -1;
        for (let j = index + 1; j < monthRowOrder.length; j++) {
          const succTitle = monthRowOrder[j].title;
          const idx = out.findIndex((r) => r.title === succTitle);
          if (idx !== -1) {
            successorIndex = idx;
            break;
          }
        }
        if (successorIndex !== -1) {
          out.splice(successorIndex, 0, monthRow);
        } else {
          out.push(monthRow);
        }
      }
      masterTitles.add(monthRow.title);
    }
  });
  return out;
}

function getXeroReportStructure_(report) {
  const structure = [];
  if (!report || !Array.isArray(report.Rows)) return structure;
  const processNode = (r) => {
    if (r.RowType === "Section") {
      structure.push({ title: r.Title, type: r.RowType });
      if (Array.isArray(r.Rows)) r.Rows.forEach(processNode);
    } else if (r.RowType === "Row" || r.RowType === "SummaryRow") {
      structure.push({ title: r.Cells?.[0]?.Value, type: r.RowType });
    }
  };
  report.Rows.forEach(processNode);
  return structure;
}

function getQBReportStructure_(report) {
  const structure = [];
  if (!report?.Rows?.Row) return structure;
  const processNode = (r) => {
    if (!r.Header && !r.Summary && !r.ColData) return;
    if (r.type === "Section" && Array.isArray(r.Header?.ColData) && r.Header.ColData.length > 0) {
      structure.push({ title: String(r.Header.ColData[0].value || "").trim(), type: "Section" });
      if (Array.isArray(r.Rows?.Row)) r.Rows.Row.forEach(processNode);
    } else if (Array.isArray(r.Summary?.ColData) && r.Summary.ColData.length > 0) {
      structure.push({ title: String(r.Summary.ColData[0].value || "").trim(), type: "SummaryRow" });
    } else if (Array.isArray(r.ColData) && r.ColData.length > 0) {
      structure.push({ title: String(r.ColData[0].value || "").trim(), type: "Row" });
    }
  };
  report.Rows.Row.forEach(processNode);
  return structure;
}

function buildPLMatrixFromReportData_(reportData, sourceTab = "PLFromApp") {
  const dataToWrite = [reportData.headers];
  for (const rowInfo of reportData.rowOrder) {
    const newRow = [rowInfo.title];
    if (rowInfo.type === "Section") {
      for (let i = 1; i < reportData.headers.length; i++) newRow.push("");
    } else {
      const rowData = reportData.rowMap.get(rowInfo.title) || {};
      for (let i = 1; i < reportData.headers.length; i++) {
        const monthHeader = reportData.headers[i];
        newRow.push(rowData[monthHeader] || "0.00");
      }
    }
    dataToWrite.push(newRow);
  }
  const sanitized = sanitizeSheetMatrix_(dataToWrite);
  return normalizeVirtualMasterGrid(sourceTab, sanitized);
}

async function fetchMonthlyPLReportData_({
  tool,
  accessToken,
  tenantOrRealmId,
  monthStartDates,
  fetchImpl,
  sleepImpl,
}) {
  const reportData = {
    headers: ["Description"],
    rowMap: new Map(),
    rowOrder: [],
  };

  let succeededMonths = 0;
  let lastMonthErr = null;

  for (const fromDate of monthStartDates) {
    const endDate = new Date(fromDate.getFullYear(), fromDate.getMonth() + 1, 0);
    const fromStr = formatDateLocalYmd_(fromDate);
    const toStr = formatDateLocalYmd_(endDate);
    const monthHeader = fromDate.toLocaleString("default", { month: "long", year: "numeric" });

    try {
      if (tool === "quickbooks") {
        const safeRealmId = assertValidQBRealmId(tenantOrRealmId);
        const url = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/reports/ProfitAndLoss?start_date=${fromStr}&end_date=${toStr}`;
        const res = await fetchQuickBooksWithRetry_(
          url,
          {
            headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
          },
          { label: `QB P&L (${monthHeader})`, fetchImpl, sleepImpl }
        );
        if (!res.ok) {
          throw new Error(`QuickBooks ProfitAndLoss report failed for ${monthHeader} (HTTP ${res.status}): ${res.text?.slice(0, 200) || ""}`);
        }
        reportData.headers.splice(1, 0, monthHeader);
        const monthReport = res.json;
        const monthRowOrder = getQBReportStructure_(monthReport);
        reportData.rowOrder = mergeMonthRowOrder_(reportData.rowOrder, monthRowOrder);

        const processQBRow = (row) => {
          if (!row.Header && !row.Summary && !row.ColData) return;
          if (row.type === "Section" && Array.isArray(row.Rows?.Row)) {
            row.Rows.Row.forEach(processQBRow);
          } else if (Array.isArray(row.Summary?.ColData) && row.Summary.ColData.length > 1) {
            const title = String(row.Summary.ColData[0].value || "").trim();
            const value = row.Summary.ColData[1].value || "0.00";
            if (!reportData.rowMap.has(title)) reportData.rowMap.set(title, {});
            reportData.rowMap.get(title)[monthHeader] = value;
          } else if (Array.isArray(row.ColData) && row.ColData.length > 1) {
            const title = String(row.ColData[0].value || "").trim();
            const value = row.ColData[1].value || "0.00";
            if (!reportData.rowMap.has(title)) reportData.rowMap.set(title, {});
            reportData.rowMap.get(title)[monthHeader] = value;
          }
        };
        if (Array.isArray(monthReport?.Rows?.Row)) monthReport.Rows.Row.forEach(processQBRow);
      } else {
        const url = `https://api.xero.com/api.xro/2.0/Reports/ProfitAndLoss?fromDate=${fromStr}&toDate=${toStr}&standardLayout=false`;
        const res = await fetchXeroWithRetry_(
          url,
          {
            headers: {
              Authorization: `Bearer ${accessToken}`,
              "xero-tenant-id": tenantOrRealmId,
              Accept: "application/json",
            },
          },
          { label: `Xero P&L (${monthHeader})`, fetchImpl, sleepImpl }
        );
        if (!res.ok) {
          throw new Error(`Xero ProfitAndLoss report failed for ${monthHeader} (HTTP ${res.status}): ${res.text?.slice(0, 200) || ""}`);
        }
        reportData.headers.splice(1, 0, monthHeader);
        const monthReport = res.json?.Reports?.[0];
        const monthRowOrder = getXeroReportStructure_(monthReport);
        reportData.rowOrder = mergeMonthRowOrder_(reportData.rowOrder, monthRowOrder);

        const processXeroRow = (row) => {
          if (row.RowType === "Section" && Array.isArray(row.Rows)) {
            row.Rows.forEach(processXeroRow);
          } else if ((row.RowType === "Row" || row.RowType === "SummaryRow") && row.Cells?.length > 1) {
            const title = row.Cells[0].Value;
            const value = row.Cells[1].Value;
            if (!reportData.rowMap.has(title)) reportData.rowMap.set(title, {});
            reportData.rowMap.get(title)[monthHeader] = value;
          }
        };
        if (Array.isArray(monthReport?.Rows)) monthReport.Rows.forEach(processXeroRow);
      }
      succeededMonths++;
    } catch (err) {
      lastMonthErr = err instanceof Error ? err : new Error(String(err));
      console.warn(`[NativePL] Month ${monthHeader} fetch failed (continuing remaining months): ${lastMonthErr.message}`);
    }
  }

  if (monthStartDates.length > 0 && succeededMonths === 0) {
    throw lastMonthErr || new Error("All monthly P&L report fetches failed.");
  }

  return reportData;
}

async function persistPlGridToRelationalTable_(ctx, sourceTab, nextGrid) {
  const supabase = getSupabaseAdmin();
  if (!supabase || !ctx?.clientId) return;

  const parsedPl = parsePLTabGrid({
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    sourceTab,
    grid: nextGrid,
  });

  await syncMasterIngestionRowsAdaptive_(supabase, {
    table: "accounting_pl_lines",
    clientId: ctx.clientId,
    rows: parsedPl.rows,
    partitionFilter: { source_tab: sourceTab },
    semanticOnConflict: "client_id,source_tab,source_record_key",
    legacyOnConflict: "client_id,source_tab,sheet_row_num",
    staleKeyFnSemantic: (r) => r.source_record_key,
    staleKeyFnLegacy: (r) => String(r.sheet_row_num),
    selectColsSemantic: "id, source_record_key",
    selectColsLegacy: "id, sheet_row_num",
  });

  if (sourceTab === "PLFromApp") {
    await saveConnectorConfigPatch(ctx, { pl_headers: nextGrid[0] || [] });
  } else if (sourceTab === "Year0PLFromApp") {
    await saveConnectorConfigPatch(ctx, { year0_pl_headers: nextGrid[0] || [] });
  }
  invalidateClientRelationalMasterCache(ctx.clientName);
}

export async function syncTenantPlCategoriesFromDb_(ctx, { headerLabel = "Description", logLabel = "syncTenantPlCategoriesFromDb_" } = {}) {
  if (!ctx?.clientId) return [];
  const supabase = getSupabaseAdmin();
  if (!supabase) return [];

  try {
    const bundle = await preloadClientRelationalMasterBundle(ctx, {
      source: "db",
      tables: ["plLines"],
    });
    const plLines = Array.isArray(bundle?.accountingPlLines) ? bundle.accountingPlLines : [];
    const plCategories = derivePlCategoriesFromLines(plLines, {
      headerLabel: String(headerLabel || "Description").trim() || "Description",
    });
    if (plCategories.length === 0) return [];

    const tki = await loadTenantKeyInfo(ctx.clientId, { bypassCache: true, supabase });
    const existingCats = Array.isArray(tki?.pl_categories) ? tki.pl_categories : [];
    const isSame =
      existingCats.length === plCategories.length &&
      existingCats.every((val, idx) => val === plCategories[idx]);
    if (isSame) return plCategories;

    await upsertTenantKeyInfo(ctx, { pl_categories: plCategories }, { supabase });
    invalidateTenantKeyInfoCache(ctx.clientName, ctx.clientId);
    await import("./clientSettingsService.js")
      .then(({ invalidateClientSettingsOnlyCache }) =>
        invalidateClientSettingsOnlyCache(ctx.clientName, { includeCrmPreview: false })
      )
      .catch(() => { });
    return plCategories;
  } catch (tkiPlErr) {
    console.warn(`[${logLabel}] tenant_key_info pl_categories sync warning:`, tkiPlErr?.message || tkiPlErr);
    return [];
  } finally {
    invalidateClientRelationalMasterCache(ctx.clientName);
  }
}

// ============================================================================
// PUBLIC ENGINE #3: NATIVE ROLLING P&L PULL (`PLFromApp`)
// ============================================================================

export async function pullNativeProfitAndLoss(ctx, options = {}) {
  const {
    tokenOverride = null,
    fetchImpl = null,
    sleepImpl = null,
    persistToDb = true,
    keyInfoOverride = null,
    nowDate = new Date(),
  } = options;

  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;
  const tool = normalizeAccountingToolName_(
    hasExplicitKeyInfo ? readKeyInfoCellRaw(keyInfoOverride, "Q4", "Xero") : String(tki?.accounting_tool || "Xero")
  );

  let auth;
  try {
    auth = await resolveAccountingAuth_(ctx, { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null }, tool, tokenOverride);
  } catch (err) {
    return {
      success: false,
      lastError: err.message || String(err),
      reconnectRequired: Boolean(err.reconnectRequired),
    };
  }

  if (auth.shouldHealOrgId && persistToDb && ctx?.clientId) {
    await persistMasterAccountingOrgIdDirect(
      ctx,
      tool === "quickbooks" ? { qbRealmId: auth.tenantOrRealmId } : { xeroTenantId: auth.tenantOrRealmId }
    ).catch(() => { });
  }

  // Matches 1_Core_and_Xero.gs:1144 & 3_QuickBooks_and_Starters.gs:748 (i = 0..11)
  const monthStartDates = [];
  for (let i = 0; i < 12; i++) {
    monthStartDates.push(new Date(nowDate.getFullYear(), nowDate.getMonth() - i, 1));
  }

  const reportData = await fetchMonthlyPLReportData_({
    tool,
    accessToken: auth.accessToken,
    tenantOrRealmId: auth.tenantOrRealmId,
    monthStartDates,
    fetchImpl,
    sleepImpl,
  });

  if (reportData.rowOrder.length === 0) {
    return {
      success: false,
      tool,
      rowsCount: 0,
      nextGrid: [reportData.headers],
      lastError: "Failed to fetch any P&L report data across 12 months.",
    };
  }

  const nextGrid = buildPLMatrixFromReportData_(reportData, "PLFromApp");

  if (persistToDb) {
    await persistPlGridToRelationalTable_(ctx, "PLFromApp", nextGrid);
    await syncTenantPlCategoriesFromDb_(ctx, {
      headerLabel: reportData.headers?.[0] || "Description",
      logLabel: "pullNativeProfitAndLoss",
    });
    await stampMasterCompTimestamp(ctx, "PLComp", "C1", nowDate);
    if (ctx.masterComputeMode === "native" || ctx.masterComputeMode === "shadow" || ctx.comparisonExecMode === "relational") {
      await computeAndPersistNativeMasterComparisons(ctx, { domains: ["pl"] }).catch(() => { });
    }
  }

  return {
    success: true,
    tool,
    rowsCount: Math.max(0, nextGrid.length - 1),
    headers: nextGrid[0] || [],
    nextGrid,
    lastError: "",
  };
}

// ============================================================================
// PUBLIC ENGINE #4: NATIVE YEAR 0 P&L PULL (`Year0PLFromApp`)
// ============================================================================

export async function pullNativeYear0ProfitAndLoss(ctx, options = {}) {
  const {
    tokenOverride = null,
    fetchImpl = null,
    sleepImpl = null,
    persistToDb = true,
    keyInfoOverride = null,
    periodStartDateOverride = null,
  } = options;

  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;
  const tool = normalizeAccountingToolName_(
    hasExplicitKeyInfo ? readKeyInfoCellRaw(keyInfoOverride, "Q4", "Xero") : String(tki?.accounting_tool || "Xero")
  );

  // Resolve Year 0 start date from override or fy_start_date - 12m
  let periodStartDate = periodStartDateOverride ? parseDateSafe_(periodStartDateOverride) : null;
  if (!periodStartDate) {
    const b2Date = readTkiOrOverrideStartDate_(tki, hasExplicitKeyInfo ? keyInfoOverride : null);
    if (b2Date) {
      periodStartDate = new Date(b2Date.getFullYear() - 1, b2Date.getMonth(), 1);
    }
  }
  if (!periodStartDate) {
    return {
      success: false,
      lastError: "Missing Year 0 start date in Year0Data!AM1 or fy_start_date.",
    };
  }

  let auth;
  try {
    auth = await resolveAccountingAuth_(ctx, { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null }, tool, tokenOverride);
  } catch (err) {
    return {
      success: false,
      lastError: err.message || String(err),
      reconnectRequired: Boolean(err.reconnectRequired),
    };
  }

  const monthStartDates = [];
  for (let i = 0; i < 12; i++) {
    monthStartDates.push(new Date(periodStartDate.getFullYear(), periodStartDate.getMonth() + i, 1));
  }

  const reportData = await fetchMonthlyPLReportData_({
    tool,
    accessToken: auth.accessToken,
    tenantOrRealmId: auth.tenantOrRealmId,
    monthStartDates,
    fetchImpl,
    sleepImpl,
  });

  if (reportData.rowOrder.length === 0) {
    return {
      success: false,
      tool,
      rowsCount: 0,
      lastError: "No Year 0 data found.",
    };
  }

  const nextGrid = buildPLMatrixFromReportData_(reportData, "Year0PLFromApp");

  if (persistToDb) {
    await persistPlGridToRelationalTable_(ctx, "Year0PLFromApp", nextGrid);
    await syncTenantPlCategoriesFromDb_(ctx, {
      headerLabel: reportData.headers?.[0] || "Description",
      logLabel: "pullNativeYear0ProfitAndLoss",
    });
    if (ctx.masterComputeMode === "native" || ctx.masterComputeMode === "shadow" || ctx.comparisonExecMode === "relational") {
      await computeAndPersistNativeMasterComparisons(ctx, { domains: ["pl"] }).catch(() => { });
    }
  }

  return {
    success: true,
    tool,
    rowsCount: Math.max(0, nextGrid.length - 1),
    nextGrid,
    lastError: "",
  };
}

/**
 * Fetches monthly P&L reports for arbitrary closed historical `YYYY-MM` months
 * outside the rolling 12-month `PLFromApp` window and stores them in `system_config`
 * under `cross_check_pl_archive:<clientId>` without altering `PLFromApp`.
 */
export async function pullHistoricalMonthsProfitAndLossArchive(
  ctx,
  targetYms = [],
  options = {}
) {
  const {
    tokenOverride = null,
    fetchImpl = null,
    sleepImpl = null,
    persistToDb = true,
    keyInfoOverride = null,
  } = options;

  const cleanSet = new Set();
  for (const rawYm of Array.isArray(targetYms) ? targetYms : []) {
    const s = String(rawYm || "").trim();
    if (/^\d{4}-\d{2}$/.test(s)) cleanSet.add(s);
  }
  const boundedYms = Array.from(cleanSet).sort().slice(-24);
  if (boundedYms.length === 0) {
    return {
      success: true,
      fetchedMonths: [],
      rowsCount: 0,
      headers: ["Description"],
      rows: [],
      lastError: "",
    };
  }

  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;
  const tool = normalizeAccountingToolName_(
    hasExplicitKeyInfo ? readKeyInfoCellRaw(keyInfoOverride, "Q4", "Xero") : String(tki?.accounting_tool || "Xero")
  );

  let auth;
  try {
    auth = await resolveAccountingAuth_(
      ctx,
      { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null },
      tool,
      tokenOverride
    );
  } catch (err) {
    return {
      success: false,
      fetchedMonths: [],
      rowsCount: 0,
      headers: ["Description"],
      rows: [],
      lastError: err.message || String(err),
      reconnectRequired: Boolean(err.reconnectRequired),
    };
  }

  if (!auth?.tenantOrRealmId) {
    return {
      success: false,
      fetchedMonths: [],
      rowsCount: 0,
      headers: ["Description"],
      rows: [],
      lastError: `Missing ${tool === "quickbooks" ? "QuickBooks Realm ID" : "Xero Tenant ID"}.`,
    };
  }

  // Build descending order because fetchMonthlyPLReportData_ splices headers at index 1
  const monthStartDates = [];
  for (let i = boundedYms.length - 1; i >= 0; i--) {
    const [yrStr, moStr] = boundedYms[i].split("-");
    monthStartDates.push(new Date(Number(yrStr), Number(moStr) - 1, 1));
  }

  const reportData = await fetchMonthlyPLReportData_({
    tool,
    accessToken: auth.accessToken,
    tenantOrRealmId: auth.tenantOrRealmId,
    monthStartDates,
    fetchImpl,
    sleepImpl,
  });

  if (reportData.rowOrder.length === 0) {
    return {
      success: false,
      tool,
      fetchedMonths: [],
      rowsCount: 0,
      headers: reportData.headers || ["Description"],
      rows: [],
      lastError: "Failed to fetch historical P&L report data.",
    };
  }

  const nextGrid = buildPLMatrixFromReportData_(reportData, "CrossCheckPLArchive");
  const parsed = parsePLTabGrid({
    clientId: ctx?.clientId || "",
    clientName: ctx?.clientName || "",
    sourceTab: "CrossCheckPLArchive",
    grid: nextGrid,
  });

  const archiveRows = parsed.rows.map((r) => ({
    source_tab: "CrossCheckPLArchive",
    sheet_row_num: r.sheet_row_num,
    row_kind: r.row_kind,
    section: r.section,
    account_name: r.account_name,
    monthly_amounts: r.monthly_amounts,
  }));

  if (persistToDb && ctx?.clientId) {
    const supabase = getSupabaseAdmin();
    if (supabase) {
      const normalizedKey = String(ctx.clientId)
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "_");
      const cfgKey = `cross_check_pl_archive:${normalizedKey}`;
      const nowIso = new Date().toISOString();
      const { error: upsertErr } = await supabase
        .from("system_config")
        .upsert(
          {
            key: cfgKey,
            value: JSON.stringify({
              headers: nextGrid[0] || [],
              rows: archiveRows,
              pulledAt: nowIso,
            }),
            updated_at: nowIso,
          },
          { onConflict: "key" }
        );
      if (upsertErr) {
        throw new Error(`cross_check_pl_archive upsert failed: ${upsertErr.message}`);
      }
    }
  }

  return {
    success: true,
    tool,
    fetchedMonths: boundedYms,
    rowsCount: archiveRows.length,
    headers: nextGrid[0] || [],
    rows: archiveRows,
    lastError: "",
  };
}

// ============================================================================
// PUBLIC ENGINE #5: SINGLE-MONTH P&L REPORT + PATCH (`7_Cost_Sync.gs:5826-6010`)
// ============================================================================

export async function fetchNativeSingleMonthPLReport(ctx, fromDateStr, toDateStr, options = {}) {
  const keyInfoOverride = options.keyInfoOverride || null;
  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;
  const tool = normalizeAccountingToolName_(
    hasExplicitKeyInfo ? readKeyInfoCellRaw(keyInfoOverride, "Q4", "Xero") : String(tki?.accounting_tool || "Xero")
  );
  const auth = await resolveAccountingAuth_(
    ctx,
    { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null },
    tool,
    options.tokenOverride || null
  );

  const plMap = new Map();
  const summaryTotals = new Map();
  let depreciationVal = 0;

  if (tool === "xero") {
    const url = `https://api.xero.com/api.xro/2.0/Reports/ProfitAndLoss?fromDate=${fromDateStr}&toDate=${toDateStr}&standardLayout=false`;
    const res = await fetchXeroWithRetry_(
      url,
      {
        headers: {
          Authorization: `Bearer ${auth.accessToken}`,
          "xero-tenant-id": auth.tenantOrRealmId,
          Accept: "application/json",
        },
      },
      { label: `Xero Single P&L (${fromDateStr})`, fetchImpl: options.fetchImpl, sleepImpl: options.sleepImpl }
    );
    if (!res.ok) return null;
    const report = res.json?.Reports?.[0];
    if (!report || !Array.isArray(report.Rows)) return null;

    const processXeroRow = (r) => {
      if (r.RowType === "Section" && Array.isArray(r.Rows)) {
        r.Rows.forEach(processXeroRow);
      } else if ((r.RowType === "Row" || r.RowType === "SummaryRow") && r.Cells?.length > 1) {
        const rawTitle = String(r.Cells[0]?.Value || "").trim();
        const rawVal = r.Cells[1]?.Value;
        if (!rawTitle) return;
        const numVal = parseFloat(String(rawVal || "0").replace(/[£$€,\s]/g, "")) || 0;
        const norm = rawTitle.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
        if (norm.includes("depreciation")) depreciationVal = numVal;
        if (r.RowType === "Row") plMap.set(norm, { originalTitle: rawTitle, amount: numVal });
        else if (r.RowType === "SummaryRow") summaryTotals.set(norm, { originalTitle: rawTitle, amount: numVal });
      }
    };
    report.Rows.forEach(processXeroRow);
  } else if (tool === "quickbooks") {
    const safeRealmId = assertValidQBRealmId(auth.tenantOrRealmId);
    const url = `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/reports/ProfitAndLoss?start_date=${fromDateStr}&end_date=${toDateStr}`;
    const res = await fetchQuickBooksWithRetry_(
      url,
      {
        headers: { Authorization: `Bearer ${auth.accessToken}`, Accept: "application/json" },
      },
      { label: `QB Single P&L (${fromDateStr})`, fetchImpl: options.fetchImpl, sleepImpl: options.sleepImpl }
    );
    if (!res.ok) return null;
    const processQBRow = (r) => {
      if (r.type === "Section" && Array.isArray(r.Rows?.Row)) r.Rows.Row.forEach(processQBRow);
      const isColRow = Array.isArray(r.ColData) && r.ColData.length > 1;
      const isSummaryRow = !isColRow && Array.isArray(r.Summary?.ColData) && r.Summary.ColData.length > 1;
      const colData = isColRow ? r.ColData : isSummaryRow ? r.Summary.ColData : null;
      if (colData) {
        const rawTitle = String(colData[0]?.value || "").trim();
        const rawVal = colData[1]?.value;
        if (!rawTitle) return;
        const numVal = parseFloat(String(rawVal || "0").replace(/[£$€,\s]/g, "")) || 0;
        const norm = rawTitle.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
        if (norm.includes("depreciation")) depreciationVal = numVal;
        plMap.set(norm, { originalTitle: rawTitle, amount: numVal });
        if (isSummaryRow) {
          summaryTotals.set(norm, { originalTitle: rawTitle, amount: numVal });
        }
      }
    };
    if (Array.isArray(res.json?.Rows?.Row)) res.json.Rows.Row.forEach(processQBRow);
  }

  return { categories: plMap, summaryTotals, depreciation: depreciationVal };
}

export async function updateNativeSingleMonthPL(ctx, targetYear, targetMonth, freshPl, options = {}) {
  if (!freshPl || !freshPl.categories) return { success: false };

  let existingGrid = null;
  let plLoadErr = null;
  let missingHeadersColsCount = 0;
  if (ctx?.connectorPullMode === "native") {
    try {
      const bundle = await preloadClientRelationalMasterBundle(ctx, {
        source: "db",
        tables: ["plLines"],
      });
      if (bundle) {
        const plRows = (bundle.accountingPlLines || []).filter(
          (r) => String(r.source_tab || "PLFromApp") === "PLFromApp"
        );
        let hdrs =
          Array.isArray(bundle.config?.pl_headers) && bundle.config.pl_headers.length > 0
            ? bundle.config.pl_headers
            : [];
        const maxExistingCols = plRows.reduce((maxC, r) => {
          const arrLen = Array.isArray(r?.monthly_amounts)
            ? r.monthly_amounts.length
            : Array.isArray(r?.raw_row)
              ? Math.max(0, r.raw_row.length - 1)
              : 0;
          return Math.max(maxC, arrLen);
        }, 0);
        if (hdrs.length === 0 && plRows.length > 0) {
          const sampleAmounts = plRows.find(
            (r) => r?.monthly_amounts && typeof r.monthly_amounts === "object" && !Array.isArray(r.monthly_amounts)
          )?.monthly_amounts;
          const monthKeys = sampleAmounts ? Object.keys(sampleAmounts) : [];
          hdrs = monthKeys.length > 0 ? ["Description", ...monthKeys] : ["Description"];
        } else if (hdrs.length === 0) {
          hdrs = ["Description"];
        }
        if (hdrs.length <= 1 && maxExistingCols > 0) {
          missingHeadersColsCount = maxExistingCols;
        }
        existingGrid = projectPLLinesToGrid({ headers: hdrs, records: plRows, sourceTab: "PLFromApp" });
      }
    } catch (err) {
      plLoadErr = err?.message || String(err);
    }
  }
  if (missingHeadersColsCount > 0) {
    const errMsg = `PLFromApp headers missing while ${missingHeadersColsCount} monthly_amounts columns exist; aborting single-month P&L update to prevent overwriting column 0.`;
    import("./systemHealthWatchdog.js")
      .then(({ recordCircuitBreakerTripTelemetry }) =>
        recordCircuitBreakerTripTelemetry({
          clientName: ctx?.clientName || "",
          subsystem: "accounting_pl",
          tabName: "PLFromApp",
          reason: errMsg,
        })
      )
      .catch(() => {});
    return {
      success: false,
      aborted: true,
      updatedRows: 0,
      lastError: errMsg,
    };
  }
  if ((!existingGrid || existingGrid.length === 0) && plLoadErr) {
    const errMsg = `Failed loading existing PLFromApp before single-month P&L update (${plLoadErr}); aborting to prevent wiping P&L history.`;
    import("./systemHealthWatchdog.js")
      .then(({ recordCircuitBreakerTripTelemetry }) =>
        recordCircuitBreakerTripTelemetry({
          clientName: ctx?.clientName || "",
          subsystem: "accounting_pl",
          tabName: "PLFromApp",
          reason: errMsg,
        })
      )
      .catch(() => {});
    throw new Error(errMsg);
  }
  if (!existingGrid || existingGrid.length <= 1) {
    return {
      success: false,
      aborted: true,
      updatedRows: 0,
      lastError: "PLFromApp is empty; aborting single-month P&L update.",
    };
  }

  const PL_HEADER_MONTH_MAP = {
    jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
    jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
  };
  const parsePlHeaderDate_ = (hdrVal) => {
    if (!hdrVal) return null;
    if (typeof hdrVal === "number" && hdrVal > 20000 && hdrVal < 100000) {
      const ymd = serialToYmdObj(hdrVal);
      if (ymd?.year && ymd?.month1) return { year: ymd.year, month0: ymd.month1 - 1 };
    }
    if (typeof hdrVal === "string" && /^\d{5}(?:\.\d+)?$/.test(hdrVal.trim())) {
      const ser = parseFloat(hdrVal.trim());
      if (ser > 20000 && ser < 100000) {
        const ymd = serialToYmdObj(ser);
        if (ymd?.year && ymd?.month1) return { year: ymd.year, month0: ymd.month1 - 1 };
      }
    }
    const isoMatch = String(hdrVal).trim().match(/^(\d{4})[-/](\d{1,2})(?:[-/]\d{1,2})?/);
    if (isoMatch) {
      const yr = parseInt(isoMatch[1], 10);
      const mo = parseInt(isoMatch[2], 10);
      if (yr > 1900 && mo >= 1 && mo <= 12) return { year: yr, month0: mo - 1 };
    }
    const mMatch = String(hdrVal).match(/([a-zA-Z]{3,})\s*[\-\s]?\s*(\d{2,4})/);
    if (mMatch) {
      const mIdx = PL_HEADER_MONTH_MAP[mMatch[1].toLowerCase().slice(0, 3)];
      let yr = parseInt(mMatch[2], 10);
      if (yr < 100) yr += 2000;
      if (mIdx !== undefined && !Number.isNaN(yr)) return { year: yr, month0: mIdx };
    }
    const fallback = parseDateSafe_(hdrVal);
    return fallback ? { year: fallback.getUTCFullYear(), month0: fallback.getUTCMonth() } : null;
  };

  const nextGrid = existingGrid.map((r) => [...(r || [])]);
  const headers = nextGrid[0] || ["Description"];
  const existingHeaderCount = headers.length;
  let targetCol0 = -1;
  for (let c = 1; c < headers.length; c++) {
    const hd = parsePlHeaderDate_(headers[c]);
    if (hd && hd.year === targetYear && hd.month0 === targetMonth) {
      targetCol0 = c;
      break;
    }
  }
  if (targetCol0 === -1) {
    targetCol0 = headers.length;
    const monthDate = new Date(Date.UTC(targetYear, targetMonth, 1));
    headers.push(monthDate.toLocaleString("default", { month: "long", year: "numeric", timeZone: "UTC" }));
    nextGrid[0] = headers;
  } else if (targetCol0 < existingHeaderCount) {
    const matchedHd = parsePlHeaderDate_(headers[targetCol0]);
    if (!matchedHd || matchedHd.year !== targetYear || matchedHd.month0 !== targetMonth) {
      return {
        success: false,
        aborted: true,
        updatedRows: 0,
        lastError: `Target column mismatch (${headers[targetCol0]}); aborting single-month P&L update.`,
      };
    }
  }

  const PL_SECTION_HEADER_TITLES = new Set([
    "description",
    "income",
    "cost of sales",
    "less cost of sales",
    "operating expenses",
    "less operating expenses",
    "expenses",
    "payroll expenses",
    "other income",
    "other expenses",
    "less other expenses",
    "taxation",
    "other comprehensive income",
  ]);
  const PL_SUMMARY_ROW_TITLES = new Set([
    "gross profit",
    "operating profit",
    "net profit",
    "net operating income",
    "net other income",
    "net income",
    "profit before taxation",
    "profit after taxation",
    "total comprehensive income",
  ]);
  const isPlSummaryTitle = (norm) =>
    Boolean(norm) && (norm.startsWith("total ") || PL_SUMMARY_ROW_TITLES.has(norm));

  const existingRowMap = new Map();
  for (let r = 1; r < nextGrid.length; r++) {
    const rawTitle = String(nextGrid[r]?.[0] || "").trim();
    if (!rawTitle) continue;
    const norm = rawTitle.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
    if (!existingRowMap.has(norm)) existingRowMap.set(norm, r);
  }

  // Zero out existing P&L account rows omitted by the single-month report (Xero/QB drop £0.00 accounts).
  // Fail closed when `freshPl.categories` is empty so a malformed/empty payload never wipes a month.
  if (freshPl.categories instanceof Map && freshPl.categories.size > 0) {
    const hasSummaryTotals = freshPl.summaryTotals instanceof Map && freshPl.summaryTotals.size > 0;
    for (let r = 1; r < nextGrid.length; r++) {
      const rawTitle = String(nextGrid[r]?.[0] || "").trim();
      if (!rawTitle) continue;
      const norm = rawTitle.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
      if (!norm) continue;

      const hasAnyNumericCell = nextGrid[r].slice(1).some((v) => {
        if (v === "" || v === null || v === undefined) return false;
        const n = Number(String(v).replace(/[£$€,\s]/g, ""));
        return Number.isFinite(n);
      });
      if (!hasAnyNumericCell || PL_SECTION_HEADER_TITLES.has(norm)) continue;

      if (isPlSummaryTitle(norm)) {
        if (
          hasSummaryTotals &&
          !freshPl.categories.has(norm) &&
          !freshPl.summaryTotals.has(norm)
        ) {
          while (nextGrid[r].length <= targetCol0) nextGrid[r].push("");
          nextGrid[r][targetCol0] = 0;
        }
        continue;
      }

      if (freshPl.categories.has(norm)) continue;
      if (norm.includes("depreciation") && freshPl.depreciation > 0) continue;

      while (nextGrid[r].length <= targetCol0) nextGrid[r].push("");
      nextGrid[r][targetCol0] = 0;
    }
  }

  freshPl.categories.forEach((item, norm) => {
    let r0 = existingRowMap.get(norm);
    if (r0 === undefined) {
      r0 = nextGrid.length;
      nextGrid.push([sanitizeSheetCell_(item.originalTitle)]);
      existingRowMap.set(norm, r0);
    }
    while (nextGrid[r0].length <= targetCol0) nextGrid[r0].push("");
    nextGrid[r0][targetCol0] = item.amount;
  });

  if (freshPl.summaryTotals instanceof Map) {
    freshPl.summaryTotals.forEach((item, norm) => {
      const r0 = existingRowMap.get(norm);
      if (r0 !== undefined) {
        while (nextGrid[r0].length <= targetCol0) nextGrid[r0].push("");
        nextGrid[r0][targetCol0] = item.amount;
      }
    });
  }

  if (freshPl.depreciation > 0) {
    for (const [norm, r0] of existingRowMap.entries()) {
      if (norm.includes("depreciation")) {
        while (nextGrid[r0].length <= targetCol0) nextGrid[r0].push("");
        nextGrid[r0][targetCol0] = freshPl.depreciation;
        break;
      }
    }
  }

  if (nextGrid.length < existingGrid.length) {
    const errMsg = `Single-month P&L update shrank PLFromApp rows (${nextGrid.length} < ${existingGrid.length}); aborting persist.`;
    import("./systemHealthWatchdog.js")
      .then(({ recordCircuitBreakerTripTelemetry }) =>
        recordCircuitBreakerTripTelemetry({
          clientName: ctx?.clientName || "",
          subsystem: "accounting_pl",
          tabName: "PLFromApp",
          reason: errMsg,
        })
      )
      .catch(() => {});
    throw new Error(errMsg);
  }

  if (options.persistToDb !== false) {
    await persistPlGridToRelationalTable_(ctx, "PLFromApp", nextGrid);
    await syncTenantPlCategoriesFromDb_(ctx, {
      headerLabel: headers?.[0] || "Description",
      logLabel: "updateNativeSingleMonthPL",
    });
    if (ctx.masterComputeMode === "native" || ctx.masterComputeMode === "shadow" || ctx.comparisonExecMode === "relational") {
      await computeAndPersistNativeMasterComparisons(ctx, { domains: ["pl"] }).catch(() => { });
    }
  }

  return { success: true, targetColIdx: targetCol0 + 1, nextGrid };
}

// ============================================================================
// PUBLIC ENGINE #6: CHART OF ACCOUNTS REFRESH (`7_Cost_Sync.gs:113-149`)
// ============================================================================

export async function refreshNativeChartOfAccountsDirect(ctx, options = {}) {
  const {
    tokenOverride = null,
    fetchImpl = null,
    sleepImpl = null,
    persistToDb = true,
    keyInfoOverride = null,
  } = options;

  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;
  const rawToolName = hasExplicitKeyInfo
    ? readKeyInfoCellRaw(keyInfoOverride, "Q4", "")
    : String(tki?.accounting_tool || "").trim();
  const tool = normalizeAccountingToolName_(rawToolName);

  if (tool !== "xero" && tool !== "quickbooks") {
    return {
      success: false,
      categories: [],
      lastError: `Accounting Tool (Q4) is set to "${rawToolName}". Please select Xero or QuickBooks.`,
    };
  }

  const auth = await resolveAccountingAuth_(
    ctx,
    { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null },
    tool,
    tokenOverride
  );
  if (!auth.tenantOrRealmId) {
    return {
      success: false,
      categories: [],
      lastError: `Missing ${tool === "quickbooks" ? "QuickBooks Realm ID" : "Xero Tenant ID"}.`,
    };
  }

  if (auth.shouldHealOrgId && persistToDb && ctx?.clientId) {
    await persistMasterAccountingOrgIdDirect(
      ctx,
      tool === "quickbooks" ? { qbRealmId: auth.tenantOrRealmId } : { xeroTenantId: auth.tenantOrRealmId }
    ).catch(() => { });
  }

  const accounts =
    tool === "quickbooks"
      ? await fetchQBExpenseAccountsList_({
        accessToken: auth.accessToken,
        realmId: auth.tenantOrRealmId,
        fetchImpl,
      })
      : await fetchXeroExpenseAccountsList_({
        accessToken: auth.accessToken,
        tenantId: auth.tenantOrRealmId,
        fetchImpl,
        sleepImpl,
      });

  if (!accounts.length) {
    throw new Error("No expense accounts found.");
  }

  // Matches 7_Cost_Sync.gs:134 verbatim (preserves API order without re-sorting)
  const sanitizedCategories = accounts.map((acc) => sanitizeSheetCell_(`${acc.code} - ${acc.name}`));

  if (persistToDb && ctx?.clientId) {
    await saveConnectorConfigPatch(ctx, {
      accounting_coa_categories: sanitizedCategories,
    });
    await upsertTenantKeyInfo(ctx, { chart_of_accounts: sanitizedCategories }).catch((e) =>
      console.warn("[refreshNativeChartOfAccountsDirect] tenant_key_info CoA sync warning:", e.message)
    );
    invalidateClientRelationalMasterCache(ctx.clientName);
    await import("./nativeMasterComparisonService.js")
      .then(({ invalidateClientNativeMasterCompCache }) => invalidateClientNativeMasterCompCache(ctx.clientName))
      .catch(() => {});
  }

  return {
    success: true,
    tool,
    accountsCount: sanitizedCategories.length,
    categories: sanitizedCategories,
  };
}

// ============================================================================
// 5. REVENUE COMPARISON ENGINE (PHASE 6D VERBATIM 2_Internal_Sheet_Logic.gs)
// ============================================================================

function parseRevCompDateCell_(cellVal) {
  if (cellVal instanceof Date && !isNaN(cellVal.getTime())) {
    return new Date(cellVal.getFullYear(), cellVal.getMonth(), 1);
  }
  if (typeof cellVal === "number" && cellVal > 25000 && cellVal < 90000) {
    const d = serialToDate(cellVal);
    if (d && !isNaN(d.getTime())) {
      return new Date(d.getUTCFullYear(), d.getUTCMonth(), 1);
    }
  }
  if (typeof cellVal === "string" && cellVal.trim()) {
    const d = new Date(cellVal.trim());
    if (!isNaN(d.getTime())) {
      return new Date(d.getFullYear(), d.getMonth(), 1);
    }
  }
  return null;
}

function extractDashboardRevenueDataFromMonthlyGrid_(monthlyGrid = [], targetDate) {
  const limit = Math.min(Array.isArray(monthlyGrid) ? monthlyGrid.length : 0, 3000);
  const targetYear = targetDate.getFullYear();
  const targetMonth = targetDate.getMonth();

  const isMatchDate = (cellVal) => {
    if (cellVal instanceof Date && !isNaN(cellVal.getTime())) {
      return cellVal.getFullYear() === targetYear && cellVal.getMonth() === targetMonth;
    }
    if (typeof cellVal === "number" && cellVal > 30000 && cellVal < 60000) {
      const d = new Date(Math.round((cellVal - 25569) * 86400 * 1000));
      return d.getUTCFullYear() === targetYear && d.getUTCMonth() === targetMonth;
    }
    return false;
  };

  const isAnyDate = (cellVal) => {
    if (cellVal instanceof Date && !isNaN(cellVal.getTime())) return true;
    if (typeof cellVal === "number" && cellVal > 30000 && cellVal < 60000) return true;
    return false;
  };

  let startRowMatch = -1;
  let nextDateRow = limit;

  for (let i = 0; i < limit; i++) {
    const cellVal = monthlyGrid[i]?.[0];
    if (isMatchDate(cellVal)) {
      startRowMatch = i;
      break;
    }
  }

  if (startRowMatch === -1) {
    throw new Error(
      `Target date (${targetYear}-${String(targetMonth + 1).padStart(2, "0")}) not found in Monthly Tab.`
    );
  }

  for (let i = startRowMatch + 1; i < limit; i++) {
    const cellVal = monthlyGrid[i]?.[0];
    if (isAnyDate(cellVal)) {
      nextDateRow = i;
      break;
    }
  }

  const dataStart = startRowMatch + 4;
  const dataEnd = nextDateRow - 3;
  if (dataStart > dataEnd) return [];

  const extractedBlock = [];
  for (let i = dataStart; i <= dataEnd; i++) {
    const rowArr = Array.isArray(monthlyGrid[i]) ? monthlyGrid[i] : [];
    const rowSlice = [];
    for (let c = 2; c < 8; c++) {
      rowSlice.push(rowArr[c] ?? "");
    }
    if (rowSlice.some((cell) => String(cell).trim() !== "")) {
      extractedBlock.push(rowSlice);
    }
  }

  return extractedBlock;
}

const RELATIONAL_REV_MONTH_NAMES_SHORT_ = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function revToNumOrZero_(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (v === null || v === undefined || v === "" || v === false) return 0;
  if (v === true) return 1;
  const n = parseFloat(String(v).replace(/[£$€,\s]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function revToSerialOrBlank_(v) {
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "number") return Number.isFinite(v) ? v : "";
  if (v instanceof Date) return isNaN(v.getTime()) ? "" : dateToSerial(v);
  const s = String(v).trim();
  if (!s) return "";
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : "";
  }
  try {
    return parseDateValueString(s);
  } catch {
    return "";
  }
}

function revMatchesMonthKeyStr_(dateVal, monthKey) {
  if (!dateVal || !monthKey) return false;
  const str = String(dateVal).trim();
  if (str.startsWith(monthKey)) return true;
  const m = str.match(/^(\d{4})[-/](\d{1,2})/);
  if (m && `${m[1]}-${String(m[2]).padStart(2, "0")}` === monthKey) return true;
  const m2 = str.match(/(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
  if (m2 && `${m2[3]}-${String(m2[2]).padStart(2, "0")}` === monthKey) return true;
  const d = new Date(str);
  if (!isNaN(d.getTime())) {
    if (`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}` === monthKey) return true;
  }
  return false;
}

/**
 * Computes Confirmed monthly dashboard revenue rows (`[Client, Job, Type, Sales, Income, Costs]`)
 * and invoiced Confirmed recharged expenses directly from relational job tables (`pulse_jobs`,
 * `pulse_job_invoices`, `pulse_job_expenses`) + Client `KeyInfo`, with 100% verbatim parity to
 * `ConfCalcs` + `Monthly` without hydrating full client workbooks or hitting fixed-row `#REF!` spills.
 */
export async function extractDashboardRevenueDataFromRelationalJobs(ctx, targetDate, options = {}) {
  if (!ctx?.clientId) throw new Error("Valid client context is required.");
  const targetYear = targetDate.getFullYear();
  const targetMonth = targetDate.getMonth();
  const targetMonthKey = `${targetYear}-${String(targetMonth + 1).padStart(2, "0")}`;

  let jobsBundle = options.jobsBundle || null;
  const hasClientKeyInfoGrid = Array.isArray(options.clientKeyInfoGrid);

  const [loadedJobs, loadedTki] = await Promise.all([
    jobsBundle
      ? Promise.resolve(jobsBundle)
      : preloadClientRelationalJobsBundle(ctx, { includeConfirmed: true, includePipeline: false }),
    hasClientKeyInfoGrid
      ? Promise.resolve(null)
      : loadTenantKeyInfo(ctx.clientId || ctx.clientName).catch(() => null),
  ]);

  jobsBundle = loadedJobs;

  const confirmedJobs = jobsBundle?.jobsByTab?.Confirmed || [];
  const retainerPeriodsByJobId = jobsBundle?.retainerPeriodsByJobId || new Map();
  const seriesById = jobsBundle?.relLookup?.seriesById || new Map();
  const bridgeLayoutConf = jobsBundle?.bridgeLayoutByTab?.Confirmed || new Map();
  const invoicesByJobId = jobsBundle?.invoicesByJobId || new Map();
  const expensesByJobId = jobsBundle?.expensesByJobId || new Map();

  // Client KeyInfo settings controlling ConfCalcs + Monthly
  let splitEnabled;
  let projStartAdj;
  let projEndAdj;
  let retStartAdj;
  let retDurBias;
  if (hasClientKeyInfoGrid) {
    const clientKeyInfoGrid = options.clientKeyInfoGrid;
    splitEnabled = String(clientKeyInfoGrid[15]?.[3] ?? "").trim().toLowerCase() === "yes"; // D16
    projStartAdj = String(clientKeyInfoGrid[14]?.[5] ?? "").trim(); // F15
    projEndAdj = String(clientKeyInfoGrid[15]?.[5] ?? "").trim(); // F16
    retStartAdj = String(clientKeyInfoGrid[16]?.[5] ?? "").trim(); // F17
    retDurBias = String(clientKeyInfoGrid[17]?.[5] ?? "").trim(); // F18
  } else {
    const adj = loadedTki?.date_adjustment_rules && typeof loadedTki.date_adjustment_rules === "object"
      ? loadedTki.date_adjustment_rules
      : {};
    splitEnabled = String(loadedTki?.uneven_split ?? "").trim().toLowerCase() === "yes";
    projStartAdj = String(adj.projectStartDate ?? "").trim();
    projEndAdj = String(adj.projectEndDate ?? "").trim();
    retStartAdj = String(adj.retainerDates ?? "").trim();
    retDurBias = String(adj.retainerDur ?? "").trim();
  }

  const calcRows = [];
  const lastRetainerByKey = new Map();
  const rechargedExpenseItems = [];
  let curRechClient = "";
  let curRechJob = "";

  for (const job of confirmedJobs) {
    const rawScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? job.raw_scalars : {};
    const rawExtraFields = job.extra_fields && typeof job.extra_fields === "object" ? job.extra_fields : {};
    const extraFields = { ...rawExtraFields };
    const jobInvs = [...(invoicesByJobId.get(job.id) || [])].sort(
      (a, b) => (a.is_placeholder ? 1 : 0) - (b.is_placeholder ? 1 : 0) || (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0)
    );
    const jobExps = [...(expensesByJobId.get(job.id) || [])].sort(
      (a, b) => (a.is_placeholder ? 1 : 0) - (b.is_placeholder ? 1 : 0) || (Number(a.slot_order) || 0) - (Number(b.slot_order) || 0)
    );
    const jobPeriods = [...(retainerPeriodsByJobId.get(job.id) || [])].sort(
      (a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0)
    );

    const periodIdxById = new Map(jobPeriods.map((p) => [p.id, Number(p.period_index)]));
    const periodBaseOffByIdx = new Map();
    const periodSpanByIdx = new Map();
    if (jobPeriods.length > 0) {
      const invC = new Map();
      for (const inv of jobInvs) {
        const pIdx = inv.retainer_period_id ? periodIdxById.get(inv.retainer_period_id) : undefined;
        if (Number.isInteger(pIdx)) invC.set(pIdx, (invC.get(pIdx) || 0) + 1);
      }
      const expC = new Map();
      for (const exp of jobExps) {
        const pIdx = exp.retainer_period_id ? periodIdxById.get(exp.retainer_period_id) : undefined;
        if (Number.isInteger(pIdx)) expC.set(pIdx, (expC.get(pIdx) || 0) + 1);
      }
      let nextPOff = 1;
      for (const p of jobPeriods) {
        const pIdx = Number(p.period_index);
        if (!Number.isInteger(pIdx)) continue;
        const span = Math.max(1, Math.ceil(Math.max(invC.get(pIdx) || 0, expC.get(pIdx) || 0) / 3));
        const bOff = Math.max(nextPOff, pIdx + 1);
        periodBaseOffByIdx.set(pIdx, bOff);
        periodSpanByIdx.set(pIdx, span);
        nextPOff = bOff + span;
      }
      for (const p of jobPeriods) {
        const pIdx = Number(p.period_index);
        const off = periodBaseOffByIdx.has(pIdx) ? periodBaseOffByIdx.get(pIdx) : pIdx + 1;
        const span = periodSpanByIdx.get(pIdx) || 1;
        const childCols = p.metadata?.childCols && typeof p.metadata.childCols === "object" ? p.metadata.childCols : {};
        for (const [cStr, val] of Object.entries(childCols)) {
          const ek = `${off}:${cStr}`;
          if (!Object.prototype.hasOwnProperty.call(extraFields, ek)) extraFields[ek] = val;
        }
        const synthCust = childCols["0"] || p.customer_name || job.customer_name || "";
        const synthJob = childCols["1"] || p.job_name || job.job_name || "";
        for (let k = 0; k < span; k++) {
          const rOff = off + k;
          if (synthCust && !extraFields[`${rOff}:0`]) extraFields[`${rOff}:0`] = synthCust;
          if (synthJob && !extraFields[`${rOff}:1`]) extraFields[`${rOff}:1`] = synthJob;
        }
      }
    }

    const sRec = seriesById.get(job.retainer_series_id);
    const isFixedRet =
      jobPeriods.length > 0 &&
      (String(job.job_type || "").trim().toLowerCase() === "retainer" ||
        String(sRec?.series_type || "").toLowerCase() === "fixed_schedule") &&
      String(job.uneven_split || "").trim() === "";

    const placeUncapped_ = (items, eType) => {
      const occ = new Set();
      const periodCnt = new Map();
      let rPtr = 0;
      let sPtr = 0;
      const byRowSlot = new Map();
      const byOff = new Map();
      for (const item of items) {
        const pin = bridgeLayoutConf.get(`${eType}:${item.id}`);
        const rawOff = pin?.row_offset ?? item.row_offset;
        const rawSlot = pin?.slot_index ?? item.slot_index;
        let off = rawOff !== null && rawOff !== undefined && rawOff !== "" && Number.isInteger(Number(rawOff)) && Number(rawOff) >= 0 ? Number(rawOff) : null;
        let slot = rawSlot !== null && rawSlot !== undefined && rawSlot !== "" && Number.isInteger(Number(rawSlot)) && Number(rawSlot) >= 0 ? Number(rawSlot) : null;
        const pIdx = item.retainer_period_id ? periodIdxById.get(item.retainer_period_id) : undefined;
        if (isFixedRet && Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx) && !(pin && slot !== null && slot < 3)) {
          let cnt = periodCnt.get(pIdx) || 0;
          const bOff = periodBaseOffByIdx.get(pIdx);
          while (occ.has(`${bOff + Math.floor(cnt / 3)}:${cnt % 3}`)) cnt++;
          off = bOff + Math.floor(cnt / 3);
          slot = cnt % 3;
          periodCnt.set(pIdx, cnt + 1);
        } else if (off === null || slot === null || slot >= 3 || occ.has(`${off}:${slot}`)) {
          let rProbe = off !== null ? off : rPtr;
          let sProbe = off !== null ? 0 : sPtr;
          while (occ.has(`${rProbe}:${sProbe}`)) {
            sProbe++;
            if (sProbe >= 3) {
              sProbe = 0;
              rProbe++;
            }
          }
          off = rProbe;
          slot = sProbe;
          if (rawOff === null || rawOff === undefined) {
            rPtr = rProbe;
            sPtr = sProbe;
          }
        }
        occ.add(`${off}:${slot}`);
        byRowSlot.set(`${off}:${slot}`, item);
        if (!byOff.has(off)) byOff.set(off, []);
        byOff.get(off).push({ item, slot });
      }
      return { byRowSlot, byOff };
    };

    const placedInvs = placeUncapped_(jobInvs, "job_invoice");
    const placedExps = placeUncapped_(jobExps, "job_expense");

    let maxOff = Math.max(0, Number(job.sheet_child_row_count) || 0, ...periodBaseOffByIdx.values());
    for (const o of placedInvs.byOff.keys()) if (o > maxOff) maxOff = o;
    for (const o of placedExps.byOff.keys()) if (o > maxOff) maxOff = o;
    for (const k of Object.keys(extraFields)) {
      const m = k.match(/^(\d+):(\d+)$/);
      if (m) {
        const off = parseInt(m[1], 10);
        if (off > maxOff) maxOff = off;
      }
    }

    for (let off = 0; off <= maxOff; off++) {
      const A = off === 0
        ? (Object.prototype.hasOwnProperty.call(rawScalars, "0") ? rawScalars["0"] : (job.customer_name ?? ""))
        : (extraFields[`${off}:0`] ?? "");
      const B = off === 0
        ? (Object.prototype.hasOwnProperty.call(rawScalars, "1") ? rawScalars["1"] : (job.job_name ?? ""))
        : (extraFields[`${off}:1`] ?? "");
      const AE = off === 0
        ? (Object.prototype.hasOwnProperty.call(rawScalars, "30") ? rawScalars["30"] : (job.uneven_split ?? ""))
        : (extraFields[`${off}:30`] ?? "");
      const AG = off === 0
        ? revToNumOrZero_(Object.prototype.hasOwnProperty.call(rawScalars, "32") ? rawScalars["32"] : job.revenue)
        : revToNumOrZero_(extraFields[`${off}:32`]);
      const AH = off === 0
        ? revToNumOrZero_(Object.prototype.hasOwnProperty.call(rawScalars, "33") ? rawScalars["33"] : job.direct_costs)
        : revToNumOrZero_(extraFields[`${off}:33`]);
      const AJ = String(
        off === 0
          ? (Object.prototype.hasOwnProperty.call(rawScalars, "35") ? rawScalars["35"] : (job.job_type ?? ""))
          : (extraFields[`${off}:35`] ?? "")
      ).trim();
      const AL = revToSerialOrBlank_(
        off === 0
          ? (Object.prototype.hasOwnProperty.call(rawScalars, "37") ? rawScalars["37"] : job.start_date)
          : extraFields[`${off}:37`]
      );
      const AM = revToSerialOrBlank_(
        off === 0
          ? (Object.prototype.hasOwnProperty.call(rawScalars, "38") ? rawScalars["38"] : job.end_date)
          : extraFields[`${off}:38`]
      );

      const offInvs = placedInvs.byOff.get(off) || [];
      let AP = 0;
      let AU = 0;
      let posAp = 0;
      let earliestSlotSendSerial = null;
      let isPeriodOverflowRow = false;
      if (isFixedRet && off >= 1) {
        for (const p of jobPeriods) {
          const pIdx = Number(p.period_index);
          const bOff = periodBaseOffByIdx.get(pIdx);
          const span = periodSpanByIdx.get(pIdx) || 1;
          if (bOff !== undefined && span > 1) {
            if (off > bOff && off < bOff + span) {
              isPeriodOverflowRow = true;
              break;
            }
            if (off === bOff) {
              for (let k = 0; k < span; k++) {
                for (const { item: invSlot } of placedInvs.byOff.get(bOff + k) || []) {
                  if (!invSlot) continue;
                  const sAmt = revToNumOrZero_(invSlot.raw_cells?.[0] ?? invSlot.amount);
                  const sRech = revToNumOrZero_(invSlot.raw_cells?.[5] ?? invSlot.of_which_recharged);
                  AP += sAmt;
                  AU += sRech;
                  const sNet = sAmt - sRech;
                  if (sNet > 0) posAp += sNet;
                  const sSer = revToSerialOrBlank_(invSlot.raw_cells?.[2] ?? invSlot.send_date);
                  if (typeof sSer === "number" && sSer > 0 && (earliestSlotSendSerial === null || sSer < earliestSlotSendSerial)) {
                    earliestSlotSendSerial = sSer;
                  }
                }
              }
            }
          }
        }
      }
      if (!isPeriodOverflowRow && AP === 0 && AU === 0 && posAp === 0) {
        for (const { item: invSlot } of offInvs) {
          if (!invSlot) continue;
          const sAmt = revToNumOrZero_(invSlot.raw_cells?.[0] ?? invSlot.amount);
          const sRech = revToNumOrZero_(invSlot.raw_cells?.[5] ?? invSlot.of_which_recharged);
          AP += sAmt;
          AU += sRech;
          const sNet = sAmt - sRech;
          if (sNet > 0) posAp += sNet;
          const sSer = revToSerialOrBlank_(invSlot.raw_cells?.[2] ?? invSlot.send_date);
          if (typeof sSer === "number" && sSer > 0 && (earliestSlotSendSerial === null || sSer < earliestSlotSendSerial)) {
            earliestSlotSendSerial = sSer;
          }
        }
      }

      const offExps = placedExps.byOff.get(off) || [];
      let expTotal = 0;
      if (!isPeriodOverflowRow) {
        let spanForExp = 1;
        if (isFixedRet && off >= 1) {
          for (const p of jobPeriods) {
            const pIdx = Number(p.period_index);
            if (periodBaseOffByIdx.get(pIdx) === off) {
              spanForExp = periodSpanByIdx.get(pIdx) || 1;
              break;
            }
          }
        }
        for (let k = 0; k < spanForExp; k++) {
          for (const { item: expSlot } of placedExps.byOff.get(off + k) || []) {
            if (!expSlot) continue;
            expTotal += revToNumOrZero_(expSlot.raw_cells?.[1] ?? expSlot.amount);
          }
        }
      }

      // Recharged expenses extraction (verbatim eomTools Step 2b, uncapped slots)
      const cStr = String(A ?? "").trim();
      const jStr = String(B ?? "").trim();
      if (cStr) curRechClient = cStr;
      if (jStr) curRechJob = jStr;
      else if (cStr && !jStr) curRechJob = "";

      if (curRechClient) {
        for (const { item: invSlot, slot: sIdx } of placedInvs.byOff.get(off) || []) {
          if (!invSlot) continue;
          const rechAmt = revToNumOrZero_(invSlot.raw_cells?.[5] ?? invSlot.of_which_recharged);
          if (Math.abs(rechAmt) <= 0.005) continue;
          const refStr = String(invSlot.raw_cells?.[1] ?? invSlot.invoice_ref ?? "").trim();
          const rawStatus = invSlot.raw_cells?.[4] ?? invSlot.status ?? "";
          const stLower = String(rawStatus || "").trim().toLowerCase();
          if (!refStr || invSlot.is_placeholder || isPlaceholderInvoice(refStr, rawStatus)) continue;
          if (stLower.includes("draft") || stLower.includes("unsent") || stLower.includes("placeholder")) continue;

          const sentVal = invSlot.raw_cells?.[2] ?? invSlot.send_date;
          let dateMatches = false;
          if (typeof sentVal === "number" && sentVal > 30000 && sentVal < 60000) {
            const d = new Date(Math.round((sentVal - 25569) * 86400 * 1000));
            dateMatches = d.getUTCFullYear() === targetYear && d.getUTCMonth() === targetMonth;
          } else if (sentVal) {
            const parsedD = parseSheetDate(sentVal);
            if (parsedD && parsedD.getFullYear() === targetYear && parsedD.getMonth() === targetMonth) {
              dateMatches = true;
            } else if (revMatchesMonthKeyStr_(sentVal, targetMonthKey)) {
              dateMatches = true;
            }
          }
          if (!dateMatches) continue;

          rechargedExpenseItems.push({
            id: `pulse-rech-${invSlot.id || `${job.id}-${off}-${sIdx}`}`,
            clientName: curRechClient,
            jobName: curRechJob ? `${curRechJob} (recharged expenses)` : "Recharged expenses",
            type: "Recharged expenses",
            amount: Math.round(rechAmt * 100) / 100,
          });
        }
      }

      const key = `${String(A ?? "").toLowerCase()}\0${String(B ?? "").toLowerCase()}`;
      let EQ = "";
      let ER = "";
      let ES = 0;
      let ET = 0;
      let EU = 0;
      let EW = 0;
      let IT = false;

      if (AJ === "") {
        if (isPeriodOverflowRow) {
          // Overflow continuation row (>3 invoices/expenses) was already aggregated onto its period base row
          EQ = "";
          ES = 0;
          ER = "";
          ET = 0;
          EU = 0;
          EW = 0;
        } else {
          const entry = lastRetainerByKey.get(key);
          const netAp = AP - AU;
          const spanAp = netAp > 1e-9 ? netAp : posAp;
          const isRowActive = posAp > 1e-9 || Math.abs(netAp) > 1e-9;
          if (isRowActive && entry && typeof entry.pStart === "number" && entry.pStart > 0) {
            const prevSpan = entry.prevSpanSum || 0;
            const prevM = entry.pRev > 0 ? roundHalfAwayFromZero(prevSpan / entry.pRev, 0) : 0;
            if (posAp > 1e-9) {
              EQ = edateSerial(entry.pStart, prevM);
            } else if (typeof earliestSlotSendSerial === "number" && earliestSlotSendSerial > 0) {
              EQ = eomonthSerial(earliestSlotSendSerial, -1) + 1;
            } else {
              EQ = edateSerial(entry.pStart, Math.max(0, prevM - 1));
            }
            if (EQ !== "") {
              ES = entry.pRev > 0 && spanAp > 1e-9 ? Math.max(1, roundHalfAwayFromZero(spanAp / entry.pRev, 0)) : 1;
              ER = eomonthSerial(edateSerial(EQ, ES - 1), 0);
              ET = netAp / Math.max(1, ES);
              EU = ET - (expTotal / Math.max(1, ES));
            }
          }
          EW = ET - EU;

          if (entry) {
            entry.prevSpanSum = (entry.prevSpanSum || 0) + spanAp;
          }
        }
      } else {
        const ajLower = AJ.toLowerCase();
        const isProject = ajLower === "project";
        const isRetainer = ajLower === "retainer";
        const EO = AG;
        const EP = AG - AH;

        if (typeof AL === "number") {
          const currMStart = eomonthSerial(AL, -1) + 1;
          const nextMStart = eomonthSerial(AL, 0) + 1;
          const dayVal = serialToYMD(AL)[2];
          const daysLeft = nextMStart - AL;
          const lastDayCurrMonth = serialToYMD(nextMStart - 1)[2];

          if (isProject) {
            if (projStartAdj === "5-day adjust") EQ = dayVal > (lastDayCurrMonth - 5) ? nextMStart : currMStart;
            else if (projStartAdj === "10-day adjust") EQ = dayVal > (lastDayCurrMonth - 10) ? nextMStart : currMStart;
            else if (projStartAdj === "15-day adjust") EQ = dayVal > (lastDayCurrMonth - 15) ? nextMStart : currMStart;
            else EQ = currMStart;
          } else {
            if (retStartAdj === "10-day min") EQ = daysLeft >= 10 ? currMStart : nextMStart;
            else if (retStartAdj === "15-day min") EQ = daysLeft >= 15 ? currMStart : nextMStart;
            else if (retStartAdj === "20-day min") EQ = daysLeft >= 20 ? currMStart : nextMStart;
            else EQ = currMStart;
          }
        }

        if (isProject) {
          if (typeof AM === "number" && EQ !== "") {
            const mEnd = eomonthSerial(AM, 0);
            const prevMEnd = eomonthSerial(AM, -1);
            const dayVal = serialToYMD(AM)[2];
            let calcEnd = mEnd;
            if (projEndAdj === "5-day adjust") calcEnd = dayVal <= 5 ? prevMEnd : mEnd;
            else if (projEndAdj === "10-day adjust") calcEnd = dayVal <= 10 ? prevMEnd : mEnd;
            else if (projEndAdj === "15-day adjust") calcEnd = dayVal <= 15 ? prevMEnd : mEnd;
            ER = calcEnd < EQ ? eomonthSerial(EQ, 0) : calcEnd;
          } else if (typeof AM === "number") {
            // If EQ is "", ER would evaluate calcEnd < "" (true in Sheets), producing EOMONTH(EQ,0) -> #VALUE!; safe blank fallback
            ER = "";
          }
          if (EQ !== "" && ER !== "") {
            const s = EQ;
            const e = ER < s ? edateSerial(s, 1) : ER;
            const m = datedifSerial(s, e, "m");
            const d = datedifSerial(s, e, "md");
            ES = Math.max(1, roundHalfAwayFromZero(m + d / 30.4167, 0));
          }
        } else {
          if (EQ !== "" && typeof AM === "number" && typeof AL === "number") {
            const s = AL;
            const e = AM < s ? edateSerial(s, 1) : AM;
            const m = datedifSerial(s, e, "m");
            const d = datedifSerial(s, e, "md");
            let calcVal = m;
            if (retDurBias === "Raw date rounding") calcVal = roundHalfAwayFromZero(m + d / 30.4167, 0);
            else if (retDurBias === "Any day down bias") calcVal = m;
            else if (retDurBias === "25-day down bias") calcVal = m + (d > 25 ? 1 : 0);
            else if (retDurBias === "20-day down bias") calcVal = m + (d > 20 ? 1 : 0);
            else if (retDurBias === "10-day up bias") calcVal = m + (d >= 10 ? 1 : 0);
            else if (retDurBias === "5-day up bias") calcVal = m + (d >= 5 ? 1 : 0);
            else if (retDurBias === "Any day up bias") calcVal = m + (d > 0 ? 1 : 0);
            ES = Math.max(1, calcVal);
          }
          if (typeof AM === "number" && EQ !== "" && ES > 0) {
            const calcEnd = eomonthSerial(edateSerial(eomonthSerial(EQ, -1) + 1, ES - 1), 0);
            ER = calcEnd < EQ ? eomonthSerial(EQ, 0) : calcEnd;
          }
          if (isRetainer) {
            lastRetainerByKey.set(key, {
              pStart: EQ,
              pRev: AG,
              prevSpanSum: 0,
            });
          }
        }

        ET = isProject ? (ES > 0 ? EO / ES : 0) : EO;
        EU = isProject ? (ES > 0 ? EP / ES : 0) : EP;
        EW = ET - EU;
        IT = /^\[split\]/i.test(String(AE ?? "").trim());
      }

      calcRows.push({
        A,
        B,
        AE,
        AG,
        AH,
        AJ,
        AP,
        EQ,
        ER,
        ES,
        ET,
        EU,
        EW,
        IT,
        rowKey: `${String(A ?? "").toLowerCase()}|${String(B ?? "").toLowerCase()}`,
      });
    }
  }

  // Monthly!C LET filter for target month
  const mStart = utcDateToSerial(targetYear, targetMonth + 1, 1);
  const mEnd = eomonthSerial(mStart, 0);
  const mStrLower = `${RELATIONAL_REV_MONTH_NAMES_SHORT_[targetMonth].toLowerCase()}-${String(targetYear).slice(-2)}`;
  const splitMatchRe = new RegExp(`${mStrLower}\\s*:\\s*(\\-?[0-9\\.]+)`);

  const childKeys = new Set();
  for (const r of calcRows) {
    const isChild =
      r.AJ === "" &&
      r.ES > 0 &&
      r.EQ !== "" &&
      typeof r.EQ === "number" &&
      r.EQ <= mEnd &&
      (r.ER === "" || (typeof r.ER === "number" && r.ER >= mStart));
    if (isChild) {
      childKeys.add(r.rowKey);
    }
  }

  const dashboardData = [];
  for (const r of calcRows) {
    const ajLower = r.AJ.toLowerCase();
    const dateInMonth =
      typeof r.EQ === "number" &&
      r.EQ <= mEnd &&
      (r.ER === "" || (typeof r.ER === "number" && r.ER >= mStart));
    if (!dateInMonth) continue;

    const childMask = r.AJ === "" && r.ES > 0 && r.EQ !== "";
    const parentMask = ajLower === "retainer" && !childKeys.has(r.rowKey);
    const projMask = r.AJ !== "" && ajLower !== "retainer";

    if (!childMask && !parentMask && !projMask) continue;

    const cType = r.AJ === "" ? "Retainer" : r.AJ;
    const isSplit = cType.toLowerCase() !== "retainer" && r.IT === true && splitEnabled;

    let finalRev = r.ET;
    let finalInc = r.EU;
    let finalCost = r.EW;

    if (isSplit) {
      const m = String(r.AE ?? "").toLowerCase().match(splitMatchRe);
      const splitRevVal = m ? (parseFloat(m[1]) || 0) : 0;
      const splitCostVal = r.AG !== 0 ? r.AH * (splitRevVal / r.AG) : 0;
      const splitIncVal = splitRevVal - splitCostVal;
      finalRev = splitRevVal;
      finalInc = splitIncVal;
      finalCost = splitCostVal;
    }

    const rowSlice = [r.A ?? "", r.B ?? "", cType, finalRev, finalInc, finalCost];
    if (rowSlice.some((cell) => String(cell).trim() !== "")) {
      dashboardData.push(rowSlice);
    }
  }

  return { dashboardData, rechargedExpenseItems };
}

async function fetchXeroRevenueByDateDirect_({
  accessToken,
  xeroTenantId,
  startDate,
  endDate,
  fetchImpl = null,
  sleepImpl = defaultSleepMs,
}) {
  let allInvoices = [];
  let page = 1;
  let keepFetching = true;

  const startY = startDate.getFullYear();
  const startM = startDate.getMonth() + 1;
  const startD = startDate.getDate();
  const endY = endDate.getFullYear();
  const endM = endDate.getMonth() + 1;
  const endD = endDate.getDate();

  const whereClause = `Type=="ACCREC" AND Status!="DELETED" AND Status!="VOIDED" AND Date>=DateTime(${startY},${startM},${startD}) AND Date<=DateTime(${endY},${endM},${endD})`;
  const baseUrl = `https://api.xero.com/api.xro/2.0/Invoices?where=${encodeURIComponent(
    whereClause
  )}&statuses=AUTHORISED,PAID,DRAFT,SUBMITTED&order=Date%20DESC`;

  while (keepFetching) {
    const res = await fetchXeroWithRetry_(
      `${baseUrl}&page=${page}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "xero-tenant-id": xeroTenantId,
          Accept: "application/json",
        },
      },
      { label: `Xero Revenue Invoices p${page}`, fetchImpl, sleepImpl }
    );
    if (!res.ok) {
      throw new Error(`Xero API Error on Page ${page}: ${res.text}`);
    }
    const pageInvoices = res.json?.Invoices || [];
    if (pageInvoices.length > 0) {
      allInvoices = allInvoices.concat(pageInvoices);
      if (pageInvoices.length < 100) {
        keepFetching = false;
      } else {
        page++;
      }
    } else {
      keepFetching = false;
    }
    if (page > 20) keepFetching = false;
  }

  const mappedData = [];
  for (const inv of allInvoices) {
    const invDate = parseDateSafe_(inv.DateString || inv.Date);
    const rawStatus = String(inv.Status || "").toUpperCase();
    const isApproved = rawStatus === "AUTHORISED" || rawStatus === "PAID";
    const isDraft = rawStatus === "DRAFT" || rawStatus === "SUBMITTED";

    if (invDate && invDate >= startDate && invDate <= endDate && (isApproved || isDraft)) {
      const fxRate = parseFloat(inv.CurrencyRate) || 1;
      const lineAmtType = String(inv.LineAmountTypes || "Exclusive").toUpperCase();

      const statusLabel = isDraft
        ? rawStatus === "SUBMITTED"
          ? "Awaiting Approval"
          : "Draft"
        : rawStatus === "PAID"
          ? "Paid"
          : "Authorised";

      if (Array.isArray(inv.LineItems)) {
        inv.LineItems.forEach((line, index) => {
          const lineId = `${inv.InvoiceID}-${index + 1}`;
          let rawLineAmt = parseFloat(line.LineAmount) || 0;
          if (lineAmtType === "INCLUSIVE") {
            rawLineAmt -= parseFloat(line.TaxAmount) || 0;
          }
          const calculatedBaseAmt = rawLineAmt / fxRate;
          const effectiveLineAmtBase = isApproved ? calculatedBaseAmt : 0;
          const draftAmount = isDraft ? calculatedBaseAmt : 0;
          const invNumber = inv.InvoiceNumber || (isDraft ? "[Draft]" : "");

          mappedData.push([
            lineId,
            inv.Contact?.Name || "Unknown",
            invNumber,
            line.Description || (isDraft ? "Draft invoice" : "No Description"),
            effectiveLineAmtBase,
            inv.DateString || formatGasDate(invDate, "UTC", "yyyy-MM-dd HH:mm:ss"),
            statusLabel,
            draftAmount,
          ]);
        });
      }
    }
  }

  // Pull ACCRECCREDIT credit notes in the same window as negative revenue lines dated on each credit note's Date
  const cnWhereClause = `Type=="ACCRECCREDIT" AND Status!="DELETED" AND Status!="VOIDED" AND Date>=DateTime(${startY},${startM},${startD}) AND Date<=DateTime(${endY},${endM},${endD})`;
  const cnBaseUrl = `https://api.xero.com/api.xro/2.0/CreditNotes?where=${encodeURIComponent(
    cnWhereClause
  )}&statuses=AUTHORISED,PAID,DRAFT,SUBMITTED&order=Date%20DESC`;
  let allCreditNotes = [];
  let cnPage = 1;
  let keepFetchingCn = true;
  while (keepFetchingCn) {
    const cnRes = await fetchXeroWithRetry_(
      `${cnBaseUrl}&page=${cnPage}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "xero-tenant-id": xeroTenantId,
          Accept: "application/json",
        },
      },
      { label: `Xero Revenue CreditNotes p${cnPage}`, fetchImpl, sleepImpl }
    );
    if (!cnRes.ok) {
      throw new Error(`Xero CreditNotes API Error on Page ${cnPage}: ${cnRes.text}`);
    }
    const pageCns = cnRes.json?.CreditNotes || [];
    if (pageCns.length > 0) {
      allCreditNotes = allCreditNotes.concat(pageCns);
      if (pageCns.length < 100) keepFetchingCn = false;
      else cnPage++;
    } else {
      keepFetchingCn = false;
    }
    if (cnPage > 20) keepFetchingCn = false;
  }
  for (const cn of allCreditNotes) {
    const cnDate = parseDateSafe_(cn.DateString || cn.Date);
    const rawStatus = String(cn.Status || "").toUpperCase();
    const isApproved = rawStatus === "AUTHORISED" || rawStatus === "PAID";
    const isDraft = rawStatus === "DRAFT" || rawStatus === "SUBMITTED";
    if (cnDate && cnDate >= startDate && cnDate <= endDate && (isApproved || isDraft)) {
      const fxRate = parseFloat(cn.CurrencyRate) || 1;
      const lineAmtType = String(cn.LineAmountTypes || "Exclusive").toUpperCase();
      const statusLabel = isDraft ? "Draft" : rawStatus === "PAID" ? "Paid" : "Authorised";
      if (Array.isArray(cn.LineItems)) {
        cn.LineItems.forEach((line, index) => {
          const lineId = `${cn.CreditNoteID}-${index + 1}`;
          let rawLineAmt = Math.abs(parseFloat(line.LineAmount) || 0);
          if (lineAmtType === "INCLUSIVE") {
            rawLineAmt -= Math.abs(parseFloat(line.TaxAmount) || 0);
          }
          const negBaseAmt = -(rawLineAmt / fxRate);
          const cnNumber = cn.CreditNoteNumber || (isDraft ? "[Draft CN]" : "");
          mappedData.push([
            lineId,
            cn.Contact?.Name || "Unknown",
            cnNumber,
            line.Description || "Credit note",
            isApproved ? negBaseAmt : 0,
            cn.DateString || formatGasDate(cnDate, "UTC", "yyyy-MM-dd HH:mm:ss"),
            statusLabel,
            isDraft ? negBaseAmt : 0,
          ]);
        });
      }
    }
  }

  return mappedData;
}

async function fetchQBRevenueByDateDirect_({
  accessToken,
  realmId,
  startDate,
  endDate,
  fetchImpl = null,
  sleepImpl = defaultSleepMs,
}) {
  const cleanRealmId = assertValidQBRealmId(realmId);
  const startStr = formatGasDate(startDate, "UTC", "yyyy-MM-dd");
  const endStr = formatGasDate(endDate, "UTC", "yyyy-MM-dd");
  const baseUrl = "https://quickbooks.api.intuit.com";

  let allInvoices = [];
  let startPosition = 1;
  const pageSize = 500;

  while (true) {
    const query = encodeURIComponent(
      `SELECT * FROM Invoice WHERE TxnDate >= '${startStr}' AND TxnDate <= '${endStr}' STARTPOSITION ${startPosition} MAXRESULTS ${pageSize}`
    );
    const url = `${baseUrl}/v3/company/${cleanRealmId}/query?query=${query}`;
    const res = await fetchQuickBooksWithRetry_(
      url,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
        },
      },
      { label: "QB RevenueDirect", fetchImpl }
    );
    if (!res.ok) {
      throw new Error(`QB API request failed: ${res.text}`);
    }
    const invoicesOnPage = res.json?.QueryResponse?.Invoice || [];
    if (Array.isArray(invoicesOnPage) && invoicesOnPage.length > 0) {
      allInvoices = allInvoices.concat(invoicesOnPage);
      startPosition += invoicesOnPage.length;
      if (invoicesOnPage.length < pageSize) break;
    } else {
      break;
    }
    if (typeof sleepImpl === "function") await sleepImpl(200);
  }

  const mappedData = [];
  for (const inv of allInvoices) {
    const fxRate = parseFloat(inv.ExchangeRate) || 1;

    if (Array.isArray(inv.Line)) {
      const validLines = inv.Line.filter((l) => l.DetailType === "SalesItemLineDetail");
      validLines.forEach((line, index) => {
        const lineId = `${inv.Id}-${index + 1}`;
        const effectiveLineAmtBase = (parseFloat(line.Amount) || 0) * fxRate;

        mappedData.push([
          lineId,
          inv.CustomerRef?.name || "Unknown",
          inv.DocNumber,
          line.Description || "No Description",
          effectiveLineAmtBase,
          inv.TxnDate,
          "Authorised",
          0,
        ]);
      });
    }
  }

  let cmStart = 1;
  while (true) {
    const cmQuery = encodeURIComponent(
      `SELECT * FROM CreditMemo WHERE TxnDate >= '${startStr}' AND TxnDate <= '${endStr}' STARTPOSITION ${cmStart} MAXRESULTS ${pageSize}`
    );
    const cmUrl = `${baseUrl}/v3/company/${cleanRealmId}/query?query=${cmQuery}`;
    const cmRes = await fetchQuickBooksWithRetry_(
      cmUrl,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
        },
      },
      { label: "QB RevenueDirect CreditMemo", fetchImpl }
    );
    if (!cmRes.ok) {
      throw new Error(`QB API CreditMemo request failed: ${cmRes.text}`);
    }
    const cmsOnPage = cmRes.json?.QueryResponse?.CreditMemo || [];
    if (Array.isArray(cmsOnPage) && cmsOnPage.length > 0) {
      for (const cm of cmsOnPage) {
        const fxRate = parseFloat(cm.ExchangeRate) || 1;
        if (Array.isArray(cm.Line)) {
          const validLines = cm.Line.filter((l) => l.DetailType === "SalesItemLineDetail");
          validLines.forEach((line, index) => {
            const lineId = `CM-${cm.Id}-${index + 1}`;
            const negLineAmtBase = -Math.abs(parseFloat(line.Amount) || 0) * fxRate;
            mappedData.push([
              lineId,
              cm.CustomerRef?.name || "Unknown",
              cm.DocNumber || `CM-${cm.Id}`,
              line.Description || "Credit memo",
              negLineAmtBase,
              cm.TxnDate,
              "Authorised",
              0,
            ]);
          });
        }
      }
      cmStart += cmsOnPage.length;
      if (cmsOnPage.length < pageSize) break;
    } else {
      break;
    }
    if (typeof sleepImpl === "function") await sleepImpl(200);
  }

  return mappedData;
}

function buildRevCompGridVerbatim_({
  existingRevCompGrid = [],
  targetDate,
  dashboardData = [],
  appData = [],
  timeZone = "Europe/London",
}) {
  const nextGrid = Array.isArray(existingRevCompGrid)
    ? existingRevCompGrid.slice(0, 4).map((r) => (Array.isArray(r) ? [...r] : []))
    : [];
  while (nextGrid.length < 4) nextGrid.push([]);

  const appTotal = appData.reduce((sum, row) => sum + (parseFloat(row[4]) || 0), 0);
  const dashTotal = dashboardData.reduce((sum, row) => sum + (parseFloat(row[3]) || 0), 0);
  const variance = Math.abs(dashTotal - appTotal);

  const summaryBlock = [
    ["Target Month", formatGasDate(targetDate, timeZone, "MMMM yyyy")],
    ["Dashboard Revenue", dashTotal],
    ["Accounting App Revenue", appTotal],
    ["Variance", variance],
  ];
  for (let i = 0; i < summaryBlock.length; i++) {
    const rIdx = 4 + i;
    while (nextGrid.length <= rIdx) nextGrid.push([]);
    nextGrid[rIdx] = [summaryBlock[i][0], summaryBlock[i][1]];
  }
  while (nextGrid.length < 9) nextGrid.push([]);

  const clientMap = new Map();
  const findFuzzyKey = (newClient) => {
    if (!newClient || String(newClient).trim() === "") return "Unknown Client";
    const clean = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
    const s1 = clean(newClient);
    for (const existingClient of clientMap.keys()) {
      const s2 = clean(existingClient);
      if (s1.includes(s2) || s2.includes(s1)) return existingClient;
      const stripSuffixes = (s) => s.replace(/(ltd|limited|inc|llc|corp|company)$/g, "");
      if (stripSuffixes(s1) === stripSuffixes(s2)) return existingClient;
    }
    return String(newClient).trim();
  };

  for (const row of dashboardData) {
    const rawClient = row[0];
    const revenue = parseFloat(row[3]) || 0;
    const matchedClient = findFuzzyKey(rawClient);
    if (!clientMap.has(matchedClient)) clientMap.set(matchedClient, { dashRev: 0, appRev: 0 });
    clientMap.get(matchedClient).dashRev += revenue;
  }

  for (const row of appData) {
    const rawClient = row[1];
    const revenue = parseFloat(row[4]) || 0;
    const matchedClient = findFuzzyKey(rawClient);
    if (!clientMap.has(matchedClient)) clientMap.set(matchedClient, { dashRev: 0, appRev: 0 });
    clientMap.get(matchedClient).appRev += revenue;
  }

  const comparisonOutput = [["Client", "Dashboard Revenue", "App Revenue", "Difference"]];
  clientMap.forEach((data, client) => {
    comparisonOutput.push([client, data.dashRev, data.appRev, data.dashRev - data.appRev]);
  });

  const sortedOutput = [comparisonOutput[0]].concat(
    comparisonOutput.slice(1).sort((a, b) => Math.abs(b[3]) - Math.abs(a[3]))
  );

  if (sortedOutput.length > 1) {
    const sanitized = sanitizeSheetMatrix_(sortedOutput);
    for (let i = 0; i < sanitized.length; i++) {
      nextGrid[9 + i] = sanitized[i];
    }
  } else {
    nextGrid[9] = comparisonOutput[0];
  }

  return {
    nextRevCompGrid: normalizeVirtualMasterGrid("RevComp", nextGrid),
    dashTotal,
    appTotal,
    variance,
  };
}

/**
 * Verbatim Phase 6D port of GAS `runRevenueComparison(isHeadless, customTargetMonth)`
 */
export async function runNativeRevenueComparisonDirect(ctx, options = {}) {
  const {
    sheets = null,
    customTargetMonth = null,
    persistToDb = true,
    fetchImpl = null,
    sleepImpl = defaultSleepMs,
    tokenOverride = null,
    keyInfoOverride = null,
    monthlyGridOverride = null,
    revCompGridOverride = null,
    isHeadless = true,
    timeZone = "Europe/London",
  } = options;

  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;
  const cfgRow = state.cfgRow;

  let revCompGrid = Array.isArray(revCompGridOverride) ? revCompGridOverride.map((r) => [...r]) : [];

  let targetDate = null;
  if (customTargetMonth) {
    if (customTargetMonth instanceof Date && !isNaN(customTargetMonth.getTime())) {
      targetDate = new Date(customTargetMonth.getFullYear(), customTargetMonth.getMonth(), 1);
    } else if (typeof customTargetMonth === "string") {
      const parts = customTargetMonth.trim().split(/[-/]/);
      if (parts.length >= 2) {
        const y = parseInt(parts[0], 10);
        const m = parseInt(parts[1], 10) - 1;
        if (!isNaN(y) && !isNaN(m)) {
          targetDate = new Date(y, m, 1);
        }
      }
    }
    if (targetDate && !isNaN(targetDate.getTime())) {
      revCompGrid = patchGrid2DCell(revCompGrid, 2, 3, dateToSerial(targetDate)); // C2
    }
  }

  if (!targetDate && !Array.isArray(revCompGridOverride)) {
    const propMonth = cfgRow?.script_properties?.rev_comp_target_month;
    if (propMonth) {
      targetDate = parseRevCompDateCell_(propMonth) || null;
    }
  }

  if (!targetDate) {
    targetDate =
      parseRevCompDateCell_(revCompGrid[1]?.[2]) || // C2
      parseRevCompDateCell_(revCompGrid[0]?.[2]) || // C1
      null;
  }

  if (!targetDate) {
    const msg = "Please enter a valid date in C1 or C2 of RevComp.";
    if (isHeadless) throw new Error(msg);
    return { success: false, error: msg };
  }

  targetDate = new Date(targetDate.getFullYear(), targetDate.getMonth(), 1);
  const endOfMonth = new Date(targetDate.getFullYear(), targetDate.getMonth() + 1, 0);

  let dashboardData = null;
  let rechargedExpenseItems = [];
  const rawToolName = hasExplicitKeyInfo
    ? readKeyInfoCellRaw(keyInfoOverride, "Q4")
    : String(tki?.accounting_tool || "").trim();
  const tool = normalizeAccountingToolName_(rawToolName);
  if (tool !== "xero" && tool !== "quickbooks") {
    throw new Error(`Accounting Tool (Q4) is set to "${rawToolName}". Unsupported for revenue sync.`);
  }

  const dashPromise = Array.isArray(monthlyGridOverride)
    ? Promise.resolve({
      dashboardData: extractDashboardRevenueDataFromMonthlyGrid_(monthlyGridOverride, targetDate),
      rechargedExpenseItems: [],
    })
    : ctx?.clientId && ctx?.clientMode === "supabase"
      ? extractDashboardRevenueDataFromRelationalJobs(ctx, targetDate)
      : (() => {
        throw new Error("Monthly revenue lookup requires relational jobs data.");
      })();

  const accountingPromise = (async () => {
    const auth = await resolveAccountingAuth_(
      ctx,
      { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null },
      tool,
      tokenOverride
    );
    if (!auth.tenantOrRealmId) {
      throw new Error(`Missing ${tool === "quickbooks" ? "QuickBooks Realm ID" : "Xero Tenant ID"}.`);
    }
    return tool === "quickbooks"
      ? fetchQBRevenueByDateDirect_({
        accessToken: auth.accessToken,
        realmId: auth.tenantOrRealmId,
        startDate: targetDate,
        endDate: endOfMonth,
        fetchImpl,
        sleepImpl,
      })
      : fetchXeroRevenueByDateDirect_({
        accessToken: auth.accessToken,
        xeroTenantId: auth.tenantOrRealmId,
        startDate: targetDate,
        endDate: endOfMonth,
        fetchImpl,
        sleepImpl,
      });
  })();

  const [dashRes, appData] = await Promise.all([dashPromise, accountingPromise]);
  dashboardData = dashRes.dashboardData;
  rechargedExpenseItems = dashRes.rechargedExpenseItems || [];

  const revHeaders = [
    "Line ID",
    "Client Name",
    "Invoice Number",
    "Description",
    "Effective Revenue",
    "Date",
    "Status",
    "Draft Amount",
  ];
  const rawRevFromApp =
    appData.length > 0 ? [revHeaders, ...sanitizeSheetMatrix_(appData)] : [revHeaders];
  const revFromAppGrid = normalizeVirtualMasterGrid("RevFromApp", rawRevFromApp);

  const { nextRevCompGrid, dashTotal, appTotal, variance } = buildRevCompGridVerbatim_({
    existingRevCompGrid: revCompGrid,
    targetDate,
    dashboardData,
    appData,
    timeZone,
  });

  if (persistToDb && ctx?.clientId) {
    if (ctx.masterIngestionMode === "relational") {
      await reconcileClientMasterIngestionFromGrids(ctx, ["RevFromApp"], {
        gridsOverride: { RevFromApp: revFromAppGrid },
        skipConfigUpsert: true,
      });
    }
    const targetMonthIso = formatGasDate(targetDate, timeZone, "yyyy-MM-01");
    await persistConnectorScriptProperties(ctx, { rev_comp_target_month: targetMonthIso });
  }

  return {
    success: true,
    targetMonth: formatGasDate(targetDate, timeZone, "yyyy-MM"),
    targetMonthLabel: formatGasDate(targetDate, timeZone, "MMMM yyyy"),
    dashboardTotal: dashTotal,
    accountingTotal: appTotal,
    variance,
    revFromAppGrid,
    revCompGrid: nextRevCompGrid,
    dashboardData,
    rechargedExpenseItems,
    appRowsCount: appData.length,
  };
}

/**
 * Targeted live fetcher for manual journals (`JournalEntry` in QuickBooks,
 * `ManualJournal` in Xero) restricted to specific FY-boundary `YYYY-MM` months
 * (Month 12 / Month 1). Gracefully returns empty list when disconnected.
 */
export async function fetchTargetedBoundaryManualJournals(
  ctx,
  { targetYms = [], fetchImpl = null, sleepImpl = null, tokenOverride = null, keyInfoOverride = null } = {}
) {
  const cleanYms = [...new Set((Array.isArray(targetYms) ? targetYms : []).map((y) => String(y || "").trim()).filter((y) => /^\d{4}-\d{2}$/.test(y)))].sort();
  if (cleanYms.length === 0) {
    return { success: true, tool: "", journals: [], warning: "" };
  }

  const ymSet = new Set(cleanYms);
  const firstYm = cleanYms[0];
  const lastYm = cleanYms[cleanYms.length - 1];
  const [lastY, lastM] = lastYm.split("-").map(Number);
  const lastDayNum = new Date(Date.UTC(lastY, lastM, 0)).getUTCDate();
  const minStart = `${firstYm}-01`;
  const maxEnd = `${lastYm}-${String(lastDayNum).padStart(2, "0")}`;

  const state = await loadConnectorContextState(ctx, keyInfoOverride);
  const tki = state.tki || null;
  const hasExplicitKeyInfo = Array.isArray(keyInfoOverride) && keyInfoOverride.length > 0;
  const tool = normalizeAccountingToolName_(
    hasExplicitKeyInfo ? readKeyInfoCellRaw(keyInfoOverride, "Q4", "None") : String(tki?.accounting_tool || "None")
  );
  if (tool !== "xero" && tool !== "quickbooks") {
    return { success: false, tool, journals: [], warning: "No Xero or QuickBooks accounting connection configured." };
  }

  let auth;
  try {
    auth = await resolveAccountingAuth_(
      ctx,
      { tki, keyInfoOverride: hasExplicitKeyInfo ? keyInfoOverride : null },
      tool,
      tokenOverride
    );
  } catch (err) {
    return {
      success: false,
      tool,
      journals: [],
      warning: err?.message || "Accounting connection token unavailable.",
    };
  }

  const sleeper = typeof sleepImpl === "function" ? sleepImpl : defaultSleepMs;
  const journals = [];
  const warnings = [];

  if (tool === "quickbooks") {
    const safeRealmId = assertValidQBRealmId(auth.tenantOrRealmId);
    const headers = { Authorization: `Bearer ${auth.accessToken}`, Accept: "application/json" };

    const accountTypeById = new Map();
    const accQuery = "SELECT Id, Name, AcctNum, AccountType FROM Account MAXRESULTS 1000";
    const accRes = await fetchQuickBooksWithRetry_(
      `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(accQuery)}`,
      { headers },
      { label: "QB Accounts (YE Journals)", fetchImpl, sleepImpl: sleeper }
    );
    if (accRes.ok) {
      for (const a of accRes.json?.QueryResponse?.Account || []) {
        if (a?.Id) {
          accountTypeById.set(String(a.Id), {
            name: String(a.Name || "").trim(),
            acctNum: String(a.AcctNum || "").trim(),
            accountType: String(a.AccountType || "").trim(),
          });
        }
      }
    } else {
      warnings.push(`QuickBooks accounts lookup returned HTTP ${accRes.status}.`);
    }

    const pageSize = 500;
    let startPos = 1;
    for (let p = 0; p < 10; p++) {
      const sql = `SELECT * FROM JournalEntry WHERE TxnDate >= '${minStart}' AND TxnDate <= '${maxEnd}' STARTPOSITION ${startPos} MAXRESULTS ${pageSize}`;
      const jeRes = await fetchQuickBooksWithRetry_(
        `https://quickbooks.api.intuit.com/v3/company/${safeRealmId}/query?query=${encodeURIComponent(sql)}&minorversion=65`,
        { headers },
        { label: `QB JournalEntry p${p + 1} (YE)`, fetchImpl, sleepImpl: sleeper }
      );
      if (!jeRes.ok) {
        warnings.push(`QuickBooks manual journals lookup returned HTTP ${jeRes.status}.`);
        break;
      }
      const pageItems = jeRes.json?.QueryResponse?.JournalEntry || [];
      for (const item of pageItems) {
        const txnDate = String(item.TxnDate || "").split("T")[0];
        const ym = txnDate.slice(0, 7);
        if (!ymSet.has(ym)) continue;
        const rate = parseFloat(item.ExchangeRate);
        const fx = Number.isFinite(rate) && rate > 0 ? rate : 1;
        const lines = [];
        for (const l of item.Line || []) {
          if (l?.DetailType !== "JournalEntryLineDetail") continue;
          const det = l.JournalEntryLineDetail || {};
          const accId = String(det.AccountRef?.value || "").trim();
          const accMeta = accId ? accountTypeById.get(accId) : null;
          const accName = String(det.AccountRef?.name || accMeta?.name || "").trim();
          if (!accName) continue;
          const rawAmt = parseFloat(l.Amount) || 0;
          const isCredit = String(det.PostingType || "").trim().toLowerCase() === "credit";
          const signedNet = round2_((isCredit ? -rawAmt : rawAmt) * fx);
          if (Math.abs(signedNet) < 0.005) continue;
          lines.push({
            lineId: String(l.Id || "").trim(),
            accountName: accName,
            accountCode: accMeta?.acctNum || "",
            accountType: accMeta?.accountType || "",
            postingType: String(det.PostingType || "").trim(),
            lineDescription: String(l.Description || "").trim(),
            signedNetAmount: signedNet,
            vatAmount: 0,
            isPlAccount: /^(Income|Other Income|Expense|Other Expense|Cost of Goods Sold)$/i.test(accMeta?.accountType || ""),
          });
        }
        if (lines.length === 0) continue;
        journals.push({
          tool: "quickbooks",
          journalId: String(item.Id || "").trim(),
          docNumber: String(item.DocNumber || item.Id || "").trim(),
          txnDate,
          periodYm: ym,
          narration: String(item.PrivateNote || "").trim(),
          isAdjusting: Boolean(item.Adjustment),
          lines,
        });
      }
      if (pageItems.length < pageSize) break;
      startPos += pageItems.length;
      await sleeper(100);
    }
  } else if (tool === "xero") {
    const headers = {
      Authorization: `Bearer ${auth.accessToken}`,
      "xero-tenant-id": auth.tenantOrRealmId,
      Accept: "application/json",
    };

    const accByCode = new Map();
    const accRes = await fetchXeroWithRetry_(
      "https://api.xero.com/api.xro/2.0/Accounts",
      { headers },
      { label: "Xero Accounts (YE Journals)", fetchImpl, sleepImpl: sleeper }
    );
    if (accRes.ok) {
      for (const a of accRes.json?.Accounts || []) {
        const code = String(a?.Code || "").trim();
        if (code) {
          accByCode.set(code, {
            name: String(a.Name || "").trim(),
            accountClass: String(a.Class || "").trim(),
            accountType: String(a.Type || "").trim(),
          });
        }
      }
    } else {
      warnings.push(`Xero accounts lookup returned HTTP ${accRes.status}.`);
    }

    const [sy, sm, sd] = minStart.split("-").map(Number);
    const [ey, em, ed] = maxEnd.split("-").map(Number);
    const jnlWhere = `Status=="POSTED" AND Date>=DateTime(${sy},${sm},${sd}) AND Date<=DateTime(${ey},${em},${ed})`;
    for (let page = 1; page <= 10; page++) {
      if (page > 1) await sleeper(250);
      const jnlUrl = `https://api.xero.com/api.xro/2.0/ManualJournals?where=${encodeURIComponent(jnlWhere)}&page=${page}`;
      const jnlRes = await fetchXeroWithRetry_(
        jnlUrl,
        { headers },
        { label: `Xero ManualJournals p${page} (YE)`, fetchImpl, sleepImpl: sleeper }
      );
      if (jnlRes.status === 401 || jnlRes.status === 403) {
        warnings.push("Xero connection lacks manual journal read permission (accounting.journals.read).");
        break;
      }
      if (!jnlRes.ok) {
        warnings.push(`Xero manual journals lookup returned HTTP ${jnlRes.status}.`);
        break;
      }
      const list = jnlRes.json?.ManualJournals || [];
      for (const mj of list) {
        let txnDate = "";
        if (mj.Date) {
          const dm = String(mj.Date).match(/-?\d+/);
          if (dm) txnDate = new Date(parseInt(dm[0], 10)).toISOString().split("T")[0];
        }
        if (!txnDate) txnDate = String(mj.DateString || "").split("T")[0];
        const ym = txnDate.slice(0, 7);
        if (!ymSet.has(ym)) continue;
        const lines = [];
        for (const l of mj.JournalLines || mj.Lines || []) {
          const code = String(l.AccountCode || "").trim();
          const accMeta = code ? accByCode.get(code) : null;
          const accName = String(l.AccountName || accMeta?.name || code || "").trim();
          if (!accName) continue;
          const signedNet = round2_(parseFloat(l.LineAmount) || 0);
          if (Math.abs(signedNet) < 0.005) continue;
          const accClass = String(accMeta?.accountClass || "").toUpperCase();
          lines.push({
            lineId: String(l.JournalLineID || "").trim(),
            accountName: accName,
            accountCode: code,
            accountType: accMeta?.accountType || accClass,
            postingType: signedNet >= 0 ? "Debit" : "Credit",
            lineDescription: String(l.Description || "").trim(),
            signedNetAmount: signedNet,
            vatAmount: round2_(parseFloat(l.TaxAmount) || 0),
            isPlAccount: accClass === "EXPENSE" || accClass === "DIRECTCOSTS" || accClass === "OVERHEADS" || accClass === "REVENUE",
          });
        }
        if (lines.length === 0) continue;
        journals.push({
          tool: "xero",
          journalId: String(mj.ManualJournalID || "").trim(),
          docNumber: String(mj.ManualJournalID || "").trim().slice(0, 8),
          txnDate,
          periodYm: ym,
          narration: String(mj.Narration || "").trim(),
          isAdjusting: false,
          lines,
        });
      }
      if (list.length < 100) break;
    }
  }

  return {
    success: true,
    tool,
    journals,
    warning: warnings.join(" ").trim(),
  };
}
