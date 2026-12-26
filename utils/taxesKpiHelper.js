/**
 * ============================================================================
 * TAXES KPI & PULSE LABEL HELPERS (`utils/taxesKpiHelper.js`)
 * ============================================================================
 * Pure, client- & server-safe helpers for the unified Pulse & PMA Taxes view:
 *   - Plain-English Pulse section titles & row label mapping
 *   - Coordinate-free, note-free, role-safe KPI summary calculation
 *   - 4 `PerformanceKpiCard`-shaped cards for the Pulse Taxes view
 *
 * Verbatim Transfers mode math (`AGENTS.md` Rule 14):
 *   Matches `services/calcEngine/statementsCalc.js`:
 *   Transfers made in `todayYm` set aside the previous month's (`m - 1`)
 *   confirmed-only VAT owed (`VAT!R8` accrual / `VAT!R22` cash) and confirmed
 *   Corporation tax (`Performance!R63`), plus any `transfers_rebalance` leg
 *   scheduled for `todayYm`.
 *
 * Zero server imports. Zero spreadsheet coordinates exposed in KPI output.
 * ============================================================================
 */

import { formatMoney as universalFormatMoney } from "../services/deepDiveHelper.js";
import { resolveCalendarFyLabel, sanitizeInternalFyPeriodLabel } from "./fyLabelHelper.js";

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const YM_RE = /^\d{4}-\d{2}$/;
const BANK_INTEREST_INFLOW_RE = /\b(?:gross\s+|net\s+|credit\s+|bank\s+|savings\s+|deposit\s+)?interest(?:\s+(?:received|earned|paid|income|credit))?\b|\bint(?:erest)?\s*(?:rec|paid|cr)\b/i;

/**
 * Pure detector for bank interest received transactions so tax-reserve inflow
 * auto-detection ignores small monthly savings-account interest credits.
 */
export function isBankInterestInflow({
  contactName = "",
  reference = "",
  descriptions = [],
  accountNames = [],
  accountCodes = [],
  interestAccountCodes = null,
} = {}) {
  const candidates = [
    contactName,
    reference,
    ...(Array.isArray(descriptions) ? descriptions : []),
    ...(Array.isArray(accountNames) ? accountNames : []),
  ];
  for (const val of candidates) {
    const s = String(val || "").trim();
    if (s && BANK_INTEREST_INFLOW_RE.test(s)) return true;
  }
  if (interestAccountCodes && interestAccountCodes.size > 0 && Array.isArray(accountCodes)) {
    for (const code of accountCodes) {
      const clean = String(code || "").trim().toLowerCase();
      if (clean && interestAccountCodes.has(clean)) return true;
    }
  }
  return false;
}

function round2_(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) || Math.abs(r) < 0.005 ? 0 : r;
}

function getCurrentLocalYm_() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === "year")?.value || "";
  const m = parts.find((p) => p.type === "month")?.value || "";
  if (/^\d{4}$/.test(y) && /^\d{2}$/.test(m)) return `${y}-${m}`;
  return new Date().toISOString().slice(0, 7);
}

function parseYm_(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month1 = Number(m[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month1) || month1 < 1 || month1 > 12) return null;
  return { year, month1, absMonth: year * 12 + (month1 - 1) };
}

function absMonthToYm_(abs) {
  if (typeof abs !== "number" || !Number.isFinite(abs)) return "";
  const year = Math.floor(abs / 12);
  const month0 = ((abs % 12) + 12) % 12;
  return `${year}-${String(month0 + 1).padStart(2, "0")}`;
}

function addMonthsToYm_(ym, delta) {
  const p = parseYm_(ym);
  if (!p) return "";
  return absMonthToYm_(p.absMonth + Number(delta || 0));
}

function formatYmShort_(ym) {
  const p = parseYm_(ym);
  if (!p) return String(ym || "");
  return `${SHORT_MONTHS[p.month1 - 1]} ${String(p.year).slice(-2)}`;
}

function formatYmMonthYear_(ym) {
  const p = parseYm_(ym);
  if (!p) return String(ym || "");
  return `${SHORT_MONTHS[p.month1 - 1]} ${p.year}`;
}

/**
 * Formats an ISO calendar date (`YYYY-MM-DD`) in UK display format (e.g. `7 Feb 2027`).
 */
export function formatUkFullDate(isoDate) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(isoDate || "").trim());
  if (!m) return String(isoDate || "");
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  if (monthIdx < 0 || monthIdx > 11 || !Number.isInteger(day) || day < 1 || day > 31) {
    return String(isoDate || "");
  }
  return `${day} ${SHORT_MONTHS[monthIdx]} ${m[1]}`;
}

/**
 * Computes the standard UK statutory HMRC due date for a VAT quarter or Corporation tax FY:
 *   - VAT: 1 month + 7 days after period end (`${periodEndYm + 2}-07`)
 *   - Corporation tax: 9 months + 1 day after FY end (`${periodEndYm + 10}-01`)
 */
export function computeStatutoryHmrcDueDate({ taxType = "vat", periodEndYm = "", defaultDueYm = "" } = {}) {
  const cleanEnd = YM_RE.test(String(periodEndYm || "").trim()) ? String(periodEndYm).trim() : "";
  const cleanDefault = YM_RE.test(String(defaultDueYm || "").trim()) ? String(defaultDueYm).trim() : "";

  if (taxType === "corp_tax") {
    const dueYm = cleanEnd ? addMonthsToYm_(cleanEnd, 10) : (cleanDefault ? addMonthsToYm_(cleanDefault, 1) : "");
    if (!dueYm) return { dueYm: "", dueDateIso: "", dueLabel: "" };
    const dueDateIso = `${dueYm}-01`;
    return { dueYm, dueDateIso, dueLabel: formatUkFullDate(dueDateIso) };
  }

  const dueYm = cleanEnd ? addMonthsToYm_(cleanEnd, 2) : cleanDefault;
  if (!dueYm) return { dueYm: "", dueDateIso: "", dueLabel: "" };
  const dueDateIso = `${dueYm}-07`;
  return { dueYm, dueDateIso, dueLabel: formatUkFullDate(dueDateIso) };
}

function monthColToYm_(m) {
  if (!m || typeof m !== "object") return "";
  if (Number.isInteger(m.year) && Number.isInteger(m.monthIdx) && m.monthIdx >= 0 && m.monthIdx <= 11) {
    return `${m.year}-${String(m.monthIdx + 1).padStart(2, "0")}`;
  }
  if (typeof m.absMonth === "number" && Number.isFinite(m.absMonth)) {
    return absMonthToYm_(m.absMonth);
  }
  return "";
}

/**
 * Formats VAT section titles in Pulse-native plain English (sentence case).
 */
export function formatPulseVatSectionTitle(section, { canManageTaxes = false, isAlternativeScheme = false } = {}) {
  if (!canManageTaxes) {
    return "VAT breakdown";
  }
  const base = section?.key === "confirmed"
    ? "VAT — confirmed only"
    : "VAT — total (incl. pipeline)";
  const schemeSuffix =
    isAlternativeScheme && section?.scheme
      ? ` (${String(section.scheme).trim().toLowerCase()})`
      : "";
  return `${base}${schemeSuffix}`;
}

/**
 * Formats VAT and Corporation tax row labels in Pulse-native plain English (sentence case).
 */
export function formatPulseTaxRowLabel(rawLabel, { isPassThroughMode = false } = {}) {
  const original = String(rawLabel ?? "").trim();
  if (!original) return "";
  const norm = original.toLowerCase().replace(/\s+/g, " ");
  if (norm === "input vat on confirmed 3p invoices") {
    return isPassThroughMode
      ? "Input VAT on confirmed pass-through costs"
      : "Input VAT on confirmed direct costs";
  }
  if (norm === "input vat on total 3p invoices") {
    return isPassThroughMode
      ? "Input VAT on total pass-through costs"
      : "Input VAT on total direct costs";
  }
  if (norm === "op. profit excl dividends as salary") {
    return "Operating profit (excl. dividends as salary)";
  }
  if (norm === "corp tax excl pipeline") {
    return "Corporation tax (confirmed only)";
  }
  if (norm === "retained profit incl dividends") {
    return "Retained profit (incl. dividends)";
  }
  if (norm === "actual corp tax due on fy amt:") {
    return "Actual corporation tax due for financial year";
  }
  if (norm === "difference:") {
    return "Difference";
  }
  return original;
}

function collectUnpaidLegs_(bill, { isTransfersMode = false, useTotalVat = false } = {}) {
  if (!bill || typeof bill !== "object") return [];
  const ex = bill.existingBill || null;
  if (ex && String(ex.status || "").toLowerCase() === "paid") return [];

  const isVat = bill.taxType === "vat";
  const taxType = isVat ? "vat" : "corp_tax";
  const safePeriodLabel =
    taxType === "corp_tax"
      ? sanitizeInternalFyPeriodLabel(bill.periodLabel || "", {
          periodStartYm: bill.periodStartYm || "",
          periodEndYm: bill.periodEndYm || "",
        })
      : String(bill.periodLabel || "");
  const hasModelled = bill.modelledAmount !== null && bill.modelledAmount !== undefined && Number.isFinite(Number(bill.modelledAmount));
  const modelledAmt = hasModelled
    ? round2_(Number(bill.modelledAmount) + (isVat && useTotalVat ? Number(bill.pipelineVatDiff) || 0 : 0))
    : null;
  const dueYm = String(bill.defaultDueYm || "").trim();
  const statutory = computeStatutoryHmrcDueDate({
    taxType,
    periodEndYm: bill.periodEndYm || "",
    defaultDueYm: dueYm,
  });

  if (ex) {
    const actualAmt = Number(ex.actualAmount);
    const hasActual = ex.actualAmount !== null && ex.actualAmount !== undefined && Number.isFinite(actualAmt);
    const mode = String(ex.cashflowMode || "standard");

    if (!isTransfersMode && mode === "standard") {
      const sched = Array.isArray(ex.paymentSchedule) ? ex.paymentSchedule : [];
      if (sched.length > 0) {
        return sched
          .filter((leg) => YM_RE.test(String(leg?.payment_ym || "").trim()))
          .map((leg, idx) => {
            const legYm = String(leg.payment_ym).trim();
            const isMoved = Boolean(dueYm && legYm !== dueYm);
            const isCustom = sched.length > 1 || isMoved;
            const resolvedDueYm = !isCustom && statutory.dueYm ? statutory.dueYm : legYm;
            const dueDateIso = !isCustom && statutory.dueDateIso
              ? statutory.dueDateIso
              : `${legYm}-28`;
            const dueLabel = !isCustom && statutory.dueLabel
              ? statutory.dueLabel
              : formatYmMonthYear_(legYm);
            return {
              paymentYm: resolvedDueYm,
              dueDateIso,
              dueLabel,
              isExactDate: Boolean(!isCustom && statutory.dueDateIso),
              isMoved,
              amount: round2_(Number(leg.amount) || 0),
              isConfirmed: true,
              needsConfirmation: false,
              instalmentIndex: idx + 1,
              instalmentCount: sched.length,
              periodLabel: safePeriodLabel,
              periodStartYm: String(bill.periodStartYm || ""),
              taxType,
            };
          });
      }
    }

    if ((statutory.dueYm || YM_RE.test(dueYm)) && hasActual) {
      const resolvedDueYm = statutory.dueYm || dueYm;
      const dueDateIso = statutory.dueDateIso || `${resolvedDueYm}-01`;
      return [
        {
          paymentYm: resolvedDueYm,
          dueDateIso,
          dueLabel: statutory.dueLabel || formatYmMonthYear_(resolvedDueYm),
          isExactDate: Boolean(statutory.dueDateIso),
          isMoved: false,
          amount: round2_(actualAmt),
          isConfirmed: true,
          needsConfirmation: false,
          instalmentIndex: 1,
          instalmentCount: 1,
          periodLabel: safePeriodLabel,
          periodStartYm: String(bill.periodStartYm || ""),
          taxType,
        },
      ];
    }
    return [];
  }

  if (!statutory.dueYm && !YM_RE.test(dueYm)) return [];
  const resolvedDueYm = statutory.dueYm || dueYm;
  const dueDateIso = statutory.dueDateIso || `${resolvedDueYm}-01`;
  const dueLabel = statutory.dueLabel || formatYmMonthYear_(resolvedDueYm);

  if (bill.isYear0 && bill.isPlaceholder && !hasModelled) {
    return [
      {
        paymentYm: resolvedDueYm,
        dueDateIso,
        dueLabel,
        isExactDate: Boolean(statutory.dueDateIso),
        isMoved: false,
        amount: null,
        isConfirmed: false,
        needsConfirmation: true,
        instalmentIndex: 1,
        instalmentCount: 1,
        periodLabel: safePeriodLabel,
        periodStartYm: String(bill.periodStartYm || ""),
        taxType,
      },
    ];
  }

  if (!hasModelled) return [];
  return [
    {
      paymentYm: resolvedDueYm,
      dueDateIso,
      dueLabel,
      isExactDate: Boolean(statutory.dueDateIso),
      isMoved: false,
      amount: modelledAmt,
      isConfirmed: false,
      needsConfirmation: Boolean(bill.needsInitialConfirmation),
      instalmentIndex: 1,
      instalmentCount: 1,
      periodLabel: safePeriodLabel,
      periodStartYm: String(bill.periodStartYm || ""),
      taxType,
    },
  ];
}

function findNextPayment_(bills, todayYm, { isTransfersMode = false } = {}) {
  if (!Array.isArray(bills) || bills.length === 0) return null;
  const candidates = [];
  for (const b of bills) {
    const legs = collectUnpaidLegs_(b, { isTransfersMode, useTotalVat: false });
    for (const leg of legs) {
      if (leg.paymentYm >= todayYm) {
        candidates.push(leg);
      }
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    if (a.dueDateIso !== b.dueDateIso) return a.dueDateIso.localeCompare(b.dueDateIso);
    return a.periodStartYm.localeCompare(b.periodStartYm);
  });
  const pick = candidates[0];
  return {
    amount: pick.amount,
    dueYm: pick.paymentYm,
    dueDateIso: pick.dueDateIso,
    dueLabel: pick.dueLabel || formatYmShort_(pick.paymentYm),
    isExactDate: Boolean(pick.isExactDate),
    periodLabel: pick.periodLabel,
    isConfirmed: pick.isConfirmed,
    isTransfersMode: Boolean(isTransfersMode),
    isRefund: pick.amount !== null && pick.amount < -0.005,
    instalmentIndex: pick.instalmentIndex,
    instalmentCount: pick.instalmentCount,
    needsConfirmation: Boolean(pick.needsConfirmation),
  };
}

/**
 * Builds the strictly client-safe, coordinate-free, note-free HMRC payment
 * schedule for the next `monthsAhead` months (default 18), combining unpaid
 * VAT and Corporation tax payments in chronological order with full statutory
 * UK due dates (falling back to month/year for moved or multi-instalment rows).
 */
export function buildHmrcPaymentSchedule({
  taxBills = null,
  isTransfersMode = false,
  todayYm = "",
  monthsAhead = 18,
} = {}) {
  if (!taxBills || typeof taxBills !== "object") return [];
  const londonYm = (() => {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Europe/London",
        year: "numeric",
        month: "2-digit",
      }).formatToParts(new Date());
      const y = parts.find((p) => p.type === "year")?.value;
      const m = parts.find((p) => p.type === "month")?.value;
      return y && m ? `${y}-${m}` : getCurrentLocalYm_();
    } catch {
      return getCurrentLocalYm_();
    }
  })();
  const cleanTodayYm = YM_RE.test(String(todayYm || "").trim())
    ? String(todayYm).trim()
    : londonYm;
  const count = Math.max(1, Math.min(36, Math.floor(Number(monthsAhead) || 18)));
  const windowEndYm = addMonthsToYm_(cleanTodayYm, count - 1);
  const transfersFlag = Boolean(isTransfersMode);
  const allBills = [
    ...(Array.isArray(taxBills.vatBills) ? taxBills.vatBills : []).map((b) => ({ ...b, taxType: "vat" })),
    ...(Array.isArray(taxBills.corpTaxBills) ? taxBills.corpTaxBills : []).map((b) => ({ ...b, taxType: "corp_tax" })),
  ];

  const rows = [];
  for (const bill of allBills) {
    const legs = collectUnpaidLegs_(bill, { isTransfersMode: transfersFlag, useTotalVat: false });
    for (const leg of legs) {
      if (leg.paymentYm < cleanTodayYm || leg.paymentYm > windowEndYm) continue;
      rows.push({
        key: `${leg.taxType}:${bill.periodKey || bill.periodStartYm || leg.periodLabel}:${leg.instalmentIndex}`,
        taxType: leg.taxType,
        periodLabel: leg.periodLabel,
        dueYm: leg.paymentYm,
        dueDateIso: leg.dueDateIso,
        dueLabel: leg.dueLabel,
        isExactDate: Boolean(leg.isExactDate),
        amount: leg.amount,
        isConfirmed: Boolean(leg.isConfirmed),
        isRefund: leg.amount !== null && leg.amount < -0.005,
        isMoved: Boolean(leg.isMoved),
        needsConfirmation: Boolean(leg.needsConfirmation),
        instalmentIndex: leg.instalmentIndex,
        instalmentCount: leg.instalmentCount,
        paidFromLabel: transfersFlag ? "Tax savings account" : "Operating cash",
      });
    }
  }

  rows.sort((a, b) => {
    if (a.dueDateIso !== b.dueDateIso) return a.dueDateIso.localeCompare(b.dueDateIso);
    if (a.taxType !== b.taxType) return a.taxType === "vat" ? -1 : 1;
    return String(a.periodLabel || "").localeCompare(String(b.periodLabel || ""));
  });

  return rows;
}

function findNextVatReturn_({ vatBills, sections, fyConfigs, todayYm, prevYm, vatScheme }) {
  const unpaidBills = Array.isArray(vatBills)
    ? vatBills.filter((b) => !(b?.existingBill && String(b.existingBill.status || "").toLowerCase() === "paid"))
    : [];

  if (unpaidBills.length > 0) {
    const byDue = unpaidBills
      .filter((b) => YM_RE.test(String(b.defaultDueYm || "").trim()) && String(b.defaultDueYm) >= todayYm)
      .sort((a, b) => String(a.defaultDueYm).localeCompare(String(b.defaultDueYm)));
    const byEnd = unpaidBills
      .filter((b) => YM_RE.test(String(b.periodEndYm || "").trim()) && String(b.periodEndYm) >= prevYm)
      .sort((a, b) => String(a.periodEndYm).localeCompare(String(b.periodEndYm)));
    const pick = byDue[0] || byEnd[0] || null;
    if (pick) {
      const ex = pick.existingBill || null;
      const isConfirmed = Boolean(ex && ex.actualAmount !== null && ex.actualAmount !== undefined && Number.isFinite(Number(ex.actualAmount)));
      let amount = null;
      if (isConfirmed) {
        amount = round2_(Number(ex.actualAmount));
      } else if (pick.modelledAmount !== null && pick.modelledAmount !== undefined && Number.isFinite(Number(pick.modelledAmount))) {
        amount = round2_(Number(pick.modelledAmount) + (Number(pick.pipelineVatDiff) || 0));
      }
      if (amount !== null) {
        const dueYm = String(pick.defaultDueYm || "").trim() || (YM_RE.test(pick.periodEndYm) ? addMonthsToYm_(pick.periodEndYm, 2) : "");
        return {
          amount,
          periodLabel: String(pick.periodLabel || ""),
          periodStartYm: String(pick.periodStartYm || ""),
          periodEndYm: String(pick.periodEndYm || ""),
          dueYm,
          dueLabel: dueYm ? formatYmShort_(dueYm) : "",
          isConfirmed,
          isRefund: amount < -0.005,
          vatScheme: String(vatScheme || "Accrual"),
        };
      }
    }
  }

  // Fallback to VAT total table return groups when tax bills schedule is unavailable
  const secArr = Array.isArray(sections) ? sections : [];
  const totalSec = secArr.find((s) => s?.key === "total") || secArr[secArr.length - 1] || null;
  if (!totalSec || !totalSec.vatReturnTotalsByFy) return null;

  const seenKeys = new Set();
  const groups = [];
  for (const fc of fyConfigs || []) {
    const grps = totalSec.vatReturnTotalsByFy?.[fc.id]?.groups || [];
    for (const g of grps) {
      const periodEndYm = absMonthToYm_(g.periodEndAbs);
      const periodStartYm = absMonthToYm_(g.periodStartAbs);
      if (!periodEndYm || !periodStartYm) continue;
      const dedupeKey = `${periodStartYm}..${periodEndYm}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      groups.push({
        amount: round2_(Number(g.total) || 0),
        periodLabel: String(g.periodLabel || ""),
        periodStartYm,
        periodEndYm,
        dueYm: addMonthsToYm_(periodEndYm, 2),
      });
    }
  }
  groups.sort((a, b) => a.periodEndYm.localeCompare(b.periodEndYm));
  const hit = groups.find((g) => g.dueYm >= todayYm) || groups.find((g) => g.periodEndYm >= prevYm) || null;
  if (!hit) return null;
  return {
    ...hit,
    dueLabel: hit.dueYm ? formatYmShort_(hit.dueYm) : "",
    isConfirmed: false,
    isRefund: hit.amount < -0.005,
    vatScheme: String(vatScheme || "Accrual"),
  };
}

function findFyMonthLocation_(fyConfigs, targetYm) {
  if (!YM_RE.test(targetYm)) return null;
  for (const fc of fyConfigs || []) {
    const cols = Array.isArray(fc?.monthCols) ? fc.monthCols : [];
    for (let mIdx = 0; mIdx < cols.length; mIdx++) {
      if (monthColToYm_(cols[mIdx]) === targetYm) {
        return { fyConfig: fc, fyId: fc.id, monthIdx: mIdx };
      }
    }
  }
  return null;
}

function computeMonthlyTransfer_({ fyConfigs, sections, corpTax, taxBills, todayYm, prevYm }) {
  const loc = findFyMonthLocation_(fyConfigs, prevYm);
  let vatAmount = 0;
  let corpTaxAmount = 0;
  let hasData = false;

  if (loc) {
    const { fyId, monthIdx } = loc;
    const secArr = Array.isArray(sections) ? sections : [];
    const vatSec = secArr.find((s) => s?.key === "confirmed") || secArr.find((s) => s?.key === "total") || secArr[0] || null;
    if (vatSec && Array.isArray(vatSec.rows)) {
      const vatTotalRow =
        vatSec.rows.find((r) => /vat owed/i.test(String(r?.label || ""))) ||
        vatSec.rows.find((r) => r?.isTotalRow) ||
        vatSec.rows[vatSec.rows.length - 1] ||
        null;
      const mVal = vatTotalRow?.fyData?.[fyId]?.months?.[monthIdx];
      if (mVal && !mVal.isError && Number.isFinite(Number(mVal.value))) {
        vatAmount = round2_(Number(mVal.value));
        hasData = true;
      }
    }

    const ctSec = (Array.isArray(corpTax?.sections) ? corpTax.sections : []).find((s) => s?.key === "cashflow") || null;
    const ctExclRow = ctSec?.rows?.find(
      (r) => Number(r?.sheetRow) === 63 || /corp.*tax.*excl.*pipeline/i.test(String(r?.label || ""))
    ) || null;
    const ctMVal = ctExclRow?.fyData?.[fyId]?.months?.[monthIdx];
    if (ctMVal && !ctMVal.isError && Number.isFinite(Number(ctMVal.value))) {
      corpTaxAmount = round2_(Number(ctMVal.value));
      hasData = true;
    } else {
      const unified = corpTax?.unifiedByFy?.[fyId] || corpTax?.unifiedByFy?.[loc.fyConfig?.fyStartYm] || null;
      const uVal = unified?.modelledTaxMonths?.[monthIdx];
      if (uVal !== undefined && uVal !== null && Number.isFinite(Number(uVal))) {
        corpTaxAmount = round2_(Number(uVal));
        hasData = true;
      }
    }
  }

  let rebalanceAmount = 0;
  const allBills = [
    ...(Array.isArray(taxBills?.vatBills) ? taxBills.vatBills : []),
    ...(Array.isArray(taxBills?.corpTaxBills) ? taxBills.corpTaxBills : []),
  ];
  for (const b of allBills) {
    const ex = b?.existingBill;
    if (!ex || ex.cashflowMode !== "transfers_rebalance") continue;
    for (const leg of Array.isArray(ex.rebalanceSchedule) ? ex.rebalanceSchedule : []) {
      if (String(leg?.payment_ym || "").trim() === todayYm) {
        rebalanceAmount = round2_(rebalanceAmount + (Number(leg.amount) || 0));
        hasData = true;
      }
    }
  }

  return {
    totalAmount: round2_(vatAmount + corpTaxAmount + rebalanceAmount),
    vatAmount,
    corpTaxAmount,
    rebalanceAmount,
    currentYm: todayYm,
    currentMonthLabel: formatYmShort_(todayYm),
    sourceYm: prevYm,
    sourceMonthLabel: formatYmShort_(prevYm),
    hasData,
  };
}

function computeCorpTaxYtd_({ fyConfigs, defaultFyIndex, corpTax, taxBills, todayYm }) {
  const fcs = Array.isArray(fyConfigs) ? fyConfigs : [];
  if (!fcs.length) return null;
  const activeFy = fcs[defaultFyIndex] || fcs[0];
  const unified =
    corpTax?.unifiedByFy?.[activeFy.id] ||
    corpTax?.unifiedByFy?.[activeFy.fyStartYm] ||
    null;
  if (!unified) return null;

  const statuses = Array.isArray(unified.monthStatuses) ? unified.monthStatuses : [];
  const monthCols = Array.isArray(activeFy.monthCols) ? activeFy.monthCols : [];
  let lastActualIdx = -1;
  for (let i = 0; i < Math.min(12, statuses.length); i++) {
    if (String(statuses[i] || "").trim().toLowerCase() === "actual") {
      lastActualIdx = i;
    }
  }

  let endIdx = lastActualIdx;
  let isActualBased = lastActualIdx >= 0;
  if (endIdx < 0) {
    for (let i = 0; i < Math.min(12, monthCols.length); i++) {
      const mYm = monthColToYm_(monthCols[i]);
      if (mYm && mYm <= todayYm) endIdx = i;
    }
  }

  const taxArr =
    unified.hasActualBill && Array.isArray(unified.actualTaxMonths)
      ? unified.actualTaxMonths
      : Array.isArray(unified.modelledTaxMonths)
        ? unified.modelledTaxMonths
        : [];
  const fullYearAmount = round2_(
    unified.hasActualBill && unified.actualTaxTotal !== null && unified.actualTaxTotal !== undefined
      ? Number(unified.actualTaxTotal)
      : Number(unified.modelledTaxTotal) || 0
  );

  let ytdSum = 0;
  if (endIdx >= 0) {
    for (let i = 0; i <= endIdx; i++) {
      ytdSum += Number(taxArr[i]) || 0;
    }
  }
  const startLabel = monthCols[0]?.label || "";
  const endLabel = endIdx >= 0 ? (monthCols[endIdx]?.label || "") : "";
  const ytdRangeLabel =
    endIdx < 0
      ? "Not started"
      : endIdx === 0
        ? startLabel
        : `${startLabel} – ${endLabel}`;

  const matchedBill = (Array.isArray(taxBills?.corpTaxBills) ? taxBills.corpTaxBills : []).find(
    (b) => b?.fyId === activeFy.id || (activeFy.fyStartYm && b?.periodStartYm === activeFy.fyStartYm)
  );
  const lastFyYm = monthCols.length > 0 ? monthColToYm_(monthCols[monthCols.length - 1]) : "";
  const dueLabel = matchedBill?.defaultDueLabel || (lastFyYm ? formatYmShort_(addMonthsToYm_(lastFyYm, 10)) : "");

  return {
    amount: round2_(ytdSum),
    fullYearAmount,
    effectiveRatePct: Number.isFinite(Number(unified.effectiveRatePct)) ? Math.round(Number(unified.effectiveRatePct) * 10) / 10 : 0,
    fyLabel: resolveCalendarFyLabel({
      rawHeader: activeFy.label,
      months: monthCols,
      fyStartYm: activeFy.fyStartYm,
      fallback: String(activeFy.label || ""),
    }),
    ytdRangeLabel,
    ytdMonthsCount: endIdx >= 0 ? endIdx + 1 : 0,
    isActualBased,
    dueLabel,
    basis: unified.hasActualBill ? "actual_bill" : String(unified.rateBasis || "loss_or_zero"),
  };
}

function computeUpcomingHmrcPayments12m_({ taxBills, isTransfersMode, todayYm }) {
  const rows = buildHmrcPaymentSchedule({
    taxBills,
    isTransfersMode,
    todayYm,
    monthsAhead: 12,
  });
  let totalAmount = 0;
  let vatAmount = 0;
  let corpTaxAmount = 0;
  let tbcCount = 0;
  for (const r of rows) {
    if (r.amount !== null && r.amount !== undefined && Number.isFinite(Number(r.amount))) {
      const amt = Number(r.amount);
      totalAmount += amt;
      if (r.taxType === "vat") vatAmount += amt;
      else corpTaxAmount += amt;
    } else if (r.needsConfirmation) {
      tbcCount += 1;
    }
  }
  return {
    totalAmount: round2_(totalAmount),
    vatAmount: round2_(vatAmount),
    corpTaxAmount: round2_(corpTaxAmount),
    paymentCount: rows.length,
    tbcCount,
    monthsAhead: 12,
    hasData: rows.length > 0,
  };
}

/**
 * Computes the coordinate-free, note-free, role-safe KPI summary attached to
 * `/api/pma/vat` and `/api/portal/taxes` payloads.
 */
export function computeTaxesKpiSummary({
  fyConfigs = [],
  defaultFyIndex = 0,
  sections = [],
  corpTax = null,
  taxBills = null,
  vatScheme = "Accrual",
  isTransfersMode = false,
  todayYm = "",
} = {}) {
  const londonYm = (() => {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Europe/London",
        year: "numeric",
        month: "2-digit",
      }).formatToParts(new Date());
      const y = parts.find((p) => p.type === "year")?.value;
      const m = parts.find((p) => p.type === "month")?.value;
      return y && m ? `${y}-${m}` : getCurrentLocalYm_();
    } catch {
      return getCurrentLocalYm_();
    }
  })();
  const cleanTodayYm = YM_RE.test(String(todayYm || "").trim())
    ? String(todayYm).trim()
    : londonYm;
  const prevYm = addMonthsToYm_(cleanTodayYm, -1);
  const nextYm = addMonthsToYm_(cleanTodayYm, 1);
  const transfersFlag = Boolean(isTransfersMode);
  const nextRaw = computeMonthlyTransfer_({
    fyConfigs,
    sections,
    corpTax,
    taxBills,
    todayYm: nextYm,
    prevYm: cleanTodayYm,
  });

  return {
    asOfYm: cleanTodayYm,
    isTransfersMode: transfersFlag,
    nextVatReturn: findNextVatReturn_({
      vatBills: taxBills?.vatBills || [],
      sections,
      fyConfigs,
      todayYm: cleanTodayYm,
      prevYm,
      vatScheme,
    }),
    nextVatPayment: findNextPayment_(taxBills?.vatBills || [], cleanTodayYm, {
      isTransfersMode: transfersFlag,
    }),
    nextCorpTaxPayment: findNextPayment_(taxBills?.corpTaxBills || [], cleanTodayYm, {
      isTransfersMode: transfersFlag,
    }),
    corpTaxYtd: computeCorpTaxYtd_({
      fyConfigs,
      defaultFyIndex,
      corpTax,
      taxBills,
      todayYm: cleanTodayYm,
    }),
    monthlyTransferThisMonth: computeMonthlyTransfer_({
      fyConfigs,
      sections,
      corpTax,
      taxBills,
      todayYm: cleanTodayYm,
      prevYm,
    }),
    nextMonthForecastTransfer: {
      targetYm: nextRaw.currentYm,
      targetMonthLabel: nextRaw.currentMonthLabel,
      sourceYm: nextRaw.sourceYm,
      sourceMonthLabel: nextRaw.sourceMonthLabel,
      vatAmount: nextRaw.vatAmount,
      corpTaxAmount: nextRaw.corpTaxAmount,
      rebalanceAmount: nextRaw.rebalanceAmount,
      totalAmount: nextRaw.totalAmount,
      hasData: nextRaw.hasData,
    },
    upcomingHmrcPayments12m: computeUpcomingHmrcPayments12m_({
      taxBills,
      isTransfersMode: transfersFlag,
      todayYm: cleanTodayYm,
    }),
  };
}

/**
 * Builds the 4 `PerformanceKpiCard`-shaped card descriptors for the Pulse Taxes view.
 */
export function buildTaxesKpiCards({
  vatData = undefined,
  currencySymbol = "£",
  thousandsSeparator = ",",
} = {}) {
  const summary = vatData?.kpiSummary || null;
  const isTransfers = Boolean(vatData?.isTransfersMode ?? summary?.isTransfersMode);
  const fmt = (val) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return "—";
    const norm = Math.abs(n) < 0.005 ? 0 : n;
    return universalFormatMoney(norm, 2, currencySymbol, thousandsSeparator);
  };

  // Card 1: Next VAT payment
  const nvp = summary?.nextVatPayment || null;
  const vpInst = nvp && nvp.instalmentCount > 1 ? `Instalment ${nvp.instalmentIndex}/${nvp.instalmentCount}` : "";
  const card1 = {
    key: "next_vat_payment",
    title: "Next VAT payment",
    periodBadge: nvp?.dueLabel || "",
    value: nvp && nvp.amount !== null ? fmt(nvp.amount) : "—",
    valueColor: nvp?.isRefund ? "#15803d" : "#0f172a",
    borderColor: "#e2e8f0",
    inlinePill: nvp
      ? nvp.isRefund
        ? { text: "Refund", bg: "#dcfce7", color: "#166534" }
        : isTransfers
          ? { text: "Paid via tax pot", bg: "#fef3c7", color: "#92400e" }
          : vpInst
            ? { text: vpInst, bg: "#eff6ff", color: "#1d4ed8" }
            : nvp.isConfirmed
              ? { text: "Confirmed", bg: "#dbeafe", color: "#1d4ed8" }
              : { text: "Forecast", bg: "#f1f5f9", color: "#475569" }
      : null,
    subtitle: nvp
      ? `${nvp.periodLabel || "VAT period"}${nvp.dueLabel ? ` · Due ${nvp.dueLabel}` : ""}`
      : "No upcoming VAT payment scheduled",
  };

  // Card 2: Next corporation tax payment
  const ncp = summary?.nextCorpTaxPayment || null;
  const cpInst = ncp && ncp.instalmentCount > 1 ? `Instalment ${ncp.instalmentIndex}/${ncp.instalmentCount}` : "";
  const card2 = {
    key: "next_corp_tax_payment",
    title: "Next corporation tax payment",
    periodBadge: ncp?.dueLabel || "",
    value: ncp
      ? ncp.needsConfirmation && ncp.amount === null
        ? "TBC"
        : fmt(ncp.amount)
      : "—",
    valueColor: ncp?.needsConfirmation ? "#92400e" : "#0f172a",
    borderColor: ncp?.needsConfirmation ? "#fde68a" : "#e2e8f0",
    inlinePill: ncp
      ? ncp.needsConfirmation
        ? { text: "Needs confirmation", bg: "#fef3c7", color: "#92400e" }
        : isTransfers
          ? { text: "Paid via tax pot", bg: "#fef3c7", color: "#92400e" }
          : cpInst
            ? { text: cpInst, bg: "#eff6ff", color: "#1d4ed8" }
            : ncp.isConfirmed
              ? { text: "Confirmed", bg: "#dbeafe", color: "#1d4ed8" }
              : { text: "Forecast", bg: "#f1f5f9", color: "#475569" }
      : null,
    subtitle: ncp
      ? `${ncp.periodLabel || "Financial year"}${ncp.dueLabel ? ` · Due ${ncp.dueLabel}` : ""}`
      : "No upcoming corporation tax payment",
  };

  // Card 3: Corporation tax YTD liability (both modes)
  const ytd = summary?.corpTaxYtd || null;
  const card3 = {
    key: "corp_tax_ytd",
    title: "Corporation tax YTD liability",
    periodBadge: ytd?.ytdRangeLabel || ytd?.fyLabel || "",
    value: ytd ? fmt(ytd.amount) : "—",
    valueColor: "#0f172a",
    borderColor: "#e2e8f0",
    inlinePill: ytd
      ? {
          text: `${Number(ytd.effectiveRatePct || 0).toFixed(1)}% rate`,
          bg: "#eff6ff",
          color: "#1d4ed8",
        }
      : null,
    subtitle: ytd
      ? `Full year: ${fmt(ytd.fullYearAmount)}${ytd.dueLabel ? ` · Due ${ytd.dueLabel}` : ""}`
      : "No active financial year data",
  };

  // Card 4: Mode-aware (Transfers vs Standard)
  let card4;
  if (isTransfers) {
    const mt = summary?.monthlyTransferThisMonth || null;
    const rebalNote =
      mt && Math.abs(Number(mt.rebalanceAmount) || 0) >= 0.005
        ? ` · Rebal. ${fmt(mt.rebalanceAmount)}`
        : "";
    card4 = {
      key: "monthly_transfer_required",
      title: "Total transfer required this month",
      periodBadge: mt?.currentMonthLabel || "",
      value: mt && mt.hasData ? fmt(mt.totalAmount) : "—",
      valueColor: "#0047AB",
      borderColor: "#bfdbfe",
      inlinePill: mt?.sourceMonthLabel
        ? { text: `From ${mt.sourceMonthLabel}`, bg: "#eff6ff", color: "#0047AB" }
        : { text: "Transfers", bg: "#fef3c7", color: "#92400e" },
      subtitle: mt && mt.hasData
        ? `VAT ${fmt(mt.vatAmount)} · Corp tax ${fmt(mt.corpTaxAmount)}${rebalNote}`
        : "No prior month tax accrual available",
    };
  } else {
    const up = summary?.upcomingHmrcPayments12m || null;
    const allTbc = Boolean(up?.hasData && up.paymentCount === up.tbcCount && Math.abs(up.totalAmount) < 0.005);
    card4 = {
      key: "upcoming_hmrc_payments_12m",
      title: "Total HMRC payments due",
      periodBadge: "Next 12 months",
      value: !up || !up.hasData ? "—" : allTbc ? "TBC" : fmt(up.totalAmount),
      valueColor: allTbc ? "#92400e" : up?.totalAmount < -0.005 ? "#15803d" : "#0f172a",
      borderColor: "#e2e8f0",
      inlinePill: up?.hasData
        ? {
            text: `${up.paymentCount} ${up.paymentCount === 1 ? "payment" : "payments"}`,
            bg: "#eff6ff",
            color: "#1d4ed8",
          }
        : null,
      subtitle: up?.hasData
        ? `VAT ${fmt(up.vatAmount)} · Corp tax ${fmt(up.corpTaxAmount)}${up.tbcCount > 0 ? ` · ${up.tbcCount} TBC` : ""}`
        : "No HMRC payments due in next 12 months",
    };
  }

  return [card1, card2, card3, card4];
}
