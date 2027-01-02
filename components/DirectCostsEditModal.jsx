import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../utils/searchHelpers";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import { formatClientNameDisplay } from "../utils/noClientNameHelpers";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import {
  stripCurrency,
  isPlaceholderExpense,
  hasActiveAccountingIntegration,
  EXPENSE_STATUS_OPTIONS,
  canonicalizeExpenseStatus,
  calculatePaymentDate,
  sanitizeSpreadsheetTerms,
  getRetainerRowMonthLabel,
} from "../utils/helpers";
import { formatMoney as formatMoneyUtil, parseMoney as parseMoneyUtil } from "../utils/formatMoney";
import {
  groupAssignmentJobsForDisplay,
  getVisibleVarSeriesMonths,
  formatAssignmentMonthYear,
  toAssignmentMonthKey,
  pickFirstAvailableMoveTargetSlot,
} from "../utils/jobItemsHelpers";
import {
  isConfirmedFixedRetainerJob,
  evaluateRetainerDirectCostPlacementPrompt,
  resolveFixedRetainerPlacementPeriod,
} from "../utils/retainerPlacementPromptHelpers";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import DateInput from "./DateInput";
import PlaceholderPill, { isAutoPlaceholder, generatePlaceholderExpenseId } from "./PlaceholderPill";
import { ExpenseDetailsContent } from "./ExpenseDetailsModal";

export default function DirectCostsEditModal({
  editSlot,
  client,
  onClose,
  onMarkPullPending,
  onUpdateJobs,
  isAdmin: propIsAdmin,
  availableJobs = [],
  onExpenseMoved,
  onExpenseDeleted,
  hasAccountingIntegration: propHasAccountingIntegration,
}) {
  const auth = useAuth();
  const { allClientsMap, removeAssignedAppId, invalidateCachedClientData } = useAppGlobals();
  const isReadOnly = Boolean(auth.user?.isReadOnly);
  const isAdmin = propIsAdmin !== undefined ? propIsAdmin : (!isReadOnly && !!(auth.user?.isAdmin || auth.user?.role === "Admin"));
  const { rowNum, slotNum, slot, jobName, jobClient, tabName, job } = editSlot;
  const resolvedClientObj = useMemo(() => {
    const cName = client?.clientName || client?.name || jobClient || editSlot?.jobClient;
    if (cName && allClientsMap) {
      return allClientsMap[cName] || Object.values(allClientsMap).find((c) => String(c.clientName || "").toLowerCase() === String(cName).toLowerCase()) || null;
    }
    return null;
  }, [client, jobClient, editSlot?.jobClient, allClientsMap]);
  const currencySymbol = client?.currencySymbol || job?.currencySymbol || resolvedClientObj?.currencySymbol || "£";
  const thousandsSeparator = client?.thousandsSeparator || job?.thousandsSeparator || resolvedClientObj?.thousandsSeparator || (currencySymbol === "€" ? "." : ",");
  const fmtMoney2 = useCallback(
    (v) => formatMoneyUtil(v, 2, currencySymbol, thousandsSeparator),
    [currencySymbol, thousandsSeparator]
  );
  const mobileViewport = useMobileVisualViewport(Boolean(editSlot));
  const bodyRef = useRef(null);

  const [description, setDescription] = useState(slot.description || "");
  const [amount, setAmount] = useState(stripCurrency(slot.amount, thousandsSeparator));
  const [vat, setVat] = useState(/^[£$€]?\d/.test(String(slot.vat || "")) ? "" : (slot.vat || "No"));
  const [date, setDate] = useState(slot.date || "");
  const [daysToPay, setDaysToPay] = useState(() => {
    const p = parseInt(String(slot.daysToPay ?? ""), 10);
    return Number.isFinite(p) && p >= 0 ? p : 30;
  });
  const [status, setStatus] = useState(slot.status || "");
  const [transactionId, setTransactionId] = useState(slot.transactionId || "");
  const [saving, setSaving] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [viewingDetails, setViewingDetails] = useState(false);
  const [showPeriodBudgetEditor, setShowPeriodBudgetEditor] = useState(false);
  const [periodBudgetInput, setPeriodBudgetInput] = useState("");

  // Move expense state
  const [movingExpense, setMovingExpense] = useState(false);
  const [jobSearch, setJobSearch] = useState("");
  const [jobsList, setJobsList] = useState(availableJobs || []);
  const [loadingJobs, setLoadingJobs] = useState(false);
  const [selectedTargetJob, setSelectedTargetJob] = useState(null);
  const [expandedVarSeriesKeys, setExpandedVarSeriesKeys] = useState(() => new Set());
  const [expandedAllFutureSeriesKeys, setExpandedAllFutureSeriesKeys] = useState(() => new Set());
  const [budgetPrompt, setBudgetPrompt] = useState(null);

  const effectiveTabName = tabName || editSlot.tabName || "Confirmed";

  // Accounting integration status and locking
  const hasAccounting = useMemo(() => {
    if (propHasAccountingIntegration) return true;
    if (client?.hasAccountingIntegration) return true;
    if (hasActiveAccountingIntegration(client?.accountingTool)) return true;
    if (job?.hasAccountingIntegration) return true;
    if (editSlot?.hasAccountingIntegration) return true;
    const clientName = client?.clientName || client?.name || jobClient || editSlot?.jobClient;
    if (clientName && allClientsMap) {
      const match = allClientsMap[clientName] || Object.values(allClientsMap).find(c => String(c.clientName || "").toLowerCase() === String(clientName).toLowerCase());
      if (match?.hasAccountingIntegration) return true;
      if (hasActiveAccountingIntegration(match?.accountingTool)) return true;
    }
    if (propHasAccountingIntegration !== undefined) return Boolean(propHasAccountingIntegration);
    if (client?.hasAccountingIntegration !== undefined) return Boolean(client.hasAccountingIntegration);
    return false;
  }, [propHasAccountingIntegration, client, job, editSlot, jobClient, allClientsMap]);

  const initialIsPlaceholder = useMemo(() => {
    return isPlaceholderExpense(slot?.transactionId, slot?.description, slot?.status);
  }, [slot]);

  const isPlaceholder = useMemo(() => {
    return isPlaceholderExpense(transactionId, description, status);
  }, [transactionId, description, status]);

  const isAuto =
    isPlaceholder &&
    (isAutoPlaceholder(transactionId) ||
      (!String(transactionId || "").trim() && /^placeholder/i.test(String(description || "").trim())));
  const isAutoLocked = isPlaceholder && isAuto;

  const fixedRetainerPeriodCtx = useMemo(() => {
    if (effectiveTabName !== "Confirmed") return null;
    const isFixedRet =
      Boolean(job?.isFixedRetainer || String(job?.projectRetainer || job?.rows?.[0]?.projectRetainer || "").toLowerCase().includes("retainer")) &&
      !job?.isVariableRetainer &&
      !job?.isVariableRetainerSeries;
    if (!isFixedRet) return null;
    const rowsArr = Array.isArray(job?.rows) ? job.rows : [];
    const parentRowNum = Number(rowsArr[0]?.rowNum) || 0;
    const childRowNum = Number(rowNum) || 0;
    if (parentRowNum <= 0 || childRowNum <= parentRowNum) return null;
    const periodRowOffset = childRowNum - parentRowNum;
    const periodIndex = periodRowOffset - 1;
    const childRowObj = rowsArr.find((r) => Number(r?.rowNum) === childRowNum) || null;
    const periodLabel = getRetainerRowMonthLabel(childRowObj || {}, periodIndex, job) || "this period";
    let committedTotal = 0;
    for (const s of childRowObj?.expenseSlots || []) {
      if (!s) continue;
      const sTx = String(s.transactionId || "").trim();
      const sDesc = String(s.description || "").trim();
      const sSt = String(s.status || "").trim();
      if (!isPlaceholderExpense(sTx, sDesc, sSt) && sSt.toLowerCase() !== "draft") {
        committedTotal += parseFloat(stripCurrency(s.amount)) || 0;
      }
    }
    committedTotal = Math.round(committedTotal * 100) / 100;
    const ovEntry = job?.periodDirectCostOverrides?.[String(periodIndex)] || null;
    return {
      parentRowNum,
      childRowNum,
      periodRowOffset,
      periodIndex,
      periodLabel,
      committedTotal,
      overrideEntry: ovEntry,
      isOverridden: Boolean(ovEntry),
    };
  }, [effectiveTabName, job, rowNum]);

  const isLocked = Boolean(
    hasAccounting &&
    !initialIsPlaceholder &&
    slot?.transactionId &&
    String(slot.transactionId).trim() !== ""
  );
  const isFieldLocked = isLocked || isAutoLocked;

  const canonicalStatus = canonicalizeExpenseStatus(slot?.status || status);
  const isPaid = canonicalStatus === "Paid" || canonicalStatus === "Part-paid (paid)";

  const fieldLockTitle = isAutoLocked
    ? "Automatic placeholder. Convert to manual placeholder to edit."
    : isLocked
      ? "Synced from accounting software. To modify description, amount, VAT, or date, update directly in your accounting software."
      : undefined;

  const partPaidOverview = useMemo(() => {
    const rawTx = String(slot?.transactionId || transactionId || "").trim();
    if (!rawTx || isPlaceholder) return null;
    const key = rawTx.toUpperCase();

    const siblingSlots = [];
    (job?.rows || []).forEach((r) => {
      (r.expenseSlots || []).forEach((s) => {
        if (s && String(s.transactionId || "").trim().toUpperCase() === key) {
          siblingSlots.push({ ...s, rowNum: r.rowNum });
        }
      });
    });

    if (siblingSlots.length < 2) return null;

    let totalAmount = 0;
    let paidAmount = 0;
    let balanceAmount = 0;
    /** @type {any} */
    let balanceSlot = null;
    const paidSlots = [];

    siblingSlots.forEach((s) => {
      const amt = parseFloat(stripCurrency(s.amount)) || 0;
      totalAmount += amt;
      const st = String(s.status || "").toLowerCase();
      if (st.includes("balance")) {
        balanceAmount += amt;
        balanceSlot = s;
      } else {
        paidAmount += amt;
        paidSlots.push(s);
      }
    });

    const allMarkedPaid = siblingSlots.every((s) => {
      const st = String(s.status || "").toLowerCase();
      return st === "paid" || st.includes("paid in full");
    });

    if (allMarkedPaid || (!balanceSlot && balanceAmount <= 0.005)) {
      paidAmount = totalAmount;
      balanceAmount = 0;
      balanceSlot = null;
    } else if (balanceAmount === 0 && balanceSlot) {
      balanceAmount = Math.max(0, totalAmount - paidAmount);
    }

    const percentPaid = totalAmount > 0 ? Math.min(100, Math.max(0, (paidAmount / totalAmount) * 100)) : (allMarkedPaid ? 100 : 0);

    return {
      totalAmount: Math.round(totalAmount * 100) / 100,
      paidAmount: Math.round(paidAmount * 100) / 100,
      balanceAmount: Math.round(balanceAmount * 100) / 100,
      isFullyPaid: allMarkedPaid || balanceAmount <= 0.005 || !balanceSlot || String(balanceSlot.status || "").toLowerCase() === "paid",
      siblingSlots,
      paidSlots,
      balanceSlot,
      percentPaid,
    };
  }, [slot, transactionId, isPlaceholder, job]);

  const fullExpenseAmount = partPaidOverview ? partPaidOverview.totalAmount : (parseFloat(amount) || 0);

  const close = useCallback(() => { if (!saving) onClose(); }, [saving, onClose]);

  const initialDcRef = useRef({
    description: slot.description || "",
    amount: stripCurrency(slot.amount, thousandsSeparator),
    vat: /^[£$€]?\d/.test(String(slot.vat || "")) ? "" : (slot.vat || "No"),
    date: slot.date || "",
    daysToPay: (() => {
      const p = parseInt(String(slot.daysToPay ?? ""), 10);
      return Number.isFinite(p) && p >= 0 ? p : 30;
    })(),
    status: slot.status || "",
    transactionId: slot.transactionId || "",
  });

  const hasFormEdits =
    description !== initialDcRef.current.description ||
    amount !== initialDcRef.current.amount ||
    vat !== initialDcRef.current.vat ||
    date !== initialDcRef.current.date ||
    daysToPay !== initialDcRef.current.daysToPay ||
    status !== initialDcRef.current.status ||
    transactionId !== initialDcRef.current.transactionId;

  useModalEscape(true, close, {
    isSaving: Boolean(saving),
    hasUnsavedChanges: hasFormEdits,
    onBeforeEscape: () => {
      if (budgetPrompt) {
        setBudgetPrompt(null);
        return true;
      }
      if (viewingDetails) {
        setViewingDetails(false);
        return true;
      }
      if (movingExpense) {
        setMovingExpense(false);
        return true;
      }
      if (confirmingDelete) {
        setConfirmingDelete(false);
        return true;
      }
      return false;
    },
  });

  const loadedJobsClientKeyRef = React.useRef("");
  // If availableJobs wasn't passed, load all confirmed jobs for this client on demand
  useEffect(() => {
    const cid = client?.clientId || "";
    if (!movingExpense || !cid || (Array.isArray(jobsList) && jobsList.length > 0)) return;
    if (loadedJobsClientKeyRef.current === cid) return;
    loadedJobsClientKeyRef.current = cid;
    let cancelled = false;
    const controller = new AbortController();
    setLoadingJobs(true);
    fetch("/api/triage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        action: "get_direct_costs_jobs",
        clientId: cid,
        showAll: true,
      }),
    })
      .then((res) => res.json())
      .then((data) => {
        if (!cancelled && data.success && Array.isArray(data.jobs)) {
          setJobsList(data.jobs);
        }
      })
      .catch((err) => {
        if (err?.name === "AbortError") {
          if (loadedJobsClientKeyRef.current === cid) loadedJobsClientKeyRef.current = "";
          return;
        }
        console.error("Error loading jobs for expense move:", err);
      })
      .finally(() => {
        if (!cancelled) setLoadingJobs(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [movingExpense, jobsList, client]);

  const toggleVarSeriesExpand = (seriesKey) => {
    setExpandedVarSeriesKeys((prev) => {
      const next = new Set(prev);
      if (next.has(seriesKey)) next.delete(seriesKey);
      else next.add(seriesKey);
      return next;
    });
  };

  const executeSave = async (updateJobBudget = false, newJobBudget = undefined, keepJobBudget = false) => {
    if (isReadOnly) return;
    setSaving(true);
    setBudgetPrompt(null);
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_expense_slot",
          clientId: client?.clientId || "",
          clientName: client?.clientName || client?.name || "",
          tabName: effectiveTabName,
          rowNum,
          slotNum,
          ...(editSlot.jobUuid || job?.jobUuid ? { jobUuid: editSlot.jobUuid || job?.jobUuid } : {}),
          ...(editSlot.expenseUuid || slot?.expenseUuid ? { expenseUuid: editSlot.expenseUuid || slot?.expenseUuid } : {}),
          createNewRow: !!editSlot.createNewRow,
          jobClient: editSlot.jobClient || client?.clientName || "",
          jobName: editSlot.jobName || "",
          ...(updateJobBudget && newJobBudget !== undefined ? { updateJobBudget: true, newJobBudget } : {}),
          ...(keepJobBudget ? { keepJobBudget: true } : {}),
          expense: {
            description: isLocked ? (slot.description || description) : description,
            amount: isLocked ? (parseFloat(stripCurrency(slot.amount)) || parseFloat(stripCurrency(amount)) || 0) : (parseFloat(stripCurrency(amount)) || 0),
            vat: isLocked ? (slot.vat || vat) : vat,
            date: isLocked ? (slot.date || date) : date,
            daysToPay: isPaid ? (() => { const sp = parseInt(String(slot.daysToPay ?? ""), 10); if (Number.isFinite(sp) && sp >= 0) return sp; const dp = parseInt(String(daysToPay ?? ""), 10); return Number.isFinite(dp) && dp >= 0 ? dp : 30; })() : (() => { const dp = parseInt(String(daysToPay ?? ""), 10); return Number.isFinite(dp) && dp >= 0 ? dp : 30; })(),
            status: isLocked ? (slot.status || status) : (isPlaceholder ? (slot.status || "") : status),
            transactionId: isLocked ? (slot.transactionId || transactionId) : transactionId,
          },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        const rawErr = data.error || "Failed to update expense";
        alert(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
        return;
      }
      if (client?.clientId && typeof onMarkPullPending === "function") {
        onMarkPullPending(client.clientId);
      }
      onUpdateJobs?.(rowNum, slotNum, {
        description: isLocked ? (slot.description || description) : description,
        amount: isLocked ? (parseFloat(stripCurrency(slot.amount)) || parseFloat(stripCurrency(amount)) || 0) : (parseFloat(stripCurrency(amount)) || 0),
        vat: isLocked ? (slot.vat || vat) : vat,
        date: isLocked ? (slot.date || date) : date,
        daysToPay: isPaid ? (() => { const sp = parseInt(String(slot.daysToPay ?? ""), 10); if (Number.isFinite(sp) && sp >= 0) return sp; const dp = parseInt(String(daysToPay ?? ""), 10); return Number.isFinite(dp) && dp >= 0 ? dp : 30; })() : (() => { const dp = parseInt(String(daysToPay ?? ""), 10); return Number.isFinite(dp) && dp >= 0 ? dp : 30; })(),
        status: isLocked ? (slot.status || status) : (isPlaceholder ? (slot.status || "") : status),
        transactionId: isLocked ? (slot.transactionId || transactionId) : transactionId,
      }, data);
      onClose();
    } catch (e) {
      console.error("update_expense_slot save error:", e);
      const errMsg = e?.message || "Failed to update expense";
      alert(isAdmin ? errMsg : sanitizeSpreadsheetTerms(errMsg));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveClick = () => {
    if (isReadOnly) return;
    if (
      !isPlaceholder &&
      String(effectiveTabName || "Confirmed") === "Confirmed" &&
      job &&
      !job.isJobCosting &&
      !isConfirmedFixedRetainerJob(job)
    ) {
      const oldAmtNum = parseMoneyUtil(slot.amount, thousandsSeparator);
      const newAmtNum = isLocked
        ? (oldAmtNum || parseMoneyUtil(amount, thousandsSeparator))
        : parseMoneyUtil(amount, thousandsSeparator);
      const jobDcBudget = parseMoneyUtil(job.rows?.[0]?.directCosts ?? job.directCosts ?? 0, thousandsSeparator);
      let otherRealCosts = 0;
      const currentExpUuid = editSlot.expenseUuid || slot?.expenseUuid || null;
      (job.rows || []).forEach((r) => {
        (r.expenseSlots || []).forEach((sl) => {
          if (currentExpUuid && sl.expenseUuid) {
            if (String(sl.expenseUuid) === String(currentExpUuid)) return;
          } else if (rowNum && Number(r.rowNum) === Number(rowNum) && Number(sl.slotNum) === Number(slotNum)) {
            return;
          }
          const slId = String(sl.transactionId || "").trim();
          const slDesc = String(sl.description || "").trim();
          const slStatus = String(sl.status || "").trim();
          if ((slId || slDesc) && !isPlaceholderExpense(slId, slDesc, slStatus)) {
            otherRealCosts += parseMoneyUtil(sl.amount, thousandsSeparator);
          }
        });
      });
      const projectedTotal = Math.round((otherRealCosts + newAmtNum) * 100) / 100;
      if (jobDcBudget > 0 && newAmtNum > oldAmtNum + 0.01 && projectedTotal > jobDcBudget + 0.01) {
        setBudgetPrompt({
          mode: "save",
          targetJobName: jobName || job.jobName || "this job",
          projectedTotal,
          currentBudget: jobDcBudget,
          onConfirmYes: () => executeSave(true, projectedTotal, false),
          onConfirmNo: () => executeSave(false, undefined, true),
        });
        return;
      }
    }
    executeSave(false);
  };

  const doUpdatePeriodBudget = async ({ newAmount = undefined, resetToBase = false } = {}) => {
    if (isReadOnly || !fixedRetainerPeriodCtx) return;
    let parsedAmt = 0;
    if (!resetToBase) {
      const cleaned = parseMoneyUtil(newAmount, thousandsSeparator);
      if (String(newAmount ?? "").trim() === "" || !Number.isFinite(cleaned) || cleaned < 0) {
        alert("Please enter a valid non-negative direct cost budget.");
        return;
      }
      parsedAmt = Math.round(cleaned * 100) / 100;
    }
    setSaving(true);
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_fixed_retainer_period_direct_cost",
          clientId: client?.clientId || "",
          clientName: client?.clientName || client?.name || "",
          tabName: "Confirmed",
          jobUuid: editSlot.jobUuid || job?.jobUuid || null,
          retainerSeriesId: job?.retainerSeriesId || null,
          retainerPeriodId: fixedRetainerPeriodCtx.overrideEntry?.retainerPeriodId || null,
          rowNum: fixedRetainerPeriodCtx.parentRowNum,
          rowOffset: fixedRetainerPeriodCtx.periodRowOffset,
          periodIndex: fixedRetainerPeriodCtx.periodIndex,
          periodYm: fixedRetainerPeriodCtx.overrideEntry?.ym || "",
          ...(resetToBase ? { resetToBase: true } : { newPeriodDirectCosts: parsedAmt }),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        const rawErr = data.error || "Failed to update period direct cost budget.";
        alert(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
        return;
      }
      if (client?.clientId && invalidateCachedClientData) {
        invalidateCachedClientData(client.clientId, "outgoings_inbox");
      }
      if (client?.clientId && typeof onMarkPullPending === "function") {
        onMarkPullPending(client.clientId);
      }
      onExpenseDeleted?.({
        rowNum,
        slotNum,
        transactionId: String(slot?.transactionId || transactionId || "").trim(),
        resData: data,
      });
      onClose();
    } catch (e) {
      const errMsg = e?.message || "Failed to update period direct cost budget.";
      alert(isAdmin ? errMsg : sanitizeSpreadsheetTerms(errMsg));
    } finally {
      setSaving(false);
    }
  };

  const doDelete = async () => {
    if (isReadOnly) return;
    setSaving(true);
    try {
      const deletedTxId = String(slot?.transactionId || transactionId || "").trim();
      const targetClientName = client?.clientName || client?.name || "";
      const isSyncedReal = Boolean(deletedTxId && !isPlaceholder);
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_expense_slot",
          clientId: client?.clientId || "",
          clientName: targetClientName,
          tabName: effectiveTabName,
          rowNum,
          slotNum,
          ...(editSlot.jobUuid || job?.jobUuid ? { jobUuid: editSlot.jobUuid || job?.jobUuid } : {}),
          ...(editSlot.expenseUuid || slot?.expenseUuid ? { expenseUuid: editSlot.expenseUuid || slot?.expenseUuid } : {}),
          ...(isSyncedReal ? { expenseRef: deletedTxId, clearAllSiblingTranches: true } : {}),
          deleteSlot: true,
          jobClient: jobClient || "",
          jobName: jobName || "",
          jobRowNums: Array.isArray(job?.rows) ? job.rows.map((r) => r.rowNum).filter(Boolean) : undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        const rawErr = data.error || "Failed to delete expense";
        alert(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
        return;
      }
      if (isSyncedReal && removeAssignedAppId) {
        removeAssignedAppId(deletedTxId, targetClientName);
      }
      if (client?.clientId && invalidateCachedClientData) {
        invalidateCachedClientData(client.clientId, "outgoings_inbox");
      }
      if (client?.clientId && typeof onMarkPullPending === "function") {
        onMarkPullPending(client.clientId);
      }
      if (data.alreadyDeleted) {
        alert(data.message || "This expense had already changed or been removed. Refreshing job details.");
        onExpenseDeleted?.({ rowNum, slotNum, transactionId: deletedTxId, resData: data });
        onClose();
        return;
      }
      onUpdateJobs?.(rowNum, slotNum, {
        description: "", amount: "", vat: "", date: "", daysToPay: "", status: "", transactionId: ""
      }, data);
      onExpenseDeleted?.({ rowNum, slotNum, transactionId: deletedTxId, resData: data });
      onClose();
    } catch (e) {
      console.error("update_expense_slot delete error:", e);
      const errMsg = e?.message || "Failed to delete expense";
      alert(isAdmin ? errMsg : sanitizeSpreadsheetTerms(errMsg));
    } finally {
      setSaving(false);
    }
  };

  const executeMove = async (
    targetJob,
    updateTargetBudget = false,
    newTargetBudget = undefined,
    extraRetainerOpts = null
  ) => {
    if (isReadOnly) return;
    setSaving(true);
    setBudgetPrompt(null);
    try {
      const targetRows = targetJob.rows || [];
      const targetParentRow = targetRows[0];
      const targetJobLastRow = targetRows[targetRows.length - 1]?.rowNum || targetParentRow?.rowNum;

      const preferredPeriodRowNum =
        extraRetainerOpts?.preferredTargetRowNum ||
        (extraRetainerOpts?.retainerRowOffset !== undefined && targetParentRow?.rowNum
          ? Number(targetParentRow.rowNum) + Number(extraRetainerOpts.retainerRowOffset)
          : null);
      // Find first available slot on matched retainer period row (or target job)
      const { foundTargetRowNum, foundTargetSlotNum, createNewRow } = pickFirstAvailableMoveTargetSlot(targetJob, "expense", preferredPeriodRowNum);
      const moveTxId = String(slot?.transactionId || transactionId || "").trim();
      const moveAllSiblingTranches = Boolean(!isPlaceholder && moveTxId);
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "move_expense_to_job",
          clientId: client?.clientId || "",
          clientName: client?.clientName || client?.name || "",
          tabName: effectiveTabName,
          sourceRowNum: rowNum,
          sourceSlotNum: slotNum,
          ...(editSlot.jobUuid || job?.jobUuid ? { sourceJobUuid: editSlot.jobUuid || job?.jobUuid } : {}),
          ...(editSlot.expenseUuid || slot?.expenseUuid ? { sourceExpenseUuid: editSlot.expenseUuid || slot?.expenseUuid } : {}),
          sourceJobClient: jobClient,
          sourceJobName: jobName,
          targetJobClient: targetJob.client,
          targetJobName: targetJob.jobName,
          ...(targetJob?.jobUuid ? { targetJobUuid: targetJob.jobUuid } : {}),
          ...(foundTargetRowNum || targetJobLastRow ? { targetRowNum: foundTargetRowNum || targetJobLastRow } : {}),
          targetSlotNum: foundTargetSlotNum || 1,
          createNewRow,
          ...(targetJobLastRow ? { targetJobLastRow } : {}),
          updateTargetBudget,
          newTargetBudget,
          ...(extraRetainerOpts?.updatePeriodDirectCost
            ? {
                updatePeriodDirectCost: true,
                newPeriodDirectCosts: extraRetainerOpts.newPeriodDirectCosts,
                retainerPeriodIndex: extraRetainerOpts.retainerPeriodIndex,
                retainerRowOffset: extraRetainerOpts.retainerRowOffset,
                retainerPeriodYm: extraRetainerOpts.retainerPeriodYm,
                retainerPeriodId: extraRetainerOpts.retainerPeriodId || null,
              }
            : {}),
          moveAllSiblingTranches,
          expense: {
            description: isLocked ? (slot.description || description) : description,
            amount: isLocked ? (parseFloat(stripCurrency(slot.amount)) || parseFloat(amount) || 0) : (parseFloat(amount) || 0),
            vat: isLocked ? (slot.vat || vat) : vat,
            date: isLocked ? (slot.date || date) : date,
            daysToPay: isPaid ? (() => { const sp = parseInt(String(slot.daysToPay ?? ""), 10); if (Number.isFinite(sp) && sp >= 0) return sp; const dp = parseInt(String(daysToPay ?? ""), 10); return Number.isFinite(dp) && dp >= 0 ? dp : 30; })() : (() => { const dp = parseInt(String(daysToPay ?? ""), 10); return Number.isFinite(dp) && dp >= 0 ? dp : 30; })(),
            status: isLocked ? (slot.status || status) : (isPlaceholder ? (slot.status || "") : status),
            transactionId: isLocked ? (slot.transactionId || transactionId) : transactionId,
          },
        }),
      });

      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData.success) {
        const rawErr = resData.error || "Failed to move expense";
        alert(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
        return;
      }

      if (client?.clientId && typeof onMarkPullPending === "function") {
        onMarkPullPending(client.clientId);
      }

      if (onExpenseMoved) {
        await onExpenseMoved({
          sourceRowNum: rowNum,
          sourceSlotNum: slotNum,
          targetJob,
          targetRowNum: resData.targetRowNum,
          targetSlotNum: resData.targetSlotNum,
          resData,
        });
      } else {
        onUpdateJobs?.(rowNum, slotNum, {
          description: "", amount: "", vat: "", date: "", daysToPay: "", status: "", transactionId: ""
        }, resData);
      }

      onClose();
    } catch (e) {
      console.error("move_expense_to_job error:", e);
      const errMsg = "Error moving expense: " + (e?.message || "Unknown error");
      alert(isAdmin ? errMsg : sanitizeSpreadsheetTerms(errMsg));
    } finally {
      setSaving(false);
    }
  };

  const handleSelectTargetJob = (targetJob) => {
    setSelectedTargetJob(targetJob);
    const retainerDcEval = evaluateRetainerDirectCostPlacementPrompt({
      job: targetJob,
      incomingNetAmount: fullExpenseAmount,
      itemMonthKeys: [toAssignmentMonthKey(date)].filter(Boolean),
    });
    if (retainerDcEval?.shouldPrompt) {
      setBudgetPrompt({
        targetJobName: targetJob.jobName,
        projectedTotal: retainerDcEval.projectedTotal,
        currentBudget: retainerDcEval.currentBudget,
        retainerEval: retainerDcEval,
        onConfirmYes: () =>
          retainerDcEval.retainerKind === "fixed"
            ? executeMove(targetJob, false, undefined, {
                updatePeriodDirectCost: true,
                newPeriodDirectCosts: retainerDcEval.projectedTotal,
                retainerPeriodIndex: retainerDcEval.periodIndex,
                retainerRowOffset: retainerDcEval.rowOffset,
                retainerPeriodYm: retainerDcEval.periodYm,
                retainerPeriodId: retainerDcEval.retainerPeriodId || null,
                preferredTargetRowNum: retainerDcEval.rowNum || null,
              })
            : executeMove(targetJob, true, retainerDcEval.projectedTotal),
        onConfirmNo: () =>
          executeMove(
            targetJob,
            false,
            undefined,
            retainerDcEval.retainerKind === "fixed"
              ? {
                  retainerRowOffset: retainerDcEval.rowOffset,
                  preferredTargetRowNum: retainerDcEval.rowNum || null,
                }
              : null
          ),
      });
      return;
    }

    if (isConfirmedFixedRetainerJob(targetJob)) {
      const fixedDcPeriod = resolveFixedRetainerPlacementPeriod({
        job: targetJob,
        itemType: "directCost",
        itemMonthKeys: [toAssignmentMonthKey(date)].filter(Boolean),
      });
      executeMove(
        targetJob,
        false,
        undefined,
        fixedDcPeriod && !fixedDcPeriod.spansMultiplePeriods
          ? {
              retainerRowOffset: fixedDcPeriod.rowOffset,
              preferredTargetRowNum: fixedDcPeriod.rowNum || null,
            }
          : retainerDcEval?.retainerKind === "fixed" && retainerDcEval?.rowOffset !== undefined
            ? {
                retainerRowOffset: retainerDcEval.rowOffset,
                preferredTargetRowNum: retainerDcEval.rowNum || null,
              }
            : null
      );
      return;
    }

    const targetBudget = parseMoneyUtil(targetJob.rows?.[0]?.directCosts || 0, thousandsSeparator);

    let targetRealCostsTotal = 0;
    (targetJob.rows || []).forEach((r) => {
      (r.expenseSlots || []).forEach((sl) => {
        const slId = String(sl.transactionId || "").trim();
        const slDesc = String(sl.description || "").trim();
        const slStatus = String(sl.status || "").trim();
        if ((slId || slDesc) && !isPlaceholderExpense(slId, slDesc, slStatus)) {
          targetRealCostsTotal += parseMoneyUtil(sl.amount, thousandsSeparator);
        }
      });
    });

    const projectedTotal = Math.round((targetRealCostsTotal + fullExpenseAmount) * 100) / 100;
    if (!targetJob.isJobCosting && targetBudget > 0 && projectedTotal > targetBudget + 0.01) {
      setBudgetPrompt({
        targetJobName: targetJob.jobName,
        projectedTotal,
        currentBudget: targetBudget,
        onConfirmYes: () => executeMove(targetJob, true, projectedTotal),
        onConfirmNo: () => executeMove(targetJob, false),
      });
      return;
    }

    executeMove(targetJob, false);
  };

  const filteredTargetJobs = useMemo(() => {
    const parsedSearch = compileSearchQuery(jobSearch);
    const targetTabLower = String(effectiveTabName || "Confirmed").toLowerCase();
    const sourceUuid = editSlot.jobUuid || job?.jobUuid || null;

    return (jobsList || []).filter((j) => {
      if (j.isVariableRetainerSeries) return false;
      const jTab = String(j.tabName || j.rows?.[0]?.tabName || "Confirmed").toLowerCase();
      if (jTab !== targetTabLower) return false;

      if (sourceUuid && j.jobUuid) {
        if (String(j.jobUuid) === String(sourceUuid)) return false;
      } else if (rowNum && (j.rows || []).some((r) => Number(r.rowNum) === Number(rowNum))) {
        return false;
      } else if (j.jobName === jobName && (j.client === jobClient || !j.client)) {
        return false;
      }

      if (parsedSearch.isEmpty) return true;
      const mLabel = getRetainerRowMonthLabel(j.rows?.[0] || j, 0, j) || "";
      const fMonth = formatAssignmentMonthYear(j.rows?.[0]?.startDate || j.startDate) || "";
      return matchesCompiledSearchQuery(
        [j.jobName, j.client, j.projectCode, mLabel, fMonth],
        parsedSearch
      );
    });
  }, [jobsList, jobSearch, effectiveTabName, editSlot.jobUuid, job?.jobUuid, rowNum, jobName, jobClient]);

  const groupedTargetJobs = useMemo(() => {
    return groupAssignmentJobsForDisplay(filteredTargetJobs);
  }, [filteredTargetJobs]);

  const cleanModalLabel = useMemo(() => {
    const rawLabel = editSlot.slotLabel || "";
    const isGeneric = !rawLabel || /^slot\s*\d+$/i.test(rawLabel.trim()) || /^direct\s*cost\s*\d+$/i.test(rawLabel.trim());
    return isGeneric
      ? (description || (transactionId ? `#${transactionId}` : (isPlaceholder ? "Placeholder" : "Direct cost")))
      : rawLabel.replace(/\s*\(Row\s*\d+\)/gi, "").replace(/\bRow\s*\d+\b,?\s*/gi, "").trim();
  }, [editSlot.slotLabel, description, transactionId, isPlaceholder]);

  const canDeleteSlot = !isReadOnly && !editSlot?.isNewPlaceholder && !editSlot?.createNewRow;
  const canMoveSlot = !isReadOnly && !editSlot?.isNewPlaceholder && !editSlot?.createNewRow && !isAutoLocked;
  const detailExpenseId = String(slot?.transactionId || transactionId || "").replace(/^#/, "").trim();
  const canViewDetails = Boolean(!isPlaceholder && !editSlot?.isNewPlaceholder && (detailExpenseId || description));

  const inputStyle = { width: "100%", padding: "7px 9px", border: "1px solid #ddd", borderRadius: "5px", fontSize: "var(--pma-text-input, 13px)", boxSizing: "border-box" };
  const labelStyle = { display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#666", marginBottom: "3px" };

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Edit direct cost"
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(0,0,0,0.5)",
        zIndex: 1200,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
      onClick={e => { if (e.target === e.currentTarget) close(); }}>
      <div style={{
        background: "#fff",
        borderRadius: "12px",
        width: mobileViewport ? "100%" : (viewingDetails ? "min(94vw, 720px)" : "min(92vw, 520px)"),
        maxWidth: mobileViewport ? "100%" : (viewingDetails ? "720px" : "520px"),
        maxHeight: mobileViewport ? "100%" : "min(88dvh, 100%)",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
      }}>
        <div style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          padding: mobileViewport ? "14px 16px 12px" : "20px 24px 14px",
          borderBottom: "1px solid #f1f5f9",
          flexShrink: 0,
          gap: "12px",
        }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700", color: "#1e293b" }}>
              {viewingDetails
                ? `Expense details${detailExpenseId ? ` · #${detailExpenseId}` : (cleanModalLabel ? ` · ${cleanModalLabel}` : "")}`
                : movingExpense
                  ? `Move expense${cleanModalLabel ? ` · ${cleanModalLabel}` : ""}`
                  : editSlot.isNewPlaceholder
                    ? (jobName ? `${jobName} · New placeholder` : "New placeholder")
                    : (jobName ? `${jobName} · ${cleanModalLabel}` : `Edit expense: ${cleanModalLabel}`)}
            </h3>
            {jobClient && <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "2px" }}>Client: <strong>{jobClient}</strong></div>}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
            {viewingDetails && (
              <button
                type="button"
                onClick={() => setViewingDetails(false)}
                style={{
                  padding: "5px 10px",
                  background: "#f8fafc",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  cursor: "pointer",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  color: "#334155",
                }}
              >
                Back to edit
              </button>
            )}
            <button onClick={close} style={{ background: "none", border: "none", fontSize: "22px", cursor: "pointer", color: "#999" }}>×</button>
          </div>
        </div>

        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: mobileViewport ? "14px 16px 18px" : "16px 24px 24px",
            overscrollBehavior: "contain",
          }}
        >
        {isAdmin &&
          !viewingDetails &&
          !movingExpense &&
          String(effectiveTabName || "").toLowerCase() === "pipeline" &&
          String(client?.sheetBridgeMode || job?.sheetBridgeMode || "live").toLowerCase() !== "off" &&
          (() => {
            const activeExpCount = (job?.rows || []).reduce(
              (acc, r) =>
                acc +
                (r.expenseSlots || []).filter(
                  (s) => s && (String(s.transactionId || "").trim() || String(s.description || "").trim() || parseFloat(stripCurrency(s.amount)) > 0)
                ).length,
              0
            );
            if (activeExpCount <= 3) return null;
            return (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "8px 12px",
                  borderRadius: "8px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  color: "#92400e",
                  fontSize: "var(--pma-text-sm, 12px)",
                  lineHeight: 1.4,
                }}
              >
                Pulse includes all {activeExpCount} pipeline direct costs in cash flow and VAT. Paired Google Sheets only display the first 3 direct costs per pipeline row.
              </div>
            );
          })()}
        {!viewingDetails && !movingExpense && canViewDetails && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "10px",
              padding: "8px 12px",
              marginBottom: "14px",
              background: "#f8fafc",
              border: "1px solid #e2e8f0",
              borderRadius: "8px",
            }}
          >
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
              Want to inspect the bill breakdown and attachments?
            </span>
            <button
              type="button"
              onClick={() => setViewingDetails(true)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                padding: "5px 11px",
                background: "#ffffff",
                border: "1px solid #93c5fd",
                borderRadius: "6px",
                color: "#1d4ed8",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: "600",
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                <polyline points="14 2 14 8 20 8" />
                <line x1="16" y1="13" x2="8" y2="13" />
                <line x1="16" y1="17" x2="8" y2="17" />
              </svg>
              View expense details
            </button>
          </div>
        )}

        {/* DIRECT COSTS BUDGET INCREASE / PERIOD OVERRIDE PROMPT */}
        {budgetPrompt && (() => {
          const re = budgetPrompt.retainerEval || null;
          const isUnderrun = Boolean(re?.isUnderrun);
          return (
          <div style={{ background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px", padding: "14px", marginBottom: "16px" }}>
            <div style={{ fontSize: "var(--pma-text-base, 13.5px)", fontWeight: "600", color: "#1e40af", marginBottom: "6px" }}>
              {re
                ? isUnderrun
                  ? `Set ${re.periodLabel} direct costs budget to match?`
                  : `Increase ${re.periodLabel} direct costs budget to match?`
                : "Increase job direct costs to match?"}
            </div>
            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", lineHeight: "1.5", marginBottom: "12px" }}>
              {re ? (
                isUnderrun ? (
                  <>
                    Moving this expense brings {re.periodLabel} direct costs on <strong>&ldquo;{budgetPrompt.targetJobName}&rdquo;</strong> to <strong>{fmtMoney2(re.projectedTotal)}</strong>, against the current {re.periodLabel} budget of <strong>{fmtMoney2(re.currentBudget)}</strong>.
                    <br />If no more bills are expected for {re.periodLabel}, set this month&apos;s budget to remove the {fmtMoney2(re.remainingPlaceholderIfKept)} placeholder.
                  </>
                ) : (
                  <>
                    Moving this expense brings {re.periodLabel} direct costs on <strong>&ldquo;{budgetPrompt.targetJobName}&rdquo;</strong> to <strong>{fmtMoney2(re.projectedTotal)}</strong>, which exceeds the current {re.periodLabel} budget of <strong>{fmtMoney2(re.currentBudget)}</strong>.
                  </>
                )
              ) : (
                <>
                  {budgetPrompt.mode === "save" ? "Saving this expense" : "Moving this expense"} brings total direct costs on <strong>&ldquo;{budgetPrompt.targetJobName}&rdquo;</strong> to <strong>{fmtMoney2(budgetPrompt.projectedTotal)}</strong>, which exceeds its current direct costs budget of <strong>{fmtMoney2(budgetPrompt.currentBudget)}</strong>.
                  <br />Would you like to increase the job&apos;s direct costs budget to match?
                </>
              )}
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", flexWrap: "wrap" }}>
              <button
                type="button"
                onClick={() => setBudgetPrompt(null)}
                disabled={saving}
                style={{ padding: "6px 12px", background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: "5px", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer", color: "#475569" }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={budgetPrompt.onConfirmNo}
                disabled={saving}
                style={{ padding: "6px 12px", background: "#f1f5f9", border: "1px solid #cbd5e1", borderRadius: "5px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", cursor: "pointer", color: "#334155" }}
              >
                {re ? `Keep ${re.periodLabel} budget` : "No, keep current budget"}
              </button>
              <button
                type="button"
                onClick={budgetPrompt.onConfirmYes}
                disabled={saving}
                style={{ padding: "6px 14px", background: "#2563eb", border: "none", borderRadius: "5px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#ffffff", cursor: "pointer" }}
              >
                {re
                  ? `${isUnderrun ? "Set" : "Update"} ${re.periodLabel} budget to ${fmtMoney2(re.projectedTotal)}`
                  : "Yes, increase direct costs"}
              </button>
            </div>
          </div>
          );
        })()}

        {viewingDetails ? (
          <div>
            <ExpenseDetailsContent
              expenseId={detailExpenseId}
              description={description}
              clientId={client?.clientId || job?.clientId || ""}
              clientName={client?.clientName || client?.name || ""}
              fallbackSummary={{
                client: jobClient,
                jobName,
                description,
                amount: parseFloat(amount) || 0,
                date,
                dueDate: slot?.dueDate || calculatePaymentDate(date, daysToPay) || "",
                status,
              }}
              surface="pma"
              isAdmin={isAdmin}
            />
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginTop: "18px" }}>
              <button
                type="button"
                onClick={() => setViewingDetails(false)}
                style={{ padding: "8px 16px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#334155" }}
              >
                Back to edit
              </button>
              <button
                type="button"
                onClick={close}
                style={{ padding: "8px 18px", background: "#f1f5f9", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#334155" }}
              >
                Close
              </button>
            </div>
          </div>
        ) : movingExpense ? (
          <div>
            <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#475569", marginBottom: "12px" }}>
              Select a new destination job for <strong>{cleanModalLabel || "this expense"}</strong> ({fmtMoney2(fullExpenseAmount)}):
            </div>

            {partPaidOverview && (
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#0369a1", background: "#f0f9ff", border: "1px solid #bae6fd", borderRadius: "6px", padding: "8px 10px", marginBottom: "12px" }}>
                Part-paid bill ({partPaidOverview.siblingSlots.length} entries, total {fmtMoney2(partPaidOverview.totalAmount)}) — moving applies to all entries together.
              </div>
            )}

            <div style={{ marginBottom: "12px" }}>
              <DeferredSearchInput
                type="text"
                placeholder="Search jobs by name, client, or code..."
                value={jobSearch}
                onChange={(e) => setJobSearch(e.target.value)}
                showClearButton
                style={{ ...inputStyle, padding: "8px 12px" }}
                autoFocus
              />
            </div>

            <div style={{ maxHeight: "280px", overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: "8px", background: "#f8fafc", marginBottom: "16px" }}>
              {loadingJobs ? (
                <div style={{ padding: "24px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
                  <Spinner size={14} color="#2563eb" /> Loading available jobs...
                </div>
              ) : groupedTargetJobs.length === 0 ? (
                <div style={{ padding: "24px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
                  No available jobs found.
                </div>
              ) : (
                groupedTargetJobs.map((j) => {
                  if (j.isVariableRetainerSeries) {
                    const seriesKey = j.seriesKey;
                    const isSeriesExpanded = expandedVarSeriesKeys.has(seriesKey) || Boolean(jobSearch.trim());
                    const { visibleMonths, hiddenFutureCount } = getVisibleVarSeriesMonths(j.varSeriesMonths || [], {
                      showAllFuture: expandedAllFutureSeriesKeys.has(seriesKey),
                      searchTerm: jobSearch,
                    });

                    return (
                      <div key={seriesKey} style={{ borderBottom: "1px solid #e2e8f0", background: "#ffffff" }}>
                        <div
                          onClick={() => toggleVarSeriesExpand(seriesKey)}
                          style={{
                            padding: "10px 14px",
                            cursor: "pointer",
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            backgroundColor: isSeriesExpanded ? "#f8fafc" : "#ffffff",
                          }}
                        >
                          <div>
                            <div style={{ fontWeight: "600", fontSize: "var(--pma-text-base, 13px)", color: "#1e293b", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                              <span style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b" }}>{isSeriesExpanded ? "▼" : "▶"}</span>
                              <span>{j.seriesName}</span>
                              <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", padding: "1px 7px", borderRadius: "999px", background: "#f0fdf4", color: "#166534", border: "1px solid #bbf7d0", fontWeight: "600" }}>
                                Retainer (variable · {j.varSeriesMonths.length}m)
                              </span>
                            </div>
                            <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "2px", paddingLeft: "16px" }}>
                              {formatClientNameDisplay(j.client)}{j.projectCode ? ` · ${j.projectCode}` : ""}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleVarSeriesExpand(seriesKey);
                            }}
                            style={{ padding: "4px 9px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", cursor: "pointer", whiteSpace: "nowrap" }}
                          >
                            {isSeriesExpanded ? "Hide months" : "Choose month"}
                          </button>
                        </div>

                        {isSeriesExpanded && (
                          <div style={{ background: "#f8fafc", borderTop: "1px solid #f1f5f9" }}>
                            {visibleMonths.map((mrJob, mIdx) => {
                              const jr = mrJob.rows?.[0] || {};
                              const mLabel = formatAssignmentMonthYear(jr.startDate) || getRetainerRowMonthLabel(jr, mIdx, mrJob);
                              const dcBudget = parseMoneyUtil(jr.directCosts || 0, thousandsSeparator);
                              const isMovingToThis = Boolean(
                                saving &&
                                selectedTargetJob &&
                                ((selectedTargetJob.jobUuid && mrJob.jobUuid)
                                  ? selectedTargetJob.jobUuid === mrJob.jobUuid
                                  : (selectedTargetJob.rows?.[0]?.rowNum && mrJob.rows?.[0]?.rowNum)
                                    ? Number(selectedTargetJob.rows[0].rowNum) === Number(mrJob.rows[0].rowNum)
                                    : (selectedTargetJob.jobName === mrJob.jobName && selectedTargetJob.client === mrJob.client))
                              );
                              return (
                                <div
                                  key={mrJob.jobUuid || jr.rowNum || `${seriesKey}_${mIdx}`}
                                  onClick={() => !saving && handleSelectTargetJob(mrJob)}
                                  style={{
                                    padding: "8px 14px 8px 28px",
                                    borderTop: "1px solid #f1f5f9",
                                    cursor: saving ? "default" : "pointer",
                                    backgroundColor: isMovingToThis ? "#eff6ff" : "#f8fafc",
                                    display: "flex",
                                    justifyContent: "space-between",
                                    alignItems: "center",
                                  }}
                                  onMouseEnter={(e) => { if (!saving) e.currentTarget.style.backgroundColor = "#eff6ff"; }}
                                  onMouseLeave={(e) => { if (!saving && !isMovingToThis) e.currentTarget.style.backgroundColor = "#f8fafc"; }}
                                >
                                  <div>
                                    <div style={{ fontWeight: "600", fontSize: "var(--pma-text-sm, 12.5px)", color: "#0f172a", display: "flex", alignItems: "center", gap: "6px" }}>
                                      <span>↳ {mLabel}</span>
                                      {isMovingToThis && <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#2563eb", display: "inline-flex", alignItems: "center", gap: "4px" }}><Spinner size={11} color="#2563eb" /> Moving...</span>}
                                    </div>
                                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>{mrJob.jobName}</div>
                                  </div>
                                  <div style={{ textAlign: "right" }}>
                                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#0f172a" }}>
                                      {dcBudget > 0 ? fmtMoney2(dcBudget) : "—"}
                                    </div>
                                    <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b" }}>Direct costs</div>
                                  </div>
                                </div>
                              );
                            })}

                            {hiddenFutureCount > 0 && (
                              <div style={{ padding: "8px 14px 8px 28px", borderTop: "1px solid #f1f5f9" }}>
                                <button
                                  type="button"
                                  onClick={() => setExpandedAllFutureSeriesKeys((prev) => new Set(prev).add(seriesKey))}
                                  style={{ padding: "4px 10px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", cursor: "pointer" }}
                                >
                                  Show {hiddenFutureCount} more future {hiddenFutureCount === 1 ? "month" : "months"}
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  }

                  const jKey = j.jobUuid || `${j.client}|||${j.jobName}|||${j.rows?.[0]?.rowNum || ""}`;
                  const dcBudget = parseMoneyUtil(j.rows?.[0]?.directCosts || 0, thousandsSeparator);
                  const isMovingToThis = Boolean(
                    saving &&
                    selectedTargetJob &&
                    ((selectedTargetJob.jobUuid && j.jobUuid)
                      ? selectedTargetJob.jobUuid === j.jobUuid
                      : (selectedTargetJob.rows?.[0]?.rowNum && j.rows?.[0]?.rowNum)
                        ? Number(selectedTargetJob.rows[0].rowNum) === Number(j.rows[0].rowNum)
                        : (selectedTargetJob.jobName === j.jobName && selectedTargetJob.client === j.client))
                  );
                  return (
                    <div
                      key={jKey}
                      onClick={() => !saving && handleSelectTargetJob(j)}
                      style={{
                        padding: "10px 14px",
                        borderBottom: "1px solid #e2e8f0",
                        cursor: saving ? "default" : "pointer",
                        backgroundColor: isMovingToThis ? "#eff6ff" : "#ffffff",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        transition: "background-color 0.1s ease",
                      }}
                      onMouseEnter={(e) => { if (!saving) e.currentTarget.style.backgroundColor = "#eff6ff"; }}
                      onMouseLeave={(e) => { if (!saving && !isMovingToThis) e.currentTarget.style.backgroundColor = "#ffffff"; }}
                    >
                      <div>
                        <div style={{ fontWeight: "600", fontSize: "var(--pma-text-base, 13px)", color: "#1e293b", display: "flex", alignItems: "center", gap: "6px" }}>
                          {j.jobName}
                          {isMovingToThis && <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#2563eb", display: "inline-flex", alignItems: "center", gap: "4px" }}><Spinner size={11} color="#2563eb" /> Moving...</span>}
                        </div>
                        <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                          {formatClientNameDisplay(j.client)}{j.projectCode ? ` · ${j.projectCode}` : ""}
                        </div>
                      </div>
                      <div style={{ textAlign: "right" }}>
                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#0f172a" }}>
                          {dcBudget > 0 ? fmtMoney2(dcBudget) : "—"}
                        </div>
                        <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b" }}>Direct costs</div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button
                type="button"
                onClick={() => setMovingExpense(false)}
                disabled={saving}
                style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)" }}
              >
                Back to edit
              </button>
            </div>
          </div>
        ) : (
          <>
            {partPaidOverview && (
              <div style={{
                fontSize: "var(--pma-text-sm, 12px)",
                color: partPaidOverview.isFullyPaid ? "#166534" : "#0369a1",
                background: partPaidOverview.isFullyPaid ? "#f0fdf4" : "#f0f9ff",
                border: `1px solid ${partPaidOverview.isFullyPaid ? "#bbf7d0" : "#bae6fd"}`,
                borderRadius: "6px",
                padding: "8px 12px",
                marginBottom: "14px",
                lineHeight: "1.4",
              }}>
                Part-paid bill ({partPaidOverview.siblingSlots.length} entries, total {fmtMoney2(partPaidOverview.totalAmount)}) — deleting or moving applies to all entries together.
              </div>
            )}

            {isAutoLocked && (
              <div style={{
                fontSize: "var(--pma-text-sm, 12px)",
                color: "#4338ca",
                background: "#f5f3ff",
                border: "1px solid #ddd6fe",
                borderRadius: "6px",
                padding: "10px 12px",
                marginBottom: "14px",
                display: "flex",
                flexDirection: "column",
                gap: "8px",
                lineHeight: "1.4"
              }}>
                <div style={{ display: "flex", alignItems: "flex-start", gap: "8px" }}>
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#6366f1" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, marginTop: "1px" }}>
                    <circle cx="12" cy="12" r="10" />
                    <line x1="12" y1="16" x2="12" y2="12" />
                    <line x1="12" y1="8" x2="12.01" y2="8" />
                  </svg>
                  <span>This is an automatic placeholder expense, and the details are locked. To enable editing, click the &quot;Placeholder - auto&quot; button to convert it to a manual placeholder.</span>
                </div>
                {fixedRetainerPeriodCtx && !isReadOnly && (
                  <div style={{ paddingTop: "8px", borderTop: "1px solid #ddd6fe", display: "flex", flexDirection: "column", gap: "6px" }}>
                    <div style={{ fontWeight: "600", color: "#312e81", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                      Period direct cost budget ({fixedRetainerPeriodCtx.periodLabel})
                    </div>
                    <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center" }}>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => doUpdatePeriodBudget({ newAmount: fixedRetainerPeriodCtx.committedTotal })}
                        style={{ padding: "5px 10px", borderRadius: "5px", border: "none", background: "#4f46e5", color: "#ffffff", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", cursor: "pointer" }}
                      >
                        Set {fixedRetainerPeriodCtx.periodLabel} budget to {fmtMoney2(fixedRetainerPeriodCtx.committedTotal)}
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => {
                          setPeriodBudgetInput(String(fixedRetainerPeriodCtx.committedTotal));
                          setShowPeriodBudgetEditor((v) => !v);
                        }}
                        style={{ padding: "5px 10px", borderRadius: "5px", border: "1px solid #c7d2fe", background: "#ffffff", color: "#4338ca", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", cursor: "pointer" }}
                      >
                        Set custom budget…
                      </button>
                      {fixedRetainerPeriodCtx.isOverridden && (
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => doUpdatePeriodBudget({ resetToBase: true })}
                          style={{ padding: "5px 10px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", cursor: "pointer" }}
                        >
                          Reset to monthly default
                        </button>
                      )}
                    </div>
                    {showPeriodBudgetEditor && (
                      <div style={{ display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", marginTop: "2px" }}>
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          value={periodBudgetInput}
                          onChange={(e) => setPeriodBudgetInput(e.target.value)}
                          style={{ ...inputStyle, width: "130px", padding: "5px 8px", fontSize: "var(--pma-text-sm, 12.5px)" }}
                        />
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => doUpdatePeriodBudget({ newAmount: periodBudgetInput })}
                          style={{ padding: "5px 10px", borderRadius: "5px", border: "none", background: "#0066cc", color: "#ffffff", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", cursor: "pointer" }}
                        >
                          Apply
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {isLocked && (
              <div style={{
                fontSize: "var(--pma-text-sm, 12px)",
                color: "#334155",
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: "6px",
                padding: "8px 12px",
                marginBottom: "14px",
                display: "flex",
                alignItems: "center",
                gap: "8px",
                lineHeight: "1.4"
              }}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#64748b" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                  <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                  <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                </svg>
                <span>This direct cost is synced from accounting software. The vendor, amount, VAT, date, and status are locked here to prevent sync conflicts{isPaid ? ", and days to pay is locked because the bill is paid." : ", but days to pay remains editable."}</span>
              </div>
            )}

            <div style={{ display: "grid", gap: "12px" }}>
              <div style={{ padding: "10px 12px", background: isFieldLocked ? "#f8fafc" : "#ffffff", borderRadius: "8px", border: isFieldLocked ? "1px solid #e2e8f0" : "1.5px solid #cbd5e1" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "4px" }}>
                  <label style={{ ...labelStyle, color: "#1e293b", fontSize: "var(--pma-text-sm, 12px)", letterSpacing: "0.02em", marginBottom: 0 }}>Item description</label>
                  {isPlaceholder && (
                    <PlaceholderPill
                      isAuto={isAuto}
                      onToggle={(targetAuto) => {
                        if (targetAuto) {
                          setTransactionId(generatePlaceholderExpenseId(date));
                        } else {
                          setTransactionId("");
                          if (/^placeholder/i.test(String(description || "").trim())) {
                            setDescription("");
                          }
                        }
                      }}
                    />
                  )}
                </div>
                <input
                  style={{
                    ...inputStyle,
                    fontSize: "var(--pma-text-input, 13px)",
                    fontWeight: "600",
                    color: isFieldLocked ? "#64748b" : "#0f172a",
                    border: "1px solid #94a3b8",
                    ...(isFieldLocked ? { background: "#f8fafc", cursor: "not-allowed", borderColor: "#e2e8f0" } : {})
                  }}
                  placeholder="e.g. Photography & studio hire"
                  value={description}
                  onChange={e => setDescription(e.target.value)}
                  disabled={isFieldLocked}
                  title={fieldLockTitle}
                />
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                <div>
                  <label style={labelStyle}>Amount ({currencySymbol})</label>
                  <input
                    style={{
                      ...inputStyle,
                      ...(isFieldLocked ? { background: "#f8fafc", color: "#64748b", cursor: "not-allowed", borderColor: "#e2e8f0" } : {})
                    }}
                    type="number"
                    step="0.01"
                    value={amount}
                    onChange={e => setAmount(e.target.value)}
                    disabled={isFieldLocked}
                    title={fieldLockTitle}
                  />
                </div>
                <div>
                  <label style={labelStyle}>VAT charged?</label>
                  <select
                    style={{
                      ...inputStyle,
                      ...(isFieldLocked ? { background: "#f8fafc", color: "#64748b", cursor: "not-allowed", borderColor: "#e2e8f0" } : {})
                    }}
                    value={vat}
                    onChange={e => setVat(e.target.value)}
                    disabled={isFieldLocked}
                    title={fieldLockTitle || (isLocked ? "VAT treatment is determined upstream in your accounting software." : undefined)}
                  >
                    <option value="No">No</option>
                    <option value="Yes">Yes</option>
                  </select>
                </div>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                <div>
                  <label style={labelStyle}>Received date</label>
                  <DateInput
                    style={{
                      ...inputStyle,
                      ...(isFieldLocked ? { background: "#f8fafc", color: "#64748b", cursor: "not-allowed", borderColor: "#e2e8f0" } : {})
                    }}
                    value={date}
                    onChange={e => setDate(e.target.value)}
                    disabled={isFieldLocked}
                    title={fieldLockTitle}
                  />
                </div>
                <div>
                  <label style={labelStyle}>Days to pay</label>
                  <input
                    style={{
                      ...inputStyle,
                      ...(isPaid || isAutoLocked ? { background: "#f8fafc", color: "#64748b", cursor: "not-allowed", borderColor: "#e2e8f0" } : {})
                    }}
                    type="number"
                    value={daysToPay}
                    onChange={e => setDaysToPay(e.target.value)}
                    disabled={isPaid || isAutoLocked}
                    title={isAutoLocked ? "Automatic placeholder. Convert to manual placeholder to edit." : (isPaid ? "Days to pay is determined once a bill is marked as paid." : undefined)}
                  />
                  {calculatePaymentDate(date, daysToPay) && (
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "4px" }}>
                      Expected payment date: <strong style={{ color: "#0f172a", fontWeight: "600" }}>{calculatePaymentDate(date, daysToPay)}</strong>
                    </div>
                  )}
                </div>
              </div>
              {!isPlaceholder && (
                <div>
                  <label style={labelStyle}>Status</label>
                  <select
                    style={{
                      ...inputStyle,
                      ...(isFieldLocked ? { background: "#f8fafc", color: "#64748b", cursor: "not-allowed", borderColor: "#e2e8f0" } : {})
                    }}
                    value={canonicalStatus}
                    onChange={e => setStatus(e.target.value)}
                    disabled={isFieldLocked}
                    title={fieldLockTitle}
                  >
                    <option value="">Select...</option>
                    {EXPENSE_STATUS_OPTIONS.map((st) => (
                      <option key={st} value={st}>{st}</option>
                    ))}
                    {canonicalStatus && !EXPENSE_STATUS_OPTIONS.includes(canonicalStatus) && (
                      <option value={canonicalStatus}>{canonicalStatus}</option>
                    )}
                  </select>
                </div>
              )}
              <div>
                <label style={labelStyle}>Transaction ID</label>
                <input
                  style={{
                    ...inputStyle,
                    ...(isFieldLocked ? { background: "#f8fafc", color: "#64748b", cursor: "not-allowed", borderColor: "#e2e8f0" } : {})
                  }}
                  value={transactionId}
                  onChange={e => setTransactionId(e.target.value)}
                  disabled={isFieldLocked}
                  title={fieldLockTitle}
                  placeholder="Leave blank for manual placeholder"
                />
              </div>
            </div>

            {confirmingDelete ? (
              <div style={{ marginTop: "18px", padding: "14px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px" }}>
                <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#0f172a", marginBottom: "4px" }}>
                  Delete expense from this job?
                </div>
                <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginBottom: "12px", lineHeight: "1.4" }}>
                  {isAutoLocked && fixedRetainerPeriodCtx
                    ? `This automatic placeholder fills the remaining ${fixedRetainerPeriodCtx.periodLabel} retainer budget. To remove it permanently, lower the ${fixedRetainerPeriodCtx.periodLabel} direct cost budget.`
                    : isLocked
                      ? "Would you prefer to move this expense to another job instead? Deleting a synced expense from this job will unassign it and return it to your unmatched expenses list."
                      : "Would you prefer to move this expense to another job instead?"}
                </div>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    onClick={() => setConfirmingDelete(false)}
                    disabled={saving}
                    style={{ padding: "7px 12px", background: "#f1f5f9", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155" }}
                  >
                    Cancel
                  </button>
                  {isAutoLocked && fixedRetainerPeriodCtx && !isReadOnly && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => doUpdatePeriodBudget({ newAmount: fixedRetainerPeriodCtx.committedTotal })}
                      style={{ padding: "7px 12px", background: "#4f46e5", border: "none", borderRadius: "6px", cursor: saving ? "default" : "pointer", fontSize: "var(--pma-text-sm, 12.5px)", color: "#ffffff", fontWeight: "600" }}
                    >
                      Set {fixedRetainerPeriodCtx.periodLabel} budget to {fmtMoney2(fixedRetainerPeriodCtx.committedTotal)}
                    </button>
                  )}
                  {canMoveSlot && (
                    <button
                      type="button"
                      onClick={() => { setConfirmingDelete(false); setMovingExpense(true); }}
                      disabled={saving}
                      style={{ padding: "7px 12px", background: "#ffffff", border: "1px solid #bfdbfe", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-sm, 12.5px)", color: "#1d4ed8", fontWeight: "500" }}
                    >
                      Move to a different job
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={doDelete}
                    disabled={saving}
                    style={{ padding: "7px 12px", background: "#fee2e2", border: "1px solid #fecaca", borderRadius: "6px", cursor: saving ? "default" : "pointer", fontSize: "var(--pma-text-sm, 12.5px)", color: "#b91c1c", fontWeight: "600", opacity: saving ? 0.7 : 1, display: "inline-flex", alignItems: "center", gap: "6px" }}
                  >
                    {saving ? <><Spinner size={12} color="#b91c1c" /> Deleting...</> : "Delete from job anyway"}
                  </button>
                </div>
              </div>
            ) : (
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "20px", flexWrap: "wrap", gap: "10px" }}>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                  {canDeleteSlot && (
                    <button
                      type="button"
                      onClick={() => setConfirmingDelete(true)}
                      disabled={saving}
                      style={{ padding: "8px 14px", background: "#fff", color: "#dc2626", border: "1px solid #fecaca", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600" }}
                    >
                      Delete expense
                    </button>
                  )}
                  {canMoveSlot && (
                    <button
                      type="button"
                      onClick={() => setMovingExpense(true)}
                      disabled={saving}
                      style={{ padding: "8px 14px", background: "#ffffff", color: "#2563eb", border: "1px solid #bfdbfe", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600" }}
                    >
                      Move to a different job
                    </button>
                  )}
                </div>
                <div style={{ display: "flex", gap: "8px" }}>
                  <button onClick={close} disabled={saving}
                    style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)" }}>Cancel</button>
                  {!isReadOnly && (
                    <button onClick={handleSaveClick} disabled={saving}
                      style={{ padding: "8px 22px", background: saving ? "#4caf50" : "#0066cc", color: "#fff", border: "none", borderRadius: "6px", cursor: saving ? "default" : "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", opacity: saving ? 0.8 : 1, display: "inline-flex", alignItems: "center", gap: "6px" }}>
                      {saving ? <><Spinner size={12} color="#fff" /> Saving...</> : "Save changes"}
                    </button>
                  )}
                </div>
              </div>
            )}
          </>
        )}
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}