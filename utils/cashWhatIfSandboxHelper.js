/**
 * ============================================================================
 * NON-DESTRUCTIVE "WHAT-IF TIMING SANDBOX" HELPER
 * (`utils/cashWhatIfSandboxHelper.js`)
 * ============================================================================
 * Pure JS, zero server-only imports. Computes client-side timing-shift and
 * provisional-delta overlays across both Monthly Forecast and 13-Week View
 * without mutating any persisted database records.
 * ============================================================================
 */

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

/**
 * Extracts top upcoming unpaid invoices (up to 25, sorted largest first) for
 * interactive delay/acceleration sliders in the sandbox bar.
 */
export function extractSandboxCandidateInvoices({ weeklyData = null, maxItems = 25 } = {}) {
  const out = [];
  const seen = new Set();
  for (const w of weeklyData?.weeks || []) {
    for (const evt of w?.items || []) {
      if (evt?.bucket !== "inflow" || evt.amount <= 0) continue;
      if (seen.has(evt.id)) continue;
      seen.add(evt.id);
      out.push({
        id: evt.id,
        customerName: evt.customerName || evt.label || "Customer",
        jobName: evt.jobName || "",
        invoiceRef: evt.invoiceRef || "",
        expectedDateYmd: evt.dateYmd,
        periodYm: String(evt.dateYmd || "").slice(0, 7),
        grossAmount: round2(evt.amount),
        isPipeline: Boolean(evt.isPipeline),
      });
    }
  }
  out.sort((a, b) => b.grossAmount - a.grossAmount);
  return out.slice(0, maxItems);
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
} = {}) {
  const n = Math.max(windowMonthKeys.length, baseClosingNums.length);
  const deltaByYm = new Map();
  let hasActiveMutations = false;

  for (const inv of candidateInvoices || []) {
    const shiftDays = Number(invoiceShiftsById?.[inv.id]) || 0;
    if (shiftDays === 0) continue;
    hasActiveMutations = true;
    const oldYm = String(inv.expectedDateYmd || "").slice(0, 7);
    const newYm = addDaysYmd(inv.expectedDateYmd, shiftDays).slice(0, 7);
    if (oldYm === newYm) continue;
    deltaByYm.set(oldYm, round2((deltaByYm.get(oldYm) || 0) - inv.grossAmount));
    deltaByYm.set(newYm, round2((deltaByYm.get(newYm) || 0) + inv.grossAmount));
  }

  for (const [ym, rawAmt] of Object.entries(customDeltaByYm || {})) {
    const amt = Number(rawAmt);
    if (!Number.isFinite(amt) || Math.abs(amt) < 0.01) continue;
    hasActiveMutations = true;
    deltaByYm.set(ym, round2((deltaByYm.get(ym) || 0) + amt));
  }

  if (!hasActiveMutations) {
    return {
      hasActiveMutations: false,
      sandboxNetNums: [...baseNetNums],
      sandboxClosingNums: [...baseClosingNums],
      monthlyDeltas: new Array(n).fill(0),
    };
  }

  const sandboxNetNums = new Array(n).fill(0);
  const sandboxClosingNums = new Array(n).fill(0);
  const monthlyDeltas = new Array(n).fill(0);

  for (let i = 0; i < n; i++) {
    const ym = windowMonthKeys[i] || "";
    const isActual = i === 0 && hasActualClosingForLatest;
    const d = isActual ? 0 : round2(deltaByYm.get(ym) || 0);
    monthlyDeltas[i] = d;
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

  for (const inv of candidateInvoices || []) {
    const shiftDays = Number(invoiceShiftsById?.[inv.id]) || 0;
    if (shiftDays === 0) continue;
    hasActiveMutations = true;
    const oldIdx = findWeekIdx(inv.expectedDateYmd);
    const newYmd = addDaysYmd(inv.expectedDateYmd, shiftDays);
    const newIdx = findWeekIdx(newYmd);
    if (oldIdx >= 0) weekDeltas[oldIdx] = round2(weekDeltas[oldIdx] - inv.grossAmount);
    if (newIdx >= 0) weekDeltas[newIdx] = round2(weekDeltas[newIdx] + inv.grossAmount);
  }

  for (const [idxStr, rawAmt] of Object.entries(customDeltaByWeekIdx || {})) {
    const idx = parseInt(idxStr, 10);
    const amt = Number(rawAmt);
    if (!Number.isInteger(idx) || idx < 0 || idx >= weeks.length) continue;
    if (!Number.isFinite(amt) || Math.abs(amt) < 0.01) continue;
    hasActiveMutations = true;
    weekDeltas[idx] = round2(weekDeltas[idx] + amt);
  }

  if (!hasActiveMutations) return { ...weeklyData, hasSandboxOverlay: false };

  let running = round2(weeklyData.openingBalance || 0);
  let lowestDailyBalance = running;
  let lowestDailyDate = weeks[0]?.startYmd || "";
  const nextWeeks = weeks.map((w, idx) => {
    const delta = weekDeltas[idx] || 0;
    const wOpening = running;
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
