import {
  isPlaceholderInvoice,
  isPlaceholderExpense,
  isDraftInvoice,
  isDraftExpense,
  isFixedScheduleRetainer,
  isVariableRetainerRow,
  getRetainerRowMonthLabel,
  resolveFixedRetainerPeriodTargetRevenue,
  resolveFixedRetainerPeriodTargetDirectCosts,
  parseSheetDate,
} from "./helpers.js";
import { toAssignmentMonthKey } from "./jobItemsHelpers.js";

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function parseMoneyVal(val, thousandsSeparator = ",") {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  let s = String(val ?? "").trim();
  if (!s) return 0;
  s = s.replace(/[£$€\s]/g, "");
  if (thousandsSeparator === ".") {
    // Disambiguate standard decimal strings (e.g. "1500.00" / "1234.5") from EU thousands-separated strings ("1.500", "1.500,25") (B02c-02)
    if (s.includes(",")) {
      s = s.replace(/\./g, "").replace(/,/g, ".");
    } else {
      const dotParts = s.split(".");
      if (dotParts.length > 2) {
        s = s.replace(/\./g, "");
      } else if (dotParts.length === 2 && dotParts[1].length === 3 && /^\d+$/.test(dotParts[0].replace(/^-/, ""))) {
        s = dotParts[0] + dotParts[1];
      }
    }
  } else {
    s = s.replace(/,/g, "");
  }
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}

function isAutoPhId(raw) {
  const s = String(raw || "").trim().toUpperCase();
  return s.startsWith("PLACE-INV-") || s.startsWith("PLACE-EXP-");
}

function projectYmOffset(baseDateStr, offsetMonths = 0) {
  if (!baseDateStr) return "";
  const baseYm = toAssignmentMonthKey(baseDateStr);
  if (!baseYm) return "";
  const [y, m] = baseYm.split("-").map((v) => parseInt(v, 10));
  if (!y || !m) return "";
  const dt = new Date(Date.UTC(y, m - 1 + offsetMonths, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

function formatYmLabel(ym) {
  const m = String(ym || "").trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return "";
  const yr = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  if (mo < 1 || mo > 12) return "";
  return `${MONTH_NAMES[mo - 1]} ${yr}`;
}

function parseYmParts(ym) {
  const m = String(ym || "").trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return { changeYear: null, changeMonth: null };
  const yr = parseInt(m[1], 10);
  const mo = parseInt(m[2], 10);
  if (mo < 1 || mo > 12) return { changeYear: null, changeMonth: null };
  return { changeYear: yr, changeMonth: mo - 1 };
}

function normalizeMonthLabelKey(label) {
  const raw = String(label || "").trim().toLowerCase();
  if (!raw) return "";
  const matchShort = raw.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s\-]+(\d{2,4})\b/);
  if (matchShort) {
    const yr = matchShort[2].length === 2 ? `20${matchShort[2]}` : matchShort[2];
    return `${matchShort[1]}-${yr}`;
  }
  return raw;
}

function normalizeJobRows(rawJob) {
  if (!rawJob || typeof rawJob !== "object") return [];
  if (Array.isArray(rawJob.rows) && rawJob.rows.length > 0) return rawJob.rows;

  const parentRowNum = Number(rawJob.rowNumber || rawJob.rowNum || 0) || 1;
  const rowsByNum = new Map();
  const ensureRow = (rn, isParent = false) => {
    if (!rowsByNum.has(rn)) {
      rowsByNum.set(rn, {
        rowNum: rn,
        isParent,
        client: rawJob.client || "",
        jobName: rawJob.jobName || "",
        projectCode: rawJob.projectCode || "",
        projectRetainer: rawJob.projectRetainer || "",
        isVariableRetainer: Boolean(rawJob.isVariableRetainer),
        varRetainerMeta: rawJob.varRetainerMeta || null,
        splitStr: rawJob.splitStr || "",
        revenue: rawJob.revenue ?? rawJob.revNum ?? 0,
        rechargedExpenses: rawJob.rechargedExpenses ?? 0,
        directCosts: rawJob.directCosts ?? rawJob.dcNum ?? 0,
        startDate: rawJob.startDate || "",
        endDate: rawJob.endDate || "",
        noEndDate: Boolean(rawJob.noEndDate),
        tabName: rawJob.tabName || rawJob.type || "Confirmed",
        invoiceSlots: [],
        expenseSlots: [],
      });
    }
    return rowsByNum.get(rn);
  };

  ensureRow(parentRowNum, true);
  for (const crn of Array.isArray(rawJob.childRowNumbers) ? rawJob.childRowNumbers : []) {
    const n = Number(crn);
    if (n > 0) ensureRow(n, false);
  }
  for (const inv of Array.isArray(rawJob.invoices) ? rawJob.invoices : []) {
    if (!inv) continue;
    const rn = Number(inv.childRowNum || inv.rowNum || inv.rowNumber || parentRowNum) || parentRowNum;
    const row = ensureRow(rn, rn === parentRowNum);
    row.invoiceSlots.push({
      ...inv,
      slotNum: Number(inv.slotNum || inv.slotNumber || inv.num || row.invoiceSlots.length + 1),
      amount: inv.amount ?? 0,
      ref: inv.ref || "",
      sentDate: inv.sendDate || inv.sentDate || "",
      daysToPay: inv.days ?? inv.daysToPay ?? "",
      status: inv.status || "",
      ofWhichRechgd: inv.ofWhichRechgd ?? "",
      costMonth: inv.costMonth || "",
      rowNum: rn,
    });
  }
  for (const exp of Array.isArray(rawJob.directExpenses) ? rawJob.directExpenses : []) {
    if (!exp) continue;
    const rn = Number(exp.childRowNum || exp.rowNum || exp.rowNumber || parentRowNum) || parentRowNum;
    const row = ensureRow(rn, rn === parentRowNum);
    row.expenseSlots.push({
      ...exp,
      slotNum: Number(exp.slotNum || exp.slotNumber || exp.num || row.expenseSlots.length + 1),
      amount: exp.amount ?? 0,
      description: exp.desc ?? exp.description ?? "",
      date: exp.recDate || exp.date || "",
      daysToPay: exp.days ?? exp.daysToPay ?? "",
      status: exp.status || "",
      transactionId: exp.appId || exp.transactionId || "",
      appId: exp.appId || exp.transactionId || "",
      vat: exp.vat || "",
      rowNum: rn,
    });
  }

  return Array.from(rowsByNum.values()).sort((a, b) => a.rowNum - b.rowNum);
}

function getJobExtraFields(job) {
  if (!job || typeof job !== "object") return null;
  if (job.extraFields && typeof job.extraFields === "object") return job.extraFields;
  if (job.extra_fields && typeof job.extra_fields === "object") return job.extra_fields;
  const out = {};
  if (job.periodRevenueOverrides && typeof job.periodRevenueOverrides === "object") {
    out._periodRevenueOverrides = job.periodRevenueOverrides;
  }
  if (job.periodDirectCostOverrides && typeof job.periodDirectCostOverrides === "object") {
    out._periodDirectCostOverrides = job.periodDirectCostOverrides;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function inferIntervalMonths(retainerPeriods, periodRows) {
  const ymNums = [];
  if (Array.isArray(retainerPeriods) && retainerPeriods.length >= 2) {
    for (const p of retainerPeriods) {
      const m = String(p?.periodYm || p?.period_ym || "").match(/^(\d{4})-(\d{2})$/);
      if (m) ymNums.push(parseInt(m[1], 10) * 12 + (parseInt(m[2], 10) - 1));
    }
  } else if (Array.isArray(periodRows) && periodRows.length >= 2) {
    for (const r of periodRows) {
      const invDt = r?.invoiceSlots?.[0]?.sentDate || r?.invoiceSlots?.[0]?.sendDate || "";
      const d = parseSheetDate(invDt);
      if (d) ymNums.push(d.getFullYear() * 12 + d.getMonth());
    }
  }
  if (ymNums.length >= 2) {
    ymNums.sort((a, b) => a - b);
    const diffs = [];
    for (let i = 1; i < ymNums.length; i++) {
      const diff = ymNums[i] - ymNums[i - 1];
      if (diff >= 1 && diff <= 12) diffs.push(diff);
    }
    if (diffs.length > 0) {
      const counts = new Map();
      for (const d of diffs) counts.set(d, (counts.get(d) || 0) + 1);
      let best = 1;
      let bestCount = 0;
      for (const [val, cnt] of counts.entries()) {
        if (cnt > bestCount) {
          best = val;
          bestCount = cnt;
        }
      }
      return best;
    }
  }
  return 1;
}

function isConfirmedTab(job) {
  const raw = String(job?.type || job?.tabName || job?.rows?.[0]?.tabName || "Confirmed")
    .trim()
    .toLowerCase();
  return !raw.includes("pipe");
}

export function isConfirmedFixedRetainerJob(job) {
  if (!job || !isConfirmedTab(job)) return false;
  if (job.isVariableRetainer || job.isVariableRetainerSeries) return false;
  const parentRow = job.rows?.[0] || job;
  if (parentRow?.isVariableRetainer || isVariableRetainerRow(parentRow) || isVariableRetainerRow(job)) {
    return false;
  }
  const typeStr = String(parentRow?.projectRetainer || job.projectRetainer || job.type || "")
    .trim()
    .toLowerCase();
  return Boolean(
    job.isRetainer ||
      isFixedScheduleRetainer(parentRow) ||
      isFixedScheduleRetainer(job) ||
      typeStr.includes("retainer")
  );
}

export function isConfirmedVariableRetainerMonthJob(job) {
  if (!job || !isConfirmedTab(job) || job.isVariableRetainerSeries) return false;
  const parentRow = job.rows?.[0] || job;
  return Boolean(
    job.isVariableRetainer ||
      parentRow?.isVariableRetainer ||
      isVariableRetainerRow(parentRow) ||
      isVariableRetainerRow(job)
  );
}

function isRealInvoiceSlot(sl) {
  if (!sl) return false;
  const ref = String(sl.ref || "").trim();
  const st = String(sl.status || "").trim();
  return Boolean(ref && !isAutoPhId(ref) && !isPlaceholderInvoice(ref, st) && !isDraftInvoice(ref, st));
}

function isRealExpenseSlot(sl) {
  if (!sl) return false;
  const id = String(sl.transactionId || sl.appId || "").trim();
  const desc = String(sl.description ?? sl.desc ?? "").trim();
  const st = String(sl.status || "").trim();
  return Boolean(
    (id || desc) &&
      !isAutoPhId(id) &&
      !isPlaceholderExpense(id, desc, st) &&
      !isDraftExpense(id, st)
  );
}

function matchesExcludedSlot(
  rowNum,
  slot,
  targetRowNum,
  targetSlotNum,
  replacePlaceholderSlot,
  incomingRefs = [],
  itemType = "invoice",
  meta = null
) {
  const slNum = Number(slot?.slotNum || slot?.slotNumber || 0);
  const slotUuid = itemType === "invoice" ? slot?.invoiceUuid : slot?.expenseUuid;
  const repUuid =
    itemType === "invoice"
      ? replacePlaceholderSlot?.invoiceUuid
      : replacePlaceholderSlot?.expenseUuid;
  const uuidMatches = Boolean(repUuid && slotUuid && String(repUuid) === String(slotUuid));
  const repPeriodId = replacePlaceholderSlot?.retainerPeriodId;
  const periodIdMatches = Boolean(
    !uuidMatches &&
    repPeriodId &&
    meta?.retainerPeriodId &&
    String(repPeriodId) === String(meta.retainerPeriodId) &&
    Number(replacePlaceholderSlot?.slotNum || replacePlaceholderSlot?.slotNumber || 0) > 0 &&
    slNum === Number(replacePlaceholderSlot.slotNum || replacePlaceholderSlot.slotNumber)
  );
  const repRowOffset = replacePlaceholderSlot?.rowOffset;
  const rowOffsetMatches = Boolean(
    !uuidMatches &&
    !periodIdMatches &&
    repRowOffset !== undefined &&
    repRowOffset !== null &&
    meta?.rowOffset !== undefined &&
    meta?.rowOffset !== null &&
    Number(repRowOffset) === Number(meta.rowOffset) &&
    Number(replacePlaceholderSlot?.slotNum || replacePlaceholderSlot?.slotNumber || 0) > 0 &&
    slNum === Number(replacePlaceholderSlot.slotNum || replacePlaceholderSlot.slotNumber)
  );
  const rowNumVal = Number(rowNum);
  const targetRowVal = Number(targetRowNum);
  const repRowVal = Number(replacePlaceholderSlot?.rowNumber || replacePlaceholderSlot?.rowNum || 0);
  const coordMatches =
    uuidMatches ||
    periodIdMatches ||
    rowOffsetMatches ||
    (targetRowNum != null &&
      targetSlotNum != null &&
      Number.isFinite(rowNumVal) &&
      rowNumVal > 0 &&
      Number.isFinite(targetRowVal) &&
      targetRowVal > 0 &&
      rowNumVal === targetRowVal &&
      slNum === Number(targetSlotNum)) ||
    Boolean(
      replacePlaceholderSlot &&
        typeof replacePlaceholderSlot === "object" &&
        Number.isFinite(rowNumVal) &&
        rowNumVal > 0 &&
        repRowVal > 0 &&
        Number(replacePlaceholderSlot.slotNum || replacePlaceholderSlot.slotNumber || 0) > 0 &&
        rowNumVal === repRowVal &&
        slNum === Number(replacePlaceholderSlot.slotNum || replacePlaceholderSlot.slotNumber || 0)
    );
  if (!coordMatches) return false;

  const isBlankForecastChosen = Boolean(
    replacePlaceholderSlot?._isBlankStatusRef || replacePlaceholderSlot?.allowReplaceBlankStatusRef
  );
  const normRef = (v) => String(v || "").replace(/^#/, "").trim().toLowerCase();
  const incomingNormSet = new Set(
    (Array.isArray(incomingRefs) ? incomingRefs : []).map(normRef).filter(Boolean)
  );
  const statusStr = String(slot?.status || "").trim();

  if (itemType === "invoice") {
    if (!isRealInvoiceSlot(slot)) return true;
    if (isBlankForecastChosen && !statusStr) return true;
    if (incomingNormSet.has(normRef(slot?.ref))) return true;
    return false;
  }

  if (!isRealExpenseSlot(slot)) return true;
  if (isBlankForecastChosen && !statusStr) return true;
  if (incomingNormSet.has(normRef(slot?.transactionId || slot?.appId))) return true;
  return false;
}

export function resolveFixedRetainerPlacementPeriod({
  job = undefined,
  itemType = "invoice",
  targetRowNum = null,
  targetSlotNum = null,
  replacePlaceholderSlot = null,
  itemMonthKeys = [],
  monthLabelHint = "",
  thousandsSeparator = ",",
  incomingRefs = [],
} = {}) {
  if (!isConfirmedFixedRetainerJob(job)) return null;

  const allRows = normalizeJobRows(job);
  if (allRows.length === 0) return null;

  const parentRow = allRows[0];
  const parentRowNum = Number(parentRow?.rowNum || job.rowNumber || job.rowNum || 1);
  const parentHasSlots =
    (parentRow?.invoiceSlots?.length || 0) > 0 || (parentRow?.expenseSlots?.length || 0) > 0;
  const hasSeparateChildRows = allRows.length > 1 && !parentHasSlots;
  const periodRows = hasSeparateChildRows ? allRows.slice(1) : allRows;

  const retainerPeriods = Array.isArray(job.retainerPeriods)
    ? job.retainerPeriods
    : Array.isArray(job.retainer_periods)
      ? job.retainer_periods
      : [];
  const jobExtraFields = getJobExtraFields(job);
  const intervalMonths = inferIntervalMonths(retainerPeriods, periodRows);

  const baseMonthlyAmount =
    itemType === "invoice"
      ? ROUND2(parseMoneyVal(parentRow?.revenue ?? job.revenue, thousandsSeparator))
      : ROUND2(parseMoneyVal(parentRow?.directCosts ?? job.directCosts ?? job.dcNum, thousandsSeparator));

  const periods = periodRows.map((r, pIdx) => {
    const rowOffset = hasSeparateChildRows ? Math.max(1, Number(r.rowNum) - parentRowNum) : 0;
    const periodRow =
      retainerPeriods.find((p) => Number(p?.periodIndex ?? p?.period_index) === pIdx) || null;
    const slotDate =
      r.invoiceSlots?.[0]?.sentDate ||
      r.invoiceSlots?.[0]?.sendDate ||
      r.expenseSlots?.[0]?.date ||
      r.expenseSlots?.[0]?.recDate ||
      "";
    const periodYm =
      String(periodRow?.periodYm || periodRow?.period_ym || "").trim() ||
      toAssignmentMonthKey(slotDate) ||
      projectYmOffset(job.startDate || parentRow?.startDate, pIdx * intervalMonths);
    const periodLabel =
      getRetainerRowMonthLabel(r, pIdx, job) || formatYmLabel(periodYm) || `Month ${pIdx + 1}`;
    const { changeYear, changeMonth } = parseYmParts(periodYm);

    if (itemType === "invoice") {
      const slots = Array.isArray(r.invoiceSlots) ? r.invoiceSlots : [];
      let existingCommittedAmount = 0;
      let hasReal = false;
      let hasAutoPh = false;
      let hasOpenSlot = false;
      let slotForecastFee = 0;

      for (const sl of slots) {
        if (!sl) continue;
        const ref = String(sl.ref || "").trim();
        const amt = parseMoneyVal(sl.amount, thousandsSeparator);
        const rech = parseMoneyVal(sl.ofWhichRechgd, thousandsSeparator);
        const isAuto = isAutoPhId(ref);
        const isEmpty = !ref && Math.abs(amt) < 0.005;
        const isReal = isRealInvoiceSlot(sl);
        if (isAuto) hasAutoPh = true;
        if (isAuto || isEmpty) hasOpenSlot = true;
        if (isReal) hasReal = true;
        if (!isReal && !isAuto && Math.abs(amt) > 0.005) {
          const absRech = Math.min(Math.abs(amt), Math.abs(rech));
          slotForecastFee += amt < 0 ? Math.min(0, amt + absRech) : Math.max(0, amt - Math.max(0, rech));
        }
        if (
          isReal &&
          !matchesExcludedSlot(r.rowNum, sl, targetRowNum, targetSlotNum, replacePlaceholderSlot, incomingRefs, "invoice", {
            rowOffset,
            retainerPeriodId: periodRow?.id || periodRow?.retainerPeriodId || null,
          })
        ) {
          const absRech = Math.min(Math.abs(amt), Math.abs(rech));
          existingCommittedAmount += amt < 0 ? Math.min(0, amt + absRech) : Math.max(0, amt - Math.max(0, rech));
        }
      }
      if (slots.length < 3) hasOpenSlot = true;
      existingCommittedAmount = ROUND2(existingCommittedAmount);

      const revTarget = resolveFixedRetainerPeriodTargetRevenue({
        baseMonthlyRevenue: baseMonthlyAmount,
        rowInterval: intervalMonths,
        period: periodRow,
        jobExtraFields,
        periodIndex: pIdx,
        rowOffset,
        periodYm,
      });
      const expectedPeriodAmount =
        !revTarget.isOverridden && !hasReal && slotForecastFee > 0.005 && Math.abs(slotForecastFee - revTarget.targetRevenue) > 0.01
          ? ROUND2(slotForecastFee)
          : ROUND2(revTarget.targetRevenue);

      return {
        periodIndex: pIdx,
        rowOffset,
        rowNum: r.rowNum,
        periodYm,
        changeYear,
        changeMonth,
        periodLabel,
        retainerPeriodId: periodRow?.id || periodRow?.retainerPeriodId || null,
        intervalMonths,
        baseMonthlyAmount,
        expectedPeriodAmount,
        existingCommittedAmount,
        hasReal,
        hasAutoPh,
        hasOpenSlot,
        isOverridden: Boolean(revTarget.isOverridden),
      };
    }

    // directCost
    const expSlots = Array.isArray(r.expenseSlots) ? r.expenseSlots : [];
    const invSlots = Array.isArray(r.invoiceSlots) ? r.invoiceSlots : [];
    let existingCommittedAmount = 0;
    let hasReal = false;
    let hasAutoPh = false;
    let hasOpenSlot = false;

    for (const sl of expSlots) {
      if (!sl) continue;
      const id = String(sl.transactionId || sl.appId || "").trim();
      const desc = String(sl.description ?? sl.desc ?? "").trim();
      const amt = parseMoneyVal(sl.amount, thousandsSeparator);
      const isAuto = isAutoPhId(id) || (!id && /^placeholder/i.test(desc));
      const isEmpty = !id && !desc && Math.abs(amt) < 0.005;
      const isReal = isRealExpenseSlot(sl);
      if (isAuto) hasAutoPh = true;
      if (isAuto || isEmpty) hasOpenSlot = true;
      if (isReal) {
        hasReal = true;
        if (!matchesExcludedSlot(r.rowNum, sl, targetRowNum, targetSlotNum, replacePlaceholderSlot, incomingRefs, "directCost")) {
          existingCommittedAmount += amt;
        }
      }
    }
    if (expSlots.length < 3) hasOpenSlot = true;
    existingCommittedAmount = ROUND2(existingCommittedAmount);

    const hasActivePeriodInvoice =
      rowOffset === 0 ||
      invSlots.some((sl) => isRealInvoiceSlot(sl) || Math.abs(parseMoneyVal(sl?.amount, thousandsSeparator)) > 0.005);

    const dcTarget = resolveFixedRetainerPeriodTargetDirectCosts({
      baseMonthlyDirectCosts: baseMonthlyAmount,
      rowInterval: intervalMonths,
      hasActivePeriodInvoice,
      period: periodRow,
      jobExtraFields,
      periodIndex: pIdx,
      rowOffset,
      periodYm,
    });

    return {
      periodIndex: pIdx,
      rowOffset,
      rowNum: r.rowNum,
      periodYm,
      changeYear,
      changeMonth,
      periodLabel,
      retainerPeriodId: periodRow?.id || periodRow?.retainerPeriodId || null,
      intervalMonths,
      baseMonthlyAmount,
      expectedPeriodAmount: ROUND2(dcTarget.targetDirectCosts),
      existingCommittedAmount,
      hasReal,
      hasAutoPh,
      hasOpenSlot,
      isOverridden: Boolean(dcTarget.isOverridden),
    };
  });

  if (periods.length === 0) return null;

  const uniqueYms = Array.from(
    new Set(
      (Array.isArray(itemMonthKeys) ? itemMonthKeys : [])
        .map((k) => String(k || "").trim().slice(0, 7))
        .filter((k) => /^\d{4}-\d{2}$/.test(k))
    )
  );

  let matched = null;

  // 1. Explicit replacePlaceholderSlot
  if (replacePlaceholderSlot && typeof replacePlaceholderSlot === "object") {
    const repOff = replacePlaceholderSlot.rowOffset;
    if (repOff !== undefined && repOff !== null && Number.isFinite(Number(repOff))) {
      matched = periods.find((p) => p.rowOffset === Number(repOff)) || null;
    }
    if (!matched) {
      const repPeriodId = replacePlaceholderSlot.retainerPeriodId;
      if (repPeriodId) {
        matched = periods.find((p) => p.retainerPeriodId && String(p.retainerPeriodId) === String(repPeriodId)) || null;
      }
    }
    if (!matched) {
      const repRow = Number(replacePlaceholderSlot.rowNumber || replacePlaceholderSlot.rowNum || 0);
      if (repRow > 0) {
        matched = periods.find((p) => Number(p.rowNum) === repRow) || null;
      }
    }
  }

  // 2. Explicit targetRowNum
  if (!matched && targetRowNum != null && Number(targetRowNum) > 0) {
    matched = periods.find((p) => Number(p.rowNum) === Number(targetRowNum)) || null;
  }

  // 3. Explicit monthLabelHint
  if (!matched && monthLabelHint) {
    const hintKey = normalizeMonthLabelKey(monthLabelHint);
    if (hintKey) {
      matched = periods.find((p) => normalizeMonthLabelKey(p.periodLabel) === hintKey) || null;
    }
  }

  // 4. Item month keys
  if (!matched && uniqueYms.length > 1) {
    return { isFixedRetainer: true, spansMultiplePeriods: true, totalPeriods: periods.length };
  }
  if (!matched && uniqueYms.length === 1) {
    matched = periods.find((p) => p.periodYm === uniqueYms[0]) || null;
  }

  // 5. Fallback: first open/placeholder period, then last period
  if (!matched) {
    matched =
      periods.find((p) => p.hasAutoPh) ||
      periods.find((p) => !p.hasReal) ||
      periods.find((p) => p.hasOpenSlot) ||
      periods[periods.length - 1];
  }

  return {
    isFixedRetainer: true,
    spansMultiplePeriods: false,
    periodIndex: matched.periodIndex,
    rowOffset: matched.rowOffset,
    rowNum: matched.rowNum,
    periodYm: matched.periodYm,
    changeYear: matched.changeYear,
    changeMonth: matched.changeMonth,
    periodLabel: matched.periodLabel,
    retainerPeriodId: matched.retainerPeriodId,
    intervalMonths: matched.intervalMonths,
    baseMonthlyAmount: matched.baseMonthlyAmount,
    expectedPeriodAmount: matched.expectedPeriodAmount,
    existingCommittedAmount: matched.existingCommittedAmount,
    hasReal: Boolean(matched.hasReal),
    isOverridden: Boolean(matched.isOverridden),
    totalPeriods: periods.length,
  };
}

export function evaluateRetainerDirectCostPlacementPrompt({
  job = undefined,
  incomingNetAmount = undefined,
  targetRowNum = null,
  targetSlotNum = null,
  replacePlaceholderSlot = null,
  itemMonthKeys = [],
  monthLabelHint = "",
  thousandsSeparator = ",",
  incomingRefs = [],
} = {}) {
  const netAmt = ROUND2(parseMoneyVal(incomingNetAmount, thousandsSeparator));
  if (!job || job.isJobCosting || !(netAmt > 0.005)) {
    return { shouldPrompt: false };
  }

  // Case A: Variable Retainer single month job
  if (isConfirmedVariableRetainerMonthJob(job)) {
    const parentRow = job.rows?.[0] || job;
    const periodLabel =
      monthLabelHint ||
      getRetainerRowMonthLabel(parentRow, 0, job) ||
      formatYmLabel(toAssignmentMonthKey(parentRow?.startDate || job.startDate)) ||
      "this month";
    const currentBudget = ROUND2(
      Number.isFinite(Number(job.dcNum))
        ? Number(job.dcNum)
        : parseMoneyVal(parentRow?.directCosts ?? job.directCosts, thousandsSeparator)
    );
    const allRows = normalizeJobRows(job);
    let committedSoFar = 0;
    for (const r of allRows) {
      for (const sl of r.expenseSlots || []) {
        if (!sl) continue;
        if (matchesExcludedSlot(r.rowNum, sl, targetRowNum, targetSlotNum, replacePlaceholderSlot, incomingRefs, "directCost")) {
          continue;
        }
        if (isRealExpenseSlot(sl)) {
          committedSoFar += parseMoneyVal(sl.amount, thousandsSeparator);
        }
      }
    }
    committedSoFar = ROUND2(committedSoFar);
    const projectedTotal = ROUND2(committedSoFar + netAmt);
    const delta = ROUND2(projectedTotal - currentBudget);
    const isOverrun = currentBudget >= 0 && delta > 0.01;
    const isUnderrun = currentBudget > 0.01 && delta < -0.01;
    if (!isOverrun && !isUnderrun) {
      return { shouldPrompt: false };
    }
    return {
      shouldPrompt: true,
      retainerKind: "variable",
      isOverrun,
      isUnderrun,
      periodLabel,
      currentBudget,
      committedSoFar,
      projectedTotal,
      deltaAmount: ROUND2(Math.abs(delta)),
      remainingPlaceholderIfKept: Math.max(0, ROUND2(currentBudget - projectedTotal)),
    };
  }

  // Case B: Confirmed Fixed Retainer job
  if (isConfirmedFixedRetainerJob(job)) {
    const period = resolveFixedRetainerPlacementPeriod({
      job,
      itemType: "directCost",
      targetRowNum,
      targetSlotNum,
      replacePlaceholderSlot,
      itemMonthKeys,
      monthLabelHint,
      thousandsSeparator,
      incomingRefs,
    });
    if (!period || period.spansMultiplePeriods) {
      return { shouldPrompt: false };
    }
    const currentBudget = period.expectedPeriodAmount;
    const committedSoFar = period.existingCommittedAmount;
    const projectedTotal = ROUND2(committedSoFar + netAmt);
    const delta = ROUND2(projectedTotal - currentBudget);
    const isOverrun = currentBudget >= 0 && delta > 0.01;
    const isUnderrun = currentBudget > 0.01 && delta < -0.01;
    if (!isOverrun && !isUnderrun) {
      return {
        shouldPrompt: false,
        retainerKind: "fixed",
        periodIndex: period.periodIndex,
        rowOffset: period.rowOffset,
        rowNum: period.rowNum || null,
        periodYm: period.periodYm || "",
        retainerPeriodId: period.retainerPeriodId || null,
      };
    }
    return {
      shouldPrompt: true,
      retainerKind: "fixed",
      isOverrun,
      isUnderrun,
      periodLabel: period.periodLabel,
      periodIndex: period.periodIndex,
      rowOffset: period.rowOffset,
      rowNum: period.rowNum,
      periodYm: period.periodYm,
      retainerPeriodId: period.retainerPeriodId,
      baseMonthlyBudget: period.baseMonthlyAmount,
      currentBudget,
      committedSoFar,
      projectedTotal,
      deltaAmount: ROUND2(Math.abs(delta)),
      remainingPlaceholderIfKept: Math.max(0, ROUND2(currentBudget - projectedTotal)),
    };
  }

  return { shouldPrompt: false };
}
