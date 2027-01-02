// @ts-check
/**
 * ============================================================================
 * PURE DETERMINISTIC 1:N PAYMENT TRANCHES ENGINE
 * (`utils/paymentTranchesEngine.js`)
 * ============================================================================
 * Shared pure-JS module (safe for both Node server services and React browser
 * components — zero server-only imports).
 *
 * Powers canonical `1:N` payment/receipt schedules on a single parent:
 *   - AR Sales Invoices (`pulse_job_invoices`)
 *   - AP Job Direct Costs (`pulse_job_expenses`)
 *   - AP Monthly Contractor Bills (`pulse_contractor_entries`)
 *
 * Guarantees:
 *   - Exact penny-preserving splits across instalments (`sum(net) === parentNet`).
 *   - Settled (`actual_settled`) tranches never move or drop from history.
 *   - User-configured open instalment schedules are preserved FIFO when new
 *     partial payments arrive from Xero / QuickBooks.
 * ============================================================================
 */

import { addDaysYmd, normalizePaymentDateYmd } from "./expensePaymentDateEngine.js";
import { getLondonTodayYmd } from "./londonDate.js";

export const MAX_PAYMENT_TRANCHES = 24;

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function toNum(raw, fallback = 0) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : fallback;
  const cleaned = String(raw ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!cleaned) return fallback;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

function addMonthsClampedYmd(ymd, monthsDelta) {
  const m = YMD_RE.exec(String(ymd || "").trim());
  if (!m) return "";
  const y = Number(m[1]);
  const mo0 = Number(m[2]) - 1 + Math.round(Number(monthsDelta) || 0);
  const d = Number(m[3]);
  const targetYear = y + Math.floor(mo0 / 12);
  const targetMonth0 = ((mo0 % 12) + 12) % 12;
  const maxDay = new Date(Date.UTC(targetYear, targetMonth0 + 1, 0)).getUTCDate();
  const clampedDay = Math.min(d, maxDay);
  return `${targetYear}-${String(targetMonth0 + 1).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;
}

/**
 * Resolves the effective YYYY-MM-DD payment/receipt date for a single tranche.
 * Settled tranches strictly use `expected_or_paid_date`; open tranches prefer
 * `override_payment_date` when set.
 *
 * @param {any} tranche
 * @returns {string}
 */
export function resolveEffectiveTrancheDateYmd(tranche) {
  if (!tranche || typeof tranche !== "object") return "";
  const kind = String(tranche.tranche_kind ?? tranche.trancheKind ?? "").trim().toLowerCase();
  const status = String(tranche.status ?? "").trim().toLowerCase();
  const baseDate = normalizePaymentDateYmd(tranche.expected_or_paid_date ?? tranche.expectedOrPaidDate ?? "");
  if (status === "paid" || kind === "actual_settled") return baseDate;
  const ovDate = normalizePaymentDateYmd(tranche.override_payment_date ?? tranche.overridePaymentDate ?? "");
  return ovDate || baseDate;
}

/**
 * Returns true if a tranche represents a settled/received/paid cash event.
 *
 * @param {any} tranche
 * @returns {boolean}
 */
export function isSettledTranche(tranche) {
  if (!tranche || typeof tranche !== "object") return false;
  const kind = String(tranche.tranche_kind ?? tranche.trancheKind ?? "").trim().toLowerCase();
  const status = String(tranche.status ?? "").trim().toLowerCase();
  return kind === "actual_settled" || status === "paid";
}

/**
 * Normalizes a list of tranche records (DB snake_case or API camelCase) and
 * computes paid/balance rollups relative to the canonical parent amount.
 *
 * @param {any[]} rawTranches
 * @param {{ parentNetAmount?: number, vatRate?: number, vatApplicable?: boolean, parentRecharged?: number, todayYmd?: string }} [opts]
 */
export function normalizePaymentTranches(rawTranches, opts = {}) {
  const {
    parentNetAmount = 0,
    vatRate = 0,
    vatApplicable = true,
    parentRecharged = 0,
    todayYmd = "",
  } = opts || {};

  const effVatRate = vatApplicable && Number.isFinite(Number(vatRate)) && Number(vatRate) > 0 ? Number(vatRate) : 0;
  const cleanToday = normalizePaymentDateYmd(todayYmd);
  const pNet = ROUND2(toNum(parentNetAmount, 0));
  const pRech = ROUND2(toNum(parentRecharged, 0));
  const rechRatio = Math.abs(pNet) > 0.005 && Math.abs(pRech) > 0.005 ? Math.min(1, Math.abs(pRech) / Math.abs(pNet)) : 0;

  const list = Array.isArray(rawTranches) ? rawTranches.slice(0, MAX_PAYMENT_TRANCHES) : [];
  const normalized = list
    .filter((t) => t && typeof t === "object")
    .map((t, idx) => {
      const settled = isSettledTranche(t);
      const rawKind = String(t.tranche_kind ?? t.trancheKind ?? "").trim().toLowerCase();
      /** @type {"actual_settled" | "scheduled_instalment" | "remaining_balance"} */
      const trancheKind = settled
        ? "actual_settled"
        : rawKind === "remaining_balance"
          ? "remaining_balance"
          : "scheduled_instalment";

      const amountNet = ROUND2(toNum(t.amount_net ?? t.amountNet, 0));
      const rawVat = t.amount_vat ?? t.amountVat;
      const amountVat =
        rawVat !== undefined && rawVat !== null && rawVat !== ""
          ? ROUND2(toNum(rawVat, 0))
          : ROUND2(amountNet * effVatRate);
      const rawGross = t.amount_gross ?? t.amountGross;
      const amountGross =
        rawGross !== undefined && rawGross !== null && rawGross !== ""
          ? ROUND2(toNum(rawGross, 0))
          : ROUND2(amountNet + amountVat);
      const rawRech = t.of_which_recharged ?? t.ofWhichRecharged;
      const ofWhichRecharged =
        rawRech !== undefined && rawRech !== null && rawRech !== ""
          ? ROUND2(toNum(rawRech, 0))
          : ROUND2(amountNet * rechRatio);

      const expectedOrPaidDate = normalizePaymentDateYmd(
        t.expected_or_paid_date ?? t.expectedOrPaidDate ?? ""
      );
      const overridePaymentDate = settled
        ? ""
        : normalizePaymentDateYmd(t.override_payment_date ?? t.overridePaymentDate ?? "");
      const effectiveDateYmd = overridePaymentDate || expectedOrPaidDate;

      /** @type {"paid" | "scheduled" | "overdue"} */
      const status = settled
        ? "paid"
        : cleanToday && effectiveDateYmd && effectiveDateYmd < cleanToday
          ? "overdue"
          : "scheduled";

      return {
        id: t.id ? String(t.id) : null,
        trancheIndex: Number.isInteger(Number(t.tranche_index ?? t.trancheIndex))
          ? Math.max(0, Number(t.tranche_index ?? t.trancheIndex))
          : idx,
        trancheKind,
        amountNet,
        amountVat,
        amountGross,
        ofWhichRecharged,
        expectedOrPaidDate,
        overridePaymentDate,
        effectiveDateYmd,
        status,
        externalPaymentId: String(t.external_payment_id ?? t.externalPaymentId ?? "").trim().slice(0, 120),
        notes: String(t.notes ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 240),
      };
    })
    .sort((a, b) => a.trancheIndex - b.trancheIndex);

  normalized.forEach((t, idx) => {
    t.trancheIndex = idx;
  });

  let paidNetAmount = 0;
  let paidGrossAmount = 0;
  let balanceNetAmount = 0;
  let balanceGrossAmount = 0;
  let settledCount = 0;
  let openCount = 0;
  let nextOpenDateYmd = "";

  for (const t of normalized) {
    if (t.status === "paid") {
      paidNetAmount += t.amountNet;
      paidGrossAmount += t.amountGross;
      settledCount++;
    } else {
      balanceNetAmount += t.amountNet;
      balanceGrossAmount += t.amountGross;
      openCount++;
      if (t.effectiveDateYmd && (!nextOpenDateYmd || t.effectiveDateYmd < nextOpenDateYmd)) {
        nextOpenDateYmd = t.effectiveDateYmd;
      }
    }
  }

  paidNetAmount = ROUND2(paidNetAmount);
  paidGrossAmount = ROUND2(paidGrossAmount);
  balanceNetAmount = ROUND2(balanceNetAmount);
  balanceGrossAmount = ROUND2(balanceGrossAmount);
  const sumNetAmount = ROUND2(paidNetAmount + balanceNetAmount);
  const sumDiffNet = ROUND2(pNet - sumNetAmount);

  return {
    tranches: normalized,
    paidNetAmount,
    balanceNetAmount,
    paidGrossAmount,
    balanceGrossAmount,
    sumNetAmount,
    sumDiffNet,
    sumMatchesParent: normalized.length === 0 || Math.abs(sumDiffNet) <= 0.02,
    settledCount,
    openCount,
    nextOpenDateYmd,
  };
}

/**
 * Splits the remaining unpaid balance of an invoice/bill into `instalmentCount`
 * equal scheduled instalments (`2..12`) spaced monthly, fortnightly, or weekly.
 * Places any rounding penny remainder on the final instalment.
 *
 * @param {{
 *   totalNetAmount: number,
 *   settledTranches?: any[],
 *   instalmentCount?: number,
 *   firstDateYmd?: string,
 *   cadence?: "monthly" | "fortnightly" | "weekly",
 *   vatRate?: number,
 *   vatApplicable?: boolean,
 *   parentRecharged?: number,
 * }} params
 */
export function buildAutoSplitInstalments({
  totalNetAmount,
  settledTranches = [],
  instalmentCount = 2,
  firstDateYmd = "",
  cadence = "monthly",
  vatRate = 0,
  vatApplicable = true,
  parentRecharged = 0,
}) {
  const count = Math.max(2, Math.min(12, Math.round(Number(instalmentCount) || 2)));
  const effVatRate = vatApplicable && Number.isFinite(Number(vatRate)) && Number(vatRate) > 0 ? Number(vatRate) : 0;
  const totalNet = ROUND2(toNum(totalNetAmount, 0));
  const settled = (Array.isArray(settledTranches) ? settledTranches : []).filter(isSettledTranche);
  const settledNet = ROUND2(settled.reduce((s, t) => s + toNum(t.amount_net ?? t.amountNet, 0), 0));
  const remainingNet = ROUND2(totalNet - settledNet);
  if (Math.abs(remainingNet) <= 0.01) return [...settled];

  const baseDate = normalizePaymentDateYmd(firstDateYmd) || getLondonTodayYmd();
  const evenCents = Math.trunc((Math.round(remainingNet * 100)) / count);
  const evenNet = evenCents / 100;
  const rechRatio = Math.abs(totalNet) > 0.005 && Math.abs(Number(parentRecharged) || 0) > 0.005 ? Math.min(1, Math.abs(Number(parentRecharged)) / Math.abs(totalNet)) : 0;

  const openLegs = [];
  let allocated = 0;
  for (let i = 0; i < count; i++) {
    const isLast = i === count - 1;
    const net = isLast ? ROUND2(remainingNet - allocated) : ROUND2(evenNet);
    allocated = ROUND2(allocated + net);
    const vat = ROUND2(net * effVatRate);
    const dateYmd =
      cadence === "weekly"
        ? addDaysYmd(baseDate, i * 7)
        : cadence === "fortnightly"
          ? addDaysYmd(baseDate, i * 14)
          : addMonthsClampedYmd(baseDate, i);
    openLegs.push({
      trancheIndex: settled.length + i,
      trancheKind: "scheduled_instalment",
      amountNet: net,
      amountVat: vat,
      amountGross: ROUND2(net + vat),
      ofWhichRecharged: ROUND2(net * rechRatio),
      expectedOrPaidDate: dateYmd,
      overridePaymentDate: "",
      effectiveDateYmd: dateYmd,
      status: "scheduled",
      externalPaymentId: "",
      notes: `Instalment ${i + 1} of ${count}`,
    });
  }

  return normalizePaymentTranches([...settled, ...openLegs], {
    parentNetAmount: totalNet,
    vatRate: effVatRate,
    vatApplicable,
    parentRecharged,
  }).tranches;
}

/**
 * Compiles authoritative Xero / QuickBooks payment records (`payments[]` +
 * `amountPaidGross` fallback) into canonical `pulse_payment_tranches` legs,
 * preserving user-configured open instalment plans FIFO when new partial
 * payments arrive.
 *
 * @param {{
 *   parentNetAmount: number,
 *   parentGrossAmount?: number,
 *   parentRecharged?: number,
 *   vatRate?: number,
 *   vatApplicable?: boolean,
 *   payments?: any[],
 *   amountPaidGross?: number,
 *   amountDueGross?: number,
 *   fallbackPaidDateYmd?: string,
 *   remainingDueDateYmd?: string,
 *   existingOpenTranches?: any[],
 *   todayYmd?: string,
 * }} params
 */
export function compileAccountingPaymentsToTranches({
  parentNetAmount,
  parentGrossAmount = 0,
  parentRecharged = 0,
  vatRate = 0,
  vatApplicable = true,
  payments = [],
  amountPaidGross = 0,
  amountDueGross = 0,
  fallbackPaidDateYmd = "",
  remainingDueDateYmd = "",
  existingOpenTranches = [],
  todayYmd = "",
}) {
  const pNet = ROUND2(toNum(parentNetAmount, 0));
  const effVatRate = vatApplicable && Number.isFinite(Number(vatRate)) && Number(vatRate) > 0 ? Number(vatRate) : 0;
  const pGross =
    Math.abs(toNum(parentGrossAmount, 0)) > 0.005
      ? ROUND2(toNum(parentGrossAmount, 0))
      : ROUND2(pNet * (1 + effVatRate));
  const netRatio = Math.abs(pGross) > 0.005 ? pNet / pGross : 1;
  const rechRatio = Math.abs(pNet) > 0.005 && Math.abs(Number(parentRecharged) || 0) > 0.005 ? Math.min(1, Math.abs(Number(parentRecharged)) / Math.abs(pNet)) : 0;

  const cleanPays = (Array.isArray(payments) ? payments : [])
    .map((p) => ({
      externalPaymentId: String(p?.paymentId ?? p?.PaymentID ?? p?.externalPaymentId ?? p?.txnId ?? "").trim().slice(0, 120),
      date: normalizePaymentDateYmd(p?.date ?? p?.Date ?? p?.PaymentDate ?? ""),
      grossAmount: ROUND2(toNum(p?.amount ?? p?.Amount ?? p?.grossAmount, 0)),
    }))
    .filter((p) => Math.abs(p.grossAmount) > 0.005)
    .sort((a, b) => (a.date || "9999-99-99").localeCompare(b.date || "9999-99-99"));

  if (cleanPays.length === 0 && Math.abs(toNum(amountPaidGross, 0)) > 0.01) {
    cleanPays.push({
      externalPaymentId: "",
      date: normalizePaymentDateYmd(fallbackPaidDateYmd),
      grossAmount: ROUND2(toNum(amountPaidGross, 0)),
    });
  }

  const settled = [];
  let paidNetSum = 0;
  for (let i = 0; i < cleanPays.length; i++) {
    const p = cleanPays[i];
    const net = ROUND2(p.grossAmount * netRatio);
    paidNetSum = ROUND2(paidNetSum + net);
    const vat = effVatRate > 0 ? ROUND2(p.grossAmount - net) : 0;
    settled.push({
      trancheIndex: i,
      trancheKind: "actual_settled",
      amountNet: net,
      amountVat: vat,
      amountGross: ROUND2(net + vat),
      ofWhichRecharged: ROUND2(net * rechRatio),
      expectedOrPaidDate: p.date || normalizePaymentDateYmd(fallbackPaidDateYmd),
      overridePaymentDate: "",
      status: "paid",
      externalPaymentId: p.externalPaymentId,
      notes: cleanPays.length > 1 ? `Part payment ${i + 1}` : "Part payment",
    });
  }

  let remNet = ROUND2(pNet - paidNetSum);
  const settledGrossSum = ROUND2(settled.reduce((s, t) => s + t.amountGross, 0));
  if (
    settled.length > 1 &&
    Math.abs(toNum(amountDueGross, 0)) <= 0.01 &&
    Math.abs(pGross - settledGrossSum) <= 0.02 &&
    Math.abs(remNet) > 0 &&
    Math.abs(remNet) <= 0.05
  ) {
    const last = settled[settled.length - 1];
    last.amountNet = ROUND2(last.amountNet + remNet);
    last.amountVat = effVatRate > 0 ? ROUND2(last.amountGross - last.amountNet) : 0;
    last.ofWhichRecharged = ROUND2(last.amountNet * rechRatio);
    paidNetSum = pNet;
    remNet = 0;
  }
  const openLegs = [];

  if (Math.abs(toNum(amountDueGross, 0)) > 0.01 && Math.abs(remNet) >= 0.01) {
    const prevOpen = (Array.isArray(existingOpenTranches) ? existingOpenTranches : []).filter((t) => !isSettledTranche(t));
    if (prevOpen.length >= 2) {
      // Preserve user-configured instalment schedule FIFO against incoming payments
      const prevOpenSum = ROUND2(prevOpen.reduce((s, t) => s + toNum(t.amount_net ?? t.amountNet, 0), 0));
      let toConsume = ROUND2(Math.max(0, prevOpenSum - remNet));
      for (const leg of prevOpen) {
        const legNet = ROUND2(toNum(leg.amount_net ?? leg.amountNet, 0));
        let keepNet = legNet;
        if (toConsume > 0.005) {
          if (Math.abs(legNet) <= Math.abs(toConsume) + 0.01) {
            toConsume = ROUND2(toConsume - legNet);
            continue;
          }
          keepNet = ROUND2(legNet - toConsume);
          toConsume = 0;
        }
        const vat = ROUND2(keepNet * effVatRate);
        openLegs.push({
          trancheIndex: settled.length + openLegs.length,
          trancheKind: "scheduled_instalment",
          amountNet: keepNet,
          amountVat: vat,
          amountGross: ROUND2(keepNet + vat),
          ofWhichRecharged: ROUND2(keepNet * rechRatio),
          expectedOrPaidDate: normalizePaymentDateYmd(leg.expected_or_paid_date ?? leg.expectedOrPaidDate ?? remainingDueDateYmd),
          overridePaymentDate: normalizePaymentDateYmd(leg.override_payment_date ?? leg.overridePaymentDate ?? ""),
          status: "scheduled",
          externalPaymentId: "",
          notes: String(leg.notes || "").trim(),
        });
      }
      if (openLegs.length > 0) {
        const openSum = ROUND2(openLegs.reduce((s, t) => s + t.amountNet, 0));
        const delta = ROUND2(remNet - openSum);
        if (Math.abs(delta) > 0.005) {
          const last = openLegs[openLegs.length - 1];
          last.amountNet = ROUND2(last.amountNet + delta);
          last.amountVat = ROUND2(last.amountNet * effVatRate);
          last.amountGross = ROUND2(last.amountNet + last.amountVat);
          last.ofWhichRecharged = ROUND2(last.amountNet * rechRatio);
        }
      }
    }

    if (openLegs.length === 0) {
      const firstPrev = prevOpen[0] || null;
      const prevExpectedYmd = normalizePaymentDateYmd(
        firstPrev?.expected_or_paid_date || firstPrev?.expectedOrPaidDate || ""
      );
      const prevOverrideYmd = normalizePaymentDateYmd(
        firstPrev?.override_payment_date || firstPrev?.overridePaymentDate || ""
      );
      const targetDueYmd = normalizePaymentDateYmd(remainingDueDateYmd || "");
      const cleanTodayYmd = normalizePaymentDateYmd(todayYmd || "");
      const shouldRollPastDue = Boolean(
        prevExpectedYmd &&
          !prevOverrideYmd &&
          cleanTodayYmd &&
          prevExpectedYmd < cleanTodayYmd &&
          targetDueYmd &&
          targetDueYmd > prevExpectedYmd
      );
      const resolvedExpectedYmd =
        !prevExpectedYmd || shouldRollPastDue
          ? (targetDueYmd || prevExpectedYmd)
          : prevExpectedYmd;
      const vat = ROUND2(remNet * effVatRate);
      openLegs.push({
        trancheIndex: settled.length,
        trancheKind: "remaining_balance",
        amountNet: remNet,
        amountVat: vat,
        amountGross: ROUND2(remNet + vat),
        ofWhichRecharged: ROUND2(remNet * rechRatio),
        expectedOrPaidDate: resolvedExpectedYmd,
        overridePaymentDate: prevOverrideYmd,
        status: "scheduled",
        externalPaymentId: "",
        notes: "Remaining balance",
      });
    }
  }

  return normalizePaymentTranches([...settled, ...openLegs], {
    parentNetAmount: pNet,
    vatRate: effVatRate,
    vatApplicable,
    parentRecharged,
    todayYmd,
  });
}

/**
 * Formats a concise sentence-case pill label summarizing tranches for a row or header.
 *
 * @param {{ status?: string, settledCount?: number, openCount?: number, trancheCount?: number }} info
 * @returns {string}
 */
export function formatTrancheSummaryLabel(info) {
  const settled = Number(info?.settledCount || 0);
  const open = Number(info?.openCount || 0);
  const total = Number(info?.trancheCount || settled + open);
  if (total <= 1) return "Single payment";
  if (settled > 0 && open > 0) return `${settled} paid, ${open} due`;
  if (settled > 0 && open === 0) return `${settled} paid`;
  return `${open} scheduled instalments`;
}

