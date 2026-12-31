import { extractSheetIdFromUrl } from "./sheetUtils.js";
import { getSharedClientConfirmedAndKeyInfo } from "./workspaces.js";
import {
  isPlaceholderInvoice,
  isPlaceholderExpense,
  canonicalizeExpenseStatus,
  isNoEndDateSentinel,
  parseVariableRetainerTag,
  sanitizeSpreadsheetTerms,
  formatLikelihood,
  hasActiveAccountingIntegration,
} from "../utils/helpers.js";
import { loadTenantKeyInfo, PROTOTYPE_KEYS } from "./tenantKeyInfoService.js";
import { getSessionUser } from "./authService.js";
import { resolvePortalCache, invalidatePmaClientCache } from "./cacheService.js";
import { unwrapSheetId } from "./sheetTokenService.js";
import { resolveSupabaseSheetContext, flushImmediateAndScheduleBackgroundClientRecomputes } from "./masterEngineService.js";
import {
  preloadClientRelationalJobsBundle,
  buildRelationalFormattedTabRowsFromBundle,
  getClientRelationalJobsLookup,
  resolveAuthoritativeJobAnchor,
  resolveAuthoritativeSlotItemAnchor,
} from "./relationalJobsService.js";
import { buildRetainerJobsDirectFromBundle } from "./relationalJobReadService.js";

const RET_MONTHS_MAP = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const RET_MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function retGeneratePlaceholderInvoiceRef({ sendDate = "", periodYm = "", intervalMonths = 1 } = {}) {
  const prefix = Number(intervalMonths) === 3 ? "PLACE-INV-QTR" : "PLACE-INV";
  let monStr = "";
  let yyStr = "";
  const ymMatch = /^(\d{4})-(\d{2})$/.exec(String(periodYm || "").trim());
  if (ymMatch) {
    const moIdx = parseInt(ymMatch[2], 10) - 1;
    if (moIdx >= 0 && moIdx < 12) {
      monStr = RET_MONTHS_SHORT[moIdx];
      yyStr = ymMatch[1].slice(-2);
    }
  }
  if (!monStr) {
    const parsed = sendDate ? retParseSheetDate(sendDate) : null;
    const d = parsed instanceof Date && !Number.isNaN(parsed.getTime()) ? parsed : new Date();
    monStr = RET_MONTHS_SHORT[d.getMonth()];
    yyStr = String(d.getFullYear()).slice(-2);
  }
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `${prefix}-${monStr}-${yyStr}-${rand}`;
}

export async function flushAndInvalidateRetainerCache_(
  sheets,
  clientSheetId,
  masterSheetId = null,
  scopes = ["jobs", "invoices", "retainers", "cash"],
  clientNameHint = ""
) {
  let resolvedName = String(clientNameHint || "").trim();
  let resolvedMasterId = masterSheetId || null;
  if ((!resolvedName || !resolvedMasterId) && (clientSheetId || masterSheetId)) {
    const sbCtx = await resolveSupabaseSheetContext({
      spreadsheetId: clientSheetId || masterSheetId,
      clientName: resolvedName || undefined,
    }).catch(() => null);
    if (sbCtx) {
      if (!resolvedName && sbCtx.clientName) resolvedName = sbCtx.clientName;
      if (!resolvedMasterId && sbCtx.masterSheetId) resolvedMasterId = sbCtx.masterSheetId;
    }
  }
  if (resolvedName) {
    await flushImmediateAndScheduleBackgroundClientRecomputes(sheets, resolvedName);
  }
  await invalidatePmaClientCache(clientSheetId, resolvedMasterId, scopes).catch(() => { });
}


export function retParseSheetDate(val) {
  if (!val) return null;
  if (isNoEndDateSentinel(val)) return new Date(2050, 11, 31);
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
  const s = String(val).trim();
  if (!s || s === "-" || s === "(blank)") return null;

  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const num = parseFloat(s);
    if (num > 20000 && num < 90000) {
      const utc = new Date(Math.round((num - 25569) * 86400 * 1000));
      return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
    }
  }

  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (isoMatch) {
    return new Date(parseInt(isoMatch[1], 10), parseInt(isoMatch[2], 10) - 1, parseInt(isoMatch[3], 10));
  }

  const ukSlashMatch = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (ukSlashMatch) {
    const day = parseInt(ukSlashMatch[1], 10);
    const month0 = parseInt(ukSlashMatch[2], 10) - 1;
    let yr = parseInt(ukSlashMatch[3], 10);
    if (ukSlashMatch[3].length === 2) yr = (yr <= 69 ? 2000 : 1900) + yr;
    if (month0 < 0 || month0 > 11 || day < 1 || day > 31) return null;
    const dt = new Date(yr, month0, day);
    if (dt.getFullYear() !== yr || dt.getMonth() !== month0 || dt.getDate() !== day) return null;
    return dt;
  }

  const m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (m) {
    const mi = RET_MONTHS_MAP[m[2].toLowerCase()];
    if (mi === undefined) return null;
    let yr;
    if (m[3].length === 2) {
      const twoDigit = parseInt(m[3], 10);
      yr = (twoDigit <= 69 ? 2000 : 1900) + twoDigit;
    } else {
      yr = parseInt(m[3], 10);
    }
    return new Date(yr, mi, parseInt(m[1]));
  }
  if (/^\d+$/.test(s)) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

export function retFmtDate(d) {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return d.getDate() + "-" + months[d.getMonth()] + "-" + d.getFullYear();
}

export function retParseMoney(val) {
  if (typeof val === "number") return val;
  if (!val) return 0;
  const clean = String(val).replace(/[^0-9.-]/g, "");
  return parseFloat(clean) || 0;
}

export async function retFindTrueLastRow(sheets, spreadsheetId, allRows) {
  let rows = allRows;
  if (!rows || rows.length === 0) {
    if (sheets && spreadsheetId) {
      const resp = await sheets.spreadsheets.values.get({
        spreadsheetId,
        range: "Confirmed!A1:CR5000",
        valueRenderOption: "UNFORMATTED_VALUE",
      });
      rows = resp.data.values || [];
    } else {
      return 0;
    }
  }
  let trueLastRow = 0;
  for (let r = rows.length - 1; r >= 0; r--) {
    const row = rows[r] || [];
    const z1 = row.slice(0, 5).some(c => c !== "" && c != null);
    const hasRech = Math.abs(retParseMoney(row[17])) > 0.001;
    const z2 = row.slice(32, 39).some(c => c !== "" && c != null);
    const z3 = row.slice(41, 62).some(c => c !== "" && c != null);
    const z4 = row.slice(75, 96).some(c => c !== "" && c != null);
    if (z1 || z2 || z3 || z4 || hasRech) { trueLastRow = r + 1; break; }
  }
  return trueLastRow;
}

export function retDetectIntervalMonths(childDates, parentType, options = {}) {
  const { monthlyFee = 0, childAmounts = [] } = options || {};
  if (parentType) {
    const pt = String(parentType).toLowerCase();
    if (pt.includes("quarter")) return 3;
    if (pt.includes("semi-annual") || pt.includes("semiannual") || pt.includes("half")) return 6;
    if (pt.includes("annual") || pt.includes("year")) return 12;
    if (pt.includes("bi-month") || pt.includes("bimonth")) return 2;
    if (pt.includes("month") && !pt.includes("2 month") && !pt.includes("3 month") && !pt.includes("6 month")) return 1;
  }
  const dates = (childDates || []).filter(Boolean);
  const fee = Number(monthlyFee) || 0;
  const amts = (childAmounts || []).map((a) => Number(a) || 0).filter((a) => a > 0);
  if (fee > 0 && amts.length > 0) {
    const candidates = [2, 3, 6, 12];
    const matchedMultiple = candidates.find((m) => amts.every((a) => Math.abs((a / fee) - m) <= 0.15));
    if (matchedMultiple && (dates.length < 2 || matchedMultiple >= 3)) {
      return matchedMultiple;
    }
  }
  if (dates.length < 2) return 1;

  const sorted = [...dates].sort((a, b) => {
    const t1 = a instanceof Date ? a.getTime() : new Date(a).getTime();
    const t2 = b instanceof Date ? b.getTime() : new Date(b).getTime();
    return (t1 || 0) - (t2 || 0);
  });
  const diffs = [];
  for (let k = 0; k < sorted.length - 1; k++) {
    const d1 = sorted[k] instanceof Date ? sorted[k] : new Date(sorted[k]);
    const d2 = sorted[k + 1] instanceof Date ? sorted[k + 1] : new Date(sorted[k + 1]);
    if (!isNaN(d1.getTime()) && !isNaN(d2.getTime())) {
      const calDiff = (d2.getFullYear() * 12 + d2.getMonth()) - (d1.getFullYear() * 12 + d1.getMonth());
      if (calDiff > 0) diffs.push(calDiff);
    }
  }

  if (diffs.length === 0) return 1;

  const counts = {};
  let maxCount = 0;
  let modeInterval = 1;
  for (const val of diffs) {
    counts[val] = (counts[val] || 0) + 1;
    if (counts[val] > maxCount) {
      maxCount = counts[val];
      modeInterval = val;
    }
  }
  return modeInterval;
}

export function retDetectInvoiceTimingOffset_(allInvoiceDates, jobStartDate, intervalMonths) {
  const dates = (allInvoiceDates || []).filter(Boolean);
  if (dates.length === 0 || !jobStartDate) return "during";
  const interval = intervalMonths || 1;
  if (dates.length === 1) {
    const firstPeriodStart = new Date(jobStartDate.getFullYear(), jobStartDate.getMonth(), 1);
    const firstPeriodEnd = new Date(jobStartDate.getFullYear(), jobStartDate.getMonth() + interval, 0, 23, 59, 59);
    if (dates[0].getTime() < firstPeriodStart.getTime()) return "before";
    if (dates[0].getTime() > firstPeriodEnd.getTime()) return "after";
    return "during";
  }
  const addMonths = (y, m, n) => {
    const total = (y * 12 + m) + n;
    return { y: Math.floor(total / 12), m: ((total % 12) + 12) % 12 };
  };
  let beforeVotes = 0, duringVotes = 0, afterVotes = 0;
  dates.forEach((sent, i) => {
    const { y, m } = addMonths(jobStartDate.getFullYear(), jobStartDate.getMonth(), i * interval);
    const periodStart = new Date(y, m, 1);
    const periodEnd = new Date(y, m + interval, 0, 23, 59, 59);
    if (sent.getTime() < periodStart.getTime()) beforeVotes++;
    else if (sent.getTime() > periodEnd.getTime()) afterVotes++;
    else duringVotes++;
  });
  const total = beforeVotes + duringVotes + afterVotes;
  if (total === 0) return "during";
  if (beforeVotes / total >= 2 / 3) return "before";
  if (afterVotes / total >= 2 / 3) return "after";
  return "during";
}

export function retFindRetainerJobs(rows, options) {
  options = options || {};
  const onlyActiveOrRecentlyEnded = !!options.onlyActiveOrRecentlyEnded;
  const twoMonthsAgo = new Date();
  twoMonthsAgo.setMonth(twoMonthsAgo.getMonth() - 2);

  const jobs = [];
  let ri = 1;
  while (ri < rows.length) {
    const row = rows[ri] || [];
    const client = String(row[0] || "").trim();
    const jobName = String(row[1] || "").trim();
    const revenue = String(row[32] || "").trim();
    const type = String(row[35] || "").trim();
    if (!client && !jobName) { ri++; continue; }
    const isRetainer = type.toLowerCase().includes("retainer");
    if (!isRetainer || !revenue || parseVariableRetainerTag(row[30])) { ri++; continue; }

    const parentRowNum = ri + 1;
    const endDate = retParseSheetDate(row[38]);
    if (onlyActiveOrRecentlyEnded && endDate && endDate < twoMonthsAgo) {
      let cj2 = ri + 1;
      while (cj2 < rows.length) {
        const nx = rows[cj2] || [];
        if (String(nx[0] || "").trim() === client && String(nx[1] || "").trim() === jobName &&
          !String(nx[32] || "").trim() && !String(nx[37] || "").trim()) { cj2++; } else break;
      }
      ri = cj2;
      continue;
    }

    const childRows = [];
    let cj = ri + 1;
    while (cj < rows.length) {
      const next = rows[cj] || [];
      const nc = String(next[0] || "").trim();
      const nj = String(next[1] || "").trim();
      const nRevenue = String(next[32] || "").trim();
      const nStart = String(next[37] || "").trim();
      if (nc === client && nj === jobName && !nRevenue && !nStart) {
        childRows.push({ rowNum: cj + 1, row: next });
        cj++;
      } else break;
    }
    jobs.push({
      client, jobName, projectCode: String(row[2] || "").trim(),
      revenue, vat: String(row[34] || "").trim(), projectRetainer: type,
      startDate: retParseSheetDate(row[37]), endDate,
      parentRow: row, parentRowNum, childRows,
    });
    ri = cj;
  }
  return jobs;
}

export function retFindVariableRetainerSeries(rows) {
  const seriesMap = Object.create(null);
  let ri = 1;
  while (ri < rows.length) {
    const row = rows[ri] || [];
    const client = String(row[0] || "").trim();
    const jobName = String(row[1] || "").trim();
    const type = String(row[35] || "").trim();
    const vrMeta = parseVariableRetainerTag(row[30]);
    if (!client || !type.toLowerCase().includes("retainer") || !vrMeta) {
      ri++;
      continue;
    }

    const monthRowNum = ri + 1;
    const overflowRows = [];
    let cj = ri + 1;
    while (cj < rows.length) {
      const next = rows[cj] || [];
      const nc = String(next[0] || "").trim();
      const nj = String(next[1] || "").trim();
      const nRev = String(next[32] || "").trim();
      const nStart = String(next[37] || "").trim();
      const nType = String(next[35] || "").trim();
      if (nc === client && nj === jobName && !nRev && !nStart && !nType) {
        overflowRows.push({ rowNum: cj + 1, row: next });
        cj++;
      } else {
        break;
      }
    }

    const seriesName = vrMeta.seriesName || jobName.replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim() || jobName;
    const cKey = client.toLowerCase();
    const sKey = seriesName.toLowerCase();
    if (cKey !== "__proto__" && sKey !== "__proto__") {
      const mapKey = `${cKey}|||${sKey}`;
      if (!Object.prototype.hasOwnProperty.call(seriesMap, mapKey)) {
        seriesMap[mapKey] = {
          client,
          seriesName,
          months: [],
        };
      }
      seriesMap[mapKey].months.push({
        rowNum: monthRowNum,
        row,
        overflowRows,
        vrMeta,
        startDate: retParseSheetDate(row[37]),
        endDate: retParseSheetDate(row[38]),
      });
    }
    ri = cj;
  }

  return Object.values(seriesMap).map((group) => {
    group.months.sort((a, b) => {
      const ta = a.startDate ? a.startDate.getTime() : Number.POSITIVE_INFINITY;
      const tb = b.startDate ? b.startDate.getTime() : Number.POSITIVE_INFINITY;
      if (ta !== tb) return ta - tb;
      return a.rowNum - b.rowNum;
    });
    const first = group.months.find((m) => m.startDate) || group.months[0];
    const latest = [...group.months].reverse().find((m) => m.startDate) || group.months[group.months.length - 1];
    const meta = latest?.vrMeta || {};
    return {
      client: group.client,
      seriesName: group.seriesName,
      projectCode: String(latest?.row?.[2] || first?.row?.[2] || "").trim(),
      vat: String(latest?.row?.[34] || first?.row?.[34] || "Yes").trim(),
      leadSrc: String(latest?.row?.[4] || first?.row?.[4] || "").trim(),
      prodLine: String(latest?.row?.[36] || first?.row?.[36] || "").trim(),
      baseRev: meta.baseRev ?? 0,
      baseDC: meta.baseDC ?? 0,
      endDate: meta.endDate || "31-Dec-2050",
      noEndDate: Boolean(meta.noEndDate),
      sendDay: meta.sendDay || 28,
      startDate: first?.startDate || null,
      endDateObj: retParseSheetDate(meta.endDate || "31-Dec-2050"),
      months: group.months,
    };
  });
}

export const RET_INV_SLOTS = [
  { amt: 41, ref: 42, sent: 43, days: 44, status: 45, rech: 46, costMonth: 47 },
  { amt: 48, ref: 49, sent: 50, days: 51, status: 52, rech: 53, costMonth: 54 },
  { amt: 55, ref: 56, sent: 57, days: 58, status: 59, rech: 60, costMonth: 61 },
];

export function retRowHasRealData(row) {
  if (!row) return false;
  for (const s of RET_INV_SLOTS) {
    const ref = String(row[s.ref] ?? "").trim();
    if (ref && !isPlaceholderInvoice(ref)) return true;
    const status = String(row[s.status] ?? "").trim().toLowerCase();
    if (status.includes("sent") || status.includes("paid")) return true;
  }
  const expSlots = [{ id: 81 }, { id: 88 }, { id: 95 }];
  for (const s of expSlots) {
    const id = String(row[s.id] ?? "").trim();
    if (id && !isPlaceholderExpense(id)) return true;
  }
  return false;
}

/**
 * Reconstructs the Slot 1 (AP:AT) automatic retainer placeholder for a Confirmed retainer
 * child row when its last invoice is deleted or moved away and job dates do not change.
 */
export function buildRetainerChildPlaceholderSlot({
  parentRow = undefined,
  childRows = [],
  targetRowNum = undefined,
  deletedRowSnapshot = null,
  tolerance = null,
  overrideMonthlyRevenue = undefined,
} = {}) {
  const hasExplicitRev =
    overrideMonthlyRevenue !== undefined &&
    overrideMonthlyRevenue !== null &&
    overrideMonthlyRevenue !== "" &&
    !isNaN(Number(overrideMonthlyRevenue));
  const monthlyFee = hasExplicitRev ? Number(overrideMonthlyRevenue) : retParseMoney(parentRow?.[32]);
  if (!(monthlyFee > 0)) return null;

  const targetIdx = childRows.findIndex((cr) => Number(cr.rowNum) === Number(targetRowNum));
  if (targetIdx === -1) return null;

  const effectiveChildRows = childRows.map((cr) =>
    Number(cr.rowNum) === Number(targetRowNum) && Array.isArray(deletedRowSnapshot)
      ? { ...cr, row: deletedRowSnapshot }
      : cr
  );

  const childDates = effectiveChildRows.map((cr) => retParseSheetDate(cr.row?.[43])).filter(Boolean);
  const parentInvDate = retParseSheetDate(parentRow?.[43]);
  const allInvoiceDates = (parentInvDate ? [parentInvDate] : []).concat(childDates);
  const intervalMonths = retDetectIntervalMonths(allInvoiceDates, parentRow?.[35]) || 1;
  const perInvoiceAmount = Math.round(monthlyFee * intervalMonths * 100) / 100;

  const jobStartDate = retParseSheetDate(parentRow?.[37]);
  const invoiceTimingOffset = retDetectInvoiceTimingOffset_(allInvoiceDates, jobStartDate, intervalMonths);
  const sendTimingShift = invoiceTimingOffset === "before" ? -1 : (invoiceTimingOffset === "after" ? 1 : 0);

  const datedSiblings = [];
  for (let idx = 0; idx < childRows.length; idx++) {
    if (idx === targetIdx) continue;
    const rowArr = childRows[idx]?.row || [];
    const d = retParseSheetDate(rowArr[43]);
    if (!d) continue;
    const ref = String(rowArr[42] ?? "").trim();
    const status = String(rowArr[45] ?? "").trim();
    datedSiblings.push({
      idx,
      date: d,
      isPlaceholder: !ref || isPlaceholderInvoice(ref, status),
      days: rowArr[44],
    });
  }
  datedSiblings.sort((a, b) => Math.abs(a.idx - targetIdx) - Math.abs(b.idx - targetIdx));
  const placeholderSiblings = datedSiblings.filter((s) => s.isPlaceholder);

  const b51TargetDay = parseInt(tolerance?.retainerInvoiceDay, 10) > 0 ? parseInt(tolerance.retainerInvoiceDay, 10) : 28;
  let sendDay;
  if (placeholderSiblings.length > 0) {
    const allEndOfMonth = placeholderSiblings.every(
      (s) => s.date.getDate() === new Date(s.date.getFullYear(), s.date.getMonth() + 1, 0).getDate()
    );
    const has30Or31 = placeholderSiblings.some((s) => s.date.getDate() >= 30);
    sendDay = allEndOfMonth && has30Or31 ? "end" : placeholderSiblings[0].date.getDate();
  } else if (datedSiblings.length > 0) {
    sendDay = datedSiblings[0].date.getDate();
  } else {
    sendDay = b51TargetDay;
  }

  let resolvedDefaultDays = 30;
  const parsedTolDays = parseInt(String(tolerance?.defaultDaysToPay ?? "").replace(/[^\d.-]/g, ""), 10);
  if (!isNaN(parsedTolDays) && parsedTolDays >= 0 && parsedTolDays <= 365) {
    resolvedDefaultDays = parsedTolDays;
  } else if (placeholderSiblings[0]?.days !== undefined && placeholderSiblings[0]?.days !== null && String(placeholderSiblings[0].days).trim() !== "") {
    const parsedSibDays = parseInt(String(placeholderSiblings[0].days).replace(/[^\d.-]/g, ""), 10);
    if (!isNaN(parsedSibDays) && parsedSibDays >= 0 && parsedSibDays <= 365) {
      resolvedDefaultDays = parsedSibDays;
    }
  }

  let sendMonthVal;
  if (placeholderSiblings.length > 0) {
    const anchor = placeholderSiblings[0];
    sendMonthVal = anchor.date.getFullYear() * 12 + anchor.date.getMonth() + (targetIdx - anchor.idx) * intervalMonths;
  } else if (datedSiblings.length > 0) {
    const anchor = datedSiblings[0];
    sendMonthVal = anchor.date.getFullYear() * 12 + anchor.date.getMonth() + (targetIdx - anchor.idx) * intervalMonths;
  } else if (jobStartDate) {
    sendMonthVal = jobStartDate.getFullYear() * 12 + jobStartDate.getMonth() + targetIdx * intervalMonths + sendTimingShift;
  } else {
    const snapDate = retParseSheetDate(deletedRowSnapshot?.[43]);
    if (snapDate) {
      sendMonthVal = snapDate.getFullYear() * 12 + snapDate.getMonth();
    } else {
      const now = new Date();
      sendMonthVal = now.getFullYear() * 12 + now.getMonth();
    }
  }

  const slotYear = Math.floor(sendMonthVal / 12);
  const slotMonth0 = ((sendMonthVal % 12) + 12) % 12;
  const maxDaysInMonth = new Date(slotYear, slotMonth0 + 1, 0).getDate();
  const dayToUse = sendDay === "end" ? maxDaysInMonth : Math.min(Number(sendDay), maxDaysInMonth);
  const formattedSendDate = retFmtDate(new Date(slotYear, slotMonth0, dayToUse));
  const autoRef = retGeneratePlaceholderInvoiceRef({ sendDate: formattedSendDate, intervalMonths });

  return {
    rowNum: Number(targetRowNum),
    slotNum: 1,
    values: [perInvoiceAmount, autoRef, formattedSendDate, resolvedDefaultDays, ""],
    slot: {
      slotNum: 1,
      amount: String(perInvoiceAmount),
      ref: autoRef,
      sentDate: formattedSendDate,
      daysToPay: String(resolvedDefaultDays),
      status: "",
    },
  };
}

export function buildRetainerUiChildRow_({ rowNum, client, jobName, vat, isJobCosting = false, amount, sentDate, daysToPay, ref = undefined, intervalMonths = 1 }) {
  const hasAmt = amount !== undefined && amount !== null && amount !== "";
  const resolvedRef =
    ref !== undefined
      ? String(ref)
      : hasAmt
        ? retGeneratePlaceholderInvoiceRef({ sendDate: sentDate, intervalMonths })
        : "";
  return {
    rowNum,
    isParent: false,
    tabName: "Confirmed",
    isJobCosting: Boolean(isJobCosting),
    note: "",
    client: String(client || ""),
    jobName: String(jobName || ""),
    projectCode: "",
    dateConf: "",
    leadSrc: "",
    unevenSplit: "",
    revenue: "",
    directCosts: "",
    vat: String(vat || ""),
    projectRetainer: "",
    prodLine: "",
    startDate: "",
    endDate: "",
    likelihood: "100%",
    copiedToConf: null,
    leftToInvoice: "",
    costsOutstanding: "",
    invoiceSlots: [
      {
        slotNum: 1,
        amount: hasAmt ? String(amount) : "",
        ref: resolvedRef,
        sentDate: String(sentDate || ""),
        daysToPay: daysToPay !== undefined && daysToPay !== null ? String(daysToPay) : "30",
        status: "",
        highlighted: false,
        note: "",
      },
      { slotNum: 2, amount: "", ref: "", sentDate: "", daysToPay: "", status: "", highlighted: false, note: "" },
      { slotNum: 3, amount: "", ref: "", sentDate: "", daysToPay: "", status: "", highlighted: false, note: "" },
    ],
    expenseSlots: [1, 2, 3].map((sNum) => ({
      slotNum: sNum,
      description: "",
      amount: "",
      vat: "",
      date: "",
      daysToPay: "",
      status: "",
      transactionId: "",
      highlighted: false,
      note: "",
    })),
  };
}

export function resolveRetainerParentRow_(rows, parentRowNum, client, jobName) {
  const norm = (s) => String(s || "").trim().toLowerCase();
  const targetClient = norm(client);
  const targetJob = norm(jobName);
  const candidateNum = parseInt(parentRowNum, 10);

  if (candidateNum && candidateNum > 0 && rows[candidateNum - 1]) {
    const row = rows[candidateNum - 1];
    const rClient = norm(row[0]);
    const rJob = norm(row[1]);
    const hasParentFields = Boolean(String(row[32] ?? "").trim() || String(row[37] ?? "").trim());
    if (rJob === targetJob && (!targetClient || rClient === targetClient) && hasParentFields) {
      return {
        rowNum: candidateNum,
        row,
        resolvedClient: String(row[0] || "").trim(),
        resolvedJobName: String(row[1] || "").trim(),
      };
    }
  }

  // If candidateNum points to a child row of the retainer, walk upwards to its parent row first
  if (candidateNum && candidateNum > 1 && rows[candidateNum - 1]) {
    const startRow = rows[candidateNum - 1] || [];
    if (norm(startRow[1]) === targetJob && (!targetClient || norm(startRow[0]) === targetClient)) {
      for (let r = candidateNum - 1; r >= 1; r--) {
        const row = rows[r] || [];
        if (norm(row[1]) !== targetJob || (targetClient && norm(row[0]) !== targetClient)) break;
        const hasParentFields = Boolean(String(row[32] ?? "").trim() || String(row[37] ?? "").trim());
        if (hasParentFields) {
          return {
            rowNum: r + 1,
            row,
            resolvedClient: String(row[0] || "").trim(),
            resolvedJobName: String(row[1] || "").trim(),
          };
        }
      }
    }
  }

  // Fallback: scan all parent rows in Confirmed for matching jobName (and client if provided)
  const matches = [];
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r] || [];
    const rClient = norm(row[0]);
    const rJob = norm(row[1]);
    const hasParentFields = Boolean(String(row[32] ?? "").trim() || String(row[37] ?? "").trim());
    if (!hasParentFields) continue;
    if (rJob === targetJob && (!targetClient || rClient === targetClient)) {
      matches.push({
        rowNum: r + 1,
        row,
        resolvedClient: String(row[0] || "").trim(),
        resolvedJobName: String(row[1] || "").trim(),
      });
    }
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    matches.sort((a, b) => Math.abs(a.rowNum - (candidateNum || 0)) - Math.abs(b.rowNum - (candidateNum || 0)));
    return matches[0];
  }

  return null;
}

function resolveRetainerCurrencyMeta_(tki) {
  const rawCurr = String(tki?.primary_currency || "").trim().toUpperCase();
  const rawSym = String(tki?.currency_symbol || "").trim();

  let currencySymbol = rawSym || "£";
  if (currencySymbol.toUpperCase() === "EUR" || currencySymbol === "€") currencySymbol = "€";
  else if (currencySymbol.toUpperCase() === "USD" || currencySymbol === "$") currencySymbol = "$";
  else if (currencySymbol.toUpperCase() === "GBP" || currencySymbol === "£") currencySymbol = "£";
  else if (rawCurr === "EUR") currencySymbol = "€";
  else if (rawCurr === "USD") currencySymbol = "$";
  else if (rawCurr === "GBP") currencySymbol = "£";

  const currencyCode =
    rawCurr ||
    (currencySymbol === "€" ? "EUR" : currencySymbol === "$" ? "USD" : "GBP");

  const thousandsSeparator =
    String(tki?.thousands_separator || "").trim() ||
    (currencySymbol === "€" ? "." : ",");

  return { currencySymbol, currencyCode, thousandsSeparator };
}

function buildPipelineJobsAndClientsFromRows_(retainerJobsList, pipeRows, relLookup) {
  const distinctClientsMap = Object.create(null);
  const recordClient = (name) => {
    const clean = String(name || "").trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!PROTOTYPE_KEYS.has(key) && !Object.prototype.hasOwnProperty.call(distinctClientsMap, key)) {
      distinctClientsMap[key] = clean;
    }
  };
  for (const j of retainerJobsList || []) {
    recordClient(j.client);
  }

  let pipelineCopiedColIdx = 107;
  const headerRow = pipeRows?.[0] || [];
  if (headerRow.length > 0) {
    const found = headerRow.findIndex((h) => {
      const s = String(h || "").trim().toLowerCase();
      return s.includes("copied") || s.includes("conf?");
    });
    if (found !== -1) pipelineCopiedColIdx = found;
  }

  const colStr = (row, idx) => (row[idx] !== undefined && row[idx] !== null ? String(row[idx]).trim() : "");
  const pipelineJobs = [];
  let ri = 1;
  while (ri < (pipeRows?.length || 0)) {
    const row = pipeRows[ri] || [];
    const client = String(row[0] || "").trim();
    const jobName = String(row[1] || "").trim();
    if (!client && !jobName) {
      ri++;
      continue;
    }
    const rowNum = ri + 1;
    const relPipeJob = relLookup?.jobsByTabAndRow?.get(`pipeline:${rowNum}`) || null;
    const copiedVal = colStr(row, pipelineCopiedColIdx);
    recordClient(client);
    pipelineJobs.push({
      rowNum,
      ...(relPipeJob?.id ? { jobUuid: relPipeJob.id } : {}),
      client,
      jobName,
      projectCode: colStr(row, 2),
      revenue: colStr(row, 32),
      directCosts: colStr(row, 33),
      vat: colStr(row, 34),
      projectRetainer: colStr(row, 35),
      prodLine: colStr(row, 36),
      leadSrc: colStr(row, 4),
      startDate: colStr(row, 37),
      endDate: colStr(row, 38),
      likelihood: formatLikelihood(colStr(row, 39)),
      copiedToConf: Boolean(copiedVal || relPipeJob?.copied_to_confirmed),
    });

    let cj = ri + 1;
    while (cj < pipeRows.length) {
      const next = pipeRows[cj] || [];
      const nc = colStr(next, 0);
      const nj = colStr(next, 1);
      const nRev = colStr(next, 32);
      const nStart = colStr(next, 37);
      if (nc === client && nj === jobName && !nRev && !nStart) {
        cj++;
      } else {
        break;
      }
    }
    ri = cj;
  }

  const existingClients = Object.values(distinctClientsMap).sort((a, b) =>
    a.toLowerCase().localeCompare(b.toLowerCase())
  );

  return { pipelineJobs, existingClients };
}

export async function handleGetRetainerJobs(req, res, sheets) {
  const { clientSheetId, bypassCache, _forceJobsReadMode, _forceStage1ReadMode } = req.body;
  if (!clientSheetId) return res.status(400).json({ success: false, error: "Missing clientSheetId" });
  const callerSession = req._liveSessionUser || req.sessionUser || getSessionUser(req);
  const isAdmin = Boolean(!callerSession?.isReadOnly && (callerSession?.isAdmin || callerSession?.role === "Admin"));
  try {
    const sheetIdClean = unwrapSheetId(extractSheetIdFromUrl(clientSheetId) || clientSheetId);
    const sbCtx = await resolveSupabaseSheetContext({
      spreadsheetId: sheetIdClean,
      clientName: req.body?.clientName || "",
    }).catch(() => null);
    const effStage1Mode = _forceStage1ReadMode || sbCtx?.stage1ReadMode || "legacy_grid";
    const useRelationalReads =
      _forceJobsReadMode === "relational"
        ? true
        : _forceJobsReadMode === "grid"
          ? false
          : Boolean(sbCtx?.jobsMode === "relational" && sbCtx?.jobsReadMode === "relational");
    const cacheKey = (_forceJobsReadMode || _forceStage1ReadMode)
      ? `pulse:pma:retainer_jobs:${sheetIdClean}:probe:${_forceJobsReadMode || "def"}:${effStage1Mode}`
      : `pulse:pma:retainer_jobs:${sheetIdClean}`;

    const result = await resolvePortalCache({
      cacheKey,
      bypassCache: Boolean(bypassCache || _forceJobsReadMode || _forceStage1ReadMode),
      l1TtlSecs: 120,
      redisTtlSecs: _forceJobsReadMode ? 10 : 86400,
      isValidPayload: (c) => Boolean(c && c._schemaV === 2 && Array.isArray(c.jobs)),
      fetchFreshFn: async () => {
        const tki = sbCtx?.clientId ? await loadTenantKeyInfo(sbCtx.clientId).catch(() => null) : null;
        const currMeta = resolveRetainerCurrencyMeta_(tki);
        const attachTenantMeta_ = (payload, fallbackAccountingTool = "None") => {
          const effAccountingTool = tki?.accounting_tool || fallbackAccountingTool || "None";
          const defaultVat =
            tki && tki.vat_rate !== undefined && tki.vat_rate !== null
              ? Number(tki.vat_rate) > 0
                ? "Yes"
                : "No"
              : "Yes";
          return {
            ...payload,
            _schemaV: 2,
            currencySymbol: currMeta.currencySymbol,
            currencyCode: currMeta.currencyCode,
            thousandsSeparator: currMeta.thousandsSeparator,
            hasAccountingIntegration: hasActiveAccountingIntegration(effAccountingTool),
            defaultVat,
          };
        };

        let rows = [];
        let pipeRows = [];
        let sharedAccountingTool = "None";
        let usedRelationalReadPath = false;
        let relBundle = null;
        if (useRelationalReads && sbCtx?.clientId) {
          relBundle = await preloadClientRelationalJobsBundle(sbCtx, {
            includeConfirmed: true,
            includePipeline: true,
          }).catch(() => null);
          const isPureRel = Boolean(
            sbCtx.phase8Mode === "pure_relational" ||
            sbCtx.phase9CalcMode === "pure_relational" ||
            sbCtx.gridStorageRetired
          );
          if (
            relBundle &&
            (isPureRel || (relBundle.tabHeaders?.Confirmed && Object.keys(relBundle.tabHeaders.Confirmed).length > 0))
          ) {
            if (effStage1Mode === "pure_entity") {
              return attachTenantMeta_(buildRetainerJobsDirectFromBundle(relBundle));
            }
            rows = buildRelationalFormattedTabRowsFromBundle(relBundle, "Confirmed", { maxColLimit: 107 }).rows;
            pipeRows = buildRelationalFormattedTabRowsFromBundle(relBundle, "Pipeline", { maxColLimit: 108 }).rows;
            usedRelationalReadPath = true;
          }
        }
        if (!usedRelationalReadPath) {
          const shared = await getSharedClientConfirmedAndKeyInfo(sheets, sheetIdClean, {
            includePipeline: true,
            bypassCache: Boolean(bypassCache),
          });
          rows = shared.confRows || [];
          pipeRows = shared.pipeRows || [];
          sharedAccountingTool = shared.accountingTool || "None";
        }
        const retainerJobs = retFindRetainerJobs(rows, { onlyActiveOrRecentlyEnded: false });
        const relLookup =
          usedRelationalReadPath && relBundle?.relLookup
            ? relBundle.relLookup
            : await getClientRelationalJobsLookup(sbCtx || sbCtx?.clientName || req.body?.clientName || "").catch(() => null);

        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);

        const colVal = (row, idx) => (row[idx] !== undefined && row[idx] !== null ? String(row[idx]).trim() : "");
        const buildRowData = (rowNum, row, isParent, relJob = null, parentRowNumRef = null) => {
          const offset = relJob?.id
            ? Math.max(0, Number(rowNum) - Number(parentRowNumRef != null ? parentRowNumRef : rowNum))
            : 0;
          const period = relJob?.id
            ? (relLookup?.retainerPeriodsByJobOffset?.get(`${relJob.id}:${offset}`) || null)
            : null;
          return {
            rowNum, isParent,
            ...(relJob ? { jobUuid: relJob.id, retainerSeriesId: relJob.retainer_series_id || period?.retainer_series_id || null } : {}),
            ...(period ? { retainerPeriodId: period.id, ...(period.retainer_series_id ? { retainerSeriesId: period.retainer_series_id } : {}) } : {}),
            client: colVal(row, 0), jobName: colVal(row, 1), projectCode: colVal(row, 2),
            revenue: colVal(row, 32), directCosts: colVal(row, 33), vat: colVal(row, 34),
            projectRetainer: colVal(row, 35), startDate: colVal(row, 37), endDate: colVal(row, 38),
            unevenSplit: colVal(row, 30),
            invoiceSlots: [1, 2, 3].map(n => {
              const base = n === 1 ? 41 : n === 2 ? 48 : 55;
              const relInv = relJob?.id
                ? (relLookup?.invoicesByJobRowSlot?.get(`${relJob.id}:${offset}:${n - 1}`) || null)
                : null;
              return {
                slotNum: n, amount: colVal(row, base), ref: colVal(row, base + 1), sentDate: colVal(row, base + 2),
                daysToPay: colVal(row, base + 3), status: colVal(row, base + 4),
                ...(relInv ? { invoiceUuid: relInv.id } : {}),
              };
            }),
            expenseSlots: [1, 2, 3].map(n => {
              const base = n === 1 ? 75 : n === 2 ? 82 : 89;
              const relExp = relJob?.id
                ? (relLookup?.expensesByJobRowSlot?.get(`${relJob.id}:${offset}:${n - 1}`) || null)
                : null;
              return {
                slotNum: n,
                description: colVal(row, base),
                amount: colVal(row, base + 1),
                vat: colVal(row, base + 2),
                date: colVal(row, base + 3),
                daysToPay: colVal(row, base + 4),
                status: canonicalizeExpenseStatus(colVal(row, base + 5)),
                transactionId: colVal(row, base + 6),
                ...(relExp ? { expenseUuid: relExp.id, accountingDirectCostId: relExp.accounting_direct_cost_id || null } : {}),
              };
            }),
          };
        };

        const jobs = retainerJobs.map(job => {
          const rawEnd = colVal(job.parentRow, 38);
          const isNoEnd = isNoEndDateSentinel(rawEnd);
          const isCompleted = Boolean(!isNoEnd && job.endDate && job.endDate < todayStart);
          const relJob = relLookup?.jobsByTabAndRow?.get(`confirmed:${job.parentRowNum}`) || null;
          const jobPeriods = relJob?.id ? (relLookup?.retainerPeriodsByJobId?.get(relJob.id) || []) : [];
          const parentPeriod = relJob?.id
            ? (relLookup?.retainerPeriodsByJobOffset?.get(`${relJob.id}:1`) ||
               jobPeriods.find((p) => Number(p.period_index) === 0) ||
               jobPeriods[0] ||
               null)
            : null;
          return {
            client: job.client, jobName: job.jobName, projectCode: job.projectCode,
            revenue: job.revenue,
            directCosts: String(job.parentRow?.[33] || "").trim(),
            vat: job.vat,
            projectRetainer: job.projectRetainer,
            leadSrc: String(job.parentRow?.[4] || "").trim(),
            prodLine: String(job.parentRow?.[36] || "").trim(),
            startDate: colVal(job.parentRow, 37),
            endDate: rawEnd,
            noEndDate: isNoEnd,
            parentRowNum: job.parentRowNum,
            ...(relJob ? { jobUuid: relJob.id, retainerSeriesId: relJob.retainer_series_id || parentPeriod?.retainer_series_id || null } : {}),
            ...(parentPeriod ? { retainerPeriodId: parentPeriod.id } : {}),
            isCompleted,
            isVariableRetainer: false,
            rows: [buildRowData(job.parentRowNum, job.parentRow, true, relJob, job.parentRowNum)]
              .concat(job.childRows.map(cr => buildRowData(cr.rowNum, cr.row, false, relJob, job.parentRowNum))),
          };
        });

        const varSeriesList = retFindVariableRetainerSeries(rows);
        for (const series of varSeriesList) {
          const isCompleted = Boolean(!series.noEndDate && series.endDateObj && series.endDateObj < todayStart);
          const firstMonth = series.months.find((m) => m.startDate) || series.months[0];
          const firstRelJob = firstMonth ? (relLookup?.jobsByTabAndRow?.get(`confirmed:${firstMonth.rowNum}`) || null) : null;
          const monthRows = series.months.map((m) => {
            const mRelJob = relLookup?.jobsByTabAndRow?.get(`confirmed:${m.rowNum}`) || null;
            const baseData = buildRowData(m.rowNum, m.row, true, mRelJob, m.rowNum);
            const extraExpSlots = [];
            for (const ov of m.overflowRows) {
              const ovOffset = Number(ov.rowNum) - Number(m.rowNum);
              for (let s = 1; s <= 3; s++) {
                const b = s === 1 ? 75 : s === 2 ? 82 : 89;
                const d = colVal(ov.row, b);
                const a = colVal(ov.row, b + 1);
                const tid = colVal(ov.row, b + 6);
                if (d || a || tid) {
                  const relExp = mRelJob?.id
                    ? relLookup?.expensesByJobRowSlot?.get(`${mRelJob.id}:${ovOffset}:${s - 1}`) || null
                    : null;
                  extraExpSlots.push({
                    rowNum: ov.rowNum,
                    slotNum: s,
                    description: d,
                    amount: a,
                    vat: colVal(ov.row, b + 2),
                    date: colVal(ov.row, b + 3),
                    daysToPay: colVal(ov.row, b + 4),
                    status: canonicalizeExpenseStatus(colVal(ov.row, b + 5)),
                    transactionId: tid,
                    ...(relExp ? { expenseUuid: relExp.id, accountingDirectCostId: relExp.accounting_direct_cost_id || null } : {}),
                  });
                }
              }
            }
            return {
              ...baseData,
              overflowRowNums: m.overflowRows.map(o => o.rowNum),
              isRevOverridden: Boolean(m.vrMeta?.overrideRev),
              isDcOverridden: Boolean(m.vrMeta?.overrideDc),
              varRetainerMeta: m.vrMeta,
              expenseSlots: [
                ...baseData.expenseSlots.map(s => ({ ...s, rowNum: m.rowNum })),
                ...extraExpSlots,
              ],
            };
          });

          jobs.push(/** @type {any} */ ({
            client: series.client,
            jobName: series.seriesName,
            seriesName: series.seriesName,
            projectCode: series.projectCode,
            revenue: `£${Number(series.baseRev || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            directCosts: `£${Number(series.baseDC || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
            baseRevenue: series.baseRev,
            baseDirectCosts: series.baseDC,
            sendDay: series.sendDay,
            startDate: firstMonth ? colVal(firstMonth.row, 37) : "",
            endDate: series.endDate,
            noEndDate: series.noEndDate,
            vat: series.vat,
            projectRetainer: "Retainer",
            leadSrc: series.leadSrc || "",
            prodLine: series.prodLine || "",
            parentRowNum: firstMonth ? firstMonth.rowNum : 2,
            ...(firstRelJob ? { jobUuid: firstRelJob.id, retainerSeriesId: firstRelJob.retainer_series_id || null } : {}),
            isCompleted,
            isVariableRetainer: true,
            rows: monthRows,
          }));
        }

        jobs.sort((a, b) => {
          const ca = String(a.client || "").toLowerCase();
          const cb = String(b.client || "").toLowerCase();
          if (ca !== cb) return ca.localeCompare(cb);
          return String(a.jobName || "").toLowerCase().localeCompare(String(b.jobName || "").toLowerCase());
        });

        const { pipelineJobs, existingClients } = buildPipelineJobsAndClientsFromRows_(jobs, pipeRows, relLookup);

        return attachTenantMeta_(
          {
            success: true,
            jobs,
            pipelineJobs,
            existingClients,
            jobsReadMode: usedRelationalReadPath ? "relational" : "grid",
          },
          sharedAccountingTool
        );
      },
    });

    return res.status(200).json(result.data);
  } catch (err) {
    console.error("❌ get_retainer_jobs error:", err);
    return res.status(500).json({
      success: false,
      error: isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed loading retainers."),
    });
  }
}

export async function resolveRetainerAnchor_(sheetIdClean, {
  clientName = "",
  jobUuid = null,
  retainerSeriesId = null,
  retainerPeriodId = null,
  fallbackParentRowNum = null,
  fallbackRowNum = null,
  fallbackClient = "",
  fallbackJobName = "",
} = {}) {
  let slotAnchor = null;
  if (retainerPeriodId || retainerSeriesId) {
    slotAnchor = await resolveAuthoritativeSlotItemAnchor({
      spreadsheetId: sheetIdClean,
      clientName,
      entityType: retainerPeriodId ? "retainer_period" : "retainer_series",
      retainerPeriodId,
      retainerSeriesId,
      expectedTabName: "Confirmed",
      fallbackRowNum: fallbackRowNum || fallbackParentRowNum,
    }).catch(() => null);
  }
  let jobAnchor = null;
  const effJobUuid = jobUuid || slotAnchor?.jobUuid || null;
  if (effJobUuid) {
    jobAnchor = await resolveAuthoritativeJobAnchor({
      spreadsheetId: sheetIdClean,
      clientName,
      jobUuid: effJobUuid,
      expectedTabName: "Confirmed",
      fallbackRowNum: fallbackParentRowNum || fallbackRowNum || slotAnchor?.parentRowNum,
    }).catch(() => null);
  }
  const fbParent = parseInt(fallbackParentRowNum, 10);
  const fbRow = parseInt(fallbackRowNum, 10);
  return {
    parentRowNum: jobAnchor?.parentRowNum || slotAnchor?.parentRowNum || (isNaN(fbParent) ? null : fbParent),
    rowNum: slotAnchor?.rowNum || jobAnchor?.parentRowNum || (isNaN(fbRow) ? null : fbRow),
    client: jobAnchor?.customerName || fallbackClient,
    jobName: jobAnchor?.jobName || fallbackJobName,
    jobUuid: effJobUuid || null,
    retainerPeriodId: slotAnchor?.retainerPeriodId || retainerPeriodId || null,
    retainerSeriesId: slotAnchor?.retainerSeriesId || retainerSeriesId || null,
  };
}
