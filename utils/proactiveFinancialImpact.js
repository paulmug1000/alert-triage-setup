import {
  isPlaceholderInvoice,
  isDraftInvoice,
  formatSignedGbp,
} from "./helpers.js";
import { resolveEffectiveRetainerMatchCase } from "./retainerPossibleMatchHelpers.js";

function r2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function toMoneyNum_(val) {
  if (val === "" || val === null || val === undefined) return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const raw = String(val).trim();
  if (!raw) return 0;
  const isParenNeg = raw.startsWith("(") && raw.endsWith(")");
  let cleaned = raw.replace(/[£$€,\s()]/g, "");
  if (!cleaned || cleaned === "-") return 0;
  if (isParenNeg && !cleaned.startsWith("-")) cleaned = `-${cleaned}`;
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function fmtGbp_(val) {
  return formatSignedGbp(r2_(val), { useCommas: true });
}

function isTruthyFlag_(val) {
  if (val === true) return true;
  if (typeof val === "string") {
    const low = val.trim().toLowerCase();
    return low === "true" || low === "yes";
  }
  return false;
}

function isExplicitFalseFlag_(val) {
  if (val === false) return true;
  if (typeof val === "string") {
    const low = val.trim().toLowerCase();
    return low === "false" || low === "no";
  }
  return false;
}

function roundHalfAway_(x) {
  const n = Number(x) || 0;
  return n < 0 ? -Math.round(-n) : Math.round(n);
}

/**
 * Resolves the sentence-case job type label ("Retainer" or "Project") for a
 * proactive alert card, supporting both newly emitted and legacy cached alerts.
 */
export function resolveProactiveJobTypeLabel(alert) {
  if (!alert || typeof alert !== "object") return "Project";
  const m = alert.metadata && typeof alert.metadata === "object" ? alert.metadata : {};

  const rawType = String(m.jobType || alert.jobType || "").trim();
  if (/retainer/i.test(rawType)) return "Retainer";
  if (/project/i.test(rawType)) return "Project";

  if (
    isTruthyFlag_(m.isRetainer) ||
    isTruthyFlag_(alert.isRetainer) ||
    isTruthyFlag_(m.isFixedRetainerPeriod) ||
    isTruthyFlag_(alert.isFixedRetainerPeriod) ||
    isTruthyFlag_(m.isVariableRetainer) ||
    isTruthyFlag_(alert.isVariableRetainer)
  ) {
    return "Retainer";
  }

  if (isExplicitFalseFlag_(m.isRetainer) || isExplicitFalseFlag_(alert.isRetainer)) {
    return "Project";
  }

  if (/\bretainer\b/i.test(String(alert.heading || ""))) {
    return "Retainer";
  }

  return "Project";
}

/**
 * Classifies the job shape driving Pulse recognition rules for a proactive alert.
 */
export function resolveProactiveJobKind(alert) {
  if (!alert || typeof alert !== "object") return "project";
  const m = alert.metadata && typeof alert.metadata === "object" ? alert.metadata : {};
  const isVar = isTruthyFlag_(m.isVariableRetainer) || isTruthyFlag_(alert.isVariableRetainer);
  const isFixedPeriod = isTruthyFlag_(m.isFixedRetainerPeriod) || isTruthyFlag_(alert.isFixedRetainerPeriod);
  const label = resolveProactiveJobTypeLabel(alert);

  if (isFixedPeriod) return "fixed_retainer_period";
  if (isVar) return "variable_retainer";

  const hasPeriodMeta = Boolean(
    m.periodLabel ||
      alert.periodLabel ||
      m.periodYm ||
      alert.periodYm ||
      m.retainerPeriodId ||
      alert.retainerPeriodId ||
      (m.periodIndex !== undefined && m.periodIndex !== null && m.periodIndex !== "") ||
      (alert.periodIndex !== undefined && alert.periodIndex !== null && alert.periodIndex !== "")
  );
  if (label === "Retainer" && hasPeriodMeta) {
    return "fixed_retainer_period";
  }
  if (label === "Retainer") return "fixed_retainer_single";
  return "project";
}

function normalizeRecInv_(inv) {
  const gross = inv?.amountNum !== undefined
    ? toMoneyNum_(inv.amountNum)
    : toMoneyNum_(inv?.amountRaw ?? inv?.amount);
  const recharged = inv?.rechargedNum !== undefined
    ? toMoneyNum_(inv.rechargedNum)
    : toMoneyNum_(inv?.rechargedRaw ?? inv?.of_which_recharged);
  const ref = String(inv?.invoiceRef ?? inv?.invoice_ref ?? "").trim();
  const status = String(inv?.status ?? "").trim();
  const rawSlot = inv?.slotIndex ?? inv?.slot_index;
  const slotIdx =
    rawSlot !== null && rawSlot !== undefined && rawSlot !== "" && Number.isInteger(Number(rawSlot))
      ? Number(rawSlot)
      : null;
  return { gross, recharged, ref, status, slotIdx };
}

function normalizeRecExp_(exp) {
  const amt = exp?.amountNum !== undefined
    ? toMoneyNum_(exp.amountNum)
    : toMoneyNum_(exp?.amountRaw ?? exp?.amount);
  return amt;
}

/**
 * Computes exact recognition state for a fixed-schedule retainer billing period,
 * mirroring `services/calcEngine/jobVectors.js` v5 multi-slot / credit-note logic.
 */
export function computeFixedRetainerPeriodRecognitionSnapshot_({
  periodInvoices = [],
  periodExpenses = [],
  baseMonthlyRevenue = 0,
  baseMonthlyDirectCosts = 0,
  rowInterval = 1,
} = {}) {
  const invs = (Array.isArray(periodInvoices) ? periodInvoices : []).map(normalizeRecInv_);
  const exps = Array.isArray(periodExpenses) ? periodExpenses : [];

  const slot0 =
    invs.find((i) => i.slotIdx === 0) ||
    (invs.every((i) => i.slotIdx === null) ? invs[0] : null) ||
    null;

  const slot1Gross = slot0 ? r2_(slot0.gross) : 0;
  const slot1Recharged = slot0 ? r2_(slot0.recharged) : 0;
  const slot1NetFee = r2_(slot1Gross - slot1Recharged);

  let slot1IsPlaceholder = false;
  let slot1IsDraft = false;
  if (slot0 && (Math.abs(slot1Gross) > 0.005 || Math.abs(slot1Recharged) > 0.005)) {
    const stLow = slot0.status.toLowerCase();
    const isSentOrPaid =
      (stLow === "sent" || /\bsent\b/.test(stLow) || stLow.includes("paid") || stLow.includes("overdue")) &&
      !stLow.includes("draft") &&
      !stLow.includes("unsent");
    slot1IsPlaceholder = Boolean(isPlaceholderInvoice(slot0.ref, slot0.status) && !isSentOrPaid);
    slot1IsDraft = Boolean(!slot1IsPlaceholder && isDraftInvoice(slot0.ref, slot0.status));
  }

  let extraRealInvoiceFee = 0;
  let extraPlaceholderInvoiceFee = 0;
  let periodNetFee = 0;
  let periodPositiveFee = 0;
  let placeholderOrDraftFee = 0;
  for (const inv of invs) {
    const fee = r2_(inv.gross - inv.recharged);
    periodNetFee += fee;
    if (fee > 0) periodPositiveFee += fee;

    if (Math.abs(inv.gross) > 0.005 || Math.abs(fee) > 0.005) {
      const stLow = inv.status.toLowerCase();
      const isPh = isPlaceholderInvoice(inv.ref, inv.status);
      const isDraftOrUnsent = !stLow || stLow.includes("draft") || stLow.includes("unsent");
      const isSentOrPaid =
        (stLow === "sent" || /\bsent\b/.test(stLow) || stLow.includes("paid") || stLow.includes("overdue")) &&
        !stLow.includes("draft") &&
        !stLow.includes("unsent");
      const isPhOrDraft = (isPh && !isSentOrPaid) || (!isPh && isDraftInvoice(inv.ref, inv.status));
      if (isPhOrDraft && fee > 0) {
        placeholderOrDraftFee += fee;
      }
      if (inv !== slot0) {
        const isRealSentOrPaid = !isPh && !isDraftOrUnsent && isSentOrPaid;
        if (isRealSentOrPaid) {
          extraRealInvoiceFee += fee;
        } else {
          extraPlaceholderInvoiceFee += fee;
        }
      }
    }
  }
  periodNetFee = r2_(periodNetFee);
  periodPositiveFee = r2_(periodPositiveFee);
  placeholderOrDraftFee = r2_(placeholderOrDraftFee);
  extraRealInvoiceFee = r2_(extraRealInvoiceFee);
  extraPlaceholderInvoiceFee = r2_(extraPlaceholderInvoiceFee);

  const expectedPeriodMonths = Math.max(1, Number(rowInterval) || 1);
  const baseRevNum = toMoneyNum_(baseMonthlyRevenue);
  const baseDcNum = toMoneyNum_(baseMonthlyDirectCosts);
  const periodActive = periodPositiveFee > 0.005 || Math.abs(periodNetFee) > 0.005;

  if (periodActive) {
    const spanFee = periodNetFee > 0.005 ? periodNetFee : periodPositiveFee;
    const recognizedSpreadMonths =
      baseRevNum > 0 && spanFee > 0.005 ? Math.max(1, roundHalfAway_(spanFee / baseRevNum)) : 1;
    const spreadMonthMismatch = recognizedSpreadMonths !== expectedPeriodMonths;
    const totalPeriodExp = r2_(exps.reduce((sum, e) => sum + normalizeRecExp_(e), 0));
    return {
      recognitionSource: "period_invoices",
      recognisedRevenue: periodNetFee.toFixed(2),
      recognisedDirectCosts: totalPeriodExp.toFixed(2),
      placeholderOrDraftFee: placeholderOrDraftFee.toFixed(2),
      slot1NetFee: slot1NetFee.toFixed(2),
      slot1IsPlaceholder,
      slot1IsDraft,
      extraRealInvoiceFee: extraRealInvoiceFee.toFixed(2),
      extraPlaceholderInvoiceFee: extraPlaceholderInvoiceFee.toFixed(2),
      spreadMonthMismatch,
      recognizedSpreadMonths,
      expectedPeriodMonths,
    };
  }

  return {
    recognitionSource: "retainer_budget",
    recognisedRevenue: r2_(baseRevNum * expectedPeriodMonths).toFixed(2),
    recognisedDirectCosts: r2_(baseDcNum * expectedPeriodMonths).toFixed(2),
    placeholderOrDraftFee: placeholderOrDraftFee.toFixed(2),
    slot1NetFee: slot1NetFee.toFixed(2),
    slot1IsPlaceholder,
    slot1IsDraft,
    extraRealInvoiceFee: extraRealInvoiceFee.toFixed(2),
    extraPlaceholderInvoiceFee: extraPlaceholderInvoiceFee.toFixed(2),
    spreadMonthMismatch: false,
    recognizedSpreadMonths: expectedPeriodMonths,
    expectedPeriodMonths,
  };
}

function getField_(alert, m, key) {
  if (m && m[key] !== undefined && m[key] !== null && m[key] !== "") return m[key];
  if (alert && alert[key] !== undefined && alert[key] !== null && alert[key] !== "") return alert[key];
  return undefined;
}

/**
 * Generates a concise, plain-English financial recognition impact note for a
 * proactive alert explaining whether revenue/profit is currently recognised
 * correctly, overstated, understated, ignored, or double-counted.
 */
export function buildProactiveFinancialImpactNote(alert) {
  if (!alert || typeof alert !== "object") return null;
  const m = alert.metadata && typeof alert.metadata === "object" ? alert.metadata : {};
  const alertType = String(alert.alertType || "").trim();
  const jobKind = resolveProactiveJobKind(alert);
  const jobTypeLabel = resolveProactiveJobTypeLabel(alert);

  const recognitionSource = String(getField_(alert, m, "recognitionSource") || "").trim();
  const hasRecRev = getField_(alert, m, "recognisedRevenue") !== undefined;
  const recRev = toMoneyNum_(getField_(alert, m, "recognisedRevenue"));
  const hasRecDc = getField_(alert, m, "recognisedDirectCosts") !== undefined;
  const recDc = toMoneyNum_(getField_(alert, m, "recognisedDirectCosts"));
  const slot1IsPlaceholder = isTruthyFlag_(getField_(alert, m, "slot1IsPlaceholder"));
  const slot1IsDraft = isTruthyFlag_(getField_(alert, m, "slot1IsDraft"));
  const extraRealInvoiceFee = toMoneyNum_(getField_(alert, m, "extraRealInvoiceFee"));
  const extraPlaceholderInvoiceFee = toMoneyNum_(getField_(alert, m, "extraPlaceholderInvoiceFee"));
  const spreadMonthMismatch = isTruthyFlag_(getField_(alert, m, "spreadMonthMismatch"));
  const recognizedSpreadMonths = Number(getField_(alert, m, "recognizedSpreadMonths") || 0);
  const expectedPeriodMonths = Number(getField_(alert, m, "expectedPeriodMonths") || 0);

  if (alertType === "uninvoiced_revenue") {
    const feeRev = toMoneyNum_(getField_(alert, m, "feeRevenue") ?? getField_(alert, m, "revenue"));
    const rechBudget = toMoneyNum_(getField_(alert, m, "rechargedExpenses"));
    const feeInv = toMoneyNum_(getField_(alert, m, "feeInvoiced") ?? getField_(alert, m, "totalInvoiced"));
    const rechInv = toMoneyNum_(getField_(alert, m, "rechargedInvoiced"));
    const uninvTotal = toMoneyNum_(getField_(alert, m, "uninvoicedAmount"));
    const uninvFee =
      getField_(alert, m, "uninvoicedFee") !== undefined
        ? toMoneyNum_(getField_(alert, m, "uninvoicedFee"))
        : Math.max(0, r2_(feeRev - feeInv));
    const uninvRech =
      getField_(alert, m, "uninvoicedRecharged") !== undefined
        ? toMoneyNum_(getField_(alert, m, "uninvoicedRecharged"))
        : Math.max(0, r2_(rechBudget - rechInv));

    if (jobKind === "fixed_retainer_period") {
      if ((recognitionSource === "period_invoices" || recognitionSource === "primary_invoice") && hasRecRev) {
        const spreadWarning =
          spreadMonthMismatch && recognizedSpreadMonths > 0 && expectedPeriodMonths > 0
            ? ` Because this differs from the monthly retainer fee, Pulse is currently spreading it across ${recognizedSpreadMonths} months instead of ${expectedPeriodMonths}, which may shift later billing periods.`
            : "";

        const explicitPhOrDraft = getField_(alert, m, "placeholderOrDraftFee");
        const phOrDraftAmt =
          explicitPhOrDraft !== undefined
            ? toMoneyNum_(explicitPhOrDraft)
            : r2_(
                (slot1IsPlaceholder || slot1IsDraft ? toMoneyNum_(getField_(alert, m, "slot1NetFee")) : 0) +
                  Math.max(0, extraPlaceholderInvoiceFee)
              );

        if (phOrDraftAmt > 0.01) {
          return {
            severity: "warning",
            headline: `Revenue impact: ${fmtGbp_(recRev)} is currently being recognised (includes ${fmtGbp_(phOrDraftAmt)} in draft or placeholder invoice(s))`,
            detail: `For fixed retainers, Pulse sums all attached invoice and credit-note entries (including placeholders and drafts) in P&L revenue until capped or removed. Only ${fmtGbp_(feeInv)} has been sent or paid so far.${spreadWarning}`,
          };
        }

        if (Math.abs(recRev - feeInv) <= 1.0) {
          return {
            severity: spreadMonthMismatch ? "warning" : "info",
            headline: `Revenue impact: recognised revenue already matches the ${fmtGbp_(feeInv)} invoiced`,
            detail: `Pulse sums all invoice and credit-note entries attached to this billing period, so P&L revenue already matches ${fmtGbp_(feeInv)} and the uninvoiced ${fmtGbp_(uninvTotal)} is not counted in P&L revenue or cashflow.${spreadWarning}`,
          };
        }

        return {
          severity: "warning",
          headline: `Revenue impact: ${fmtGbp_(recRev)} is currently being recognised for this period`,
          detail: `Fixed retainer period revenue sums all attached invoice and credit-note entries (${fmtGbp_(recRev)}), compared against an expected fee of ${fmtGbp_(feeRev)} and real sent/paid invoices of ${fmtGbp_(feeInv)}.${spreadWarning}`,
        };
      }

      if (recognitionSource === "retainer_budget" && hasRecRev) {
        return {
          severity: "warning",
          headline: `Revenue impact: full ${fmtGbp_(recRev)} period budget is currently being recognised`,
          detail: `Because this billing period has no attached invoice or credit-note entries, Pulse falls back to the retainer's base fee (${fmtGbp_(recRev)}) in P&L revenue. If no further invoice will be sent, recognised revenue is overstated by ${fmtGbp_(uninvTotal)}.`,
        };
      }

      return {
        severity: "info",
        headline: "Revenue impact: period revenue is driven by attached invoice and credit-note entries",
        detail: "For fixed retainers, recognised P&L revenue sums all invoice and credit-note entries attached to each billing period rather than the base monthly budget.",
      };
    }

    if (uninvFee > 0.01) {
      const rechTail =
        uninvRech > 0.01
          ? ` The uninvoiced ${fmtGbp_(uninvRech)} of recharged expenses is not counted in revenue; expense recovery only uses amounts billed on invoices.`
          : "";
      return {
        severity: "warning",
        headline: `Revenue impact: ${fmtGbp_(uninvFee)} of uninvoiced fee is currently being recognised`,
        detail: `Recognised P&L revenue comes from the confirmed job revenue figure (${fmtGbp_(feeRev)}), not attached invoices. The full ${fmtGbp_(feeRev)} is being counted even though only ${fmtGbp_(feeInv)} is sent or paid, so revenue is overstated if the remaining ${fmtGbp_(uninvFee)} will not be billed. Cashflow only includes recorded invoices and placeholders.${rechTail}`,
      };
    }

    if (uninvRech > 0.01) {
      return {
        severity: "info",
        headline: "Revenue impact: fee revenue is correctly recognised; recharged recovery is understated",
        detail: `Fee revenue (${fmtGbp_(feeRev)}) is fully billed and recognised in P&L. Recharged expenses are not counted as revenue; Pulse only credits the recharged amount actually billed on invoices (${fmtGbp_(rechInv)}) against expenses in P&L and cashflow.`,
      };
    }

    return null;
  }

  if (alertType === "revenue_mismatch") {
    const isRechOnly = isTruthyFlag_(getField_(alert, m, "rechargedOnlyMismatch"));
    const billableBudget = toMoneyNum_(getField_(alert, m, "billableBudget") ?? getField_(alert, m, "revenue"));
    const feeRev =
      getField_(alert, m, "feeRevenue") !== undefined
        ? toMoneyNum_(getField_(alert, m, "feeRevenue"))
        : Math.max(0, r2_(billableBudget - toMoneyNum_(getField_(alert, m, "rechargedExpenses"))));
    const rechBudget = toMoneyNum_(getField_(alert, m, "rechargedExpenses"));
    const totalInv = toMoneyNum_(getField_(alert, m, "totalInvoiced"));
    const feeInv =
      getField_(alert, m, "feeInvoiced") !== undefined
        ? toMoneyNum_(getField_(alert, m, "feeInvoiced"))
        : Math.max(0, r2_(totalInv - toMoneyNum_(getField_(alert, m, "rechargedInvoiced"))));
    const rechInv = toMoneyNum_(getField_(alert, m, "rechargedInvoiced"));
    const totalDiff = r2_(totalInv - billableBudget);
    const feeDiff = r2_(feeInv - feeRev);
    const rechDiff = r2_(rechInv - rechBudget);
    const manualPhCount = parseInt(getField_(alert, m, "manualPlaceholderCount") ?? 0, 10) || 0;
    const manualPhTotal = toMoneyNum_(getField_(alert, m, "manualPlaceholderTotal"));

    if (isRechOnly || (Math.abs(totalDiff) <= 1.0 && Math.abs(rechDiff) > 1.0)) {
      const direction = rechDiff > 0 ? "higher" : "lower";
      return {
        severity: "warning",
        headline: `Expense recovery impact: invoiced recharged amount is ${fmtGbp_(Math.abs(rechDiff))} ${direction} than budgeted`,
        detail: `Recharged expenses are not counted in recognised revenue. Instead, Pulse credits the recharged amount on invoices (${fmtGbp_(rechInv)}) against expenses in actual months rather than the job's recharged budget (${fmtGbp_(rechBudget)}), so P&L expense recovery is currently ${fmtGbp_(Math.abs(rechDiff))} ${direction}.`,
      };
    }

    if (billableBudget <= 0.01 && totalInv > 0.01) {
      return {
        severity: "warning",
        headline: `Revenue impact: £0.00 is currently being recognised — ${fmtGbp_(totalInv)} invoiced is ignored`,
        detail: `Recognised P&L revenue uses the confirmed job revenue budget (£0.00), so none of the ${fmtGbp_(totalInv)} invoiced is being counted in recognised revenue. The invoiced amount is only included in cashflow and VAT.`,
      };
    }

    if (jobKind === "fixed_retainer_period") {
      const mixedSplit = getField_(alert, m, "mixedRetainerSplit");
      const isMixed = Boolean(mixedSplit?.isMixedRetainerInvoice);
      const hasOverflow = Boolean(getField_(alert, m, "scheduleOverflow"));
      const overflowMonths = parseInt(getField_(alert, m, "overflowMonths") ?? 0, 10) || 0;
      const shiftedPeriodsCount = parseInt(getField_(alert, m, "shiftedPeriodsCount") ?? 0, 10) || 0;
      const spreadSpan = String(getField_(alert, m, "recognizedSpreadPeriodLabel") || "").trim();
      const expectedSpan = String(getField_(alert, m, "periodLabel") || "").trim();
      const perMonthRec = recognizedSpreadMonths > 0 ? r2_(recRev / recognizedSpreadMonths) : recRev;
      const monthlyBudget = expectedPeriodMonths > 0 ? r2_(feeRev / expectedPeriodMonths) : feeRev;
      const spreadSpanPart = spreadSpan ? ` (${spreadSpan})` : "";
      const expectedSpanPart = expectedSpan ? ` (${expectedSpan})` : "";
      const spreadMoUnit = recognizedSpreadMonths === 1 ? "month" : "months";
      const expectedMoUnit = expectedPeriodMonths === 1 ? "month" : "months";
      const overflowNote = hasOverflow
        ? ` The billing schedule overflows the contract duration by ${overflowMonths} month${overflowMonths === 1 ? "" : "s"}, which can shift later billing periods.`
        : "";
      if (isMixed) {
        const retAmt = toMoneyNum_(mixedSplit.retainerTotal);
        const extAmt = toMoneyNum_(mixedSplit.extraTotal);
        const mixedSpreadNote =
          spreadMonthMismatch && recognizedSpreadMonths > 1
            ? ` Pulse is currently spreading the full ${fmtGbp_(recRev)} at ${fmtGbp_(perMonthRec)}/month across ${recognizedSpreadMonths} ${spreadMoUnit}${spreadSpanPart} instead of ${expectedPeriodMonths} ${expectedMoUnit}${expectedSpanPart}.`
            : "";
        return {
          severity: "warning",
          headline: `Revenue impact: invoice mixes ${fmtGbp_(retAmt)} retainer fee with ${fmtGbp_(extAmt)} extra items`,
          detail: `Because this invoice combines the regular retainer fee (${fmtGbp_(retAmt)}) with extra ad-hoc items (${fmtGbp_(extAmt)}), keeping it on the retainer can distort monthly revenue recognition and spread periods.${mixedSpreadNote}${overflowNote} Split the extra items into a separate ad-hoc project to recognise each amount in the right month.`,
        };
      }
      if ((recognitionSource === "period_invoices" || recognitionSource === "primary_invoice") && hasRecRev) {
        if (spreadMonthMismatch && recognizedSpreadMonths > 0 && expectedPeriodMonths > 0) {
          const sameMonthlyRate = Math.abs(perMonthRec - monthlyBudget) <= 1.0;
          const spreadExplanation = sameMonthlyRate
            ? `Pulse divides the attached invoice (${fmtGbp_(recRev)}) by the ${fmtGbp_(monthlyBudget)} monthly retainer fee, so it recognises ${fmtGbp_(perMonthRec)}/month across ${recognizedSpreadMonths} ${spreadMoUnit}${spreadSpanPart} rather than booking all ${fmtGbp_(recRev)} into ${expectedSpan || "this period"}.`
            : `Pulse divides the attached invoice (${fmtGbp_(recRev)}) by the ${fmtGbp_(monthlyBudget)} monthly retainer fee to infer duration, recognising ${fmtGbp_(perMonthRec)}/month across ${recognizedSpreadMonths} ${spreadMoUnit}${spreadSpanPart} instead of ${fmtGbp_(monthlyBudget)}/month in ${expectedSpan || "this period"}.`;
          const shiftNote = hasOverflow
            ? overflowNote
            : (shiftedPeriodsCount > 0
              ? ` Later billing periods may be pushed forward unless this invoice genuinely covers ${recognizedSpreadMonths} retainer months.`
              : "");
          return {
            severity: "warning",
            headline: `Revenue impact: ${fmtGbp_(recRev)} is recognised at ${fmtGbp_(perMonthRec)}/month across ${recognizedSpreadMonths} ${spreadMoUnit}${spreadSpanPart} instead of ${expectedPeriodMonths} ${expectedMoUnit}${expectedSpanPart}`,
            detail: `${spreadExplanation}${shiftNote}`,
          };
        }
        return {
          severity: "info",
          headline: `Revenue impact: full ${fmtGbp_(recRev)} invoiced is already being recognised`,
          detail: `Fixed retainer period revenue sums all invoice and credit-note entries for the period rather than the expected monthly fee (${fmtGbp_(feeRev)}), so the difference is already counted in P&L revenue as well as cashflow and VAT.${overflowNote}`,
        };
      }
      return {
        severity: "info",
        headline: "Revenue impact: all invoice and credit-note entries for the period count in P&L revenue",
        detail: `For fixed retainers, P&L revenue for a billing period sums all attached invoice and credit-note entries (net of recharged expenses) as well as cashflow and VAT.${overflowNote}`,
      };
    }

    const manualPhNote =
      manualPhCount > 0 && manualPhTotal > 0.01
        ? ` Note: ${fmtGbp_(manualPhTotal)} in manual placeholder invoice(s) is also included in cashflow.`
        : "";

    if (feeDiff > 1.0 || (totalDiff > 1.0 && Math.abs(rechDiff) <= 1.0)) {
      const overAmt = feeDiff > 1.0 ? feeDiff : totalDiff;
      return {
        severity: "warning",
        headline: `Revenue impact: extra ${fmtGbp_(overAmt)} invoiced is currently ignored in recognised revenue`,
        detail: `Recognised P&L revenue comes from the confirmed job revenue budget (${fmtGbp_(feeRev)}), not attached invoices. The additional ${fmtGbp_(overAmt)} invoiced is not being counted in recognised revenue (so revenue is understated), while the full ${fmtGbp_(totalInv)} is included in cashflow and VAT.${manualPhNote}`,
      };
    }

    if (feeDiff < -1.0 || totalDiff < -1.0) {
      const underAmt = Math.abs(feeDiff < -1.0 ? feeDiff : totalDiff);
      return {
        severity: "warning",
        headline: `Revenue impact: full ${fmtGbp_(feeRev)} budget is being recognised — ${fmtGbp_(underAmt)} above invoiced`,
        detail: `Recognised P&L revenue uses the confirmed job revenue budget (${fmtGbp_(feeRev)}), even though only ${fmtGbp_(feeInv)} is invoiced or scheduled. If the shortfall will not be billed, recognised revenue is currently overstated; cashflow only reflects ${fmtGbp_(totalInv)}.${manualPhNote}`,
      };
    }

    if (Math.abs(rechDiff) > 1.0) {
      const direction = rechDiff > 0 ? "higher" : "lower";
      return {
        severity: "warning",
        headline: `Expense recovery impact: invoiced recharged amount is ${fmtGbp_(Math.abs(rechDiff))} ${direction} than budgeted`,
        detail: `Recharged expenses are not counted in recognised revenue. Pulse credits the recharged amount on invoices (${fmtGbp_(rechInv)}) against expenses in actual months rather than the job's recharged budget (${fmtGbp_(rechBudget)}), so P&L expense recovery is currently ${fmtGbp_(Math.abs(rechDiff))} ${direction}.`,
      };
    }

    return null;
  }

  if (alertType === "retainer_schedule_anomaly") {
    const anomalyKind = String(getField_(alert, m, "anomalyKind") || "").trim();
    if (anomalyKind === "schedule_overflow") {
      const inferred = parseInt(getField_(alert, m, "inferredMonths") ?? 0, 10) || 0;
      const contract = parseInt(getField_(alert, m, "contractMonths") ?? 0, 10) || 0;
      return {
        severity: "warning",
        headline: `Revenue impact: billing schedule extends beyond the ${contract}-month contract (${inferred} months inferred)`,
        detail: "Multi-month or combined retainer invoices can push later billing periods past the contract end date. Check each billing period's amount and confirm whether any extra items belong on a separate ad-hoc project.",
      };
    }
    if (anomalyKind === "duplicate_month_invoices") {
      const pLabel = String(getField_(alert, m, "periodLabel") || getField_(alert, m, "periodYm") || "this month").trim();
      return {
        severity: "warning",
        headline: `Revenue impact: multiple separate invoices dated in ${pLabel} on a monthly retainer`,
        detail: "When two separate invoices dated in the same month sit on different billing periods of a monthly retainer, the second entry can shift subsequent billing periods forward. Confirm whether the extra invoice belongs on a separate ad-hoc project.",
      };
    }
    if (anomalyKind === "full_month_date_shift") {
      const invRef = String(getField_(alert, m, "invoiceRef") || "this invoice").trim();
      const shiftDays = parseInt(getField_(alert, m, "shiftDays") ?? 0, 10) || 0;
      return {
        severity: "warning",
        headline: `Cashflow impact: send date for invoice ${invRef} shifted by ${Math.abs(shiftDays)} days`,
        detail: "A full-month send date change can shift expected payment timing and monthly revenue alignment. Confirm this invoice is attached to the right retainer billing period.",
      };
    }
    return {
      severity: "warning",
      headline: "Revenue impact: retainer billing schedule needs review",
      detail: "Confirm that each invoice matches its intended billing period and that extra ad-hoc work is recorded separately.",
    };
  }

  if (alertType === "uninvoiced_new_job") {
    const feeRev = toMoneyNum_(getField_(alert, m, "feeRevenue") ?? getField_(alert, m, "revenue"));
    const isRet = jobTypeLabel === "Retainer";
    return {
      severity: "warning",
      headline: `Revenue impact: confirmed revenue (${fmtGbp_(feeRev)}${isRet ? "/month" : ""}) is already being recognised with £0.00 invoiced`,
      detail: isRet
        ? `Pulse is counting ${fmtGbp_(feeRev)} per month in P&L revenue across the retainer contract dates even though no real invoices have been recorded yet. If this retainer has not started or was cancelled, revenue is overstated.`
        : `Pulse is counting the confirmed job revenue (${fmtGbp_(feeRev)}) in P&L revenue across the job dates even though no real invoices have been recorded yet. If billing is delayed or the job was cancelled, revenue and cashflow timing may be out of sync.`,
    };
  }

  if (alertType === "retainer_invoice") {
    const rev = toMoneyNum_(getField_(alert, m, "revenue"));
    const matchCase = resolveEffectiveRetainerMatchCase(alert, m);
    const matchAmt = toMoneyNum_(getField_(alert, m, "possibleMatchAmount"));
    const matchConfirmed = Boolean(getField_(alert, m, "possibleMatchConfirmedRow"));

    if (matchCase === "credit_adjusted") {
      const retFee = toMoneyNum_(getField_(alert, m, "possibleMatchRetainerFeeAmount")) || rev;
      const creditAbs = Math.abs(toMoneyNum_(getField_(alert, m, "possibleMatchAdjustmentAmount"))) || Math.max(0, retFee - matchAmt);
      if (matchConfirmed) {
        return {
          severity: "warning",
          headline: `Revenue impact: scheduled fee (${fmtGbp_(rev)}) is still recognised alongside the attached ${fmtGbp_(matchAmt)} credit-adjusted invoice`,
          detail: `Because this credit-adjusted invoice (${fmtGbp_(matchAmt)} net after ${fmtGbp_(creditAbs)} credit) is attached to another confirmed job while this retainer still recognises ${fmtGbp_(rev)}, P&L revenue is currently double-counted. Move the invoice onto this retainer to set this single billing period to ${fmtGbp_(matchAmt)}.`,
        };
      }
      return {
        severity: "warning",
        headline: `Revenue impact: full retainer fee (${fmtGbp_(rev)}) is still being recognised instead of the ${fmtGbp_(matchAmt)} credit-adjusted invoice`,
        detail: `Pulse is still recognising the full ${fmtGbp_(rev)} scheduled fee for this billing period. Attach the invoice to this retainer to apply the ${fmtGbp_(creditAbs)} credit to this single period without changing future months.`,
      };
    }

    if (matchCase === "mixed_extra") {
      const retFee = toMoneyNum_(getField_(alert, m, "possibleMatchRetainerFeeAmount")) || rev;
      const extraAbs = Math.abs(toMoneyNum_(getField_(alert, m, "possibleMatchAdjustmentAmount"))) || Math.max(0, matchAmt - retFee);
      if (matchConfirmed) {
        return {
          severity: "warning",
          headline: `Revenue impact: scheduled fee (${fmtGbp_(rev)}) is still recognised alongside the attached ${fmtGbp_(matchAmt)} combined invoice`,
          detail: `Because this combined invoice (${fmtGbp_(retFee)} retainer fee plus ${fmtGbp_(extraAbs)} additional items) is attached to another confirmed job while this retainer still recognises ${fmtGbp_(rev)}, the ${fmtGbp_(retFee)} retainer portion is currently double-counted. Split the invoice to allocate ${fmtGbp_(retFee)} to this retainer and ${fmtGbp_(extraAbs)} separately.`,
        };
      }
      return {
        severity: "warning",
        headline: `Revenue impact: only the ${fmtGbp_(rev)} retainer fee is currently recognised (${fmtGbp_(extraAbs)} additional items unallocated)`,
        detail: `This ${fmtGbp_(matchAmt)} invoice includes ${fmtGbp_(retFee)} for the retainer plus ${fmtGbp_(extraAbs)} in additional items. Split the invoice to attach ${fmtGbp_(retFee)} to this retainer period and record the extra ${fmtGbp_(extraAbs)} separately.`,
      };
    }

    if (matchCase === "changed") {
      if (matchConfirmed) {
        return {
          severity: "warning",
          headline: `Revenue impact: scheduled fee (${fmtGbp_(rev)}) is still recognised alongside the attached ${fmtGbp_(matchAmt)} invoice`,
          detail: `Because the possible match (${fmtGbp_(matchAmt)}) is already attached to a confirmed job while this retainer still expects ${fmtGbp_(rev)}, P&L revenue may be double-counted or using the wrong monthly value until reconciled.`,
        };
      }
      return {
        severity: "warning",
        headline: `Revenue impact: scheduled retainer fee (${fmtGbp_(rev)}) is still being recognised instead of ${fmtGbp_(matchAmt)}`,
        detail: `Pulse continues recognising the scheduled retainer fee (${fmtGbp_(rev)}) until the retainer amount is updated or the ${fmtGbp_(matchAmt)} invoice is attached. If the retainer value has changed, P&L revenue and cashflow are currently overstated or understated.`,
      };
    }

    if (matchCase === "draft") {
      return {
        severity: "warning",
        headline: `Revenue impact: retainer revenue (${fmtGbp_(rev)}) is already recognised, though the invoice is still draft`,
        detail: `Recognised P&L revenue already includes this retainer period (${fmtGbp_(rev)}), while cashflow relies on the expected send date until the draft invoice is sent.`,
      };
    }

    if (matchCase === "matches") {
      return {
        severity: "warning",
        headline: `Revenue impact: retainer fee (${fmtGbp_(rev)}) is being recognised — confirm the invoice is not double-counted`,
        detail: matchConfirmed
          ? `A matching invoice (${fmtGbp_(matchAmt)}) is already attached to a confirmed job. If both remain active, P&L revenue and cashflow could be double-counted.`
          : `Pulse is already recognising ${fmtGbp_(rev)} for this retainer. Attaching the unlinked ${fmtGbp_(matchAmt)} invoice will keep cashflow and VAT aligned without changing recognised revenue.`,
      };
    }

    return {
      severity: "warning",
      headline: `Revenue impact: scheduled retainer revenue (${fmtGbp_(rev)}) is still being recognised`,
      detail: `Pulse continues counting ${fmtGbp_(rev)} per billing period in P&L revenue and placeholder cashflow even though no invoice has been sent. If the retainer has ended or paused, revenue is currently overstated.`,
    };
  }

  if (alertType === "duplicate_confirmed_job") {
    const dupCount = parseInt(getField_(alert, m, "duplicateCount") ?? 2, 10) || 2;
    const dupRev = toMoneyNum_(getField_(alert, m, "duplicatedRevenue"));
    const dupDc = toMoneyNum_(getField_(alert, m, "duplicatedDirectCosts"));
    const dcNote = dupDc > 0.01 ? ` and ${fmtGbp_(dupDc)} in direct costs` : "";
    return {
      severity: "warning",
      headline: `Revenue impact: duplicate entry appears to be double-counting ${fmtGbp_(dupRev)}${jobTypeLabel === "Retainer" ? " per month" : ""}${dcNote}`,
      detail: `This confirmed job appears ${dupCount} times with identical dates and fee. Unless these represent genuinely separate contracts with distinct invoices, remove the duplicate entry to avoid overstating P&L revenue, profit, cashflow, and VAT.`,
    };
  }

  if (alertType === "pipeline_confirmed_overlap") {
    const rawLike = getField_(alert, m, "likelihood");
    let likeStr = "";
    if (rawLike !== undefined && rawLike !== null && rawLike !== "") {
      const n = Number(String(rawLike).replace(/%/g, "").trim());
      if (Number.isFinite(n)) {
        const pct = String(rawLike).includes("%") || n > 1 ? Math.round(n) : Math.round(n * 100);
        likeStr = `${pct}%`;
      }
    }
    return {
      severity: "warning",
      headline: "Revenue impact: job revenue is currently being double-counted in pipeline forecasts",
      detail: `This job is recognised at 100% in confirmed jobs and is also still counted in pipeline forecasts${likeStr ? ` at ${likeStr} likelihood` : ""}, inflating total forecast revenue, profit, and cashflow until the pipeline entry is closed out.`,
    };
  }

  if (alertType === "direct_costs_mismatch") {
    const budget = toMoneyNum_(getField_(alert, m, "expectedForRow") ?? getField_(alert, m, "directCosts"));
    const expTotal = toMoneyNum_(getField_(alert, m, "totalExpenses") ?? getField_(alert, m, "childExp"));
    const diffSigned = r2_(expTotal - budget);
    const absDiff = Math.abs(diffSigned);

    if (jobKind === "fixed_retainer_period") {
      if (recognitionSource === "retainer_budget") {
        return {
          severity: "warning",
          headline: `Profit impact: monthly direct cost budget (${fmtGbp_(hasRecDc ? recDc : budget)}) is currently being recognised`,
          detail: `Because this billing period has no attached invoice or credit-note entries, P&L direct costs fall back to the retainer's base budget (${fmtGbp_(hasRecDc ? recDc : budget)}) while cashflow reflects the attached expenses (${fmtGbp_(expTotal)}).`,
        };
      }
      return {
        severity: "info",
        headline: `Profit impact: full ${fmtGbp_(expTotal)} in period expenses is already being recognised`,
        detail: `For fixed retainer billing periods, P&L direct costs use the expenses attached to that period (${fmtGbp_(expTotal)}) rather than the monthly budget (${fmtGbp_(budget)}), so the difference is already reflected in P&L profit and cashflow.`,
      };
    }

    if (diffSigned > 1.0) {
      return {
        severity: "warning",
        headline: `Profit impact: extra ${fmtGbp_(absDiff)} in expenses is currently ignored in P&L direct costs`,
        detail: `P&L direct costs use the job's direct cost budget (${fmtGbp_(budget)}), not attached expenses. The additional ${fmtGbp_(absDiff)} is not being deducted in P&L (overstating profit), though the full ${fmtGbp_(expTotal)} is included in cashflow and VAT.`,
      };
    }

    if (diffSigned < -1.0) {
      return {
        severity: "warning",
        headline: `Profit impact: full ${fmtGbp_(budget)} direct cost budget is still reducing P&L profit`,
        detail: `P&L direct costs use the job's direct cost budget (${fmtGbp_(budget)}) even though only ${fmtGbp_(expTotal)} in expenses has been recorded. If the remaining ${fmtGbp_(absDiff)} will not be incurred, profit is currently understated; cashflow only reflects ${fmtGbp_(expTotal)}.`,
      };
    }

    return null;
  }

  if (alertType === "unreceived_expenses") {
    const budget = toMoneyNum_(getField_(alert, m, "directCosts"));
    const unrec = toMoneyNum_(getField_(alert, m, "unreceivedAmount"));
    const received = Math.max(0, r2_(budget - unrec));
    const phCount = parseInt(getField_(alert, m, "placeholderCount") ?? 0, 10) || 0;
    const phTotal = toMoneyNum_(getField_(alert, m, "placeholderTotal"));

    if (jobKind === "fixed_retainer_period") {
      if (recognitionSource === "retainer_budget") {
        return {
          severity: "warning",
          headline: `Profit impact: full ${fmtGbp_(hasRecDc ? recDc : budget)} period budget is still reducing P&L profit`,
          detail: `Because this billing period has no attached invoice or credit-note entries, P&L direct costs fall back to the retainer's base budget (${fmtGbp_(hasRecDc ? recDc : budget)}). If the unreceived ${fmtGbp_(unrec)} will not be incurred, profit is currently understated.`,
        };
      }
      if (phCount > 0 && phTotal > 0.01) {
        return {
          severity: "warning",
          headline: `Profit impact: ${fmtGbp_(phTotal)} in placeholder expense(s) is still being counted in P&L direct costs`,
          detail: `Fixed retainer billing periods count all attached expenses (including placeholders) in both P&L direct costs and cashflow. Until those placeholders are removed or updated, they continue reducing recognised profit.`,
        };
      }
      return {
        severity: "info",
        headline: `Profit impact: only the ${fmtGbp_(received)} received is being counted in P&L direct costs`,
        detail: `For fixed retainer billing periods, P&L direct costs only count attached expenses (${fmtGbp_(received)}). The unreceived ${fmtGbp_(unrec)} budget is not currently reducing P&L profit or cashflow.`,
      };
    }

    return {
      severity: "warning",
      headline: `Profit impact: ${fmtGbp_(unrec)} of unreceived direct cost budget is still reducing P&L profit`,
      detail: `P&L direct costs come from the job's direct cost budget (${fmtGbp_(budget)}), not received supplier bills. If the remaining ${fmtGbp_(unrec)} will not be incurred, P&L profit is currently understated. Cashflow only includes recorded expenses and placeholders.`,
    };
  }

  if (alertType === "deleted_invoice") {
    const hasExplicitIsRetainer =
      m.isRetainer !== undefined || alert.isRetainer !== undefined;
    const isFixedPeriod =
      isTruthyFlag_(m.isFixedRetainerPeriod) || isTruthyFlag_(alert.isFixedRetainerPeriod);
    const isNonRetainer =
      hasExplicitIsRetainer &&
      (isExplicitFalseFlag_(m.isRetainer) || isExplicitFalseFlag_(alert.isRetainer));

    if (isFixedPeriod) {
      return {
        severity: "warning",
        headline: "Revenue impact: still counted in both recognised P&L revenue and cashflow",
        detail: "This invoice entry belongs to a fixed retainer billing period, so it continues driving recognised P&L revenue as well as cashflow and VAT until removed or replaced.",
      };
    }

    if (isNonRetainer) {
      return {
        severity: "warning",
        headline: "Cashflow impact: still included in cashflow and VAT; fee revenue is unaffected",
        detail: "This invoice continues to be counted in cashflow and VAT forecasts (and any recharged expense recovery) until removed. Recognised P&L fee revenue is unaffected because it does not use this invoice entry.",
      };
    }

    return {
      severity: "warning",
      headline: "Cashflow impact: still included in cashflow and VAT until removed",
      detail: "This invoice remains in cashflow and VAT forecasts until deleted or updated. If it belongs to a fixed retainer billing period, it is also still counted in recognised P&L revenue.",
    };
  }

  if (alertType === "deleted_expense") {
    const isOutgoings = isTruthyFlag_(m.isOutgoings) || isTruthyFlag_(alert.isOutgoings);
    const isFixedPeriod =
      isTruthyFlag_(m.isFixedRetainerPeriod) || isTruthyFlag_(alert.isFixedRetainerPeriod);

    if (isOutgoings) {
      return {
        severity: "warning",
        headline: "Profit impact: still counted in P&L outgoings and cashflow",
        detail: "This expense remains recorded under outgoings, so it continues reducing P&L profit and forecast cashflow (and VAT where applicable) until updated or removed.",
      };
    }

    if (isFixedPeriod) {
      return {
        severity: "warning",
        headline: "Profit impact: still counted in both P&L direct costs and cashflow",
        detail: "Because this expense sits on a fixed retainer billing period, it continues reducing P&L profit as well as cashflow and VAT forecasts until removed or replaced.",
      };
    }

    return {
      severity: "warning",
      headline: "Cashflow impact: still included in cashflow and VAT; P&L direct costs use the job budget",
      detail: "This expense continues to be included in cashflow and VAT forecasts until removed. For projects, P&L direct costs come from the job's direct cost budget rather than individual expense entries.",
    };
  }

  if (alertType === "retainer_shrink_blocked") {
    return {
      severity: "warning",
      headline: "Revenue impact: excess billing period is still being counted outside the new contract dates",
      detail: "Because this billing period could not be removed automatically, its revenue, direct costs, and cashflow continue to be recognised beyond the updated contract end date until manually reviewed or removed.",
    };
  }

  return null;
}
