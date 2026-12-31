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
            ? ` Currently spread across ${recognizedSpreadMonths} months instead of ${expectedPeriodMonths}.`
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
            headline: `Revenue impact: ${fmtGbp_(recRev)} recognised (incl. ${fmtGbp_(phOrDraftAmt)} draft/placeholder)`,
            detail: `Fixed retainers count all attached entries in P&L revenue; only ${fmtGbp_(feeInv)} is sent or paid.${spreadWarning}`,
          };
        }

        if (Math.abs(recRev - feeInv) <= 1.0) {
          return {
            severity: spreadMonthMismatch ? "warning" : "info",
            headline: `Revenue impact: recognised revenue already matches the ${fmtGbp_(feeInv)} invoiced`,
            detail: `The uninvoiced ${fmtGbp_(uninvTotal)} is excluded from P&L revenue and cashflow.${spreadWarning}`,
          };
        }

        return {
          severity: "warning",
          headline: `Revenue impact: ${fmtGbp_(recRev)} currently recognised for this period`,
          detail: `Expected fee is ${fmtGbp_(feeRev)} with ${fmtGbp_(feeInv)} sent or paid.${spreadWarning}`,
        };
      }

      if (recognitionSource === "retainer_budget" && hasRecRev) {
        return {
          severity: "warning",
          headline: `Revenue impact: full ${fmtGbp_(recRev)} period budget recognised`,
          detail: `No invoice is attached, so P&L falls back to the base fee. Overstated by ${fmtGbp_(uninvTotal)} if unbilled.`,
        };
      }

      return {
        severity: "info",
        headline: "Revenue impact: driven by attached invoice and credit-note entries",
        detail: "Fixed retainer revenue sums attached entries rather than the base monthly budget.",
      };
    }

    if (uninvFee > 0.01) {
      const rechTail =
        uninvRech > 0.01
          ? ` Uninvoiced recharged expenses (${fmtGbp_(uninvRech)}) are excluded from revenue.`
          : "";
      return {
        severity: "warning",
        headline: `Revenue impact: ${fmtGbp_(uninvFee)} of uninvoiced fee is currently recognised`,
        detail: `P&L uses confirmed job revenue (${fmtGbp_(feeRev)}), so revenue is overstated if ${fmtGbp_(uninvFee)} will not be billed.${rechTail}`,
      };
    }

    if (uninvRech > 0.01) {
      return {
        severity: "info",
        headline: "Revenue impact: fee revenue recognised; recharged recovery understated",
        detail: `Only recharged amounts billed on invoices (${fmtGbp_(rechInv)}) credit against expenses in P&L and cashflow.`,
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
        detail: `P&L expense recovery uses invoiced recharged amounts (${fmtGbp_(rechInv)}) rather than budget (${fmtGbp_(rechBudget)}).`,
      };
    }

    if (billableBudget <= 0.01 && totalInv > 0.01) {
      return {
        severity: "warning",
        headline: `Revenue impact: £0.00 recognised — ${fmtGbp_(totalInv)} invoiced is ignored`,
        detail: `P&L revenue uses the £0.00 job budget; invoiced amounts only affect cashflow and VAT.`,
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
        ? ` Overflows the contract by ${overflowMonths} month${overflowMonths === 1 ? "" : "s"}.`
        : "";
      if (isMixed) {
        const retAmt = toMoneyNum_(mixedSplit.retainerTotal);
        const extAmt = toMoneyNum_(mixedSplit.extraTotal);
        const mixedSpreadNote =
          spreadMonthMismatch && recognizedSpreadMonths > 1
            ? ` Currently spread at ${fmtGbp_(perMonthRec)}/month across ${recognizedSpreadMonths} ${spreadMoUnit}${spreadSpanPart}.`
            : "";
        return {
          severity: "warning",
          headline: `Revenue impact: invoice mixes ${fmtGbp_(retAmt)} retainer fee with ${fmtGbp_(extAmt)} extra items`,
          detail: `Split the extra items into a separate project to recognise each month accurately.${mixedSpreadNote}${overflowNote}`,
        };
      }
      if ((recognitionSource === "period_invoices" || recognitionSource === "primary_invoice") && hasRecRev) {
        if (spreadMonthMismatch && recognizedSpreadMonths > 0 && expectedPeriodMonths > 0) {
          const sameMonthlyRate = Math.abs(perMonthRec - monthlyBudget) <= 1.0;
          const spreadExplanation = sameMonthlyRate
            ? `Invoice (${fmtGbp_(recRev)}) spans ${recognizedSpreadMonths} ${spreadMoUnit}${spreadSpanPart} at ${fmtGbp_(monthlyBudget)}/month.`
            : `Invoice (${fmtGbp_(recRev)}) is divided by the ${fmtGbp_(monthlyBudget)}/month fee across ${recognizedSpreadMonths} ${spreadMoUnit}${spreadSpanPart}.`;
          const shiftNote = hasOverflow
            ? overflowNote
            : (shiftedPeriodsCount > 0
              ? ` Later periods may be pushed forward unless this covers ${recognizedSpreadMonths} months.`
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
          detail: `Fixed retainers recognise attached entries rather than the ${fmtGbp_(feeRev)} expected fee.${overflowNote}`,
        };
      }
      return {
        severity: "info",
        headline: "Revenue impact: attached entries count directly in P&L revenue",
        detail: `Fixed retainers sum attached invoices and credit notes (net of recharged expenses).${overflowNote}`,
      };
    }

    const manualPhNote =
      manualPhCount > 0 && manualPhTotal > 0.01
        ? ` Includes ${fmtGbp_(manualPhTotal)} in manual placeholders in cashflow.`
        : "";

    if (feeDiff > 1.0 || (totalDiff > 1.0 && Math.abs(rechDiff) <= 1.0)) {
      const overAmt = feeDiff > 1.0 ? feeDiff : totalDiff;
      return {
        severity: "warning",
        headline: `Revenue impact: extra ${fmtGbp_(overAmt)} invoiced is ignored in P&L`,
        detail: `P&L uses the ${fmtGbp_(feeRev)} budget, so the extra ${fmtGbp_(overAmt)} is not being counted (cashflow includes ${fmtGbp_(totalInv)}).${manualPhNote}`,
      };
    }

    if (feeDiff < -1.0 || totalDiff < -1.0) {
      const underAmt = Math.abs(feeDiff < -1.0 ? feeDiff : totalDiff);
      return {
        severity: "warning",
        headline: `Revenue impact: ${fmtGbp_(feeRev)} budget recognised — ${fmtGbp_(underAmt)} above invoiced`,
        detail: `Overstated if the shortfall will not be billed; cashflow reflects ${fmtGbp_(totalInv)}.${manualPhNote}`,
      };
    }

    if (Math.abs(rechDiff) > 1.0) {
      const direction = rechDiff > 0 ? "higher" : "lower";
      return {
        severity: "warning",
        headline: `Expense recovery impact: invoiced recharged amount is ${fmtGbp_(Math.abs(rechDiff))} ${direction} than budgeted`,
        detail: `P&L expense recovery uses invoiced recharged amounts (${fmtGbp_(rechInv)}) rather than budget (${fmtGbp_(rechBudget)}).`,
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
        headline: `Revenue impact: schedule extends beyond ${contract}-month contract (${inferred} inferred)`,
        detail: "Check billing periods and move any extra ad-hoc items to a separate project.",
      };
    }
    if (anomalyKind === "duplicate_month_invoices") {
      const pLabel = String(getField_(alert, m, "periodLabel") || getField_(alert, m, "periodYm") || "this month").trim();
      return {
        severity: "warning",
        headline: `Revenue impact: multiple invoices dated in ${pLabel}`,
        detail: "Extra invoices on a monthly retainer can shift later billing periods forward.",
      };
    }
    if (anomalyKind === "full_month_date_shift") {
      const invRef = String(getField_(alert, m, "invoiceRef") || "this invoice").trim();
      const shiftDays = parseInt(getField_(alert, m, "shiftDays") ?? 0, 10) || 0;
      return {
        severity: "warning",
        headline: `Cashflow impact: invoice ${invRef} send date shifted by ${Math.abs(shiftDays)} days`,
        detail: "Confirm this invoice sits in the intended retainer billing period.",
      };
    }
    return {
      severity: "warning",
      headline: "Revenue impact: retainer billing schedule needs review",
      detail: "Confirm each invoice matches its intended billing period.",
    };
  }

  if (alertType === "uninvoiced_new_job") {
    const feeRev = toMoneyNum_(getField_(alert, m, "feeRevenue") ?? getField_(alert, m, "revenue"));
    const isRet = jobTypeLabel === "Retainer";
    return {
      severity: "warning",
      headline: `Revenue impact: ${fmtGbp_(feeRev)}${isRet ? "/month" : ""} already being recognised with £0.00 invoiced`,
      detail: isRet
        ? "Overstated if this retainer has not started or was cancelled."
        : "Revenue may be overstated or out of sync with cashflow until invoiced.",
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
          headline: `Revenue impact: ${fmtGbp_(rev)} scheduled fee alongside ${fmtGbp_(matchAmt)} credit-adjusted invoice`,
          detail: `Double-counted until moved onto this retainer to set this single billing period to ${fmtGbp_(matchAmt)} (after ${fmtGbp_(creditAbs)} credit).`,
        };
      }
      return {
        severity: "warning",
        headline: `Revenue impact: full ${fmtGbp_(rev)} fee recognised instead of ${fmtGbp_(matchAmt)} credit-adjusted invoice`,
        detail: `Attach it to apply the ${fmtGbp_(creditAbs)} credit to this single billing period.`,
      };
    }

    if (matchCase === "mixed_extra") {
      const retFee = toMoneyNum_(getField_(alert, m, "possibleMatchRetainerFeeAmount")) || rev;
      const extraAbs = Math.abs(toMoneyNum_(getField_(alert, m, "possibleMatchAdjustmentAmount"))) || Math.max(0, matchAmt - retFee);
      if (matchConfirmed) {
        return {
          severity: "warning",
          headline: `Revenue impact: ${fmtGbp_(rev)} fee alongside ${fmtGbp_(matchAmt)} combined invoice`,
          detail: `Split the invoice to allocate ${fmtGbp_(retFee)} here and ${fmtGbp_(extraAbs)} separately.`,
        };
      }
      return {
        severity: "warning",
        headline: `Revenue impact: ${fmtGbp_(rev)} fee recognised (${fmtGbp_(extraAbs)} extra unallocated)`,
        detail: `Split the invoice to attach ${fmtGbp_(retFee)} here and record ${fmtGbp_(extraAbs)} separately.`,
      };
    }

    if (matchCase === "changed") {
      if (matchConfirmed) {
        return {
          severity: "warning",
          headline: `Revenue impact: ${fmtGbp_(rev)} scheduled fee alongside ${fmtGbp_(matchAmt)} invoice`,
          detail: "Revenue may be double-counted or use the wrong amount until reconciled.",
        };
      }
      return {
        severity: "warning",
        headline: `Revenue impact: ${fmtGbp_(rev)} scheduled fee recognised instead of ${fmtGbp_(matchAmt)}`,
        detail: "Update the retainer amount or attach the invoice to align P&L and cashflow.",
      };
    }

    if (matchCase === "draft") {
      return {
        severity: "warning",
        headline: `Revenue impact: ${fmtGbp_(rev)} already recognised while invoice is draft`,
        detail: "Cashflow uses the expected send date until the draft is sent.",
      };
    }

    if (matchCase === "matches") {
      return {
        severity: "warning",
        headline: `Revenue impact: ${fmtGbp_(rev)} recognised — confirm invoice is not double-counted`,
        detail: matchConfirmed
          ? `Matching invoice (${fmtGbp_(matchAmt)}) is already attached to a confirmed job.`
          : `Attaching the ${fmtGbp_(matchAmt)} invoice keeps cashflow and VAT aligned.`,
      };
    }

    return {
      severity: "warning",
      headline: `Revenue impact: ${fmtGbp_(rev)} scheduled fee still recognised`,
      detail: "Overstated if this retainer has ended or paused.",
    };
  }

  if (alertType === "duplicate_confirmed_job") {
    const dupCount = parseInt(getField_(alert, m, "duplicateCount") ?? 2, 10) || 2;
    const dupRev = toMoneyNum_(getField_(alert, m, "duplicatedRevenue"));
    const dupDc = toMoneyNum_(getField_(alert, m, "duplicatedDirectCosts"));
    const dcNote = dupDc > 0.01 ? ` and ${fmtGbp_(dupDc)} direct costs` : "";
    return {
      severity: "warning",
      headline: `Revenue impact: duplicate double-counting ${fmtGbp_(dupRev)}${jobTypeLabel === "Retainer" ? "/month" : ""}${dcNote}`,
      detail: `Appears ${dupCount} times with identical dates and fee; remove the duplicate unless genuinely separate.`,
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
      headline: "Revenue impact: job is double-counted in pipeline forecasts",
      detail: `Counted at 100% in confirmed jobs${likeStr ? ` and ${likeStr} in pipeline` : ""} until pipeline is closed out.`,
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
          headline: `Profit impact: ${fmtGbp_(hasRecDc ? recDc : budget)} direct cost budget recognised`,
          detail: `No invoice attached, so P&L uses base budget while cashflow reflects ${fmtGbp_(expTotal)}.`,
        };
      }
      return {
        severity: "info",
        headline: `Profit impact: full ${fmtGbp_(expTotal)} in period expenses is already being recognised`,
        detail: `Fixed retainers use attached expenses rather than the ${fmtGbp_(budget)} monthly budget.`,
      };
    }

    if (diffSigned > 1.0) {
      return {
        severity: "warning",
        headline: `Profit impact: extra ${fmtGbp_(absDiff)} in expenses is ignored in P&L`,
        detail: `P&L uses the ${fmtGbp_(budget)} budget (overstating profit), while cashflow reflects ${fmtGbp_(expTotal)}.`,
      };
    }

    if (diffSigned < -1.0) {
      return {
        severity: "warning",
        headline: `Profit impact: ${fmtGbp_(budget)} budget still reducing P&L profit`,
        detail: `Understated if the ${fmtGbp_(absDiff)} shortfall will not be incurred; cashflow reflects ${fmtGbp_(expTotal)}.`,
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
          headline: `Profit impact: ${fmtGbp_(hasRecDc ? recDc : budget)} budget still reducing P&L profit`,
          detail: `No invoice attached; profit is understated if ${fmtGbp_(unrec)} will not be incurred.`,
        };
      }
      if (phCount > 0 && phTotal > 0.01) {
        return {
          severity: "warning",
          headline: `Profit impact: ${fmtGbp_(phTotal)} in placeholder expense(s) still counted`,
          detail: "Fixed retainers include placeholders in P&L direct costs and cashflow until removed.",
        };
      }
      return {
        severity: "info",
        headline: `Profit impact: only ${fmtGbp_(received)} received is counted in P&L`,
        detail: `The unreceived ${fmtGbp_(unrec)} is not currently reducing P&L profit or cashflow.`,
      };
    }

    return {
      severity: "warning",
      headline: `Profit impact: ${fmtGbp_(unrec)} unreceived budget is reducing P&L profit`,
      detail: `P&L uses the ${fmtGbp_(budget)} budget; profit is understated if this will not be incurred.`,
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
        headline: "Revenue impact: still counted in P&L revenue and cashflow",
        detail: "Fixed retainer entry remains recognised until removed or replaced.",
      };
    }

    if (isNonRetainer) {
      return {
        severity: "warning",
        headline: "Cashflow impact: still in cashflow and VAT; P&L fee revenue unaffected",
        detail: "Included in cashflow and VAT forecasts (plus recharged recovery) until removed.",
      };
    }

    return {
      severity: "warning",
      headline: "Cashflow impact: still included in cashflow and VAT until removed",
      detail: "Also counted in P&L revenue if attached to a fixed retainer period.",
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
        detail: "Continues reducing P&L profit and forecast cashflow until removed.",
      };
    }

    if (isFixedPeriod) {
      return {
        severity: "warning",
        headline: "Profit impact: still counted in P&L direct costs and cashflow",
        detail: "Fixed retainer entry continues reducing profit and cashflow until removed.",
      };
    }

    return {
      severity: "warning",
      headline: "Cashflow impact: still in cashflow and VAT; P&L uses job budget",
      detail: "Included in cashflow and VAT forecasts until removed.",
    };
  }

  if (alertType === "retainer_shrink_blocked") {
    return {
      severity: "warning",
      headline: "Revenue impact: excess billing period still counted outside contract dates",
      detail: "Its revenue, direct costs, and cashflow remain recognised until manually reviewed.",
    };
  }

  return null;
}
