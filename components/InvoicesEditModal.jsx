import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../utils/searchHelpers";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import { formatClientNameDisplay } from "../utils/noClientNameHelpers";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import { stripCurrency, isPlaceholderInvoice, isDraftInvoice, isFixedScheduleRetainer, hasActiveAccountingIntegration, INVOICE_STATUS_OPTIONS, canonicalizeInvoiceStatus, calculatePaymentDate, sanitizeSpreadsheetTerms, getRetainerRowMonthLabel, formatInvoiceRefForDisplay } from "../utils/helpers";
import { formatMoney } from "../utils/formatMoney";
import InvoiceCostMonthControl from "./InvoiceCostMonthControl";
import { extractSplitMonths } from "../services/splitHelper";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import DateInput from "./DateInput";
import InvoicesNewJobModal from "./InvoicesNewJobModal";
import { InvoiceDetailsContent } from "./InvoiceDetailsModal";
import PlaceholderPill, { isAutoPlaceholder, generatePlaceholderInvoiceRef } from "./PlaceholderPill";
import { useCustomerPaymentStatsHint } from "../utils/useCustomerPaymentStatsHint";
import { diffDaysYmd, normalizePaymentDateYmd } from "../utils/invoicePaymentDateEngine";
import { toAssignmentMonthKey, pickFirstAvailableMoveTargetSlot } from "../utils/jobItemsHelpers";
import {
  isConfirmedFixedRetainerJob,
  isConfirmedVariableRetainerMonthJob,
  resolveFixedRetainerPlacementPeriod,
} from "../utils/retainerPlacementPromptHelpers";

export default function InvoicesEditModal({
  editSlot,
  invoicesClient,
  onClose,
  onUpdateInvoiceJobs,
  onMarkPullPending,
  isAdmin: propIsAdmin,
  availableJobs = [],
  onInvoiceMoved,
  onInvoiceDeleted,
  hasAccountingIntegration: propHasAccountingIntegration,
}) {
  const auth = useAuth();
  const { allClientsMap, removeAssignedAppId, invalidateCachedClientData } = useAppGlobals();
  const isAdmin = propIsAdmin !== undefined ? propIsAdmin : (!auth.user?.isReadOnly && !!(auth.user?.isAdmin || auth.user?.role === "Admin"));
  const { rowNum, slotNum, slot, jobClient, jobName, tabName, job } = editSlot;
  const mobileViewport = useMobileVisualViewport(true);
  const bodyRef = useRef(null);
  const skipUnassignOnDeleteRef = useRef(false);

  const [invoiceNo, setInvoiceNo] = useState(slot.ref || "");
  const [amount, setAmount] = useState(stripCurrency(slot.amount));
  const [sentDate, setSentDate] = useState(slot.sentDate || "");
  const [daysToPay, setDaysToPay] = useState(() => {
    const p = parseInt(String(slot.daysToPay ?? ""), 10);
    return Number.isFinite(p) && p >= 0 ? p : 30;
  });
  const [overridePaymentDate, setOverridePaymentDate] = useState(() => normalizePaymentDateYmd(slot.overridePaymentDate || ""));
  const [overrideNote, setOverrideNote] = useState(() => String(slot.overrideNote || ""));
  const [resetPaymentOverride, setResetPaymentOverride] = useState(false);
  const [status, setStatus] = useState(slot.status || "");
  const [saving, setSaving] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [showNewJobModal, setShowNewJobModal] = useState(false);
  const [viewingDetails, setViewingDetails] = useState(false);
  const [showPeriodRevEditor, setShowPeriodRevEditor] = useState(false);
  const [periodRevInput, setPeriodRevInput] = useState("");

  // Accounting integration status and locking
  const resolvedClientMeta = useMemo(() => {
    const clientName = invoicesClient?.clientName || invoicesClient?.name || jobClient || editSlot?.jobClient;
    if (!clientName || !allClientsMap) return null;
    return allClientsMap[clientName] || Object.values(allClientsMap).find(c => String(c.clientName || "").toLowerCase() === String(clientName).toLowerCase()) || null;
  }, [invoicesClient, jobClient, editSlot?.jobClient, allClientsMap]);
  const currencySymbol = invoicesClient?.currencySymbol || job?.currencySymbol || resolvedClientMeta?.currencySymbol || "£";
  const thousandsSeparator = invoicesClient?.thousandsSeparator || job?.thousandsSeparator || resolvedClientMeta?.thousandsSeparator || (currencySymbol === "€" ? "." : ",");
  const fmtMoney2 = useCallback(
    (val) => formatMoney(Number(val) || 0, 2, currencySymbol, thousandsSeparator),
    [currencySymbol, thousandsSeparator]
  );

  const hasAccounting = useMemo(() => {
    if (propHasAccountingIntegration) return true;
    if (invoicesClient?.hasAccountingIntegration) return true;
    if (hasActiveAccountingIntegration(invoicesClient?.accountingTool)) return true;
    if (job?.hasAccountingIntegration) return true;
    if (editSlot?.hasAccountingIntegration) return true;

    if (resolvedClientMeta?.hasAccountingIntegration) return true;
    if (hasActiveAccountingIntegration(resolvedClientMeta?.accountingTool)) return true;

    if (propHasAccountingIntegration !== undefined) return Boolean(propHasAccountingIntegration);
    if (invoicesClient?.hasAccountingIntegration !== undefined) return Boolean(invoicesClient.hasAccountingIntegration);
    return false;
  }, [propHasAccountingIntegration, invoicesClient, job, editSlot, resolvedClientMeta]);

  const initialIsPlaceholder = useMemo(() => {
    return isPlaceholderInvoice(slot?.ref, slot?.status);
  }, [slot]);

  const isPlaceholder = useMemo(() => {
    return isPlaceholderInvoice(invoiceNo, status);
  }, [invoiceNo, status]);

  const isAuto = isPlaceholder && isAutoPlaceholder(invoiceNo);
  const isAutoLocked = isPlaceholder && isAuto;

  const fixedRetainerPeriodRevCtx = useMemo(() => {
    if (String(tabName || "Confirmed") !== "Confirmed" || !isPlaceholder || editSlot?.createNewRow) return null;
    const isFixedRet =
      Boolean(job?.isFixedRetainer || String(job?.projectRetainer || job?.rows?.[0]?.projectRetainer || "").toLowerCase().includes("retainer")) &&
      !job?.isVariableRetainer &&
      !job?.isVariableRetainerSeries;
    if (!isFixedRet) return null;
    const rowsArr = Array.isArray(job?.rows) ? job.rows : [];
    const parentRowNum = Number(rowsArr[0]?.rowNum) || 0;
    const childRowNum = Number(rowNum) || 0;
    const slotPeriodId = editSlot?.retainerPeriodId || slot?.retainerPeriodId || null;
    const slotInvUuid = editSlot?.invoiceUuid || slot?.invoiceUuid || null;
    let periodRowOffset = -1;
    let childRowObj = null;

    if (parentRowNum > 0 && childRowNum > parentRowNum) {
      periodRowOffset = childRowNum - parentRowNum;
      childRowObj = rowsArr.find((r) => Number(r?.rowNum) === childRowNum) || null;
    } else if (rowsArr.length > 1) {
      const idx = rowsArr.findIndex((r, i) => {
        if (i === 0) return false;
        if (slotPeriodId && r?.retainerPeriodId && String(r.retainerPeriodId) === String(slotPeriodId)) return true;
        if (slotInvUuid && Array.isArray(r?.invoiceSlots) && r.invoiceSlots.some((sl) => sl?.invoiceUuid && String(sl.invoiceUuid) === String(slotInvUuid))) return true;
        if (editSlot?.periodIndex != null && r?.periodIndex != null && Number(r.periodIndex) === Number(editSlot.periodIndex)) return true;
        return false;
      });
      if (idx > 0) {
        periodRowOffset = idx;
        childRowObj = rowsArr[idx];
      } else if (editSlot?.periodIndex != null && Number.isFinite(Number(editSlot.periodIndex)) && Number(editSlot.periodIndex) >= 0) {
        periodRowOffset = Number(editSlot.periodIndex) + 1;
        childRowObj = rowsArr[periodRowOffset] || null;
      }
    }
    if (periodRowOffset <= 0) return null;
    const periodIndex = childRowObj?.periodIndex != null && Number.isFinite(Number(childRowObj.periodIndex))
      ? Number(childRowObj.periodIndex)
      : periodRowOffset - 1;
    const periodLabel = getRetainerRowMonthLabel(childRowObj || {}, periodIndex, job) || "this period";
    const ovEntry = job?.periodRevenueOverrides?.[String(periodIndex)] || null;
    return {
      parentRowNum,
      childRowNum,
      periodRowOffset,
      periodIndex,
      periodLabel,
      overrideEntry: ovEntry,
      isOverridden: Boolean(ovEntry),
    };
  }, [tabName, isPlaceholder, editSlot?.createNewRow, editSlot?.retainerPeriodId, editSlot?.invoiceUuid, editSlot?.periodIndex, slot?.retainerPeriodId, slot?.invoiceUuid, job, rowNum]);

  const doUpdatePeriodRevenue = async ({ newAmount = undefined, resetToBase = false } = {}) => {
    if (!fixedRetainerPeriodRevCtx || auth.user?.isReadOnly) return;
    let parsedAmt = 0;
    if (!resetToBase) {
      const cleaned = parseFloat(String(newAmount ?? "").replace(/[£$€,\s]/g, ""));
      if (!Number.isFinite(cleaned) || cleaned < 0) {
        alert("Please enter a valid non-negative retainer fee.");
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
          action: "update_fixed_retainer_period_revenue",
          clientId: invoicesClient?.clientId || "",
          clientName: invoicesClient?.clientName || invoicesClient?.name || "",
          tabName: "Confirmed",
          jobUuid: editSlot.jobUuid || job?.jobUuid || null,
          retainerSeriesId: job?.retainerSeriesId || null,
          retainerPeriodId: fixedRetainerPeriodRevCtx.overrideEntry?.retainerPeriodId || null,
          rowNum: fixedRetainerPeriodRevCtx.parentRowNum,
          rowOffset: fixedRetainerPeriodRevCtx.periodRowOffset,
          periodIndex: fixedRetainerPeriodRevCtx.periodIndex,
          periodYm: fixedRetainerPeriodRevCtx.overrideEntry?.ym || "",
          ...(resetToBase ? { resetToBase: true } : { newPeriodRevenue: parsedAmt }),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        const rawErr = data.error || "Failed to update period retainer fee.";
        alert(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
        return;
      }
      if (invoicesClient?.clientId && invalidateCachedClientData) {
        invalidateCachedClientData(invoicesClient.clientId, "invoices_inbox");
      }
      if (invoicesClient?.clientId && typeof onMarkPullPending === "function") {
        onMarkPullPending(invoicesClient.clientId);
      }
      onInvoiceDeleted?.({ rowNum, slotNum, ref: String(slot?.ref || invoiceNo || "").trim(), resData: data });
      onClose();
    } catch (e) {
      const errMsg = e?.message || "Failed to update period retainer fee.";
      alert(isAdmin ? errMsg : sanitizeSpreadsheetTerms(errMsg));
    } finally {
      skipUnassignOnDeleteRef.current = false;
      setSaving(false);
    }
  };

  const isLocked = Boolean(
    hasAccounting &&
    !initialIsPlaceholder &&
    slot?.ref &&
    String(slot.ref).trim() !== ""
  );
  const isFieldLocked = isLocked || isAutoLocked;
  const isPaid = String(slot?.status || status || "").trim().toLowerCase() === "paid";
  const displayDetailInvoiceNo = String(slot?.ref || invoiceNo || "").replace(/^#/, "").trim();
  const invDisplayRule = invoicesClient?.invoiceNumberFormatting || job?.invoiceNumberFormatting || editSlot?.invoiceNumberFormatting || "Full";
  const displayInvNo = formatInvoiceRefForDisplay(String(invoiceNo || slot?.ref || "").replace(/^#/, "").trim(), invDisplayRule) || String(invoiceNo || slot?.ref || "").replace(/^#/, "").trim();
  const displayDetailLabel = formatInvoiceRefForDisplay(displayDetailInvoiceNo, invDisplayRule) || displayDetailInvoiceNo;
  const canViewDetails = Boolean(!isPlaceholder && !editSlot?.isNewPlaceholder && !editSlot?.createNewRow && displayDetailInvoiceNo);

  const fieldLockTitle = isAutoLocked
    ? "Automatic placeholder. Convert to manual placeholder to edit."
    : isLocked
      ? "Synced from accounting software. To modify invoice number, amount, or sent date, update directly in your accounting software."
      : undefined;

  const partPaidOverview = useMemo(() => {
    const rawRef = String(slot?.ref || invoiceNo || "").trim();
    if (!rawRef || isPlaceholder) return null;
    const key = rawRef.toUpperCase();

    const siblingSlots = [];
    (job?.rows || []).forEach((r) => {
      (r.invoiceSlots || []).forEach((s) => {
        if (s && String(s.ref || "").trim().toUpperCase() === key) {
          siblingSlots.push({ ...s, rowNum: r.rowNum });
        }
      });
    });

    if (siblingSlots.length < 2) return null;

    let totalAmount = 0;
    let receivedAmount = 0;
    let balanceAmount = 0;
    /** @type {any} */
    let balanceSlot = null;
    const receivedSlots = [];

    siblingSlots.forEach((s) => {
      const amt = parseFloat(stripCurrency(s.amount)) || 0;
      totalAmount += amt;
      const st = String(s.status || "").toLowerCase();
      if (st.includes("balance")) {
        balanceAmount += amt;
        balanceSlot = s;
      } else {
        receivedAmount += amt;
        receivedSlots.push(s);
      }
    });

    const allMarkedPaid = siblingSlots.every((s) => {
      const st = String(s.status || "").toLowerCase();
      return st === "paid" || st.includes("paid in full");
    });

    if (allMarkedPaid || (!balanceSlot && balanceAmount <= 0.005)) {
      receivedAmount = totalAmount;
      balanceAmount = 0;
      balanceSlot = null;
    } else if (balanceAmount === 0 && balanceSlot) {
      balanceAmount = Math.max(0, totalAmount - receivedAmount);
    }

    const currentStatus = String(slot?.status || status || "").toLowerCase();
    const isCurrentBalance = currentStatus.includes("balance");
    const isFullyPaid = allMarkedPaid || balanceAmount <= 0.005 || !balanceSlot || String(balanceSlot.status || "").toLowerCase() === "paid";
    const percentPaid = totalAmount > 0 ? Math.min(100, Math.max(0, (receivedAmount / totalAmount) * 100)) : (allMarkedPaid ? 100 : 0);

    return {
      totalAmount,
      receivedAmount,
      balanceAmount,
      isCurrentBalance,
      isFullyPaid,
      siblingSlots,
      receivedSlots,
      balanceSlot,
      percentPaid
    };
  }, [slot, invoiceNo, isPlaceholder, job, status]);

  // Move invoice state
  const [movingInvoice, setMovingInvoice] = useState(false);
  const [jobSearch, setJobSearch] = useState("");
  const [jobsList, setJobsList] = useState(availableJobs || []);
  const [loadingJobs, setLoadingJobs] = useState(false);
  const [selectedTargetJob, setSelectedTargetJob] = useState(null);

  // Revenue prompt state: { type: "save" | "move", projectedTotal, currentRevenue, onConfirm }
  const [revenuePrompt, setRevenuePrompt] = useState(null);
  const isConfirmedTab = (tabName || editSlot?.tabName || "Confirmed") !== "Pipeline";
  const [ofWhichRechgd, setOfWhichRechgd] = useState(() => (isConfirmedTab ? stripCurrency(slot.ofWhichRechgd) : ""));
  const [costMonth, setCostMonth] = useState(() => (isConfirmedTab ? (slot.costMonth || "") : ""));
  const [rechargedPrompt, setRechargedPrompt] = useState(null);
  const { stat: customerPayStat } = useCustomerPaymentStatsHint({
    enabled: Boolean(invoicesClient?.clientId || invoicesClient?.clientName),
    clientId: invoicesClient?.clientId || "",
    clientName: invoicesClient?.clientName || "",
    customerName: jobClient || job?.client || "",
  });

  const close = useCallback(() => { if (!saving) onClose(); }, [saving, onClose]);

  const initialInvRef = useRef({
    invoiceNo: slot.ref || "",
    amount: stripCurrency(slot.amount),
    sentDate: slot.sentDate || "",
    daysToPay: (() => {
      const p = parseInt(String(slot.daysToPay ?? ""), 10);
      return Number.isFinite(p) && p >= 0 ? p : 30;
    })(),
    overridePaymentDate: normalizePaymentDateYmd(slot.overridePaymentDate || ""),
    overrideNote: String(slot.overrideNote || ""),
    status: slot.status || "",
    ofWhichRechgd: isConfirmedTab ? stripCurrency(slot.ofWhichRechgd) : "",
    costMonth: isConfirmedTab ? (slot.costMonth || "") : "",
  });

  const hasFormEdits =
    invoiceNo !== initialInvRef.current.invoiceNo ||
    amount !== initialInvRef.current.amount ||
    sentDate !== initialInvRef.current.sentDate ||
    daysToPay !== initialInvRef.current.daysToPay ||
    overridePaymentDate !== initialInvRef.current.overridePaymentDate ||
    overrideNote !== initialInvRef.current.overrideNote ||
    resetPaymentOverride ||
    status !== initialInvRef.current.status ||
    ofWhichRechgd !== initialInvRef.current.ofWhichRechgd ||
    costMonth !== initialInvRef.current.costMonth;

  useModalEscape(true, close, {
    isSaving: Boolean(saving),
    hasUnsavedChanges: hasFormEdits,
    onBeforeEscape: () => {
      if (rechargedPrompt) {
        setRechargedPrompt(null);
        return true;
      }
      if (revenuePrompt) {
        setRevenuePrompt(null);
        return true;
      }
      if (viewingDetails) {
        setViewingDetails(false);
        return true;
      }
      if (movingInvoice) {
        setMovingInvoice(false);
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
  // If availableJobs wasn't passed, load confirmed jobs for this client on demand
  useEffect(() => {
    const cid = invoicesClient?.clientId || "";
    if (!movingInvoice || !cid || (Array.isArray(jobsList) && jobsList.length > 0)) return;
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
        action: "get_invoice_jobs",
        clientId: cid,
        showAll: true
      })
    })
      .then(res => res.json())
      .then(data => {
        if (!cancelled && data.success && Array.isArray(data.jobs)) {
          setJobsList(data.jobs);
        }
      })
      .catch(err => {
        if (err?.name === "AbortError") {
          if (loadedJobsClientKeyRef.current === cid) loadedJobsClientKeyRef.current = "";
          return;
        }
        console.error("Error loading jobs for move:", err);
      })
      .finally(() => {
        if (!cancelled) setLoadingJobs(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [movingInvoice, jobsList, invoicesClient]);

  // Compute current real invoiced total on this job
  const jobRealInvoicedTotal = useMemo(() => {
    if (!job?.rows) return 0;
    let sum = 0;
    job.rows.forEach(r => {
      (r.invoiceSlots || []).forEach(sl => {
        if (sl.ref && !isPlaceholderInvoice(sl.ref, sl.status) && !isDraftInvoice(sl.ref, sl.status)) {
          sum += parseFloat(String(sl.amount).replace(/[£$€,\s]/g, "")) || 0;
        }
      });
    });
    return sum;
  }, [job]);

  const jobRevenue = useMemo(() => {
    if (!job?.rows?.[0]) return 0;
    return parseFloat(String(job.rows[0].revenue || "0").replace(/[£$€,\s]/g, "")) || 0;
  }, [job]);

  const jobRecharged = useMemo(() => {
    if (!isConfirmedTab || !job) return 0;
    return parseFloat(String(job.rows?.[0]?.rechargedExpenses ?? job.rechargedExpenses ?? "0").replace(/[£$€,\s]/g, "")) || 0;
  }, [job, isConfirmedTab]);

  const jobBillable = Math.round((jobRevenue + jobRecharged) * 100) / 100;

  const otherSlotsStats = useMemo(() => {
    if (!job?.rows) return { otherNonAutoRechgd: 0, otherNonAutoGross: 0 };
    const parseMoney = (v) => parseFloat(String(v ?? "").replace(/[£$€,\s]/g, "")) || 0;
    const currentInvUuid = editSlot.invoiceUuid || slot?.invoiceUuid || null;
    const currentPeriodId = editSlot.retainerPeriodId || slot?.retainerPeriodId || null;
    let otherNonAutoRechgd = 0;
    let otherNonAutoGross = 0;
    job.rows.forEach((r) => {
      const sameRow =
        (currentPeriodId && r?.retainerPeriodId && String(r.retainerPeriodId) === String(currentPeriodId)) ||
        (rowNum != null && rowNum !== "" && Number(rowNum) > 0 && r?.rowNum != null && Number(r.rowNum) === Number(rowNum));
      (r.invoiceSlots || []).forEach((sl) => {
        if (currentInvUuid && sl.invoiceUuid) {
          if (String(sl.invoiceUuid) === String(currentInvUuid)) return;
        } else if (sameRow && Number(sl.slotNum) === Number(slotNum)) {
          return;
        }
        const refStr = String(sl.ref || "").trim();
        const amt = parseMoney(sl.amount);
        const rech = isConfirmedTab ? parseMoney(sl.ofWhichRechgd) : 0;
        const isAuto = refStr.toUpperCase().startsWith("PLACE-INV-");
        const isEmpty = !refStr && Math.abs(amt) < 0.005 && Math.abs(rech) < 0.005;
        if (!isAuto && !isEmpty) {
          if (isConfirmedTab) otherNonAutoRechgd += rech;
          otherNonAutoGross += amt;
        }
      });
    });
    return {
      otherNonAutoRechgd: Math.round(otherNonAutoRechgd * 100) / 100,
      otherNonAutoGross: Math.round(otherNonAutoGross * 100) / 100,
    };
  }, [job, isConfirmedTab, rowNum, slotNum, editSlot.invoiceUuid, slot?.invoiceUuid, editSlot.retainerPeriodId, slot?.retainerPeriodId]);

  // Save changes to invoice slot
  const executeSave = async (updateJobRevenue = false, newJobRevenue = undefined, updateJobRecharged = false, newJobRecharged = undefined, keepJobRevenue = false) => {
    if (auth.user?.isReadOnly) return;
    setSaving(true);
    setRevenuePrompt(null);
    setRechargedPrompt(null);
    const rechNum = isConfirmedTab ? (Math.round((parseFloat(ofWhichRechgd) || 0) * 100) / 100) : 0;
    const rechPayload = isConfirmedTab
      ? {
        ofWhichRechgd: Math.abs(rechNum) > 0.004 ? rechNum : "",
        costMonth: Math.abs(rechNum) > 0.004 ? String(costMonth || "").trim() : "",
      }
      : {};
    try {
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_invoice_slot",
          clientId: invoicesClient?.clientId || "",
          clientName: invoicesClient?.clientName || invoicesClient?.name || "",
          tabName: tabName || editSlot.tabName || "Confirmed",
          rowNum, slotNum,
          ...(editSlot.jobUuid || job?.jobUuid ? { jobUuid: editSlot.jobUuid || job?.jobUuid } : {}),
          ...(editSlot.invoiceUuid || slot?.invoiceUuid ? { invoiceUuid: editSlot.invoiceUuid || slot?.invoiceUuid } : {}),
          createNewRow: !!editSlot.createNewRow,
          jobClient, jobName,
          invoice: {
            invoiceNo,
            amount: parseFloat(amount) || 0,
            sentDate,
            daysToPay: (() => { const p = parseInt(String(daysToPay ?? ""), 10); return Number.isFinite(p) && p >= 0 ? p : 30; })(),
            status,
            ...(resetPaymentOverride
              ? { resetPaymentOverride: true }
              : overridePaymentDate
                ? {
                    overridePaymentDate,
                    overrideNote: String(overrideNote || "").trim().slice(0, 240),
                  }
                : {}),
            ...rechPayload,
          },
          updateJobRevenue,
          newJobRevenue,
          updateJobRecharged,
          newJobRecharged,
          keepJobRevenue,
          jobRowNums: job?.rows
            ? job.rows.map(r => r.rowNum).filter((n) => n != null && Number.isInteger(Number(n)) && Number(n) > 0)
            : (rowNum != null && Number.isInteger(Number(rowNum)) && Number(rowNum) > 0 ? [Number(rowNum)] : [])
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        const rawErr = data?.error || "Failed to update invoice";
        alert(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
        return;
      }
      if (invoicesClient?.clientId) {
        onMarkPullPending(invoicesClient.clientId);
      }
      onUpdateInvoiceJobs(rowNum, slotNum, {
        ref: invoiceNo,
        amount: parseFloat(amount) || 0,
        sentDate,
        daysToPay: (() => { const p = parseInt(String(daysToPay ?? ""), 10); return Number.isFinite(p) && p >= 0 ? p : 30; })(),
        status,
        ...rechPayload,
      }, data);
      onClose();
    } catch (e) {
      console.error("update_invoice_slot save error:", e);
      const rawErr = e?.message || "Failed to update invoice";
      alert(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
    }
    finally { setSaving(false); }
  };

  const handleSaveClick = () => {
    const newAmtNum = parseFloat(amount) || 0;
    const oldAmtNum = parseFloat(stripCurrency(slot.amount)) || 0;
    const ofWhichNum = isConfirmedTab ? (Math.round((parseFloat(ofWhichRechgd) || 0) * 100) / 100) : 0;

    if (isConfirmedTab && Math.abs(ofWhichNum) > 0.004) {
      if (newAmtNum < -0.005) {
        if (ofWhichNum > 0.005 || ofWhichNum < newAmtNum - 0.01) {
          alert("For a credit note, of which recharged must be 0 or negative and within the credit note amount.");
          return;
        }
      } else if (ofWhichNum > newAmtNum + 0.01) {
        alert("Of which recharged cannot exceed the invoice gross amount.");
        return;
      }
      if (String(costMonth || "").trim().toLowerCase().startsWith("[split]")) {
        const splitEntries = extractSplitMonths(costMonth);
        const splitSum = splitEntries.reduce((s, e) => s + (Number(e.amount) || 0), 0);
        if (Math.abs(splitSum - Math.abs(ofWhichNum)) > 0.02) {
          alert(`Split cost months (${fmtMoney2(splitSum)}) must add up to the invoice recharged amount (${fmtMoney2(Math.abs(ofWhichNum))}).`);
          return;
        }
      }
    }

    if (isConfirmedTab && job?.rows) {
      const totalNonAutoRechgd = Math.round((otherSlotsStats.otherNonAutoRechgd + ofWhichNum) * 100) / 100;
      const remainingBillableForAuto = Math.max(0, Math.round((jobBillable - (otherSlotsStats.otherNonAutoGross + newAmtNum)) * 100) / 100);
      if (totalNonAutoRechgd > jobRecharged + 0.01 || (remainingBillableForAuto <= 0.01 && Math.abs(totalNonAutoRechgd - jobRecharged) > 0.01)) {
        const deltaRech = Math.round((totalNonAutoRechgd - jobRecharged) * 100) / 100;
        const canAdjustFee = deltaRech > 0 && jobRevenue >= deltaRech && (otherSlotsStats.otherNonAutoGross + newAmtNum) <= jobBillable + 0.01;
        const adjustedFeeRevenue = canAdjustFee ? Math.round((jobRevenue - deltaRech) * 100) / 100 : null;
        setRechargedPrompt({
          currentRecharged: jobRecharged,
          newRecharged: totalNonAutoRechgd,
          adjustedFeeRevenue,
          currentRevenue: jobRevenue,
          onConfirmAdjustBoth: canAdjustFee
            ? () => executeSave(true, Math.round((adjustedFeeRevenue + totalNonAutoRechgd) * 100) / 100, true, totalNonAutoRechgd)
            : null,
          onConfirmUpdateRechargedOnly: () => executeSave(false, undefined, true, totalNonAutoRechgd),
        });
        return;
      }
    }

    const oldRechNum = isConfirmedTab ? (parseFloat(stripCurrency(slot.ofWhichRechgd)) || 0) : 0;
    const oldFeeNum = Math.max(0, Math.round((oldAmtNum - oldRechNum) * 100) / 100);
    const newFeeNum = Math.max(0, Math.round((newAmtNum - ofWhichNum) * 100) / 100);
    const isFixedRetainer = isFixedScheduleRetainer(job?.rows?.[0] || job);
    const wasRealInvoice = Boolean(
      String(slot.ref || "").trim() &&
      !isPlaceholderInvoice(slot.ref, slot.status) &&
      !isDraftInvoice(slot.ref, slot.status)
    );

    if (
      wasRealInvoice &&
      !isFixedRetainer &&
      jobRevenue > 0 &&
      oldAmtNum > 0 &&
      Math.abs(oldFeeNum - jobRevenue) <= 0.01 &&
      otherSlotsStats.otherNonAutoGross <= 0.01 &&
      Math.abs(newFeeNum - jobRevenue) > 0.01
    ) {
      const nextBillableTotal = Math.round((newFeeNum + jobRecharged) * 100) / 100;
      setRevenuePrompt({
        type: "full_revenue_match",
        newJobRevenue: newFeeNum,
        currentRevenue: jobRevenue,
        projectedTotal: nextBillableTotal,
        onConfirmYes: () => executeSave(true, nextBillableTotal, false, undefined, false),
        onConfirmNo: () => executeSave(false, undefined, false, undefined, true),
      });
      return;
    }

    if (!isFixedRetainer && jobBillable > 0 && newAmtNum !== oldAmtNum) {
      const projectedTotal = Math.round((jobRealInvoicedTotal - oldAmtNum + newAmtNum) * 100) / 100;
      if (projectedTotal > jobBillable + 0.01) {
        setRevenuePrompt({
          type: "save",
          projectedTotal,
          currentRevenue: jobBillable,
          onConfirmYes: () => executeSave(true, projectedTotal),
          onConfirmNo: () => executeSave(false)
        });
        return;
      }
    }
    executeSave(false);
  };

  // Move invoice to destination job
  const executeMove = async (
    targetJob,
    updateTargetRevenue = false,
    newTargetRevenue = undefined,
    extraRetainerOpts = null
  ) => {
    setSaving(true);
    setRevenuePrompt(null);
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
      const { foundTargetRowNum, foundTargetSlotNum, createNewRow } = pickFirstAvailableMoveTargetSlot(targetJob, "invoice", preferredPeriodRowNum);
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "move_invoice_to_job",
          clientId: invoicesClient?.clientId || "",
          clientName: invoicesClient?.clientName || invoicesClient?.name || "",
          tabName: tabName || editSlot.tabName || "Confirmed",
          sourceRowNum: rowNum,
          sourceSlotNum: slotNum,
          ...(editSlot.jobUuid || job?.jobUuid ? { sourceJobUuid: editSlot.jobUuid || job?.jobUuid } : {}),
          ...(editSlot.invoiceUuid || slot?.invoiceUuid ? { sourceInvoiceUuid: editSlot.invoiceUuid || slot?.invoiceUuid } : {}),
          sourceJobClient: jobClient,
          sourceJobName: jobName,
          invoiceRef: invoiceNo,
          targetJobClient: targetJob.client,
          targetJobName: targetJob.jobName,
          ...(targetJob?.jobUuid ? { targetJobUuid: targetJob.jobUuid } : {}),
          ...(foundTargetRowNum || targetJobLastRow ? { targetRowNum: foundTargetRowNum || targetJobLastRow } : {}),
          targetSlotNum: foundTargetSlotNum || 1,
          createNewRow,
          ...(targetJobLastRow ? { targetJobLastRow } : {}),
          updateTargetRevenue,
          newTargetRevenue,
          ...(extraRetainerOpts?.retainerFeeMode
            ? {
                retainerFeeMode: extraRetainerOpts.retainerFeeMode,
                ...(extraRetainerOpts.newPeriodRevenue !== undefined
                  ? {
                      newPeriodRevenue: extraRetainerOpts.newPeriodRevenue,
                      retainerPeriodIndex: extraRetainerOpts.retainerPeriodIndex,
                      retainerRowOffset: extraRetainerOpts.retainerRowOffset,
                      retainerPeriodYm: extraRetainerOpts.retainerPeriodYm,
                      retainerPeriodId: extraRetainerOpts.retainerPeriodId || null,
                    }
                  : {}),
                ...(extraRetainerOpts.newRetainerMonthlyFee !== undefined
                  ? {
                      newRetainerMonthlyFee: extraRetainerOpts.newRetainerMonthlyFee,
                      retainerPeriodIndex: extraRetainerOpts.retainerPeriodIndex,
                      retainerRowOffset: extraRetainerOpts.retainerRowOffset,
                      retainerPeriodYm: extraRetainerOpts.retainerPeriodYm,
                      retainerPeriodId: extraRetainerOpts.retainerPeriodId || null,
                    }
                  : {}),
              }
            : {}),
          invoice: {
            invoiceNo,
            amount: parseFloat(amount) || 0,
            sentDate,
            daysToPay: (() => { const p = parseInt(String(daysToPay ?? ""), 10); return Number.isFinite(p) && p >= 0 ? p : 30; })(),
            status: status || "",
            ...(resetPaymentOverride
              ? { resetPaymentOverride: true }
              : overridePaymentDate
                ? {
                    overridePaymentDate,
                    overrideNote: String(overrideNote || "").trim().slice(0, 240),
                  }
                : {}),
            ...(isConfirmedTab ? {
              ofWhichRechgd: parseFloat(ofWhichRechgd) || 0,
              costMonth: Math.abs(parseFloat(ofWhichRechgd) || 0) > 0.004 ? costMonth : ""
            } : {})
          }
        })
      });

      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData?.success) {
        const rawErr = resData?.error || "Failed to move invoice";
        alert(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
        return;
      }

      if (invoicesClient?.clientId) {
        onMarkPullPending(invoicesClient.clientId);
      }

      if (onInvoiceMoved) {
        onInvoiceMoved({
          sourceRowNum: rowNum,
          sourceSlotNum: slotNum,
          targetJob,
          targetRowNum: resData.targetRowNum,
          targetSlotNum: resData.targetSlotNum,
          invoice: {
            invoiceNo,
            amount: parseFloat(amount) || 0,
            sentDate,
            daysToPay: (() => { const p = parseInt(String(daysToPay ?? ""), 10); return Number.isFinite(p) && p >= 0 ? p : 30; })(),
            status,
            ...(isConfirmedTab ? {
              ofWhichRechgd: parseFloat(ofWhichRechgd) || 0,
              costMonth: Math.abs(parseFloat(ofWhichRechgd) || 0) > 0.004 ? costMonth : ""
            } : {})
          },
          resData
        });
      } else {
        // Fallback: clear invoice slot on current job
        onUpdateInvoiceJobs(rowNum, slotNum, {
          ref: "",
          amount: "",
          sentDate: "",
          daysToPay: "",
          status: "",
          ...(isConfirmedTab ? { ofWhichRechgd: "", costMonth: "" } : {})
        });
      }

      onClose();
    } catch (e) {
      console.error("move_invoice_to_job error:", e);
      const errMsg = "Error moving invoice: " + (e?.message || "Unknown error");
      alert(isAdmin ? errMsg : sanitizeSpreadsheetTerms(errMsg));
    } finally {
      skipUnassignOnDeleteRef.current = false;
      setSaving(false);
    }
  };

  const handleSelectTargetJob = (targetJob) => {
    setSelectedTargetJob(targetJob);
    const invAmtNum = parseFloat(amount) || 0;
    const invRechNum = isConfirmedTab ? (parseFloat(ofWhichRechgd) || 0) : 0;
    const targetRevenue = parseFloat(String(targetJob.rows?.[0]?.revenue || "0").replace(/[£$€,\s]/g, "")) || 0;
    const targetRecharged = isConfirmedTab
      ? (parseFloat(String(targetJob.rows?.[0]?.rechargedExpenses || "0").replace(/[£$€,\s]/g, "")) || 0)
      : 0;
    const targetBillable = Math.round((targetRevenue + targetRecharged) * 100) / 100;

    if (isConfirmedFixedRetainerJob(targetJob)) {
      const fixedPeriod = resolveFixedRetainerPlacementPeriod({
        job: targetJob,
        itemType: "invoice",
        itemMonthKeys: [toAssignmentMonthKey(sentDate)].filter(Boolean),
      });
      if (fixedPeriod && !fixedPeriod.spansMultiplePeriods && invAmtNum > 0.005) {
        const invFee = Math.max(0, Math.round((invAmtNum - invRechNum) * 100) / 100);
        const projectedPeriodFee = Math.round((fixedPeriod.existingCommittedAmount + invFee) * 100) / 100;
        if (Math.abs(projectedPeriodFee - fixedPeriod.expectedPeriodAmount) > 0.01) {
          const impliedMonthlyRate = Math.round((projectedPeriodFee / Math.max(1, fixedPeriod.intervalMonths || 1)) * 100) / 100;
          setRevenuePrompt({
            type: "fixed_retainer_move",
            targetJobName: targetJob.jobName,
            periodLabel: fixedPeriod.periodLabel,
            projectedTotal: projectedPeriodFee,
            currentRevenue: fixedPeriod.expectedPeriodAmount,
            impliedMonthlyRate,
            canUpdateOngoing: Boolean(
              fixedPeriod.periodYm &&
              impliedMonthlyRate > 0.005 &&
              Math.abs(impliedMonthlyRate - fixedPeriod.baseMonthlyAmount) > 0.01
            ),
            onConfirmYes: () =>
              executeMove(targetJob, false, undefined, {
                retainerFeeMode: "from_month_onward",
                newRetainerMonthlyFee: impliedMonthlyRate,
                retainerPeriodIndex: fixedPeriod.periodIndex,
                retainerRowOffset: fixedPeriod.rowOffset,
                retainerPeriodYm: fixedPeriod.periodYm,
                retainerPeriodId: fixedPeriod.retainerPeriodId || null,
                preferredTargetRowNum: fixedPeriod.rowNum || null,
              }),
            onConfirmNo: () =>
              executeMove(targetJob, false, undefined, {
                retainerFeeMode: "this_month_only",
                newPeriodRevenue: Math.max(0, projectedPeriodFee),
                retainerPeriodIndex: fixedPeriod.periodIndex,
                retainerRowOffset: fixedPeriod.rowOffset,
                retainerPeriodYm: fixedPeriod.periodYm,
                retainerPeriodId: fixedPeriod.retainerPeriodId || null,
                preferredTargetRowNum: fixedPeriod.rowNum || null,
              }),
          });
          return;
        }
      }
      executeMove(
        targetJob,
        false,
        undefined,
        fixedPeriod && !fixedPeriod.spansMultiplePeriods
          ? {
              retainerRowOffset: fixedPeriod.rowOffset,
              preferredTargetRowNum: fixedPeriod.rowNum || null,
            }
          : null
      );
      return;
    }

    // Calculate current real invoiced total on target job
    let targetInvoicedTotal = 0;
    (targetJob.rows || []).forEach(r => {
      (r.invoiceSlots || []).forEach(sl => {
        if (sl.ref && !isPlaceholderInvoice(sl.ref, sl.status) && !isDraftInvoice(sl.ref, sl.status)) {
          targetInvoicedTotal += parseFloat(String(sl.amount).replace(/[£$€,\s]/g, "")) || 0;
        }
      });
    });

    const projectedTotal = Math.round((targetInvoicedTotal + invAmtNum) * 100) / 100;
    if (isConfirmedVariableRetainerMonthJob(targetJob)) {
      if (invAmtNum > 0.005 && Math.abs(projectedTotal - targetBillable) > 0.01) {
        setRevenuePrompt({
          type: "var_retainer_move",
          targetJobName: targetJob.jobName,
          periodLabel: getRetainerRowMonthLabel(targetJob.rows?.[0] || targetJob, 0, targetJob) || "this month",
          projectedTotal,
          currentRevenue: targetBillable,
          onConfirmYes: () => executeMove(targetJob, true, projectedTotal),
          onConfirmNo: () => executeMove(targetJob, false),
        });
        return;
      }
      executeMove(targetJob, false);
      return;
    }

    if (targetBillable > 0 && projectedTotal > targetBillable) {
      setRevenuePrompt({
        type: "move",
        targetJobName: targetJob.jobName,
        projectedTotal,
        currentRevenue: targetBillable,
        onConfirmYes: () => executeMove(targetJob, true, projectedTotal),
        onConfirmNo: () => executeMove(targetJob, false)
      });
      return;
    }

    executeMove(targetJob, false);
  };

  const doDelete = async () => {
    if (auth.user?.isReadOnly) return false;
    setSaving(true);
    try {
      const deletedSlotRef = String(slot?.ref || "").trim();
      const targetClientName = invoicesClient?.clientName || invoicesClient?.name || "";
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_invoice_slot",
          clientId: invoicesClient?.clientId || "",
          clientName: targetClientName,
          tabName: tabName || editSlot.tabName || "Confirmed",
          rowNum,
          slotNum,
          ...(editSlot.jobUuid || job?.jobUuid ? { jobUuid: editSlot.jobUuid || job?.jobUuid } : {}),
          ...(editSlot.invoiceUuid || slot?.invoiceUuid ? { invoiceUuid: editSlot.invoiceUuid || slot?.invoiceUuid } : {}),
          ...(deletedSlotRef ? { invoiceRef: deletedSlotRef } : {}),
          ...(skipUnassignOnDeleteRef.current ? { skipUnassign: true } : {}),
          deleteSlot: true,
          jobClient,
          jobName,
          jobRowNums: Array.isArray(job?.rows) ? job.rows.map(r => r.rowNum).filter(Boolean) : undefined,
        }),
      });
      const resData = await resp.json().catch(() => ({}));
      if (!resp.ok || !resData.success) {
        const rawErr = resData.error || "Failed to delete invoice";
        alert(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
        return false;
      }
      if (deletedSlotRef && removeAssignedAppId && !skipUnassignOnDeleteRef.current) {
        removeAssignedAppId(deletedSlotRef, targetClientName);
      }
      if (invoicesClient?.clientId && invalidateCachedClientData) {
        invalidateCachedClientData(invoicesClient.clientId, "invoices_inbox");
      }
      if (invoicesClient?.clientId && typeof onMarkPullPending === "function") {
        onMarkPullPending(invoicesClient.clientId);
      }
      if (resData.alreadyDeleted) {
        alert(resData.message || "This invoice had already changed or been removed. Refreshing job details.");
        onInvoiceDeleted?.({ rowNum, slotNum, ref: deletedSlotRef, resData });
        onClose();
        return true;
      }
      const restored = resData.restoredPlaceholderSlot;
      const isRestoredInDeletedSlot =
        restored &&
        restored.rowNum != null &&
        rowNum != null &&
        Number(restored.rowNum) === Number(rowNum) &&
        Number(restored.slotNum || 1) === Number(slotNum);
      const slotPayload = isRestoredInDeletedSlot
        ? {
          ref: restored.ref || "",
          amount: restored.amount || "",
          sentDate: restored.sentDate || "",
          daysToPay: restored.daysToPay || "",
          status: restored.status || "",
        }
        : { ref: "", amount: "", sentDate: "", daysToPay: "", status: "" };
      onUpdateInvoiceJobs(rowNum, slotNum, slotPayload, resData);
      onInvoiceDeleted?.({ rowNum, slotNum, ref: deletedSlotRef, resData });
      onClose();
      return true;
    } catch (e) {
      console.error("update_invoice_slot delete error:", e);
      const errMsg = e?.message || "Failed to delete invoice";
      alert(isAdmin ? errMsg : sanitizeSpreadsheetTerms(errMsg));
      return false;
    } finally {
      skipUnassignOnDeleteRef.current = false;
      setSaving(false);
    }
  };

  const filteredTargetJobs = useMemo(() => {
    const parsedSearch = compileSearchQuery(jobSearch);
    const sourceUuid = editSlot.jobUuid || job?.jobUuid || null;
    return (jobsList || []).filter(j => {
      // Exclude the current job using identity first so duplicate-named sibling jobs remain selectable
      if (sourceUuid && j.jobUuid) {
        if (String(j.jobUuid) === String(sourceUuid)) return false;
      } else if (rowNum && (j.rows || []).some((r) => Number(r.rowNum) === Number(rowNum))) {
        return false;
      } else if (j.jobName === jobName && (j.client === jobClient || !j.client)) {
        return false;
      }
      if (parsedSearch.isEmpty) return true;
      return matchesCompiledSearchQuery([j.jobName, j.client, j.projectCode], parsedSearch);
    });
  }, [jobsList, jobSearch, jobName, jobClient, editSlot.jobUuid, job?.jobUuid, rowNum]);

  const inputStyle = { width: "100%", padding: "7px 9px", border: "1px solid #ddd", borderRadius: "5px", fontSize: "var(--pma-text-input, 13px)", boxSizing: "border-box" };
  const labelStyle = { display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#666", marginBottom: "3px" };

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Edit invoice"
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
        width: mobileViewport ? "100%" : (viewingDetails ? "min(94vw, 680px)" : "min(92vw, 520px)"),
        maxWidth: mobileViewport ? "100%" : (viewingDetails ? "680px" : "520px"),
        maxHeight: mobileViewport ? "100%" : "min(88dvh, 100%)",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
      }}>

        {/* Header */}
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
              {viewingDetails ? (
                `Invoice details · #${displayDetailLabel}`
              ) : movingInvoice ? (
                `Move invoice #${displayInvNo}`
              ) : editSlot.isNewPlaceholder ? (
                `${jobName ? `${jobName} · ` : ""}New placeholder`
              ) : jobName ? (
                `${jobName} · ${invoiceNo ? `#${displayInvNo}` : (isPlaceholder ? "Placeholder" : "Invoice")}`
              ) : (
                invoiceNo ? `Invoice #${displayInvNo}` : (isPlaceholder ? "Placeholder" : "Edit invoice")
              )}
            </h3>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "2px" }}>
              Client: <strong>{formatClientNameDisplay(jobClient)}</strong>
            </div>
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
          !movingInvoice &&
          String(tabName || editSlot?.tabName || "").toLowerCase() === "pipeline" &&
          String(invoicesClient?.sheetBridgeMode || job?.sheetBridgeMode || "live").toLowerCase() !== "off" &&
          (() => {
            const activeInvCount = (job?.rows || []).reduce(
              (acc, r) =>
                acc +
                (r.invoiceSlots || []).filter((s) => s && (String(s.ref || "").trim() || parseFloat(stripCurrency(s.amount)) > 0)).length,
              0
            );
            if (activeInvCount <= 3) return null;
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
                Pulse includes all {activeInvCount} pipeline invoices in cash flow and VAT. Paired Google Sheets only display the first 3 invoices per pipeline row.
              </div>
            );
          })()}
        {!viewingDetails && !movingInvoice && canViewDetails && (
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
              Want to inspect the line-by-line accounting breakdown?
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
              View invoice details
            </button>
          </div>
        )}

        {/* RECHARGED EXPENSES TOTAL PROMPT MODAL */}
        {rechargedPrompt && (
          <div style={{ background: "#f0f9ff", border: "1px solid #bae6fd", borderRadius: "8px", padding: "14px", marginBottom: "16px" }}>
            <div style={{ fontSize: "var(--pma-text-base, 13.5px)", fontWeight: "600", color: "#0369a1", marginBottom: "6px" }}>
              Update job recharged expenses to match?
            </div>
            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", lineHeight: "1.5", marginBottom: "12px" }}>
              Saving this invoice gives total invoice recharged expenses of <strong>{fmtMoney2(rechargedPrompt.newRecharged)}</strong>, which does not match the job&apos;s current recharged expenses total of <strong>{fmtMoney2(rechargedPrompt.currentRecharged)}</strong>.
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", flexWrap: "wrap", gap: "8px" }}>
              <button
                type="button"
                onClick={() => setRechargedPrompt(null)}
                disabled={saving}
                style={{ padding: "6px 12px", background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: "5px", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer", color: "#475569" }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={rechargedPrompt.onConfirmUpdateRechargedOnly}
                disabled={saving}
                style={{ padding: "6px 12px", background: "#f1f5f9", border: "1px solid #cbd5e1", borderRadius: "5px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", cursor: "pointer", color: "#334155" }}
              >
                Update job recharged to {fmtMoney2(rechargedPrompt.newRecharged)} (keep fee revenue at {fmtMoney2(rechargedPrompt.currentRevenue)})
              </button>
              {rechargedPrompt.onConfirmAdjustBoth && (
                <button
                  type="button"
                  onClick={rechargedPrompt.onConfirmAdjustBoth}
                  disabled={saving}
                  style={{ padding: "6px 14px", background: "#0284c7", border: "none", borderRadius: "5px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#ffffff", cursor: "pointer" }}
                >
                  Update recharged to {fmtMoney2(rechargedPrompt.newRecharged)} and fee revenue to {fmtMoney2(rechargedPrompt.adjustedFeeRevenue)}
                </button>
              )}
            </div>
          </div>
        )}

        {/* REVENUE MATCH / INCREASE PROMPT MODAL */}
        {revenuePrompt && (
          <div style={{ background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px", padding: "14px", marginBottom: "16px" }}>
            <div style={{ fontSize: "var(--pma-text-base, 13.5px)", fontWeight: "600", color: "#1e40af", marginBottom: "6px" }}>
              {revenuePrompt.type === "full_revenue_match"
                ? "Update job revenue to match?"
                : revenuePrompt.type === "fixed_retainer_move"
                  ? `Retainer fee differs from ${revenuePrompt.periodLabel} expected amount`
                  : revenuePrompt.type === "var_retainer_move"
                    ? `Update ${revenuePrompt.periodLabel} revenue to match?`
                    : "Increase job revenue to match?"}
            </div>
            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", lineHeight: "1.5", marginBottom: "12px" }}>
              {revenuePrompt.type === "full_revenue_match" ? (
                <>
                  This invoice currently makes up the full fee revenue of this job (<strong>{fmtMoney2(revenuePrompt.currentRevenue)}</strong>). Updating it changes the fee revenue portion to <strong>{fmtMoney2(revenuePrompt.newJobRevenue)}</strong>.
                  <br />Would you like to update the job&apos;s revenue to <strong>{fmtMoney2(revenuePrompt.newJobRevenue)}</strong> to match?
                </>
              ) : revenuePrompt.type === "fixed_retainer_move" ? (
                <>
                  Moving this invoice to <strong>&ldquo;{revenuePrompt.targetJobName}&rdquo; ({revenuePrompt.periodLabel})</strong> sets the {revenuePrompt.periodLabel} fee to <strong>{fmtMoney2(revenuePrompt.projectedTotal)}</strong>, which differs from the expected <strong>{fmtMoney2(revenuePrompt.currentRevenue)}</strong>.
                </>
              ) : revenuePrompt.type === "var_retainer_move" ? (
                <>
                  Moving this invoice to <strong>&ldquo;{revenuePrompt.targetJobName}&rdquo; ({revenuePrompt.periodLabel})</strong> takes {revenuePrompt.periodLabel} revenue to <strong>{fmtMoney2(revenuePrompt.projectedTotal)}</strong>, compared with the current <strong>{fmtMoney2(revenuePrompt.currentRevenue)}</strong>.
                </>
              ) : revenuePrompt.type === "move" ? (
                <>
                  Moving this invoice brings total invoiced on <strong>&ldquo;{revenuePrompt.targetJobName}&rdquo;</strong> to <strong>{fmtMoney2(revenuePrompt.projectedTotal)}</strong>, which exceeds its current revenue of <strong>{fmtMoney2(revenuePrompt.currentRevenue)}</strong>.
                  <br />Would you like to increase the job&apos;s revenue to match?
                </>
              ) : (
                <>
                  Saving this invoice brings total invoiced on this job to <strong>{fmtMoney2(revenuePrompt.projectedTotal)}</strong>, which exceeds its current revenue of <strong>{fmtMoney2(revenuePrompt.currentRevenue)}</strong>.
                  <br />Would you like to increase the job&apos;s revenue to match?
                </>
              )}
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", flexWrap: "wrap" }}>
              <button
                type="button"
                onClick={() => setRevenuePrompt(null)}
                disabled={saving}
                style={{ padding: "6px 12px", background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: "5px", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer", color: "#475569" }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={revenuePrompt.onConfirmNo}
                disabled={saving}
                style={{ padding: "6px 12px", background: "#f1f5f9", border: "1px solid #cbd5e1", borderRadius: "5px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", cursor: "pointer", color: "#334155" }}
              >
                {revenuePrompt.type === "fixed_retainer_move"
                  ? `Apply to ${revenuePrompt.periodLabel} only`
                  : revenuePrompt.type === "var_retainer_move"
                    ? `Keep ${revenuePrompt.periodLabel} revenue`
                    : "No, keep current revenue"}
              </button>
              {(revenuePrompt.type !== "fixed_retainer_move" || revenuePrompt.canUpdateOngoing) && (
                <button
                  type="button"
                  onClick={revenuePrompt.onConfirmYes}
                  disabled={saving}
                  style={{ padding: "6px 14px", background: "#2563eb", border: "none", borderRadius: "5px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#ffffff", cursor: "pointer" }}
                >
                  {revenuePrompt.type === "full_revenue_match"
                    ? "Yes, update revenue"
                    : revenuePrompt.type === "fixed_retainer_move"
                      ? `Update ongoing fee to ${fmtMoney2(revenuePrompt.impliedMonthlyRate)}/mo`
                      : revenuePrompt.type === "var_retainer_move"
                        ? `Update ${revenuePrompt.periodLabel} revenue`
                        : "Yes, increase revenue"}
                </button>
              )}
            </div>
          </div>
        )}

        {/* INVOICE DETAILS & LINE-BY-LINE BREAKDOWN VIEW */}
        {viewingDetails ? (
          <div>
            <InvoiceDetailsContent
              invoiceNo={displayDetailInvoiceNo}
              clientId={invoicesClient?.clientId || job?.clientId || ""}
              clientName={invoicesClient?.clientName || invoicesClient?.name || ""}
              fallbackSummary={{
                client: jobClient,
                jobName,
                amount: parseFloat(amount) || 0,
                sentDate,
                dueDate: slot?.dueDate || calculatePaymentDate(sentDate, daysToPay) || "",
                status,
                rechargedAmountGbp: parseFloat(ofWhichRechgd) || 0,
              }}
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
                style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)", color: "#334155" }}
              >
                Close
              </button>
            </div>
          </div>
        ) : movingInvoice ? (
          <div>
            <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#475569", marginBottom: "12px" }}>
              Select a new destination job for invoice <strong>#{displayInvNo}</strong> ({fmtMoney2(parseFloat(amount || 0))}):
            </div>

            <div style={{ marginBottom: "12px" }}>
              <DeferredSearchInput
                type="text"
                placeholder="Search jobs by name, client, or code..."
                value={jobSearch}
                onChange={e => setJobSearch(e.target.value)}
                showClearButton
                style={{ ...inputStyle, padding: "8px 12px" }}
                autoFocus
              />
            </div>

            <div style={{ maxHeight: "260px", overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: "8px", background: "#f8fafc", marginBottom: "16px" }}>
              {loadingJobs ? (
                <div style={{ padding: "24px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
                  <Spinner size={14} color="#2563eb" /> Loading available jobs...
                </div>
              ) : filteredTargetJobs.length === 0 ? (
                <div style={{ padding: "24px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
                  No available jobs found.
                </div>
              ) : (
                filteredTargetJobs.map((j, jIdx) => {
                  const jKey = j.jobUuid || (j.rows?.[0]?.rowNum ? `row-${j.rows[0].rowNum}` : `${j.client}|||${j.jobName}|||${jIdx}`);
                  const rev = parseFloat(String(j.rows?.[0]?.revenue || "0").replace(/[£$€,\s]/g, "")) || 0;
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
                        transition: "background-color 0.1s ease"
                      }}
                      onMouseEnter={e => { if (!saving) e.currentTarget.style.backgroundColor = "#eff6ff"; }}
                      onMouseLeave={e => { if (!saving) e.currentTarget.style.backgroundColor = "#ffffff"; }}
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
                          {rev > 0 ? fmtMoney2(rev) : "—"}
                        </div>
                        <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b" }}>Revenue</div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button
                type="button"
                onClick={() => setMovingInvoice(false)}
                disabled={saving}
                style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)" }}
              >
                Back to edit
              </button>
            </div>
          </div>
        ) : (
          /* STANDARD EDIT FORM */
          <>
            {partPaidOverview && (
              <div
                style={{
                  fontSize: "var(--pma-text-sm, 12px)",
                  color: partPaidOverview.isFullyPaid ? "#166534" : "#0369a1",
                  background: partPaidOverview.isFullyPaid ? "#f0fdf4" : "#f0f9ff",
                  border: `1px solid ${partPaidOverview.isFullyPaid ? "#bbf7d0" : "#bae6fd"}`,
                  borderRadius: "6px",
                  padding: "10px 12px",
                  marginBottom: "14px",
                  lineHeight: "1.4",
                  display: "flex",
                  flexDirection: "column",
                  gap: "6px"
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div style={{ fontWeight: 700, color: partPaidOverview.isFullyPaid ? "#166534" : "#0369a1", display: "flex", alignItems: "center", gap: "6px" }}>
                    <span>
                      {partPaidOverview.isFullyPaid
                        ? `Paid invoice #${slot?.ref || invoiceNo}`
                        : `Part-paid invoice #${slot?.ref || invoiceNo}`}
                    </span>
                    <span
                      style={{
                        fontSize: "var(--pma-text-2xs, 10px)",
                        background: partPaidOverview.isFullyPaid ? "#dcfce7" : "#e0f2fe",
                        color: partPaidOverview.isFullyPaid ? "#15803d" : "#0369a1",
                        padding: "1px 6px",
                        borderRadius: "10px",
                        fontWeight: 600
                      }}
                    >
                      {partPaidOverview.isFullyPaid
                        ? `Paid in full (${partPaidOverview.siblingSlots.length} payments)`
                        : `${partPaidOverview.percentPaid.toFixed(1)}% received`}
                    </span>
                  </div>
                  <div style={{ fontWeight: 600, color: "#0f172a" }}>
                    Total: {fmtMoney2(partPaidOverview.totalAmount)}
                  </div>
                </div>

                {partPaidOverview.isFullyPaid ? (
                  <div
                    style={{
                      background: "#ffffff",
                      padding: "6px 10px",
                      borderRadius: "4px",
                      border: "1px solid #dcfce7",
                      fontSize: "var(--pma-text-xs, 11px)",
                      display: "flex",
                      flexDirection: "column",
                      gap: "4px"
                    }}
                  >
                    <div style={{ color: "#166534", fontWeight: 600, marginBottom: "2px" }}>
                      Settled payment breakdown ({partPaidOverview.siblingSlots.length} tranches):
                    </div>
                    {partPaidOverview.siblingSlots.map((s, idx) => {
                      const amt = parseFloat(stripCurrency(s.amount)) || 0;
                      return (
                        <div key={idx} style={{ display: "flex", justifyContent: "space-between", color: "#334155" }}>
                          <span>
                            ✓ Payment {idx + 1}: <strong>{fmtMoney2(amt)}</strong>
                            {s.daysToPay && (
                              <span style={{ color: "#64748b" }}> · Paid in {s.daysToPay}d</span>
                            )}
                          </span>
                          <span style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b" }}>
                            {isAdmin ? (s.slotNum ? `Slot ${s.slotNum}` : `Row ${s.rowNum}`) : (s.slotNum ? `Entry ${s.slotNum}` : "")}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px", background: "#ffffff", padding: "6px 10px", borderRadius: "4px", border: "1px solid #e0f2fe", fontSize: "var(--pma-text-xs, 11px)" }}>
                    <div>
                      <span style={{ color: "#166534", fontWeight: 600 }}>✓ Received: </span>
                      <strong style={{ color: "#0f172a" }}>
                        {fmtMoney2(partPaidOverview.receivedAmount)}
                      </strong>
                      {partPaidOverview.receivedSlots[0]?.daysToPay && (
                        <span style={{ color: "#64748b" }}> ({partPaidOverview.receivedSlots[0].daysToPay}d to pay)</span>
                      )}
                    </div>
                    <div>
                      <span style={{ color: "#b45309", fontWeight: 600 }}>⏳ Balance: </span>
                      <strong style={{ color: "#0f172a" }}>
                        {fmtMoney2(partPaidOverview.balanceAmount)}
                      </strong>
                      {partPaidOverview.isCurrentBalance ? (
                        <span style={{ color: "#0284c7", fontWeight: 600 }}>{isAdmin ? " (this slot)" : " (this entry)"}</span>
                      ) : (
                        <span style={{ color: "#64748b" }}>{isAdmin ? " (other slot)" : " (other entry)"}</span>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
            {fixedRetainerPeriodRevCtx && !auth.user?.isReadOnly && (
              <div style={{
                fontSize: "var(--pma-text-sm, 12px)",
                color: "#1e3a8a",
                background: "#eff6ff",
                border: "1px solid #bfdbfe",
                borderRadius: "6px",
                padding: "9px 12px",
                marginBottom: "14px",
                display: "flex",
                flexDirection: "column",
                gap: "6px",
              }}>
                <div style={{ fontWeight: "600", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                  Period retainer fee ({fixedRetainerPeriodRevCtx.periodLabel})
                </div>
                <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center" }}>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      setPeriodRevInput(String(stripCurrency(slot.amount) || "0"));
                      setShowPeriodRevEditor((v) => !v);
                    }}
                    style={{ padding: "4px 10px", borderRadius: "5px", border: "1px solid #93c5fd", background: "#ffffff", color: "#1d4ed8", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", cursor: "pointer" }}
                  >
                    Override {fixedRetainerPeriodRevCtx.periodLabel} fee…
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => doUpdatePeriodRevenue({ newAmount: 0 })}
                    style={{ padding: "4px 10px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", cursor: "pointer" }}
                  >
                    Pause ({fmtMoney2(0)})
                  </button>
                  {fixedRetainerPeriodRevCtx.isOverridden && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => doUpdatePeriodRevenue({ resetToBase: true })}
                      style={{ padding: "4px 10px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", cursor: "pointer" }}
                    >
                      Reset to monthly default
                    </button>
                  )}
                </div>
                {showPeriodRevEditor && (
                  <div style={{ display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap", marginTop: "2px" }}>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={periodRevInput}
                      onChange={(e) => setPeriodRevInput(e.target.value)}
                      style={{ ...inputStyle, width: "130px", padding: "5px 8px", fontSize: "var(--pma-text-sm, 12.5px)" }}
                    />
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => doUpdatePeriodRevenue({ newAmount: periodRevInput })}
                      style={{ padding: "5px 10px", borderRadius: "5px", border: "none", background: "#0066cc", color: "#ffffff", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", cursor: "pointer" }}
                    >
                      Apply
                    </button>
                  </div>
                )}
              </div>
            )}
            {isAutoLocked && (
              <div style={{
                fontSize: "var(--pma-text-sm, 12px)",
                color: "#4338ca",
                background: "#f5f3ff",
                border: "1px solid #ddd6fe",
                borderRadius: "6px",
                padding: "8px 12px",
                marginBottom: "14px",
                display: "flex",
                alignItems: "center",
                gap: "8px",
                lineHeight: "1.4"
              }}>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#6366f1" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                  <circle cx="12" cy="12" r="10" />
                  <line x1="12" y1="16" x2="12" y2="12" />
                  <line x1="12" y1="8" x2="12.01" y2="8" />
                </svg>
                <span>This is an automatic placeholder invoice, and the details are locked. To enable editing, click the &quot;Placeholder - auto&quot; button to convert it to a manual placeholder.</span>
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
                <span>This invoice is synced from accounting software. The invoice number, amount, and sent date are locked here to prevent sync conflicts{isPaid ? (isConfirmedTab ? ", and days to pay is locked because the invoice is paid (recharged expenses remain editable)." : ", and days to pay is locked because the invoice is paid.") : (isConfirmedTab ? ", while days to pay and recharged expenses remain editable." : ", but days to pay remains editable.")}</span>
              </div>
            )}
            <div style={{ display: "grid", gap: "12px" }}>
              <div>
                {isPlaceholder ? (
                  <div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "4px" }}>
                      <label style={{ ...labelStyle, marginBottom: 0 }}>Invoice reference</label>
                      <PlaceholderPill
                        isAuto={isAuto}
                        onToggle={(targetAuto) => {
                          if (targetAuto) {
                            setInvoiceNo(generatePlaceholderInvoiceRef(sentDate));
                          } else {
                            setInvoiceNo("");
                          }
                        }}
                      />
                    </div>
                    {!isAuto ? (
                      <input
                        style={inputStyle}
                        value={invoiceNo}
                        onChange={e => setInvoiceNo(e.target.value)}
                        placeholder="e.g. INV-1001 (leave blank for manual placeholder)"
                      />
                    ) : (
                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", background: "#f8fafc", padding: "7px 10px", borderRadius: "5px", border: "1px solid #e2e8f0" }}>
                        Reference: <code style={{ color: "#7c3aed" }}>{invoiceNo || slot?.ref || "Automatic"}</code>
                      </div>
                    )}
                  </div>
                ) : (
                  <div>
                    <label style={labelStyle}>Invoice number</label>
                    <input
                      style={{
                        ...inputStyle,
                        ...(isLocked ? { background: "#f8fafc", color: "#64748b", cursor: "not-allowed", borderColor: "#e2e8f0" } : {})
                      }}
                      value={invoiceNo}
                      onChange={e => setInvoiceNo(e.target.value)}
                      disabled={isLocked}
                      title={isLocked ? "Synced from accounting software. To modify invoice number, amount, or sent date, update directly in your accounting software." : undefined}
                    />
                  </div>
                )}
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
                  <label style={labelStyle}>Days to pay</label>
                  <input
                    style={{
                      ...inputStyle,
                      ...(isPaid || isAutoLocked ? { background: "#f8fafc", color: "#64748b", cursor: "not-allowed", borderColor: "#e2e8f0" } : {})
                    }}
                    type="number"
                    value={daysToPay}
                    onChange={e => {
                      const val = e.target.value;
                      setDaysToPay(val);
                    }}
                    disabled={isPaid || isAutoLocked}
                    title={isAutoLocked ? "Automatic placeholder. Convert to manual placeholder to edit." : (isPaid ? "Days to pay is determined once an invoice is marked as paid." : undefined)}
                  />
                  {!(isPaid || isAutoLocked) && (
                    <div style={{ marginTop: "6px", display: "flex", flexDirection: "column", gap: "4px" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                        <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", fontWeight: 600 }}>
                          Expected payment date
                        </label>
                        <input
                          type="date"
                          value={overridePaymentDate}
                          min={normalizePaymentDateYmd(sentDate) || undefined}
                          onChange={(e) => {
                            const val = e.target.value;
                            setOverridePaymentDate(val);
                            setResetPaymentOverride(false);
                            const sendYmd = normalizePaymentDateYmd(sentDate);
                            if (sendYmd && val) {
                              const diff = diffDaysYmd(sendYmd, val);
                              if (diff !== null && diff >= 0) setDaysToPay(String(diff));
                            }
                          }}
                          style={{
                            padding: "3px 6px",
                            borderRadius: "5px",
                            border: "1px solid #cbd5e1",
                            fontSize: "var(--pma-text-sm, 12px)",
                            background: "#ffffff",
                          }}
                        />
                        {(overridePaymentDate || initialInvRef.current.overridePaymentDate) && (
                          <button
                            type="button"
                            onClick={() => {
                              setOverridePaymentDate("");
                              setOverrideNote("");
                              setResetPaymentOverride(true);
                            }}
                            style={{
                              background: "#ffffff",
                              border: "1px solid #cbd5e1",
                              borderRadius: "4px",
                              padding: "2px 6px",
                              fontSize: "var(--pma-text-2xs, 10.5px)",
                              fontWeight: 600,
                              color: "#475569",
                              cursor: "pointer",
                            }}
                          >
                            Reset to automatic
                          </button>
                        )}
                      </div>
                      {overridePaymentDate && !resetPaymentOverride && (
                        <input
                          type="text"
                          maxLength={240}
                          placeholder="Payment date note (optional)"
                          value={overrideNote}
                          onChange={(e) => {
                            setOverrideNote(e.target.value);
                            setResetPaymentOverride(false);
                          }}
                          style={{
                            padding: "4px 7px",
                            borderRadius: "5px",
                            border: "1px solid #cbd5e1",
                            fontSize: "var(--pma-text-sm, 11.5px)",
                            background: "#ffffff",
                            width: "100%",
                            boxSizing: "border-box",
                          }}
                        />
                      )}
                      {resetPaymentOverride && (
                        <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b" }}>
                          Custom date will be cleared on save.
                        </div>
                      )}
                    </div>
                  )}
                  {calculatePaymentDate(sentDate, daysToPay) && !overridePaymentDate && (
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "4px" }}>
                      Expected payment date: <strong style={{ color: "#0f172a", fontWeight: "600" }}>{calculatePaymentDate(sentDate, daysToPay)}</strong>
                    </div>
                  )}
                  {customerPayStat && customerPayStat.sampleCount >= 2 && (
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "3px", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                      <span>
                        Typical payment: {customerPayStat.medianDaysToPay} days (75th pct {customerPayStat.p75DaysToPay}d · {customerPayStat.sampleCount} paid invoices)
                      </span>
                      {!(isPaid || isAutoLocked) && String(daysToPay) !== String(customerPayStat.medianDaysToPay) && (
                        <button
                          type="button"
                          onClick={() => setDaysToPay(String(customerPayStat.medianDaysToPay))}
                          style={{
                            background: "#f1f5f9",
                            border: "1px solid #cbd5e1",
                            borderRadius: "4px",
                            padding: "1px 6px",
                            fontSize: "var(--pma-text-2xs, 10.5px)",
                            fontWeight: 600,
                            color: "#0047AB",
                            cursor: "pointer",
                          }}
                        >
                          Use {customerPayStat.medianDaysToPay}d
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
              <div>
                <label style={labelStyle}>Sent date</label>
                <DateInput
                  style={{
                    ...inputStyle,
                    ...(isFieldLocked ? { background: "#f8fafc", color: "#64748b", cursor: "not-allowed", borderColor: "#e2e8f0" } : {})
                  }}
                  value={sentDate}
                  onChange={e => setSentDate(e.target.value)}
                  disabled={isFieldLocked}
                  title={fieldLockTitle}
                />
              </div>
              <div>
                <label style={labelStyle}>Status</label>
                {isFieldLocked ? (
                  <div style={{
                    padding: "7px 10px",
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    borderRadius: "6px",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: "600",
                    color: "#334155",
                    display: "inline-block"
                  }} title={fieldLockTitle}>
                    {status || ""}
                  </div>
                ) : (
                  <select
                    style={inputStyle}
                    value={canonicalizeInvoiceStatus(status)}
                    onChange={(e) => setStatus(e.target.value)}
                  >
                    <option value=""></option>
                    {INVOICE_STATUS_OPTIONS.map((st) => (
                      <option key={st} value={st}>{st}</option>
                    ))}
                    {status && !INVOICE_STATUS_OPTIONS.includes(canonicalizeInvoiceStatus(status)) && (
                      <option value={status}>{status}</option>
                    )}
                  </select>
                )}
              </div>
            </div>

            {isConfirmedTab && (
              <div style={{ marginTop: "14px", padding: "12px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "8px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "8px", flexWrap: "wrap" }}>
                  <label style={{ ...labelStyle, marginBottom: 0, color: "#0f172a" }}>
                    Of which recharged (excl. VAT)
                  </label>
                  <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                    Job recharged expenses: {fmtMoney2(jobRecharged)} · Other invoices: {fmtMoney2(otherSlotsStats.otherNonAutoRechgd)}
                  </span>
                </div>
                <input
                  type="number"
                  step="0.01"
                  value={ofWhichRechgd}
                  onChange={(e) => setOfWhichRechgd(e.target.value)}
                  disabled={saving}
                  placeholder="0.00"
                  style={inputStyle}
                />
                {Math.abs(parseFloat(ofWhichRechgd) || 0) > 0.004 && (
                  <div style={{ marginTop: "10px" }}>
                    <InvoiceCostMonthControl
                      value={costMonth}
                      onChange={setCostMonth}
                      totalAmount={Math.abs(parseFloat(ofWhichRechgd) || 0)}
                      invoiceSentDate={sentDate}
                      jobStartDate={job?.rows?.[0]?.startDate || ""}
                      currencySymbol={currencySymbol}
                      disabled={saving}
                      compact={true}
                    />
                  </div>
                )}
              </div>
            )}

            {confirmingDelete ? (
              <div style={{ marginTop: "18px", padding: "14px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px" }}>
                <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#0f172a", marginBottom: "4px" }}>
                  Delete invoice from this job?
                </div>
                <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginBottom: "12px", lineHeight: "1.4" }}>
                  Would you prefer to move this invoice to another job or create a new job for it instead?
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
                  <button
                    type="button"
                    onClick={() => { setConfirmingDelete(false); setMovingInvoice(true); }}
                    disabled={saving}
                    style={{ padding: "7px 12px", background: "#ffffff", border: "1px solid #bfdbfe", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-sm, 12.5px)", color: "#1d4ed8", fontWeight: "500" }}
                  >
                    Move to a different job
                  </button>
                  <button
                    type="button"
                    onClick={() => { setConfirmingDelete(false); setShowNewJobModal(true); }}
                    disabled={saving}
                    style={{ padding: "7px 12px", background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-sm, 12.5px)", color: "#0f172a", fontWeight: "500" }}
                  >
                    Create new job
                  </button>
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
                <div style={{ display: "flex", gap: "8px" }}>
                  <button
                    type="button"
                    onClick={() => setConfirmingDelete(true)}
                    disabled={saving}
                    style={{ padding: "8px 14px", background: "#fff", color: "#dc2626", border: "1px solid #fecaca", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600" }}
                  >
                    Delete invoice
                  </button>
                  <button
                    type="button"
                    onClick={() => setMovingInvoice(true)}
                    disabled={saving}
                    style={{ padding: "8px 14px", background: "#ffffff", color: "#2563eb", border: "1px solid #bfdbfe", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600" }}
                  >
                    Move to a different job
                  </button>
                </div>
                <div style={{ display: "flex", gap: "8px" }}>
                  <button onClick={close} disabled={saving}
                    style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)" }}>Cancel</button>
                  <button onClick={handleSaveClick} disabled={saving}
                    style={{ padding: "8px 22px", background: saving ? "#4caf50" : "#0066cc", color: "#fff", border: "none", borderRadius: "6px", cursor: saving ? "default" : "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", opacity: saving ? 0.8 : 1, display: "inline-flex", alignItems: "center", gap: "6px" }}>
                    {saving ? <><Spinner size={12} color="#fff" /> Saving...</> : "Save changes"}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
        </div>
      </div>

      {showNewJobModal && (
        <InvoicesNewJobModal
          newJobData={{
            inv: {
              invoiceNo: slot.ref || invoiceNo,
              client: jobClient || invoicesClient?.clientName,
              job: jobName || "",
              amount: parseFloat(amount) || 0,
              sentDate: sentDate,
              daysToPay: daysToPay,
              status: status,
              dueDate: slot.dueDate || "",
            }
          }}
          invoicesClient={invoicesClient}
          onClose={() => setShowNewJobModal(false)}
          onMarkPullPending={onMarkPullPending}
          onSuccess={async () => {
            skipUnassignOnDeleteRef.current = true;
            const ok = await doDelete();
            if (ok) setShowNewJobModal(false);
          }}
        />
      )}
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}