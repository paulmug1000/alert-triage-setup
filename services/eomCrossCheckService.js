/**
 * ============================================================================
 * PURE-RELATIONAL EOM GUIDED CROSS-CHECK SERVICE
 * (services/eomCrossCheckService.js)
 * ============================================================================
 * Single-month, 5-step P&L parity engine for the EoM Cross check workflow:
 *   Step 1: Revenue (Invoice vs P&L sync + Customer/Job phasing check)
 *   Step 2: Direct costs (Unassigned bills, unmapped CoS, unbacked placeholders vs verified phasing)
 *   Step 3: Payroll (PAYE payroll components, EA actual suggestion, employee breakdown)
 *   Step 4: Overheads (Category breakdown, adjacent months, matching supplier bills)
 *   Step 5: Operating profit (10-line bridge & driver links + final sign-off checklist)
 *
 * Strictly pure-relational (zero `sheetsClient` / `googleapis` imports) and
 * strictly server-only. Safe for both Admins and authorized ClientManagers
 * with Rule 13 spreadsheet-free copy when `!isSysAdmin`.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { loadTenantKeyInfo, computeFyCalendar } from "./tenantKeyInfoService.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { checkPhase12Stage2SchemaStatus } from "./phase12SchemaStatus.js";
import { checkEmployeeAdjustmentsSchemaStatus } from "./employeeAdjustmentsSchemaStatus.js";
import { loadIgnoredAccountingItemsForClient } from "./ignoredAccountingItemsService.js";
import { buildIgnoredItemsLookup, findIgnoredAccountingItemMatch } from "../utils/ignoredAccountingItemsHelpers.js";
import { formatClientNameDisplay, isNoClientNamePlaceholder } from "../utils/noClientNameHelpers.js";
import { normalizeDirectCostAppIdKey } from "../utils/portalDirectCostsHelpers.js";
import { toHomeCurrencyFromStoredDbColumn } from "../utils/accountingFx.js";
import { normalizePlCategoryKey } from "./utils/plCategoryHelpers.js";
import { computeSalariesRollups } from "./calcEngine/salariesCalc.js";
import { colIdxForMonth36, evalSafeArithmeticFormula_ } from "./calcEngine/outgoingsCalc.js";
import { computeJobVectors, computeMonthlyClientBreakdown } from "./calcEngine/jobVectors.js";
import {
  CROSS_CHECK_TOLERANCE,
  evaluateClientAccountingCrossCheck,
  parseToYm_,
  parseToIsoDate_,
  convertInvoiceAmountToHome_,
  signedAcctInvAmount_,
  parseCreditNoteMeta_,
  normalizeInvRefKeys_,
  contactNamesOverlap_,
} from "./accountingCrossCheckService.js";
import {
  isPlaceholderInvoice,
  isPlaceholderExpense,
  isUnreconGapExpenseId,
  parseSheetDate,
  sanitizeSpreadsheetTerms,
} from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/eomCrossCheckService.js must never run in browser code."
  );
}

const EOM_REVENUE_CHECKS_STATE_KEY = "eom_revenue_checks_state";
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const LONG_MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function toNum_(v) {
  if (v === null || v === undefined || v === "" || typeof v === "boolean") return 0;
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  let s = String(v).trim();
  if (!s || s.startsWith("#") || s.startsWith("=")) return 0;
  const isParen = /^\(.*\)$/.test(s);
  s = s.replace(/[(),£$€\s]/g, "");
  const n = Number(s);
  if (!Number.isFinite(n)) return 0;
  return isParen ? -Math.abs(n) : n;
}

function createSafeMap_() {
  return Object.create(null);
}

function formatMonthLongLabel_(ym) {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(ym || "").trim());
  if (!m) return String(ym || "");
  return `${LONG_MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

function formatMonthShortLabel_(ym) {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(ym || "").trim());
  if (!m) return String(ym || "");
  return `${SHORT_MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}

function shiftYm_(ym, delta) {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(ym || "").trim());
  if (!m) return "";
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + delta, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

function lastDayOfYm_(ym) {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(ym || "").trim());
  if (!m) return "";
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate();
  return `${m[1]}-${m[2]}-${String(d).padStart(2, "0")}`;
}

function formatGbpSimple_(val, symbol = "£") {
  const n = Number(val) || 0;
  const abs = Math.abs(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${n < -0.004 ? "-" : ""}${symbol}${abs}`;
}

function sanitizeForRole_(text, isSysAdmin) {
  const s = String(text ?? "");
  return isSysAdmin ? s : sanitizeSpreadsheetTerms(s);
}

function cleanRevClientName_(str) {
  if (isNoClientNamePlaceholder(str)) return "";
  return String(str || "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(/(ltd|limited|inc|llc|corp|company|group)$/g, "")
    .trim();
}

function revNamesMatch_(name1, name2) {
  const c1 = cleanRevClientName_(name1);
  const c2 = cleanRevClientName_(name2);
  if (!c1 || !c2) return false;
  if (c1 === c2) return true;
  if (c1.length >= 4 && c2.length >= 4 && (c1.includes(c2) || c2.includes(c1))) return true;
  return false;
}

function findRevSubsetSum_(items, targetAmount, tolerance = 0.05) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const bounded = items.slice(0, 40);
  const allSum = bounded.reduce((s, it) => s + (parseFloat(it.amount) || 0), 0);
  if (Math.abs(allSum - targetAmount) <= tolerance) return bounded;
  const MAX_STEPS = 25000;
  let steps = 0;
  for (let i = 0; i < bounded.length; i++) {
    if (++steps > MAX_STEPS) return null;
    if (Math.abs(bounded[i].amount - targetAmount) <= tolerance) return [bounded[i]];
  }
  for (let i = 0; i < bounded.length; i++) {
    for (let j = i + 1; j < bounded.length; j++) {
      if (++steps > MAX_STEPS) return null;
      if (Math.abs(bounded[i].amount + bounded[j].amount - targetAmount) <= tolerance) {
        return [bounded[i], bounded[j]];
      }
    }
  }
  for (let i = 0; i < bounded.length; i++) {
    for (let j = i + 1; j < bounded.length; j++) {
      for (let k = j + 1; k < bounded.length; k++) {
        if (++steps > MAX_STEPS) return null;
        if (Math.abs(bounded[i].amount + bounded[j].amount + bounded[k].amount - targetAmount) <= tolerance) {
          return [bounded[i], bounded[j], bounded[k]];
        }
      }
    }
  }
  for (let i = 0; i < bounded.length; i++) {
    for (let j = i + 1; j < bounded.length; j++) {
      for (let k = j + 1; k < bounded.length; k++) {
        for (let l = k + 1; l < bounded.length; l++) {
          if (++steps > MAX_STEPS) return null;
          if (Math.abs(bounded[i].amount + bounded[j].amount + bounded[k].amount + bounded[l].amount - targetAmount) <= tolerance) {
            return [bounded[i], bounded[j], bounded[k], bounded[l]];
          }
        }
      }
    }
  }
  return null;
}

/**
 * Pure customer-by-customer revenue matcher mirroring `eomRevenueCheckService.buildRevenueComparison_`
 * verbatim (preserving identical `itemKey`s and `comparisonData` shape for notes & AI explanations).
 */
export function buildEomRevenueComparisonPure(
  accountingItems = [],
  pulseItems = [],
  existingNotes = {},
  targetMonthLabel = ""
) {
  const safeNotes = existingNotes && typeof existingNotes === "object" ? existingNotes : {};
  const getNote = (k) => (k && Object.prototype.hasOwnProperty.call(safeNotes, k) ? safeNotes[k] || {} : {});

  const usedAcct = new Set();
  const usedPulse = new Set();
  const matchedPairs = [];

  // 1. Exact invoice number match
  accountingItems.forEach((a, aIdx) => {
    if (usedAcct.has(aIdx) || !a.invoiceNumber) return;
    const cleanInv = String(a.invoiceNumber).trim().toUpperCase();
    const pIdx = pulseItems.findIndex((p, idx) => {
      if (usedPulse.has(idx)) return false;
      const refStr = `${p.jobName || ""} ${p.description || ""} ${p.code || ""}`.toUpperCase();
      return refStr.includes(cleanInv) && Math.abs(a.amount - p.amount) <= 0.01;
    });
    if (pIdx !== -1) {
      matchedPairs.push({
        id: `pair-${matchedPairs.length + 1}`,
        type: "exact_invoice",
        matchType: "Invoice number match",
        accounting: [a],
        pulse: [pulseItems[pIdx]],
        clientName: pulseItems[pIdx].clientName || a.clientName,
        totalAmount: a.amount,
      });
      usedAcct.add(aIdx);
      usedPulse.add(pIdx);
    }
  });

  // 2. Exact client name + exact amount match (1-to-1)
  accountingItems.forEach((a, aIdx) => {
    if (usedAcct.has(aIdx)) return;
    const pIdx = pulseItems.findIndex((p, idx) => {
      if (usedPulse.has(idx)) return false;
      return revNamesMatch_(a.clientName, p.clientName) && Math.abs(a.amount - p.amount) <= 0.01;
    });
    if (pIdx !== -1) {
      matchedPairs.push({
        id: `pair-${matchedPairs.length + 1}`,
        type: "exact_match",
        matchType: "Exact client & amount match",
        accounting: [a],
        pulse: [pulseItems[pIdx]],
        clientName: pulseItems[pIdx].clientName || a.clientName,
        totalAmount: a.amount,
      });
      usedAcct.add(aIdx);
      usedPulse.add(pIdx);
    }
  });

  // 3. 1 accounting invoice matches sum of multiple Pulse jobs
  accountingItems.forEach((a, aIdx) => {
    if (usedAcct.has(aIdx)) return;
    const candidateIndices = [];
    pulseItems.forEach((p, pIdx) => {
      if (!usedPulse.has(pIdx) && revNamesMatch_(a.clientName, p.clientName)) {
        candidateIndices.push(pIdx);
      }
    });
    if (candidateIndices.length > 1) {
      const candidates = candidateIndices.map((i) => ({ idx: i, amount: pulseItems[i].amount }));
      const subset = findRevSubsetSum_(candidates, a.amount);
      if (subset && subset.length > 1) {
        matchedPairs.push({
          id: `pair-${matchedPairs.length + 1}`,
          type: "multi_pulse",
          matchType: `1 invoice matches ${subset.length} Pulse jobs`,
          accounting: [a],
          pulse: subset.map((s) => pulseItems[s.idx]),
          clientName: a.clientName,
          totalAmount: a.amount,
        });
        usedAcct.add(aIdx);
        subset.forEach((s) => usedPulse.add(s.idx));
      }
    }
  });

  // 4. Multiple accounting invoices match 1 Pulse job
  pulseItems.forEach((p, pIdx) => {
    if (usedPulse.has(pIdx)) return;
    const candidateIndices = [];
    accountingItems.forEach((a, aIdx) => {
      if (!usedAcct.has(aIdx) && revNamesMatch_(a.clientName, p.clientName)) {
        candidateIndices.push(aIdx);
      }
    });
    if (candidateIndices.length > 1) {
      const candidates = candidateIndices.map((i) => ({ idx: i, amount: accountingItems[i].amount }));
      const subset = findRevSubsetSum_(candidates, p.amount);
      if (subset && subset.length > 1) {
        matchedPairs.push({
          id: `pair-${matchedPairs.length + 1}`,
          type: "multi_accounting",
          matchType: `${subset.length} invoices match 1 Pulse job`,
          accounting: subset.map((s) => accountingItems[s.idx]),
          pulse: [p],
          clientName: p.clientName,
          totalAmount: p.amount,
        });
        usedPulse.add(pIdx);
        subset.forEach((s) => usedAcct.add(s.idx));
      }
    }
  });

  // 5. Remaining by client
  const remainingAcctByClient = new Map();
  accountingItems.forEach((a, aIdx) => {
    if (usedAcct.has(aIdx)) return;
    const norm = cleanRevClientName_(a.clientName);
    if (!remainingAcctByClient.has(norm)) remainingAcctByClient.set(norm, { clientName: a.clientName, items: [] });
    remainingAcctByClient.get(norm).items.push(a);
  });

  const remainingPulseByClient = new Map();
  pulseItems.forEach((p, pIdx) => {
    if (usedPulse.has(pIdx)) return;
    const norm = cleanRevClientName_(p.clientName);
    if (!remainingPulseByClient.has(norm)) remainingPulseByClient.set(norm, { clientName: p.clientName, items: [] });
    remainingPulseByClient.get(norm).items.push(p);
  });

  const clientVariances = [];
  remainingPulseByClient.forEach((pulseGroup, pNorm) => {
    let matchedAcctNorm = null;
    for (const aNorm of remainingAcctByClient.keys()) {
      if (revNamesMatch_(pNorm, aNorm)) {
        matchedAcctNorm = aNorm;
        break;
      }
    }
    if (matchedAcctNorm) {
      const acctGroup = remainingAcctByClient.get(matchedAcctNorm);
      const totalAcct = round2_(acctGroup.items.reduce((s, it) => s + (parseFloat(it.amount) || 0), 0));
      const totalPulse = round2_(pulseGroup.items.reduce((s, it) => s + (parseFloat(it.amount) || 0), 0));
      const diff = round2_(totalPulse - totalAcct);
      const varianceKey = `var-${pNorm}`;
      const noteObj = getNote(varianceKey);

      if (Math.abs(diff) <= 0.05) {
        matchedPairs.push({
          id: `pair-${matchedPairs.length + 1}`,
          type: "client_total_match",
          matchType: "Client total match",
          accounting: acctGroup.items,
          pulse: pulseGroup.items,
          clientName: pulseGroup.clientName || acctGroup.clientName,
          totalAmount: totalPulse,
        });
      } else {
        clientVariances.push({
          id: varianceKey,
          itemKey: varianceKey,
          clientName: pulseGroup.clientName || acctGroup.clientName,
          totalPulse,
          totalAccounting: totalAcct,
          appTotal: totalAcct,
          dashTotal: totalPulse,
          difference: diff,
          accounting: acctGroup.items,
          pulse: pulseGroup.items,
          reasonTag: noteObj.reasonTag || "",
          noteText: noteObj.noteText || "",
        });
      }
      remainingAcctByClient.delete(matchedAcctNorm);
      remainingPulseByClient.delete(pNorm);
    }
  });

  clientVariances.sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference));

  const unmatchedAccounting = [];
  remainingAcctByClient.forEach((group) => {
    group.items.forEach((a) => {
      const itemKey = `unrec-acct-${a.id}`;
      const noteObj = getNote(itemKey);
      unmatchedAccounting.push({
        ...a,
        itemKey,
        reasonTag: noteObj.reasonTag || "",
        noteText: noteObj.noteText || "",
      });
    });
  });

  const unmatchedPulse = [];
  remainingPulseByClient.forEach((group) => {
    group.items.forEach((p) => {
      const itemKey = `unrec-pulse-${p.id}`;
      const noteObj = getNote(itemKey);
      unmatchedPulse.push({
        ...p,
        itemKey,
        reasonTag: noteObj.reasonTag || "",
        noteText: noteObj.noteText || "",
      });
    });
  });

  const totalPulseRevenue = round2_(pulseItems.reduce((s, it) => s + (parseFloat(it.amount) || 0), 0));
  const totalAccountingRevenue = round2_(accountingItems.reduce((s, it) => s + (parseFloat(it.amount) || 0), 0));
  const totalVariance = round2_(totalPulseRevenue - totalAccountingRevenue);

  return {
    targetMonthLabel,
    totalPulseRevenue,
    totalAccountingRevenue,
    totalVariance,
    matchedCount: matchedPairs.length,
    discrepancyCount: clientVariances.length + unmatchedAccounting.length + unmatchedPulse.length,
    comparisonData: {
      matchedPairs,
      clientVariances,
      unmatchedAccounting,
      unmatchedPulse,
    },
    notes: safeNotes,
  };
}

function buildCategorySet_(arr = []) {
  const exact = new Set();
  const norm = new Set();
  const add = (val) => {
    const s = String(val || "").trim();
    if (!s) return;
    exact.add(s.toLowerCase());
    const nk1 = normalizePlCategoryKey(s, { fromCoa: false });
    if (nk1) norm.add(nk1);
    const nk2 = normalizePlCategoryKey(s, { fromCoa: true });
    if (nk2) norm.add(nk2);
  };
  for (const item of Array.isArray(arr) ? arr : []) {
    const s = String(item || "").trim();
    if (!s) continue;
    add(s);
    const parts = s.split(/\s+[-–]\s+/);
    if (parts.length === 2 && parts[0].trim().toLowerCase() === parts[1].trim().toLowerCase()) add(parts[0]);
  }
  return { exact, norm };
}

function matchesCategorySet_(name, catSet) {
  const low = String(name || "").trim().toLowerCase();
  if (!low) return false;
  if (catSet.exact.has(low)) return true;
  const nk1 = normalizePlCategoryKey(low, { fromCoa: false });
  if (nk1 && catSet.norm.has(nk1)) return true;
  const nk2 = normalizePlCategoryKey(low, { fromCoa: true });
  return Boolean(nk2 && catSet.norm.has(nk2));
}

function resolveOutgoingMonthVal_(item, ym, calIdx) {
  const ymMap = item?.monthly_ym_amounts && typeof item.monthly_ym_amounts === "object" ? item.monthly_ym_amounts : null;
  const colMap = item?.monthly_amounts && typeof item.monthly_amounts === "object" ? item.monthly_amounts : null;
  let raw;
  if (ymMap && Object.prototype.hasOwnProperty.call(ymMap, ym) && ymMap[ym] !== "" && ymMap[ym] !== null && ymMap[ym] !== undefined) {
    raw = ymMap[ym];
  } else if (colMap && Object.prototype.hasOwnProperty.call(colMap, ym) && colMap[ym] !== "" && colMap[ym] !== null && colMap[ym] !== undefined) {
    raw = colMap[ym];
  } else if (colMap && calIdx >= 0 && calIdx < 36) {
    const ck = String(colIdxForMonth36(calIdx));
    if (Object.prototype.hasOwnProperty.call(colMap, ck)) raw = colMap[ck];
  }
  if (raw === null || raw === undefined || raw === "") return 0;
  if (typeof raw === "string" && raw.trim().startsWith("=")) {
    const ev = evalSafeArithmeticFormula_(raw);
    return round2_(ev !== null ? ev : 0);
  }
  return round2_(toNum_(raw));
}

function isExcludedAccountingStatus_(status) {
  const st = String(status || "").trim().toUpperCase();
  return st === "DRAFT" || st === "DELETED" || st === "VOIDED" || st === "VOID" || st === "SUBMITTED" || st === "CANCELLED" || st === "CANCELED";
}

function isDraftAccountingStatus_(status) {
  const low = String(status || "").trim().toLowerCase();
  return low.includes("draft") || low.includes("awaiting") || low.includes("submitted");
}

function isRealPulseInvoice_(inv) {
  if (!inv) return false;
  const ref = String(inv.invoice_ref || "").trim();
  const st = String(inv.status || "").trim().toLowerCase();
  if (inv.is_placeholder || isPlaceholderInvoice(ref, inv.status)) return false;
  if (st.includes("draft") || st.includes("unsent") || st.includes("void") || st.includes("deleted")) return false;
  return true;
}

/**
 * Matches ALL non-excluded accounting invoices (across all months) to ALL real
 * confirmed Pulse `pulse_job_invoices` (across all months) using the same 4-pass
 * matching rules as `accountingCrossCheckService.buildMonthInvoiceComparison_`.
 */
function buildAllMonthsInvoiceToJobLinks_(acctInvoices = [], jobInvoices = [], jobsById = {}, isQbTool = false) {
  const acctList = [];
  for (const ai of acctInvoices || []) {
    if (isExcludedAccountingStatus_(ai?.status)) continue;
    const rawSub = signedAcctInvAmount_(ai.sub_total, ai);
    const { isCreditNote, allocatedInvoiceNumbers } = parseCreditNoteMeta_(ai);
    const rawNum = String(ai.invoice_number || "").trim();
    const issueIso = parseToIsoDate_(ai.issue_date);
    acctList.push({
      id: ai.id || null,
      externalId: String(ai.external_id || "").trim(),
      invoiceNumber: rawNum,
      contactName: String(ai.contact_name || "").trim(),
      issueDate: issueIso,
      issueYm: parseToYm_(ai.issue_date),
      status: String(ai.status || "").trim(),
      isCreditNote,
      allocatedInvoiceNumbers,
      currencyCode: String(ai.currency_code || "").trim(),
      amountHome: round2_(convertInvoiceAmountToHome_(rawSub, ai, isQbTool)),
      refKeys: normalizeInvRefKeys_(rawNum),
    });
  }

  const pulseList = [];
  for (const inv of jobInvoices || []) {
    const job = jobsById[inv.job_id];
    if (!job) continue;
    if (!isRealPulseInvoice_(inv)) continue;
    const ref = String(inv.invoice_ref || "").trim();
    pulseList.push({
      id: inv.id || null,
      jobId: inv.job_id,
      accountingInvoiceId: inv.accounting_invoice_id || null,
      invoiceRef: ref,
      customerName: String(job.customer_name || "").trim(),
      jobName: String(job.job_name || "").trim(),
      sendDate: parseToIsoDate_(inv.send_date),
      sendYm: parseToYm_(inv.send_date),
      netAmount: round2_(toNum_(inv.amount)),
      rechargedAmount: round2_(toNum_(inv.of_which_recharged)),
      refKeys: normalizeInvRefKeys_(ref),
    });
  }

  // Group Pulse slices by invoiceRef (or accountingInvoiceId) so split invoices match 1 Xero invoice
  const pulseGroups = [];
  const pGroupMap = createSafeMap_();
  let unkeyed = 0;
  for (const p of pulseList) {
    const gKey = p.accountingInvoiceId
      ? `aid:${p.accountingInvoiceId}`
      : p.refKeys.exact
        ? `ref:${p.refKeys.exact}`
        : `idx:${unkeyed++}`;
    if (!PROTOTYPE_KEYS.has(gKey) && (p.accountingInvoiceId || p.refKeys.exact) && pGroupMap[gKey]) {
      const g = pGroupMap[gKey];
      g.netAmount = round2_(g.netAmount + p.netAmount);
      g.rechargedAmount = round2_(g.rechargedAmount + p.rechargedAmount);
      g.slices.push(p);
    } else {
      const g = {
        gKey,
        accountingInvoiceId: p.accountingInvoiceId,
        invoiceRef: p.invoiceRef,
        customerName: p.customerName,
        netAmount: p.netAmount,
        rechargedAmount: p.rechargedAmount,
        refKeys: p.refKeys,
        slices: [p],
      };
      if (!PROTOTYPE_KEYS.has(gKey) && (p.accountingInvoiceId || p.refKeys.exact)) pGroupMap[gKey] = g;
      pulseGroups.push(g);
    }
  }
  // Merge partial-FK null siblings (`ref:<exact>`) into matching `aid:<id>` group sharing the exact same ref
  const aidGroupByRef = new Map();
  for (const g of pulseGroups) {
    if (g.gKey.startsWith("aid:") && g.refKeys?.exact && !aidGroupByRef.has(g.refKeys.exact)) {
      aidGroupByRef.set(g.refKeys.exact, g);
    }
  }
  for (let i = pulseGroups.length - 1; i >= 0; i--) {
    const g = pulseGroups[i];
    if (g.gKey.startsWith("ref:") && g.refKeys?.exact && aidGroupByRef.has(g.refKeys.exact)) {
      const target = aidGroupByRef.get(g.refKeys.exact);
      target.netAmount = round2_(target.netAmount + g.netAmount);
      target.rechargedAmount = round2_(target.rechargedAmount + g.rechargedAmount);
      target.slices.push(...g.slices);
      pulseGroups.splice(i, 1);
    }
  }

  const matchedAcctIdx = new Set();
  const matchedPulseIdx = new Set();
  const acctToJobSlices = new Map(); // acctId (or extId) -> Array<{ slice, acct }>
  const jobToAcctInvoices = new Map(); // jobId -> Array<{ acct, allocatedFeeHome }>

  const linkPair = (pIdx, aIdx) => {
    matchedPulseIdx.add(pIdx);
    matchedAcctIdx.add(aIdx);
    const pg = pulseGroups[pIdx];
    const ai = acctList[aIdx];
    const acctKey = ai.id || ai.externalId || ai.invoiceNumber;
    const totalSliceGross = pg.slices.reduce((s, sl) => s + Math.abs(sl.netAmount), 0);
    for (const sl of pg.slices) {
      const shareRatio = pg.slices.length === 1
        ? 1
        : totalSliceGross > 0.005
          ? Math.abs(sl.netAmount) / totalSliceGross
          : 1 / pg.slices.length;
      const sliceNetHome = round2_(ai.amountHome * shareRatio);
      const sliceRech = round2_(sl.rechargedAmount);
      const sliceFeeHome = round2_(sliceNetHome - sliceRech);

      if (acctKey) {
        if (!acctToJobSlices.has(acctKey)) acctToJobSlices.set(acctKey, []);
        acctToJobSlices.get(acctKey).push({ slice: sl, acct: ai, allocatedFeeHome: sliceFeeHome });
      }
      if (!jobToAcctInvoices.has(sl.jobId)) jobToAcctInvoices.set(sl.jobId, []);
      jobToAcctInvoices.get(sl.jobId).push({
        id: ai.id,
        externalId: ai.externalId,
        invoiceNumber: ai.invoiceNumber,
        issueDate: ai.issueDate,
        issueYm: ai.issueYm,
        contactName: ai.contactName,
        amountHome: sliceNetHome,
        feeHome: sliceFeeHome,
        rechargedAmount: sliceRech,
        isCreditNote: ai.isCreditNote,
      });
    }
  };

  // Pass 1: Direct accounting_invoice_id
  for (let pIdx = 0; pIdx < pulseGroups.length; pIdx++) {
    const pg = pulseGroups[pIdx];
    if (!pg.accountingInvoiceId) continue;
    const aIdx = acctList.findIndex((a, i) => !matchedAcctIdx.has(i) && a.id && a.id === pg.accountingInvoiceId);
    if (aIdx !== -1) linkPair(pIdx, aIdx);
  }

  // Pass 2: Exact or stripped ref match
  for (let pIdx = 0; pIdx < pulseGroups.length; pIdx++) {
    if (matchedPulseIdx.has(pIdx)) continue;
    const pg = pulseGroups[pIdx];
    if (!pg.refKeys.exact && !pg.refKeys.stripped) continue;
    const cands = [];
    for (let aIdx = 0; aIdx < acctList.length; aIdx++) {
      if (matchedAcctIdx.has(aIdx)) continue;
      const a = acctList[aIdx];
      if ((pg.netAmount < -0.005) !== (a.isCreditNote || a.amountHome < -0.005)) continue;
      if (
        (pg.refKeys.exact && a.refKeys.exact && pg.refKeys.exact === a.refKeys.exact) ||
        (pg.refKeys.stripped && a.refKeys.stripped && pg.refKeys.stripped === a.refKeys.stripped)
      ) {
        cands.push(aIdx);
      }
    }
    if (cands.length > 0) {
      cands.sort((i, j) => Math.abs(pg.netAmount - acctList[i].amountHome) - Math.abs(pg.netAmount - acctList[j].amountHome));
      linkPair(pIdx, cands[0]);
    }
  }

  // Pass 3: Right4 ref match
  for (let pIdx = 0; pIdx < pulseGroups.length; pIdx++) {
    if (matchedPulseIdx.has(pIdx)) continue;
    const pg = pulseGroups[pIdx];
    if (!pg.refKeys.right4) continue;
    const cands = [];
    for (let aIdx = 0; aIdx < acctList.length; aIdx++) {
      if (matchedAcctIdx.has(aIdx)) continue;
      const a = acctList[aIdx];
      if ((pg.netAmount < -0.005) !== (a.isCreditNote || a.amountHome < -0.005)) continue;
      if (!a.refKeys.right4 || a.refKeys.right4 !== pg.refKeys.right4) continue;
      const amtOk = Math.abs(pg.netAmount - a.amountHome) <= 1.0;
      const nameOk = contactNamesOverlap_(pg.customerName, a.contactName);
      if (amtOk || nameOk) cands.push({ aIdx, score: (amtOk ? 2 : 0) + (nameOk ? 1 : 0) });
    }
    if (cands.length > 0) {
      cands.sort((c1, c2) => {
        if (c2.score !== c1.score) return c2.score - c1.score;
        return Math.abs(pg.netAmount - acctList[c1.aIdx].amountHome) - Math.abs(pg.netAmount - acctList[c2.aIdx].amountHome);
      });
      linkPair(pIdx, cands[0].aIdx);
    }
  }

  // Pass 4: Exact amount + overlapping contact name
  for (let pIdx = 0; pIdx < pulseGroups.length; pIdx++) {
    if (matchedPulseIdx.has(pIdx)) continue;
    const pg = pulseGroups[pIdx];
    const aIdx = acctList.findIndex(
      (a, i) =>
        !matchedAcctIdx.has(i) &&
        Math.abs(pg.netAmount - a.amountHome) <= 0.05 &&
        contactNamesOverlap_(pg.customerName, a.contactName)
    );
    if (aIdx !== -1) linkPair(pIdx, aIdx);
  }

  const acctMatchedById = new Set();
  for (const aIdx of matchedAcctIdx) {
    const a = acctList[aIdx];
    if (a.id) acctMatchedById.add(a.id);
    if (a.externalId) acctMatchedById.add(`ext:${a.externalId}`);
  }

  return {
    acctToJobSlices,
    jobToAcctInvoices,
    acctMatchedById,
    pulseJobInvoiceToAcct: acctToJobSlices,
  };
}

function buildDeliveryWindowLabel_(job, recYms = []) {
  const sYm = parseToYm_(job?.start_date) || (recYms.length > 0 ? recYms[0] : "");
  const eYm = job?.no_end_date ? "" : (parseToYm_(job?.end_date) || (recYms.length > 0 ? recYms[recYms.length - 1] : ""));
  if (sYm && eYm) {
    if (sYm === eYm) return formatMonthShortLabel_(sYm);
    return `${formatMonthShortLabel_(sYm)} – ${formatMonthShortLabel_(eYm)}`;
  }
  if (sYm && job?.no_end_date) return `${formatMonthShortLabel_(sYm)} – ongoing`;
  if (sYm) return formatMonthShortLabel_(sYm);
  return "";
}

function mapPulseRowQuicklink_(job, isSysAdmin) {
  if (!job) return null;
  const out = {
    jobUuid: job.id || null,
    customerName: String(job.customer_name || "").trim(),
    jobName: String(job.job_name || "").trim(),
    projectCode: String(job.project_code || "").trim(),
    tabName: "Confirmed",
    startDate: parseToIsoDate_(job.start_date) || "",
    endDate: job.no_end_date ? "" : (parseToIsoDate_(job.end_date) || ""),
  };
  if (isSysAdmin && job.sheet_row_num) {
    out.sheetRow = job.sheet_row_num;
  }
  return out;
}

function buildStepVerdictFromStatus_(status) {
  if (status === "aligned") return { label: "Aligned", tone: "success" };
  if (status === "signed_off") return { label: "Signed off", tone: "info" };
  if (status === "explained_timing") return { label: "Phasing verified", tone: "info" };
  if (status === "missing") return { label: "No P&L data", tone: "muted" };
  if (status === "drifted_since_signoff") return { label: "Drifted", tone: "warning" };
  return { label: "Needs review", tone: "danger" };
}

function safeQuery_(promiseLike, fallback = { data: [] }) {
  return Promise.resolve(promiseLike).then(
    (res) => res || fallback,
    () => fallback
  );
}

function convertDirectCostAmountToHome_(rawAmt, dc, isQbTool = false) {
  const amt = toNum_(rawAmt);
  return toHomeCurrencyFromStoredDbColumn(amt, {
    table: "accounting_direct_costs",
    column: "net_amount",
    tool: isQbTool ? "quickbooks" : "xero",
    rate: dc?.currency_rate,
  });
}

function enrichPayrollEmployeeBreakdown_(salariesResult, targetYm, isSysAdmin) {
  const rollups = Array.isArray(salariesResult?.monthlyRollups) ? salariesResult.monthlyRollups : [];
  const mIdx = rollups.findIndex((r) => r?.ym === targetYm);
  if (mIdx < 0) return [];
  const breakdowns = Array.isArray(salariesResult?.employeeBreakdowns) ? salariesResult.employeeBreakdowns : [];
  const rows = [];
  for (const eb of breakdowns) {
    const mEntry = Array.isArray(eb?.months) ? eb.months[mIdx] : null;
    if (!mEntry?.effective) continue;
    const grossSalary = round2_(toNum_(mEntry.effective.salary));
    const eeNic = round2_(toNum_(mEntry.effective.ee_nic));
    const erNic = round2_(toNum_(mEntry.effective.er_nic));
    const erPension = round2_(toNum_(mEntry.effective.er_pension));
    const eePension = round2_(toNum_(mEntry.effective.ee_pension));
    const paye = round2_(toNum_(mEntry.effective.paye));
    const totalCost = round2_(grossSalary + erNic + erPension);
    if (Math.abs(totalCost) < 0.005 && Math.abs(grossSalary) < 0.005) continue;
    const row = {
      employeeUuid: eb.id || eb.employeeName,
      employeeName: String(eb.employeeName || "Employee").trim(),
      deliveryPct: Math.round(toNum_(eb.deliveryPct) * 100),
      grossSalary,
      erNic,
      erPension,
      eeNic,
      eePension,
      paye,
      totalCost,
    };
    if (!isSysAdmin) {
      row.employeeName = sanitizeSpreadsheetTerms(row.employeeName);
    }
    rows.push(row);
  }
  rows.sort((a, b) => Math.abs(b.totalCost) - Math.abs(a.totalCost));
  return rows;
}

/**
 * Evaluates the full 5-step single-month EoM P&L Cross Check for a client and monthKey.
 */
export async function evaluateEomSingleMonthCrossCheck(
  ctx,
  { monthKey = undefined, isSysAdmin = false, supabase = null } = {}
) {
  const sb = supabase || getSupabaseAdmin();
  if (!sb) throw new Error("Supabase is not configured.");
  if (!ctx?.clientId) throw new Error("Client context (clientId) is required.");
  const cleanMonthKey = String(monthKey || "").trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(cleanMonthKey)) {
    throw new Error("Invalid monthKey. Expected YYYY-MM.");
  }

  const targetMonthLabel = formatMonthLongLabel_(cleanMonthKey);
  const monthEndIso = lastDayOfYm_(cleanMonthKey);
  const prevYm = shiftYm_(cleanMonthKey, -1);
  const nextYm = shiftYm_(cleanMonthKey, 1);

  const p12Status = await checkPhase12Stage2SchemaStatus({ supabase: sb }).catch(() => ({
    creditNoteMetaReady: false,
    employeesMetadataReady: false,
  }));
  const acctInvCols = p12Status.creditNoteMetaReady
    ? "id, external_id, invoice_number, contact_name, issue_date, fully_paid_date, status, invoice_type, sub_total, tax_total, total, amount_due, currency_code, currency_rate, record_kind, credit_note_meta, raw_row"
    : "id, external_id, invoice_number, contact_name, issue_date, fully_paid_date, status, invoice_type, sub_total, tax_total, total, amount_due, currency_code, currency_rate, record_kind, raw_row";
  const empCols = p12Status.employeesMetadataReady
    ? "id, sheet_row_num, sort_order, employee_name, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, monthly_overrides, monthly_ym_overrides, metadata, raw_scalars, custom_formulas, field_formulas"
    : "id, sheet_row_num, sort_order, employee_name, fte_salary, fte, start_date, end_date, delivery_pct, student_loan_plan, pension_pct, monthly_overrides, monthly_ym_overrides, raw_scalars, custom_formulas, field_formulas";

  const [
    ccData,
    tki,
    connCfg,
    confirmedJobsRes,
    retainerPeriodsRes,
    jobInvoicesRes,
    jobExpensesRes,
    recognitionsRes,
    acctInvoicesRes,
    acctDirectCostsRes,
    contractorEntriesRes,
    outgoingItemsRes,
    employeesRes,
    nbToFindRes,
    adjStatus,
    ignoredItemsAll,
    revChecksCfgRes,
  ] = await Promise.all([
    evaluateClientAccountingCrossCheck(ctx, { forceIncludeYm: cleanMonthKey, supabase: sb }),
    loadTenantKeyInfo(ctx.clientId, { supabase: sb }).catch(() => ({})),
    loadTenantConnectorConfig(ctx, { supabase: sb }).catch(() => /** @type {Record<string, any>} */ ({})),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_jobs")
        // coupled-select-ok: EoM cross-check uses total job direct_costs only
        .select("id, tab_type, customer_name, job_name, project_code, revenue, direct_costs, recharged_expenses, job_type, start_date, end_date, no_end_date, sheet_row_num")
        .eq("client_id", ctx.clientId)
        .eq("tab_type", "confirmed")
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_retainer_periods")
        .select("id, job_id, retainer_series_id, tab_type, period_index, period_ym, start_date, end_date, revenue, direct_costs, vat_applicable, rate_tier_id, period_status, is_manual_override, billing_group_key, metadata")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ).catch(() => ({ data: [] })),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_job_invoices")
        .select("id, job_id, accounting_invoice_id, amount, invoice_ref, send_date, status, of_which_recharged, cost_month, description, is_placeholder")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_job_expenses")
        .select("id, job_id, accounting_direct_cost_id, description, amount, received_date, status, external_app_id, is_placeholder")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_job_period_recognitions")
        .select("id, job_id, tab_type, is_retainer, period_ym, recognised_revenue, recognised_direct_cost, recharged_amount, invoiced_raised")
        .eq("client_id", ctx.clientId)
        .eq("scenario_id", "base")
        .eq("tab_type", "confirmed")
        .order("id", { ascending: true })
    ).catch(() => ({ data: [] })),
    fetchAllPagedRows(() =>
      sb
        .from("accounting_invoices")
        .select(acctInvCols)
        .eq("client_id", ctx.clientId)
        .eq("record_kind", "invoice")
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("accounting_direct_costs")
        .select("id, external_id, cost_type, source_type, supplier_name, description, account_code, account_name, txn_date, due_date, paid_date, net_amount, vat_amount, gross_amount, status, reference, currency_code, currency_rate")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
    ),
    fetchAllPagedRows(() =>
      sb
        .from("pulse_contractor_entries")
        .select("id, outgoing_item_id, accounting_direct_cost_id, period_ym, external_app_id, amount, description, received_date, payment_date, status, is_placeholder")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
    ).catch(() => ({ data: [] })),
    fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_outgoing_items")
        .select("id, sheet_row_num, section, name, delivery_pct, is_system_row, monthly_amounts, monthly_ym_amounts")
        .eq("client_id", ctx.clientId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    safeQuery_(
      sb
        .from("pulse_employees")
        .select(empCols)
        .eq("client_id", ctx.clientId)
        .order("sheet_row_num", { ascending: true })
        .limit(500)
    ),
    safeQuery_(
      sb
        .from("pulse_nb_to_find")
        .select("salaries_rollups")
        .eq("client_id", ctx.clientId)
        .maybeSingle(),
      { data: null }
    ),
    checkEmployeeAdjustmentsSchemaStatus(sb).catch(() => ({ schemaReady: false })),
    loadIgnoredAccountingItemsForClient(ctx.clientId, { supabase: sb }).catch(() => []),
    safeQuery_(
      sb
        .from("system_config")
        .select("value")
        .eq("key", EOM_REVENUE_CHECKS_STATE_KEY)
        .maybeSingle(),
      { data: null }
    ),
  ]);

  const safeTki = tki || {};
  const currencySymbol = safeTki?.currency_symbol || ccData?.currencySymbol || "£";
  const accountingTool = String(safeTki?.accounting_tool || ccData?.accountingTool || "Accounting").trim();
  const isQbTool = /^(quickbooks|qb|qbo)$/i.test(accountingTool);
  const useGpNo = String(safeTki?.use_gross_profit_method || "").trim().toLowerCase() === "no";
  const isContrDirectCostsMode = String(safeTki?.direct_costs_mode || "Contractors").trim().toLowerCase() === "contractors";

  const confirmedJobs = Array.isArray(confirmedJobsRes?.data) ? confirmedJobsRes.data : [];
  const retainerPeriods = Array.isArray(retainerPeriodsRes?.data) ? retainerPeriodsRes.data : [];
  const jobInvoices = Array.isArray(jobInvoicesRes?.data) ? jobInvoicesRes.data : [];
  const jobExpenses = Array.isArray(jobExpensesRes?.data) ? jobExpensesRes.data : [];
  const recognitions = Array.isArray(recognitionsRes?.data) ? recognitionsRes.data : [];
  const acctInvoices = Array.isArray(acctInvoicesRes?.data) ? acctInvoicesRes.data : [];
  const acctDirectCosts = Array.isArray(acctDirectCostsRes?.data) ? acctDirectCostsRes.data : [];
  const contractorEntries = Array.isArray(contractorEntriesRes?.data) ? contractorEntriesRes.data : [];
  const outgoingItems = Array.isArray(outgoingItemsRes?.data) ? outgoingItemsRes.data : [];
  const employees = Array.isArray(employeesRes?.data) ? employeesRes.data : [];

  const monthEntry = (ccData?.months || []).find((m) => m.ym === cleanMonthKey) || null;
  const drilldown = ccData?.drilldownsByYm?.[cleanMonthKey] || null;
  /** @type {Record<string, any>} */
  const cells = monthEntry?.cells || {};

  // Index Jobs & Outgoing items
  const jobsById = createSafeMap_();
  for (const j of confirmedJobs) {
    if (j?.id) jobsById[j.id] = j;
  }
  const outgoingById = createSafeMap_();
  const outgoingByNormName = createSafeMap_();
  for (const oi of outgoingItems) {
    if (oi?.id) outgoingById[oi.id] = oi;
    if (!oi?.is_system_row && (String(oi?.section || "").toLowerCase() === "expense" || String(oi?.section || "").toLowerCase() === "expenses")) {
      const nk = normalizePlCategoryKey(oi.name) || String(oi.name || "").trim().toLowerCase();
      if (nk && !PROTOTYPE_KEYS.has(nk) && !outgoingByNormName[nk]) outgoingByNormName[nk] = oi;
    }
  }

  // FY Calendar for adjacent month lookups & salaries breakdown fallback
  const fyCount = Math.max(3, Number(safeTki?.fy_count) || 3);
  const fyCalendar = computeFyCalendar(safeTki?.fy_start_date || "", { fyCount });
  const calMonths = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];
  const calIdxByYm = createSafeMap_();
  for (let i = 0; i < calMonths.length; i++) {
    if (calMonths[i]?.ym && !PROTOTYPE_KEYS.has(calMonths[i].ym)) calIdxByYm[calMonths[i].ym] = i;
  }

  // Existing per-customer notes from system_config
  let existingRevNotes = {};
  let revCheckComparedAt = "";
  const storedChecksObj = revChecksCfgRes?.data?.value?.checks;
  if (storedChecksObj && typeof storedChecksObj === "object") {
    const revKey = `${ctx.clientName}::${cleanMonthKey}`;
    const storedRec = Object.prototype.hasOwnProperty.call(storedChecksObj, revKey) ? storedChecksObj[revKey] : null;
    if (storedRec) {
      existingRevNotes = storedRec.notes && typeof storedRec.notes === "object" ? storedRec.notes : {};
      revCheckComparedAt = storedRec.comparedAt || "";
    }
  }

  // Ignored item lookups
  const invFormatRule = String(
    safeTki?.automation_config?.invoiceNumberFormatting ||
    connCfg?.inv_app_list_meta?.headerRows?.[0]?.[5] ||
    ""
  ).trim();
  const ignoredInvoices = (ignoredItemsAll || []).filter((it) => it?.itemType === "invoice");
  const ignoredDirectCosts = (ignoredItemsAll || []).filter((it) => it?.itemType === "direct_cost");
  const ignoredInvLookup = buildIgnoredItemsLookup(ignoredInvoices, "invoice", invFormatRule);
  const ignoredDcLookup = buildIgnoredItemsLookup(ignoredDirectCosts, "direct_cost", "");

  // Prior closed months drift detection (P&L domains only)
  const priorDriftedMonths = [];
  for (const m of ccData?.months || []) {
    if (!m?.ym || m.ym >= cleanMonthKey) continue;
    const driftedKeys = [];
    for (const k of ["operating_profit_residual", "invoiced_vs_acct_revenue", "staff_costs", "overheads_expenses"]) {
      if (m.cells?.[k]?.status === "drifted_since_signoff") driftedKeys.push(k);
    }
    if (driftedKeys.length > 0) {
      priorDriftedMonths.push({
        ym: m.ym,
        label: m.label || formatMonthShortLabel_(m.ym),
        driftedKeys,
      });
    }
  }

  const unmappedAccounts = (drilldown?.unmappedAccounts || []).map((u) => ({
    accountName: sanitizeForRole_(u.accountName, isSysAdmin),
    section: u.section || "",
    amount: round2_(u.amount),
  }));
  const unmappedCosAccounts = unmappedAccounts.filter((u) => String(u.section || "").toLowerCase().includes("cost"));

  // ========================================================================
  // STEP 1: REVENUE (Invoice/P&L Sync + Strict All-Months Phasing Check)
  // ========================================================================
  const allMonthLinks = buildAllMonthsInvoiceToJobLinks_(acctInvoices, jobInvoices, jobsById, isQbTool);

  // Build recognition indexes per job
  const recByJobMonth = new Map(); // jobId -> Map<ym, rev>
  const recYmsByJob = new Map(); // jobId -> sorted ym[]
  const recCumThroughTargetByJob = createSafeMap_();
  const recTotalAllByJob = createSafeMap_();
  const recDcByJobMonth = new Map(); // jobId -> Map<ym, dc>
  for (const r of recognitions) {
    const jid = r?.job_id;
    const ym = String(r?.period_ym || "").trim();
    if (!jid || !ym) continue;
    const rev = round2_(toNum_(r.recognised_revenue));
    const dc = round2_(toNum_(r.recognised_direct_cost));
    if (!recByJobMonth.has(jid)) recByJobMonth.set(jid, new Map());
    recByJobMonth.get(jid).set(ym, round2_((recByJobMonth.get(jid).get(ym) || 0) + rev));
    if (!recDcByJobMonth.has(jid)) recDcByJobMonth.set(jid, new Map());
    recDcByJobMonth.get(jid).set(ym, round2_((recDcByJobMonth.get(jid).get(ym) || 0) + dc));
    if (!recYmsByJob.has(jid)) recYmsByJob.set(jid, new Set());
    if (Math.abs(rev) > 0.005 || Math.abs(dc) > 0.005) recYmsByJob.get(jid).add(ym);
    recTotalAllByJob[jid] = round2_((recTotalAllByJob[jid] || 0) + rev);
    if (ym <= cleanMonthKey) {
      recCumThroughTargetByJob[jid] = round2_((recCumThroughTargetByJob[jid] || 0) + rev);
    }
  }

  // Group placeholder job invoices per job
  const placeholderInvsByJob = new Map();
  const jobInvoicesByJob = new Map();
  for (const inv of jobInvoices) {
    if (!jobsById[inv.job_id]) continue;
    if (!jobInvoicesByJob.has(inv.job_id)) jobInvoicesByJob.set(inv.job_id, []);
    jobInvoicesByJob.get(inv.job_id).push(inv);
    if (!isRealPulseInvoice_(inv)) {
      if (!placeholderInvsByJob.has(inv.job_id)) placeholderInvsByJob.set(inv.job_id, []);
      placeholderInvsByJob.get(inv.job_id).push({
        invoiceRef: String(inv.invoice_ref || "Placeholder").trim(),
        sendDate: parseToIsoDate_(inv.send_date) || "",
        sendYm: parseToYm_(inv.send_date) || "",
        amount: round2_(toNum_(inv.amount)),
        feeAmount: round2_(toNum_(inv.amount) - toNum_(inv.of_which_recharged)),
      });
    }
  }

  // Target-month accounting items (for buildEomRevenueComparisonPure)
  const targetAccountingItems = [];
  const acctItemMetaById = new Map();
  acctInvoices.forEach((ai, idx) => {
    const issueYm = parseToYm_(ai.issue_date);
    if (issueYm !== cleanMonthKey) return;
    const rawStatus = String(ai.status || "").trim();
    const stUp = rawStatus.toUpperCase();
    if (stUp === "DELETED" || stUp === "VOIDED" || stUp === "VOID" || stUp === "CANCELLED" || stUp === "CANCELED") return;
    const isDraft = isDraftAccountingStatus_(rawStatus);
    const { isCreditNote } = parseCreditNoteMeta_(ai);
    const rawSub = signedAcctInvAmount_(ai.sub_total, ai);
    const amtHome = round2_(convertInvoiceAmountToHome_(rawSub, ai, isQbTool));
    const itemId = String(ai.id || ai.external_id || `acct-${idx}`);
    const invNo = String(ai.invoice_number || "").trim() || (isDraft ? "[Draft]" : "");
    const ignoredMatch = findIgnoredAccountingItemMatch(ignoredInvLookup, {
      id: ai.id,
      externalId: ai.external_id,
      invoiceNumber: invNo,
      contactName: ai.contact_name,
      issueDate: parseToIsoDate_(ai.issue_date),
    }, invFormatRule);
    const acctKey = ai.id || ai.external_id || invNo;
    const matchedJobSlices = acctKey ? (allMonthLinks.acctToJobSlices.get(acctKey) || []) : [];

    const item = {
      id: itemId,
      externalId: String(ai.external_id || "").trim(),
      invoiceNumber: invNo,
      clientName: formatClientNameDisplay(ai.contact_name),
      description: isCreditNote ? "Credit note" : "",
      amount: isDraft ? 0 : amtHome,
      draftAmount: isDraft ? Math.abs(amtHome) : 0,
      isDraft,
      isCreditNote,
      status: isDraft ? (rawStatus || "Draft") : (rawStatus || "Authorised"),
      date: parseToIsoDate_(ai.issue_date) || "",
      issueYm,
      isLinkedToConfirmedJob: matchedJobSlices.length > 0,
      isIgnoredInPulse: Boolean(ignoredMatch),
      ignoreReason: ignoredMatch?.ignoreReason || "",
      linkedJobs: matchedJobSlices.map((ms) => mapPulseRowQuicklink_(jobsById[ms.slice.jobId], isSysAdmin)).filter(Boolean),
    };
    targetAccountingItems.push(item);
    acctItemMetaById.set(itemId, item);
  });

  // Target-month Pulse recognised revenue items (prefer Stage 5 recognitions, fallback to computeJobVectors)
  const targetPulseItems = [];
  const [tyStr, tmStr] = cleanMonthKey.split("-");
  const targetYear = Number(tyStr);
  const targetMonth0 = Number(tmStr) - 1;

  if (recognitions.length > 0) {
    let pIdx = 0;
    for (const r of recognitions) {
      if (String(r?.period_ym || "").trim() !== cleanMonthKey) continue;
      const job = jobsById[r.job_id];
      const sales = round2_(toNum_(r.recognised_revenue));
      if (!job || Math.abs(sales) <= 0.005) continue;
      targetPulseItems.push({
        id: `pulse-${pIdx++}`,
        jobUuid: job.id,
        clientName: String(job.customer_name || "").trim(),
        jobName: String(job.job_name || "").trim(),
        projectCode: String(job.project_code || "").trim(),
        type: r.is_retainer ? "Retainer" : "Project",
        isRetainer: Boolean(r.is_retainer),
        amount: sales,
        startDate: parseToIsoDate_(job.start_date) || "",
        endDate: job.no_end_date ? "" : (parseToIsoDate_(job.end_date) || ""),
        noEndDate: Boolean(job.no_end_date),
        ...(isSysAdmin && job.sheet_row_num ? { sheetRow: job.sheet_row_num } : {}),
      });
    }
  } else if (confirmedJobs.length > 0) {
    try {
      const confVecs = computeJobVectors({
        jobs: confirmedJobs,
        invoices: jobInvoices,
        expenses: jobExpenses,
        retainerPeriods,
        tenantKeyInfo: safeTki,
        tabType: "confirmed",
      });
      const bd = computeMonthlyClientBreakdown({
        confirmedVectors: confVecs,
        pipelineVectors: [],
        tenantKeyInfo: safeTki,
        fyCalendar,
      });
      const mIdx = calMonths.findIndex((m) => m?.ym === cleanMonthKey);
      if (mIdx >= 0 && Array.isArray(bd?.[mIdx]?.confirmedItems)) {
        bd[mIdx].confirmedItems.forEach((it, idx) => {
          const client = String(it?.customerName || "").trim();
          const sales = round2_(toNum_(it?.revenue));
          if (Math.abs(sales) <= 0.005) return;
          const job = confirmedJobs.find((j) => j.id === it.jobId || (j.customer_name === client && j.job_name === it.jobName)) || null;
          targetPulseItems.push({
            id: `pulse-${idx}`,
            jobUuid: job?.id || null,
            clientName: client,
            jobName: String(it?.jobName || "").trim(),
            projectCode: String(job?.project_code || "").trim(),
            type: it?.isRetainer ? "Retainer" : "Project",
            isRetainer: Boolean(it?.isRetainer),
            amount: sales,
            startDate: parseToIsoDate_(job?.start_date) || "",
            endDate: job?.no_end_date ? "" : (parseToIsoDate_(job?.end_date) || ""),
            noEndDate: Boolean(job?.no_end_date),
            ...(isSysAdmin && job?.sheet_row_num ? { sheetRow: job.sheet_row_num } : {}),
          });
        });
      }
    } catch {
      // Leave targetPulseItems empty if vectors fail
    }
  }

  // Confirmed invoiced recharged expenses dated in target month
  let rechCounter = 0;
  for (const job of confirmedJobs) {
    const curClient = String(job.customer_name || "").trim();
    const curJob = String(job.job_name || "").trim();
    const jInvs = jobInvoicesByJob.get(job.id) || [];
    for (const inv of jInvs) {
      const rechAmt = round2_(toNum_(inv.of_which_recharged));
      if (Math.abs(rechAmt) <= 0.005 || !isRealPulseInvoice_(inv)) continue;
      let dateMatches = false;
      const sentVal = inv.send_date;
      if (typeof sentVal === "number" && sentVal > 30000 && sentVal < 60000) {
        const d = new Date(Math.round((sentVal - 25569) * 86400 * 1000));
        dateMatches = d.getUTCFullYear() === targetYear && d.getUTCMonth() === targetMonth0;
      } else if (sentVal) {
        const parsedD = parseSheetDate(sentVal);
        if (parsedD && parsedD.getFullYear() === targetYear && parsedD.getMonth() === targetMonth0) {
          dateMatches = true;
        } else if (parseToYm_(sentVal) === cleanMonthKey) {
          dateMatches = true;
        }
      }
      if (!dateMatches) continue;
      rechCounter++;
      targetPulseItems.push({
        id: `pulse-rech-${rechCounter}`,
        jobUuid: job.id,
        clientName: curClient,
        jobName: curJob ? `${curJob} (recharged expenses)` : "Recharged expenses",
        projectCode: String(job.project_code || "").trim(),
        type: "Recharged expenses",
        isRechargedExpense: true,
        rechargedInvoiceRef: String(inv.invoice_ref || "").trim(),
        amount: rechAmt,
        startDate: parseToIsoDate_(job.start_date) || "",
        endDate: job.no_end_date ? "" : (parseToIsoDate_(job.end_date) || ""),
        ...(isSysAdmin && job.sheet_row_num ? { sheetRow: job.sheet_row_num } : {}),
      });
    }
  }

  const rawComp = buildEomRevenueComparisonPure(
    targetAccountingItems,
    targetPulseItems,
    existingRevNotes,
    targetMonthLabel
  );

  // Strict all-months phasing classifier on every non-matched row
  const classifyCustomerRevenueRow = (acctItems = [], pulseItems = [], rowType = "variance") => {
    const linkedPhasingInvoices = [];
    const linkedPhasingJobs = [];
    const seenInvKeys = new Set();
    const seenJobIds = new Set();
    const reasons = [];

    let hasDraft = false;
    let hasUnassignedAcctInv = false;
    let hasPulseJobNotInAcct = false;
    let hasOngoingPlaceholderOnly = false;
    let hasRecExceedsInvoiced = false;
    let hasCompletedLifetimeMismatch = false;
    let hasUnmatchedRecharged = false;

    for (const a of acctItems) {
      if (a.isDraft) {
        hasDraft = true;
        reasons.push(`Draft invoice ${a.invoiceNumber || "(unnumbered)"} (${formatGbpSimple_(a.draftAmount, currencySymbol)}) is not yet posted in ${accountingTool}.`);
      } else if (!a.isLinkedToConfirmedJob) {
        hasUnassignedAcctInv = true;
        reasons.push(
          a.isIgnoredInPulse
            ? `Invoice ${a.invoiceNumber} is marked ignored in Pulse${a.ignoreReason ? ` (${a.ignoreReason})` : ""}.`
            : `Invoice ${a.invoiceNumber} (${formatGbpSimple_(a.amount, currencySymbol)}) in ${accountingTool} is not assigned to a Confirmed job in Pulse.`
        );
      } else {
        for (const lj of a.linkedJobs || []) {
          if (lj.jobUuid && !seenJobIds.has(lj.jobUuid)) {
            seenJobIds.add(lj.jobUuid);
            linkedPhasingJobs.push(lj);
          }
        }
        const ik = a.invoiceNumber || a.id;
        if (ik && !seenInvKeys.has(ik)) {
          seenInvKeys.add(ik);
          linkedPhasingInvoices.push({
            invoiceNumber: a.invoiceNumber,
            externalId: a.externalId || "",
            issueYm: a.issueYm || cleanMonthKey,
            amount: a.amount,
          });
        }
      }
    }

    for (const p of pulseItems) {
      if (p.isRechargedExpense) {
        const jobBacked = p.jobUuid ? (allMonthLinks.jobToAcctInvoices.get(p.jobUuid) || []) : [];
        const matchedRef = jobBacked.find((bi) => {
          const r1 = normalizeInvRefKeys_(p.rechargedInvoiceRef);
          const r2 = normalizeInvRefKeys_(bi.invoiceNumber);
          return (r1.exact && r1.exact === r2.exact) || (r1.stripped && r1.stripped === r2.stripped);
        });
        if (!matchedRef) {
          hasUnmatchedRecharged = true;
          reasons.push(`Recharged expenses on "${p.jobName}" (${formatGbpSimple_(p.amount, currencySymbol)}) are not matched to an accounting invoice.`);
        }
        continue;
      }

      const job = p.jobUuid ? jobsById[p.jobUuid] : null;
      const backedInvs = p.jobUuid ? (allMonthLinks.jobToAcctInvoices.get(p.jobUuid) || []) : [];
      const totalRealBackedFee = round2_(backedInvs.reduce((s, bi) => s + (Number(bi.feeHome) || 0), 0));
      const placeholders = p.jobUuid ? (placeholderInvsByJob.get(p.jobUuid) || []) : [];
      const recCum = p.jobUuid ? round2_(recCumThroughTargetByJob[p.jobUuid] || p.amount) : round2_(p.amount);
      const recTotalAll = p.jobUuid ? round2_(recTotalAllByJob[p.jobUuid] || p.amount) : round2_(p.amount);
      const endIso = job && !job.no_end_date ? parseToIsoDate_(job.end_date) : "";
      const endedByTarget = Boolean(endIso && endIso <= monthEndIso);

      const recYms = p.jobUuid && recYmsByJob.has(p.jobUuid)
        ? [...recYmsByJob.get(p.jobUuid)].sort()
        : [];
      const windowLabel = buildDeliveryWindowLabel_(job || p, recYms);

      if (job && !seenJobIds.has(job.id)) {
        seenJobIds.add(job.id);
        linkedPhasingJobs.push(mapPulseRowQuicklink_(job, isSysAdmin));
      }
      for (const bi of backedInvs) {
        const ik = bi.invoiceNumber || bi.id;
        if (ik && !seenInvKeys.has(ik)) {
          seenInvKeys.add(ik);
          linkedPhasingInvoices.push({
            invoiceNumber: bi.invoiceNumber,
            externalId: bi.externalId || "",
            issueYm: bi.issueYm,
            amount: bi.feeHome,
          });
        }
      }

      // STRICT RULE: Zero real backed accounting invoice => ALWAYS discrepancy!
      if (totalRealBackedFee <= 0.01) {
        hasPulseJobNotInAcct = true;
        const nextPh = placeholders.find((ph) => ph.sendYm && ph.sendYm >= cleanMonthKey) || placeholders[0] || null;
        if (!endedByTarget && nextPh) {
          hasOngoingPlaceholderOnly = true;
          reasons.push(
            `"${p.jobName}" recognises ${formatGbpSimple_(p.amount, currencySymbol)} in ${formatMonthShortLabel_(cleanMonthKey)} with no real invoice in ${accountingTool} yet (placeholder scheduled ${nextPh.sendYm ? formatMonthShortLabel_(nextPh.sendYm) : "later"}).`
          );
        } else {
          reasons.push(
            `"${p.jobName}" recognises ${formatGbpSimple_(p.amount, currencySymbol)} in ${formatMonthShortLabel_(cleanMonthKey)} with no matching real invoice in ${accountingTool}.`
          );
        }
      } else if (recCum > totalRealBackedFee + CROSS_CHECK_TOLERANCE) {
        hasRecExceedsInvoiced = true;
        reasons.push(
          `"${p.jobName}" has recognised ${formatGbpSimple_(recCum, currencySymbol)} through ${formatMonthShortLabel_(cleanMonthKey)}, exceeding synced ${accountingTool} invoices (${formatGbpSimple_(totalRealBackedFee, currencySymbol)}).`
        );
      } else if (endedByTarget && Math.abs(recTotalAll - totalRealBackedFee) > CROSS_CHECK_TOLERANCE) {
        hasCompletedLifetimeMismatch = true;
        reasons.push(
          `Completed job "${p.jobName}"${windowLabel ? ` (${windowLabel})` : ""} recognised ${formatGbpSimple_(recTotalAll, currencySymbol)} lifetime vs ${formatGbpSimple_(totalRealBackedFee, currencySymbol)} invoiced in ${accountingTool}.`
        );
      }
    }

    const isDiscrepancy =
      hasDraft ||
      hasUnassignedAcctInv ||
      hasPulseJobNotInAcct ||
      hasRecExceedsInvoiced ||
      hasCompletedLifetimeMismatch ||
      hasUnmatchedRecharged;

    if (isDiscrepancy) {
      let discrepancyKind = "other";
      let discrepancyBadge = "Needs review";
      if (hasPulseJobNotInAcct) {
        discrepancyKind = "pulse_job_not_in_accounting";
        discrepancyBadge = hasOngoingPlaceholderOnly
          ? "Unbilled in accounting — placeholder future"
          : "In Pulse — no invoice in accounting";
      } else if (hasDraft) {
        discrepancyKind = "draft_accounting";
        discrepancyBadge = "Unposted draft";
      } else if (hasUnassignedAcctInv) {
        discrepancyKind = "unassigned_accounting_invoice";
        discrepancyBadge = "In accounting — not on a Pulse job";
      } else if (hasRecExceedsInvoiced) {
        discrepancyKind = "recognition_exceeds_accounting_invoices";
        discrepancyBadge = "Recognition exceeds invoiced";
      } else if (hasCompletedLifetimeMismatch) {
        discrepancyKind = "completed_job_lifetime_mismatch";
        discrepancyBadge = "Completed job mismatch";
      } else if (hasUnmatchedRecharged) {
        discrepancyKind = "unmatched_recharged_expense";
        discrepancyBadge = "Unmatched recharged expense";
      }
      return {
        phasingCategory: "discrepancy",
        discrepancyKind,
        discrepancyBadge,
        phasingExplanation: sanitizeForRole_(reasons.join(" "), isSysAdmin),
        linkedPhasingInvoices,
        linkedPhasingJobs,
      };
    }

    // Verified job phasing backed by real accounting invoices!
    const explanationParts = [];
    if (acctItems.length > 0 && pulseItems.length > 0) {
      const invSummary = acctItems.map((a) => `${a.invoiceNumber || "Invoice"} (${formatGbpSimple_(a.amount, currencySymbol)})`).join(", ");
      const jobSummary = linkedPhasingJobs
        .map((lj) => {
          const recYms = lj.jobUuid && recYmsByJob.has(lj.jobUuid) ? [...recYmsByJob.get(lj.jobUuid)].sort() : [];
          const win = buildDeliveryWindowLabel_(lj, recYms);
          return `"${lj.jobName}"${win ? ` (${win})` : ""}`;
        })
        .join(", ");
      explanationParts.push(
        `Invoiced ${invSummary} in ${formatMonthShortLabel_(cleanMonthKey)} against ${jobSummary || "multi-month delivery"}; cumulative recognition is covered by real ${accountingTool} invoices.`
      );
    } else if (acctItems.length > 0 && rowType === "unmatched_accounting") {
      const jobSummary = linkedPhasingJobs
        .map((lj) => {
          const recYms = lj.jobUuid && recYmsByJob.has(lj.jobUuid) ? [...recYmsByJob.get(lj.jobUuid)].sort() : [];
          const win = buildDeliveryWindowLabel_(lj, recYms);
          return `"${lj.jobName}"${win ? ` (${win})` : ""}`;
        })
        .join(", ");
      explanationParts.push(
        `Billed in ${formatMonthShortLabel_(cleanMonthKey)} on confirmed job ${jobSummary || ""} — revenue is recognised in its delivery month(s).`
      );
    } else if (pulseItems.length > 0 && rowType === "unmatched_pulse") {
      const invSummary = linkedPhasingInvoices
        .map((bi) => `${bi.invoiceNumber} (${formatMonthShortLabel_(bi.issueYm)}, ${formatGbpSimple_(bi.amount, currencySymbol)})`)
        .join(", ");
      explanationParts.push(
        `Recognised in ${formatMonthShortLabel_(cleanMonthKey)} and already backed by real ${accountingTool} invoice(s): ${invSummary}.`
      );
    } else {
      explanationParts.push(`Backed by real synced ${accountingTool} invoices across delivery months.`);
    }

    return {
      phasingCategory: "explained_phasing",
      discrepancyKind: "",
      discrepancyBadge: "Explained by phasing",
      phasingExplanation: sanitizeForRole_(explanationParts.join(" "), isSysAdmin),
      linkedPhasingInvoices,
      linkedPhasingJobs,
    };
  };

  const enrichedClientVariances = (rawComp.comparisonData.clientVariances || []).map((v) => ({
    ...v,
    ...classifyCustomerRevenueRow(v.accounting || [], v.pulse || [], "variance"),
  }));
  const enrichedUnmatchedAcct = (rawComp.comparisonData.unmatchedAccounting || []).map((a) => ({
    ...a,
    ...classifyCustomerRevenueRow([a], [], "unmatched_accounting"),
  }));
  const enrichedUnmatchedPulse = (rawComp.comparisonData.unmatchedPulse || []).map((p) => ({
    ...p,
    ...classifyCustomerRevenueRow([], [p], "unmatched_pulse"),
  }));

  const allClassifiedRows = [
    ...enrichedClientVariances,
    ...enrichedUnmatchedAcct,
    ...enrichedUnmatchedPulse,
  ];
  const openDiscrepancyRows = allClassifiedRows.filter((r) => r.phasingCategory === "discrepancy");
  const unnotedDiscrepancyRows = openDiscrepancyRows.filter((r) => !String(r.reasonTag || "").trim() && !String(r.noteText || "").trim());
  const explainedPhasingRows = allClassifiedRows.filter((r) => r.phasingCategory === "explained_phasing");

  // Part A: Invoice vs Accounting P&L Sync (enriched with quicklinks)
  const invDet = drilldown?.invoicedRevenueDetail || null;
  const invCell = cells.invoiced_vs_acct_revenue || { status: "missing", pulseAmount: 0, accountingAmount: null, variance: null };
  const pulseInvJobLookup = createSafeMap_();
  for (const inv of jobInvoices) {
    const job = jobsById[inv.job_id];
    if (!job) continue;
    const refLow = String(inv.invoice_ref || "").trim().toLowerCase();
    if (refLow && !PROTOTYPE_KEYS.has(refLow) && !pulseInvJobLookup[refLow]) {
      pulseInvJobLookup[refLow] = job;
    }
  }
  const invoicePlSync = {
    status: invCell.status,
    pulseAmount: round2_(invCell.pulseAmount),
    accountingAmount: invCell.accountingAmount !== null && invCell.accountingAmount !== undefined ? round2_(invCell.accountingAmount) : null,
    variance: invCell.variance !== null && invCell.variance !== undefined ? round2_(invCell.variance) : null,
    signoff: invCell.signoff || null,
    driftFromSignoff: invCell.driftFromSignoff || 0,
    isSummaryRevenueMode: Boolean(invDet?.isSummaryRevenueMode),
    pulseInvoicedNet: round2_(invDet?.pulseInvoicedNet || 0),
    accountingInvoicesNet: round2_(invDet?.accountingInvoicesNet || 0),
    pulseVsAcctInvoicesDiff: round2_(invDet?.pulseVsAcctInvoicesDiff || 0),
    accountingPlRevenue: round2_(invDet?.accountingPlRevenue || 0),
    nonInvoicePlRevenue: round2_(invDet?.nonInvoicePlRevenue || 0),
    ignoredAccountingOnlyCount: invDet?.ignoredAccountingOnlyCount || 0,
    ignoredAccountingOnlyTotal: round2_(invDet?.ignoredAccountingOnlyTotal || 0),
    accountingOnlyInvoices: (invDet?.accountingOnlyInvoices || []).map((ai) => ({
      ...ai,
      invoiceNo: ai.invoiceNumber,
      contactName: sanitizeForRole_(ai.contactName, isSysAdmin),
    })),
    pulseOnlyInvoices: (invDet?.pulseOnlyInvoices || []).map((pi) => {
      const refLow = String(pi.invoiceRef || "").trim().toLowerCase();
      const job = refLow && !PROTOTYPE_KEYS.has(refLow) ? pulseInvJobLookup[refLow] : null;
      return {
        ...pi,
        invoiceNo: pi.invoiceRef,
        job: mapPulseRowQuicklink_(job, isSysAdmin),
      };
    }),
    amountMismatches: (invDet?.amountMismatches || []).map((mm) => {
      const refLow = String(mm.pulseRef || mm.invoiceNumber || "").trim().toLowerCase();
      const job = refLow && !PROTOTYPE_KEYS.has(refLow) ? pulseInvJobLookup[refLow] : null;
      return {
        ...mm,
        invoiceNo: mm.invoiceNumber || mm.pulseRef,
        job: mapPulseRowQuicklink_(job, isSysAdmin),
      };
    }),
    plIncomeAccounts: (invDet?.plIncomeAccounts || []).map((acc) => ({
      ...acc,
      accountName: sanitizeForRole_(acc.accountName, isSysAdmin),
    })),
  };

  // Completed jobs ending on or before target month with lifetime mismatch
  const completedJobIssues = (ccData?.completedJobAudit?.issues || [])
    .filter((ji) => !ji.endDate || ji.endDate <= monthEndIso)
    .map((ji) => ({
      ...ji,
      jobUuid: ji.jobId,
      ...(isSysAdmin && jobsById[ji.jobId]?.sheet_row_num ? { sheetRow: jobsById[ji.jobId].sheet_row_num } : {}),
    }));
  const unsignedCompletedIssues = completedJobIssues.filter(
    (ji) => ji.status === "unexplained_variance" || ji.status === "drifted_since_signoff"
  );

  let step1Status = "aligned";
  const hasRevPlVariance =
    invCell.status === "unexplained_variance" || invCell.status === "drifted_since_signoff";
  if (invCell.status === "missing") {
    step1Status = unnotedDiscrepancyRows.length > 0 ? "needs_attention" : "missing";
  } else if (hasRevPlVariance || unnotedDiscrepancyRows.length > 0 || unsignedCompletedIssues.length > 0) {
    step1Status = invCell.status === "drifted_since_signoff" ? "drifted_since_signoff" : "needs_attention";
  } else if (
    invCell.status === "signed_off" ||
    openDiscrepancyRows.length > 0 ||
    completedJobIssues.some((ji) => ji.status === "signed_off")
  ) {
    step1Status = "signed_off";
  } else if (explainedPhasingRows.length > 0) {
    step1Status = "explained_timing";
  }

  // ========================================================================
  // STEP 2: DIRECT COSTS (Discrepancies vs Verified Real-Bill Phasing)
  // ========================================================================
  const accMapTki = safeTki?.accounting_category_mappings && typeof safeTki.accounting_category_mappings === "object"
    ? safeTki.accounting_category_mappings
    : {};
  const contractorSet = buildCategorySet_(safeTki?.contractor_categories || []);
  const passthroughSet = buildCategorySet_(safeTki?.passthrough_categories || []);
  const otherCosSet = buildCategorySet_(accMapTki.otherCostOfSale || []);
  const depSet = buildCategorySet_(accMapTki.depreciation || []);
  const staffCosSet = buildCategorySet_([...(accMapTki.cosStaffCosts || []), ...(accMapTki.nonCosStaffCosts || [])]);

  const isDirectCostAccount_ = (dc) => {
    const accName = String(dc?.account_name || "").trim();
    const cType = String(dc?.cost_type || "").trim().toLowerCase();
    if (!accName) return cType === "contractor" || cType === "passthrough" || cType === "direct_cost";
    if (matchesCategorySet_(accName, depSet) || /\bdepreciation\b/i.test(accName)) return false;
    if (
      matchesCategorySet_(accName, staffCosSet) &&
      !matchesCategorySet_(accName, contractorSet) &&
      !/\b(sub[\s-]?contractors?|freelanc(?:er|e)s?)\b/i.test(accName)
    ) {
      return false;
    }
    if (
      matchesCategorySet_(accName, contractorSet) ||
      matchesCategorySet_(accName, passthroughSet) ||
      matchesCategorySet_(accName, otherCosSet) ||
      /\b(sub[\s-]?contractors?|freelanc(?:er|e)s?|cost of sales|direct cost)\b/i.test(accName)
    ) {
      return true;
    }
    // Check Pulse delivery % > 0 on matching expense row
    const nk = normalizePlCategoryKey(accName) || accName.toLowerCase();
    const matchOi = nk && !PROTOTYPE_KEYS.has(nk) ? outgoingByNormName[nk] : null;
    if (!useGpNo && matchOi && toNum_(matchOi.delivery_pct) > 0.001) return true;
    return cType === "contractor" || cType === "passthrough" || cType === "direct_cost";
  };

  // Index accounting_direct_costs by id & normalized external_id
  const dcById = createSafeMap_();
  const dcByExtKey = new Map();
  for (const dc of acctDirectCosts) {
    if (dc?.id) dcById[dc.id] = dc;
    const ek = normalizeDirectCostAppIdKey(dc?.external_id);
    if (ek && !dcByExtKey.has(ek)) dcByExtKey.set(ek, dc);
  }

  // Index contractor entries & job expenses by accounting bill
  const ceByDcId = new Map();
  const ceByExtKey = new Map();
  for (const ce of contractorEntries) {
    const isPh = Boolean(ce?.is_placeholder || isUnreconGapExpenseId(ce?.external_app_id) || isPlaceholderExpense(ce?.external_app_id, ce?.description, ce?.status));
    if (isPh) continue;
    if (ce.accounting_direct_cost_id) {
      if (!ceByDcId.has(ce.accounting_direct_cost_id)) ceByDcId.set(ce.accounting_direct_cost_id, []);
      ceByDcId.get(ce.accounting_direct_cost_id).push(ce);
    }
    const ek = normalizeDirectCostAppIdKey(ce.external_app_id);
    if (ek) {
      if (!ceByExtKey.has(ek)) ceByExtKey.set(ek, []);
      ceByExtKey.get(ek).push(ce);
    }
  }

  const jeByDcId = new Map();
  const jeByExtKey = new Map();
  for (const je of jobExpenses) {
    if (!jobsById[je.job_id]) continue;
    const isPh = Boolean(je?.is_placeholder || isPlaceholderExpense(je?.external_app_id, je?.description, je?.status));
    if (isPh) continue;
    if (je.accounting_direct_cost_id) {
      if (!jeByDcId.has(je.accounting_direct_cost_id)) jeByDcId.set(je.accounting_direct_cost_id, []);
      jeByDcId.get(je.accounting_direct_cost_id).push(je);
    }
    const ek = normalizeDirectCostAppIdKey(je.external_app_id);
    if (ek) {
      if (!jeByExtKey.has(ek)) jeByExtKey.set(ek, []);
      jeByExtKey.get(ek).push(je);
    }
  }

  const makeExpenseQuicklink_ = (dc, amountHome) => ({
    expenseId: String(dc.external_id || dc.id || "").replace(/^#/, "").trim(),
    id: dc.id || null,
    externalId: String(dc.external_id || "").trim(),
    supplierName: sanitizeForRole_(dc.supplier_name || "Unknown supplier", isSysAdmin),
    accountName: sanitizeForRole_(dc.account_name || "", isSysAdmin),
    description: sanitizeForRole_(dc.description || "", isSysAdmin),
    reference: String(dc.reference || "").trim(),
    txnDate: parseToIsoDate_(dc.txn_date) || "",
    txnYm: parseToYm_(dc.txn_date) || "",
    status: String(dc.status || "").trim(),
    amountHome,
  });

  const unassignedAccountingBills = [];
  /** @type {Record<string, any>[]} */
  const billsDatedThisMonthPhasedElsewhere = [];
  const ignoredBills = [];

  for (const dc of acctDirectCosts) {
    if (isExcludedAccountingStatus_(dc.status)) continue;
    const txnYm = parseToYm_(dc.txn_date);
    if (txnYm !== cleanMonthKey) continue;
    if (!isDirectCostAccount_(dc)) continue;

    const amtHome = convertDirectCostAmountToHome_(dc.net_amount, dc, isQbTool);
    if (Math.abs(amtHome) < 0.005) continue;

    const ek = normalizeDirectCostAppIdKey(dc.external_id);
    const linkedCe = [
      ...(ceByDcId.get(dc.id) || []),
      ...(ek ? (ceByExtKey.get(ek) || []) : []),
    ].filter((v, idx, arr) => arr.findIndex((x) => x.id === v.id) === idx);
    const linkedJe = [
      ...(jeByDcId.get(dc.id) || []),
      ...(ek ? (jeByExtKey.get(ek) || []) : []),
    ].filter((v, idx, arr) => arr.findIndex((x) => x.id === v.id) === idx);

    const ignoredMatch = findIgnoredAccountingItemMatch(ignoredDcLookup, {
      id: dc.id,
      externalId: dc.external_id,
      partyName: dc.supplier_name,
      description: dc.description,
      txnDate: parseToIsoDate_(dc.txn_date),
    }, "");

    if (ignoredMatch) {
      ignoredBills.push({
        ...makeExpenseQuicklink_(dc, amtHome),
        ignoreReason: sanitizeForRole_(ignoredMatch.ignoreReason || "", isSysAdmin),
      });
      continue;
    }

    if (linkedCe.length === 0 && linkedJe.length === 0) {
      unassignedAccountingBills.push(makeExpenseQuicklink_(dc, amtHome));
      continue;
    }

    // Check if assigned to a DIFFERENT delivery month (or spread across multi-month job)
    const outsideCe = linkedCe.filter((ce) => {
      const ceYm = parseToYm_(ce.period_ym) || parseToYm_(ce.received_date);
      return ceYm && ceYm !== cleanMonthKey;
    });
    const outsideJe = linkedJe.filter((je) => {
      const job = jobsById[je.job_id];
      const recYms = recYmsByJob.has(je.job_id) ? [...recYmsByJob.get(je.job_id)].sort() : [];
      if (recYms.length > 1) return true;
      if (recYms.length === 1 && recYms[0] !== cleanMonthKey) return true;
      const startYm = parseToYm_(job?.start_date);
      const endYm = job?.no_end_date ? "" : parseToYm_(job?.end_date);
      return Boolean((startYm && endYm && startYm !== endYm) || (startYm && startYm !== cleanMonthKey));
    });

    if (outsideCe.length > 0) {
      const ce = outsideCe[0];
      const oi = outgoingById[ce.outgoing_item_id] || null;
      const assignedYm = parseToYm_(ce.period_ym) || parseToYm_(ce.received_date);
      billsDatedThisMonthPhasedElsewhere.push({
        ...makeExpenseQuicklink_(dc, amtHome),
        phaseKind: "contractor",
        targetDeliveryYm: assignedYm,
        contractorName: String(oi?.name || "Contractor").trim(),
        outgoingItemUuid: ce.outgoing_item_id || null,
        monthLabel: formatMonthShortLabel_(assignedYm),
        explanation: `${formatGbpSimple_(amtHome, currencySymbol)} bill from ${dc.supplier_name || "supplier"} dated ${parseToIsoDate_(dc.txn_date) || cleanMonthKey} is assigned to ${formatMonthShortLabel_(assignedYm)} delivery under ${oi?.name || "Contractors"}.`,
        ...(isSysAdmin && oi?.sheet_row_num ? { sheetRow: oi.sheet_row_num } : {}),
      });
    } else if (outsideJe.length > 0) {
      const je = outsideJe[0];
      const job = jobsById[je.job_id];
      const recYms = recYmsByJob.has(je.job_id) ? [...recYmsByJob.get(je.job_id)].sort() : [];
      const win = buildDeliveryWindowLabel_(job, recYms);
      const recDcInTarget = round2_(recDcByJobMonth.get(je.job_id)?.get(cleanMonthKey) || 0);
      billsDatedThisMonthPhasedElsewhere.push({
        ...makeExpenseQuicklink_(dc, amtHome),
        phaseKind: "job",
        job: mapPulseRowQuicklink_(job, isSysAdmin),
        recDcInTarget,
        explanation: `${formatGbpSimple_(amtHome, currencySymbol)} bill from ${dc.supplier_name || "supplier"} dated ${parseToIsoDate_(dc.txn_date) || cleanMonthKey} is linked to "${job?.job_name || "job"}"${win ? ` (${win})` : ""}.`,
      });
    }
  }

  // Earlier / later bills recognised in THIS month
  const billsDatedOtherMonthsRecognisedHere = /** @type {Record<string, any>[]} */ ([]);
  const seenOtherBillKeys = new Set();

  for (const ce of contractorEntries) {
    const ceYm = parseToYm_(ce.period_ym) || parseToYm_(ce.received_date);
    if (ceYm !== cleanMonthKey) continue;
    const isPh = Boolean(ce?.is_placeholder || isUnreconGapExpenseId(ce?.external_app_id) || isPlaceholderExpense(ce?.external_app_id, ce?.description, ce?.status));
    if (isPh) continue;
    const ek = normalizeDirectCostAppIdKey(ce.external_app_id);
    const dc = (ce.accounting_direct_cost_id && dcById[ce.accounting_direct_cost_id]) || (ek ? dcByExtKey.get(ek) : null) || null;
    if (!dc) continue;
    const dcYm = parseToYm_(dc.txn_date);
    if (!dcYm || dcYm === cleanMonthKey) continue;
    const bKey = `ce:${ce.id}`;
    if (seenOtherBillKeys.has(bKey)) continue;
    seenOtherBillKeys.add(bKey);
    const oi = outgoingById[ce.outgoing_item_id] || null;
    const amtHome = convertDirectCostAmountToHome_(dc.net_amount, dc, isQbTool);
    billsDatedOtherMonthsRecognisedHere.push({
      ...makeExpenseQuicklink_(dc, amtHome),
      phaseKind: "contractor",
      targetDeliveryYm: cleanMonthKey,
      contractorName: String(oi?.name || "Contractor").trim(),
      outgoingItemUuid: ce.outgoing_item_id || null,
      monthLabel: formatMonthShortLabel_(cleanMonthKey),
      explanation: `${formatGbpSimple_(amtHome, currencySymbol)} bill from ${dc.supplier_name || "supplier"} dated ${formatMonthShortLabel_(dcYm)} is recognised in ${formatMonthShortLabel_(cleanMonthKey)} delivery under ${oi?.name || "Contractors"}.`,
      ...(isSysAdmin && oi?.sheet_row_num ? { sheetRow: oi.sheet_row_num } : {}),
    });
  }

  for (const je of jobExpenses) {
    const job = jobsById[je.job_id];
    if (!job) continue;
    const isPh = Boolean(je?.is_placeholder || isPlaceholderExpense(je?.external_app_id, je?.description, je?.status));
    if (isPh) continue;
    const recDcInTarget = recDcByJobMonth.get(je.job_id)?.get(cleanMonthKey) || 0;
    if (Math.abs(recDcInTarget) <= 0.01) continue;
    const ek = normalizeDirectCostAppIdKey(je.external_app_id);
    const dc = (je.accounting_direct_cost_id && dcById[je.accounting_direct_cost_id]) || (ek ? dcByExtKey.get(ek) : null) || null;
    if (!dc) continue;
    const dcYm = parseToYm_(dc.txn_date);
    if (!dcYm || dcYm === cleanMonthKey) continue;
    const bKey = `je:${je.id}`;
    if (seenOtherBillKeys.has(bKey)) continue;
    seenOtherBillKeys.add(bKey);
    const amtHome = convertDirectCostAmountToHome_(dc.net_amount, dc, isQbTool);
    billsDatedOtherMonthsRecognisedHere.push({
      ...makeExpenseQuicklink_(dc, amtHome),
      phaseKind: "job",
      job: mapPulseRowQuicklink_(job, isSysAdmin),
      recDcInTarget: round2_(recDcInTarget),
      explanation: `${formatGbpSimple_(amtHome, currencySymbol)} bill from ${dc.supplier_name || "supplier"} dated ${formatMonthShortLabel_(dcYm)} is phased into "${job.job_name}" (${formatGbpSimple_(recDcInTarget, currencySymbol)} direct cost in ${formatMonthShortLabel_(cleanMonthKey)}).`,
    });
  }

  // Unbacked Pulse placeholder / forecast direct costs in target month
  const unbackedPulsePlaceholders = [];
  for (const ce of contractorEntries) {
    const ceYm = parseToYm_(ce.period_ym) || parseToYm_(ce.received_date);
    if (ceYm !== cleanMonthKey) continue;
    const isPh = Boolean(ce?.is_placeholder || isUnreconGapExpenseId(ce?.external_app_id) || isPlaceholderExpense(ce?.external_app_id, ce?.description, ce?.status));
    if (!isPh) continue;
    const amt = round2_(toNum_(ce.amount));
    if (Math.abs(amt) <= 1.0) continue;
    const oi = outgoingById[ce.outgoing_item_id] || null;
    unbackedPulsePlaceholders.push({
      id: `ph-ce-${ce.id}`,
      kind: "contractor",
      outgoingItemUuid: ce.outgoing_item_id || null,
      contractorName: String(oi?.name || "Contractor").trim(),
      periodYm: cleanMonthKey,
      monthLabel: formatMonthShortLabel_(cleanMonthKey),
      appId: String(ce.external_app_id || "PLACEHOLDER").trim(),
      description: sanitizeForRole_(ce.description || oi?.name || "Forecast contractor cost", isSysAdmin),
      amount: amt,
      recDate: parseToIsoDate_(ce.received_date) || "",
      ...(isSysAdmin && oi?.sheet_row_num ? { sheetRow: oi.sheet_row_num } : {}),
    });
  }

  for (const je of jobExpenses) {
    const job = jobsById[je.job_id];
    if (!job) continue;
    const isPh = Boolean(je?.is_placeholder || isPlaceholderExpense(je?.external_app_id, je?.description, je?.status));
    if (!isPh) continue;
    const jeYm = parseToYm_(je.received_date);
    const recDcInTarget = recDcByJobMonth.get(je.job_id)?.get(cleanMonthKey) || 0;
    if (jeYm !== cleanMonthKey && Math.abs(recDcInTarget) <= 0.01) continue;
    const amt = round2_(toNum_(je.amount));
    if (Math.abs(amt) <= 1.0) continue;
    unbackedPulsePlaceholders.push({
      id: `ph-je-${je.id}`,
      kind: "job",
      job: mapPulseRowQuicklink_(job, isSysAdmin),
      description: sanitizeForRole_(je.description || "Forecast job direct cost", isSysAdmin),
      amount: amt,
      recDate: parseToIsoDate_(je.received_date) || "",
    });
  }

  unassignedAccountingBills.sort((a, b) => Math.abs(b.amountHome) - Math.abs(a.amountHome));
  unbackedPulsePlaceholders.sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));

  const subCell = cells.subcontractors_phasing || { status: "missing", pulseAmount: 0, accountingAmount: null, variance: null };
  const dcCell = cells.direct_costs_billed || { status: "missing", pulseAmount: 0, accountingAmount: null, variance: null };
  const totalPulseDirectCosts = round2_(
    toNum_(subCell.pulseAmount) + (useGpNo ? 0 : toNum_(dcCell.pulseAmount))
  );
  const totalAcctDirectCosts =
    subCell.accountingAmount === null && dcCell.accountingAmount === null
      ? null
      : round2_(toNum_(subCell.accountingAmount) + (useGpNo ? 0 : toNum_(dcCell.accountingAmount)));
  const totalDirectCostsVariance =
    totalAcctDirectCosts === null ? null : round2_(totalPulseDirectCosts - totalAcctDirectCosts);

  const verifiedPhasedItemsCount =
    billsDatedThisMonthPhasedElsewhere.length +
    billsDatedOtherMonthsRecognisedHere.length +
    ignoredBills.length;

  let verifiedPhasingNetEstimate = 0;
  const countedJobRecDc = new Set();
  for (const it of billsDatedThisMonthPhasedElsewhere) {
    if (it.phaseKind === "job" && it.job?.jobUuid) {
      const recPart = countedJobRecDc.has(it.job.jobUuid) ? 0 : toNum_(it.recDcInTarget);
      countedJobRecDc.add(it.job.jobUuid);
      verifiedPhasingNetEstimate = round2_(verifiedPhasingNetEstimate + recPart - toNum_(it.amountHome));
    } else {
      verifiedPhasingNetEstimate = round2_(verifiedPhasingNetEstimate - toNum_(it.amountHome));
    }
  }
  for (const it of billsDatedOtherMonthsRecognisedHere) {
    if (it.phaseKind === "job" && it.job?.jobUuid) {
      const recPart = countedJobRecDc.has(it.job.jobUuid) ? 0 : toNum_(it.recDcInTarget);
      countedJobRecDc.add(it.job.jobUuid);
      verifiedPhasingNetEstimate = round2_(verifiedPhasingNetEstimate + recPart);
    } else {
      verifiedPhasingNetEstimate = round2_(verifiedPhasingNetEstimate + toNum_(it.amountHome));
    }
  }
  for (const ib of ignoredBills) {
    verifiedPhasingNetEstimate = round2_(verifiedPhasingNetEstimate - toNum_(ib.amountHome));
  }

  const hasStep2Signoff = Boolean(subCell.signoff || dcCell.signoff);
  const hasItemLevelStep2Discrepancies =
    unmappedCosAccounts.length > 0 ||
    unassignedAccountingBills.length > 0 ||
    unbackedPulsePlaceholders.length > 0;
  const unexplainedCosPlVariance =
    monthEntry?.hasPl &&
    totalDirectCostsVariance !== null &&
    !hasItemLevelStep2Discrepancies &&
    Math.abs(totalDirectCostsVariance - verifiedPhasingNetEstimate) > CROSS_CHECK_TOLERANCE
      ? round2_(totalDirectCostsVariance - verifiedPhasingNetEstimate)
      : 0;
  const hasStep2Discrepancies =
    hasItemLevelStep2Discrepancies || Math.abs(unexplainedCosPlVariance) > CROSS_CHECK_TOLERANCE;

  let step2Status = "aligned";
  if (subCell.status === "missing" && dcCell.status === "missing") {
    step2Status = hasStep2Discrepancies ? "needs_attention" : "missing";
  } else if (hasStep2Discrepancies && !hasStep2Signoff) {
    step2Status = "needs_attention";
  } else if (subCell.status === "drifted_since_signoff" || dcCell.status === "drifted_since_signoff") {
    step2Status = "drifted_since_signoff";
  } else if (hasStep2Signoff) {
    step2Status = "signed_off";
  } else if (verifiedPhasedItemsCount > 0) {
    step2Status = "explained_timing";
  }

  // ========================================================================
  // STEP 3: PAYROLL (PAYE components, EA suggestion, employee breakdown)
  // ========================================================================
  const staffCell = cells.staff_costs || { status: "missing", pulseAmount: 0, accountingAmount: null, variance: null };
  const staffDet = drilldown?.staffDetail || null;

  let employeeBreakdownRows = [];
  if (employees.length > 0 && calMonths.length > 0) {
    try {
      const rawSalRollupsMeta = nbToFindRes?.data?.salaries_rollups && typeof nbToFindRes.data.salaries_rollups === "object"
        ? nbToFindRes.data.salaries_rollups
        : {};
      const liveEmployeeAdjustments = adjStatus?.schemaReady
        ? await safeQuery_(
            sb
              .from("pulse_employee_adjustments")
              .select("id, client_id, scope, employee_id, sheet_row_num, adjustment_type, label, start_date, end_date, enabled, config")
              .eq("client_id", ctx.clientId)
              .eq("scope", "live")
              .eq("enabled", true)
              .limit(500)
          ).then((r) => (Array.isArray(r?.data) ? r.data : []))
        : [];
      const { loadClientEmployeeTermsBundle } = await import("./employeeTermsAndDividendsSchemaStatus.js");
      const etb = await loadClientEmployeeTermsBundle(sb, ctx.clientId).catch(() => ({ terms: [] }));
      const liveEmployeeTerms = Array.isArray(etb?.terms) ? etb.terms : [];
      const salRes = computeSalariesRollups({
        employees,
        employeeTerms: liveEmployeeTerms,
        tenantKeyInfo: safeTki,
        fyCalendar,
        eaActualsByYm: rawSalRollupsMeta?.eaActualsByYm || {},
        eaOpeningBalance: rawSalRollupsMeta?.eaOpeningBalance ?? null,
        salaryIncreaseRules: Array.isArray(rawSalRollupsMeta?.salaryIncreaseRules) ? rawSalRollupsMeta.salaryIncreaseRules : [],
        employeeAdjustments: liveEmployeeAdjustments,
        statutoryRecoveryActualsByYm: rawSalRollupsMeta?.statutoryRecoveryActualsByYm || {},
      });
      employeeBreakdownRows = enrichPayrollEmployeeBreakdown_(salRes, cleanMonthKey, isSysAdmin);
    } catch {
      employeeBreakdownRows = [];
    }
  }

  const payrollData = {
    status: staffCell.status,
    pulseAmount: round2_(staffCell.pulseAmount),
    accountingAmount: staffCell.accountingAmount !== null && staffCell.accountingAmount !== undefined ? round2_(staffCell.accountingAmount) : null,
    variance: staffCell.variance !== null && staffCell.variance !== undefined ? round2_(staffCell.variance) : null,
    signoff: staffCell.signoff || null,
    driftFromSignoff: staffCell.driftFromSignoff || 0,
    pulseDivsInPl: round2_(staffDet?.pulseDivsInPl || 0),
    pulseContractorsTotal: round2_(staffDet?.pulseContractorsTotal || 0),
    accountingPayrollStaffRaw: round2_(staffDet?.accountingPayrollStaffRaw || 0),
    payrollComponentComparison: staffDet?.payrollComponentComparison || null,
    accountingStaffAccounts: (staffDet?.accountingStaffAccounts || []).map((sa) => ({
      ...sa,
      accountName: sanitizeForRole_(sa.accountName, isSysAdmin),
    })),
    staffNonOpReclassification: staffDet?.staffNonOpReclassification || null,
    employeeBreakdownRows,
  };

  // ========================================================================
  // STEP 4: OVERHEADS (Category breakdown, adjacent months, matching bills)
  // ========================================================================
  const ohCell = cells.overheads_expenses || { status: "missing", pulseAmount: 0, accountingAmount: null, variance: null };
  const targetCalIdx = Object.prototype.hasOwnProperty.call(calIdxByYm, cleanMonthKey) ? calIdxByYm[cleanMonthKey] : -1;
  const prevCalIdx = Object.prototype.hasOwnProperty.call(calIdxByYm, prevYm) ? calIdxByYm[prevYm] : -1;
  const nextCalIdx = Object.prototype.hasOwnProperty.call(calIdxByYm, nextYm) ? calIdxByYm[nextYm] : -1;

  // Group target-month bills by normalized account name for Overhead category quicklinks
  const billsByNormCat = new Map();
  for (const dc of acctDirectCosts) {
    if (isExcludedAccountingStatus_(dc.status)) continue;
    if (parseToYm_(dc.txn_date) !== cleanMonthKey) continue;
    const accName = String(dc.account_name || "").trim();
    if (!accName) continue;
    const amtHome = convertDirectCostAmountToHome_(dc.net_amount, dc, isQbTool);
    const ql = makeExpenseQuicklink_(dc, amtHome);
    for (const nk of [normalizePlCategoryKey(accName, { fromCoa: false }), normalizePlCategoryKey(accName, { fromCoa: true }), accName.toLowerCase()]) {
      if (!nk || PROTOTYPE_KEYS.has(nk)) continue;
      if (!billsByNormCat.has(nk)) billsByNormCat.set(nk, []);
      const list = billsByNormCat.get(nk);
      if (!list.some((x) => x.id === ql.id && x.expenseId === ql.expenseId)) list.push(ql);
    }
  }

  const overheadCategories = (drilldown?.overheadCategoryRows || []).map((cat) => {
    const rawName = String(cat.category || "").trim();
    const nk1 = normalizePlCategoryKey(rawName, { fromCoa: false });
    const nk2 = normalizePlCategoryKey(rawName, { fromCoa: true });
    const rawLow = rawName.toLowerCase();
    const oi =
      (nk1 && !PROTOTYPE_KEYS.has(nk1) && outgoingByNormName[nk1]) ||
      (nk2 && !PROTOTYPE_KEYS.has(nk2) && outgoingByNormName[nk2]) ||
      (rawLow && !PROTOTYPE_KEYS.has(rawLow) && outgoingByNormName[rawLow]) ||
      null;
    const delPct = oi ? (useGpNo ? 0 : Math.max(0, Math.min(1, toNum_(oi.delivery_pct)))) : 0;
    const ohFactor = 1 - delPct;
    const matchedBills =
      (nk1 && billsByNormCat.get(nk1)) ||
      (nk2 && billsByNormCat.get(nk2)) ||
      billsByNormCat.get(rawLow) ||
      [];
    const variance = round2_(cat.variance);
    return {
      categoryKey: oi?.id || nk1 || rawLow,
      outgoingItemUuid: oi?.id || null,
      category: sanitizeForRole_(rawName, isSysAdmin),
      deliveryPct: Math.round(delPct * 100),
      pulseAmount: round2_(cat.pulseAmount),
      accountingPlAmount: round2_(cat.accountingPlAmount ?? cat.accountingAmount),
      reconAdjustmentAmount: round2_(cat.reconAdjustmentAmount || 0),
      yeJournalAdjustmentAmount: round2_(cat.yeJournalAdjustmentAmount || 0),
      accountingAmount: round2_(cat.accountingAmount),
      variance,
      isAligned: Math.abs(variance) <= CROSS_CHECK_TOLERANCE,
      prevMonthPulse: oi ? round2_(resolveOutgoingMonthVal_(oi, prevYm, prevCalIdx) * ohFactor) : null,
      targetMonthPulse: oi ? round2_(resolveOutgoingMonthVal_(oi, cleanMonthKey, targetCalIdx) * ohFactor) : round2_(cat.pulseAmount),
      nextMonthPulse: oi ? round2_(resolveOutgoingMonthVal_(oi, nextYm, nextCalIdx) * ohFactor) : null,
      prevMonthLabel: formatMonthShortLabel_(prevYm),
      nextMonthLabel: formatMonthShortLabel_(nextYm),
      matchingBills: matchedBills.slice(0, 25),
      ...(isSysAdmin && oi?.sheet_row_num ? { sheetRow: oi.sheet_row_num } : {}),
    };
  });

  const mismatchedCategories = overheadCategories.filter((c) => !c.isAligned);
  const alignedCategories = overheadCategories.filter((c) => c.isAligned);

  const overheadsData = {
    status: ohCell.status,
    pulseAmount: round2_(ohCell.pulseAmount),
    accountingAmount: ohCell.accountingAmount !== null && ohCell.accountingAmount !== undefined ? round2_(ohCell.accountingAmount) : null,
    variance: ohCell.variance !== null && ohCell.variance !== undefined ? round2_(ohCell.variance) : null,
    signoff: ohCell.signoff || null,
    driftFromSignoff: ohCell.driftFromSignoff || 0,
    reconAdjustmentsSummary: drilldown?.reconAdjustmentsSummary || null,
    reclassifiedCosOverheads: (drilldown?.reclassifiedCosOverheads || []).map((rc) => ({
      ...rc,
      accountName: sanitizeForRole_(rc.accountName, isSysAdmin),
    })),
    mismatchedCategories,
    alignedCategories,
    totalCategoriesCount: overheadCategories.length,
  };

  // ========================================================================
  // STEP 5: OPERATING PROFIT & BRIDGE
  // ========================================================================
  const opCell = cells.operating_profit_residual || { status: "missing", pulseAmount: 0, accountingAmount: null, variance: null };
  const bridgeRows = [
    { key: "acct_net_profit", label: "Accounting net profit (P&L)", amount: round2_(cells.acct_net_profit?.accountingAmount) },
    { key: "structural_exclusions", label: "Add back: corp tax, depreciation & non-operating items", amount: round2_(cells.structural_exclusions?.accountingAmount) },
    { key: "acct_adjusted_op_profit", label: "Accounting operating profit (adjusted)", amount: round2_(cells.acct_adjusted_op_profit?.accountingAmount), highlight: true },
    { key: "rev_phasing_bridge", label: "Revenue phasing shift (recognised minus invoiced)", amount: round2_(cells.rev_phasing_bridge?.pulseAmount) },
    { key: "cos_phasing_bridge", label: "Direct cost phasing shift (billed minus recognised)", amount: round2_(cells.cos_phasing_bridge?.pulseAmount) },
    { key: "subcontractor_phasing_bridge", label: "Subcontractor phasing shift (billed minus delivery)", amount: round2_(cells.subcontractor_phasing_bridge?.pulseAmount) },
    { key: "commission_phasing_bridge", label: "Commission phasing shift", amount: round2_(cells.commission_phasing_bridge?.pulseAmount) },
    { key: "recon_pl_adjustments", label: "Cashflow recon P&L adjustments", amount: round2_(cells.recon_pl_adjustments?.pulseAmount) },
    { key: "pulse_structural_deductions", label: "Less: dividends-in-lieu-of-salary & scheduled depreciation", amount: round2_(cells.pulse_structural_deductions?.pulseAmount) },
    { key: "expected_pulse_op_profit", label: "Expected Pulse operating profit", amount: round2_(cells.expected_pulse_op_profit?.accountingAmount), highlight: true },
    { key: "actual_pulse_op_profit", label: "Actual Pulse operating profit", amount: round2_(cells.actual_pulse_op_profit?.pulseAmount), highlight: true },
  ];

  const invRevVar = round2_(invCell.variance || 0);
  const payeVar = round2_(staffCell.variance || 0);
  const ohVar = round2_(ohCell.variance || 0);
  const residualVar = opCell.variance !== null && opCell.variance !== undefined ? round2_(opCell.variance) : 0;
  const otherProfitDiff = round2_(residualVar - (-invRevVar + payeVar + ohVar));

  const profitDrivers = [
    {
      key: "invoiced_vs_acct_revenue",
      step: 1,
      label: invoicePlSync.isSummaryRevenueMode
        ? "Recognised revenue vs accounting P&L income"
        : "Invoiced revenue vs accounting P&L income",
      profitImpact: round2_(-invRevVar),
      variance: invRevVar,
      isAligned: Math.abs(invRevVar) <= CROSS_CHECK_TOLERANCE,
    },
    {
      key: "staff_costs",
      step: 3,
      label: "PAYE payroll (Pulse vs accounting P&L)",
      profitImpact: payeVar,
      variance: payeVar,
      isAligned: Math.abs(payeVar) <= CROSS_CHECK_TOLERANCE,
    },
    {
      key: "overheads_expenses",
      step: 4,
      label: "Overheads & expenses (incl. recon adjustments)",
      profitImpact: ohVar,
      variance: ohVar,
      isAligned: Math.abs(ohVar) <= CROSS_CHECK_TOLERANCE,
    },
  ];

  const operatingProfitData = {
    status: opCell.status,
    actualPulseOpProfit: round2_(opCell.pulseAmount),
    expectedPulseOpProfit: opCell.accountingAmount !== null && opCell.accountingAmount !== undefined ? round2_(opCell.accountingAmount) : null,
    variance: opCell.variance !== null && opCell.variance !== undefined ? round2_(opCell.variance) : null,
    acctNetProfit: round2_(cells.acct_net_profit?.accountingAmount),
    signoff: opCell.signoff || null,
    driftFromSignoff: opCell.driftFromSignoff || 0,
    bridgeRows,
    drivers: profitDrivers,
    otherProfitDiff,
    handledDifferently: monthEntry?.handledDifferently
      ? {
          corpTax: monthEntry.handledDifferently.corpTax,
          depreciation: monthEntry.handledDifferently.depreciation,
          nonOperatingIncome: monthEntry.handledDifferently.nonOperatingIncome,
          nonOperatingExpenses: monthEntry.handledDifferently.nonOperatingExpenses,
        }
      : null,
  };

  // Overall 5-step summary checklist
  const stepChecklist = [
    { step: 1, key: "revenue", label: "Revenue", status: step1Status, ...buildStepVerdictFromStatus_(step1Status) },
    { step: 2, key: "direct_costs", label: "Direct costs", status: step2Status, ...buildStepVerdictFromStatus_(step2Status) },
    { step: 3, key: "payroll", label: "Payroll", status: payrollData.status, ...buildStepVerdictFromStatus_(payrollData.status) },
    { step: 4, key: "overheads", label: "Overheads", status: overheadsData.status, ...buildStepVerdictFromStatus_(overheadsData.status) },
    { step: 5, key: "operating_profit", label: "Operating profit", status: operatingProfitData.status, ...buildStepVerdictFromStatus_(operatingProfitData.status) },
  ];
  const stepsNeedingReviewCount = stepChecklist.filter(
    (s) => s.status === "needs_attention" || s.status === "drifted_since_signoff"
  ).length;

  return {
    clientId: ctx.clientId,
    clientName: ctx.clientName,
    accountingTool,
    currencySymbol,
    tolerance: CROSS_CHECK_TOLERANCE,
    monthKey: cleanMonthKey,
    targetMonthLabel,
    comparedAt: revCheckComparedAt || ccData?.plLastSyncedAt || "",
    plLastSyncedAt: ccData?.plLastSyncedAt || "",
    preflight: {
      monthKey: cleanMonthKey,
      targetMonthLabel,
      hasPl: Boolean(monthEntry?.hasPl),
      isMonthMarkedActual: monthEntry ? monthEntry.isActualFlag !== false : false,
      periodFlag: monthEntry?.periodFlag || "Forecast",
      unmappedAccounts,
      unmappedCosAccounts,
      priorDriftedMonths,
    },
    stepChecklist,
    stepsNeedingReviewCount,
    allStepsReadyForSignoff: Boolean(monthEntry?.hasPl && stepsNeedingReviewCount === 0),
    steps: {
      revenue: {
        status: step1Status,
        invoicePlSync,
        customerComparison: {
          clientName: ctx.clientName,
          monthKey: cleanMonthKey,
          targetMonthLabel,
          comparedAt: revCheckComparedAt || new Date().toISOString(),
          totalPulseRevenue: rawComp.totalPulseRevenue,
          totalAccountingRevenue: rawComp.totalAccountingRevenue,
          totalVariance: rawComp.totalVariance,
          matchedCount: rawComp.matchedCount,
          discrepancyCount: openDiscrepancyRows.length,
          unnotedDiscrepancyCount: unnotedDiscrepancyRows.length,
          explainedPhasingCount: explainedPhasingRows.length,
          comparisonData: {
            matchedPairs: rawComp.comparisonData.matchedPairs,
            clientVariances: enrichedClientVariances,
            unmatchedAccounting: enrichedUnmatchedAcct,
            unmatchedPulse: enrichedUnmatchedPulse,
          },
          notes: rawComp.notes,
        },
        completedJobIssues,
      },
      directCosts: {
        status: step2Status,
        useGpNo,
        isContrDirectCostsMode,
        pulseAmount: totalPulseDirectCosts,
        accountingAmount: totalAcctDirectCosts,
        variance: totalDirectCostsVariance,
        subcontractorsCell: {
          status: subCell.status,
          pulseAmount: round2_(subCell.pulseAmount),
          accountingAmount: subCell.accountingAmount !== null && subCell.accountingAmount !== undefined ? round2_(subCell.accountingAmount) : null,
          variance: subCell.variance !== null && subCell.variance !== undefined ? round2_(subCell.variance) : null,
          signoff: subCell.signoff || null,
        },
        directCostsCell: {
          status: dcCell.status,
          pulseAmount: round2_(dcCell.pulseAmount),
          accountingAmount: dcCell.accountingAmount !== null && dcCell.accountingAmount !== undefined ? round2_(dcCell.accountingAmount) : null,
          variance: dcCell.variance !== null && dcCell.variance !== undefined ? round2_(dcCell.variance) : null,
          signoff: dcCell.signoff || null,
        },
        discrepancies: {
          unmappedCosAccounts,
          unassignedAccountingBills,
          unbackedPulsePlaceholders,
          unexplainedCosPlVariance,
        },
        explainedPhasing: {
          billsDatedThisMonthPhasedElsewhere,
          billsDatedOtherMonthsRecognisedHere,
          ignoredBills,
        },
      },
      payroll: payrollData,
      overheads: overheadsData,
      operatingProfit: operatingProfitData,
    },
  };
}
