/**
 * ============================================================================
 * NON-DESTRUCTIVE "WHAT-IF TIMING PLANNER" HELPER
 * (`utils/cashWhatIfSandboxHelper.js`)
 * ============================================================================
 * Pure JS, zero server-only imports. Computes client-side timing-shift,
 * customer payment-habit overlays, and provisional-delta overlays across both
 * Monthly Forecast and 13-Week View without mutating persisted DB records.
 * ============================================================================
 */

import { formatClientNameDisplay, isNoClientNamePlaceholder } from "./noClientNameHelpers.js";

const MS_PER_DAY = 86_400_000;

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function addDaysYmd(ymd, daysDelta) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ""));
  if (!m) return String(ymd || "");
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) + Math.round(Number(daysDelta) || 0) * MS_PER_DAY;
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function diffDaysYmd(fromYmd, toYmd) {
  const m1 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(fromYmd || ""));
  const m2 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(toYmd || ""));
  if (!m1 || !m2) return 0;
  const ms1 = Date.UTC(Number(m1[1]), Number(m1[2]) - 1, Number(m1[3]));
  const ms2 = Date.UTC(Number(m2[1]), Number(m2[2]) - 1, Number(m2[3]));
  return Math.round((ms2 - ms1) / MS_PER_DAY);
}

function clampEarlyShiftDays(rawShift, { expectedDateYmd = "", sendDateYmd = "", todayYmd = "", openFloorYmd = "" } = {}) {
  const floors = [todayYmd, sendDateYmd, openFloorYmd].filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")));
  if (floors.length === 0 || !/^\d{4}-\d{2}-\d{2}$/.test(String(expectedDateYmd || ""))) {
    return Math.max(-30, Math.min(120, Math.round(Number(rawShift) || 0)));
  }
  const clamped = Math.max(-365, Math.min(365, Math.round(Number(rawShift) || 0)));
  if (clamped >= 0) {
    return clamped;
  }
  const earliestPossibleYmd = floors.sort()[floors.length - 1];
  if (expectedDateYmd <= earliestPossibleYmd) return 0;
  const minAllowedShift = diffDaysYmd(expectedDateYmd, earliestPossibleYmd);
  return Math.max(minAllowedShift, clamped);
}

const CORPORATE_SUFFIX_TOKENS = new Set([
  "limited",
  "ltd",
  "llp",
  "plc",
  "inc",
  "incorporated",
  "corp",
  "corporation",
  "co",
  "company",
  "llc",
  "gmbh",
  "pty",
]);

/**
 * Matches `services/customerPaymentStatsService.js` normalization key verbatim.
 */
export function normalizeCustomerHabitKey(name) {
  const cleaned = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/\((?:uk|us|usa|eu|gb|group|holdings)\)/gi, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (!cleaned) return "";
  const tokens = cleaned.split(/\s+/).filter(Boolean);
  while (tokens.length > 1 && CORPORATE_SUFFIX_TOKENS.has(tokens[tokens.length - 1])) {
    tokens.pop();
  }
  return tokens.join(" ");
}

function lookupCustomerHabitStat(statsByCustomer, customerName) {
  if (!statsByCustomer || typeof statsByCustomer !== "object" || isNoClientNamePlaceholder(customerName)) return null;
  const key = normalizeCustomerHabitKey(customerName);
  if (key && Object.prototype.hasOwnProperty.call(statsByCustomer, key)) {
    return statsByCustomer[key];
  }
  const rawKey = String(customerName || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (rawKey && rawKey !== key && Object.prototype.hasOwnProperty.call(statsByCustomer, rawKey)) {
    return statsByCustomer[rawKey];
  }
  return null;
}

function toFiniteOrNull(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function resolveCandidateAmountForMode(inv, mode = "weighted") {
  const clean = String(mode || "weighted").trim().toLowerCase();
  if (clean === "confirmed") {
    const conf = toFiniteOrNull(inv.confirmedGrossAmount);
    return conf !== null ? conf : inv.isPipeline ? 0 : Number(inv.grossAmount) || 0;
  }
  if (clean === "high_prob" || clean === "full_plan_high_prob") {
    const hp = toFiniteOrNull(inv.highProbGrossAmount);
    return hp !== null
      ? hp
      : inv.isPipeline
        ? inv.isHighProb
          ? Number(inv.unweightedGrossAmount ?? inv.grossAmount) || 0
          : 0
        : Number(inv.grossAmount) || 0;
  }
  const w = toFiniteOrNull(inv.weightedGrossAmount);
  return w !== null ? w : Number(inv.grossAmount) || 0;
}

/**
 * Extracts upcoming unpaid invoices (sorted largest first) for interactive
 * timing controls and customer payment-habit overlays in the planner bar.
 */
export function extractSandboxCandidateInvoices({
  weeklyData = null,
  rawWeeklyRoot = null,
  basisKey = "weighted",
  statsByCustomer = {},
  defaultDaysToPay = 30,
  todayYmd = "",
  firstOpenMonthYm = "",
  maxItems = 2000,
} = {}) {
  const cleanBasis = String(basisKey || "weighted").trim().toLowerCase();
  const resolvedTodayYmd = String(todayYmd || rawWeeklyRoot?.todayYmd || weeklyData?.todayYmd || "").trim();
  const openFloorYmd = /^\d{4}-\d{2}$/.test(String(firstOpenMonthYm || "").trim())
    ? `${String(firstOpenMonthYm).trim()}-01`
    : "";
  const out = [];
  const seen = new Set();

  const sourceList = Array.isArray(rawWeeklyRoot?.upcomingUnpaidInvoices)
    ? rawWeeklyRoot.upcomingUnpaidInvoices
    : null;

  if (sourceList && sourceList.length > 0) {
    for (const inv of sourceList) {
      if (!inv || !inv.id || seen.has(inv.id)) continue;
      const modeAmt = resolveCandidateAmountForMode(inv, cleanBasis);
      if (modeAmt <= 0.01) continue;
      seen.add(inv.id);
      const stat = lookupCustomerHabitStat(statsByCustomer, inv.customerName);
      let habitStat = null;
      if (stat && Number(stat.sampleCount) >= 1 && Number.isFinite(Number(stat.medianDaysToPay))) {
        const assumedDays = Number.isFinite(Number(inv.assumedDaysToPay))
          ? Math.max(0, Math.round(Number(inv.assumedDaysToPay)))
          : defaultDaysToPay;
        const medianDays = Math.max(0, Math.round(Number(stat.medianDaysToPay)));
        const recommendedShiftDays = clampEarlyShiftDays(medianDays - assumedDays, {
          expectedDateYmd: inv.expectedDateYmd || "",
          sendDateYmd: inv.sendDateYmd || "",
          todayYmd: resolvedTodayYmd,
          openFloorYmd,
        });
        habitStat = {
          sampleCount: Number(stat.sampleCount),
          medianDaysToPay: medianDays,
          p75DaysToPay: Number.isFinite(Number(stat.p75DaysToPay))
            ? Math.max(0, Math.round(Number(stat.p75DaysToPay)))
            : medianDays,
          assumedDaysToPay: assumedDays,
          recommendedShiftDays,
        };
      }
      out.push({
        id: inv.id,
        customerName: formatClientNameDisplay(inv.customerName),
        jobName: inv.jobName || "",
        invoiceRef: inv.invoiceRef || "",
        sendDateYmd: inv.sendDateYmd || "",
        expectedDateYmd: inv.expectedDateYmd || "",
        periodYm: inv.periodYm || String(inv.expectedDateYmd || "").slice(0, 7),
        ...(inv.baselineMonthlyYm ? { baselineMonthlyYm: String(inv.baselineMonthlyYm) } : {}),
        ...(inv.baselineWeeklyDateYmd ? { baselineWeeklyDateYmd: String(inv.baselineWeeklyDateYmd) } : {}),
        assumedDaysToPay: toFiniteOrNull(inv.assumedDaysToPay) ?? defaultDaysToPay,
        grossAmount: round2(modeAmt),
        confirmedGrossAmount: round2(Number(inv.confirmedGrossAmount) || 0),
        weightedGrossAmount: round2(Number(inv.weightedGrossAmount) || 0),
        highProbGrossAmount: round2(Number(inv.highProbGrossAmount) || 0),
        isPipeline: Boolean(inv.isPipeline),
        isHighProb: Boolean(inv.isHighProb),
        hasActiveOverride: Boolean(inv.hasActiveOverride),
        paymentDateSource: inv.paymentDateSource || "terms",
        termsDaysToPay: toFiniteOrNull(inv.termsDaysToPay) ?? undefined,
        ...(inv.termsDueDateYmd ? { termsDueDateYmd: String(inv.termsDueDateYmd) } : {}),
        ...(inv.predictedPaymentDateYmd ? { predictedPaymentDateYmd: String(inv.predictedPaymentDateYmd) } : {}),
        ...(inv.termsEffectiveDateYmd ? { termsEffectiveDateYmd: String(inv.termsEffectiveDateYmd) } : {}),
        ...(inv.predictedEffectiveDateYmd ? { predictedEffectiveDateYmd: String(inv.predictedEffectiveDateYmd) } : {}),
        ...(typeof inv.hasCustomerPrediction === "boolean" ? { hasCustomerPrediction: inv.hasCustomerPrediction } : {}),
        ...(inv.jobTarget && typeof inv.jobTarget === "object" ? { jobTarget: inv.jobTarget } : {}),
        ...(Number.isFinite(Number(inv.netAmount)) ? { netAmount: round2(inv.netAmount) } : {}),
        ...(Number.isFinite(Number(inv.vatAmount)) ? { vatAmount: round2(inv.vatAmount) } : {}),
        ...(typeof inv.vatApplicable === "boolean" ? { vatApplicable: inv.vatApplicable } : {}),
        ...(inv.status ? { status: String(inv.status) } : {}),
        ...(inv.overrideNote ? { overrideNote: String(inv.overrideNote) } : {}),
        habitStat,
      });
    }
  } else {
    for (const w of weeklyData?.weeks || []) {
      for (const evt of w?.items || []) {
        if (evt?.bucket !== "inflow" || evt.amount <= 0) continue;
        if (evt.category === "nb_in") continue;
        if (seen.has(evt.id)) continue;
        seen.add(evt.id);
        const custName = formatClientNameDisplay(evt.customerName || evt.label);
        const stat = lookupCustomerHabitStat(statsByCustomer, custName);
        let habitStat = null;
        if (stat && Number(stat.sampleCount) >= 1 && Number.isFinite(Number(stat.medianDaysToPay))) {
          const assumedDays = Number.isFinite(Number(evt.assumedDaysToPay))
            ? Math.max(0, Math.round(Number(evt.assumedDaysToPay)))
            : defaultDaysToPay;
          const medianDays = Math.max(0, Math.round(Number(stat.medianDaysToPay)));
          const recommendedShiftDays = clampEarlyShiftDays(medianDays - assumedDays, {
            expectedDateYmd: evt.dateYmd || "",
            sendDateYmd: evt.sendDateYmd || "",
            todayYmd: resolvedTodayYmd,
            openFloorYmd,
          });
          habitStat = {
            sampleCount: Number(stat.sampleCount),
            medianDaysToPay: medianDays,
            p75DaysToPay: Number.isFinite(Number(stat.p75DaysToPay))
              ? Math.max(0, Math.round(Number(stat.p75DaysToPay)))
              : medianDays,
            assumedDaysToPay: assumedDays,
            recommendedShiftDays,
          };
        }
        const amt = round2(evt.amount);
        const isPipe = Boolean(evt.isPipeline);
        out.push({
          id: evt.id,
          customerName: custName,
          jobName: evt.jobName || "",
          invoiceRef: evt.invoiceRef || "",
          sendDateYmd: evt.sendDateYmd || "",
          expectedDateYmd: evt.dateYmd,
          periodYm: String(evt.dateYmd || "").slice(0, 7),
          assumedDaysToPay: toFiniteOrNull(evt.assumedDaysToPay) ?? defaultDaysToPay,
          grossAmount: amt,
          confirmedGrossAmount: isPipe ? 0 : amt,
          weightedGrossAmount: amt,
          highProbGrossAmount: isPipe ? ((Number(evt.rawLikelihoodPct) || 0) >= 75 ? amt : 0) : amt,
          isPipeline: isPipe,
          isHighProb: !isPipe || (Number(evt.rawLikelihoodPct) || 0) >= 75,
          hasActiveOverride: Boolean(evt.hasActiveOverride),
          paymentDateSource: evt.paymentDateSource || "terms",
          ...(toFiniteOrNull(evt.termsDaysToPay) !== null ? { termsDaysToPay: toFiniteOrNull(evt.termsDaysToPay) } : {}),
          ...(evt.termsDueDateYmd ? { termsDueDateYmd: String(evt.termsDueDateYmd) } : {}),
          ...(evt.predictedPaymentDateYmd ? { predictedPaymentDateYmd: String(evt.predictedPaymentDateYmd) } : {}),
          ...(evt.jobTarget && typeof evt.jobTarget === "object" ? { jobTarget: evt.jobTarget } : {}),
          ...(toFiniteOrNull(evt.netAmount) !== null ? { netAmount: round2(toFiniteOrNull(evt.netAmount)) } : {}),
          ...(toFiniteOrNull(evt.vatAmount) !== null ? { vatAmount: round2(toFiniteOrNull(evt.vatAmount)) } : {}),
          ...(typeof evt.vatApplicable === "boolean" ? { vatApplicable: evt.vatApplicable } : {}),
          ...(evt.status ? { status: String(evt.status) } : {}),
          ...(evt.overrideNote ? { overrideNote: String(evt.overrideNote) } : {}),
          habitStat,
        });
      }
    }
  }

  out.sort((a, b) => b.grossAmount - a.grossAmount);
  return out.slice(0, maxItems);
}

/**
 * Builds an invoice shift map applying each customer's actual historical median
 * payment timing relative to the assumed days-to-pay on each upcoming invoice.
 */
export function buildHabitShiftsMap(candidateInvoices = []) {
  const shiftsById = {};
  let matchedCount = 0;
  let delayedCount = 0;
  let acceleratedCount = 0;
  let delayedAmount = 0;
  let acceleratedAmount = 0;
  for (const inv of candidateInvoices || []) {
    if (!inv?.id || !inv?.habitStat) continue;
    // Never shift invoices with an active user-promised payment date override
    if (inv.hasActiveOverride || inv.paymentDateSource === "override") continue;
    matchedCount++;
    const delta = Math.round(Number(inv.habitStat.recommendedShiftDays) || 0);
    if (delta !== 0) {
      shiftsById[inv.id] = delta;
      if (delta > 0) {
        delayedCount++;
        delayedAmount += Number(inv.grossAmount) || 0;
      } else {
        acceleratedCount++;
        acceleratedAmount += Number(inv.grossAmount) || 0;
      }
    }
  }
  return {
    shiftsById,
    matchedCount,
    delayedCount,
    acceleratedCount,
    netShiftedCount: delayedCount + acceleratedCount,
    delayedAmount: round2(delayedAmount),
    acceleratedAmount: round2(acceleratedAmount),
  };
}

/**
 * Bidirectional comparison shift map supporting both `"predicted"` (shift from
 * terms toward historical median) and `"terms"` (shift from predicted back to
 * contractual terms). Always skips invoices with active user overrides.
 */
export function buildTermsComparisonShiftsMap(
  candidateInvoices = [],
  targetMode = "predicted",
  { todayYmd = "", openFloorYmd = "" } = {}
) {
  const mode = String(targetMode || "predicted").trim().toLowerCase();
  if (mode !== "terms") {
    const hasEnginePredDates = (candidateInvoices || []).some(
      (inv) => Boolean(inv?.predictedEffectiveDateYmd) || typeof inv?.hasCustomerPrediction === "boolean"
    );
    if (!hasEnginePredDates) {
      return buildHabitShiftsMap(candidateInvoices);
    }
    const shiftsById = {};
    let matchedCount = 0;
    let delayedCount = 0;
    let acceleratedCount = 0;
    let delayedAmount = 0;
    let acceleratedAmount = 0;
    for (const inv of candidateInvoices || []) {
      if (!inv?.id) continue;
      if (inv.hasActiveOverride || inv.paymentDateSource === "override") continue;
      const anchorYmd = String(inv.baselineWeeklyDateYmd || inv.expectedDateYmd || "").trim();
      const targetYmd = String(inv.predictedEffectiveDateYmd || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(anchorYmd) || !/^\d{4}-\d{2}-\d{2}$/.test(targetYmd)) continue;
      if (!inv.hasCustomerPrediction && targetYmd === anchorYmd) continue;
      const rawDelta = diffDaysYmd(anchorYmd, targetYmd);
      const delta = clampEarlyShiftDays(rawDelta, {
        expectedDateYmd: anchorYmd,
        sendDateYmd: inv.sendDateYmd || "",
        todayYmd,
        openFloorYmd,
      });
      if (delta === 0) continue;
      matchedCount++;
      shiftsById[inv.id] = delta;
      if (delta > 0) {
        delayedCount++;
        delayedAmount += Number(inv.grossAmount) || 0;
      } else {
        acceleratedCount++;
        acceleratedAmount += Number(inv.grossAmount) || 0;
      }
    }
    return {
      shiftsById,
      matchedCount,
      delayedCount,
      acceleratedCount,
      netShiftedCount: delayedCount + acceleratedCount,
      delayedAmount: round2(delayedAmount),
      acceleratedAmount: round2(acceleratedAmount),
    };
  }
  const shiftsById = {};
  let matchedCount = 0;
  let delayedCount = 0;
  let acceleratedCount = 0;
  let delayedAmount = 0;
  let acceleratedAmount = 0;
  for (const inv of candidateInvoices || []) {
    if (!inv?.id) continue;
    if (inv.hasActiveOverride || inv.paymentDateSource === "override") continue;
    const anchorYmd = String(inv.baselineWeeklyDateYmd || inv.expectedDateYmd || "").trim();
    const targetTermsYmd = String(inv.termsEffectiveDateYmd || "").trim();
    let rawDelta = null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(anchorYmd) && /^\d{4}-\d{2}-\d{2}$/.test(targetTermsYmd)) {
      rawDelta = diffDaysYmd(anchorYmd, targetTermsYmd);
    } else {
      const assumed = toFiniteOrNull(inv.assumedDaysToPay);
      const terms = toFiniteOrNull(inv.termsDaysToPay);
      if (assumed === null || terms === null) continue;
      rawDelta = Math.round(terms) - Math.round(assumed);
    }
    if (!rawDelta) continue;
    const delta = clampEarlyShiftDays(rawDelta, {
      expectedDateYmd: anchorYmd,
      sendDateYmd: inv.sendDateYmd || "",
      todayYmd,
      openFloorYmd,
    });
    if (delta === 0) continue;
    matchedCount++;
    shiftsById[inv.id] = delta;
    if (delta > 0) {
      delayedCount++;
      delayedAmount += Number(inv.grossAmount) || 0;
    } else {
      acceleratedCount++;
      acceleratedAmount += Number(inv.grossAmount) || 0;
    }
  }
  return {
    shiftsById,
    matchedCount,
    delayedCount,
    acceleratedCount,
    netShiftedCount: delayedCount + acceleratedCount,
    delayedAmount: round2(delayedAmount),
    acceleratedAmount: round2(acceleratedAmount),
  };
}

/**
 * Applies invoice shifts (in days) and provisional monthly deltas onto a
 * monthly closing/net series in memory.
 */
export function applyWhatIfSandboxToMonthly({
  baseOpeningNums = [],
  baseNetNums = [],
  baseClosingNums = [],
  windowMonthKeys = [],
  hasActualClosingForLatest = false,
  invoiceShiftsById = {},
  customDeltaByYm = {},
  candidateInvoices = [],
  seriesMode = "weighted",
} = {}) {
  const n = Math.max(windowMonthKeys.length, baseClosingNums.length);
  const firstOpenIdx = hasActualClosingForLatest && windowMonthKeys.length > 1 ? 1 : 0;
  const firstOpenYm = windowMonthKeys[firstOpenIdx] || "";
  const deltaByYm = new Map();
  const confirmedDeltaByYm = new Map();
  const pipelineDeltaByYm = new Map();
  const customDeltaMapByYm = new Map();
  let hasActiveMutations = false;

  for (const inv of candidateInvoices || []) {
    const shiftDays = Number(invoiceShiftsById?.[inv.id]) || 0;
    if (shiftDays === 0) continue;
    const invAmt = resolveCandidateAmountForMode(inv, seriesMode);
    if (invAmt <= 0.01) continue;
    hasActiveMutations = true;
    const oldYm = String(inv.baselineMonthlyYm || inv.periodYm || String(inv.expectedDateYmd || "").slice(0, 7)).trim();
    if (firstOpenYm && oldYm < firstOpenYm) continue;
    const anchorYmd = String(inv.baselineWeeklyDateYmd || inv.expectedDateYmd || "");
    let newYm = addDaysYmd(anchorYmd, shiftDays).slice(0, 7);
    // Conservation-of-cash guard: bringing an unpaid invoice earlier cannot drop it into a closed month
    if (shiftDays < 0 && firstOpenYm && oldYm >= firstOpenYm && newYm < firstOpenYm) {
      newYm = firstOpenYm;
    }
    if (oldYm === newYm) continue;
    deltaByYm.set(oldYm, round2((deltaByYm.get(oldYm) || 0) - invAmt));
    deltaByYm.set(newYm, round2((deltaByYm.get(newYm) || 0) + invAmt));
    const bucketMap = inv.isPipeline ? pipelineDeltaByYm : confirmedDeltaByYm;
    bucketMap.set(oldYm, round2((bucketMap.get(oldYm) || 0) - invAmt));
    bucketMap.set(newYm, round2((bucketMap.get(newYm) || 0) + invAmt));
  }

  for (const [ym, rawAmt] of Object.entries(customDeltaByYm || {})) {
    const amt = Number(rawAmt);
    if (!Number.isFinite(amt) || Math.abs(amt) < 0.01) continue;
    hasActiveMutations = true;
    deltaByYm.set(ym, round2((deltaByYm.get(ym) || 0) + amt));
    customDeltaMapByYm.set(ym, round2((customDeltaMapByYm.get(ym) || 0) + amt));
  }

  if (!hasActiveMutations) {
    return {
      hasActiveMutations: false,
      sandboxNetNums: [...baseNetNums],
      sandboxClosingNums: [...baseClosingNums],
      monthlyDeltas: new Array(n).fill(0),
      confirmedInflowDeltas: new Array(n).fill(0),
      pipelineInflowDeltas: new Array(n).fill(0),
      customDeltas: new Array(n).fill(0),
    };
  }

  const sandboxNetNums = new Array(n).fill(0);
  const sandboxClosingNums = new Array(n).fill(0);
  const monthlyDeltas = new Array(n).fill(0);
  const confirmedInflowDeltas = new Array(n).fill(0);
  const pipelineInflowDeltas = new Array(n).fill(0);
  const customDeltas = new Array(n).fill(0);

  for (let i = 0; i < n; i++) {
    const ym = windowMonthKeys[i] || "";
    const isActual = i === 0 && hasActualClosingForLatest;
    const d = isActual ? 0 : round2(deltaByYm.get(ym) || 0);
    monthlyDeltas[i] = d;
    confirmedInflowDeltas[i] = isActual ? 0 : round2(confirmedDeltaByYm.get(ym) || 0);
    pipelineInflowDeltas[i] = isActual ? 0 : round2(pipelineDeltaByYm.get(ym) || 0);
    customDeltas[i] = isActual ? 0 : round2(customDeltaMapByYm.get(ym) || 0);
    const op = i === 0 ? round2(Number(baseOpeningNums[0]) || 0) : sandboxClosingNums[i - 1];
    if (isActual) {
      sandboxNetNums[i] = round2(Number(baseNetNums[i]) || 0);
      sandboxClosingNums[i] = round2(Number(baseClosingNums[i]) || 0);
    } else {
      const nextNet = round2((Number(baseNetNums[i]) || 0) + d);
      sandboxNetNums[i] = nextNet;
      sandboxClosingNums[i] = round2(op + nextNet);
    }
  }

  return {
    hasActiveMutations: true,
    sandboxNetNums,
    sandboxClosingNums,
    monthlyDeltas,
    confirmedInflowDeltas,
    pipelineInflowDeltas,
    customDeltas,
  };
}

/**
 * Applies invoice shifts (in days) and provisional weekly deltas onto the
 * 13-week rolling treasury model in memory.
 */
export function applyWhatIfSandboxToWeekly({
  weeklyData = null,
  invoiceShiftsById = {},
  customDeltaByWeekIdx = {},
  candidateInvoices = [],
} = {}) {
  if (!weeklyData || !Array.isArray(weeklyData.weeks)) return weeklyData;
  const weeks = weeklyData.weeks;
  const weekDeltas = new Array(weeks.length).fill(0);
  let hasActiveMutations = false;

  const findWeekIdx = (ymd) => {
    for (let i = 0; i < weeks.length; i++) {
      if (ymd >= weeks[i].startYmd && ymd <= weeks[i].endYmd) return i;
    }
    return -1;
  };

  const hasItemsData = weeks.length > 0 && weeks.every((w) => Array.isArray(w?.items));
  const weekItems = hasItemsData
    ? weeks.map((w) => w.items.map((it) => ({ ...it })))
    : null;
  const origById = new Map();
  const origWeekIdxById = new Map();
  if (hasItemsData) {
    weeks.forEach((w, wIdx) => {
      for (const it of w.items) {
        if (it?.id) {
          origById.set(it.id, it);
          origWeekIdxById.set(it.id, wIdx);
        }
      }
    });
  }

  const firstWeekStartYmd = weeks[0]?.startYmd || "";
  for (const inv of candidateInvoices || []) {
    const shiftDays = Number(invoiceShiftsById?.[inv.id]) || 0;
    if (shiftDays === 0) continue;
    hasActiveMutations = true;
    const anchorYmd = origById.get(inv.id)?.dateYmd || inv.baselineWeeklyDateYmd || inv.expectedDateYmd || "";
    const oldIdx = origWeekIdxById.has(inv.id) ? origWeekIdxById.get(inv.id) : findWeekIdx(anchorYmd);
    const rawNewYmd = addDaysYmd(anchorYmd, shiftDays);
    let clampedNewYmd = rawNewYmd;
    let newIdx = findWeekIdx(rawNewYmd);
    // Conservation-of-cash guard: bringing an unpaid invoice earlier cannot vanish before Week 1
    if (shiftDays < 0 && oldIdx >= 0 && newIdx === -1 && firstWeekStartYmd && rawNewYmd < firstWeekStartYmd) {
      newIdx = 0;
      clampedNewYmd = firstWeekStartYmd;
    }
    const shiftTag = `shifted ${shiftDays > 0 ? `+${shiftDays}` : shiftDays}d`;
    if (oldIdx === newIdx) {
      if (hasItemsData && oldIdx >= 0) {
        const matchIdx = weekItems[oldIdx].findIndex((it) => it?.id === inv.id);
        if (matchIdx >= 0) {
          const origItem = weekItems[oldIdx][matchIdx];
          const origSubLabel = String(origItem.subLabel || "").trim();
          weekItems[oldIdx][matchIdx] = {
            ...origItem,
            dateYmd: clampedNewYmd,
            originalDateYmd: origItem.originalDateYmd || origItem.dateYmd || inv.expectedDateYmd || "",
            sandboxShiftDays: shiftDays,
            subLabel: origSubLabel ? `${origSubLabel} · ${shiftTag}` : `What-if: ${shiftTag}`,
            isSandboxShifted: true,
          };
        }
      }
      continue;
    }
    if (oldIdx >= 0) {
      weekDeltas[oldIdx] = round2(weekDeltas[oldIdx] - inv.grossAmount);
      if (hasItemsData) {
        const removeIdx = weekItems[oldIdx].findIndex((it) => it?.id === inv.id);
        if (removeIdx >= 0) {
          weekItems[oldIdx].splice(removeIdx, 1);
        } else {
          weekItems[oldIdx].push({
            id: `sandbox_shift_out_${inv.id}`,
            dateYmd: inv.expectedDateYmd,
            bucket: "adjustment",
            label: formatClientNameDisplay(inv.customerName),
            subLabel: `What-if: ${shiftTag}`,
            amount: -round2(inv.grossAmount),
            category: "sandbox_shift",
            isSandboxShifted: true,
          });
        }
      }
    }
    if (newIdx >= 0) {
      weekDeltas[newIdx] = round2(weekDeltas[newIdx] + inv.grossAmount);
      if (hasItemsData) {
        const origItem = origById.get(inv.id);
        const origSubLabel = origItem ? String(origItem.subLabel || "").trim() : String(inv.invoiceRef || "").trim();
        const shiftedItem = origItem
          ? {
              ...origItem,
              dateYmd: clampedNewYmd,
              originalDateYmd: origItem.originalDateYmd || origItem.dateYmd || inv.expectedDateYmd || "",
              sandboxShiftDays: shiftDays,
              amount: round2(inv.grossAmount),
              subLabel: origSubLabel ? `${origSubLabel} · ${shiftTag}` : `What-if: ${shiftTag}`,
              isSandboxShifted: true,
            }
          : {
              id: inv.id,
              dateYmd: clampedNewYmd,
              originalDateYmd: inv.expectedDateYmd || "",
              sandboxShiftDays: shiftDays,
              bucket: "inflow",
              label: `${formatClientNameDisplay(inv.customerName)}${inv.jobName ? ` — ${inv.jobName}` : ""}`,
              subLabel: origSubLabel ? `${origSubLabel} · ${shiftTag}` : `What-if: ${shiftTag}`,
              amount: round2(inv.grossAmount),
              category: inv.isPipeline ? "pipeline_in" : "confirmed_in",
              customerName: formatClientNameDisplay(inv.customerName),
              jobName: inv.jobName || "",
              invoiceRef: inv.invoiceRef || "",
              sendDateYmd: inv.sendDateYmd || "",
              ...(Number.isFinite(Number(inv.assumedDaysToPay)) ? { assumedDaysToPay: Number(inv.assumedDaysToPay) } : {}),
              ...(Number.isFinite(Number(inv.termsDaysToPay)) ? { termsDaysToPay: Number(inv.termsDaysToPay) } : {}),
              ...(inv.termsDueDateYmd ? { termsDueDateYmd: String(inv.termsDueDateYmd) } : {}),
              ...(inv.predictedPaymentDateYmd ? { predictedPaymentDateYmd: String(inv.predictedPaymentDateYmd) } : {}),
              ...(inv.paymentDateSource ? { paymentDateSource: String(inv.paymentDateSource) } : {}),
              ...(inv.hasActiveOverride ? { hasActiveOverride: true } : {}),
              ...(inv.overrideNote ? { overrideNote: String(inv.overrideNote) } : {}),
              ...(inv.status ? { status: String(inv.status) } : {}),
              ...(inv.jobTarget && typeof inv.jobTarget === "object" ? { jobTarget: inv.jobTarget } : {}),
              ...(toFiniteOrNull(inv.netAmount) !== null ? { netAmount: round2(toFiniteOrNull(inv.netAmount)) } : {}),
              ...(toFiniteOrNull(inv.vatAmount) !== null ? { vatAmount: round2(toFiniteOrNull(inv.vatAmount)) } : {}),
              ...(typeof inv.vatApplicable === "boolean" ? { vatApplicable: inv.vatApplicable } : {}),
              isPipeline: Boolean(inv.isPipeline),
              isSandboxShifted: true,
            };
        weekItems[newIdx].push(shiftedItem);
      }
    }
  }

  for (const [idxStr, rawAmt] of Object.entries(customDeltaByWeekIdx || {})) {
    const idx = parseInt(idxStr, 10);
    const amt = Number(rawAmt);
    if (!Number.isInteger(idx) || idx < 0 || idx >= weeks.length) continue;
    if (!Number.isFinite(amt) || Math.abs(amt) < 0.01) continue;
    hasActiveMutations = true;
    weekDeltas[idx] = round2(weekDeltas[idx] + amt);
    if (hasItemsData) {
      weekItems[idx].push({
        id: `sandbox_custom_${idx}`,
        dateYmd: weeks[idx].endYmd,
        bucket: "adjustment",
        label: "What-if adjustment",
        subLabel: "Provisional overlay",
        amount: round2(amt),
        category: "sandbox_custom",
        isSandboxItem: true,
      });
    }
  }

  if (!hasActiveMutations) return { ...weeklyData, hasSandboxOverlay: false };

  let running = round2(weeklyData.openingBalance || 0);
  let lowestDailyBalance = running;
  let lowestDailyDate = weeks[0]?.startYmd || "";
  const nextWeeks = weeks.map((w, idx) => {
    const delta = weekDeltas[idx] || 0;
    const wOpening = running;
    if (hasItemsData) {
      const sortedItems = weekItems[idx]
        .map((item, origIdx) => ({ item, origIdx }))
        .sort((a, b) => {
          const dateCmp = String(a.item.dateYmd || "").localeCompare(String(b.item.dateYmd || ""));
          if (dateCmp !== 0) return dateCmp;
          const aIn = (Number(a.item.amount) || 0) >= 0 ? 0 : 1;
          const bIn = (Number(b.item.amount) || 0) >= 0 ? 0 : 1;
          return aIn - bIn || a.origIdx - b.origIdx;
        })
        .map((x) => x.item);
      let inflows = 0;
      let payrollAndTaxOut = 0;
      let suppliersAndOverheadsOut = 0;
      let adjustmentsNet = 0;
      let wLowest = wOpening;
      let wLowestDate = w.startYmd;
      const simulatedItems = [];
      for (let i = 0; i < sortedItems.length; i++) {
        const item = sortedItems[i];
        const amt = round2(Number(item.amount) || 0);
        running = round2(running + amt);
        if (item.bucket === "inflow") inflows += amt;
        else if (item.bucket === "payroll_tax") payrollAndTaxOut += amt;
        else if (item.bucket === "supplier_overhead") suppliersAndOverheadsOut += amt;
        else adjustmentsNet += amt;
        simulatedItems.push({
          ...item,
          amount: amt,
          runningBalance: running,
        });
        const isDayLast = i === sortedItems.length - 1 || sortedItems[i + 1]?.dateYmd !== item.dateYmd;
        if (isDayLast && running < wLowest) {
          wLowest = running;
          wLowestDate = item.dateYmd || w.endYmd;
        }
      }
      const nextNet = round2(running - wOpening);
      if (wLowest < lowestDailyBalance) {
        lowestDailyBalance = wLowest;
        lowestDailyDate = wLowestDate;
      }
      return {
        ...w,
        openingBalance: wOpening,
        inflows: round2(inflows),
        payrollAndTaxOut: round2(payrollAndTaxOut),
        suppliersAndOverheadsOut: round2(suppliersAndOverheadsOut),
        adjustmentsNet: round2(adjustmentsNet),
        netMovement: nextNet,
        closingBalance: running,
        lowestDailyBalance: round2(wLowest),
        lowestDailyDate: wLowestDate,
        items: simulatedItems,
        baselineClosingBalance: w.closingBalance,
        sandboxDelta: delta,
      };
    }

    const nextInflows = round2((Number(w.inflows) || 0) + (delta > 0 ? delta : 0));
    const nextAdj = round2((Number(w.adjustmentsNet) || 0) + (delta < 0 ? delta : 0));
    const nextNet = round2((Number(w.netMovement) || 0) + delta);
    const nextClosing = round2(wOpening + nextNet);
    const nextLowest = round2(Math.min(wOpening, nextClosing, (Number(w.lowestDailyBalance) || wOpening) + delta));
    running = nextClosing;
    if (nextLowest < lowestDailyBalance) {
      lowestDailyBalance = nextLowest;
      lowestDailyDate = w.lowestDailyDate || w.endYmd;
    }
    return {
      ...w,
      openingBalance: wOpening,
      inflows: nextInflows,
      adjustmentsNet: nextAdj,
      netMovement: nextNet,
      closingBalance: nextClosing,
      lowestDailyBalance: nextLowest,
      baselineClosingBalance: w.closingBalance,
      sandboxDelta: delta,
    };
  });

  return {
    ...weeklyData,
    hasSandboxOverlay: true,
    weeks: nextWeeks,
    summary: {
      ...(weeklyData.summary || {}),
      endOf13WeekBalance: running,
      net13WeekMovement: round2(running - round2(weeklyData.openingBalance || 0)),
      lowestDailyBalance,
      lowestDailyDate,
    },
  };
}
