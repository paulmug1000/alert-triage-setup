/**
 * ============================================================================
 * PULSE ADMIN CROSS-CHECK: BALANCE SHEET PULL SERVICE
 * ============================================================================
 * Pure-relational service (zero `sheetsClient` / `googleapis` imports) that
 * pulls monthly Balance Sheet snapshots from Xero (`Reports/BalanceSheet`) or
 * QuickBooks (`reports/BalanceSheet`) and stores normalized monthly anchors in
 * `public.accounting_balance_sheet_snapshots` (with pre-`0044` fallback to
 * `public.system_config`).
 *
 * Extracted anchors per `YYYY-MM` month-end:
 *   - Bank accounts (`bank_accounts_json`, `bank_total` respecting `included`)
 *   - Trade debtors (`ar_total`) & Trade creditors (`ap_total`)
 *   - VAT liability (`vat_liability`) & Corporation tax liability (`corp_tax_liability`)
 *   - Equity Dividends & Director's Loan / Drawings balances + monthly movements
 * ============================================================================
 */

import { getSupabaseAdmin } from "./supabaseClient.js";
import { resolveBrokerTokenInProcess } from "./brokerTokenService.js";
import { assertValidQBRealmId } from "./quickbooksService.js";
import { fetchQuickBooksWithRetry_, fetchXeroWithRetry_ } from "./nativeConnectorUtils.js";
import { fetchFreeAgentBankAccounts, fetchFreeAgentWithRetry_, getFreeAgentCompanyInfo } from "./freeagentService.js";
import { extractSageTrialBalanceItems_, fetchSageBankAccounts, fetchSageLedgerAccounts, fetchSageTrialBalanceItems, getSageBusinessInfo } from "./sageService.js";
import { toCanonicalForeignPerHomeRateFromSage } from "../utils/accountingProviderRegistry.js";
import { loadTenantKeyInfo, persistMasterAccountingOrgIdDirect } from "./tenantKeyInfoService.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/accountingBalanceSheetPullService.js must never run in browser code."
  );
}

const SCHEMA_PROBE_TTL_MS = 30_000;
const DEFAULT_MIN_REFRESH_MS = 6 * 3600 * 1000;
const BS_SYSTEM_CONFIG_PREFIX = "cross_check_bs_snapshots:";
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

let _cachedCrossCheckSchema = null;
let _cachedCrossCheckSchemaAt = 0;
let _cachedCrossCheckSchemaSb = null;

export function invalidateCrossCheckSchemaStatusCache() {
  _cachedCrossCheckSchema = null;
  _cachedCrossCheckSchemaAt = 0;
  _cachedCrossCheckSchemaSb = null;
}

if (typeof globalThis !== "undefined") {
  globalThis.__pulseInvalidateCrossCheckSchemaStatus = invalidateCrossCheckSchemaStatusCache;
}

export function isMissingCrossCheckSchemaError(err) {
  const code = String(err?.code || "").trim();
  const msg = String(err?.message || err || "");
  return (
    code === "42P01" ||
    code === "42703" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    /does not exist|schema cache|could not find the column|could not find the table/i.test(msg)
  );
}

export async function checkCrossCheckSchemaStatus({ supabase = null, forceRefresh = false } = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) {
    return { snapshotsReady: false, signoffsReady: false, ready: false };
  }
  const now = Date.now();
  if (
    !forceRefresh &&
    _cachedCrossCheckSchema &&
    _cachedCrossCheckSchemaSb === sb &&
    now - _cachedCrossCheckSchemaAt < SCHEMA_PROBE_TTL_MS
  ) {
    return _cachedCrossCheckSchema;
  }

  const [snapRes, signRes] = await Promise.all([
    sb.from("accounting_balance_sheet_snapshots").select("id").limit(1),
    sb.from("pulse_cross_check_signoffs").select("id").limit(1),
  ]);

  const snapshotsReady = !snapRes?.error || !isMissingCrossCheckSchemaError(snapRes.error);
  const signoffsReady = !signRes?.error || !isMissingCrossCheckSchemaError(signRes.error);
  const status = {
    snapshotsReady,
    signoffsReady,
    ready: snapshotsReady && signoffsReady,
  };
  _cachedCrossCheckSchema = status;
  _cachedCrossCheckSchemaAt = now;
  _cachedCrossCheckSchemaSb = sb;
  return status;
}

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseReportNumber_(raw) {
  if (raw === null || raw === undefined || raw === "") return 0;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  let s = String(raw).trim();
  if (!s) return 0;
  const isParenNeg = /^\(.*\)$/.test(s);
  s = s.replace(/[(),£$€\s]/g, "");
  const n = Number(s);
  if (!Number.isFinite(n)) return 0;
  return isParenNeg ? -Math.abs(n) : n;
}

function normalizeNameKey_(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function normalizeClientKeyForConfig_(clientId, clientName) {
  const raw = String(clientId || clientName || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_");
  if (!raw || PROTOTYPE_KEYS.has(raw)) return "";
  return raw;
}

function normalizeAccountingToolName_(rawTool) {
  const s = String(rawTool || "").trim().toLowerCase();
  if (s === "quickbooks" || s === "qb" || s.includes("quickbook") || s === "qbo") {
    return "quickbooks";
  }
  if (s.includes("freeagent")) return "freeagent";
  if (s.includes("sage")) return "sage";
  if (s === "xero") return "xero";
  return s || "";
}

function formatYmd_(year, month1, day) {
  return `${String(year).padStart(4, "0")}-${String(month1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function lastDayOfYm_(ym) {
  const m = String(ym || "").match(/^(\d{4})-(\d{2})$/);
  if (!m) return "";
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return formatYmd_(y, mo, d);
}

function firstDayOfYm_(ym) {
  const m = String(ym || "").match(/^(\d{4})-(\d{2})$/);
  if (!m) return "";
  return `${m[1]}-${m[2]}-01`;
}

function dayBeforeYm_(ym) {
  const m = String(ym || "").match(/^(\d{4})-(\d{2})$/);
  if (!m) return "";
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 0));
  return formatYmd_(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

function buildClosedMonthYmsList_(count = 12, nowDate = new Date()) {
  const londonParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(nowDate);
  const curY = Number(londonParts.find((p) => p.type === "year")?.value || nowDate.getUTCFullYear());
  const curM = Number(londonParts.find((p) => p.type === "month")?.value || nowDate.getUTCMonth() + 1);
  // Latest closed calendar month is previous month
  const out = [];
  for (let i = count; i >= 1; i--) {
    const dt = new Date(Date.UTC(curY, curM - 1 - i, 1));
    out.push(`${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  return out;
}

export function parseAccountConfigMatcher_(tki = {}) {
  const details = Array.isArray(tki?.bank_account_details) ? tki.bank_account_details : [];
  const tracked = Array.isArray(tki?.tracked_bank_accounts) ? tki.tracked_bank_accounts : [];
  const excluded = [
    ...(Array.isArray(tki?.tracked_non_cash_accounts) ? tki.tracked_non_cash_accounts : []),
    ...(Array.isArray(tki?.excluded_bank_accounts) ? tki.excluded_bank_accounts : []),
  ];

  const hasExplicitIncludes =
    details.some((d) => d && d.included !== false) || tracked.length > 0;
  const includedIds = new Set();
  const includedNames = new Set();
  const excludedIds = new Set();
  const excludedNames = new Set();

  for (const d of details) {
    if (!d) continue;
    const id = String(d.id || d.accountId || "").trim().toLowerCase();
    const nm = normalizeNameKey_(d.name || d.accountName);
    if (d.included === false) {
      if (id) excludedIds.add(id);
      if (nm) excludedNames.add(nm);
    } else {
      if (id) includedIds.add(id);
      if (nm) includedNames.add(nm);
    }
  }
  for (const t of tracked) {
    const nm = normalizeNameKey_(typeof t === "string" ? t : t?.name || t?.accountName);
    if (nm) includedNames.add(nm);
  }
  for (const ex of excluded) {
    if (!ex) continue;
    if (typeof ex !== "string") {
      const id = String(ex.id || ex.accountId || "").trim().toLowerCase();
      if (id) excludedIds.add(id);
    }
    const nm = normalizeNameKey_(typeof ex === "string" ? ex : ex?.name || ex?.accountName);
    if (nm) excludedNames.add(nm);
  }

  return (acctId, acctName) => {
    const id = String(acctId || "").trim().toLowerCase();
    const nm = normalizeNameKey_(acctName);
    if ((id && excludedIds.has(id)) || (nm && excludedNames.has(nm))) return false;
    if (!hasExplicitIncludes) return true;
    return Boolean((id && includedIds.has(id)) || (nm && includedNames.has(nm)));
  };
}

function extractMonth1StartFromTki_(tki = {}) {
  const raw = String(tki?.fy_start_date || "").trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}/.test(raw)) return Number(raw.slice(5, 7));
  if (/^\d{5}$/.test(raw)) {
    const dt = new Date(Math.round((Number(raw) - 25569) * 86400 * 1000));
    if (!isNaN(dt.getTime())) return dt.getUTCMonth() + 1;
  }
  const dt = new Date(raw);
  return isNaN(dt.getTime()) ? null : dt.getUTCMonth() + 1;
}

/**
 * Converts opening + N chronological month-end balances into monthly outflow-oriented
 * movements, handling accounting year-end roll-forwards where Equity Dividend accounts
 * reset to zero (or drop sharply at FY start).
 */
export function computeEquityOrDlaMonthlyMovements({
  openingBalance = 0,
  monthlyClosings = [],
  monthYms = [],
  kind = "dividend", // "dividend" | "dla"
  accountPolarity = 0, // -1 = debit-normal / negative balance on BS; +1 = positive balance on BS; 0 = auto
  accountingFyStartMonth = null,
}) {
  const open = parseReportNumber_(openingBalance);
  const n = monthlyClosings.length;
  const closings = monthlyClosings.map((v) => parseReportNumber_(v));

  let sign = accountPolarity;
  if (sign !== 1 && sign !== -1) {
    const nonZero = [open, ...closings].filter((v) => Math.abs(v) > 0.01);
    const negCount = nonZero.filter((v) => v < 0).length;
    const posCount = nonZero.filter((v) => v > 0).length;
    if (kind === "dividend") {
      sign = posCount > negCount ? 1 : -1;
    } else {
      sign = negCount > posCount ? -1 : 1;
    }
  }

  const movements = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const prev = i === 0 ? open : closings[i - 1];
    const curr = closings[i];
    const ym = String(monthYms[i] || "");
    const mo = ym.length >= 7 ? Number(ym.slice(5, 7)) : null;

    if (kind === "dividend") {
      const isFyStart = accountingFyStartMonth && mo === accountingFyStartMonth;
      const resetToZero = Math.abs(prev) > 1 && Math.abs(curr) <= 0.01;
      const isFyRollReset =
        isFyStart &&
        Math.abs(prev) > 1 &&
        (Math.abs(curr) < Math.abs(prev) * 0.5 || curr * prev <= 0);
      if (resetToZero) {
        movements[i] = 0;
        continue;
      }
      if (isFyRollReset) {
        movements[i] = round2_(curr * sign);
        continue;
      }
    }

    const rawDelta = round2_((curr - prev) * sign);
    movements[i] = Math.abs(rawDelta) < 0.005 ? 0 : rawDelta;
  }

  return movements;
}

const CORP_TAX_RE = /\b(corp(?:oration)?\s*tax|income\s*tax\s*payable|provision\s*for\s*corp(?:oration)?\s*tax)\b/i;
const VAT_RE = /\b(vat|value\s*added\s*tax|hmrc.*vat|sales\s*tax(?:\s*payable)?)\b/i;
const DEFERRED_RE = /deferred/i;
const DIVIDEND_NAME_RE = /\bdividend/i;
const DLA_NAME_RE = /director(?:'s|s'|s)?\s*(?:loan|current)|\bdla\b|owner.*drawing|owner.*pay|\bdrawings\b|shareholder\s*(?:loan|current)|distribution/i;
const SKIP_EQUITY_RE = /ordinary\s*shares|share\s*capital|retained\s*earnings|current\s*year\s*earnings|historical\s*adjustment|opening\s*balance/i;

/**
 * Parses Xero multi-month Balance Sheet chunk (`openBsJson` + `multiBsJson` with `periods=11&timeframe=MONTH`).
 * Note: Xero returns `periods=11` columns newest-first (`cells[1]` = newest, `cells[N]` = oldest).
 */
export function parseXeroBalanceSheetChunk({
  accountsJson = null,
  openBsJson = null,
  multiBsJson = null,
  monthYms = [],
  tki = {},
  accountingFyStartMonth = null,
} = {}) {
  const n = monthYms.length;
  if (n === 0) return [];

  const coaList = Array.isArray(accountsJson?.Accounts) ? accountsJson.Accounts : [];
  const coaById = new Map();
  const coaByName = new Map();
  for (const a of coaList) {
    const id = String(a?.AccountID || "").trim();
    const nm = String(a?.Name || "").trim();
    if (id) coaById.set(id, a);
    if (nm) coaByName.set(nm.toLowerCase(), a);
  }

  const isIncludedBank = parseAccountConfigMatcher_(tki);
  const fyStartMo = accountingFyStartMonth || extractMonth1StartFromTki_(tki);

  const openValsByKey = new Map();
  const walkOpen = (node, sectionTitle = "") => {
    if (!node) return;
    if (node.RowType === "Section") {
      const nextSec = String(node.Title || sectionTitle || "").trim();
      (node.Rows || []).forEach((child) => walkOpen(child, nextSec));
      return;
    }
    if (node.RowType === "Row") {
      const cells = node.Cells || [];
      const title = String(cells[0]?.Value || "").trim();
      if (!title || /^total\b/i.test(title)) return;
      const acctAttr = (cells[0]?.Attributes || []).find((at) => String(at.Id || "").toLowerCase() === "account")?.Value;
      const key = acctAttr ? `id:${acctAttr}` : `name:${title.toLowerCase()}`;
      openValsByKey.set(key, parseReportNumber_(cells[1]?.Value));
    }
  };
  (openBsJson?.Reports?.[0]?.Rows || []).forEach((r) => walkOpen(r, ""));

  const rows = [];
  const walkMulti = (node, sectionTitle = "") => {
    if (!node) return;
    if (node.RowType === "Section") {
      const nextSec = String(node.Title || sectionTitle || "").trim();
      (node.Rows || []).forEach((child) => walkMulti(child, nextSec));
      return;
    }
    if (node.RowType === "Row") {
      const cells = node.Cells || [];
      const title = String(cells[0]?.Value || "").trim();
      if (!title || /^total\b/i.test(title)) return;
      const acctAttr = (cells[0]?.Attributes || []).find((at) => String(at.Id || "").toLowerCase() === "account")?.Value;
      const coa = (acctAttr && coaById.get(acctAttr)) || coaByName.get(title.toLowerCase()) || null;
      // Cells[1..n] are newest-first -> reverse into chronological order matching `monthYms`
      const vals = [];
      for (let i = n; i >= 1; i--) {
        vals.push(parseReportNumber_(cells[i]?.Value));
      }
      const key = acctAttr ? `id:${acctAttr}` : `name:${title.toLowerCase()}`;
      const openVal = openValsByKey.get(key) ?? openValsByKey.get(`name:${title.toLowerCase()}`) ?? 0;
      rows.push({
        accountId: acctAttr || coa?.AccountID || "",
        title,
        sectionTitle,
        coa,
        openVal,
        vals,
      });
    }
  };
  (multiBsJson?.Reports?.[0]?.Rows || []).forEach((r) => walkMulti(r, ""));

  // Precompute monthly movements for Equity Dividend & DLA accounts
  const equityItems = [];
  for (const r of rows) {
    const coaType = String(r.coa?.Type || "").toUpperCase();
    const coaClass = String(r.coa?.Class || "").toUpperCase();
    const secLow = r.sectionTitle.toLowerCase();
    const isEquitySec = coaClass === "EQUITY" || coaType === "EQUITY" || secLow.includes("equity");

    if (SKIP_EQUITY_RE.test(r.title)) continue;
    const isDividend = isEquitySec && DIVIDEND_NAME_RE.test(r.title);
    const isDla = !isDividend && DLA_NAME_RE.test(r.title);
    if (!isDividend && !isDla) continue;

    let polarity = 0;
    if (isDla) {
      if (coaClass === "LIABILITY" || coaType.includes("LIAB") || secLow.includes("liabilit")) polarity = -1;
      else if (coaClass === "ASSET" || coaType.includes("ASSET") || secLow.includes("asset")) polarity = 1;
    }

    const movements = computeEquityOrDlaMonthlyMovements({
      openingBalance: r.openVal,
      monthlyClosings: r.vals,
      monthYms,
      kind: isDividend ? "dividend" : "dla",
      accountPolarity: polarity,
      accountingFyStartMonth: fyStartMo,
    });

    equityItems.push({
      accountId: r.accountId,
      name: r.title,
      kind: isDividend ? "dividend" : "dla",
      section: r.sectionTitle,
      balances: r.vals,
      movements,
    });
  }

  return monthYms.map((ym, idx) => {
    const bankAccounts = [];
    let bankTotal = 0;
    let arTotal = null;
    let apTotal = null;
    let vatLiability = null;
    let corpTaxLiability = null;

    for (const r of rows) {
      const coaType = String(r.coa?.Type || "").toUpperCase();
      const coaClass = String(r.coa?.Class || "").toUpperCase();
      const sysAcct = String(r.coa?.SystemAccount || "").toUpperCase();
      const secLow = r.sectionTitle.toLowerCase();
      const bal = round2_(r.vals[idx]);

      const isBank =
        coaType === "BANK" ||
        ((!coaType || coaType === "BANK") &&
          !/loan|overdraft|borrowing|credit\s*card|liabilit/i.test(r.sectionTitle) &&
          (/\bbank\b/i.test(r.sectionTitle) ||
            (secLow.includes("cash") && !secLow.includes("non-cash"))));
      if (isBank) {
        const included = isIncludedBank(r.accountId, r.title);
        bankAccounts.push({
          accountId: r.accountId || normalizeNameKey_(r.title),
          name: r.title,
          balance: bal,
          included,
        });
        if (included) bankTotal = round2_(bankTotal + bal);
        continue;
      }

      if (
        sysAcct === "DEBTORS" ||
        coaType === "ACCREC" ||
        /^(accounts\s*receivable|trade\s*debtors|debtors)$/i.test(r.title)
      ) {
        arTotal = round2_((arTotal ?? 0) + bal);
        continue;
      }

      if (
        sysAcct === "CREDITORS" ||
        coaType === "ACCPAY" ||
        /^(accounts\s*payable|trade\s*creditors|creditors)$/i.test(r.title)
      ) {
        apTotal = round2_((apTotal ?? 0) + bal);
        continue;
      }

      if (VAT_RE.test(r.title) && !DEFERRED_RE.test(r.title)) {
        const signed = coaClass === "ASSET" || secLow.includes("asset") ? -bal : bal;
        vatLiability = round2_((vatLiability ?? 0) + signed);
        continue;
      }

      if (CORP_TAX_RE.test(r.title) && !DEFERRED_RE.test(r.title)) {
        const signed = coaClass === "ASSET" || secLow.includes("asset") ? -bal : bal;
        corpTaxLiability = round2_((corpTaxLiability ?? 0) + signed);
      }
    }

    const eqForMonth = equityItems.map((eq) => ({
      accountId: eq.accountId,
      name: eq.name,
      kind: eq.kind,
      balance: round2_(eq.balances[idx]),
      movement: round2_(eq.movements[idx]),
    }));

    const divItems = eqForMonth.filter((e) => e.kind === "dividend");
    const dlaItems = eqForMonth.filter((e) => e.kind === "dla");

    return {
      period_ym: ym,
      as_of_date: lastDayOfYm_(ym),
      accounting_tool: "Xero",
      basis: "Accrual",
      bank_total: round2_(bankTotal),
      bank_accounts_json: bankAccounts,
      ar_total: arTotal,
      ap_total: apTotal,
      vat_liability: vatLiability,
      corp_tax_liability: corpTaxLiability,
      dividends_equity_balance: divItems.length > 0 ? round2_(divItems.reduce((s, d) => s + d.balance, 0)) : null,
      dividends_period_movement: divItems.length > 0 ? round2_(divItems.reduce((s, d) => s + d.movement, 0)) : 0,
      dla_balance: dlaItems.length > 0 ? round2_(dlaItems.reduce((s, d) => s + d.balance, 0)) : null,
      dla_period_movement: dlaItems.length > 0 ? round2_(dlaItems.reduce((s, d) => s + d.movement, 0)) : 0,
      equity_accounts_json: eqForMonth,
      raw_summary_json: {
        bankCount: bankAccounts.length,
        includedBankCount: bankAccounts.filter((b) => b.included).length,
      },
    };
  });
}

/**
 * Parses QuickBooks multi-month Balance Sheet chunk (`openBsJson` + `multiBsJson` with `summarize_column_by=Month`).
 * Note: QBO returns monthly columns chronologically (`cols[1..n]`, followed by optional Total column).
 */
export function parseQuickBooksBalanceSheetChunk({
  accountsJson = null,
  openBsJson = null,
  multiBsJson = null,
  monthYms = [],
  tki = {},
  accountingFyStartMonth = null,
} = {}) {
  const n = monthYms.length;
  if (n === 0) return [];

  const coaList = Array.isArray(accountsJson?.QueryResponse?.Account)
    ? accountsJson.QueryResponse.Account
    : [];
  const coaById = new Map();
  const coaByName = new Map();
  for (const a of coaList) {
    const id = String(a?.Id || "").trim();
    const nm = String(a?.Name || "").trim();
    if (id) coaById.set(id, a);
    if (nm) coaByName.set(nm.toLowerCase(), a);
  }

  const isIncludedBank = parseAccountConfigMatcher_(tki);
  const fyStartMo = accountingFyStartMonth || extractMonth1StartFromTki_(tki);

  const openValsByKey = new Map();
  const walkQb = (rows, visitor, sectionTitle = "", inBankSec = false) => {
    for (const r of rows || []) {
      if (!r) continue;
      const hdrCols = Array.isArray(r.Header?.ColData) ? r.Header.ColData : null;
      const hdrTitle = String(hdrCols?.[0]?.value || sectionTitle || "").trim();
      const isLiabilityLikeHdr = /loan|overdraft|borrowing|credit\s*card|liabilit/i.test(hdrTitle);
      const nextInBank =
        isLiabilityLikeHdr
          ? false
          : inBankSec ||
            r.group === "BankAccounts" ||
            /\bbank\b|\bcash at bank\b|\bchecking\b|\bsavings\b/i.test(hdrTitle);

      if (r.type === "Section" && Array.isArray(r.Rows?.Row)) {
        if (hdrCols && hdrCols.length >= 2 && hdrCols[0]?.id) {
          visitor(hdrCols, sectionTitle, nextInBank);
        }
        walkQb(r.Rows.Row, visitor, hdrTitle, nextInBank);
        continue;
      }
      if (Array.isArray(r.ColData) && r.ColData.length >= 2) {
        visitor(r.ColData, sectionTitle, nextInBank);
      }
    }
  };

  walkQb(openBsJson?.Rows?.Row, (cols) => {
    const title = String(cols[0]?.value || "").trim();
    const id = cols[0]?.id ? String(cols[0].id).trim() : "";
    if (!title || /^total\b/i.test(title)) return;
    const key = id ? `id:${id}` : `name:${title.toLowerCase()}`;
    openValsByKey.set(key, parseReportNumber_(cols[cols.length - 1]?.value));
  });

  const colDefs = Array.isArray(multiBsJson?.Columns?.Column) ? multiBsJson.Columns.Column : [];
  // Filter out trailing "Total" column if present
  const dataColIndices = [];
  for (let ci = 1; ci < colDefs.length && dataColIndices.length < n; ci++) {
    const title = String(colDefs[ci]?.ColTitle || "").trim().toLowerCase();
    if (title === "total") continue;
    dataColIndices.push(ci);
  }
  while (dataColIndices.length < n) {
    dataColIndices.push(-1);
  }

  const rows = [];
  const seenRowKeys = new Set();
  walkQb(multiBsJson?.Rows?.Row, (cols, sectionTitle, inBankSec) => {
    const title = String(cols[0]?.value || "").trim();
    const id = cols[0]?.id ? String(cols[0].id).trim() : "";
    if (!title || /^total\b/i.test(title)) return;
    const key = id ? `id:${id}` : `name:${title.toLowerCase()}`;
    if (seenRowKeys.has(key)) return;
    seenRowKeys.add(key);

    const coa = (id && coaById.get(id)) || coaByName.get(title.toLowerCase()) || null;
    const vals = dataColIndices.map((ci) => (ci >= 0 ? parseReportNumber_(cols[ci]?.value) : 0));
    const openVal = openValsByKey.get(key) ?? openValsByKey.get(`name:${title.toLowerCase()}`) ?? 0;

    rows.push({
      accountId: id,
      title,
      sectionTitle,
      inBankSec,
      coa,
      openVal,
      vals,
    });
  });

  const equityItems = [];
  for (const r of rows) {
    const acctType = String(r.coa?.AccountType || "").trim();
    const subType = String(r.coa?.AccountSubType || "").trim();
    const classification = String(r.coa?.Classification || "").trim();
    const secLow = r.sectionTitle.toLowerCase();
    const isEquitySec = acctType === "Equity" || classification === "Equity" || secLow.includes("equity");

    if (SKIP_EQUITY_RE.test(r.title)) continue;
    const isDividend = isEquitySec && (DIVIDEND_NAME_RE.test(r.title) || /dividend/i.test(subType));
    const isDla =
      !isDividend &&
      (DLA_NAME_RE.test(r.title) || /OwnerEquity|PartnerDistributions|ShareholderNotesPayable/i.test(subType));
    if (!isDividend && !isDla) continue;

    let polarity = 0;
    if (isDla) {
      if (classification === "Liability" || /Liability/i.test(acctType) || secLow.includes("liabilit")) polarity = -1;
      else if (classification === "Asset" || /Asset/i.test(acctType) || secLow.includes("asset")) polarity = 1;
    }

    const movements = computeEquityOrDlaMonthlyMovements({
      openingBalance: r.openVal,
      monthlyClosings: r.vals,
      monthYms,
      kind: isDividend ? "dividend" : "dla",
      accountPolarity: polarity,
      accountingFyStartMonth: fyStartMo,
    });

    equityItems.push({
      accountId: r.accountId,
      name: r.title,
      kind: isDividend ? "dividend" : "dla",
      section: r.sectionTitle,
      balances: r.vals,
      movements,
    });
  }

  return monthYms.map((ym, idx) => {
    const bankAccounts = [];
    let bankTotal = 0;
    let arTotal = null;
    let apTotal = null;
    let vatLiability = null;
    let corpTaxLiability = null;

    for (const r of rows) {
      const acctType = String(r.coa?.AccountType || "");
      const subType = String(r.coa?.AccountSubType || "");
      const classification = String(r.coa?.Classification || "");
      const secLow = r.sectionTitle.toLowerCase();
      const bal = round2_(r.vals[idx]);

      const isLiabilityAccount =
        classification === "Liability" ||
        /Liability|Credit Card|Equity/i.test(acctType) ||
        secLow.includes("liabilit");
      const isBank =
        acctType === "Bank" ||
        (!isLiabilityAccount &&
          (r.inBankSec || /Checking|Savings|MoneyMarket|CashOnHand/i.test(subType)));
      if (isBank) {
        const included = isIncludedBank(r.accountId, r.title);
        bankAccounts.push({
          accountId: r.accountId || normalizeNameKey_(r.title),
          name: r.title,
          balance: bal,
          included,
        });
        if (included) bankTotal = round2_(bankTotal + bal);
        continue;
      }

      if (
        acctType === "Accounts Receivable" ||
        subType === "AccountsReceivable" ||
        /^(accounts\s*receivable|trade\s*debtors|debtors)/i.test(r.title)
      ) {
        arTotal = round2_((arTotal ?? 0) + bal);
        continue;
      }

      if (
        acctType === "Accounts Payable" ||
        subType === "AccountsPayable" ||
        /^(accounts\s*payable|trade\s*creditors|creditors)/i.test(r.title)
      ) {
        apTotal = round2_((apTotal ?? 0) + bal);
        continue;
      }

      if (VAT_RE.test(r.title) && !DEFERRED_RE.test(r.title)) {
        const signed = classification === "Asset" || secLow.includes("asset") ? -bal : bal;
        vatLiability = round2_((vatLiability ?? 0) + signed);
        continue;
      }

      if (CORP_TAX_RE.test(r.title) && !DEFERRED_RE.test(r.title)) {
        const signed = classification === "Asset" || secLow.includes("asset") ? -bal : bal;
        corpTaxLiability = round2_((corpTaxLiability ?? 0) + signed);
      }
    }

    const eqForMonth = equityItems.map((eq) => ({
      accountId: eq.accountId,
      name: eq.name,
      kind: eq.kind,
      balance: round2_(eq.balances[idx]),
      movement: round2_(eq.movements[idx]),
    }));

    const divItems = eqForMonth.filter((e) => e.kind === "dividend");
    const dlaItems = eqForMonth.filter((e) => e.kind === "dla");

    return {
      period_ym: ym,
      as_of_date: lastDayOfYm_(ym),
      accounting_tool: "QuickBooks",
      basis: "Accrual",
      bank_total: round2_(bankTotal),
      bank_accounts_json: bankAccounts,
      ar_total: arTotal,
      ap_total: apTotal,
      vat_liability: vatLiability,
      corp_tax_liability: corpTaxLiability,
      dividends_equity_balance: divItems.length > 0 ? round2_(divItems.reduce((s, d) => s + d.balance, 0)) : null,
      dividends_period_movement: divItems.length > 0 ? round2_(divItems.reduce((s, d) => s + d.movement, 0)) : 0,
      dla_balance: dlaItems.length > 0 ? round2_(dlaItems.reduce((s, d) => s + d.balance, 0)) : null,
      dla_period_movement: dlaItems.length > 0 ? round2_(dlaItems.reduce((s, d) => s + d.movement, 0)) : 0,
      equity_accounts_json: eqForMonth,
      raw_summary_json: {
        bankCount: bankAccounts.length,
        includedBankCount: bankAccounts.filter((b) => b.included).length,
      },
    };
  });
}

/**
 * Parses FreeAgent monthly Balance Sheet snapshots (`openBsJson` + `monthlyBsJsons` per `monthYms`).
 * FreeAgent API v2 returns `total_debit_value` (debit = +, credit = -) across
 * `current_assets.accounts[]`, `current_liabilities.accounts[]`, and `owners_equity.accounts[]`.
 */
export function parseFreeAgentBalanceSheetChunk({
  bankAccountsList = [],
  openBsJson = null,
  monthlyBsJsons = [],
  monthYms = [],
  tki = {},
  accountingFyStartMonth = null,
} = {}) {
  const n = monthYms.length;
  if (n === 0) return [];

  const isIncludedBank = parseAccountConfigMatcher_(tki);
  const fyStartMo = accountingFyStartMonth || extractMonth1StartFromTki_(tki);

  const bankByCode = new Map();
  const bankByName = new Map();
  for (const b of bankAccountsList || []) {
    const code = String(b?.code || "").trim();
    const nm = normalizeNameKey_(b?.name || "");
    if (code) bankByCode.set(code, b);
    if (nm) bankByName.set(nm, b);
  }

  const flattenBsRows = (bsJson) => {
    const bs = bsJson?.balance_sheet || bsJson || {};
    return [
      ...(Array.isArray(bs.current_assets?.accounts) ? bs.current_assets.accounts : []).map((r) => ({ ...r, _sec: "ASSET" })),
      ...(Array.isArray(bs.current_liabilities?.accounts) ? bs.current_liabilities.accounts : []).map((r) => ({ ...r, _sec: "LIAB" })),
      ...(Array.isArray(bs.owners_equity?.accounts) ? bs.owners_equity.accounts : []).map((r) => ({ ...r, _sec: "EQUITY" })),
    ];
  };

  const openRows = flattenBsRows(openBsJson);
  const openByKey = new Map();
  for (const r of openRows) {
    const code = String(r?.nominal_code || "").trim();
    const nm = String(r?.name || "").trim();
    if (!code && !nm) continue;
    const key = code || normalizeNameKey_(nm);
    openByKey.set(key, parseReportNumber_(r?.total_debit_value));
  }

  const monthRowsList = monthYms.map((_, idx) => flattenBsRows(monthlyBsJsons[idx]));

  // Track all equity dividend / DLA accounts appearing in any month or opening
  const eqMetaMap = new Map();
  for (const list of [openRows, ...monthRowsList]) {
    for (const r of list) {
      const code = String(r?.nominal_code || "").trim();
      const title = String(r?.name || "").trim();
      if (!title || SKIP_EQUITY_RE.test(title)) continue;
      const isDividend = /^908(?:-|$)/.test(code) || (r._sec === "EQUITY" && DIVIDEND_NAME_RE.test(title));
      const isDla = !isDividend && (/^907(?:-|$)/.test(code) || DLA_NAME_RE.test(title));
      if (!isDividend && !isDla) continue;
      const key = code || normalizeNameKey_(title);
      if (!eqMetaMap.has(key)) {
        eqMetaMap.set(key, {
          accountId: key,
          name: title,
          kind: isDividend ? "dividend" : "dla",
          balances: new Array(n).fill(0),
        });
      }
    }
  }

  const readMonthVal = (list, key, name) => {
    const targetNm = normalizeNameKey_(name);
    for (const r of list) {
      const rc = String(r?.nominal_code || "").trim();
      if ((rc && rc === key) || normalizeNameKey_(r?.name || "") === targetNm) {
        return round2_(parseReportNumber_(r?.total_debit_value));
      }
    }
    return 0;
  };

  const equityItems = [...eqMetaMap.values()].map((meta) => {
    const openVal = openByKey.get(meta.accountId) ?? 0;
    const vals = monthRowsList.map((list) => readMonthVal(list, meta.accountId, meta.name));
    // FreeAgent total_debit_value is positive for debit (dividends paid / overdrawn DLA)
    const movements = computeEquityOrDlaMonthlyMovements({
      openingBalance: openVal,
      monthlyClosings: vals,
      monthYms,
      kind: meta.kind,
      accountPolarity: 1,
      accountingFyStartMonth: fyStartMo,
    });
    return { ...meta, balances: vals, movements };
  });

  return monthYms.map((ym, idx) => {
    const rows = monthRowsList[idx] || [];
    const bankAccounts = [];
    let bankTotal = 0;
    let arTotal = null;
    let apTotal = null;
    let vatLiability = null;
    let corpTaxLiability = null;

    for (const r of rows) {
      const code = String(r?.nominal_code || "").trim();
      const title = String(r?.name || "").trim();
      const debitVal = round2_(parseReportNumber_(r?.total_debit_value));

      if (/^750(?:-|$)/.test(code)) {
        const cleanTitle = title.replace(/^Bank\s+Account:\s*/i, "").trim() || title;
        const normClean = normalizeNameKey_(cleanTitle);
        const meta =
          (code && bankByCode.get(code)) ||
          bankByName.get(normClean) ||
          bankByName.get(normalizeNameKey_(title)) ||
          null;
        const accountId = String(meta?.id || code || normClean);
        const name = String(meta?.name || cleanTitle);
        const included = isIncludedBank(accountId, name);
        bankAccounts.push({ accountId, name, balance: debitVal, included });
        if (included) bankTotal = round2_(bankTotal + debitVal);
        continue;
      }

      if (/^(671|681)(?:-|$)/.test(code) || /^(accounts\s*receivable|trade\s*debtors|debtors)$/i.test(title)) {
        arTotal = round2_((arTotal ?? 0) + debitVal);
        continue;
      }

      if (/^(731|781)(?:-|$)/.test(code) || (r._sec === "LIAB" && /^(accounts\s*payable|trade\s*creditors|creditors)$/i.test(title))) {
        // Negate credit-normal total_debit_value so £650 owed = +650
        apTotal = round2_((apTotal ?? 0) + (-debitVal));
        continue;
      }

      if ((/^(817|818|819)(?:-|$)/.test(code) || VAT_RE.test(title)) && !DEFERRED_RE.test(title)) {
        vatLiability = round2_((vatLiability ?? 0) + (-debitVal));
        continue;
      }

      if ((/^820(?:-|$)/.test(code) || CORP_TAX_RE.test(title)) && !DEFERRED_RE.test(title)) {
        corpTaxLiability = round2_((corpTaxLiability ?? 0) + (-debitVal));
      }
    }

    const eqForMonth = equityItems.map((eq) => ({
      accountId: eq.accountId,
      name: eq.name,
      kind: eq.kind,
      balance: round2_(eq.balances[idx]),
      movement: round2_(eq.movements[idx]),
    }));

    const divItems = eqForMonth.filter((e) => e.kind === "dividend");
    const dlaItems = eqForMonth.filter((e) => e.kind === "dla");

    return {
      period_ym: ym,
      as_of_date: lastDayOfYm_(ym),
      accounting_tool: "FreeAgent",
      basis: "Accrual",
      bank_total: round2_(bankTotal),
      bank_accounts_json: bankAccounts,
      ar_total: arTotal,
      ap_total: apTotal,
      vat_liability: vatLiability,
      corp_tax_liability: corpTaxLiability,
      dividends_equity_balance: divItems.length > 0 ? round2_(divItems.reduce((s, d) => s + d.balance, 0)) : null,
      dividends_period_movement: divItems.length > 0 ? round2_(divItems.reduce((s, d) => s + d.movement, 0)) : 0,
      dla_balance: dlaItems.length > 0 ? round2_(dlaItems.reduce((s, d) => s + d.balance, 0)) : null,
      dla_period_movement: dlaItems.length > 0 ? round2_(dlaItems.reduce((s, d) => s + d.movement, 0)) : 0,
      equity_accounts_json: eqForMonth,
      raw_summary_json: {
        bankCount: bankAccounts.length,
        includedBankCount: bankAccounts.filter((b) => b.included).length,
      },
    };
  });
}

/**
 * Parses Sage v3.1 cumulative Trial Balance snapshots into Pulse balance-sheet anchors.
 * `netDebit = closing.debit - closing.credit`:
 *   - Banks & Trade Debtors: `+netDebit`
 *   - Trade Creditors, VAT & Corp Tax: `-netDebit` (positive liability = owed)
 *   - Dividends & DLA: `accountPolarity: 1` (debit = outflow)
 */
export function parseSageBalanceSheetChunk({
  ledgerAccountsData = null,
  bankAccountsList = [],
  openTbJson = null,
  monthlyTbJsons = [],
  monthYms = [],
  tki = {},
  accountingFyStartMonth = null,
} = {}) {
  const n = monthYms.length;
  if (n === 0) return [];

  const isIncludedBank = parseAccountConfigMatcher_(tki);
  const fyStartMo = accountingFyStartMonth || extractMonth1StartFromTki_(tki);

  const byId = ledgerAccountsData?.byId instanceof Map ? ledgerAccountsData.byId : new Map();
  const byCode = ledgerAccountsData?.byCode instanceof Map ? ledgerAccountsData.byCode : new Map();
  const bankByLedgerId = new Map();
  const bankByCode = new Map();
  const bankByName = new Map();
  for (const b of bankAccountsList || []) {
    if (b?.ledgerAccountId) bankByLedgerId.set(String(b.ledgerAccountId).trim(), b);
    if (b?.code) bankByCode.set(String(b.code).trim(), b);
    const nm = normalizeNameKey_(b?.name || "");
    if (nm) bankByName.set(nm, b);
  }

  const extractRows = (tbJson) => {
    const items = extractSageTrialBalanceItems_(tbJson);
    return items.map((ln) => {
      const id = String(ln?.id || ln?.ledger_account?.id || "").trim();
      const rawCode = String(ln?.nominal_code ?? "").trim();
      const laEntry = (id && byId.get(id)) || (rawCode && byCode.get(rawCode)) || null;
      const code = rawCode || String(laEntry?.code || "").trim();
      const title = String(ln?.name || laEntry?.name || ln?.displayed_as || code || id).trim();
      const closeD = parseReportNumber_(ln?.closing_balance?.debit ?? ln?.debit);
      const closeC = parseReportNumber_(ln?.closing_balance?.credit ?? ln?.credit);
      return {
        id: id || code || normalizeNameKey_(title),
        code,
        title,
        laEntry,
        netDebit: round2_(closeD - closeC),
      };
    });
  };

  const openRows = extractRows(openTbJson);
  const openByKey = new Map();
  for (const r of openRows) {
    openByKey.set(r.id, r.netDebit);
    if (r.code) openByKey.set(r.code, r.netDebit);
  }

  const monthRowsList = monthYms.map((_, idx) => extractRows(monthlyTbJsons[idx]));

  const eqMetaMap = new Map();
  for (const list of [openRows, ...monthRowsList]) {
    for (const r of list) {
      if (!r.title || SKIP_EQUITY_RE.test(r.title)) continue;
      const isEquity = r.laEntry?.group === "EQUITY";
      const isDividend = isEquity && DIVIDEND_NAME_RE.test(r.title);
      const isDla = !isDividend && DLA_NAME_RE.test(r.title);
      if (!isDividend && !isDla) continue;
      const key = r.id;
      if (!eqMetaMap.has(key)) {
        eqMetaMap.set(key, {
          accountId: key,
          name: r.title,
          kind: isDividend ? "dividend" : "dla",
          balances: new Array(n).fill(0),
        });
      }
    }
  }

  const equityItems = [...eqMetaMap.values()].map((meta) => {
    const openVal = openByKey.get(meta.accountId) ?? 0;
    const vals = monthRowsList.map((list) => {
      const found = list.find((r) => r.id === meta.accountId || normalizeNameKey_(r.title) === normalizeNameKey_(meta.name));
      return found ? found.netDebit : 0;
    });
    const movements = computeEquityOrDlaMonthlyMovements({
      openingBalance: openVal,
      monthlyClosings: vals,
      monthYms,
      kind: meta.kind,
      accountPolarity: 1,
      accountingFyStartMonth: fyStartMo,
    });
    return { ...meta, balances: vals, movements };
  });

  return monthYms.map((ym, idx) => {
    const rows = monthRowsList[idx] || [];
    const bankAccounts = [];
    let bankTotal = 0;
    let arTotal = null;
    let apTotal = null;
    let vatLiability = null;
    let corpTaxLiability = null;

    for (const r of rows) {
      const grp = r.laEntry?.group || "";
      const typeId = String(r.laEntry?.typeId || "").toUpperCase();
      const isBank =
        grp === "BANK" ||
        typeId === "BANK" ||
        bankByLedgerId.has(r.id) ||
        (r.code && bankByCode.has(r.code));
      if (isBank) {
        const meta = bankByLedgerId.get(r.id) || (r.code && bankByCode.get(r.code)) || bankByName.get(normalizeNameKey_(r.title)) || null;
        const accountId = String(meta?.id || r.id);
        const name = String(meta?.name || r.title);
        const included = isIncludedBank(accountId, name);
        bankAccounts.push({ accountId, name, balance: r.netDebit, included });
        if (included) bankTotal = round2_(bankTotal + r.netDebit);
        continue;
      }

      if (typeId === "TRADE_DEBTORS" || /^1100$/.test(r.code) || /^(accounts\s*receivable|trade\s*debtors|debtors)$/i.test(r.title)) {
        arTotal = round2_((arTotal ?? 0) + r.netDebit);
        continue;
      }
      if (typeId === "TRADE_CREDITORS" || /^2100$/.test(r.code) || /^(accounts\s*payable|trade\s*creditors|creditors)$/i.test(r.title)) {
        apTotal = round2_((apTotal ?? 0) + (-r.netDebit));
        continue;
      }
      if ((/^220[0-9]$/.test(r.code) || VAT_RE.test(r.title)) && !DEFERRED_RE.test(r.title)) {
        vatLiability = round2_((vatLiability ?? 0) + (-r.netDebit));
        continue;
      }
      if ((/^2320$/.test(r.code) || CORP_TAX_RE.test(r.title)) && !DEFERRED_RE.test(r.title)) {
        corpTaxLiability = round2_((corpTaxLiability ?? 0) + (-r.netDebit));
      }
    }

    const eqForMonth = equityItems.map((eq) => ({
      accountId: eq.accountId,
      name: eq.name,
      kind: eq.kind,
      balance: round2_(eq.balances[idx]),
      movement: round2_(eq.movements[idx]),
    }));
    const divItems = eqForMonth.filter((e) => e.kind === "dividend");
    const dlaItems = eqForMonth.filter((e) => e.kind === "dla");

    return {
      period_ym: ym,
      as_of_date: lastDayOfYm_(ym),
      accounting_tool: "Sage",
      basis: "Accrual",
      bank_total: round2_(bankTotal),
      bank_accounts_json: bankAccounts,
      ar_total: arTotal,
      ap_total: apTotal,
      vat_liability: vatLiability,
      corp_tax_liability: corpTaxLiability,
      dividends_equity_balance: divItems.length > 0 ? round2_(divItems.reduce((s, d) => s + d.balance, 0)) : null,
      dividends_period_movement: divItems.length > 0 ? round2_(divItems.reduce((s, d) => s + d.movement, 0)) : 0,
      dla_balance: dlaItems.length > 0 ? round2_(dlaItems.reduce((s, d) => s + d.balance, 0)) : null,
      dla_period_movement: dlaItems.length > 0 ? round2_(dlaItems.reduce((s, d) => s + d.movement, 0)) : 0,
      equity_accounts_json: eqForMonth,
      raw_summary_json: {
        bankCount: bankAccounts.length,
        includedBankCount: bankAccounts.filter((b) => b.included).length,
      },
    };
  });
}

export async function loadClientBalanceSheetSnapshots(clientId, { clientName = "", supabase = null } = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb || !clientId) return [];

  const schema = await checkCrossCheckSchemaStatus({ supabase: sb });
  if (schema.snapshotsReady) {
    const { data, error } = await sb
      .from("accounting_balance_sheet_snapshots")
      .select(
        "id, client_id, client_name, period_ym, as_of_date, accounting_tool, basis, bank_total, bank_accounts_json, ar_total, ap_total, vat_liability, corp_tax_liability, dividends_equity_balance, dividends_period_movement, dla_balance, dla_period_movement, equity_accounts_json, raw_summary_json, pulled_at"
      )
      .eq("client_id", clientId)
      .order("period_ym", { ascending: true })
      .limit(120);
    if (!error && Array.isArray(data)) return data;
    if (error && !isMissingCrossCheckSchemaError(error)) {
      throw new Error(`accounting_balance_sheet_snapshots query failed: ${error.message}`);
    }
  }

  // Pre-0044 fallback via system_config
  const cfgKey = `${BS_SYSTEM_CONFIG_PREFIX}${normalizeClientKeyForConfig_(clientId, clientName)}`;
  if (!cfgKey || cfgKey === BS_SYSTEM_CONFIG_PREFIX) return [];
  const { data: cfgRow } = await sb
    .from("system_config")
    .select("value")
    .eq("key", cfgKey)
    .maybeSingle();
  if (!cfgRow?.value) return [];
  try {
    const parsed = typeof cfgRow.value === "string" ? JSON.parse(cfgRow.value) : cfgRow.value;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function saveClientBalanceSheetSnapshots(ctx, snapshots = [], { supabase = null } = {}) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb || !ctx?.clientId || !Array.isArray(snapshots) || snapshots.length === 0) return [];

  const nowIso = new Date().toISOString();
  const payload = snapshots.map((s) => ({
    client_id: ctx.clientId,
    client_name: ctx.clientName || "",
    period_ym: s.period_ym,
    as_of_date: s.as_of_date || lastDayOfYm_(s.period_ym),
    accounting_tool: s.accounting_tool || "",
    basis: s.basis || "Accrual",
    bank_total: round2_(s.bank_total),
    bank_accounts_json: Array.isArray(s.bank_accounts_json) ? s.bank_accounts_json : [],
    ar_total: s.ar_total !== null && s.ar_total !== undefined ? round2_(s.ar_total) : null,
    ap_total: s.ap_total !== null && s.ap_total !== undefined ? round2_(s.ap_total) : null,
    vat_liability: s.vat_liability !== null && s.vat_liability !== undefined ? round2_(s.vat_liability) : null,
    corp_tax_liability:
      s.corp_tax_liability !== null && s.corp_tax_liability !== undefined ? round2_(s.corp_tax_liability) : null,
    dividends_equity_balance:
      s.dividends_equity_balance !== null && s.dividends_equity_balance !== undefined
        ? round2_(s.dividends_equity_balance)
        : null,
    dividends_period_movement: round2_(s.dividends_period_movement),
    dla_balance: s.dla_balance !== null && s.dla_balance !== undefined ? round2_(s.dla_balance) : null,
    dla_period_movement: round2_(s.dla_period_movement),
    equity_accounts_json: Array.isArray(s.equity_accounts_json) ? s.equity_accounts_json : [],
    raw_summary_json: s.raw_summary_json && typeof s.raw_summary_json === "object" ? s.raw_summary_json : {},
    pulled_at: nowIso,
  }));

  const schema = await checkCrossCheckSchemaStatus({ supabase: sb });
  if (schema.snapshotsReady) {
    const { data, error } = await sb
      .from("accounting_balance_sheet_snapshots")
      .upsert(payload, { onConflict: "client_id,period_ym" })
      .select("period_ym, pulled_at");
    if (!error) return data || payload;
    if (!isMissingCrossCheckSchemaError(error)) {
      throw new Error(`accounting_balance_sheet_snapshots upsert failed: ${error.message}`);
    }
  }

  // Pre-0044 fallback via system_config
  const existing = await loadClientBalanceSheetSnapshots(ctx.clientId, {
    clientName: ctx.clientName,
    supabase: sb,
  });
  const byYm = Object.create(null);
  for (const row of existing) {
    if (row?.period_ym && !PROTOTYPE_KEYS.has(row.period_ym)) byYm[row.period_ym] = row;
  }
  for (const row of payload) {
    if (row?.period_ym && !PROTOTYPE_KEYS.has(row.period_ym)) byYm[row.period_ym] = row;
  }
  const merged = Object.values(byYm).sort((a, b) => String(a.period_ym).localeCompare(String(b.period_ym)));
  const cfgKey = `${BS_SYSTEM_CONFIG_PREFIX}${normalizeClientKeyForConfig_(ctx.clientId, ctx.clientName)}`;
  if (cfgKey && cfgKey !== BS_SYSTEM_CONFIG_PREFIX) {
    const { error } = await sb
      .from("system_config")
      .upsert({ key: cfgKey, value: JSON.stringify(merged), updated_at: nowIso }, { onConflict: "key" });
    if (error) {
      throw new Error(`system_config balance sheet snapshot upsert failed: ${error.message}`);
    }
  }
  return merged;
}

async function resolveAccountingAuthForBs_(ctx, tki, tool, tokenOverride = null) {
  const rawId =
    tool === "quickbooks"
      ? String(tki?.key_info_extra?.qb_realm_id || tki?.key_info_extra?.qbRealmId || "").trim()
      : tool === "freeagent"
        ? String(tki?.key_info_extra?.freeagentSubdomain || tki?.key_info_extra?.freeagent_subdomain || "").trim()
        : tool === "sage"
          ? String(tki?.key_info_extra?.sageBusinessId || "").trim()
          : String(tki?.key_info_extra?.xero_tenant_id || tki?.key_info_extra?.xeroTenantId || "").trim();

  if (tokenOverride && typeof tokenOverride === "object" && tokenOverride.accessToken) {
    const resolvedId = String(
      rawId ||
        tokenOverride.tenantOrRealmId ||
        (tool === "quickbooks"
          ? tokenOverride.realmId || tokenOverride.tenantId || ""
          : tool === "freeagent"
            ? tokenOverride.subdomain || ""
            : tool === "sage"
              ? tokenOverride.businessId || tokenOverride.tenantId || ""
              : tokenOverride.tenantId || tokenOverride.realmId || "")
    ).trim();
    return {
      accessToken: tokenOverride.accessToken,
      tenantOrRealmId: resolvedId,
      shouldHealOrgId: !rawId && Boolean(resolvedId),
    };
  }

  const brokerRes = await resolveBrokerTokenInProcess(ctx, tool);
  if (!brokerRes || brokerRes.status !== 200 || !brokerRes.body?.accessToken) {
    const err = new Error(brokerRes?.body?.error || `Failed to obtain ${tool} token from Pulse Vault.`);
    err.reconnectRequired = Boolean(brokerRes?.body?.reconnectRequired);
    throw err;
  }

  const brokerId = String(
    tool === "quickbooks"
      ? brokerRes.body.realmId || brokerRes.body.tenantId || ""
      : tool === "freeagent"
        ? brokerRes.body.tenantId || brokerRes.body.metadata?.subdomain || ""
        : tool === "sage"
          ? brokerRes.body.tenantId || brokerRes.body.metadata?.businessId || ""
          : brokerRes.body.tenantId || brokerRes.body.realmId || ""
  ).trim();
  const tenantOrRealmId = rawId || brokerId;

  return {
    accessToken: brokerRes.body.accessToken,
    tenantOrRealmId,
    shouldHealOrgId: !rawId && Boolean(tenantOrRealmId),
  };
}

/**
 * Pulls monthly Balance Sheet snapshots from Xero or QuickBooks for closed historical months.
 */
/**
 * Splits a sorted YYYY-MM list into strictly contiguous runs bounded by maxChunkSize.
 */
export function chunkContiguousMonths_(sortedYms = [], maxChunkSize = 12) {
  const chunks = [];
  let curChunk = [];
  let prevIdx = null;
  for (const ym of sortedYms || []) {
    const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
    if (!m) continue;
    const idx = parseInt(m[1], 10) * 12 + (parseInt(m[2], 10) - 1);
    if (curChunk.length > 0 && (idx - prevIdx !== 1 || curChunk.length >= maxChunkSize)) {
      chunks.push(curChunk);
      curChunk = [];
    }
    curChunk.push(m[0]);
    prevIdx = idx;
  }
  if (curChunk.length > 0) chunks.push(curChunk);
  return chunks;
}

export async function pullNativeBalanceSheetSnapshots(ctx, options = {}) {
  const {
    tokenOverride = null,
    fetchImpl = null,
    sleepImpl = null,
    persistToDb = true,
    force = false,
    minRefreshIntervalMs = DEFAULT_MIN_REFRESH_MS,
    includeYear0 = false,
    targetMonths = null,
    nowDate = new Date(),
  } = options;

  if (!ctx?.clientId) {
    return { success: false, skipped: true, reason: "Missing clientId" };
  }

  const supabase = getSupabaseAdmin();
  const tki = await loadTenantKeyInfo(ctx.clientId, { supabase }).catch(() => null);
  const tool = normalizeAccountingToolName_(tki?.accounting_tool || "");
  if (tool !== "xero" && tool !== "quickbooks" && tool !== "freeagent" && tool !== "sage") {
    return { success: false, skipped: true, reason: `Unsupported or inactive accounting tool: ${tool || "none"}` };
  }

  const allMonths =
    Array.isArray(targetMonths) && targetMonths.length > 0
      ? [...new Set(targetMonths.filter((m) => /^\d{4}-\d{2}$/.test(String(m))))].sort()
      : buildClosedMonthYmsList_(includeYear0 ? 24 : 12, nowDate);

  if (!force && minRefreshIntervalMs > 0) {
    const existing = await loadClientBalanceSheetSnapshots(ctx.clientId, {
      clientName: ctx.clientName,
      supabase,
    }).catch(() => []);
    const newestPulled = existing.reduce((maxMs, r) => {
      const ms = r?.pulled_at ? Date.parse(r.pulled_at) : 0;
      return ms > maxMs ? ms : maxMs;
    }, 0);
    const existingMonthSet = new Set(
      existing.map((r) => String(r?.month_key || r?.period_ym || "").trim()).filter(Boolean)
    );
    const coversAllMonths =
      allMonths.length > 0 && allMonths.every((m) => existingMonthSet.has(m));
    if (newestPulled > 0 && Date.now() - newestPulled < minRefreshIntervalMs && coversAllMonths) {
      return {
        success: true,
        cached: true,
        tool,
        snapshots: existing,
        pulledAt: new Date(newestPulled).toISOString(),
      };
    }
  }

  let auth;
  try {
    auth = await resolveAccountingAuthForBs_(ctx, tki, tool, tokenOverride);
  } catch (err) {
    return {
      success: false,
      tool,
      lastError: err?.message || String(err),
      reconnectRequired: Boolean(err?.reconnectRequired),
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

  // Split into strictly contiguous chunks of <= 12 months so Xero `periods` / QBO monthly columns align 1:1
  const chunks = chunkContiguousMonths_(allMonths, 12);

  const doFetch = fetchImpl || fetch;
  let accountsJson = null;
  let accountingFyStartMonth = null;
  const allSnapshots = [];

  if (tool === "xero") {
    const headers = {
      Authorization: `Bearer ${auth.accessToken}`,
      "xero-tenant-id": auth.tenantOrRealmId,
      Accept: "application/json",
    };

    const accRes = await fetchXeroWithRetry_(
      "https://api.xero.com/api.xro/2.0/Accounts",
      { headers, redirect: "manual" },
      { label: "Xero Accounts (BS)", fetchImpl: doFetch, sleepImpl }
    );
    if (!accRes.ok) {
      return {
        success: false,
        tool,
        lastError: `Failed to fetch Xero Accounts (HTTP ${accRes.status}).`,
      };
    }
    accountsJson = accRes.json;

    const orgRes = await fetchXeroWithRetry_(
      "https://api.xero.com/api.xro/2.0/Organisation",
      { headers, redirect: "manual" },
      { label: "Xero Organisation (BS)", fetchImpl: doFetch, sleepImpl }
    ).catch(() => null);
    const fyEndMo = Number(orgRes?.json?.Organisations?.[0]?.FinancialYearEndMonth);
    if (Number.isInteger(fyEndMo) && fyEndMo >= 1 && fyEndMo <= 12) {
      accountingFyStartMonth = (fyEndMo % 12) + 1;
    }

    for (const chunkYms of chunks) {
      const openDateStr = dayBeforeYm_(chunkYms[0]);
      const endDateStr = lastDayOfYm_(chunkYms[chunkYms.length - 1]);
      const periodsParam = Math.max(0, chunkYms.length - 1);

      const [openRes, multiRes] = await Promise.all([
        fetchXeroWithRetry_(
          `https://api.xero.com/api.xro/2.0/Reports/BalanceSheet?date=${encodeURIComponent(openDateStr)}`,
          { headers, redirect: "manual" },
          { label: `Xero Open BS (${openDateStr})`, fetchImpl: doFetch, sleepImpl }
        ).catch(() => null),
        fetchXeroWithRetry_(
          `https://api.xero.com/api.xro/2.0/Reports/BalanceSheet?date=${encodeURIComponent(endDateStr)}&periods=${periodsParam}&timeframe=MONTH`,
          { headers, redirect: "manual" },
          { label: `Xero Multi BS (${endDateStr})`, fetchImpl: doFetch, sleepImpl }
        ),
      ]);

      if (!multiRes?.ok) {
        return {
          success: false,
          tool,
          lastError: `Failed to fetch Xero Balance Sheet (${endDateStr}, HTTP ${multiRes?.status || "err"}).`,
        };
      }

      const parsed = parseXeroBalanceSheetChunk({
        accountsJson,
        openBsJson: openRes?.ok ? openRes.json : null,
        multiBsJson: multiRes.json,
        monthYms: chunkYms,
        tki,
        accountingFyStartMonth,
      });
      allSnapshots.push(...parsed);
    }
  } else if (tool === "freeagent") {
    const [bankAccountsList, companyInfo] = await Promise.all([
      fetchFreeAgentBankAccounts(auth.accessToken, { fetchImpl: doFetch, sleepImpl }).catch(() => []),
      getFreeAgentCompanyInfo(auth.accessToken, { fetchImpl: doFetch, sleepImpl }).catch(() => null),
    ]);
    const fyEndStr =
      (Array.isArray(companyInfo?.annualAccountingPeriods) && companyInfo.annualAccountingPeriods.length > 0
        ? String(companyInfo.annualAccountingPeriods[companyInfo.annualAccountingPeriods.length - 1]?.ends_on || "").trim()
        : "") || String(companyInfo?.firstAccountingYearEnd || "").trim();
    const fyMatch = /^(\d{4})-(\d{2})-/.exec(fyEndStr);
    if (fyMatch) {
      const fyEndMo = Number(fyMatch[2]);
      if (fyEndMo >= 1 && fyEndMo <= 12) accountingFyStartMonth = (fyEndMo % 12) + 1;
    }

    for (const chunkYms of chunks) {
      const openDateStr = dayBeforeYm_(chunkYms[0]);
      const fetchFaBs = (asAtDate) =>
        fetchFreeAgentWithRetry_(
          `/accounting/balance_sheet?as_at_date=${encodeURIComponent(asAtDate)}`,
          { method: "GET", headers: { Authorization: `Bearer ${auth.accessToken}` } },
          { label: `FreeAgent BS (${asAtDate})`, fetchImpl: doFetch, sleepImpl }
        );

      const openRes = await fetchFaBs(openDateStr).catch(() => null);
      const monthlyBsJsons = [];
      for (const ym of chunkYms) {
        const res = await fetchFaBs(lastDayOfYm_(ym));
        if (!res?.ok) {
          return {
            success: false,
            tool,
            lastError: `Failed to fetch FreeAgent Balance Sheet (${lastDayOfYm_(ym)}, HTTP ${res?.status || "err"}).`,
          };
        }
        monthlyBsJsons.push(res.json);
      }

      const parsed = parseFreeAgentBalanceSheetChunk({
        bankAccountsList,
        openBsJson: openRes?.ok ? openRes.json : null,
        monthlyBsJsons,
        monthYms: chunkYms,
        tki,
        accountingFyStartMonth,
      });
      allSnapshots.push(...parsed);
    }
  } else if (tool === "sage") {
    const bizId = auth.tenantOrRealmId || "";
    const [ledgerAccountsData, bankAccountsList, bizInfo] = await Promise.all([
      fetchSageLedgerAccounts(auth.accessToken, { businessId: bizId, fetchImpl: doFetch, sleepImpl }).catch(() => null),
      fetchSageBankAccounts(auth.accessToken, { businessId: bizId, fetchImpl: doFetch, sleepImpl }).catch(() => []),
      getSageBusinessInfo(auth.accessToken, { businessId: bizId, fetchImpl: doFetch, sleepImpl }).catch(() => null),
    ]);
    const fyMatch = /^(\d{4})-(\d{2})-/.exec(String(bizInfo?.yearEndDate || "").trim());
    if (fyMatch) {
      const fyEndMo = Number(fyMatch[2]);
      if (fyEndMo >= 1 && fyEndMo <= 12) accountingFyStartMonth = (fyEndMo % 12) + 1;
    }

    for (const chunkYms of chunks) {
      const openDateStr = dayBeforeYm_(chunkYms[0]);
      const fetchSageTb = (toDate) =>
        fetchSageTrialBalanceItems({
          accessToken: auth.accessToken,
          businessId: bizId,
          fromDate: "1900-01-01",
          toDate,
          label: `Sage BS TB (${toDate})`,
          fetchImpl: doFetch,
          sleepImpl,
        });
      const openItems = await fetchSageTb(openDateStr).catch(() => null);
      const monthlyTbJsons = [];
      for (const ym of chunkYms) {
        try {
          const items = await fetchSageTb(lastDayOfYm_(ym));
          monthlyTbJsons.push({ ledger_accounts: items });
        } catch (err) {
          return {
            success: false,
            tool,
            lastError: `Failed to fetch Sage Balance Sheet (${lastDayOfYm_(ym)}, HTTP ${err?.status || "err"}).`,
          };
        }
      }
      const parsed = parseSageBalanceSheetChunk({
        ledgerAccountsData,
        bankAccountsList,
        openTbJson: Array.isArray(openItems) ? { ledger_accounts: openItems } : null,
        monthlyTbJsons,
        monthYms: chunkYms,
        tki,
        accountingFyStartMonth,
      });
      allSnapshots.push(...parsed);
    }
  } else {
    const safeRealmId = assertValidQBRealmId(auth.tenantOrRealmId);
    const headers = {
      Authorization: `Bearer ${auth.accessToken}`,
      Accept: "application/json",
    };

    const accQuery = encodeURIComponent("SELECT * FROM Account WHERE Active IN (true, false) MAXRESULTS 1000");
    const accRes = await fetchQuickBooksWithRetry_(
      `https://quickbooks.api.intuit.com/v3/company/${encodeURIComponent(safeRealmId)}/query?query=${accQuery}&minorversion=73`,
      { headers, redirect: "manual" },
      { label: "QB Accounts (BS)", fetchImpl: doFetch, sleepImpl }
    );
    if (!accRes.ok) {
      return {
        success: false,
        tool,
        lastError: `Failed to fetch QuickBooks Accounts (HTTP ${accRes.status}).`,
      };
    }
    accountsJson = accRes.json;

    const infoRes = await fetchQuickBooksWithRetry_(
      `https://quickbooks.api.intuit.com/v3/company/${encodeURIComponent(safeRealmId)}/companyinfo/${encodeURIComponent(safeRealmId)}?minorversion=73`,
      { headers, redirect: "manual" },
      { label: "QB CompanyInfo (BS)", fetchImpl: doFetch, sleepImpl }
    ).catch(() => null);
    const fyStartName = String(infoRes?.json?.CompanyInfo?.FiscalYearStartMonth || "").trim().toLowerCase();
    const qbMonthMap = {
      january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
      july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
    };
    if (qbMonthMap[fyStartName]) accountingFyStartMonth = qbMonthMap[fyStartName];

    for (const chunkYms of chunks) {
      const openDateStr = dayBeforeYm_(chunkYms[0]);
      const startDateStr = firstDayOfYm_(chunkYms[0]);
      const endDateStr = lastDayOfYm_(chunkYms[chunkYms.length - 1]);

      const [openRes, multiRes] = await Promise.all([
        fetchQuickBooksWithRetry_(
          `https://quickbooks.api.intuit.com/v3/company/${encodeURIComponent(safeRealmId)}/reports/BalanceSheet?start_date=${encodeURIComponent(openDateStr)}&end_date=${encodeURIComponent(openDateStr)}&minorversion=73`,
          { headers, redirect: "manual" },
          { label: `QB Open BS (${openDateStr})`, fetchImpl: doFetch, sleepImpl }
        ).catch(() => null),
        fetchQuickBooksWithRetry_(
          `https://quickbooks.api.intuit.com/v3/company/${encodeURIComponent(safeRealmId)}/reports/BalanceSheet?start_date=${encodeURIComponent(startDateStr)}&end_date=${encodeURIComponent(endDateStr)}&summarize_column_by=Month&minorversion=73`,
          { headers, redirect: "manual" },
          { label: `QB Multi BS (${startDateStr}..${endDateStr})`, fetchImpl: doFetch, sleepImpl }
        ),
      ]);

      if (!multiRes?.ok) {
        return {
          success: false,
          tool,
          lastError: `Failed to fetch QuickBooks Balance Sheet (${startDateStr}..${endDateStr}, HTTP ${multiRes?.status || "err"}).`,
        };
      }

      const parsed = parseQuickBooksBalanceSheetChunk({
        accountsJson,
        openBsJson: openRes?.ok ? openRes.json : null,
        multiBsJson: multiRes.json,
        monthYms: chunkYms,
        tki,
        accountingFyStartMonth,
      });
      allSnapshots.push(...parsed);
    }
  }

  if (persistToDb && allSnapshots.length > 0) {
    await saveClientBalanceSheetSnapshots(ctx, allSnapshots, { supabase });
  }

  return {
    success: true,
    cached: false,
    tool,
    snapshotsCount: allSnapshots.length,
    snapshots: allSnapshots,
    pulledAt: new Date().toISOString(),
  };
}
