import {
  isPlaceholderInvoice,
  isPlaceholderExpense,
  isDraftInvoice,
  isDraftExpense,
  getRetainerRowMonthLabel,
  parseSheetDate,
  parseVariableRetainerTag,
  isNoEndDateSentinel,
} from "./helpers.js";

export const toAssignmentMonthKey = (val) => {
  if (!val) return "";
  const d = val instanceof Date ? val : parseSheetDate(val) || new Date(val);
  if (!d || isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
};

export const formatAssignmentMonthYear = (val) => {
  if (!val) return "";
  const d = val instanceof Date ? val : parseSheetDate(val) || new Date(val);
  if (!d || isNaN(d.getTime())) return "";
  const names = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${names[d.getMonth()]} ${d.getFullYear()}`;
};

export const groupAssignmentJobsForDisplay = (jobs = []) => {
  const output = [];
  const seriesSlotIdxByKey = Object.create(null);

  for (const job of jobs || []) {
    if (!job) continue;
    const parentRow = job.rows?.[0] || {};
    const tag =
      job.varRetainerMeta ||
      parentRow.varRetainerMeta ||
      parseVariableRetainerTag(parentRow.splitStr ?? job.splitStr ?? "");
    const isVar = Boolean(
      job.isVariableRetainer ||
      parentRow.isVariableRetainer ||
      (String(parentRow.projectRetainer || "").toLowerCase().includes("retainer") && tag)
    );
    if (!isVar) {
      output.push(job);
      continue;
    }

    const client = String(job.client || parentRow.client || "").trim();
    const seriesName =
      tag?.seriesName ||
      String(job.jobName || parentRow.jobName || "").replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim();
    const cKey = client.toLowerCase();
    const sKey = seriesName.toLowerCase();
    if (!cKey || !sKey || cKey === "__proto__" || sKey === "__proto__") {
      output.push(job);
      continue;
    }

    const seriesKey = `varseries|||${cKey}|||${sKey}`;
    if (!Object.prototype.hasOwnProperty.call(seriesSlotIdxByKey, seriesKey)) {
      seriesSlotIdxByKey[seriesKey] = output.length;
      output.push({
        isVariableRetainerSeries: true,
        seriesKey,
        client,
        seriesName,
        projectCode: job.projectCode || parentRow.projectCode || "",
        varRetainerMeta: tag || null,
        varSeriesMonths: [job],
      });
    } else {
      output[seriesSlotIdxByKey[seriesKey]].varSeriesMonths.push(job);
    }
  }

  return output.map((entry) => {
    if (!entry.isVariableRetainerSeries) return entry;
    const months = [...entry.varSeriesMonths].sort((a, b) => {
      const da = parseSheetDate(a.rows?.[0]?.startDate || a.startDate);
      const db = parseSheetDate(b.rows?.[0]?.startDate || b.startDate);
      const ta = da ? da.getTime() : 0;
      const tb = db ? db.getTime() : 0;
      if (ta !== tb) return ta - tb;
      return (a.rows?.[0]?.rowNum || a.rowNum || 0) - (b.rows?.[0]?.rowNum || b.rowNum || 0);
    });
    if (months.length === 1) {
      return months[0];
    }
    const first = months[0];
    const last = months[months.length - 1];
    const meta = last.varRetainerMeta || entry.varRetainerMeta || {};
    const endDate = meta.noEndDate ? "Ongoing" : (meta.endDate || last.rows?.[0]?.endDate || "");
    return {
      ...entry,
      jobName: entry.seriesName,
      startDate: first.rows?.[0]?.startDate || first.startDate || "",
      endDate: isNoEndDateSentinel(endDate) ? "Ongoing" : endDate,
      baseRev: meta.baseRev ?? parseFloat(String(first.rows?.[0]?.revenue || "0").replace(/[£$€,\s]/g, "")) ?? 0,
      baseDC: meta.baseDC ?? parseFloat(String(first.rows?.[0]?.directCosts || "0").replace(/[£$€,\s]/g, "")) ?? 0,
      varSeriesMonths: months,
    };
  });
};

export const getVisibleVarSeriesMonths = (
  seriesMonths = [],
  { showAllFuture = false, searchTerm = "", matchingMonthKeys = null, futureLimit = 6 } = {}
) => {
  const now = new Date();
  const endOfCurrentMonthMs = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999).getTime();
  const hasSearch = Boolean(String(searchTerm || "").trim());

  let futureShown = 0;
  let hiddenFutureCount = 0;
  const visibleMonths = [];

  for (const m of seriesMonths) {
    const startStr = m?.rows?.[0]?.startDate || m?.startDate || "";
    const d = parseSheetDate(startStr);
    const mKey = d ? toAssignmentMonthKey(d) : "";
    const isFuture = Boolean(d && d.getTime() > endOfCurrentMonthMs);
    const isMatch = Boolean(mKey && matchingMonthKeys && matchingMonthKeys.has(mKey));

    if (!isFuture || showAllFuture || hasSearch || isMatch) {
      visibleMonths.push(m);
    } else if (futureShown < futureLimit) {
      visibleMonths.push(m);
      futureShown++;
    } else {
      hiddenFutureCount++;
    }
  }

  return { visibleMonths, hiddenFutureCount };
};

export const getJobInvoiceItems = (job, isRetainer) => {
  if (!job || !job.rows || job.rows.length === 0) return [];
  const items = [];

  if (isRetainer) {
    job.rows.forEach((r, rIdx) => {
      const monthLabel = getRetainerRowMonthLabel(r, rIdx, job);
      const slots = r.invoiceSlots || [];

      slots.forEach((s) => {
        const hasRef = Boolean(s.ref && String(s.ref).trim() !== "");
        const hasAmt = Boolean(s.amount && Math.abs(parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) || 0) > 0);
        const hasData = hasRef || hasAmt;
        if (hasData) {
          const isPartPaid = String(s.status || "").toLowerCase().includes("part");
          const isPlace = isPlaceholderInvoice(s.ref, s.status);
          const extraRef = hasRef
            ? `#${String(s.ref).trim()}`
            : (isPlace ? "Placeholder" : (isPartPaid ? "Part payment" : monthLabel));
          items.push({
            ...s,
            id: s.invoiceUuid || `ret_inv_${r.rowNum ?? `idx${rIdx}`}_${s.slotNum}`,
            rowNum: r.rowNum,
            slotNum: s.slotNum,
            ref: s.ref || "",
            amount: s.amount || "",
            status: s.status || "",
            sentDate: s.sentDate || "",
            slot: s,
            row: r,
            label: extraRef,
            subLabel: s.sentDate ? `${s.sentDate}` : "",
          });
        }
      });
    });
  } else {
    job.rows.forEach((r, rIdx) => {
      const slots = r.invoiceSlots || [];
      slots.forEach((s) => {
        const hasRef = Boolean(s.ref && String(s.ref).trim() !== "");
        const hasAmt = Boolean(s.amount && Math.abs(parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) || 0) > 0);
        const hasData = hasRef || hasAmt;
        if (hasData) {
          const isPlace = isPlaceholderInvoice(s.ref, s.status);
          const refStr = hasRef
            ? `#${String(s.ref).trim()}`
            : (isPlace ? "Placeholder" : "Invoice");
          items.push({
            ...s,
            id: s.invoiceUuid || `proj_inv_${r.rowNum ?? `idx${rIdx}`}_${s.slotNum}`,
            rowNum: r.rowNum,
            slotNum: s.slotNum,
            ref: s.ref || "",
            amount: s.amount || "",
            status: s.status || "",
            sentDate: s.sentDate || "",
            slot: s,
            row: r,
            label: refStr,
            subLabel: "",
          });
        }
      });
    });
  }

  return items;
};

export const getJobExpenseItems = (job, isRetainer) => {
  if (!job || !job.rows || job.rows.length === 0) return [];
  const items = [];

  if (isRetainer) {
    job.rows.forEach((r, rIdx) => {
      const monthLabel = getRetainerRowMonthLabel(r, rIdx, job);
      const slots = r.expenseSlots || [];

      slots.forEach((s) => {
        const hasDesc = Boolean(s.description && String(s.description).trim() !== "");
        const hasAmt = Boolean(s.amount && Math.abs(parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) || 0) > 0);
        const hasTx = Boolean(s.transactionId && String(s.transactionId).trim() !== "");
        const hasData = hasDesc || hasAmt || hasTx;
        if (hasData) {
          const isPlace = isPlaceholderExpense(s);
          const expLabel = hasDesc
            ? String(s.description).trim()
            : (hasTx
              ? `#${String(s.transactionId).trim()}`
              : (isPlace ? "Placeholder" : `${monthLabel} direct cost`));
          items.push({
            ...s,
            id: s.expenseUuid || `ret_exp_${r.rowNum ?? `idx${rIdx}`}_${s.slotNum}`,
            rowNum: r.rowNum,
            slotNum: s.slotNum,
            description: s.description || "",
            amount: s.amount || "",
            status: s.status || "",
            date: s.date || "",
            transactionId: s.transactionId || "",
            slot: s,
            row: r,
            label: expLabel,
            subLabel: "",
          });
        }
      });
    });
  } else {
    job.rows.forEach((r, rIdx) => {
      const slots = r.expenseSlots || [];
      slots.forEach((s) => {
        const hasDesc = Boolean(s.description && String(s.description).trim() !== "");
        const hasAmt = Boolean(s.amount && Math.abs(parseFloat(String(s.amount).replace(/[£$€,\s]/g, "")) || 0) > 0);
        const hasTx = Boolean(s.transactionId && String(s.transactionId).trim() !== "");
        const hasData = hasDesc || hasAmt || hasTx;
        if (hasData) {
          const isPlace = isPlaceholderExpense(s);
          const expLabel = hasDesc
            ? String(s.description).trim()
            : (hasTx
              ? `#${String(s.transactionId).trim()}`
              : (isPlace ? "Placeholder" : "Direct cost"));
          items.push({
            ...s,
            id: s.expenseUuid || `proj_exp_${r.rowNum ?? `idx${rIdx}`}_${s.slotNum}`,
            rowNum: r.rowNum,
            slotNum: s.slotNum,
            description: s.description || "",
            amount: s.amount || "",
            status: s.status || "",
            date: s.date || "",
            transactionId: s.transactionId || "",
            slot: s,
            row: r,
            label: expLabel,
            subLabel: "",
          });
        }
      });
    });
  }

  return items;
};

/**
 * Builds a complete JobDetailModal target payload by combining job/row metadata
 * with the active Pulse tenant client context (`clientId`, `clientName`, CRM/accounting flags).
 */
export const buildJobDetailModalTarget = (job, tenantClient = null, options = {}) => {
  if (!job || typeof job !== "object") return null;
  const parentRow = Array.isArray(job.rows) && job.rows[0] ? job.rows[0] : {};
  const endClientName =
    job.endClientName ||
    (typeof job.client === "string" ? job.client : "") ||
    (typeof parentRow.client === "string" ? parentRow.client : "");
  const jobName = job.jobName || parentRow.jobName || "";
  const rawCode = String(job.projectCode ?? parentRow.projectCode ?? "").trim();
  const projectCode = ["-", "n/a", "none"].includes(rawCode.toLowerCase()) ? "" : rawCode;
  const jobUuid = job.jobUuid || parentRow.jobUuid || null;
  const retainerSeriesId = job.retainerSeriesId || parentRow.retainerSeriesId || null;
  const rowNum = job.rowNum ?? job.parentRowNum ?? parentRow.rowNum ?? null;
  const tabName = options.tabName || job.tabName || parentRow.tabName || "Confirmed";
  const tenantObj =
    job.client && typeof job.client === "object"
      ? job.client
      : tenantClient && typeof tenantClient === "object"
        ? tenantClient
        : null;
  const clientId = job.clientId || tenantObj?.clientId || tenantClient?.clientId || "";
  const clientName =
    job.clientName ||
    tenantObj?.clientName ||
    tenantObj?.name ||
    tenantClient?.clientName ||
    tenantClient?.name ||
    "";
  const crmTool =
    job.crmTool !== undefined
      ? job.crmTool
      : options.crmTool !== undefined
        ? options.crmTool
        : tenantClient?.crmTool;
  const crmDrives =
    job.crmDrives !== undefined
      ? job.crmDrives
      : options.crmDrives !== undefined
        ? options.crmDrives
        : tenantClient?.crmDrives;
  const hasAccountingIntegration =
    job.hasAccountingIntegration !== undefined
      ? job.hasAccountingIntegration
      : options.hasAccountingIntegration !== undefined
        ? options.hasAccountingIntegration
        : tenantClient?.hasAccountingIntegration;
  const splitEnabled =
    job.splitEnabled !== undefined
      ? job.splitEnabled
      : options.splitEnabled !== undefined
        ? options.splitEnabled
        : tenantClient?.splitEnabled;

  return {
    client: endClientName,
    endClientName,
    jobName,
    projectCode,
    jobUuid,
    ...(retainerSeriesId ? { retainerSeriesId } : {}),
    rowNum,
    tabName,
    ...(clientId ? { clientId } : {}),
    ...(clientName ? { clientName } : {}),
    ...(crmTool !== undefined ? { crmTool } : {}),
    ...(crmDrives !== undefined ? { crmDrives } : {}),
    ...(hasAccountingIntegration !== undefined ? { hasAccountingIntegration } : {}),
    ...(splitEnabled !== undefined ? { splitEnabled } : {}),
  };
};

export function computeMatchInvoicedRevenueTarget({
  isConfirmed = false,
  isRetainer = false,
  isVariableRetainer = false,
  revenue = 0,
  rechargedExpenses = 0,
  realInvoiced = 0,
  leftToInvoice = 0,
  persistedLeftToInvoice = 0,
  isRevenueBlank = false,
  isDisabled = false,
} = {}) {
  if (!isConfirmed || isRetainer || isVariableRetainer || isDisabled) return null;
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const revNum = round2(revenue);
  const rechNum = Math.max(0, round2(rechargedExpenses));
  const invoicedNum = round2(realInvoiced);
  const liveLeft = round2(leftToInvoice);
  const baseLeft = round2(persistedLeftToInvoice);
  const effectiveLeft = Math.max(liveLeft, baseLeft);

  if (effectiveLeft <= 0.005 || invoicedNum <= 0.005) return null;

  const targetRevenue = Math.max(0, round2(invoicedNum - rechNum));
  if (!isRevenueBlank && Math.abs(targetRevenue - revNum) <= 0.005) return null;

  return {
    targetRevenue,
    realInvoiced: invoicedNum,
    rechargedExpenses: rechNum,
    leftToInvoice: liveLeft > 0.005 ? liveLeft : effectiveLeft,
    reducedBy: round2(revNum - targetRevenue),
  };
}

/**
 * Sums non-placeholder, non-draft expense amounts attached to a job.
 */
export function sumRealReceivedJobExpenses(expenses = []) {
  if (!Array.isArray(expenses) || expenses.length === 0) return 0;
  let total = 0;
  for (const exp of expenses) {
    if (!exp || typeof exp !== "object") continue;
    if (exp.is_placeholder === true) continue;
    const appId = exp.external_app_id ?? exp.transactionId ?? exp.appId ?? "";
    const desc = exp.description ?? exp.desc ?? "";
    const status = exp.status ?? "";
    if (isPlaceholderExpense(appId, desc, status) || isDraftExpense(exp, status)) continue;
    const rawAmt = exp.amount;
    const num =
      typeof rawAmt === "number"
        ? rawAmt
        : parseFloat(String(rawAmt ?? 0).replace(/[£$€,\s]/g, ""));
    if (Number.isFinite(num)) total += num;
  }
  return Math.max(0, Math.round(total * 100) / 100);
}

/**
 * Computes Job Costing contractor costs (Col K) from attached bills less external costs (Col Q) and legacy Col U fee.
 */
export function computeJobCostingContractorFromBills({
  realAttachedBills = 0,
  externalCosts = 0,
  legacyPropSuccFeeAmt = 0,
} = {}) {
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const billsNum = round2(realAttachedBills);
  const extNum = Math.max(0, round2(externalCosts));
  const legacyNum = Math.max(0, round2(legacyPropSuccFeeAmt));
  return Math.max(0, round2(billsNum - extNum - legacyNum));
}

/**
 * Computes the one-click Standard-mode direct costs target matching currently attached real bills.
 */
export function computeMatchBilledDirectCostsTarget({
  isConfirmed = false,
  isRetainer = false,
  isVariableRetainer = false,
  isJobCostingStyle = false,
  directCosts = 0,
  realAttachedBills = 0,
  isDirectCostsBlank = false,
  isDisabled = false,
} = {}) {
  if (!isConfirmed || isRetainer || isVariableRetainer || isJobCostingStyle || isDisabled) return null;
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const realBilled = round2(realAttachedBills);
  if (realBilled <= 0.005) return null;

  const currentCost = round2(directCosts);
  const targetDirectCosts = Math.max(0, realBilled);
  if (!isDirectCostsBlank && Math.abs(targetDirectCosts - currentCost) <= 0.005) return null;

  return {
    targetDirectCosts,
    realAttachedBills: realBilled,
    delta: round2(targetDirectCosts - currentCost),
  };
}

/**
 * Computes the Job Costing contractor costs target matching currently attached real bills minus external costs.
 */
export function computeMatchBilledContractorCostsTarget({
  isConfirmed = false,
  isRetainer = false,
  isVariableRetainer = false,
  isJobCostingStyle = false,
  contractorCosts = 0,
  externalCosts = 0,
  legacyPropSuccFeeAmt = 0,
  realAttachedBills = 0,
  isContractorCostsBlank = false,
  isDisabled = false,
} = {}) {
  if (!isConfirmed || isRetainer || isVariableRetainer || !isJobCostingStyle || isDisabled) return null;
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const realBilled = round2(realAttachedBills);
  if (realBilled <= 0.005) return null;

  const currentContractor = round2(contractorCosts);
  const extNum = Math.max(0, round2(externalCosts));
  const legacyNum = Math.max(0, round2(legacyPropSuccFeeAmt));
  const targetContractorCosts = computeJobCostingContractorFromBills({
    realAttachedBills: realBilled,
    externalCosts: extNum,
    legacyPropSuccFeeAmt: legacyNum,
  });
  if (!isContractorCostsBlank && Math.abs(targetContractorCosts - currentContractor) <= 0.005) return null;

  return {
    targetContractorCosts,
    realAttachedBills: realBilled,
    externalCosts: extNum,
    legacyPropSuccFeeAmt: legacyNum,
    delta: round2(targetContractorCosts - currentContractor),
  };
}

/**
 * Normalizes an invoice reference for case-insensitive matching without leading "#".
 */
export function normalizeInvoiceRefKeyForMatch(val) {
  return String(val || "").replace(/^#/, "").trim().toLowerCase();
}

/**
 * Resolves the safest placement target slot on a JobMatchCard without ever selecting
 * an occupied real invoice or expense slot as an overwrite target.
 */
export function resolveJobMatchCardPlacementTarget({
  job = undefined,
  mode = "invoice",
  isRetainer = false,
  currentItems = [],
  unplacedItems = [],
} = {}) {
  const parseMoneyLocal = (v) => {
    const n = parseFloat(String(v ?? "").replace(/[£$€,\s]/g, ""));
    return Number.isFinite(n) ? n : 0;
  };
  const isRealOccupiedSlot = (s) => {
    if (!s || typeof s !== "object") return false;
    if (mode === "invoice") {
      const ref = String(s.ref || "").trim();
      return Boolean(ref && !isPlaceholderInvoice(ref, s.status));
    }
    const tx = String(s.transactionId || s.appId || "").trim();
    return Boolean(tx && !isPlaceholderExpense(s));
  };
  const isEmptySlot = (s) => {
    if (!s || typeof s !== "object") return true;
    if (mode === "invoice") {
      return !String(s.ref || "").trim() && Math.abs(parseMoneyLocal(s.amount)) < 0.005;
    }
    return (
      !String(s.transactionId || s.appId || "").trim() &&
      !String(s.description || s.desc || "").trim() &&
      Math.abs(parseMoneyLocal(s.amount)) < 0.005
    );
  };

  const rows = Array.isArray(job?.rows) ? job.rows : [];
  const parentRow = rows.find((r) => r?.isParent) || rows[0] || job || null;
  const isMultiRowFixedRetainer = Boolean(
    isRetainer &&
      !job?.isVariableRetainer &&
      !parentRow?.isVariableRetainer &&
      rows.length > 1
  );
  const candidateRows = isMultiRowFixedRetainer && rows.slice(1).length > 0 ? rows.slice(1) : rows;
  const slotsProp = mode === "invoice" ? "invoiceSlots" : "expenseSlots";
  const defaultRetainerLabel = mode === "invoice" ? "retainer" : "direct cost";

  // Priority 1: Highlighted non-real slot
  const highlightedUnplaced = (Array.isArray(unplacedItems) ? unplacedItems : []).find((it) => it?.slot?.highlighted);
  if (highlightedUnplaced) {
    return { ...highlightedUnplaced, createNewRow: false };
  }

  for (const r of candidateRows) {
    const slotsArr = Array.isArray(r?.[slotsProp]) ? r[slotsProp] : [];
    for (const s of slotsArr) {
      if (s?.highlighted && !isRealOccupiedSlot(s)) {
        const sNum = Number(s.slotNum) || 1;
        const label = isMultiRowFixedRetainer
          ? getRetainerRowMonthLabel(r, 0, job) || defaultRetainerLabel
          : mode === "invoice"
            ? `Invoice ${sNum}`
            : `Direct cost ${sNum}`;
        return {
          rowNum: r.rowNum,
          slotNum: sNum,
          slot: isEmptySlot(s) ? null : s,
          row: r,
          createNewRow: false,
          label,
        };
      }
    }
  }

  if (isMultiRowFixedRetainer) {
    const highlightedCurrent = (Array.isArray(currentItems) ? currentItems : []).find((it) => it?.slot?.highlighted);
    if (highlightedCurrent?.row) {
      return {
        rowNum: highlightedCurrent.row.rowNum,
        slotNum: null,
        slot: null,
        row: highlightedCurrent.row,
        createNewRow: false,
        label: getRetainerRowMonthLabel(highlightedCurrent.row, 0, job) || defaultRetainerLabel,
      };
    }
  }

  // Priority 2: First unplaced / placeholder item
  if (Array.isArray(unplacedItems) && unplacedItems[0]) {
    return { ...unplacedItems[0], createNewRow: false };
  }

  // Priority 3: First genuinely empty slot across candidateRows
  if (isMultiRowFixedRetainer) {
    for (const r of candidateRows) {
      const slotsArr = Array.isArray(r?.[slotsProp]) ? r[slotsProp] : [];
      const slot1 = slotsArr.find((s) => Number(s?.slotNum) === 1);
      if (!slot1 || isEmptySlot(slot1)) {
        return {
          rowNum: r.rowNum,
          slotNum: 1,
          slot: null,
          row: r,
          createNewRow: false,
          label: getRetainerRowMonthLabel(r, 0, job) || defaultRetainerLabel,
        };
      }
    }
  } else {
    for (const r of candidateRows) {
      const slotsArr = Array.isArray(r?.[slotsProp]) ? r[slotsProp] : [];
      for (const n of [1, 2, 3]) {
        const existing = slotsArr.find((s) => Number(s?.slotNum) === n);
        if (!existing || isEmptySlot(existing)) {
          return {
            rowNum: r.rowNum,
            slotNum: n,
            slot: null,
            row: r,
            createNewRow: false,
            label: mode === "invoice" ? `Invoice ${n}` : `Direct cost ${n}`,
          };
        }
      }
    }
  }

  // Priority 4: Overflow — all existing slots are occupied by real items
  if (isMultiRowFixedRetainer) {
    return {
      rowNum: parentRow?.rowNum || null,
      slotNum: null,
      slot: null,
      row: null,
      createNewRow: false,
      label: defaultRetainerLabel,
    };
  }

  if (rows.length > 0) {
    const lastRow = rows[rows.length - 1];
    return {
      rowNum: lastRow?.rowNum || parentRow?.rowNum || null,
      slotNum: 1,
      slot: null,
      row: lastRow,
      createNewRow: true,
      label: mode === "invoice" ? "New invoice entry" : "New direct cost",
    };
  }

  if (job?.rowNum) {
    return {
      rowNum: job.rowNum,
      slotNum: 1,
      slot: null,
      row: null,
      createNewRow: false,
      label: mode === "invoice" ? "Invoice 1" : "Direct cost 1",
    };
  }

  return null;
}

/**
 * Determines whether an existing invoice slot should be excluded from currentRealInvoiced
 * when projecting post-placement totals. Never excludes a confirmed real invoice with a
 * different invoice number, because the backend will preserve it and use a free slot.
 */
export function shouldExcludeInvoiceSlotFromProjectedTotal({
  slot = undefined,
  rowNum = undefined,
  targetRowNum = undefined,
  targetSlotNum = undefined,
  createNewRow = false,
  isMulti = false,
  isReplacingManualChosenSlot = false,
  targetSlotObj = null,
  incomingInvoiceNos = [],
  rowOffset = undefined,
  retainerPeriodId = undefined,
  targetRowOffset = undefined,
  targetRetainerPeriodId = undefined,
  targetInvoiceUuid = undefined,
} = {}) {
  if (!slot || createNewRow) return false;
  if (isMulti && !isReplacingManualChosenSlot) return false;
  const effTargetUuid = targetInvoiceUuid || targetSlotObj?.invoiceUuid || null;
  const slotUuid = slot?.invoiceUuid || null;
  const uuidMatches = Boolean(effTargetUuid && slotUuid && String(effTargetUuid) === String(slotUuid));
  const effTargetPeriodId = targetRetainerPeriodId || targetSlotObj?.retainerPeriodId || null;
  const periodIdMatches = Boolean(
    !uuidMatches &&
    effTargetPeriodId &&
    retainerPeriodId &&
    String(effTargetPeriodId) === String(retainerPeriodId) &&
    targetSlotNum != null &&
    Number(slot.slotNum) === Number(targetSlotNum)
  );
  const effTargetRowOffset =
    targetRowOffset !== undefined ? targetRowOffset : targetSlotObj?.rowOffset;
  const rowOffsetMatches = Boolean(
    !uuidMatches &&
    !periodIdMatches &&
    effTargetRowOffset !== undefined &&
    effTargetRowOffset !== null &&
    rowOffset !== undefined &&
    rowOffset !== null &&
    Number(rowOffset) === Number(effTargetRowOffset) &&
    targetSlotNum != null &&
    Number(slot.slotNum) === Number(targetSlotNum)
  );
  const rowNumMatches = Boolean(
    !uuidMatches &&
    !periodIdMatches &&
    !rowOffsetMatches &&
    targetRowNum != null &&
    Number(targetRowNum) > 0 &&
    rowNum != null &&
    Number(rowNum) > 0 &&
    targetSlotNum != null &&
    Number(rowNum) === Number(targetRowNum) &&
    Number(slot.slotNum) === Number(targetSlotNum)
  );
  if (!uuidMatches && !periodIdMatches && !rowOffsetMatches && !rowNumMatches) return false;

  const refStr = String(slot.ref || "").trim();
  const statusStr = String(slot.status || "").trim();
  if (!refStr || isPlaceholderInvoice(refStr, statusStr)) return true;

  if ((targetSlotObj?._isBlankStatusRef || targetSlotObj?.allowReplaceBlankStatusRef) && !statusStr) {
    return true;
  }

  const incomingNormSet = new Set(
    (Array.isArray(incomingInvoiceNos) ? incomingInvoiceNos : [])
      .map(normalizeInvoiceRefKeyForMatch)
      .filter(Boolean)
  );
  if (incomingNormSet.has(normalizeInvoiceRefKeyForMatch(refStr))) return true;

  return false;
}

/**
 * Sums non-placeholder, non-draft invoices from spreadsheet-shaped rows across AP/AW/BD slots.
 */
export function sumRealInvoicesFromGridRows(allRows = [], rowNums = [], { includeDrafts = false } = {}) {
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const parseMoneyLocal = (v) => {
    const n = parseFloat(String(v ?? "").replace(/[£$€,\s]/g, ""));
    return Number.isFinite(n) ? n : 0;
  };
  let realInvoiced = 0;
  let realFeeInvoiced = 0;
  let realInvCount = 0;
  const visitedRows = new Set();
  for (const rNum of Array.isArray(rowNums) ? rowNums : []) {
    const rn = Number(rNum);
    if (!Number.isFinite(rn) || rn < 2 || visitedRows.has(rn)) continue;
    visitedRows.add(rn);
    const rArr = allRows?.[rn - 1];
    if (!Array.isArray(rArr)) continue;
    for (const base of [41, 48, 55]) {
      const ref = String(rArr[base + 1] ?? "").trim();
      const st = String(rArr[base + 4] ?? "").trim();
      if (!ref || isPlaceholderInvoice(ref, st) || (!includeDrafts && isDraftInvoice(ref, st))) continue;
      const amt = parseMoneyLocal(rArr[base]);
      const rech = parseMoneyLocal(rArr[base + 5]);
      const absRech = Math.min(Math.abs(amt), Math.abs(rech));
      realInvoiced += amt;
      realFeeInvoiced += amt < 0 ? Math.min(0, amt + absRech) : Math.max(0, amt - Math.max(0, rech));
      realInvCount++;
    }
  }
  return {
    realInvoiced: round2(realInvoiced),
    realFeeInvoiced: round2(realFeeInvoiced),
    realInvCount,
  };
}

/**
 * Sums non-placeholder, non-draft invoices from relational pulse_job_invoices entities.
 */
export function sumRealInvoicesFromEntities(invoices = []) {
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const parseMoneyLocal = (v) => {
    const n = parseFloat(String(v ?? "").replace(/[£$€,\s]/g, ""));
    return Number.isFinite(n) ? n : 0;
  };
  let realInvoiced = 0;
  let realFeeInvoiced = 0;
  for (const inv of Array.isArray(invoices) ? invoices : []) {
    if (!inv || typeof inv !== "object" || inv.is_placeholder === true) continue;
    const ref = String(inv.invoice_ref || "").trim();
    const st = String(inv.status || "").trim();
    if (!ref || isPlaceholderInvoice(ref, st) || isDraftInvoice(ref, st)) continue;
    const amt = parseMoneyLocal(inv.amount);
    const rech = parseMoneyLocal(inv.of_which_recharged);
    const absRech = Math.min(Math.abs(amt), Math.abs(rech));
    realInvoiced += amt;
    realFeeInvoiced += amt < 0 ? Math.min(0, amt + absRech) : Math.max(0, amt - Math.max(0, rech));
  }
  return {
    realInvoiced: round2(realInvoiced),
    realFeeInvoiced: round2(realFeeInvoiced),
  };
}

/**
 * Reconciles a requested billable total when increasing job revenue on a positive invoice
 * placement so it never undercuts the actual post-placement sum of real invoices on the job.
 */
export function reconcileIncreasedJobBillableTarget({
  requestedBillable = undefined,
  postPlacementRealInvoiced = undefined,
  postPlacementRealFeeInvoiced = null,
  rechargedExpenses = 0,
  isVariableRetainer = false,
  isFixedRetainer = false,
  isCreditNotePlacement = false,
} = {}) {
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const req = Math.max(0, round2(requestedBillable));
  if (isFixedRetainer || isCreditNotePlacement) return req;

  const floorBillable =
    isVariableRetainer && postPlacementRealFeeInvoiced !== null && postPlacementRealFeeInvoiced !== undefined
      ? round2(Math.max(0, Number(postPlacementRealFeeInvoiced) || 0) + Math.max(0, Number(rechargedExpenses) || 0))
      : round2(Math.max(0, Number(postPlacementRealInvoiced) || 0));

  return floorBillable > req + 0.01 ? floorBillable : req;
}

/**
 * Sums non-placeholder, non-draft direct expenses from spreadsheet-shaped rows across BX/CE/CL slots.
 */
export function sumRealExpensesFromGridRows(allRows = [], rowNums = []) {
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const parseMoneyLocal = (v) => {
    const n = parseFloat(String(v ?? "").replace(/[£$€,\s]/g, ""));
    return Number.isFinite(n) ? n : 0;
  };
  let total = 0;
  const visitedRows = new Set();
  for (const rNum of Array.isArray(rowNums) ? rowNums : []) {
    const rn = Number(rNum);
    if (!Number.isFinite(rn) || rn < 2 || visitedRows.has(rn)) continue;
    visitedRows.add(rn);
    const rArr = allRows?.[rn - 1];
    if (!Array.isArray(rArr)) continue;
    for (const base of [75, 82, 89]) {
      const desc = String(rArr[base] ?? "").trim();
      const amt = parseMoneyLocal(rArr[base + 1]);
      const st = String(rArr[base + 5] ?? "").trim();
      const id = String(rArr[base + 6] ?? "").trim();
      if (!id && !desc) continue;
      if (isPlaceholderExpense(id, desc, st) || isDraftExpense(id, st)) continue;
      if (Math.abs(amt) <= 0.005) continue;
      total += amt;
    }
  }
  return Math.max(0, round2(total));
}

/**
 * Reconciles a requested direct costs budget when increasing job budget on a project or
 * variable retainer so it never undercuts post-placement real direct expenses.
 */
export function reconcileIncreasedJobDirectCostsTarget({
  requestedBudget = undefined,
  postPlacementRealDirectCosts = undefined,
  isFixedRetainer = false,
  isJobCosting = false,
} = {}) {
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const req = Math.max(0, round2(requestedBudget));
  if (isFixedRetainer || isJobCosting) return req;
  const floor = Math.max(0, round2(postPlacementRealDirectCosts));
  return floor > req + 0.01 ? floor : req;
}

/**
 * Sums positive non-auto-placeholder ofWhichRecharged values across invoice slots (AP/AW/BD).
 */
export function sumNonAutoSlotRechargedFromGridRows(allRows = [], rowNums = []) {
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const parseMoneyLocal = (v) => {
    const n = parseFloat(String(v ?? "").replace(/[£$€,\s]/g, ""));
    return Number.isFinite(n) ? n : 0;
  };
  let total = 0;
  const visitedRows = new Set();
  for (const rNum of Array.isArray(rowNums) ? rowNums : []) {
    const rn = Number(rNum);
    if (!Number.isFinite(rn) || rn < 2 || visitedRows.has(rn)) continue;
    visitedRows.add(rn);
    const rArr = allRows?.[rn - 1];
    if (!Array.isArray(rArr)) continue;
    for (const base of [41, 48, 55]) {
      const ref = String(rArr[base + 1] ?? "").trim();
      const amt = parseMoneyLocal(rArr[base]);
      const rech = parseMoneyLocal(rArr[base + 5]);
      if (!ref.toUpperCase().startsWith("PLACE-INV-") && (ref || Math.abs(amt) >= 0.005 || Math.abs(rech) >= 0.005) && Math.abs(rech) >= 0.005) {
        total += rech;
      }
    }
  }
  return Math.max(0, round2(total));
}

/**
 * Picks the safest destination slot when moving an invoice or expense onto targetJob.
 * Never targets the parent master row (row_offset=0) or createNewRow=true on multi-row Fixed Retainers.
 */
export function pickFirstAvailableMoveTargetSlot(targetJob, mode = "invoice", preferredRowNum = null) {
  const parseMoneyLocal = (v) => {
    const n = parseFloat(String(v ?? "").replace(/[£$€,\s]/g, ""));
    return Number.isFinite(n) ? n : 0;
  };
  const rows = Array.isArray(targetJob?.rows) ? targetJob.rows : [];
  const parentRow = rows[0] || targetJob || {};
  const isRet = Boolean(
    targetJob?.isRetainer ||
      String(targetJob?.projectRetainer || parentRow?.projectRetainer || "").toLowerCase().includes("retainer")
  );
  const isVarRet = Boolean(targetJob?.isVariableRetainer || parentRow?.isVariableRetainer);
  const isMultiRowFixedRetainer = Boolean(isRet && !isVarRet && rows.length > 1);
  const candidateRows = isMultiRowFixedRetainer ? rows.slice(1) : rows;
  const preferredRow =
    preferredRowNum !== null && preferredRowNum !== undefined && Number(preferredRowNum) > 0
      ? candidateRows.find((r) => Number(r?.rowNum) === Number(preferredRowNum)) || null
      : null;

  const rowResult = (row, slotNum, createNew = false) => {
    const out = {
      foundTargetRowNum: row ? (row.rowNum ?? null) : null,
      foundTargetSlotNum: slotNum,
      createNewRow: createNew,
    };
    if (row && row.rowOffset !== undefined && row.rowOffset !== null) out.foundTargetRowOffset = row.rowOffset;
    if (row && row.periodYm !== undefined && row.periodYm !== null && row.periodYm !== "") out.foundTargetPeriodYm = row.periodYm;
    if (row && row.retainerPeriodId !== undefined && row.retainerPeriodId !== null && row.retainerPeriodId !== "") out.foundRetainerPeriodId = row.retainerPeriodId;
    return out;
  };

  if (mode === "invoice") {
    if (isMultiRowFixedRetainer) {
      if (preferredRow) {
        const slotsArr = Array.isArray(preferredRow?.invoiceSlots) ? preferredRow.invoiceSlots : [];
        for (const n of [1, 2, 3]) {
          const ex = slotsArr.find((s) => Number(s?.slotNum) === n);
          const ref = String(ex?.ref || "").trim();
          const st = String(ex?.status || "").trim();
          const amt = Math.abs(parseMoneyLocal(ex?.amount));
          if (!ex || (!ref && amt < 0.005 && !st) || isPlaceholderInvoice(ref, st)) {
            return rowResult(preferredRow, n, false);
          }
        }
        // All 3 slots on preferredRow occupied — fall through to scan candidateRows
      }
      for (const r of candidateRows) {
        const slotsArr = Array.isArray(r?.invoiceSlots) ? r.invoiceSlots : [];
        const slot1 = slotsArr.find((s) => Number(s?.slotNum) === 1) || slotsArr[0] || null;
        const ref = String(slot1?.ref || "").trim();
        const st = String(slot1?.status || "").trim();
        const amt = Math.abs(parseMoneyLocal(slot1?.amount));
        if (!slot1 || (!ref && amt < 0.005 && !st) || isPlaceholderInvoice(ref, st)) {
          return rowResult(r, 1, false);
        }
      }
      const fallbackRow = candidateRows[candidateRows.length - 1] || parentRow || null;
      return rowResult(fallbackRow, 1, false);
    }

    for (const r of candidateRows) {
      const slotsArr = Array.isArray(r?.invoiceSlots) ? r.invoiceSlots : [];
      for (const n of [1, 2, 3]) {
        const existing = slotsArr.find((s) => Number(s?.slotNum) === n);
        const isEmptyOrAuto =
          !existing ||
          (!String(existing.ref || "").trim() && Math.abs(parseMoneyLocal(existing.amount)) < 0.005) ||
          String(existing.ref || "").trim().toUpperCase().startsWith("PLACE-");
        if (isEmptyOrAuto) {
          return rowResult(r, n, false);
        }
      }
    }
    for (const r of candidateRows) {
      const slotsArr = Array.isArray(r?.invoiceSlots) ? r.invoiceSlots : [];
      for (const n of [1, 2, 3]) {
        const existing = slotsArr.find((s) => Number(s?.slotNum) === n);
        if (existing && isPlaceholderInvoice(existing.ref, existing.status)) {
          return rowResult(r, n, false);
        }
      }
    }
    return rowResult(null, 1, true);
  }

  // Expense mode
  if (isMultiRowFixedRetainer) {
    if (preferredRow) {
      const slotsArr = Array.isArray(preferredRow?.expenseSlots) ? preferredRow.expenseSlots : [];
      for (const n of [1, 2, 3]) {
        const ex = slotsArr.find((s) => Number(s?.slotNum) === n);
        const id = String(ex?.transactionId || ex?.appId || "").trim();
        const desc = String(ex?.description ?? ex?.desc ?? "").trim();
        const st = String(ex?.status || "").trim();
        const amt = parseMoneyLocal(ex?.amount);
        if (!ex || (!id && !desc && !st && Math.abs(amt) < 0.005) || isPlaceholderExpense(id, desc, st)) {
          return rowResult(preferredRow, n, false);
        }
      }
      // All 3 slots on preferredRow occupied — fall through to scan candidateRows
    }
    for (const r of candidateRows) {
      const slotsArr = Array.isArray(r?.expenseSlots) ? r.expenseSlots : [];
      const slot1 = slotsArr.find((s) => Number(s?.slotNum) === 1) || slotsArr[0] || null;
      const id = String(slot1?.transactionId || slot1?.appId || "").trim();
      const desc = String(slot1?.description ?? slot1?.desc ?? "").trim();
      const amt = parseMoneyLocal(slot1?.amount);
      if (!slot1 || (!id && !desc && Math.abs(amt) < 0.005) || isPlaceholderExpense(id, desc, slot1?.status)) {
        return rowResult(r, 1, false);
      }
    }
    const fallbackRow = candidateRows[candidateRows.length - 1] || parentRow || null;
    return rowResult(fallbackRow, 1, false);
  }

  for (const r of candidateRows) {
    const slotsArr = Array.isArray(r?.expenseSlots) ? r.expenseSlots : [];
    for (const n of [1, 2, 3]) {
      const existing = slotsArr.find((s) => Number(s?.slotNum) === n);
      const id = String(existing?.transactionId || existing?.appId || "").trim();
      const desc = String(existing?.description ?? existing?.desc ?? "").trim();
      const amt = parseMoneyLocal(existing?.amount);
      const isOpen =
        !existing ||
        (!id && !desc && Math.abs(amt) < 0.005) ||
        String(id || desc).trim().toUpperCase().startsWith("PLACE-");
      if (isOpen) {
        return rowResult(r, n, false);
      }
    }
  }
  return rowResult(null, 1, true);
}

/**
 * Returns the amount to deduct from invoicedSoFar / committedSoFar when replacing a
 * blank-status forecast entry chosen via PlaceholderChoiceModal.
 */
export function computeReplacedBlankForecastDeduction(replacePlaceholderSlot) {
  if (
    !replacePlaceholderSlot ||
    typeof replacePlaceholderSlot !== "object" ||
    (!replacePlaceholderSlot.allowReplaceBlankStatusRef && !replacePlaceholderSlot._isBlankStatusRef)
  ) {
    return 0;
  }
  const n = parseFloat(String(replacePlaceholderSlot.amount ?? "").replace(/[£$€,\s]/g, ""));
  return Number.isFinite(n) ? Math.max(0, Math.round(n * 100) / 100) : 0;
}

export { computeSelectedRechargedLinesTotal } from "./rechargedMatchHelpers.js";
export {
  classifyExpenseCostCategoryFromCoa,
  normalizeExpenseCostCategory,
  getExpenseCostCategoryFromItem,
  computeDualBucketExpenseSummary,
} from "./directCostCategoryHelper.js";
