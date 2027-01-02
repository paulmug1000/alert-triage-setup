import React, { useState, useMemo, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../utils/searchHelpers";
import Spinner from "../Spinner";
import DeferredSearchInput from "../DeferredSearchInput";
import PlaceholderChoiceModal from "../PlaceholderChoiceModal";
import dynamic from "next/dynamic";
const PlaceInvoiceModal = dynamic(() => import("../PlaceInvoiceModal"), { ssr: false });
import RetainerSplitInvoiceModal from "../RetainerSplitInvoiceModal";
import PmaJobModalHost from "../jobs/PmaJobModalHost";
import PortalInvoiceDetailModal from "../portal/PortalInvoiceDetailModal";
import PortalDirectCostDetailModal from "../portal/PortalDirectCostDetailModal";
import { isAutoPlaceholder } from "../PlaceholderPill";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile } from "../../hooks/useMobileVisualViewport";
import { useOptionalAppGlobals } from "../../hooks/useAppGlobals";
import { useTriage } from "../../contexts/TriageContext";
import { useAuth } from "../../hooks/useAuth";
import { formatClientNameDisplay } from "../../utils/noClientNameHelpers";
import { formatMoney as formatDeepMoney, parseMoney } from "../../services/deepDiveHelper";
import {
  isPlaceholderExpense,
  isPlaceholderInvoice,
  sanitizeSpreadsheetTerms,
  hasActiveCrmIntegration,
  isCrmDrivenTab,
  getCrmDisplayName,
  getRetainerRowMonthLabel,
  resolveFixedRetainerPeriodTargetRevenue,
  resolveFixedRetainerPeriodTargetDirectCosts,
} from "../../utils/helpers";
import { evaluateRetainerDirectCostPlacementPrompt } from "../../utils/retainerPlacementPromptHelpers";
import { canUserOverrideCrm } from "../../utils/crmSyncPermissions";
import { formatInvoiceDateDdMmmYy } from "../../utils/portalInvoicesHelpers";
import {
  groupAssignmentJobsForDisplay,
  getVisibleVarSeriesMonths,
  toAssignmentMonthKey,
  computeReplacedBlankForecastDeduction,
} from "../../utils/jobItemsHelpers";
import {
  scoreOptionAJobCandidate,
  findTopOptionAJobMatch,
  getPotentialMatchBadgeThreshold,
} from "../../utils/invoiceJobMatchScoring";
import { describeLearnedCandidateBadge } from "../../utils/matchingLearningEngine";
import { toast } from "../../utils/toastManager";

export { scoreOptionAJobCandidate, findTopOptionAJobMatch };

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function formatPulseShortDate(val) {
  const f = formatInvoiceDateDdMmmYy(val);
  if (!f || f === "—") return "";
  return f.replace(/^0(\d-)/, "$1");
}

function formatJobDatesCompact(job) {
  const start = formatPulseShortDate(job?.startDate);
  const rawEnd = String(job?.endDate || "").trim();
  const isNoEnd = Boolean(job?.noEndDate || /^no\s+end\s+date$/i.test(rawEnd) || /^ongoing$/i.test(rawEnd));
  const end = isNoEnd ? "No end date" : formatPulseShortDate(rawEnd);
  if (start && end) return `${start} – ${end}`;
  return start || end || "—";
}

function resolveJobTypeBadge(job) {
  const pr = String(job?.projectRetainer || "").trim().toLowerCase();
  const isVar = Boolean(job?.isVariableRetainer || job?.isVariableRetainerSeries);
  if (isVar) return { label: "Retainer (var)", bg: "#f3e8ff", color: "#6b21a8", border: "#d8b4fe" };
  if (pr.includes("retainer") || job?.isRetainer) return { label: "Retainer", bg: "#eff6ff", color: "#1d4ed8", border: "#bfdbfe" };
  return { label: "Project", bg: "#f1f5f9", color: "#475569", border: "#cbd5e1" };
}

function getStatusPillStyle(status = "") {
  const s = String(status || "").trim().toLowerCase();
  if (s === "paid") return { bg: "#dcfce7", color: "#166534", border: "#bbf7d0" };
  if (s.includes("part")) return { bg: "#fef3c7", color: "#92400e", border: "#fde68a" };
  if (s === "overdue" || s === "late") return { bg: "#fee2e2", color: "#991b1b", border: "#fecaca" };
  if (s === "sent" || s === "received" || s === "authorised" || s === "approved") {
    return { bg: "#eff6ff", color: "#1d4ed8", border: "#bfdbfe" };
  }
  if (s === "draft") return { bg: "#f1f5f9", color: "#475569", border: "#cbd5e1" };
  return { bg: "#f8fafc", color: "#475569", border: "#e2e8f0" };
}

function adaptPortalJobForAssignment(job) {
  if (!job || typeof job !== "object") return job;
  if (Array.isArray(job.rows) && job.rows.length > 0) return job;

  const parentRowNum = Number(job.rowNumber || job.rowNum || 0) || 1;
  const rowsByNum = new Map();
  const ensureRow = (rn, isParent = false) => {
    if (!rowsByNum.has(rn)) {
      rowsByNum.set(rn, {
        rowNum: rn,
        isParent,
        client: job.client || "",
        jobName: job.jobName || "",
        projectCode: job.projectCode || "",
        projectRetainer: job.projectRetainer || "",
        isVariableRetainer: Boolean(job.isVariableRetainer),
        varRetainerMeta: job.varRetainerMeta || null,
        splitStr: job.splitStr || "",
        revenue: job.revenue ?? job.revNum ?? 0,
        rechargedExpenses: job.rechargedExpenses ?? 0,
        directCosts: job.directCosts ?? job.dcNum ?? 0,
        startDate: job.startDate || "",
        endDate: job.endDate || "",
        noEndDate: Boolean(job.noEndDate),
        tabName: job.tabName || job.type || "Confirmed",
        externalSheetLinks: job.externalSheetLinks || undefined,
        invoiceSlots: [],
        expenseSlots: [],
      });
    }
    return rowsByNum.get(rn);
  };

  ensureRow(parentRowNum, true);
  for (const crn of Array.isArray(job.childRowNumbers) ? job.childRowNumbers : []) {
    const n = Number(crn);
    if (n > 0) ensureRow(n, false);
  }
  for (const inv of Array.isArray(job.invoices) ? job.invoices : []) {
    if (!inv) continue;
    const rn = Number(inv.childRowNum || inv.rowNum || parentRowNum) || parentRowNum;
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
  for (const exp of Array.isArray(job.directExpenses) ? job.directExpenses : []) {
    if (!exp) continue;
    const rn = Number(exp.childRowNum || exp.rowNum || parentRowNum) || parentRowNum;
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

  return {
    ...job,
    rows: Array.from(rowsByNum.values()).sort((a, b) => a.rowNum - b.rowNum),
  };
}

function getJobKey(job) {
  if (!job) return "";
  if (job.isVariableRetainerSeries) return job.seriesKey || `${job.client}-${job.seriesName}`;
  return String(job.id || job.jobUuid || `${job.type || "Confirmed"}-${job.rowNumber || job.rowNum || ""}-${job.client || ""}-${job.jobName || ""}`);
}

function getManualPlaceholdersForJob(itemType, job, thousandsSeparator = ",") {
  if (!job) return [];
  if (itemType === "invoice") {
    const slots = Array.isArray(job.invoices) ? job.invoices : [];
    return slots
      .filter((s) => {
        if (!s) return false;
        const ref = String(s.ref || "").trim();
        const st = String(s.status || "").trim();
        const amt = parseMoney(s.amount, thousandsSeparator) || 0;
        const isAuto = isAutoPlaceholder(ref);
        if (isAuto) return false;
        const isManualPh =
          isPlaceholderInvoice(ref, st) ||
          ref.toUpperCase().startsWith("MANUAL") ||
          (!ref && Math.abs(amt) >= 0.005);
        const isBlankStatusForecast = Boolean(ref && !st);
        return isManualPh || isBlankStatusForecast;
      })
      .map((s) => {
        const ref = String(s.ref || "").trim();
        const st = String(s.status || "").trim();
        return {
          ...s,
          _isBlankStatusRef: Boolean(ref && !isAutoPlaceholder(ref) && !st),
        };
      });
  }
  const slots = Array.isArray(job.directExpenses) ? job.directExpenses : [];
  return slots
    .filter((s) => {
      if (!s) return false;
      const appId = String(s.appId || "").trim();
      const desc = String(s.desc ?? s.description ?? "").trim();
      const st = String(s.status || "").trim();
      const amt = parseMoney(s.amount, thousandsSeparator) || 0;
      const isAuto = isAutoPlaceholder(appId) || (!appId && /^placeholder/i.test(desc));
      if (isAuto) return false;
      const isBlankStatusForecast = Boolean(appId && !st);
      return isPlaceholderExpense(appId, desc, st) || (!appId && Math.abs(amt) >= 0.005) || isBlankStatusForecast;
    })
    .map((s) => {
      const appId = String(s.appId || "").trim();
      const st = String(s.status || "").trim();
      return {
        ...s,
        _isBlankStatusRef: Boolean(appId && !isAutoPlaceholder(appId) && !st),
      };
    });
}

function resolveJobInvoicedExclDrafts(job, thousandsSep = ",") {
  let total = 0;
  for (const inv of job?.invoices || []) {
    if (!inv) continue;
    const ref = String(inv.ref || "").trim();
    const st = String(inv.status || "").trim().toLowerCase();
    if (ref && !isPlaceholderInvoice(ref, st) && st !== "draft") {
      total += parseMoney(inv.amount, thousandsSep) || 0;
    }
  }
  return ROUND2(total);
}

function resolveJobCommittedDirectCosts(job, thousandsSep = ",") {
  let total = 0;
  for (const exp of job?.directExpenses || []) {
    if (!exp) continue;
    const appId = String(exp.appId || "").trim();
    const desc = String(exp.desc ?? exp.description ?? "").trim();
    const st = String(exp.status || "").trim();
    if (!isPlaceholderExpense(appId, desc, st) && st.toLowerCase() !== "draft") {
      total += parseMoney(exp.amount, thousandsSep) || 0;
    }
  }
  return ROUND2(total);
}

function computeJobMetrics(itemType, job, thousandsSeparator) {
  const revAmount = ROUND2((parseMoney(job.revenue, thousandsSeparator) || 0) + (parseMoney(job.rechargedExpenses, thousandsSeparator) || 0));
  if (itemType === "invoice") {
    const committedAmount = resolveJobInvoicedExclDrafts(job, thousandsSeparator);
    return {
      revenueAmount: revAmount,
      limitAmount: revAmount,
      committedAmount,
      remainingAmount: ROUND2(revAmount - committedAmount),
    };
  }
  const dcBudget = parseMoney(job.directCosts, thousandsSeparator) || 0;
  const committedAmount = resolveJobCommittedDirectCosts(job, thousandsSeparator);
  return {
    revenueAmount: revAmount,
    limitAmount: dcBudget,
    committedAmount,
    remainingAmount: ROUND2(dcBudget - committedAmount),
  };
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

export function getFixedRetainerPeriodRows(rawJob, itemType = "invoice", thousandsSeparator = ",") {
  const job = adaptPortalJobForAssignment(rawJob);
  if (!job) return [];
  const isFixedRetainer = Boolean(
    (job.isRetainer || String(job.projectRetainer || "").toLowerCase().includes("retainer")) &&
      !job.isVariableRetainer &&
      !job.isVariableRetainerSeries
  );
  if (!isFixedRetainer) return [];
  if (!Array.isArray(job.rows) || job.rows.length === 0) return [];

  const parentHasSlots =
    (job.rows[0].invoiceSlots?.length || 0) > 0 || (job.rows[0].expenseSlots?.length || 0) > 0;
  const rawPeriodRows =
    job.rows.length > 1 && !parentHasSlots ? job.rows.slice(1) : job.rows;

  const baseMonthlyLimit =
    itemType === "invoice"
      ? parseMoney(job.revenue, thousandsSeparator) || 0
      : parseMoney(job.directCosts, thousandsSeparator) || 0;

  const retainerPeriodsList = Array.isArray(job.retainerPeriods)
    ? job.retainerPeriods
    : Array.isArray(job.retainer_periods)
      ? job.retainer_periods
      : [];
  const jobExtraObj =
    job.extraFields ||
    job.extra_fields ||
    (job.periodRevenueOverrides || job.periodDirectCostOverrides
      ? {
          ...(job.periodRevenueOverrides ? { _periodRevenueOverrides: job.periodRevenueOverrides } : {}),
          ...(job.periodDirectCostOverrides ? { _periodDirectCostOverrides: job.periodDirectCostOverrides } : {}),
        }
      : null);

  return rawPeriodRows.map((r, pIdx) => {
    const monthLabel = getRetainerRowMonthLabel(r, pIdx, job) || `Month ${pIdx + 1}`;
    const slotDate = r.invoiceSlots?.[0]?.sentDate || r.expenseSlots?.[0]?.date || "";
    const monthKey = toAssignmentMonthKey(slotDate) || projectYmOffset(job.startDate, pIdx);
    const periodRow =
      retainerPeriodsList.find((p) => Number(p?.periodIndex ?? p?.period_index) === pIdx) || null;
    const rowOffset = job.rows.length > 1 && !parentHasSlots ? pIdx + 1 : 0;

    if (itemType === "invoice") {
      const slots = Array.isArray(r.invoiceSlots) ? r.invoiceSlots : [];
      const hasReal = slots.some((s) => isInvoiceSlotReal(s));
      let committedAmount = 0;
      let rowRecharged = 0;
      let slotForecastAmt = 0;
      for (const s of slots) {
        if (!s) continue;
        const amt = parseMoney(s.amount, thousandsSeparator) || 0;
        const ref = String(s.ref || "").trim();
        const st = String(s.status || "").trim().toLowerCase();
        if (!isAutoPlaceholder(ref)) {
          rowRecharged += parseMoney(s.ofWhichRechgd, thousandsSeparator) || 0;
        }
        if (isInvoiceSlotReal(s) && st !== "draft") {
          committedAmount += amt;
        } else if (!hasReal && !isInvoiceSlotReal(s)) {
          slotForecastAmt += amt;
        }
      }
      committedAmount = ROUND2(committedAmount);
      const revTarget = resolveFixedRetainerPeriodTargetRevenue({
        baseMonthlyRevenue: baseMonthlyLimit,
        rowInterval: 1,
        period: periodRow,
        jobExtraFields: jobExtraObj,
        periodIndex: pIdx,
        rowOffset,
        periodYm: monthKey,
      });
      const limitAmount = ROUND2(
        revTarget.isOverridden
          ? revTarget.targetRevenue + rowRecharged
          : !hasReal && slotForecastAmt > baseMonthlyLimit
            ? slotForecastAmt
            : baseMonthlyLimit + rowRecharged
      );
      return {
        row: r,
        rowNum: r.rowNum,
        periodIndex: pIdx,
        monthLabel,
        monthKey,
        hasReal,
        limitAmount,
        committedAmount,
        remainingAmount: ROUND2(limitAmount - committedAmount),
      };
    }

    const slots = Array.isArray(r.expenseSlots) ? r.expenseSlots : [];
    const hasReal = slots.some((s) => isExpenseSlotReal(s));
    let committedAmount = 0;
    for (const s of slots) {
      if (!s) continue;
      const st = String(s.status || "").trim().toLowerCase();
      if (isExpenseSlotReal(s) && st !== "draft") {
        committedAmount += parseMoney(s.amount, thousandsSeparator) || 0;
      }
    }
    committedAmount = ROUND2(committedAmount);
    const invSlots = Array.isArray(r.invoiceSlots) ? r.invoiceSlots : [];
    const hasActivePeriodInvoice =
      rowOffset === 0 ||
      invSlots.some((s) => isInvoiceSlotReal(s) || Math.abs(parseMoney(s?.amount, thousandsSeparator) || 0) > 0.005);
    const dcTarget = resolveFixedRetainerPeriodTargetDirectCosts({
      baseMonthlyDirectCosts: baseMonthlyLimit,
      rowInterval: 1,
      hasActivePeriodInvoice,
      period: periodRow,
      jobExtraFields: jobExtraObj,
      periodIndex: pIdx,
      rowOffset,
      periodYm: monthKey,
    });
    const limitAmount = ROUND2(dcTarget.isOverridden ? dcTarget.targetDirectCosts : baseMonthlyLimit);
    return {
      row: r,
      rowNum: r.rowNum,
      periodIndex: pIdx,
      monthLabel,
      monthKey,
      hasReal,
      limitAmount,
      committedAmount,
      remainingAmount: ROUND2(limitAmount - committedAmount),
    };
  });
}

export function computeAssignmentEntryMetrics(
  itemType,
  entry,
  matchingMonthKeys = null,
  thousandsSeparator = ","
) {
  if (!entry) {
    return {
      isRecurringMonthly: false,
      focusMonthLabel: "",
      revenueAmount: 0,
      limitAmount: 0,
      committedAmount: 0,
      remainingAmount: 0,
      openPeriodRows: [],
      totalPeriodCount: 0,
    };
  }

  // Case A: Variable retainer series
  if (entry.isVariableRetainerSeries) {
    const months = Array.isArray(entry.varSeriesMonths) ? entry.varSeriesMonths : [];
    const evaluated = months.map((m) => {
      const mMetrics = computeJobMetrics(itemType, m, thousandsSeparator);
      const mKey = toAssignmentMonthKey(m.rows?.[0]?.startDate || m.startDate);
      const mLabel = getRetainerRowMonthLabel(m.rows?.[0] || m, 0, m) || "";
      return { m, mKey, mLabel, mMetrics };
    });
    const matchedOpen = evaluated.find(
      (e) => e.mKey && matchingMonthKeys?.has(e.mKey) && e.mMetrics.remainingAmount > 0.005
    );
    const matchedAny = evaluated.find((e) => e.mKey && matchingMonthKeys?.has(e.mKey));
    const earliestOpen = evaluated.find((e) => e.mMetrics.remainingAmount > 0.005);
    const latest = evaluated[evaluated.length - 1] || null;
    const focus = matchedOpen || matchedAny || earliestOpen || latest;
    const anyRemaining = evaluated.some((e) => e.mMetrics.remainingAmount > 0.005);
    if (!focus) {
      return {
        isRecurringMonthly: true,
        focusMonthLabel: "",
        revenueAmount: 0,
        limitAmount: 0,
        committedAmount: 0,
        remainingAmount: 0,
        openPeriodRows: [],
        totalPeriodCount: 0,
      };
    }
    return {
      isRecurringMonthly: true,
      focusMonthLabel: focus.mLabel,
      revenueAmount: focus.mMetrics.revenueAmount,
      limitAmount: focus.mMetrics.limitAmount,
      committedAmount: focus.mMetrics.committedAmount,
      remainingAmount: anyRemaining
        ? focus.mMetrics.remainingAmount > 0.005
          ? focus.mMetrics.remainingAmount
          : 0.01
        : focus.mMetrics.remainingAmount,
      openPeriodRows: [],
      totalPeriodCount: evaluated.length,
    };
  }

  // Case B: Fixed retainer with period rows
  const periodRows = getFixedRetainerPeriodRows(entry, itemType, thousandsSeparator);
  if (periodRows.length > 0) {
    const matchedOpen = periodRows.find(
      (p) => p.monthKey && matchingMonthKeys?.has(p.monthKey) && p.remainingAmount > 0.005
    );
    const matchedAny = periodRows.find((p) => p.monthKey && matchingMonthKeys?.has(p.monthKey));
    const latest = periodRows[periodRows.length - 1];
    const anyOpen = periodRows.some((p) => p.remainingAmount > 0.005);
    const earliestOpen = periodRows.find((p) => p.remainingAmount > 0.005);
    const focusPeriod =
      matchedOpen ||
      matchedAny ||
      (latest.remainingAmount > 0.005 || !anyOpen ? latest : earliestOpen || latest);
    const monthlyRev = ROUND2(parseMoney(entry.revenue, thousandsSeparator) || 0);
    return {
      isRecurringMonthly: true,
      focusMonthLabel: focusPeriod.monthLabel,
      revenueAmount: monthlyRev,
      limitAmount: focusPeriod.limitAmount,
      committedAmount: focusPeriod.committedAmount,
      remainingAmount: focusPeriod.remainingAmount,
      openPeriodRows: periodRows.filter((p) => !p.hasReal),
      totalPeriodCount: periodRows.length,
    };
  }

  // Case C: Standard project
  const projMetrics = computeJobMetrics(itemType, entry, thousandsSeparator);
  return {
    isRecurringMonthly: false,
    focusMonthLabel: "",
    ...projMetrics,
    openPeriodRows: [],
    totalPeriodCount: 0,
  };
}

function isInvoiceSlotReal(inv) {
  const ref = String(inv?.ref || "").trim();
  const st = String(inv?.status || "").trim();
  return Boolean(ref && !isPlaceholderInvoice(ref, st) && !isAutoPlaceholder(ref));
}

function isExpenseSlotReal(exp) {
  const appId = String(exp?.appId || "").trim();
  const desc = String(exp?.desc ?? exp?.description ?? "").trim();
  const st = String(exp?.status || "").trim();
  return Boolean((appId || desc) && !isPlaceholderExpense(appId, desc, st) && !isAutoPlaceholder(appId));
}

function findMatchingPortalDetailItem(kind, slot, allItemsById) {
  if (!slot || !allItemsById) return null;
  const list = allItemsById instanceof Map ? Array.from(allItemsById.values()) : Object.values(allItemsById);
  if (kind === "invoice") {
    const targetRef = String(slot.ref || "").replace(/^#/, "").trim().toLowerCase();
    const targetUuid = String(slot.invoiceUuid || "").trim();
    return (
      list.find((it) => {
        if (!it) return false;
        if (targetUuid && String(it.invoiceUuid || it.id || "").trim() === targetUuid) return true;
        const r1 = String(it.rawAccountingInvoiceNo || it.invoiceNo || "").replace(/^#/, "").trim().toLowerCase();
        return Boolean(targetRef && r1 && r1 === targetRef);
      }) || null
    );
  }
  const targetApp = String(slot.appId || slot.transactionId || "").trim().toLowerCase();
  const targetUuid = String(slot.expenseUuid || "").trim();
  return (
    list.find((it) => {
      if (!it) return false;
      if (targetUuid && String(it.expenseUuid || it.id || "").trim() === targetUuid) return true;
      const a1 = String(it.rawAppId || it.appId || "").trim().toLowerCase();
      return Boolean(targetApp && a1 && a1 === targetApp);
    }) || null
  );
}

function buildCompactSlotChip(kind, slot, currencySymbol, thousandsSeparator) {
  const amt = parseMoney(slot?.amount, thousandsSeparator) || 0;
  if (kind === "invoice") {
    const ref = String(slot?.ref || "").trim();
    const isAuto = isAutoPlaceholder(ref);
    const isPh = isAuto || isPlaceholderInvoice(ref, slot?.status) || !ref;
    const label = isAuto ? "Est." : isPh ? (ref || "Est.") : `#${ref.replace(/^#/, "")}`;
    return {
      label: `${label} ${formatDeepMoney(amt, 0, currencySymbol, thousandsSeparator)}`,
      isPh,
      isAuto,
      status: String(slot?.status || "").trim(),
    };
  }
  const appId = String(slot?.appId || "").trim();
  const desc = String(slot?.desc ?? slot?.description ?? "").trim();
  const isAuto = isAutoPlaceholder(appId) || (!appId && /^placeholder/i.test(desc));
  const isPh = isAuto || isPlaceholderExpense(appId, desc, slot?.status) || (!appId && !desc);
  const shortDesc = desc.length > 14 ? `${desc.slice(0, 13)}…` : desc;
  const label = isAuto ? "Est." : isPh ? "Est." : (shortDesc || `#${appId.slice(0, 8)}`);
  return {
    label: `${label} ${formatDeepMoney(amt, 0, currencySymbol, thousandsSeparator)}`,
    isPh,
    isAuto,
    status: String(slot?.status || "").trim(),
  };
}

/**
 * Reusable unified Job Assignment Workspace.
 * Used embedded inside UnassignedItemsModal (desktop split view + mobile step 2)
 * and standalone inside OptionAJobAssignModal.
 */
export function JobAssignmentWorkspace({
  isOpen = true,
  embedded = false,
  itemType = "invoice",
  items = [],
  preselectedJob = null,
  jobsById = {},
  allItemsById = null,
  clientId = "",
  clientName = "",
  crmTool = "None",
  crmDrives = "NA",
  currencySymbol = "£",
  thousandsSeparator = ",",
  isSysAdmin = false,
  isReadOnly = false,
  onAssigned,
  onMutated = null,
  onCreateNewJob = null,
  onChildModalChange = null,
  onSavingChange = null,
  onClose = null,
  learnedMatchingBundle = null,
  smartMatchingEnabled = true,
}) {
  const appGlobals = useOptionalAppGlobals();
  const triageCtx = useTriage();
  const auth = useAuth();
  const effectiveReadOnly = Boolean(isReadOnly || auth?.user?.isReadOnly);
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const isMobile = Boolean(mobileViewport);
  const isShortMobile = Boolean(mobileViewport && mobileViewport.height <= 540);
  const isLandscapeWide = Boolean(
    mobileViewport?.isLandscape &&
      (mobileViewport?.width || 0) >= 680 &&
      !mobileViewport?.isKeyboardOpen
  );
  const isMobilePortrait = Boolean(isMobile && !isLandscapeWide);
  const containerRef = useRef(null);

  const [searchTerm, setSearchTerm] = useState("");
  const [searchPipeline, setSearchPipeline] = useState(false);
  const [showCompleted, setShowCompleted] = useState(false);
  const [showZeroRemaining, setShowZeroRemaining] = useState(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [expandedKeys, setExpandedKeys] = useState(() => new Set());
  const [otherSideKeys, setOtherSideKeys] = useState(() => new Set());
  const [showAllFutureSeriesKeys, setShowAllFutureSeriesKeys] = useState(() => new Set());
  const [saving, setSaving] = useState(false);
  const [savingTargetKey, setSavingTargetKey] = useState("");
  const [errorMsg, setErrorMsg] = useState("");

  // Modal / flow states
  const [placeholderPrompt, setPlaceholderPrompt] = useState(null);
  const [placeInvoiceCtx, setPlaceInvoiceCtx] = useState(null);
  const [overrunPrompt, setOverrunPrompt] = useState(null);
  const [pipelineConfirmCtx, setPipelineConfirmCtx] = useState(null);
  const [rememberMapping, setRememberMapping] = useState(false);
  const [crmOverrideChecked, setCrmOverrideChecked] = useState(false);
  const [crmOverrideNote, setCrmOverrideNote] = useState("");
  const [retainerSplitCtx, setRetainerSplitCtx] = useState(null);
  const [openJobTarget, setOpenJobTarget] = useState(null);
  const [itemDetailCtx, setItemDetailCtx] = useState(null); // { kind, item }

  const isInvoice = itemType === "invoice";

  const hasOpenChildModal = Boolean(
    placeholderPrompt ||
      placeInvoiceCtx ||
      overrunPrompt ||
      pipelineConfirmCtx ||
      retainerSplitCtx ||
      openJobTarget ||
      itemDetailCtx ||
      mobileFiltersOpen
  );

  useModalEscape(Boolean(isOpen && mobileFiltersOpen), () => setMobileFiltersOpen(false), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });

  const onChildModalChangeRef = useRef(onChildModalChange);
  onChildModalChangeRef.current = onChildModalChange;
  const onSavingChangeRef = useRef(onSavingChange);
  onSavingChangeRef.current = onSavingChange;

  useEffect(() => {
    onChildModalChange?.(hasOpenChildModal);
  }, [hasOpenChildModal, onChildModalChange]);

  useEffect(() => {
    onSavingChange?.(saving);
  }, [saving, onSavingChange]);

  useEffect(() => {
    return () => {
      onSavingChangeRef.current?.(false);
      onChildModalChangeRef.current?.(false);
    };
  }, []);

  const normalizedItems = useMemo(() => {
    return (Array.isArray(items) ? items : []).map((it) => ({
      ...it,
      amount: it.netAmount ?? it.amount ?? 0,
      invoiceNo: it.rawAccountingInvoiceNo || it.invoiceNo || it.displayRef || "",
      sentDate: it.sendDate || it.sentDate || "",
      job: it.accountingJobHint || it.reference || "",
      description: it.displayDescription || it.description || it.supplier || "",
      detectedRechargedAmount: it.detectedRechargedAmount ?? it.rechargedAmount ?? 0,
      lineItems: Array.isArray(it.lineItems) ? it.lineItems : [],
    }));
  }, [items]);

  const itemsKeySignature = useMemo(
    () => normalizedItems.map((it) => it.id || it.invoiceNo || it.appId || "").join("|"),
    [normalizedItems]
  );

  const itemsNetTotal = useMemo(
    () => ROUND2(normalizedItems.reduce((sum, it) => sum + (Number(it.amount) || 0), 0)),
    [normalizedItems]
  );

  const matchingMonthKeys = useMemo(() => {
    const s = new Set();
    for (const it of normalizedItems) {
      const ym = toAssignmentMonthKey(isInvoice ? (it.sendDate || it.sentDate) : (it.recDate || it.txnDate));
      if (ym) s.add(ym);
    }
    return s;
  }, [normalizedItems, isInvoice]);

  const getItemAssignKey = useCallback(
    (it) => {
      if (itemType === "invoice") {
        return String(it.rawAccountingInvoiceNo || it.invoiceNo || it.accountingInvoiceId || "").trim();
      }
      return String(it.appId || it.rawAppId || it.accountingDirectCostId || "").trim();
    },
    [itemType]
  );

  const pipelineExists = useMemo(() => {
    return Object.values(jobsById || {}).some((j) => j && String(j.type || j.tabName || "").toLowerCase().includes("pipe"));
  }, [jobsById]);

  const hasCrm = hasActiveCrmIntegration(crmTool);
  const crmDisplayName = getCrmDisplayName(crmTool);
  const isPipelineCrmDriven = Boolean(hasCrm && isCrmDrivenTab("Pipeline", crmDrives));
  const userCanOverrideCrm = Boolean(canUserOverrideCrm(auth?.user) || isSysAdmin);

  const buildPipelinePromotionMeta = useCallback(
    (job) => {
      const isPipe = String(job?.type || job?.tabName || "").toLowerCase().includes("pipe");
      if (!isPipe) return null;
      const requiresOverride = Boolean(isPipelineCrmDriven && String(job?.projectCode || "").trim() && String(job?.projectCode || "").trim() !== "-");
      return {
        crmDisplayName,
        requiresCrmOverride: requiresOverride,
        blockedByCrmPermissions: Boolean(requiresOverride && !userCanOverrideCrm),
      };
    },
    [isPipelineCrmDriven, crmDisplayName, userCanOverrideCrm]
  );

  // Build adapted & grouped jobs list (optionally including Pipeline jobs)
  const { displayEntries, hiddenZeroRemainingCount, topMatchKey, matchBadgeThreshold } = useMemo(() => {
    const parsedSearch = compileSearchQuery(searchTerm);
    const primaryItem = normalizedItems[0] || null;
    let hiddenZeroCount = 0;

    const rawJobs = Object.values(jobsById || {})
      .filter((j) => {
        if (!j) return false;
        const jIsPipe = String(j.type || j.tabName || "").toLowerCase().includes("pipe");
        if (!searchPipeline && jIsPipe) return false;
        if (!jIsPipe && !showCompleted && j.isCompleted && parsedSearch.isEmpty) return false;
        if (!parsedSearch.isEmpty) {
          if (!matchesCompiledSearchQuery([j.client, j.jobName, j.displayJobName, j.projectCode, j.startDate], parsedSearch)) return false;
        }
        return true;
      })
      .map((job) => adaptPortalJobForAssignment(job));

    const grouped = groupAssignmentJobsForDisplay(rawJobs);

    const mapped = grouped.map((entry) => {
      if (entry.isVariableRetainerSeries) {
        const months = entry.varSeriesMonths || [];
        let bestScore = 0;
        let hasMatchingMonth = false;
        for (const m of months) {
          const mScore = primaryItem ? scoreOptionAJobCandidate(itemType, primaryItem, m, { thousandsSeparator, learnedBundle: smartMatchingEnabled ? learnedMatchingBundle : null }) : 0;
          if (mScore > bestScore) bestScore = mScore;
          const mYm = toAssignmentMonthKey(m.rows?.[0]?.startDate || m.startDate);
          if (mYm && matchingMonthKeys.has(mYm)) hasMatchingMonth = true;
        }
        const seriesIsPipeline = months.every((m) => String(m?.type || m?.tabName || "").toLowerCase().includes("pipe"));
        const metrics = computeAssignmentEntryMetrics(itemType, entry, matchingMonthKeys, thousandsSeparator);
        return {
          entry,
          key: getJobKey(entry),
          isSeries: true,
          isPipeline: seriesIsPipeline,
          score: bestScore,
          hasMatchingMonth,
          ...metrics,
        };
      }

      const score = primaryItem ? scoreOptionAJobCandidate(itemType, primaryItem, entry, { thousandsSeparator, learnedBundle: smartMatchingEnabled ? learnedMatchingBundle : null }) : 0;
      const metrics = computeAssignmentEntryMetrics(itemType, entry, matchingMonthKeys, thousandsSeparator);
      const jYm = toAssignmentMonthKey(entry.startDate);
      const isPipeline = String(entry.type || entry.tabName || "").toLowerCase().includes("pipe");
      const hasMatchingPeriod =
        Boolean(jYm && matchingMonthKeys.has(jYm)) ||
        Boolean(
          metrics.openPeriodRows?.some((p) => p.monthKey && matchingMonthKeys.has(p.monthKey))
        );
      return {
        entry,
        key: getJobKey(entry),
        isSeries: false,
        isPipeline,
        score,
        hasMatchingMonth: hasMatchingPeriod,
        ...metrics,
      };
    });

    const filtered = mapped.filter((row) => {
      if (row.isPipeline || showZeroRemaining) return true;
      if (row.remainingAmount > 0.005) return true;
      hiddenZeroCount += 1;
      return false;
    });

    filtered.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const ca = String(a.entry.client || "");
      const cb = String(b.entry.client || "");
      const cmp = ca.localeCompare(cb);
      if (cmp !== 0) return cmp;
      return String(a.entry.jobName || a.entry.seriesName || "").localeCompare(
        String(b.entry.jobName || b.entry.seriesName || "")
      );
    });

    const topScore = filtered.length > 0 ? filtered[0].score : 0;
    const matchBadgeThreshold = getPotentialMatchBadgeThreshold(topScore);
    const top = filtered.find((r) => r.score >= matchBadgeThreshold) || null;
    return {
      displayEntries: filtered,
      hiddenZeroRemainingCount: hiddenZeroCount,
      topMatchKey: top ? top.key : "",
      matchBadgeThreshold,
    };
  }, [
    jobsById,
    searchPipeline,
    searchTerm,
    showCompleted,
    showZeroRemaining,
    normalizedItems,
    itemType,
    thousandsSeparator,
    matchingMonthKeys,
    learnedMatchingBundle,
    smartMatchingEnabled,
  ]);

  // Reset prompts & auto-expand top match on desktop/landscape only (mobile portrait starts collapsed)
  const topMatchKeyRef = useRef(topMatchKey);
  topMatchKeyRef.current = topMatchKey;
  const isMobilePortraitRef = useRef(isMobilePortrait);
  isMobilePortraitRef.current = isMobilePortrait;
  useEffect(() => {
    setErrorMsg("");
    setPlaceholderPrompt(null);
    setPlaceInvoiceCtx(null);
    setOverrunPrompt(null);
    setPipelineConfirmCtx(null);
    setRememberMapping(false);
    setCrmOverrideChecked(false);
    setCrmOverrideNote("");
    const isMobilePortrait = isMobilePortraitRef.current;
    if (!isMobilePortrait && topMatchKeyRef.current) {
      setExpandedKeys(new Set([topMatchKeyRef.current]));
    } else {
      setExpandedKeys(new Set());
    }
  }, [itemsKeySignature]);

  useEffect(() => {
    if (!isMobilePortrait) {
      setMobileFiltersOpen(false);
    }
  }, [isMobilePortrait]);

  const toggleExpand = useCallback((key) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleOtherSide = useCallback((key) => {
    setOtherSideKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleShowAllFutureSeries = useCallback((key) => {
    setShowAllFutureSeriesKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const promotePipelineJobIfNeeded = useCallback(
    async (job, { crmOverride = false, overrideNote = "" } = {}) => {
      const isPipe = String(job?.type || job?.tabName || "").toLowerCase().includes("pipe");
      if (!isPipe) return { rowNumber: job.rowNumber || job.rowNum, jobUuid: job.jobUuid || null };

      const res = await fetch("/api/portal/confirm-job", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          pipelineRow: job.rowNumber || job.rowNum,
          jobUuid: job.jobUuid || null,
          crmOverride: Boolean(crmOverride),
          crmOverrideNote: String(overrideNote || "").trim(),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "Failed to confirm pipeline job.");
      }
      return {
        rowNumber: json.confirmedRow || job.rowNumber || job.rowNum,
        jobUuid: json.confirmedJobUuid || job.jobUuid || null,
        promoted: true,
      };
    },
    [clientId, clientName]
  );

  const executeBatchAssign = useCallback(
    async ({
      job,
      targetRowNumber = null,
      replacePlaceholderSlot = null,
      keepManualPlaceholders = false,
      updateJobRevenue = false,
      newJobRevenue = undefined,
      updateJobRecharged = false,
      newJobRecharged = undefined,
      keepJobRevenue = false,
      unlinkExternalRevenue = false,
      updateClientName = false,
      newClientName = undefined,
      updateJobName = false,
      newJobName = undefined,
      updateJobBudget = false,
      newJobBudget = undefined,
      keepJobBudget = false,
      updatePeriodDirectCost = false,
      newPeriodDirectCosts = undefined,
      retainerPeriodIndex = null,
      retainerRowOffset = null,
      retainerPeriodYm = "",
      retainerPeriodId = null,
      retainerFeeMode = "",
      newPeriodRevenue = undefined,
      newRetainerMonthlyFee = undefined,
      invoiceConfigs = null,
      crmOverride = false,
      overrideNote = "",
      rememberMappingOverride = undefined,
    }) => {
      if (!job || !clientId || normalizedItems.length === 0) return;
      const targetKey = `${getJobKey(job)}::${targetRowNumber || ""}`;
      const toastId = `option-a-assign-${itemType}`;
      setSaving(true);
      setSavingTargetKey(targetKey);
      setErrorMsg("");

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 45000);
      try {
        const promotedTarget = await promotePipelineJobIfNeeded(job, { crmOverride, overrideNote });

        const configByInvNo = new Map();
        if (Array.isArray(invoiceConfigs)) {
          for (const cfg of invoiceConfigs) {
            const k = String(cfg?.invoiceNo || "").replace(/^#/, "").trim().toLowerCase();
            if (k) configByInvNo.set(k, cfg);
          }
        }

        const assignItems = normalizedItems
          .map((it) => {
            const key = getItemAssignKey(it);
            if (!key) return null;
            const baseDate = itemType === "invoice" ? (it.sendDate || it.sentDate) : (it.recDate || it.txnDate);
            const monthKey = /^\d{4}-\d{2}/.test(String(baseDate || "")) ? String(baseDate).slice(0, 7) : "";
            const cfg = configByInvNo.get(key.replace(/^#/, "").toLowerCase()) || null;
            const rechVal = cfg ? cfg.ofWhichRechgd : "";
            const costMonthVal = cfg ? cfg.costMonth : "";
            return {
              key,
              monthKey,
              ...(rechVal !== "" && rechVal !== undefined && rechVal !== null
                ? { ofWhichRechgd: Number(rechVal) || 0, costMonth: costMonthVal || monthKey }
                : {}),
            };
          })
          .filter(Boolean);

        const bodyPayload = {
          action: "batch_assign",
          clientId,
          clientName,
          itemType,
          targetJob: {
            jobUuid: promotedTarget.jobUuid,
            rowNumber: promotedTarget.promoted ? promotedTarget.rowNumber : (targetRowNumber || promotedTarget.rowNumber),
            client: job.client || "",
            jobName: job.jobName || "",
            projectCode: job.projectCode || "",
          },
          assignItems,
          unassignKeys: [],
          ...(targetRowNumber && !promotedTarget.promoted ? { targetRowNumber } : {}),
          updateJobRevenue: Boolean(updateJobRevenue),
          ...(updateJobRevenue && Number.isFinite(Number(newJobRevenue)) ? { newJobRevenue: Number(newJobRevenue) } : {}),
          updateJobRecharged: Boolean(updateJobRecharged),
          ...(updateJobRecharged && Number.isFinite(Number(newJobRecharged)) ? { newJobRecharged: Number(newJobRecharged) } : {}),
          ...(keepJobRevenue ? { keepJobRevenue: true } : {}),
          ...(unlinkExternalRevenue ? { unlinkExternalRevenue: true } : {}),
          ...(updateClientName && newClientName ? { updateClientName: true, newClientName } : {}),
          ...(updateJobName && newJobName ? { updateJobName: true, newJobName } : {}),
          updateJobBudget: Boolean(updateJobBudget),
          ...(updateJobBudget && Number.isFinite(Number(newJobBudget)) ? { newJobBudget: Number(newJobBudget) } : {}),
          ...(keepJobBudget ? { keepJobBudget: true } : {}),
          ...(updatePeriodDirectCost && Number.isFinite(Number(newPeriodDirectCosts))
            ? {
                updatePeriodDirectCost: true,
                newPeriodDirectCosts: Number(newPeriodDirectCosts),
                retainerPeriodIndex,
                retainerRowOffset,
                retainerPeriodYm: String(retainerPeriodYm || ""),
                retainerPeriodId: retainerPeriodId || null,
              }
            : {}),
          ...(retainerFeeMode
            ? {
                retainerFeeMode: String(retainerFeeMode),
                ...(Number.isFinite(Number(newPeriodRevenue))
                  ? {
                      newPeriodRevenue: Number(newPeriodRevenue),
                      retainerPeriodIndex,
                      retainerRowOffset,
                      retainerPeriodYm: String(retainerPeriodYm || ""),
                      retainerPeriodId: retainerPeriodId || null,
                    }
                  : {}),
                ...(Number.isFinite(Number(newRetainerMonthlyFee))
                  ? {
                      newRetainerMonthlyFee: Number(newRetainerMonthlyFee),
                      retainerPeriodIndex,
                      retainerRowOffset,
                      retainerPeriodYm: String(retainerPeriodYm || ""),
                      retainerPeriodId: retainerPeriodId || null,
                    }
                  : {}),
              }
            : {}),
          ...(replacePlaceholderSlot ? { replacePlaceholderSlot } : {}),
          ...(keepManualPlaceholders ? { keepManualPlaceholders: true } : {}),
          ...((rememberMappingOverride ?? rememberMapping) ? { rememberMapping: true } : {}),
        };

        const res = await fetch("/api/portal/assign-job-items", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify(bodyPayload),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || !json.success) {
          throw new Error(json?.error || "Failed to assign items to job.");
        }

        const assignedIdList = normalizedItems
          .map((it) => (itemType === "invoice" ? it.invoiceNo || it.reference : it.appId))
          .filter(Boolean);
        const lowerSet = new Set(assignedIdList.map((v) => String(v).trim().toLowerCase()));

        if (appGlobals) {
          assignedIdList.forEach((idStr) => {
            appGlobals.addAssignedAppId?.(idStr, clientName);
          });
          appGlobals.invalidateCachedClientData?.(clientId);
        }
        if (triageCtx) {
          const targetLower = String(clientName || "").trim().toLowerCase();
          if (typeof triageCtx.setClientAlerts === "function") {
            triageCtx.setClientAlerts((prev) =>
              Array.isArray(prev)
                ? prev.filter((a) => {
                    const aId = String(itemType === "invoice" ? a.invoiceNo || a.reference : a.appId || "").trim().toLowerCase();
                    if (!aId || !lowerSet.has(aId)) return true;
                    return itemType === "invoice"
                      ? !(a.alertType === "invoice" || a.alertType === "invoiceDashboardDiscr")
                      : !(a.alertType === "expenseDashboardDiscr" || a.alertType === "contractorsDashboardDiscr" || a.alertType === "passThroughDashboardDiscr");
                  })
                : prev
            );
          }
          if (typeof triageCtx.setClientsWithFlags === "function" && targetLower) {
            triageCtx.setClientsWithFlags((prev) =>
              Array.isArray(prev)
                ? prev.map((c) => {
                    if (String(c?.clientName || "").trim().toLowerCase() !== targetLower) return c;
                    const counts = { ...(c.alertCounts || {}) };
                    const flags = { ...(c.flags || {}) };
                    if (itemType === "invoice") {
                      const nextInv = Math.max(0, (counts.invoiceDashboardDiscr || 0) - assignedIdList.length);
                      counts.invoiceDashboardDiscr = nextInv;
                      if (nextInv === 0) flags.invoiceDashboardDiscr = false;
                    } else {
                      const nextExp = Math.max(0, (counts.expenseDashboardDiscr || 0) - assignedIdList.length);
                      counts.expenseDashboardDiscr = nextExp;
                      if (nextExp === 0) flags.expenseDashboardDiscr = false;
                    }
                    return { ...c, alertCounts: counts, flags };
                  })
                : prev
            );
          }
          if (triageCtx.outgoingsPullPendingRef) {
            triageCtx.outgoingsPullPendingRef.current = { clientId, clientName };
          }
        }

        await onAssigned?.(json, job);

        setPlaceInvoiceCtx(null);
        setOverrunPrompt(null);
        setPipelineConfirmCtx(null);
        setPlaceholderPrompt(null);

        toast.success(
          `Assigned ${normalizedItems.length} ${normalizedItems.length === 1 ? (itemType === "invoice" ? "invoice" : "bill") : itemType === "invoice" ? "invoices" : "bills"} to ${job.jobName || job.client || "job"}`,
          { id: toastId, duration: 3000 }
        );
      } catch (err) {
        const rawMsg = err?.name === "AbortError" ? "Assignment request timed out. Please try again." : err?.message || "Failed to assign items.";
        const cleanMsg = isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg);
        setErrorMsg(cleanMsg);
        toast.error(cleanMsg, { id: toastId });
      } finally {
        clearTimeout(timeoutId);
        setSaving(false);
        setSavingTargetKey("");
      }
    },
    [clientId, clientName, normalizedItems, getItemAssignKey, itemType, promotePipelineJobIfNeeded, appGlobals, triageCtx, isSysAdmin, onAssigned, rememberMapping]
  );

  const continueDirectCostAfterPlaceholder = useCallback(
    (job, replacePlaceholderSlot, keepManualPlaceholders, targetRowNumber = null, crmOpts = null, monthLabel = "") => {
      if (!job) return;
      if (itemsNetTotal > 0) {
        const retainerDcEval = evaluateRetainerDirectCostPlacementPrompt({
          job,
          incomingNetAmount: itemsNetTotal,
          targetRowNum: targetRowNumber,
          replacePlaceholderSlot,
          itemMonthKeys: normalizedItems
            .map((it) => toAssignmentMonthKey(it.recDate || it.txnDate))
            .filter(Boolean),
          monthLabelHint: monthLabel,
          thousandsSeparator,
        });
        if (retainerDcEval?.shouldPrompt) {
          setOverrunPrompt({
            job,
            targetRowNumber,
            replacePlaceholderSlot,
            keepManualPlaceholders,
            currentLimit: retainerDcEval.currentBudget,
            committedSoFar: retainerDcEval.committedSoFar,
            projectedTotal: retainerDcEval.projectedTotal,
            crmOpts,
            retainerEval: retainerDcEval,
          });
          return;
        }
        const isRetainerJob = Boolean(
          job.isRetainer ||
            job.isVariableRetainer ||
            String(job.projectRetainer || "").toLowerCase().includes("retainer")
        );
        if (!isRetainerJob) {
          const budget = parseMoney(job.directCosts, thousandsSeparator) || 0;
          const replacedDeduction = computeReplacedBlankForecastDeduction(replacePlaceholderSlot);
          const committedSoFar = Math.max(0, ROUND2(resolveJobCommittedDirectCosts(job, thousandsSeparator) - replacedDeduction));
          const projected = ROUND2(committedSoFar + itemsNetTotal);
          if (budget >= 0 && projected > budget + 0.01) {
            setOverrunPrompt({
              job,
              targetRowNumber,
              replacePlaceholderSlot,
              keepManualPlaceholders,
              currentLimit: budget,
              committedSoFar,
              projectedTotal: projected,
              crmOpts,
            });
            return;
          }
        }
      }
      executeBatchAssign({
        job,
        targetRowNumber,
        replacePlaceholderSlot,
        keepManualPlaceholders,
        updateJobBudget: false,
        crmOverride: Boolean(crmOpts?.crmOverride),
        overrideNote: crmOpts?.overrideNote || "",
      });
    },
    [itemsNetTotal, normalizedItems, thousandsSeparator, executeBatchAssign]
  );

  const handlePickJob = useCallback(
    (rawJob, targetRowNumber = null, monthLabel = "") => {
      if (!rawJob || saving || normalizedItems.length === 0) return;
      const job = adaptPortalJobForAssignment(rawJob);
      setErrorMsg("");

      const manualPhs = getManualPlaceholdersForJob(itemType, job, thousandsSeparator);
      const isPipe = String(job?.type || job?.tabName || "").toLowerCase().includes("pipe");

      if (isInvoice) {
        const openPlaceInvoice = (replacePlaceholderSlot = null, keepManualPlaceholders = false) => {
          setPlaceInvoiceCtx({
            job,
            targetRowNumber,
            monthLabel,
            replacePlaceholderSlot,
            keepManualPlaceholders,
            pipelinePromotion: buildPipelinePromotionMeta(job),
          });
        };

        if (manualPhs.length > 0 && !isPipe) {
          setPlaceholderPrompt({
            job,
            targetRowNumber,
            monthLabel,
            manualPlaceholders: manualPhs,
            onChosen: openPlaceInvoice,
          });
          return;
        }
        openPlaceInvoice(null, false);
        return;
      }

      // Direct cost flow
      const startDirectCostPlacement = (crmOpts = null) => {
        if (manualPhs.length > 0) {
          setPlaceholderPrompt({
            job,
            targetRowNumber,
            monthLabel,
            manualPlaceholders: manualPhs,
            onChosen: (slot, keepManual) =>
              continueDirectCostAfterPlaceholder(job, slot, keepManual, targetRowNumber, crmOpts, monthLabel),
          });
          return;
        }
        continueDirectCostAfterPlaceholder(job, null, false, targetRowNumber, crmOpts, monthLabel);
      };

      if (isPipe) {
        setCrmOverrideChecked(false);
        setCrmOverrideNote("");
        setPipelineConfirmCtx({
          job,
          targetRowNumber,
          monthLabel,
          pipelinePromotion: buildPipelinePromotionMeta(job),
          proceed: startDirectCostPlacement,
        });
        return;
      }

      startDirectCostPlacement(null);
    },
    [saving, normalizedItems.length, itemType, thousandsSeparator, isInvoice, buildPipelinePromotionMeta, continueDirectCostAfterPlaceholder]
  );

  useEffect(() => {
    if (isOpen && preselectedJob && normalizedItems.length > 0) {
      handlePickJob(preselectedJob);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, preselectedJob]);

  const handleOpenExistingSlot = useCallback(
    (kind, slot, job) => {
      const matched = findMatchingPortalDetailItem(kind, slot, allItemsById);
      if (matched) {
        setItemDetailCtx({ kind, item: matched });
        return;
      }
      // Fallback: open the parent job modal if the accounting record isn't in local map
      setOpenJobTarget({
        clientId,
        clientName,
        client: job.client || "",
        endClientName: job.client || "",
        jobName: job.jobName || "",
        projectCode: job.projectCode || "",
        jobUuid: job.jobUuid || null,
        retainerSeriesId: job.retainerSeriesId || null,
        rowNum: job.rowNumber || job.rowNum || null,
        tabName: String(job.type || job.tabName || "").toLowerCase().includes("pipe") ? "Pipeline" : "Confirmed",
      });
    },
    [allItemsById, clientId, clientName]
  );

  const openJobDetailHost = useCallback(
    (job) => {
      if (!job) return;
      const targetJob = job.isVariableRetainerSeries ? job.varSeriesMonths?.[0] : job;
      if (!targetJob) return;
      setOpenJobTarget({
        clientId,
        clientName,
        client: targetJob.client || "",
        endClientName: targetJob.client || "",
        jobName: targetJob.jobName || "",
        projectCode: targetJob.projectCode || "",
        jobUuid: targetJob.jobUuid || null,
        retainerSeriesId: targetJob.retainerSeriesId || null,
        rowNum: targetJob.rowNumber || targetJob.rowNum || null,
        tabName: String(targetJob.type || targetJob.tabName || "").toLowerCase().includes("pipe") ? "Pipeline" : "Confirmed",
      });
    },
    [clientId, clientName]
  );

  const openRetainerSplit = useCallback(
    (job) => {
      if (!job || normalizedItems.length !== 1) return;
      const inv = normalizedItems[0];
      setRetainerSplitCtx({
        alertMeta: {
          pulseClientId: clientId,
          clientName,
          endClientName: job.client || "",
          jobName: job.jobName || "",
          confirmedRow: job.rowNumber || job.rowNum || null,
          jobUuid: job.jobUuid || null,
          retainerSeriesId: job.retainerSeriesId || null,
          possibleMatchSentDate: inv.sendDate || inv.sentDate || "",
          possibleMatchAmount: inv.amount ?? inv.netAmount ?? 0,
          possibleMatchInvoiceNo: inv.invoiceNo || inv.rawAccountingInvoiceNo || "",
          possibleMatchVatAmount: inv.vatAmount ?? 0,
          possibleMatchStatus: inv.status || "Sent",
        },
      });
    },
    [normalizedItems, clientId, clientName]
  );

  const renderSlotListTable = (job, kind, slots) => {
    const isInvKind = kind === "invoice";
    const list = Array.isArray(slots) ? slots : [];
    if (list.length === 0) {
      return (
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", padding: "6px 0" }}>
          {isInvKind ? "No invoices recorded on this job yet." : "No direct costs recorded on this job yet."}
        </div>
      );
    }
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "4px", maxWidth: isMobile ? "100%" : "540px", width: "100%" }}>
        {list.map((s, sIdx) => {
          const amt = parseMoney(s?.amount, thousandsSeparator) || 0;
          const isReal = isInvKind ? isInvoiceSlotReal(s) : isExpenseSlotReal(s);
          const rawRef = isInvKind ? String(s?.ref || "").trim() : String(s?.appId || "").trim();
          const isAuto = isAutoPlaceholder(rawRef) || (!isInvKind && !rawRef && /^placeholder/i.test(String(s?.desc ?? s?.description ?? "")));
          const isPh = !isReal;
          const primaryLabel = isAuto
            ? "Placeholder (A)"
            : isPh
              ? (isInvKind ? (rawRef || "Placeholder (M)") : "Placeholder (M)")
              : isInvKind
                ? `#${rawRef.replace(/^#/, "")}`
                : (String(s?.desc ?? s?.description ?? "").trim() || `#${rawRef.slice(0, 10)}`);
          const dateFmt = formatPulseShortDate(isInvKind ? (s?.sendDate || s?.sentDate) : (s?.recDate || s?.date));
          const statusStr = String(s?.status || (isPh ? "Placeholder" : "")).trim();
          const stPill = getStatusPillStyle(statusStr);
          const hasRech = isInvKind && Math.abs(parseMoney(s?.ofWhichRechgd, thousandsSeparator) || 0) > 0.005;

          return (
            <div
              key={`${kind}-${sIdx}-${rawRef}`}
              onClick={() => isReal && handleOpenExistingSlot(kind, s, job)}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
                flexWrap: "wrap",
                padding: "5px 9px",
                borderRadius: "6px",
                background: isPh ? "#faf5ff" : "#ffffff",
                border: isPh ? "1px dashed #c084fc" : "1px solid #e2e8f0",
                cursor: isReal ? "pointer" : "default",
                fontSize: "var(--pma-text-sm, 12px)",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "7px", flexWrap: "wrap", minWidth: 0, flex: 1 }}>
                <span style={{ fontWeight: 700, color: isPh ? "#7e22ce" : "#0047AB", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {primaryLabel}
                </span>
                {dateFmt && <span style={{ color: "#64748b", fontSize: "var(--pma-text-xs, 11.5px)", whiteSpace: "nowrap" }}>{dateFmt}</span>}
                {statusStr && (
                  <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, padding: "1px 6px", borderRadius: "999px", background: stPill.bg, color: stPill.color, border: `1px solid ${stPill.border}`, whiteSpace: "nowrap" }}>
                    {statusStr}
                  </span>
                )}
                {hasRech && (
                  <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, padding: "1px 5px", borderRadius: "4px", background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a", whiteSpace: "nowrap" }}>
                    {`Rec ${formatDeepMoney(parseMoney(s.ofWhichRechgd, thousandsSeparator), 0, currencySymbol, thousandsSeparator)}`}
                  </span>
                )}
              </div>
              <div style={{ fontWeight: 700, color: isPh ? "#7e22ce" : "#0f172a", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                {formatDeepMoney(amt, 2, currencySymbol, thousandsSeparator)}
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  const renderExpandedJobDrawer = (job, entryKey) => {
    const showingOther = otherSideKeys.has(entryKey);
    const activeKind = showingOther ? (isInvoice ? "directCost" : "invoice") : itemType;
    const slots = activeKind === "invoice" ? (job.invoices || []) : (job.directExpenses || []);
    const isRet = Boolean(job.isRetainer || String(job.projectRetainer || "").toLowerCase().includes("retainer"));
    const periodRows = isRet ? getFixedRetainerPeriodRows(job, itemType, thousandsSeparator) : [];
    const openRetainerRows = periodRows.filter((p) => !p.hasReal);
    const invoicedPeriodCount = periodRows.filter((p) => p.hasReal).length;
    const dcTotal = resolveJobCommittedDirectCosts(job, thousandsSeparator);
    const invTotal = resolveJobInvoicedExclDrafts(job, thousandsSeparator);
    const rechExp = parseMoney(job.rechargedExpenses, thousandsSeparator) || 0;

    return (
      <div
        style={{
          padding: isMobile ? "10px 12px" : "12px 16px",
          background: "#f8fafc",
          borderTop: "1px solid #e2e8f0",
          display: "flex",
          flexDirection: "column",
          gap: "10px",
        }}
      >
        {/* Summary strip — incremental info only (no duplicated Dates, Invoiced/Direct costs, Fee, or desktop Open job) */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px", fontSize: "var(--pma-text-sm, 12px)", maxWidth: isMobile ? "100%" : "920px", width: "100%" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap", color: "#334155" }}>
            {periodRows.length > 0 ? (
              <>
                <span><strong>Invoiced to date:</strong> {`${formatDeepMoney(invTotal, 0, currencySymbol, thousandsSeparator)} (${invoicedPeriodCount}/${periodRows.length} months)`}</span>
                <span><strong>Direct costs to date:</strong> {formatDeepMoney(dcTotal, 0, currencySymbol, thousandsSeparator)}</span>
              </>
            ) : (
              <>
                {rechExp > 0.005 && (
                  <span><strong>Recharged:</strong> {formatDeepMoney(rechExp, 0, currencySymbol, thousandsSeparator)}</span>
                )}
                {isInvoice ? (
                  <span><strong>Direct costs:</strong> {formatDeepMoney(dcTotal, 0, currencySymbol, thousandsSeparator)}</span>
                ) : (
                  <span><strong>Invoiced:</strong> {formatDeepMoney(invTotal, 0, currencySymbol, thousandsSeparator)}</span>
                )}
              </>
            )}
            {job.productLine && <span><strong>Product:</strong> {job.productLine}</span>}
            {job.leadSource && <span><strong>Lead source:</strong> {job.leadSource}</span>}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={() => toggleOtherSide(entryKey)}
              style={{
                padding: "4px 9px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#0047AB",
                fontSize: "var(--pma-text-xs, 11.5px)",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              {showingOther
                ? (isInvoice ? "Show invoices" : "Show direct costs")
                : (isInvoice ? `Show direct costs (${(job.directExpenses || []).length})` : `Show invoices (${(job.invoices || []).length})`)}
            </button>
            {isInvoice && isRet && normalizedItems.length === 1 && (
              <button
                type="button"
                onClick={() => openRetainerSplit(job)}
                style={{
                  padding: "4px 9px",
                  borderRadius: "6px",
                  border: "1px solid #7c3aed",
                  background: "#f5f3ff",
                  color: "#6d28d9",
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Split across months
              </button>
            )}
            {isMobilePortrait && (
              <button
                type="button"
                onClick={() => openJobDetailHost(job)}
                style={{
                  padding: "4px 9px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Open job
              </button>
            )}
          </div>
        </div>

        {/* Fixed retainer month-row picker — only uninvoiced/open months when 2+ remain */}
        {openRetainerRows.length > 1 && (
          <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: "#475569", textTransform: "uppercase", letterSpacing: "0.02em" }}>
              Choose retainer month
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
              {openRetainerRows.map((p) => {
                const isRowSaving = saving && savingTargetKey === `${getJobKey(job)}::${p.rowNum || ""}`;
                return (
                  <button
                    key={p.rowNum || p.periodIndex}
                    type="button"
                    disabled={saving || normalizedItems.length === 0}
                    onClick={() => handlePickJob(job, p.rowNum, p.monthLabel)}
                    style={{
                      padding: "6px 10px",
                      minHeight: isMobile ? "40px" : undefined,
                      borderRadius: "6px",
                      border: "1px solid #0047AB",
                      background: "#eff6ff",
                      color: "#0047AB",
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      fontWeight: 700,
                      cursor: saving || normalizedItems.length === 0 ? "not-allowed" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {isRowSaving ? (
                      <>
                        <Spinner size={11} color="#0047AB" />
                        <span>Saving...</span>
                      </>
                    ) : (
                      `Assign to ${p.monthLabel} →`
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Existing slots list */}
        <div>
          <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: "#475569", textTransform: "uppercase", letterSpacing: "0.02em", marginBottom: "5px" }}>
            {activeKind === "invoice" ? `Existing invoices (${slots.length})` : `Existing direct costs (${slots.length})`}
          </div>
          {renderSlotListTable(job, activeKind, slots)}
        </div>
      </div>
    );
  };

  const renderVariableSeriesExpanded = (series, entryKey) => {
    const showAllFuture = showAllFutureSeriesKeys.has(entryKey);
    const { visibleMonths, hiddenFutureCount } = getVisibleVarSeriesMonths(series.varSeriesMonths || [], {
      showAllFuture,
      searchTerm,
      matchingMonthKeys,
      futureLimit: 6,
    });

    return (
      <div style={{ padding: isMobile ? "10px 12px" : "10px 16px", background: "#faf5ff", borderTop: "1px solid #e9d5ff" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: "6px", maxWidth: isMobile ? "100%" : "780px", width: "100%" }}>
        {visibleMonths.map((m) => {
          const mMetrics = computeJobMetrics(itemType, m, thousandsSeparator);
          const mYm = toAssignmentMonthKey(m.rows?.[0]?.startDate || m.startDate);
          const isMatch = Boolean(mYm && matchingMonthKeys.has(mYm));
          const mSlots = isInvoice ? (m.invoices || []) : (m.directExpenses || []);
          return (
            <div
              key={getJobKey(m)}
              style={{
                background: isMatch ? "#eff6ff" : "#ffffff",
                border: isMatch ? "1.5px solid #3b82f6" : "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "9px 12px",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "10px",
                flexWrap: "wrap",
              }}
            >
              <div style={{ minWidth: 0, flex: "1 1 200px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0f172a" }}>{m.displayJobName || m.jobName}</span>
                  {isMatch && (
                    <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, padding: "1px 6px", borderRadius: "999px", background: "#dbeafe", color: "#1d4ed8", border: "1px solid #93c5fd" }}>
                      {isInvoice ? "Matches invoice" : "Matches bill"}
                    </span>
                  )}
                </div>
                <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "2px" }}>
                  {`${formatJobDatesCompact(m)} · ${isInvoice ? "Rev" : "Budget"} ${formatDeepMoney(mMetrics.limitAmount, 0, currencySymbol, thousandsSeparator)} · Remaining ${formatDeepMoney(mMetrics.remainingAmount, 0, currencySymbol, thousandsSeparator)} · ${mSlots.length} ${isInvoice ? "inv" : "cost"}${mSlots.length === 1 ? "" : "s"}`}
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  onClick={() => openJobDetailHost(m)}
                  style={{
                    padding: "5px 9px",
                    minHeight: isMobile ? "38px" : undefined,
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#334155",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Open job
                </button>
                <button
                  type="button"
                  disabled={saving || normalizedItems.length === 0}
                  onClick={() => handlePickJob(m)}
                  style={{
                    padding: "5px 11px",
                    minHeight: isMobile ? "38px" : undefined,
                    borderRadius: "6px",
                    border: "1px solid #0047AB",
                    background: isMatch ? "#0047AB" : "#ffffff",
                    color: isMatch ? "#ffffff" : "#0047AB",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 700,
                    cursor: saving || normalizedItems.length === 0 ? "not-allowed" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "5px",
                  }}
                >
                  {saving && savingTargetKey === `${getJobKey(m)}::` ? (
                    <>
                      <Spinner size={11} color={isMatch ? "#ffffff" : "#0047AB"} />
                      <span>Saving...</span>
                    </>
                  ) : (
                    "Assign →"
                  )}
                </button>
              </div>
            </div>
          );
        })}
        {hiddenFutureCount > 0 && (
          <button
            type="button"
            onClick={() => toggleShowAllFutureSeries(entryKey)}
            style={{
              alignSelf: "flex-start",
              padding: "4px 10px",
              borderRadius: "6px",
              border: "1px solid #d8b4fe",
              background: "#ffffff",
              color: "#6b21a8",
              fontSize: "var(--pma-text-xs, 11.5px)",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            {`Show ${hiddenFutureCount} more future month${hiddenFutureCount === 1 ? "" : "s"}`}
          </button>
        )}
        </div>
      </div>
    );
  };

  const colSpanCount = isInvoice ? 9 : 10;

  return (
    <div
      ref={containerRef}
      onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, containerRef.current)}
      style={{ display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0, overflow: "hidden" }}
    >
      {/* Error banner */}
      {errorMsg && (
        <div style={{ margin: "8px 16px 0", padding: "9px 12px", borderRadius: "6px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, flexShrink: 0 }}>
          {errorMsg}
        </div>
      )}

      {/* Pinned saving status banner for standalone modal (hidden on mobile or when a child modal already shows Saving...) */}
      {saving && !embedded && !hasOpenChildModal && !isMobile && (
        <div
          role="status"
          aria-live="polite"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: "8px",
            padding: "8px 16px",
            background: "#0047AB",
            color: "#ffffff",
            fontSize: "var(--pma-text-sm, 12.5px)",
            fontWeight: 700,
            flexShrink: 0,
          }}
        >
          <Spinner size={13} color="#ffffff" />
          <span>{isInvoice ? "Saving invoice assignment..." : "Saving cost assignment..."}</span>
        </div>
      )}

      {/* Overrun / period budget inline confirmation for direct costs */}
      {overrunPrompt && (() => {
        const re = overrunPrompt.retainerEval || null;
        const isUnderrun = Boolean(re?.isUnderrun);
        return (
          <div style={{ padding: "18px 20px", display: "flex", flexDirection: "column", gap: "14px", overflowY: "auto" }}>
            <div
              style={{
                background: isUnderrun ? "#eff6ff" : "#fffbeb",
                border: isUnderrun ? "1px solid #bfdbfe" : "1px solid #fde68a",
                borderRadius: "8px",
                padding: "14px 16px",
              }}
            >
              <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: isUnderrun ? "#1e3a8a" : "#92400e", marginBottom: "6px" }}>
                {re
                  ? isUnderrun
                    ? `Direct cost is lower than ${re.periodLabel} budget`
                    : `Direct cost exceeds ${re.periodLabel} budget`
                  : "Direct costs budget overrun"}
              </div>
              <div style={{ fontSize: "var(--pma-text-base, 13px)", color: isUnderrun ? "#1e40af" : "#78350f", lineHeight: 1.45 }}>
                {re ? (
                  isUnderrun ? (
                    <>
                      Assigning this {normalizedItems.length === 1 ? "bill" : "batch"} to{" "}
                      <strong>{formatClientNameDisplay(overrunPrompt.job.client)} — {overrunPrompt.job.jobName} ({re.periodLabel})</strong> brings committed direct costs for {re.periodLabel} to{" "}
                      <strong>{formatDeepMoney(re.projectedTotal, 2, currencySymbol, thousandsSeparator)}</strong>, against the current {re.periodLabel} budget of{" "}
                      <strong>{formatDeepMoney(re.currentBudget, 2, currencySymbol, thousandsSeparator)}</strong>. If no further bills are expected for {re.periodLabel}, you can cap this month&apos;s budget at{" "}
                      <strong>{formatDeepMoney(re.projectedTotal, 2, currencySymbol, thousandsSeparator)}</strong> to remove the{" "}
                      <strong>{formatDeepMoney(re.remainingPlaceholderIfKept, 2, currencySymbol, thousandsSeparator)}</strong> remaining placeholder.
                    </>
                  ) : (
                    <>
                      Assigning this {normalizedItems.length === 1 ? "bill" : "batch"} to{" "}
                      <strong>{formatClientNameDisplay(overrunPrompt.job.client)} — {overrunPrompt.job.jobName} ({re.periodLabel})</strong> brings committed direct costs for {re.periodLabel} to{" "}
                      <strong>{formatDeepMoney(re.projectedTotal, 2, currencySymbol, thousandsSeparator)}</strong>, which exceeds the current {re.periodLabel} budget of{" "}
                      <strong>{formatDeepMoney(re.currentBudget, 2, currencySymbol, thousandsSeparator)}</strong>.
                    </>
                  )
                ) : (
                  <>
                    Assigning this {normalizedItems.length === 1 ? "bill" : "batch"} to{" "}
                    <strong>{formatClientNameDisplay(overrunPrompt.job.client)} — {overrunPrompt.job.jobName}</strong> brings total committed direct costs to{" "}
                    <strong>{formatDeepMoney(overrunPrompt.projectedTotal, 2, currencySymbol, thousandsSeparator)}</strong>, which exceeds the current direct costs budget of{" "}
                    <strong>{formatDeepMoney(overrunPrompt.currentLimit, 2, currencySymbol, thousandsSeparator)}</strong>.
                  </>
                )}
              </div>
            </div>
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", justifyContent: "flex-end" }}>
              <button
                type="button"
                disabled={saving}
                onClick={() => setOverrunPrompt(null)}
                style={{ padding: "8px 14px", minHeight: isMobile ? "44px" : undefined, borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, cursor: "pointer" }}
              >
                Back
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() =>
                  executeBatchAssign({
                    job: overrunPrompt.job,
                    targetRowNumber: overrunPrompt.targetRowNumber,
                    replacePlaceholderSlot: overrunPrompt.replacePlaceholderSlot,
                    keepManualPlaceholders: overrunPrompt.keepManualPlaceholders,
                    updateJobBudget: false,
                    keepJobBudget: Boolean(re),
                    crmOverride: Boolean(overrunPrompt.crmOpts?.crmOverride),
                    overrideNote: overrunPrompt.crmOpts?.overrideNote || "",
                  })
                }
                style={{ padding: "8px 14px", minHeight: isMobile ? "44px" : undefined, borderRadius: "6px", border: "1px solid #cbd5e1", background: "#f8fafc", color: "#1e293b", fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, cursor: saving ? "wait" : "pointer", display: "inline-flex", alignItems: "center", gap: "6px" }}
              >
                {saving ? (
                  <>
                    <Spinner size={12} color="#1e293b" />
                    <span>Saving...</span>
                  </>
                ) : re ? (
                  `Keep ${re.periodLabel} budget at ${formatDeepMoney(re.currentBudget, 2, currencySymbol, thousandsSeparator)}`
                ) : (
                  "Keep current budget"
                )}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() =>
                  executeBatchAssign({
                    job: overrunPrompt.job,
                    targetRowNumber: overrunPrompt.targetRowNumber,
                    replacePlaceholderSlot: overrunPrompt.replacePlaceholderSlot,
                    keepManualPlaceholders: overrunPrompt.keepManualPlaceholders,
                    ...(re?.retainerKind === "fixed"
                      ? {
                          updateJobBudget: false,
                          updatePeriodDirectCost: true,
                          newPeriodDirectCosts: re.projectedTotal,
                          retainerPeriodIndex: re.periodIndex,
                          retainerRowOffset: re.rowOffset,
                          retainerPeriodYm: re.periodYm,
                          retainerPeriodId: re.retainerPeriodId || null,
                        }
                      : {
                          updateJobBudget: true,
                          newJobBudget: overrunPrompt.projectedTotal,
                        }),
                    crmOverride: Boolean(overrunPrompt.crmOpts?.crmOverride),
                    overrideNote: overrunPrompt.crmOpts?.overrideNote || "",
                  })
                }
                style={{ padding: "8px 16px", minHeight: isMobile ? "44px" : undefined, borderRadius: "6px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, cursor: "pointer", display: "inline-flex", alignItems: "center", gap: "6px" }}
              >
                {saving ? (
                  <><Spinner size={12} color="#ffffff" /> Saving...</>
                ) : re ? (
                  `${isUnderrun ? "Set" : "Update"} ${re.periodLabel} budget to ${formatDeepMoney(re.projectedTotal, 2, currencySymbol, thousandsSeparator)}`
                ) : (
                  `Update budget to ${formatDeepMoney(overrunPrompt.projectedTotal, 2, currencySymbol, thousandsSeparator)}`
                )}
              </button>
            </div>
          </div>
        );
      })()}

      {/* Pipeline CRM-aware confirmation for direct costs */}
      {!overrunPrompt && pipelineConfirmCtx && (
        <div style={{ padding: "18px 20px", display: "flex", flexDirection: "column", gap: "14px", overflowY: "auto" }}>
          <div style={{ background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px", padding: "14px 16px" }}>
            <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#1e3a8a", marginBottom: "6px" }}>
              Confirm pipeline job and assign cost
            </div>
            <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#1e40af", lineHeight: 1.45 }}>
              <strong>{formatClientNameDisplay(pipelineConfirmCtx.job.client)} — {pipelineConfirmCtx.job.jobName}</strong> is currently a pipeline job. Assigning direct costs will move it to Confirmed jobs first.
            </div>
            {pipelineConfirmCtx.pipelinePromotion?.blockedByCrmPermissions && (
              <div style={{ marginTop: "10px", padding: "8px 10px", borderRadius: "6px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600 }}>
                {`This deal is managed by ${pipelineConfirmCtx.pipelinePromotion.crmDisplayName}. Only users with CRM override permission can promote it in Pulse.`}
              </div>
            )}
            {pipelineConfirmCtx.pipelinePromotion?.requiresCrmOverride && !pipelineConfirmCtx.pipelinePromotion?.blockedByCrmPermissions && (
              <div style={{ marginTop: "10px", display: "flex", flexDirection: "column", gap: "8px" }}>
                <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#1e293b", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={crmOverrideChecked}
                    onChange={(e) => setCrmOverrideChecked(e.target.checked)}
                    style={{ marginTop: "2px" }}
                  />
                  <span>{`Override ${pipelineConfirmCtx.pipelinePromotion.crmDisplayName} pipeline stage and promote this job`}</span>
                </label>
                <input
                  type="text"
                  placeholder="Optional reason for overriding CRM stage..."
                  value={crmOverrideNote}
                  onChange={(e) => setCrmOverrideNote(e.target.value)}
                  style={{ padding: "6px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)" }}
                />
              </div>
            )}
          </div>
          <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end", flexWrap: "wrap" }}>
            <button
              type="button"
              disabled={saving}
              onClick={() => setPipelineConfirmCtx(null)}
              style={{ padding: "8px 14px", minHeight: isMobile ? "44px" : undefined, borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, cursor: "pointer" }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={
                saving ||
                Boolean(pipelineConfirmCtx.pipelinePromotion?.blockedByCrmPermissions) ||
                Boolean(pipelineConfirmCtx.pipelinePromotion?.requiresCrmOverride && !crmOverrideChecked)
              }
              onClick={() => {
                const ctx = pipelineConfirmCtx;
                const opts = {
                  crmOverride: Boolean(ctx.pipelinePromotion?.requiresCrmOverride && crmOverrideChecked),
                  overrideNote: crmOverrideNote,
                };
                setPipelineConfirmCtx(null);
                ctx.proceed(opts);
              }}
              style={{
                padding: "8px 16px",
                minHeight: isMobile ? "44px" : undefined,
                borderRadius: "6px",
                border: "none",
                background:
                  pipelineConfirmCtx.pipelinePromotion?.blockedByCrmPermissions ||
                  (pipelineConfirmCtx.pipelinePromotion?.requiresCrmOverride && !crmOverrideChecked)
                    ? "#94a3b8"
                    : "#0047AB",
                color: "#ffffff",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              Confirm job and continue
            </button>
          </div>
        </div>
      )}

      {/* Search, stage tabs & filters */}
      {!overrunPrompt && !pipelineConfirmCtx && (
        <>
          {isMobilePortrait ? (
            <div
              style={{
                padding: "8px 16px",
                borderBottom: "1px solid #e2e8f0",
                display: "flex",
                alignItems: "center",
                gap: "8px",
                flexWrap: "nowrap",
                background: "#f8fafc",
                flexShrink: 0,
              }}
            >
              <DeferredSearchInput
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                showClearButton
                placeholder="Search client, job name or code..."
                style={{
                  flex: "1 1 0%",
                  minWidth: 0,
                  padding: "8px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  fontSize: "var(--pma-text-input, 13px)",
                  background: "#ffffff",
                }}
              />
              {(() => {
                const activeFilterCount =
                  (showZeroRemaining ? 1 : 0) +
                  (showCompleted ? 1 : 0) +
                  (pipelineExists && searchPipeline ? 1 : 0);
                return (
                  <button
                    type="button"
                    aria-label="Filter jobs"
                    onClick={() => setMobileFiltersOpen(true)}
                    style={{
                      padding: "0 11px",
                      minHeight: "36px",
                      borderRadius: "6px",
                      border: activeFilterCount > 0 ? "1.5px solid #0047AB" : "1px solid #cbd5e1",
                      background: activeFilterCount > 0 ? "#eff6ff" : "#ffffff",
                      color: activeFilterCount > 0 ? "#0047AB" : "#334155",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 700,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                      flexShrink: 0,
                    }}
                  >
                    {activeFilterCount > 0 ? `Filters (${activeFilterCount})` : "Filters"}
                  </button>
                );
              })()}
            </div>
          ) : (
            <div
              style={{
                padding: isShortMobile ? "5px 12px" : isMobile ? "10px 12px" : "10px 16px",
                borderBottom: "1px solid #e2e8f0",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
                flexWrap: "wrap",
                background: "#f8fafc",
                flexShrink: 0,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", flex: "1 1 260px", minWidth: 0 }}>
                <DeferredSearchInput
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  showClearButton
                  placeholder="Search client, job name or project code..."
                  style={{
                    flex: "1 1 210px",
                    minWidth: "160px",
                    padding: isMobile ? "9px 10px" : "7px 10px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    fontSize: "var(--pma-text-input, 13px)",
                    background: "#ffffff",
                  }}
                />
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569", cursor: "pointer", whiteSpace: "nowrap" }}>
                  <input
                    type="checkbox"
                    checked={showZeroRemaining}
                    onChange={(e) => setShowZeroRemaining(e.target.checked)}
                    style={{ margin: 0 }}
                  />
                  <span>{`Show jobs with ${currencySymbol}0 remaining`}</span>
                </label>
                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569", cursor: "pointer", whiteSpace: "nowrap" }}>
                  <input
                    type="checkbox"
                    checked={showCompleted}
                    onChange={(e) => setShowCompleted(e.target.checked)}
                    style={{ margin: 0 }}
                  />
                  <span>Show completed jobs</span>
                </label>
                {pipelineExists && (
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569", cursor: "pointer", whiteSpace: "nowrap" }}>
                    <input
                      type="checkbox"
                      checked={searchPipeline}
                      onChange={(e) => setSearchPipeline(e.target.checked)}
                      style={{ margin: 0 }}
                    />
                    <span>Search pipeline</span>
                  </label>
                )}
                {isInvoice && normalizedItems.length === 1 && typeof onCreateNewJob === "function" && !embedded && (
                  <button
                    type="button"
                    disabled={effectiveReadOnly || saving}
                    onClick={() => { if (!effectiveReadOnly) onCreateNewJob(normalizedItems[0]); }}
                    style={{
                      padding: "6px 11px",
                      borderRadius: "6px",
                      border: "1px solid #0047AB",
                      background: "#ffffff",
                      color: "#0047AB",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 700,
                      cursor: "pointer",
                    }}
                  >
                    + Create new job
                  </button>
                )}
              </div>
            </div>
          )}

          {!effectiveReadOnly && smartMatchingEnabled !== false && learnedMatchingBundle?.enabled !== false && (
            <div style={{ padding: isMobilePortrait ? "8px 16px" : "6px 16px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", display: "flex", alignItems: "center", justifyContent: "flex-start", flexShrink: 0 }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-xs, 12px)", color: "#475569", cursor: "pointer" }}>
                <input type="checkbox" checked={rememberMapping} onChange={(e) => setRememberMapping(e.target.checked)} />
                Remember this mapping for future matches
              </label>
            </div>
          )}

          <div style={{ flex: "1 1 auto", overflowY: "auto", scrollbarGutter: "stable", padding: isMobilePortrait ? "10px 16px 20px" : isMobile ? "10px 12px 16px" : "0 0 8px", minHeight: 0 }}>
            {displayEntries.length === 0 ? (
              <div style={{ padding: "36px 20px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)", display: "flex", flexDirection: "column", alignItems: "center", gap: "10px" }}>
                <span>
                  {searchPipeline
                    ? isInvoice
                      ? "No confirmed or pipeline jobs match your filter."
                      : "No confirmed or pipeline jobs match your filter."
                    : isInvoice
                      ? "No confirmed jobs with uninvoiced revenue remaining match your filter."
                      : "No confirmed jobs with unassigned direct costs remaining match your filter."}
                </span>
                {!showZeroRemaining && hiddenZeroRemainingCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowZeroRemaining(true)}
                    style={{
                      padding: "7px 12px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#0047AB",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    {`Show jobs with ${currencySymbol}0 remaining (${hiddenZeroRemainingCount})`}
                  </button>
                )}
              </div>
            ) : isMobile && !isLandscapeWide ? (
              /* Mobile portrait job cards — zero horizontal scroll, all 4 columns kept for direct costs */
              <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                {displayEntries.map(({ entry, key, isSeries, isPipeline, score, hasMatchingMonth, isRecurringMonthly, focusMonthLabel, openPeriodRows, revenueAmount, limitAmount, committedAmount, remainingAmount }) => {
                  const typeBadge = resolveJobTypeBadge(entry);
                  const isMatch = score >= matchBadgeThreshold;
                  const isExpanded = expandedKeys.has(key) || (isSeries && (Boolean(searchTerm.trim()) || hasMatchingMonth));
                  const slots = isSeries ? [] : (isInvoice ? (entry.invoices || []) : (entry.directExpenses || []));
                  const placeholderSummary = (() => {
                    if (isSeries || slots.length === 0) return "";
                    let phTotal = 0;
                    let phCount = 0;
                    for (const s of slots) {
                      const isReal = isInvoice ? isInvoiceSlotReal(s) : isExpenseSlotReal(s);
                      if (!isReal) {
                        phCount += 1;
                        phTotal += parseMoney(s?.amount, thousandsSeparator) || 0;
                      }
                    }
                    const baseLabel = `${slots.length} existing ${isInvoice ? (slots.length === 1 ? "invoice" : "invoices") : (slots.length === 1 ? "cost" : "costs")}`;
                    if (phCount > 0 && phTotal > 0.005) {
                      return `${baseLabel} (incl. ${formatDeepMoney(phTotal, 0, currencySymbol, thousandsSeparator)} placeholder)`;
                    }
                    if (phCount > 0) {
                      return `${baseLabel} (incl. placeholder)`;
                    }
                    return baseLabel;
                  })();
                  return (
                    <div
                      key={key}
                      style={{
                        borderRadius: "10px",
                        border: isMatch ? "1.5px solid #3b82f6" : "1px solid #e2e8f0",
                        background: isMatch ? "#f8fbff" : "#ffffff",
                        overflow: "hidden",
                      }}
                    >
                      <div
                        onClick={() => toggleExpand(key)}
                        style={{ padding: "11px 12px 9px", display: "flex", flexDirection: "column", gap: "6px", cursor: "pointer" }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, color: "#475569" }}>{formatClientNameDisplay(entry.client)}</div>
                            <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0f172a", marginTop: "1px" }}>
                              {entry.displayJobName || entry.jobName || entry.seriesName || "—"}
                            </div>
                          </div>
                          <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#64748b", paddingTop: "2px", flexShrink: 0 }}>
                            {isExpanded ? "▾" : "▸"}
                          </span>
                        </div>

                        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                          <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, padding: "2px 7px", borderRadius: "999px", background: typeBadge.bg, color: typeBadge.color, border: `1px solid ${typeBadge.border}` }}>
                            {typeBadge.label}
                          </span>
                          {isPipeline && (
                            <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, padding: "2px 7px", borderRadius: "999px", background: "#fff7ed", color: "#c2410c", border: "1px solid #fed7aa" }}>
                              Pipeline
                            </span>
                          )}
                          {isMatch && (
                            <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, padding: "2px 7px", borderRadius: "999px", background: "#dbeafe", color: "#1d4ed8", border: "1px solid #93c5fd" }}>
                              Potential match
                            </span>
                          )}
                          {smartMatchingEnabled && normalizedItems[0] && (() => { const lb = describeLearnedCandidateBadge(itemType === "invoice" ? "invoice" : "directCost", normalizedItems[0], entry, learnedMatchingBundle); return lb ? <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 600, padding: "2px 7px", borderRadius: "999px", background: "#ecfdf5", color: "#047857", border: "1px solid #a7f3d0" }}>{lb}</span> : null; })()}
                          {isSeries && hasMatchingMonth && (
                            <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, padding: "2px 7px", borderRadius: "999px", background: "#f3e8ff", color: "#6b21a8", border: "1px solid #d8b4fe" }}>
                              Includes matching month
                            </span>
                          )}
                          <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>{formatJobDatesCompact(entry)}</span>
                        </div>

                        <div
                          style={{
                            display: "grid",
                            gridTemplateColumns: isInvoice ? "repeat(3, minmax(0, 1fr))" : "repeat(4, minmax(0, 1fr))",
                            gap: isInvoice ? "8px" : "4px",
                            marginTop: "2px",
                          }}
                        >
                          {!isInvoice && (
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b", whiteSpace: "nowrap" }}>Revenue</div>
                              <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, color: "#0f172a", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                                {formatDeepMoney(revenueAmount, 0, currencySymbol, thousandsSeparator)}
                                {isRecurringMonthly && <span style={{ fontSize: "var(--pma-text-2xs, 9.5px)", fontWeight: 500, color: "#64748b" }}>/mo</span>}
                              </div>
                            </div>
                          )}
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: isInvoice ? "var(--pma-text-xs, 11px)" : "var(--pma-text-2xs, 10px)", color: "#64748b", whiteSpace: "nowrap" }}>{isInvoice ? "Revenue" : "Budget"}</div>
                            <div style={{ fontSize: isInvoice ? "var(--pma-text-base, 13px)" : "var(--pma-text-xs, 11.5px)", fontWeight: 700, color: "#334155", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                              {formatDeepMoney(limitAmount, 0, currencySymbol, thousandsSeparator)}
                              {isRecurringMonthly && <span style={{ fontSize: "var(--pma-text-2xs, 9.5px)", fontWeight: 500, color: "#64748b" }}>/mo</span>}
                            </div>
                          </div>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: isInvoice ? "var(--pma-text-xs, 11px)" : "var(--pma-text-2xs, 10px)", color: "#64748b", whiteSpace: "nowrap" }}>{isInvoice ? "Invoiced" : "Assigned"}</div>
                            <div style={{ fontSize: isInvoice ? "var(--pma-text-base, 13px)" : "var(--pma-text-xs, 11.5px)", fontWeight: 700, color: "#475569", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                              {formatDeepMoney(committedAmount, 0, currencySymbol, thousandsSeparator)}
                            </div>
                            {isRecurringMonthly && focusMonthLabel && (
                              <div style={{ fontSize: "var(--pma-text-2xs, 9.5px)", color: "#64748b", whiteSpace: "nowrap" }}>{focusMonthLabel}</div>
                            )}
                          </div>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: isInvoice ? "var(--pma-text-xs, 11px)" : "var(--pma-text-2xs, 10px)", color: "#64748b", whiteSpace: "nowrap" }}>{isInvoice ? "Remaining" : "Unassigned"}</div>
                            <div style={{ fontSize: isInvoice ? "var(--pma-text-base, 13px)" : "var(--pma-text-xs, 11.5px)", fontWeight: 700, color: remainingAmount > 0.005 ? "#0047AB" : "#64748b", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                              {formatDeepMoney(remainingAmount, 0, currencySymbol, thousandsSeparator)}
                            </div>
                            {isRecurringMonthly && focusMonthLabel && (
                              <div style={{ fontSize: "var(--pma-text-2xs, 9.5px)", color: "#64748b", whiteSpace: "nowrap" }}>{focusMonthLabel}</div>
                            )}
                          </div>
                        </div>

                        {!isSeries && !isExpanded && (
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: "8px",
                              fontSize: "var(--pma-text-xs, 11.5px)",
                              color: "#475569",
                              background: "#f8fafc",
                              border: "1px solid #f1f5f9",
                              borderRadius: "6px",
                              padding: "5px 8px",
                              marginTop: "2px",
                            }}
                          >
                            <span style={{ minWidth: 0 }}>{placeholderSummary || "Job details"}</span>
                            <span style={{ color: "#64748b", fontWeight: 700, flexShrink: 0 }}>▸</span>
                          </div>
                        )}
                      </div>

                      {isExpanded && (isSeries ? renderVariableSeriesExpanded(entry, key) : renderExpandedJobDrawer(entry, key))}

                      <div style={{ padding: "8px 12px 10px", borderTop: "1px solid #f1f5f9", background: "#ffffff" }}>
                        {isSeries ? (
                          <button
                            type="button"
                            onClick={() => toggleExpand(key)}
                            style={{ width: "100%", minHeight: "40px", borderRadius: "8px", border: "1px solid #6b21a8", background: "#f5f3ff", color: "#6b21a8", fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, cursor: "pointer" }}
                          >
                            {isExpanded ? "Hide months" : `Choose month (${(entry.varSeriesMonths || []).length})`}
                          </button>
                        ) : (() => {
                          const targetRowForBtn = !isSeries && openPeriodRows?.length === 1 ? openPeriodRows[0].rowNum : "";
                          const isBtnSaving = saving && savingTargetKey === `${getJobKey(entry)}::${targetRowForBtn || ""}`;
                          return (
                            <button
                              type="button"
                              disabled={saving || normalizedItems.length === 0}
                              onClick={() => {
                                if (!isSeries && openPeriodRows?.length === 1) {
                                  handlePickJob(entry, openPeriodRows[0].rowNum, openPeriodRows[0].monthLabel);
                                } else {
                                  handlePickJob(entry);
                                }
                              }}
                              style={{
                                width: "100%",
                                minHeight: "40px",
                                borderRadius: "8px",
                                border: normalizedItems.length === 0 ? "none" : "1.5px solid #0047AB",
                                background: normalizedItems.length === 0 ? "#94a3b8" : isMatch ? "#0047AB" : "#ffffff",
                                color: normalizedItems.length === 0 || isMatch ? "#ffffff" : "#0047AB",
                                fontSize: "var(--pma-text-base, 13px)",
                                fontWeight: 700,
                                cursor: saving || normalizedItems.length === 0 ? "not-allowed" : "pointer",
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                                gap: "6px",
                              }}
                            >
                              {isBtnSaving ? (
                                <>
                                  <Spinner size={12} color={isMatch ? "#ffffff" : "#0047AB"} />
                                  <span>Saving...</span>
                                </>
                              ) : isPipeline ? (
                                "Confirm & assign →"
                              ) : (
                                "Assign to this job →"
                              )}
                            </button>
                          );
                        })()}
                      </div>
                    </div>
                  );
                })}
                {isInvoice && normalizedItems.length === 1 && typeof onCreateNewJob === "function" && (
                  <div
                    style={{
                      marginTop: "2px",
                      padding: "12px",
                      borderRadius: "10px",
                      border: "1px dashed #cbd5e1",
                      background: "#f8fafc",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "10px",
                    }}
                  >
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", fontWeight: 500 }}>
                      Can&apos;t find a matching job?
                    </span>
                    <button
                      type="button"
                      disabled={effectiveReadOnly || saving}
                      onClick={() => { if (!effectiveReadOnly) onCreateNewJob(normalizedItems[0]); }}
                      style={{
                        minHeight: "36px",
                        padding: "0 12px",
                        borderRadius: "7px",
                        border: "1px solid #0047AB",
                        background: "#ffffff",
                        color: "#0047AB",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 700,
                        cursor: "pointer",
                        whiteSpace: "nowrap",
                      }}
                    >
                      + Create new job
                    </button>
                  </div>
                )}
              </div>
            ) : (
              /* Desktop expandable table */
              <div style={{ overflowX: "auto", width: "100%" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-sm, 12.5px)", tableLayout: "fixed" }}>
                  <colgroup>
                    <col style={{ width: "32px" }} />
                    <col style={{ width: "14%" }} />
                    <col />
                    <col style={{ width: "132px" }} />
                    <col style={{ width: "195px" }} />
                    {!isInvoice && <col style={{ width: "88px" }} />}
                    <col style={{ width: "96px" }} />
                    <col style={{ width: "96px" }} />
                    <col style={{ width: "104px" }} />
                    <col style={{ width: "162px" }} />
                  </colgroup>
                  <thead>
                    <tr style={{ background: "#0047AB", color: "#ffffff", position: "sticky", top: 0, zIndex: 2 }}>
                      <th style={{ width: "30px", padding: "9px 6px 9px 12px" }} aria-label="Expand" />
                      <th style={{ padding: "9px 10px", textAlign: "left", fontWeight: 700, fontSize: "var(--pma-text-xs, 11.5px)", whiteSpace: "nowrap" }}>Client</th>
                      <th style={{ padding: "9px 10px", textAlign: "left", fontWeight: 700, fontSize: "var(--pma-text-xs, 11.5px)" }}>Job name</th>
                      <th style={{ padding: "9px 8px", textAlign: "left", fontWeight: 700, fontSize: "var(--pma-text-xs, 11.5px)", whiteSpace: "nowrap" }}>Dates</th>
                      <th style={{ padding: "9px 8px", textAlign: "left", fontWeight: 700, fontSize: "var(--pma-text-xs, 11.5px)", whiteSpace: "nowrap" }}>
                        {isInvoice ? "Existing invoices" : "Existing costs"}
                      </th>
                      {!isInvoice && (
                        <th style={{ padding: "9px 8px", textAlign: "right", fontWeight: 700, fontSize: "var(--pma-text-xs, 11.5px)", whiteSpace: "nowrap" }}>Revenue</th>
                      )}
                      <th style={{ padding: "9px 8px", textAlign: "right", fontWeight: 700, fontSize: "var(--pma-text-xs, 11.5px)", whiteSpace: "nowrap" }}>
                        {isInvoice ? "Revenue" : "Direct costs"}
                      </th>
                      <th style={{ padding: "9px 8px", textAlign: "right", fontWeight: 700, fontSize: "var(--pma-text-xs, 11.5px)", whiteSpace: "nowrap" }}>
                        {isInvoice ? "Invoiced" : "Assigned"}
                      </th>
                      <th style={{ padding: "9px 8px", textAlign: "right", fontWeight: 700, fontSize: "var(--pma-text-xs, 11.5px)", whiteSpace: "nowrap" }}>
                        {isInvoice ? "Left to invoice" : "Unassigned"}
                      </th>
                      <th style={{ padding: "9px 12px", textAlign: "right", fontWeight: 700, fontSize: "var(--pma-text-xs, 11.5px)", whiteSpace: "nowrap" }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {displayEntries.map(({ entry, key, isSeries, isPipeline, score, hasMatchingMonth, isRecurringMonthly, focusMonthLabel, openPeriodRows, revenueAmount, limitAmount, committedAmount, remainingAmount }, idx) => {
                      const typeBadge = resolveJobTypeBadge(entry);
                      const isMatch = score >= matchBadgeThreshold;
                      const isExpanded = expandedKeys.has(key) || (isSeries && Boolean(searchTerm.trim()));
                      const rowBg = isMatch ? "#f0f7ff" : idx % 2 === 0 ? "#ffffff" : "#fbfcfe";
                      const slots = isSeries ? [] : (isInvoice ? (entry.invoices || []) : (entry.directExpenses || []));

                      return (
                        <React.Fragment key={key}>
                          <tr
                            onClick={() => toggleExpand(key)}
                            style={{
                              background: rowBg,
                              borderBottom: isExpanded ? "none" : "1px solid #e2e8f0",
                              cursor: "pointer",
                            }}
                          >
                            <td style={{ padding: "9px 4px 9px 12px", verticalAlign: "top", color: "#64748b", fontSize: "var(--pma-text-sm, 12px)", userSelect: "none" }}>
                              {isExpanded ? "▾" : "▸"}
                            </td>
                            <td style={{ padding: "9px 10px", fontWeight: 600, color: "#0f172a", verticalAlign: "top", whiteSpace: "nowrap", maxWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
                              {formatClientNameDisplay(entry.client)}
                            </td>
                            <td style={{ padding: "9px 10px", color: "#1e293b", verticalAlign: "top" }}>
                              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                <span style={{ fontWeight: 600 }}>{entry.displayJobName || entry.jobName || entry.seriesName || "—"}</span>
                                <span
                                  style={{
                                    fontSize: "var(--pma-text-2xs, 10px)",
                                    fontWeight: 700,
                                    padding: "1px 6px",
                                    borderRadius: "999px",
                                    background: typeBadge.bg,
                                    color: typeBadge.color,
                                    border: `1px solid ${typeBadge.border}`,
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {typeBadge.label}
                                </span>
                                {isPipeline && (
                                  <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, padding: "1px 6px", borderRadius: "999px", background: "#fff7ed", color: "#c2410c", border: "1px solid #fed7aa", whiteSpace: "nowrap" }}>
                                    Pipeline
                                  </span>
                                )}
                                {isMatch && (
                                  <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, padding: "1px 6px", borderRadius: "999px", background: "#dbeafe", color: "#1d4ed8", border: "1px solid #93c5fd", whiteSpace: "nowrap" }}>
                                    Potential match
                                  </span>
                                )}
                                {smartMatchingEnabled !== false && normalizedItems[0] && (() => { const lb = describeLearnedCandidateBadge(itemType === "invoice" ? "invoice" : "directCost", normalizedItems[0], entry, learnedMatchingBundle); return lb ? <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 600, padding: "1px 6px", borderRadius: "999px", background: "#ecfdf5", color: "#047857", border: "1px solid #a7f3d0", whiteSpace: "nowrap" }}>{lb}</span> : null; })()}
                                {isSeries && hasMatchingMonth && (
                                  <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, padding: "1px 6px", borderRadius: "999px", background: "#f3e8ff", color: "#6b21a8", border: "1px solid #d8b4fe", whiteSpace: "nowrap" }}>
                                    Includes matching month
                                  </span>
                                )}
                                {entry.projectCode && entry.projectCode !== "-" && (
                                  <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#64748b", whiteSpace: "nowrap" }}>
                                    {`[${entry.projectCode}]`}
                                  </span>
                                )}
                                {entry.isCompleted && (
                                  <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 600, padding: "1px 5px", borderRadius: "4px", background: "#f1f5f9", color: "#475569", whiteSpace: "nowrap" }}>
                                    Completed
                                  </span>
                                )}
                              </div>
                            </td>
                            <td style={{ padding: "9px 8px", color: "#475569", whiteSpace: "nowrap", fontSize: "var(--pma-text-sm, 12px)", verticalAlign: "top" }}>
                              {formatJobDatesCompact(entry)}
                            </td>
                            <td style={{ padding: "9px 8px", verticalAlign: "top" }}>
                              {isSeries ? (
                                <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#6b21a8", fontWeight: 600 }}>
                                  {`${(entry.varSeriesMonths || []).length} monthly rows`}
                                </span>
                              ) : slots.length === 0 ? (
                                <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#94a3b8" }}>None</span>
                              ) : isExpanded ? (
                                <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600 }}>
                                  {`${slots.length} ${isInvoice ? (slots.length === 1 ? "invoice" : "invoices") : (slots.length === 1 ? "cost" : "costs")}`}
                                </span>
                              ) : (
                                <div style={{ display: "flex", gap: "4px", flexWrap: "wrap", maxWidth: "240px" }}>
                                  {slots.slice(0, 2).map((s, sIdx) => {
                                    const chip = buildCompactSlotChip(itemType, s, currencySymbol, thousandsSeparator);
                                    return (
                                      <span
                                        key={sIdx}
                                        style={{
                                          fontSize: "var(--pma-text-2xs, 10.5px)",
                                          padding: "1px 6px",
                                          borderRadius: "4px",
                                          background: chip.isPh ? "#faf5ff" : "#f1f5f9",
                                          color: chip.isPh ? "#7e22ce" : "#334155",
                                          border: chip.isPh ? "1px dashed #c084fc" : "1px solid #e2e8f0",
                                          whiteSpace: "nowrap",
                                        }}
                                      >
                                        {chip.label}
                                      </span>
                                    );
                                  })}
                                  {slots.length > 2 && (
                                    <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#0047AB", fontWeight: 600, whiteSpace: "nowrap" }}>
                                      {`+${slots.length - 2} more`}
                                    </span>
                                  )}
                                </div>
                              )}
                            </td>
                            {!isInvoice && (
                              <td style={{ padding: "9px 8px", textAlign: "right", color: "#334155", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", verticalAlign: "top" }}>
                                {`${formatDeepMoney(revenueAmount, 0, currencySymbol, thousandsSeparator)}${isRecurringMonthly ? "/mo" : ""}`}
                              </td>
                            )}
                            <td style={{ padding: "9px 8px", textAlign: "right", color: "#334155", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", verticalAlign: "top" }}>
                              {`${formatDeepMoney(limitAmount, 0, currencySymbol, thousandsSeparator)}${isRecurringMonthly ? "/mo" : ""}`}
                            </td>
                            <td style={{ padding: "9px 8px", textAlign: "right", color: "#475569", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", verticalAlign: "top" }}>
                              <div>{formatDeepMoney(committedAmount, 0, currencySymbol, thousandsSeparator)}</div>
                              {isRecurringMonthly && focusMonthLabel && (
                                <div style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 500, color: "#64748b", marginTop: "1px" }}>{focusMonthLabel}</div>
                              )}
                            </td>
                            <td
                              style={{
                                padding: "9px 8px",
                                textAlign: "right",
                                fontWeight: 700,
                                color: remainingAmount > 0.005 ? "#0047AB" : "#64748b",
                                fontVariantNumeric: "tabular-nums",
                                whiteSpace: "nowrap",
                                verticalAlign: "top",
                              }}
                            >
                              <div>{formatDeepMoney(remainingAmount, 0, currencySymbol, thousandsSeparator)}</div>
                              {isRecurringMonthly && focusMonthLabel && (
                                <div style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 500, color: "#64748b", marginTop: "1px" }}>{focusMonthLabel}</div>
                              )}
                            </td>
                            <td style={{ padding: "9px 12px", textAlign: "right", whiteSpace: "nowrap", verticalAlign: "top" }} onClick={(e) => e.stopPropagation()}>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                                <button
                                  type="button"
                                  onClick={() => openJobDetailHost(entry)}
                                  style={{
                                    padding: "4px 8px",
                                    borderRadius: "5px",
                                    border: "1px solid #cbd5e1",
                                    background: "#ffffff",
                                    color: "#334155",
                                    fontSize: "var(--pma-text-xs, 11px)",
                                    fontWeight: 600,
                                    cursor: "pointer",
                                  }}
                                >
                                  Open job
                                </button>
                                {isSeries ? (
                                  <button
                                    type="button"
                                    onClick={() => toggleExpand(key)}
                                    style={{
                                      padding: "4px 9px",
                                      borderRadius: "5px",
                                      border: "1px solid #6b21a8",
                                      background: "#f5f3ff",
                                      color: "#6b21a8",
                                      fontSize: "var(--pma-text-xs, 11px)",
                                      fontWeight: 700,
                                      cursor: "pointer",
                                    }}
                                  >
                                    {isExpanded ? "Hide months" : "Months ▾"}
                                  </button>
                                ) : (() => {
                                  const targetRowForBtn = !isSeries && openPeriodRows?.length === 1 ? openPeriodRows[0].rowNum : "";
                                  const isBtnSaving = saving && savingTargetKey === `${getJobKey(entry)}::${targetRowForBtn || ""}`;
                                  return (
                                    <button
                                      type="button"
                                      disabled={saving || normalizedItems.length === 0}
                                      onClick={() => {
                                        if (!isSeries && openPeriodRows?.length === 1) {
                                          handlePickJob(entry, openPeriodRows[0].rowNum, openPeriodRows[0].monthLabel);
                                        } else {
                                          handlePickJob(entry);
                                        }
                                      }}
                                      style={{
                                        padding: "4px 10px",
                                        borderRadius: "5px",
                                        border: "1px solid #0047AB",
                                        background: isMatch && normalizedItems.length > 0 ? "#0047AB" : "#ffffff",
                                        color: isMatch && normalizedItems.length > 0 ? "#ffffff" : "#0047AB",
                                        fontSize: "var(--pma-text-xs, 11.5px)",
                                        fontWeight: 700,
                                        cursor: saving || normalizedItems.length === 0 ? "not-allowed" : "pointer",
                                        display: "inline-flex",
                                        alignItems: "center",
                                        gap: "5px",
                                      }}
                                    >
                                      {isBtnSaving ? (
                                        <>
                                          <Spinner size={11} color={isMatch && normalizedItems.length > 0 ? "#ffffff" : "#0047AB"} />
                                          <span>Saving...</span>
                                        </>
                                      ) : isPipeline ? (
                                        "Confirm & assign →"
                                      ) : (
                                        "Assign →"
                                      )}
                                    </button>
                                  );
                                })()}
                              </div>
                            </td>
                          </tr>
                          {isExpanded && (
                            <tr style={{ borderBottom: "1px solid #cbd5e1" }}>
                              <td colSpan={colSpanCount} style={{ padding: 0, overflow: "hidden" }}>
                                {isSeries ? renderVariableSeriesExpanded(entry, key) : renderExpandedJobDrawer(entry, key)}
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      {/* Placeholder choice modal */}
      {placeholderPrompt && (
        <PlaceholderChoiceModal
          isOpen={true}
          type={isInvoice ? "invoice" : "expense"}
          job={placeholderPrompt.job}
          itemToPlace={normalizedItems[0]}
          itemsToPlace={normalizedItems}
          manualPlaceholders={placeholderPrompt.manualPlaceholders}
          onReplaceManual={(chosen) => {
            const ctx = placeholderPrompt;
            setPlaceholderPrompt(null);
            ctx.onChosen(
              {
                slotNum: chosen.slotNumber || chosen.slotNum || 1,
                rowNumber: chosen.rowNumber || chosen.rowNum || null,
                ref: chosen.ref || "",
                appId: chosen.appId || "",
                desc: chosen.desc || chosen.description || "",
                amount: chosen.amount,
                allowReplaceBlankStatusRef: Boolean(chosen._isBlankStatusRef),
              },
              true
            );
          }}
          onUseAuto={() => {
            const ctx = placeholderPrompt;
            setPlaceholderPrompt(null);
            ctx.onChosen(null, true);
          }}
          onClose={() => setPlaceholderPrompt(null)}
        />
      )}

      {/* Rich PlaceInvoiceModal (recharged expenses, line items, date mismatch, client/job name, variable retainers, CRM override) */}
      {placeInvoiceCtx && (
        <PlaceInvoiceModal
          isOpen={true}
          onClose={() => !saving && setPlaceInvoiceCtx(null)}
          isSaving={saving}
          error={errorMsg}
          job={placeInvoiceCtx.job}
          invoice={normalizedItems.length === 1 ? normalizedItems[0] : null}
          invoices={normalizedItems.length > 1 ? normalizedItems : null}
          targetRowNum={placeInvoiceCtx.replacePlaceholderSlot?.rowNumber || placeInvoiceCtx.targetRowNumber || null}
          targetSlotNum={placeInvoiceCtx.replacePlaceholderSlot?.slotNum || null}
          slot={placeInvoiceCtx.replacePlaceholderSlot || null}
          monthLabel={placeInvoiceCtx.monthLabel || ""}
          isRetainer={Boolean(placeInvoiceCtx.job?.isRetainer || String(placeInvoiceCtx.job?.projectRetainer || "").toLowerCase().includes("retainer"))}
          isAdmin={isSysAdmin}
          allowJobNameEdit={true}
          pipelinePromotion={placeInvoiceCtx.pipelinePromotion}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          zIndex={10065}
          smartMatchingEnabled={smartMatchingEnabled}
          initialRememberMapping={rememberMapping}
          onConfirm={(opts) => {
            executeBatchAssign({
              job: placeInvoiceCtx.job,
              targetRowNumber: placeInvoiceCtx.targetRowNumber || null,
              replacePlaceholderSlot: placeInvoiceCtx.replacePlaceholderSlot || null,
              keepManualPlaceholders: Boolean(placeInvoiceCtx.keepManualPlaceholders),
              updateJobRevenue: Boolean(opts?.updateJobRevenue),
              newJobRevenue: opts?.newJobRevenue,
              updateJobRecharged: Boolean(opts?.updateJobRecharged),
              newJobRecharged: opts?.newJobRecharged,
              keepJobRevenue: Boolean(opts?.keepJobRevenue),
              unlinkExternalRevenue: Boolean(opts?.unlinkExternalRevenue),
              ...(opts?.retainerFeeMode
                ? {
                    retainerFeeMode: opts.retainerFeeMode,
                    newPeriodRevenue: opts.newPeriodRevenue,
                    newRetainerMonthlyFee: opts.newRetainerMonthlyFee,
                    retainerPeriodIndex: opts.retainerPeriodIndex,
                    retainerRowOffset: opts.retainerRowOffset,
                    retainerPeriodYm: opts.retainerPeriodYm,
                    retainerPeriodId: opts.retainerPeriodId,
                  }
                : {}),
              updateClientName: Boolean(opts?.updateClientName),
              newClientName: opts?.newClientName,
              updateJobName: Boolean(opts?.updateJobName),
              newJobName: opts?.newJobName,
              invoiceConfigs: opts?.invoiceConfigs || null,
              crmOverride: Boolean(opts?.crmOverride),
              overrideNote: opts?.crmOverrideNote || "",
              rememberMappingOverride: opts?.rememberMapping,
            });
          }}
        />
      )}

      {/* Retainer split modal */}
      {retainerSplitCtx && (
        <RetainerSplitInvoiceModal
          alertMeta={retainerSplitCtx.alertMeta}
          clientId={clientId}
          clientName={clientName}
          isAdmin={isSysAdmin}
          zIndex={10065}
          onClose={() => setRetainerSplitCtx(null)}
          onResolved={async () => {
            setRetainerSplitCtx(null);
            await (onMutated ? onMutated() : onAssigned?.({ success: true }, null));
          }}
        />
      )}

      {/* Full job detail modal */}
      {openJobTarget && (
        <PmaJobModalHost
          isOpen={true}
          target={openJobTarget}
          isAdmin={isSysAdmin}
          modalZIndex={10055}
          onClose={(didMutate) => {
            setOpenJobTarget(null);
            if (didMutate) onMutated?.();
          }}
          onJobSaved={() => onMutated?.()}
          onJobDeleted={() => onMutated?.()}
        />
      )}

      {/* Existing placed item detail modal */}
      {itemDetailCtx?.kind === "invoice" && itemDetailCtx.item && (
        <PortalInvoiceDetailModal
          isOpen={true}
          invoice={itemDetailCtx.item}
          allInvoicesById={allItemsById instanceof Map ? allItemsById : new Map()}
          jobsById={jobsById}
          clientId={clientId}
          clientName={clientName}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          isReadOnly={Boolean(auth?.user?.isReadOnly)}
          canAssign={!auth?.user?.isReadOnly}
          isSysAdmin={isSysAdmin}
          zIndex={10060}
          onClose={() => setItemDetailCtx(null)}
          onSelectInvoice={(sib) => setItemDetailCtx({ kind: "invoice", item: sib })}
          viewInJobsLabel="Open job →"
          onViewInJobs={(attJob) => {
            setItemDetailCtx(null);
            openJobDetailHost(attJob);
          }}
          onMutated={async () => {
            await onMutated?.();
          }}
        />
      )}
      {itemDetailCtx?.kind === "directCost" && itemDetailCtx.item && (
        <PortalDirectCostDetailModal
          isOpen={true}
          item={itemDetailCtx.item}
          allItemsById={allItemsById instanceof Map ? allItemsById : new Map()}
          jobsById={jobsById}
          clientId={clientId}
          clientName={clientName}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          isReadOnly={Boolean(auth?.user?.isReadOnly)}
          isAdmin={isSysAdmin}
          canAssign={!auth?.user?.isReadOnly}
          isSysAdmin={isSysAdmin}
          zIndex={10060}
          onClose={() => setItemDetailCtx(null)}
          onSelectItem={(sib) => setItemDetailCtx({ kind: "directCost", item: sib })}
          viewInJobsLabel="Open job →"
          onViewInJobs={(attJob) => {
            setItemDetailCtx(null);
            openJobDetailHost(attJob);
          }}
          onMutated={async () => {
            await onMutated?.();
          }}
        />
      )}

      {mobileFiltersOpen && isMobilePortrait && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Filter jobs"
          onClick={() => setMobileFiltersOpen(false)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.42)",
            zIndex: 10075,
            display: "flex",
            alignItems: "flex-end",
            justifyContent: "center",
            paddingTop: "max(24px, calc(env(safe-area-inset-top, 0px) + 12px))",
            boxSizing: "border-box",
            fontFamily: "var(--font-pulse-sans)",
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: "100%",
              maxHeight: "100%",
              overflowY: "auto",
              background: "#ffffff",
              borderRadius: "14px 14px 0 0",
              padding: "14px 16px calc(16px + env(safe-area-inset-bottom, 0px))",
              boxShadow: "0 -12px 32px rgba(15, 23, 42, 0.22)",
              display: "flex",
              flexDirection: "column",
              gap: "8px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", paddingBottom: "6px", borderBottom: "1px solid #e2e8f0" }}>
              <span style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0f172a" }}>Job filters</span>
              <button
                type="button"
                aria-label="Close filters"
                onClick={() => setMobileFiltersOpen(false)}
                style={{ width: "30px", height: "30px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "var(--pma-text-md, 14px)", cursor: "pointer" }}
              >
                ✕
              </button>
            </div>
            <label style={{ display: "flex", alignItems: "center", gap: "10px", minHeight: "44px", fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 600, color: "#1e293b", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={showZeroRemaining}
                onChange={(e) => setShowZeroRemaining(e.target.checked)}
                style={{ width: "18px", height: "18px", margin: 0 }}
              />
              <span>
                {`Show jobs with ${currencySymbol}0 remaining${!showZeroRemaining && hiddenZeroRemainingCount > 0 ? ` (${hiddenZeroRemainingCount})` : ""}`}
              </span>
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: "10px", minHeight: "44px", fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 600, color: "#1e293b", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={showCompleted}
                onChange={(e) => setShowCompleted(e.target.checked)}
                style={{ width: "18px", height: "18px", margin: 0 }}
              />
              <span>Show completed jobs</span>
            </label>
            {pipelineExists && (
              <label style={{ display: "flex", alignItems: "center", gap: "10px", minHeight: "44px", fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 600, color: "#1e293b", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={searchPipeline}
                  onChange={(e) => setSearchPipeline(e.target.checked)}
                  style={{ width: "18px", height: "18px", margin: 0 }}
                />
                <span>Search pipeline</span>
              </label>
            )}
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", paddingTop: "6px", borderTop: "1px solid #e2e8f0" }}>
              <button
                type="button"
                onClick={() => {
                  setShowZeroRemaining(false);
                  setShowCompleted(false);
                  setSearchPipeline(false);
                }}
                style={{ minHeight: "40px", padding: "0 14px", borderRadius: "7px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, cursor: "pointer" }}
              >
                Reset
              </button>
              <button
                type="button"
                onClick={() => setMobileFiltersOpen(false)}
                style={{ minHeight: "40px", padding: "0 20px", borderRadius: "7px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, cursor: "pointer" }}
              >
                Apply
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Keep unused ref happy if needed for close callback */}
      {!embedded && onClose && null}
    </div>
  );
}

/**
 * Standalone modal wrapper around JobAssignmentWorkspace.
 */
export default function OptionAJobAssignModal({
  isOpen,
  itemType = "invoice",
  items = [],
  preselectedJob = null,
  jobsById = {},
  allItemsById = null,
  clientId = "",
  clientName = "",
  crmTool = "None",
  crmDrives = "NA",
  currencySymbol = "£",
  thousandsSeparator = ",",
  isSysAdmin = false,
  isReadOnly = false,
  onClose,
  onAssigned,
  onMutated = null,
  onCreateNewJob = null,
  learnedMatchingBundle = null,
  smartMatchingEnabled = true,
}) {
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const isMobile = Boolean(mobileViewport);
  const isShortMobile = Boolean(mobileViewport && mobileViewport.height <= 540);
  const [childOpen, setChildOpen] = useState(false);
  const [workspaceSaving, setWorkspaceSaving] = useState(false);

  useEffect(() => {
    if (!isOpen) {
      setChildOpen(false);
      setWorkspaceSaving(false);
    }
  }, [isOpen]);

  useModalEscape(Boolean(isOpen && !childOpen), () => !workspaceSaving && onClose?.(), {
    priority: MODAL_ESCAPE_PRIORITY.MODAL,
  });

  if (!isOpen) return null;

  const isInvoice = itemType === "invoice";
  const itemList = Array.isArray(items) ? items : [];
  const itemsNetTotal = ROUND2(itemList.reduce((sum, it) => sum + (Number(it.netAmount ?? it.amount) || 0), 0));

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Assign ${isInvoice ? "invoices" : "bills"} to job`}
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(15, 23, 42, 0.55)",
        zIndex: 10040,
        display: "flex",
        alignItems: isMobile ? "stretch" : "center",
        justifyContent: "center",
        padding: isMobile ? "0" : "max(16px, env(safe-area-inset-top, 0px)) max(16px, env(safe-area-inset-right, 0px)) max(16px, env(safe-area-inset-bottom, 0px)) max(16px, env(safe-area-inset-left, 0px))",
        fontFamily: "var(--font-pulse-sans)",
        boxSizing: "border-box",
      }}
      onClick={() => !childOpen && !workspaceSaving && onClose?.()}
    >
      <div
        style={{
          background: "#ffffff",
          borderRadius: isMobile ? "0" : "12px",
          width: isMobile ? "100%" : "min(96vw, 1220px)",
          height: isMobile ? "100%" : "min(90vh, 840px, 100%)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: isMobile ? "none" : "0 24px 50px rgba(15, 23, 42, 0.28)",
          border: isMobile ? "none" : "1px solid #cbd5e1",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            padding: isShortMobile
              ? "calc(6px + env(safe-area-inset-top, 0px)) max(14px, env(safe-area-inset-right, 0px)) 6px max(14px, env(safe-area-inset-left, 0px))"
              : isMobile
                ? "calc(12px + env(safe-area-inset-top, 0px)) 16px 10px"
                : "14px 20px",
            background: "#0047AB",
            color: "#ffffff",
            display: "flex",
            justifyContent: "space-between",
            alignItems: isShortMobile ? "center" : isMobile ? "flex-start" : "center",
            gap: "12px",
            flexWrap: "nowrap",
            flexShrink: 0,
          }}
        >
          <div style={{ flex: "1 1 0%", minWidth: 0 }}>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700 }}>
              {`Assign ${itemList.length} ${itemList.length === 1 ? (isInvoice ? "invoice" : "bill") : isInvoice ? "invoices" : "bills"} to a job`}
            </h3>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", opacity: 0.9, marginTop: "2px", wordBreak: "break-word" }}>
              {`Total net: ${formatDeepMoney(itemsNetTotal, 2, currencySymbol, thousandsSeparator)}`}
              {itemList.length === 1 && (() => {
                const rawDate = isInvoice ? (itemList[0]?.sendDate || itemList[0]?.sentDate) : (itemList[0]?.recDate || itemList[0]?.txnDate);
                const dFmt = formatPulseShortDate(rawDate);
                const party = String(isInvoice ? (itemList[0]?.client || "") : (itemList[0]?.supplier || "")).trim();
                const descA = String(itemList[0]?.displayDescription || itemList[0]?.description || "").trim();
                const descB = String(itemList[0]?.secondaryDescription || itemList[0]?.lineSummary || "").trim();
                let desc = descA || descB;
                if (descA && descB && descA.toLowerCase() !== descB.toLowerCase()) {
                  const nA = descA.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
                  const nB = descB.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
                  if (nB.includes(nA)) desc = descB;
                  else if (nA.includes(nB)) desc = descA;
                  else {
                    const tA = nA.split(" ").filter(Boolean);
                    const tB = nB.split(" ").filter(Boolean);
                    const [sh, lg, lgStr] = tA.length <= tB.length ? [tA, tB, descB] : [tB, tA, descA];
                    let matched = 0;
                    let idx = 0;
                    for (const tok of sh) {
                      const f = lg.indexOf(tok, idx);
                      if (f !== -1) { matched += 1; idx = f + 1; }
                    }
                    desc = sh.length >= 2 && matched / sh.length >= 0.8 ? lgStr : `${descA} · ${descB}`;
                  }
                }
                return [dFmt, party, desc].filter(Boolean).map((p) => ` · ${p}`).join("");
              })()}
            </div>
          </div>
          <button
            type="button"
            disabled={workspaceSaving}
            onClick={() => !workspaceSaving && onClose?.()}
            aria-label="Close modal"
            style={{
              background: "rgba(255,255,255,0.16)",
              border: "none",
              borderRadius: "6px",
              color: "#ffffff",
              fontSize: "var(--pma-text-lg, 16px)",
              width: isShortMobile ? "32px" : isMobile ? "40px" : "30px",
              height: isShortMobile ? "32px" : isMobile ? "40px" : "30px",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              cursor: workspaceSaving ? "not-allowed" : "pointer",
              opacity: workspaceSaving ? 0.55 : 1,
              flexShrink: 0,
            }}
          >
            ✕
          </button>
        </div>

        <JobAssignmentWorkspace
          isOpen={isOpen}
          embedded={false}
          itemType={itemType}
          items={itemList}
          preselectedJob={preselectedJob}
          jobsById={jobsById}
          allItemsById={allItemsById}
          clientId={clientId}
          clientName={clientName}
          crmTool={crmTool}
          crmDrives={crmDrives}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          isSysAdmin={isSysAdmin}
          isReadOnly={isReadOnly}
          onAssigned={onAssigned}
          onMutated={onMutated}
          onCreateNewJob={onCreateNewJob}
          onChildModalChange={setChildOpen}
          onSavingChange={setWorkspaceSaving}
          onClose={onClose}
          learnedMatchingBundle={learnedMatchingBundle}
          smartMatchingEnabled={smartMatchingEnabled}
        />
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
