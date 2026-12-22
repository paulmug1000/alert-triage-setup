import {
  isPlaceholderInvoice,
  isPlaceholderExpense,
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
            id: `ret_inv_${r.rowNum}_${s.slotNum}`,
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
    job.rows.forEach((r) => {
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
            id: `proj_inv_${r.rowNum}_${s.slotNum}`,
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
            id: `ret_exp_${r.rowNum}_${s.slotNum}`,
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
    job.rows.forEach((r) => {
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
            id: `proj_exp_${r.rowNum}_${s.slotNum}`,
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
