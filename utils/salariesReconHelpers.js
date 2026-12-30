/**
 * ============================================================================
 * PURE SALARIES RECONCILIATION HELPERS
 * ============================================================================
 * Shared pure functions for matching employee payroll figures to live bank
 * transactions and building the Salaries element breakdown (including profit
 * share payments, optional accrual releases, and Cash adjustment tie-outs).
 *
 * Strictly pure JS with zero server/network/DOM dependencies so both Next.js
 * frontend components and backend services share identical logic.
 * ============================================================================
 */

export function parseReconNum(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const s = String(val).trim();
  if (!s || s === "-" || s === "—") return 0;
  const negParen = s.startsWith("(") && s.endsWith(")");
  const cleaned = (negParen ? s.slice(1, -1) : s).replace(/[£$€,\s]/g, "");
  const n = parseFloat(cleaned);
  if (!Number.isFinite(n)) return 0;
  return negParen ? -Math.abs(n) : n;
}

function round2_(val) {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function fmtMoneyPlain_(val) {
  const num = Number(val) || 0;
  const sign = num < 0 ? "-" : "";
  return `${sign}£${Math.abs(num).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function normName_(s) {
  return String(s || "").toLowerCase().replace(/[^a-z]/g, "");
}

/**
 * Matches an array of staff payroll expectations against bank transactions
 * (server `bankTransactions` or live workbench `bankTxns`).
 * Clones inputs and performs all 4 passes cleanly without mutating caller objects.
 */
export function matchStaffPayrollToBankTxns(staffList = [], bankTransactions = null) {
  const baseStaff = Array.isArray(staffList) ? staffList : [];
  const staff = baseStaff.map((s) => ({
    ...s,
    gross: Number(s?.gross) || 0,
    paye: Number(s?.paye) || 0,
    eeNics: Number(s?.eeNics) || 0,
    erNics: Number(s?.erNics) || 0,
    studLoan: Number(s?.studLoan) || 0,
    eePension: Number(s?.eePension) || 0,
    erPension: Number(s?.erPension) || 0,
    expectedNet: Number(s?.expectedNet) || 0,
    bankPaid: Array.isArray(bankTransactions) ? 0 : Number(s?.bankPaid) || 0,
    diff: Array.isArray(bankTransactions) ? 0 : Number(s?.diff) || 0,
    status: Array.isArray(bankTransactions) ? "unpaid" : s?.status || "unpaid",
    matchReason: Array.isArray(bankTransactions) ? "" : s?.matchReason || "",
    matchedTxId: Array.isArray(bankTransactions) ? null : s?.matchedTxId ?? null,
    bankDesc: Array.isArray(bankTransactions) ? "" : s?.bankDesc || "",
    bankItems: Array.isArray(bankTransactions) ? [] : Array.isArray(s?.bankItems) ? [...s.bankItems] : [],
    matched: false,
  }));

  if (!Array.isArray(bankTransactions)) {
    const matchedCount = staff.filter((s) => s.status === "matched").length;
    return {
      staff,
      unmatchedBank: [],
      matchedCount,
      totalExpectedNet: round2_(staff.reduce((acc, s) => acc + s.expectedNet, 0)),
      totalBankPaid: round2_(staff.reduce((acc, s) => acc + s.bankPaid, 0)),
    };
  }

  const bankSalTxs = [];
  bankTransactions.forEach((tx, idx) => {
    if (!tx) return;
    const cat = String(tx.category || tx.suggestedCategory || "").trim().toLowerCase();
    if (cat === "[split]" && Array.isArray(tx.splits) && tx.splits.length > 0) {
      tx.splits.forEach((leg, sIdx) => {
        const legCat = String(leg?.cash_category || leg?.cashCategory || "").trim().toLowerCase();
        if (legCat !== "salaries" && !legCat.includes("salar") && !legCat.includes("wages") && !legCat.includes("payroll")) {
          return;
        }
        const legGross = parseReconNum(leg?.gross_amount ?? leg?.grossAmount);
        // Outflow is negative in signed gross_amount; flip sign so payroll payout is positive
        const outAmt = round2_(-legGross);
        bankSalTxs.push({
          id: `${tx.id || `tx_${tx.rowNum ?? idx}`}::split_${sIdx}`,
          rowNum: tx.rowNum ?? idx,
          date: tx.date || "",
          payee: tx.payee || "",
          desc: `${tx.particulars || tx.desc || ""} ${leg?.note || ""}`.trim(),
          outAmt,
          matched: false,
          matchedStaff: null,
          matchType: null,
        });
      });
      return;
    }
    if (cat === "salaries" || cat.includes("salar") || cat.includes("wages") || cat.includes("payroll")) {
      const rawOut = parseReconNum(tx.outAmount);
      const rawIn = parseReconNum(tx.inAmount);
      const rawAmt = parseReconNum(tx.amount);
      const outAmt = rawOut !== 0 ? Math.abs(rawOut) : rawIn !== 0 ? -Math.abs(rawIn) : Math.abs(rawAmt);
      bankSalTxs.push({
        id: tx.id || `tx_${tx.rowNum ?? idx}`,
        rowNum: tx.rowNum ?? idx,
        date: tx.date || "",
        payee: tx.payee || "",
        desc: tx.particulars || tx.desc || "",
        outAmt: round2_(outAmt),
        matched: false,
        matchedStaff: null,
        matchType: null,
      });
    }
  });

  // PASS 1: Direct Name Matching
  bankSalTxs.forEach((tx) => {
    if (tx.matched) return;
    const txText = `${tx.payee} ${tx.desc}`.toLowerCase();
    staff.forEach((s) => {
      if (tx.matched || s.matched) return;
      const parts = String(s.name || "").split(",").map((p) => p.trim());
      const surname = parts[0] || "";
      const firstname = parts[1] || "";
      const fullName = `${firstname} ${surname}`.trim();

      const normFull = normName_(fullName);
      const normSur = normName_(surname);
      const normFirst = normName_(firstname);
      const textClean = normName_(txText);

      if (normFull && textClean.includes(normFull)) {
        tx.matched = true;
        tx.matchedStaff = s.name;
        tx.matchType = "exact_name";
        s.matched = true;
        s.bankItems.push(tx);
      } else if (
        normSur.length >= 4 &&
        normFirst.length >= 3 &&
        textClean.includes(normSur) &&
        textClean.includes(normFirst)
      ) {
        tx.matched = true;
        tx.matchedStaff = s.name;
        tx.matchType = "name_parts";
        s.matched = true;
        s.bankItems.push(tx);
      }
    });
  });

  // PASS 2: Exact Net Amount Match with First Initial Check
  bankSalTxs.forEach((tx) => {
    if (tx.matched) return;
    const txText = `${tx.payee} ${tx.desc}`.toLowerCase();
    staff.forEach((s) => {
      if (tx.matched || s.matched) return;
      if (Math.abs(s.expectedNet - tx.outAmt) <= 0.01) {
        const parts = String(s.name || "").split(",").map((p) => p.trim());
        const firstname = parts[1] || parts[0] || "";
        const firstInitial = (firstname[0] || "").toLowerCase();
        const escapedInitial = firstInitial ? firstInitial.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : "";
        const hasInitial = escapedInitial ? new RegExp(`\\b${escapedInitial}[.\\s]`, "i").test(txText) : false;
        if (hasInitial) {
          tx.matched = true;
          tx.matchedStaff = s.name;
          tx.matchType = "amount_and_initial";
          s.matched = true;
          s.bankItems.push(tx);
        }
      }
    });
  });

  // PASS 3: Proximity Amount Match for Generic Bank Lines
  bankSalTxs.forEach((tx) => {
    if (tx.matched) return;
    const txText = `${tx.payee} ${tx.desc}`.toLowerCase();
    const isGeneric =
      txText.includes("reconcile") ||
      txText.includes("net pay") ||
      txText.includes("summary") ||
      txText.includes("payroll");
    if (isGeneric) {
      staff.forEach((s) => {
        if (tx.matched || s.matched) return;
        if (Math.abs(s.expectedNet - tx.outAmt) <= 1.0) {
          tx.matched = true;
          tx.matchedStaff = s.name;
          tx.matchType = "amount_generic_line";
          s.matched = true;
          s.bankItems.push(tx);
        }
      });
    }
  });

  // PASS 4: EoR / Contractor
  bankSalTxs.forEach((tx) => {
    if (tx.matched) return;
    const txText = `${tx.payee} ${tx.desc}`.toLowerCase();
    staff.forEach((s) => {
      if (tx.matched || s.matched) return;
      const lowerName = String(s.name || "").toLowerCase();
      if (lowerName.includes("eor") || lowerName.includes("rhys")) {
        if (txText.includes("rhys") || txText.includes("leap29")) {
          tx.matched = true;
          tx.matchedStaff = s.name;
          tx.matchType = "eor_partner";
          s.matched = true;
          s.bankItems.push(tx);
        }
      }
    });
  });

  // Finalize staff item metrics
  staff.forEach((s) => {
    delete s.matched;
    const bankTotal = s.bankItems.reduce((acc, t) => acc + t.outAmt, 0);
    s.bankPaid = round2_(bankTotal);
    s.diff = round2_(s.bankPaid - s.expectedNet);
    if (s.bankItems.length > 0) {
      const primaryTx = s.bankItems[0];
      s.bankDesc = [primaryTx.payee, primaryTx.desc].filter(Boolean).join(" - ");
      if (s.bankItems.length > 1) s.bankDesc += ` (+${s.bankItems.length - 1} more)`;
      s.matchReason = primaryTx.matchType || "";
      if (Math.abs(s.diff) <= 0.01) {
        s.status = "matched";
      } else if (String(s.name || "").toLowerCase().includes("eor")) {
        s.status = "eor";
      } else {
        s.status = "variance";
      }
    } else {
      s.status = "unpaid";
      s.bankDesc = "No bank payment detected";
    }
  });

  const unmatchedBank = bankSalTxs.filter((t) => !t.matched);
  const matchedCount = staff.filter((s) => s.status === "matched").length;

  return {
    staff,
    unmatchedBank,
    matchedCount,
    totalExpectedNet: round2_(staff.reduce((acc, s) => acc + s.expectedNet, 0)),
    totalBankPaid: round2_(staff.reduce((acc, s) => acc + s.bankPaid, 0)),
  };
}

/**
 * Builds the Salaries element breakdown rows for the Cashflow Recon drawer
 * and 3-month rolling modal.
 *
 * Sign convention:
 * - Wages, PAYE, Pension, and Profit share payment are positive outflow magnitudes.
 * - Outer Salaries card uses negative cashflow convention (e.g. Base = -£43,445.35,
 *   Adjustment = +£6,504.53, Pulse total = -£36,940.82). Thus in outflow-magnitude
 *   space inside the drawer, `outflowAdjustment = -parseReconNum(salariesAdjVal)`
 *   so `Total salaries (£43,445.35) + Adjustment (-£6,504.53) = Pulse total (£36,940.82)`.
 */
export function buildSalariesElementBreakdown({
  cashflowComparisons = [],
  liveCategoryTotals = null,
  salariesProfitShare = null,
  salariesStatutoryRecovery = null,
  salariesBaseVal = null,
  salariesAdjVal = null,
  salariesPulseTotalVal = null,
} = {}) {
  const comps = Array.isArray(cashflowComparisons) ? cashflowComparisons : [];

  const wagesItem = comps.find((c) => {
    const l = (c.label || "").toLowerCase();
    return l.includes("payroll") || (l.includes("salar") && !l.includes("total"));
  });
  const payeItem = comps.find((c) => (c.label || "").toLowerCase().includes("paye"));
  const pensionItem = comps.find((c) => (c.label || "").toLowerCase().includes("pension"));

  const wagesPulse = round2_(parseReconNum(wagesItem?.cashflow));
  const payePulse = round2_(parseReconNum(payeItem?.cashflow));
  const pensionPulse = round2_(parseReconNum(pensionItem?.cashflow));

  const wagesTx =
    liveCategoryTotals?.Salaries !== undefined
      ? round2_(Math.abs(liveCategoryTotals.Salaries))
      : round2_(Math.abs(parseReconNum(wagesItem?.bankRecon || wagesItem?.outAmount)));

  const payeTx =
    liveCategoryTotals?.PAYE !== undefined
      ? round2_(Math.abs(liveCategoryTotals.PAYE))
      : round2_(Math.abs(parseReconNum(payeItem?.bankRecon || payeItem?.outAmount)));

  const pensionTx =
    liveCategoryTotals?.Pension !== undefined
      ? round2_(Math.abs(liveCategoryTotals.Pension))
      : round2_(Math.abs(parseReconNum(pensionItem?.bankRecon || pensionItem?.outAmount)));

  let profitSharePulse = round2_(Number(salariesProfitShare?.forecastAmount) || 0);
  if (Math.abs(profitSharePulse) < 0.01 && salariesProfitShare?.inferredAllowed && salariesBaseVal !== null && salariesBaseVal !== undefined) {
    const baseMag = Math.abs(parseReconNum(salariesBaseVal));
    const subSum = wagesPulse + payePulse + pensionPulse;
    const diffBase = round2_(baseMag - subSum);
    if (Math.abs(diffBase) >= 0.01 && subSum > 0) {
      profitSharePulse = diffBase;
    }
  }

  const hasProfitShare = Math.abs(profitSharePulse) >= 0.01;

  const statRecovAmt = round2_(
    Number(
      salariesStatutoryRecovery && typeof salariesStatutoryRecovery === "object"
        ? salariesStatutoryRecovery.claimedAmount ?? salariesStatutoryRecovery.amount ?? 0
        : salariesStatutoryRecovery
    ) || 0
  );
  const payeSubLabel =
    statRecovAmt > 0.005
      ? `PAYE & National Insurance (includes -${fmtMoneyPlain_(statRecovAmt)} HMRC statutory pay recovery)`
      : "PAYE & National Insurance (NICs)";

  const rows = [
    {
      key: "wages",
      label: "Wages / Net payroll",
      subLabel: "Staff bank payments",
      pulse: wagesPulse,
      tx: wagesTx,
      diff: round2_(wagesTx - wagesPulse),
    },
    {
      key: "paye",
      label: "PAYE / HMRC",
      subLabel: payeSubLabel,
      pulse: payePulse,
      tx: payeTx,
      diff: round2_(payeTx - payePulse),
    },
    {
      key: "pension",
      label: "Pension",
      subLabel: "Pension provider contributions",
      pulse: pensionPulse,
      tx: pensionTx,
      diff: round2_(pensionTx - pensionPulse),
    },
  ];

  if (hasProfitShare) {
    const srcFy = String(salariesProfitShare?.sourceFyLabel || "").trim();
    const pctNum = Number(salariesProfitShare?.profitSharePct) || 0;
    const pctText = pctNum > 0 ? `${Math.round(pctNum * 1000) / 10}%` : "";
    const subParts = [];
    if (srcFy) subParts.push(`${srcFy} accrued profit share`);
    else subParts.push("Accrued profit share payout");
    if (pctText) subParts.push(`(${pctText})`);

    rows.push({
      key: "profit_share",
      label: "Profit share payment",
      subLabel: subParts.join(" "),
      pulse: profitSharePulse,
      tx: null,
      diff: null,
      isProfitShare: true,
      badgeText: "Included in payroll",
    });
  }

  const totalPulse = round2_(wagesPulse + payePulse + pensionPulse + profitSharePulse);
  const totalTx = round2_(wagesTx + payeTx + pensionTx);
  const totalDiff = round2_(totalTx - totalPulse);

  const totalRow = {
    key: "total",
    label: "Total salaries",
    isTotal: true,
    pulse: totalPulse,
    tx: totalTx,
    diff: totalDiff,
  };

  let adjustmentRow = null;
  let pulseTotalRow = null;
  const rawAdj = parseReconNum(salariesAdjVal);
  if (salariesAdjVal !== null && salariesAdjVal !== undefined && Math.abs(rawAdj) >= 0.01) {
    const outflowAdj = round2_(-rawAdj);
    const adjustedPulse =
      salariesPulseTotalVal !== null && salariesPulseTotalVal !== undefined
        ? round2_(Math.abs(parseReconNum(salariesPulseTotalVal)))
        : round2_(totalPulse + outflowAdj);
    const adjustedDiff = round2_(totalTx - adjustedPulse);

    adjustmentRow = {
      key: "salaries_adjustment",
      label: "Salaries adjustment",
      subLabel: "Manual / recon adjustment",
      pulse: outflowAdj,
      tx: null,
      diff: null,
      isAdjustment: true,
      badgeText: "Adjustment",
    };

    pulseTotalRow = {
      key: "pulse_total",
      label: "Pulse total",
      isPulseTotal: true,
      pulse: adjustedPulse,
      tx: totalTx,
      diff: adjustedDiff,
    };
  }

  return {
    rows,
    totalRow,
    adjustmentRow,
    pulseTotalRow,
    hasProfitShare,
    hasAdjustment: Boolean(adjustmentRow),
  };
}

/**
 * Generates the sentence-case variance explanation note for Salaries
 * (including profit share context when active).
 */
export function buildSalariesVarianceNote({
  staff = [],
  unmatchedBank = [],
  cashflowComparisons = [],
  salariesProfitShare = null,
} = {}) {
  const safeStaff = Array.isArray(staff) ? staff : [];
  const safeUnmatched = Array.isArray(unmatchedBank) ? unmatchedBank : [];
  const comps = Array.isArray(cashflowComparisons) ? cashflowComparisons : [];

  const matchedCount = safeStaff.filter((s) => s.status === "matched").length;
  const varianceItems = safeStaff.filter((s) => s.status === "variance");
  const eorItems = safeStaff.filter((s) => s.status === "eor");
  const unpaidItems = safeStaff.filter((s) => s.status === "unpaid" && (Number(s.expectedNet) || 0) > 0);

  const wagesComp = comps.find((c) => {
    const l = (c.label || "").toLowerCase();
    return l.includes("payroll") || (l.includes("salar") && !l.includes("total"));
  });
  const payeComp = comps.find((c) => (c.label || "").toLowerCase().includes("paye"));
  const pensionComp = comps.find((c) => (c.label || "").toLowerCase().includes("pension"));

  const noteParts = [];

  const wagesDiffNum = parseReconNum(wagesComp?.diff || 0);
  const wagesDiffStr = `${wagesDiffNum >= 0 ? "+" : "-"}${fmtMoneyPlain_(Math.abs(wagesDiffNum))}`;

  let wageNote = `Net payroll (${wagesDiffStr}): ${matchedCount} staff matched to the penny`;
  if (varianceItems.length > 0) {
    const vDetails = varianceItems
      .map((v) => `${String(v.name || "").split(",")[0]} (${v.diff > 0 ? "+" : "-"}${fmtMoneyPlain_(Math.abs(v.diff))})`)
      .join(", ");
    wageNote += `; variances on ${vDetails}`;
  }
  if (eorItems.length > 0) {
    const eorDetails = eorItems
      .map((e) => `${String(e.name || "").replace(/\s*\(via EoR\)/i, "")} via EoR partner (${fmtMoneyPlain_(e.bankPaid)})`)
      .join(", ");
    wageNote += `; ${eorDetails}`;
  }
  if (unpaidItems.length > 0) {
    const uDetails = unpaidItems
      .map((u) => `${String(u.name || "").split(",")[0]} (${fmtMoneyPlain_(u.expectedNet)} expected)`)
      .join(", ");
    wageNote += `; no salary payment detected for ${uDetails}`;
  }
  if (safeUnmatched.length > 0) {
    const unrecSum = safeUnmatched.reduce((sum, u) => sum + (Number(u.outAmt) || 0), 0);
    wageNote += `; ${fmtMoneyPlain_(unrecSum)} unmatched bank payments (${safeUnmatched.map((u) => u.payee || u.desc).join(", ")})`;
  }
  noteParts.push(`${wageNote}.`);

  if (payeComp) {
    const payeDiffNum = parseReconNum(payeComp.diff || 0);
    if (Math.abs(payeDiffNum) <= 0.01) {
      noteParts.push("PAYE: exact match.");
    } else {
      const payeSign = payeDiffNum > 0 ? "+" : "-";
      const actualStr = payeComp.bankRecon || payeComp.outAmount || "£0.00";
      const forecastStr = payeComp.cashflow || "£0.00";
      noteParts.push(
        `PAYE: HMRC payment ${payeSign}${fmtMoneyPlain_(Math.abs(payeDiffNum))} vs forecast (${actualStr} actual vs ${forecastStr} forecast).`
      );
    }
  }

  if (pensionComp) {
    const pensionDiffNum = parseReconNum(pensionComp.diff || 0);
    if (Math.abs(pensionDiffNum) <= 0.01) {
      noteParts.push("Pension: exact match.");
    } else {
      const penSign = pensionDiffNum > 0 ? "+" : "-";
      noteParts.push(`Pension: ${penSign}${fmtMoneyPlain_(Math.abs(pensionDiffNum))} variance against forecast.`);
    }
  }

  const psForecast = round2_(Number(salariesProfitShare?.forecastAmount) || 0);
  const psReleased = round2_(Number(salariesProfitShare?.releasedAmount) || 0);
  const srcFy = String(salariesProfitShare?.sourceFyLabel || "").trim();
  const fyPrefix = srcFy ? `${srcFy} ` : "";

  if (Math.abs(psForecast) >= 0.01) {
    noteParts.push(
      `Profit share: ${fmtMoneyPlain_(psForecast)} forecast ${fyPrefix}profit share payment included in Pulse salaries total (actual bonus disbursements are reflected in bank salary payments).`
    );
  } else if (psReleased > 0) {
    noteParts.push(
      `Profit share: ${fmtMoneyPlain_(psReleased)} ${fyPrefix}profit share accrual release applied against actual payroll.`
    );
  }

  return noteParts.join(" ");
}

