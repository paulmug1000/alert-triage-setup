import React, { useState, useEffect, useLayoutEffect, useMemo, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../utils/searchHelpers";
import { useModalEscape } from "../../hooks/useModalEscape";
import Spinner from "../Spinner";
import DateInput from "../DateInput";
import DeferredSearchInput from "../DeferredSearchInput";
import { toast } from "../../utils/toastManager";
import PlaceholderPill, { generatePlaceholderInvoiceRef, isAutoPlaceholder } from "../PlaceholderPill";
import PlaceholderChoiceModal from "../PlaceholderChoiceModal";
import InvoicesNewJobModal from "../InvoicesNewJobModal";
import PulseNoteTrigger from "./PulseNoteTrigger";
import PaymentTranchesSection from "./PaymentTranchesSection";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { PushedDateText } from "../PushedDateIndicator";
import { formatClientNameDisplay, normalizeEditableClientName } from "../../utils/noClientNameHelpers";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { formatMoney as formatDeepMoney, parseMoney } from "../../services/deepDiveHelper";
import {
  getStatusPill,
  toSheetDateFormat,
  toInputDateFormat,
  sanitizeSpreadsheetTerms,
  isPlaceholderInvoice,
  canonicalizeInvoiceStatus,
  getRetainerRowMonthLabel,
  parseLocaleNumberInput,
} from "../../utils/helpers";
import {
  isConfirmedFixedRetainerJob,
  isConfirmedVariableRetainerMonthJob,
  resolveFixedRetainerPlacementPeriod,
} from "../../utils/retainerPlacementPromptHelpers";
import {
  normalizeInvRefKey,
  addDaysToYmd,
  diffDaysBetweenYmd,
  formatInvoiceDateDdMmmYy,
  parseInvoiceDateToYmd,
} from "../../utils/portalInvoicesHelpers";
import { computeReplacedBlankForecastDeduction } from "../../utils/jobItemsHelpers";
import {
  formatPaymentDateSourceLongLabel,
  formatPaymentDateSourceShortLabel,
} from "../../utils/invoicePaymentDateEngine";
import {
  scoreOptionAJobCandidate,
  getPotentialMatchBadgeThreshold,
} from "../../utils/invoiceJobMatchScoring";
import {
  buildInvoiceNoteKey,
  buildInvoiceNoteLabel,
  buildJobNoteKey,
  normalizeAmountFingerprint,
  normalizeDateFingerprint,
} from "../../utils/pulseNotesKeys";
import { useCustomerPaymentStatsHint } from "../../utils/useCustomerPaymentStatsHint";

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function getCurrencySymbolFromCode(code, fallbackSym = "£") {
  const c = String(code || "").trim().toUpperCase();
  if (c === "GBP") return "£";
  if (c === "USD") return "$";
  if (c === "EUR") return "€";
  if (c === "AUD") return "A$";
  if (c === "CAD") return "C$";
  return fallbackSym || "£";
}

function fmtCurrency(amount, symbol = "£", thousandsSep = ",") {
  const n = Number(amount);
  if (!Number.isFinite(n)) return "—";
  return formatDeepMoney(n, 2, symbol, thousandsSep);
}

function resolveJobInvoicedExclDrafts(job, thousandsSep = ",") {
  if (!job || !Array.isArray(job.invoices)) return 0;
  let total = 0;
  for (const inv of job.invoices) {
    if (!inv) continue;
    const ref = String(inv.ref || "").trim();
    const st = String(inv.status || "").trim().toLowerCase();
    if (ref && !isPlaceholderInvoice(ref, st) && st !== "draft") {
      total += parseMoney(inv.amount, thousandsSep) || 0;
    }
  }
  return ROUND2(total);
}

export default function PortalInvoiceDetailModal({
  isOpen,
  invoice,
  allInvoicesById,
  jobsById,
  clientId,
  clientName,
  currencySymbol = "£",
  thousandsSeparator = ",",
  hasAccountingIntegration = false,
  expectedPaymentDateMode = "predicted",
  isReadOnly = false,
  canAssign = false,
  isSysAdmin = false,
  hasCash = true,
  onClose,
  onSelectInvoice,
  onViewInJobs,
  viewInJobsLabel = "View in jobs →",
  onMutated,
  zIndex = 10050,
}) {
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const { openNotes, getEntitySummary } = usePulseNotes();
  const effectiveCanAssign = Boolean(!isReadOnly && canAssign);

  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [acctDetail, setAcctDetail] = useState(null);

  // Action sub-views: null | "assign" | "move"
  const [pickerMode, setPickerMode] = useState(null);
  const [pickerSourceJob, setPickerSourceJob] = useState(null);
  const [pickerSearch, setPickerSearch] = useState("");
  const [overrunPrompt, setOverrunPrompt] = useState(null);
  const [placeholderChoicePrompt, setPlaceholderChoicePrompt] = useState(null);
  const [removeConfirmJob, setRemoveConfirmJob] = useState(null);
  const [showNewJobModal, setShowNewJobModal] = useState(false);
  const [ignoreConfirmOpen, setIgnoreConfirmOpen] = useState(false);
  const [ignoreReasonInput, setIgnoreReasonInput] = useState("");

  // Inline edit state for attached invoice slots & focused Days to pay editor
  const [isEditingDaysToPay, setIsEditingDaysToPay] = useState(false);
  const [isEditingSlot, setIsEditingSlot] = useState(false);
  const [editingPeriodRevJobId, setEditingPeriodRevJobId] = useState(null);
  const [periodRevInput, setPeriodRevInput] = useState("");
  const [editJobId, setEditJobId] = useState("");
  const [editDays, setEditDays] = useState("30");
  const [editTimingMode, setEditTimingMode] = useState("custom"); // "predicted" | "terms" | "custom"
  const [editOverrideDate, setEditOverrideDate] = useState("");
  const [editOverrideNote, setEditOverrideNote] = useState("");
  const [editSendDate, setEditSendDate] = useState("");
  const [editAmount, setEditAmount] = useState("");
  const [editRef, setEditRef] = useState("");
  const [editStatus, setEditStatus] = useState("");

  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionSuccess, setActionSuccess] = useState("");
  const [expandInnerListForOuterScroll, setExpandInnerListForOuterScroll] = useState(false);
  const editDaysBaselineRef = useRef("");
  const editSlotBaselineRef = useRef("");
  const modalBodyRef = useRef(null);
  const userScrolledJobListRef = useRef(false);
  const jobInvoicesScrollRefs = useRef(new Map());
  const activeInvoiceRowRefs = useRef(new Map());
  const { stat: customerPayStat } = useCustomerPaymentStatsHint({
    enabled: Boolean(isOpen && hasCash && (clientId || clientName)),
    clientId: clientId || "",
    clientName: clientName || "",
    customerName: invoice?.client || "",
  });

  const resetTransientStates = useCallback(() => {
    setPickerMode(null);
    setPickerSourceJob(null);
    setPickerSearch("");
    setOverrunPrompt(null);
    setPlaceholderChoicePrompt(null);
    setRemoveConfirmJob(null);
    setShowNewJobModal(false);
    setIgnoreConfirmOpen(false);
    setIgnoreReasonInput("");
    setIsEditingDaysToPay(false);
    setIsEditingSlot(false);
    setEditingPeriodRevJobId(null);
    setPeriodRevInput("");
    setExpandInnerListForOuterScroll(false);
    userScrolledJobListRef.current = false;
    setActionError("");
    setActionSuccess("");
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    resetTransientStates();
  }, [isOpen, invoice?.id, resetTransientStates]);

  const canFlexFitDesktop = Boolean(
    !mobileViewport &&
    !expandInnerListForOuterScroll &&
    invoice?.attachedJobs?.length === 1 &&
    !pickerMode &&
    !isEditingDaysToPay &&
    !isEditingSlot &&
    !editingPeriodRevJobId &&
    !removeConfirmJob
  );

  useLayoutEffect(() => {
    if (!isOpen || !invoice?.id) return undefined;
    const alignActiveInvoice = () => {
      for (const [jobId, containerEl] of jobInvoicesScrollRefs.current.entries()) {
        const activeRowEl = activeInvoiceRowRefs.current.get(jobId);
        if (!containerEl || !activeRowEl) continue;
        if (containerEl.scrollHeight <= containerEl.clientHeight + 1) continue;
        const theadEl = containerEl.querySelector("thead");
        const theadHeight = theadEl ? theadEl.getBoundingClientRect().height : 0;
        const delta = activeRowEl.getBoundingClientRect().top - containerEl.getBoundingClientRect().top;
        containerEl.scrollTop = Math.max(0, Math.round(containerEl.scrollTop + delta - theadHeight - 8));
      }
      if (
        canFlexFitDesktop &&
        modalBodyRef.current &&
        modalBodyRef.current.scrollHeight > modalBodyRef.current.clientHeight + 4
      ) {
        setExpandInnerListForOuterScroll(true);
      }
    };
    alignActiveInvoice();
    if (typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(() => {
      if (!userScrolledJobListRef.current) {
        alignActiveInvoice();
      } else if (
        canFlexFitDesktop &&
        modalBodyRef.current &&
        modalBodyRef.current.scrollHeight > modalBodyRef.current.clientHeight + 4
      ) {
        setExpandInnerListForOuterScroll(true);
      }
    });
    if (modalBodyRef.current) ro.observe(modalBodyRef.current);
    for (const containerEl of jobInvoicesScrollRefs.current.values()) {
      if (containerEl) ro.observe(containerEl);
    }
    return () => ro.disconnect();
  }, [isOpen, invoice?.id, canFlexFitDesktop]);

  const isDaysDirty = Boolean(
    isEditingDaysToPay &&
      JSON.stringify({ editTimingMode, editOverrideDate, editOverrideNote, editDays }) !== editDaysBaselineRef.current
  );
  const isSlotDirty = Boolean(
    isEditingSlot &&
      JSON.stringify({
        editJobId,
        editDays,
        editSendDate,
        editAmount,
        editRef,
        editStatus,
      }) !== editSlotBaselineRef.current
  );

  useModalEscape(Boolean(isOpen && invoice), () => onClose?.(), {
    isSaving: Boolean(actionBusy),
    hasUnsavedChanges: isDaysDirty || isSlotDirty,
    onBeforeEscape: () => {
      if (overrunPrompt) {
        setOverrunPrompt(null);
        return true;
      }
      if (pickerMode) {
        setPickerMode(null);
        setOverrunPrompt(null);
        return true;
      }
      if (removeConfirmJob) {
        setRemoveConfirmJob(null);
        return true;
      }
      if (ignoreConfirmOpen) {
        setIgnoreConfirmOpen(false);
        return true;
      }
      if (editingPeriodRevJobId) {
        setEditingPeriodRevJobId(null);
        return true;
      }
      if (isEditingDaysToPay && !isDaysDirty) {
        setIsEditingDaysToPay(false);
        return true;
      }
      if (isEditingSlot && !isSlotDirty) {
        setIsEditingSlot(false);
        return true;
      }
      return false;
    },
  });

  // Load line-by-line accounting breakdown when opening a real invoice
  useEffect(() => {
    if (!isOpen || !invoice || invoice.isPlaceholder || (!invoice.invoiceNo && !invoice.accountingInvoiceId && !invoice.primaryInvoiceUuid)) {
      setDetailLoading(false);
      setDetailError("");
      setAcctDetail(null);
      return undefined;
    }

    let active = true;
    setDetailLoading(true);
    setDetailError("");

    fetch("/api/portal/invoice-details", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        clientId,
        clientName,
        invoiceNo: invoice.invoiceNo || "",
        invoiceUuid: invoice.primaryInvoiceUuid || "",
        accountingInvoiceId: invoice.accountingInvoiceId || "",
      }),
    })
      .then((res) => res.json())
      .then((resData) => {
        if (!active) return;
        if (resData?.success) {
          setAcctDetail(resData.detail || null);
        } else {
          setAcctDetail(null);
          setDetailError(sanitizeSpreadsheetTerms(resData?.error || "Unable to load line breakdown."));
        }
      })
      .catch((err) => {
        if (!active) return;
        setAcctDetail(null);
        setDetailError(sanitizeSpreadsheetTerms(err?.message || "Unable to load line breakdown."));
      })
      .finally(() => {
        if (active) setDetailLoading(false);
      });

    return () => {
      active = false;
    };
  }, [isOpen, invoice, clientId, clientName]);

  const candidateConfirmedJobs = useMemo(() => {
    const allJobs = Object.values(jobsById || {});
    const parsedSearch = compileSearchQuery(pickerSearch);
    const excludeJobIds = new Set(
      (invoice?.attachedJobs || []).map((aj) => aj.jobId)
    );
    return allJobs
      .filter((j) => {
        if (!j || j.type !== "Confirmed") return false;
        if (pickerMode === "move" && excludeJobIds.has(j.id)) return false;
        if (parsedSearch.isEmpty) return true;
        return matchesCompiledSearchQuery([j.client, j.jobName, j.projectCode], parsedSearch);
      })
      .map((j) => ({
        job: j,
        score: scoreOptionAJobCandidate("invoice", invoice, j, { thousandsSeparator }),
        invoicedSoFar: resolveJobInvoicedExclDrafts(j, thousandsSeparator),
        billable: ROUND2((parseMoney(j.revenue, thousandsSeparator) || 0) + (parseMoney(j.rechargedExpenses, thousandsSeparator) || 0)),
      }))
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return String(a.job.jobName || "").localeCompare(String(b.job.jobName || ""));
      });
  }, [jobsById, pickerSearch, invoice, pickerMode, thousandsSeparator]);

  const candidateBadgeThreshold = useMemo(
    () => getPotentialMatchBadgeThreshold(candidateConfirmedJobs[0]?.score || 0),
    [candidateConfirmedJobs]
  );

  const startEditingAttachedJob = useCallback((attJob) => {
    if (!attJob || isReadOnly) return;
    const balanceSlot = attJob.slots?.find((s) => String(s.status || "").toLowerCase().includes("balance"));
    const primarySlot = balanceSlot || attJob.slots?.[0];
    if (!primarySlot) return;

    const nextJobId = attJob.jobId;
    const nextDays = String(primarySlot.days ?? invoice?.termsDays ?? 30);
    const nextSendDate = toInputDateFormat(primarySlot.sendDate || invoice?.sendDate || "");
    const nextAmount = String(primarySlot.amount ?? invoice?.netAmount ?? "");
    const nextRef = String(primarySlot.ref || "");
    const nextStatus = canonicalizeInvoiceStatus(primarySlot.status || "") || "";

    setEditJobId(nextJobId);
    setEditDays(nextDays);
    setEditSendDate(nextSendDate);
    setEditAmount(nextAmount);
    setEditRef(nextRef);
    setEditStatus(nextStatus);
    editSlotBaselineRef.current = JSON.stringify({
      editJobId: nextJobId,
      editDays: nextDays,
      editSendDate: nextSendDate,
      editAmount: nextAmount,
      editRef: nextRef,
      editStatus: nextStatus,
    });
    setIsEditingDaysToPay(false);
    setIsEditingSlot(true);
    setActionError("");
    setActionSuccess("");
  }, [isReadOnly, invoice]);

  const handleStartEditDaysToPay = useCallback(() => {
    if (!invoice || isReadOnly) return;
    const sendYmd = parseInvoiceDateToYmd(invoice.sendDate);
    const hasPred = Boolean(invoice.predictedPaymentDate && Number(invoice.customerPaymentSampleCount || 0) >= 3);
    const nextMode = invoice.hasActiveOverride
      ? "custom"
      : invoice.paymentDateSource === "predicted" && hasPred
        ? "predicted"
        : invoice.paymentDateSource === "terms"
          ? "terms"
          : "custom";
    const initialDate =
      invoice.overridePaymentDate ||
      invoice.paymentDate ||
      invoice.predictedPaymentDate ||
      invoice.termsDueDate ||
      invoice.accountingDueDate ||
      "";
    const nextDate = parseInvoiceDateToYmd(initialDate);
    const nextDays = String(
      sendYmd && nextDate
        ? Math.max(0, diffDaysBetweenYmd(sendYmd, nextDate) ?? invoice.daysToPay ?? 30)
        : (invoice.termsDaysToPay ?? invoice.daysToPay ?? 30)
    );
    const nextNote = String(invoice.overrideNote || "");
    setEditTimingMode(nextMode);
    setEditOverrideDate(nextDate);
    setEditOverrideNote(nextNote);
    setEditDays(nextDays);
    editDaysBaselineRef.current = JSON.stringify({
      editTimingMode: nextMode,
      editOverrideDate: nextDate,
      editOverrideNote: nextNote,
      editDays: nextDays,
    });
    setIsEditingSlot(false);
    setIsEditingDaysToPay(true);
    setActionError("");
    setActionSuccess("");
  }, [isReadOnly, invoice]);

  const handleSaveDaysToPay = async ({ forceReset = false } = {}) => {
    if (!invoice) return;
    const hasPred = Boolean(invoice.predictedPaymentDate && Number(invoice.customerPaymentSampleCount || 0) >= 3);
    const defaultAutoMode = expectedPaymentDateMode !== "terms" && hasPred ? "predicted" : "terms";
    const sendYmd = parseInvoiceDateToYmd(invoice.sendDate);

    // Selecting the client's default basis resets any custom override back to automatic mode
    let apiMode = "override";
    let targetDateYmd = "";
    let targetNote = "";

    if (forceReset || editTimingMode === defaultAutoMode) {
      apiMode = "reset";
    } else if (editTimingMode === "predicted" && hasPred) {
      targetDateYmd = parseInvoiceDateToYmd(invoice.predictedPaymentDate);
      targetNote = "";
    } else if (editTimingMode === "terms") {
      targetDateYmd = parseInvoiceDateToYmd(invoice.termsDueDate || invoice.accountingDueDate);
      targetNote = "";
    } else {
      targetDateYmd = parseInvoiceDateToYmd(editOverrideDate);
      if (!targetDateYmd && sendYmd) {
        const parsedDays = parseInt(String(editDays).trim(), 10);
        if (Number.isFinite(parsedDays) && parsedDays >= 0 && parsedDays <= 3650) {
          targetDateYmd = addDaysToYmd(sendYmd, parsedDays);
        }
      }
      targetNote = String(editOverrideNote || "").trim().slice(0, 240);
    }

    if (apiMode === "override" && !targetDateYmd) {
      setActionError("Please select a valid expected payment date.");
      return;
    }

    setActionBusy(true);
    setActionError("");
    try {
      const res = await fetch("/api/portal/invoice-payment-date", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          accountingInvoiceId: invoice.accountingInvoiceId || null,
          invoiceUuid: invoice.primaryInvoiceUuid || invoice.attachedJobs?.[0]?.slots?.[0]?.invoiceUuid || null,
          invoiceNo: invoice.invoiceNo || invoice.rawAccountingInvoiceNo || "",
          mode: apiMode,
          ...(apiMode === "override" ? { overridePaymentDate: targetDateYmd, overrideNote: targetNote } : {}),
        }),
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData?.success) {
        throw new Error(resData?.error || "Failed to update expected payment date.");
      }
      setIsEditingDaysToPay(false);
      setActionSuccess(
        apiMode === "reset"
          ? "Expected payment date reset to automatic."
          : "Expected payment date updated."
      );
      await onMutated?.();
    } catch (err) {
      setActionError(sanitizeSpreadsheetTerms(err?.message || "Failed to update expected payment date."));
    } finally {
      setActionBusy(false);
    }
  };

  const handleSavePeriodRevenue = async (attJob, { newAmount = undefined, resetToBase = false } = {}) => {
    const prs = attJob?.matchedPeriodRevenueSummary;
    if (!attJob || !prs || isReadOnly) return;

    let parsedAmount = 0;
    if (!resetToBase) {
      const cleaned = parseLocaleNumberInput(newAmount, thousandsSeparator);
      if (!Number.isFinite(cleaned) || cleaned < 0) {
        setActionError("Please enter a valid non-negative retainer fee.");
        return;
      }
      parsedAmount = ROUND2(cleaned);
    }

    setActionBusy(true);
    setActionError("");
    try {
      const res = await fetch("/api/portal/save-job", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_fixed_retainer_period_revenue",
          clientId,
          clientName,
          jobUuid: attJob.jobUuid || null,
          retainerSeriesId: attJob.retainerSeriesId || null,
          retainerPeriodId: prs.retainerPeriodId || null,
          periodIndex: prs.periodIndex,
          rowOffset: prs.rowOffset,
          periodYm: prs.periodYm || "",
          ...(resetToBase ? { resetToBase: true } : { newPeriodRevenue: parsedAmount }),
        }),
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData?.success) {
        throw new Error(resData?.error || "Failed to update period retainer fee.");
      }
      setEditingPeriodRevJobId(null);
      setActionSuccess(
        resetToBase
          ? `Reset ${prs.periodLabel} retainer fee to ${fmtCurrency(prs.basePeriodRevenue, currencySymbol, thousandsSeparator)}.`
          : `Updated ${prs.periodLabel} retainer fee to ${fmtCurrency(parsedAmount, currencySymbol, thousandsSeparator)}.`
      );
      await onMutated?.();
    } catch (err) {
      setActionError(sanitizeSpreadsheetTerms(err?.message || "Failed to update period retainer fee."));
    } finally {
      setActionBusy(false);
    }
  };

  const handleSaveSlotEdits = async (attJob) => {
    const rawJob = jobsById?.[attJob.jobId];
    if (!rawJob) {
      setActionError("Unable to locate the attached job to save changes.");
      return;
    }

    const isAccountingLocked = Boolean(
      hasAccountingIntegration && !invoice.isPlaceholder && invoice.hasAccountingMatch
    );
    const balanceSlot = attJob.slots?.find((s) => String(s.status || "").toLowerCase().includes("balance"));
    const targetSlot = balanceSlot || attJob.slots?.[0];
    if (!targetSlot) return;

    const updatedInvoices = (rawJob.invoices || []).map((slot, idx) => {
      if (idx !== targetSlot.slotIndex) return slot;
      if (isAccountingLocked) {
        return {
          ...slot,
          days: String(editDays).trim() || "30",
        };
      }
      return {
        ...slot,
        days: String(editDays).trim() || "30",
        sendDate: editSendDate ? toSheetDateFormat(editSendDate) : "",
        amount: editAmount,
        ref: editRef,
        status: editStatus === "None" ? "" : editStatus,
      };
    });

    setActionBusy(true);
    setActionError("");
    try {
      const res = await fetch("/api/portal/save-job", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          job: {
            ...rawJob,
            invoices: updatedInvoices,
          },
        }),
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData?.success) {
        throw new Error(resData?.error || "Failed to update invoice.");
      }
      setIsEditingSlot(false);
      setActionSuccess("Invoice changes saved.");
      await onMutated?.();
    } catch (err) {
      setActionError(sanitizeSpreadsheetTerms(err?.message || "Failed to update invoice."));
    } finally {
      setActionBusy(false);
    }
  };

  const executeAssignOrMoveToJob = async (
    targetJobObj,
    {
      updateJobRevenue = false,
      newJobRevenue = undefined,
      keepJobRevenue = false,
      retainerFeeMode = "",
      newPeriodRevenue = undefined,
      newRetainerMonthlyFee = undefined,
      retainerPeriodIndex = null,
      retainerRowOffset = null,
      retainerPeriodYm = "",
      retainerPeriodId = null,
      retainerChangeYear = null,
      retainerChangeMonth = null,
      replacePlaceholderSlot = null,
      keepManualPlaceholders = false,
    } = {}
  ) => {
    if (isReadOnly) return;
    if (!targetJobObj || !invoice) return;
    setActionBusy(true);
    setActionError("");
    setOverrunPrompt(null);

    try {
      const targetPayload = {
        jobUuid: targetJobObj.jobUuid || null,
        rowNumber: targetJobObj.rowNumber,
        client: normalizeEditableClientName(targetJobObj.client),
        jobName: targetJobObj.jobName,
        projectCode: targetJobObj.projectCode || "",
      };

      const isAccountingConfirmedAction = Boolean(
        hasAccountingIntegration &&
        !invoice.isPlaceholder &&
        invoice.hasAccountingMatch &&
        (!invoice.isMultiJobSplit ||
          (pickerMode === "assign" && invoice.hasUnallocatedRemainder) ||
          (pickerMode === "move" && pickerSourceJob?.type === "Confirmed" && targetJobObj?.type === "Confirmed")) &&
        invoice.invoiceNo &&
        (pickerMode === "assign" || pickerSourceJob?.type === "Confirmed")
      );

      if (isAccountingConfirmedAction) {
        const cleanKey = normalizeInvRefKey(invoice.invoiceNo);
        const moveItemKey = String(pickerSourceJob?.slots?.[0]?.ref || invoice.invoiceNo || "").trim().toLowerCase();
        const srcRawJobForMove = pickerSourceJob ? jobsById?.[pickerSourceJob.jobId] : null;
        const body =
          pickerMode === "move"
            ? {
                action: "move",
                clientId,
                clientName,
                itemType: "invoice",
                itemKey: moveItemKey,
                ...(pickerSourceJob
                  ? {
                      sourceJob: {
                        jobUuid: srcRawJobForMove?.jobUuid || srcRawJobForMove?.id || null,
                        rowNum: srcRawJobForMove?.rowNumber || null,
                        invoiceUuid: pickerSourceJob?.slots?.[0]?.invoiceUuid || null,
                      },
                    }
                  : {}),
                targetJob: targetPayload,
                ...(replacePlaceholderSlot ? { replacePlaceholderSlot } : {}),
                ...(keepManualPlaceholders ? { keepManualPlaceholders: true } : {}),
                ...(updateJobRevenue && newJobRevenue !== undefined ? { updateJobRevenue: true, newJobRevenue } : {}),
                ...(keepJobRevenue ? { keepJobRevenue: true } : {}),
                ...(retainerFeeMode
                  ? {
                      retainerFeeMode,
                      ...(newPeriodRevenue !== undefined
                        ? {
                            newPeriodRevenue,
                            retainerPeriodIndex,
                            retainerRowOffset,
                            retainerPeriodYm: String(retainerPeriodYm || ""),
                            retainerPeriodId: retainerPeriodId || null,
                          }
                        : {}),
                      ...(newRetainerMonthlyFee !== undefined
                        ? {
                            newRetainerMonthlyFee,
                            retainerPeriodIndex,
                            retainerRowOffset,
                            retainerPeriodYm: String(retainerPeriodYm || ""),
                            retainerPeriodId: retainerPeriodId || null,
                          }
                        : {}),
                    }
                  : {}),
              }
            : {
                action: "batch_assign",
                clientId,
                clientName,
                itemType: "invoice",
                targetJob: targetPayload,
                assignItems: [
                  {
                    key: cleanKey,
                    monthKey: invoice.sendDate ? invoice.sendDate.slice(0, 7) : "",
                  },
                ],
                unassignKeys: [],
                ...(replacePlaceholderSlot ? { replacePlaceholderSlot } : {}),
                ...(keepManualPlaceholders ? { keepManualPlaceholders: true } : {}),
                ...(updateJobRevenue && newJobRevenue !== undefined ? { updateJobRevenue: true, newJobRevenue } : {}),
                ...(keepJobRevenue ? { keepJobRevenue: true } : {}),
                ...(retainerFeeMode
                  ? {
                      retainerFeeMode,
                      ...(newPeriodRevenue !== undefined
                        ? {
                            newPeriodRevenue,
                            retainerPeriodIndex,
                            retainerRowOffset,
                            retainerPeriodYm: String(retainerPeriodYm || ""),
                            retainerPeriodId: retainerPeriodId || null,
                          }
                        : {}),
                      ...(newRetainerMonthlyFee !== undefined
                        ? {
                            newRetainerMonthlyFee,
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
              };

        const res = await fetch("/api/portal/assign-job-items", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const resData = await res.json().catch(() => ({}));
        if (!res.ok || !resData?.success) {
          throw new Error(resData?.error || "Failed to update job assignment.");
        }
      } else {
        // Manual / placeholder / pipeline slot move via save-job
        const srcRawJob = pickerSourceJob ? jobsById?.[pickerSourceJob.jobId] : null;
        const srcSlots = pickerSourceJob?.slots || [];
        const srcSlot = srcSlots[0];
        const newSlot = {
          amount: srcSlot ? srcSlot.amount : invoice.netAmount,
          ofWhichRechgd: srcSlot ? srcSlot.ofWhichRechgd : invoice.rechargedAmount || "",
          costMonth: srcSlot?.costMonth || "",
          ref: srcSlot ? srcSlot.ref : invoice.invoiceNo || "",
          sendDate: srcSlot?.sendDate ? toSheetDateFormat(srcSlot.sendDate) : (invoice.sendDate ? toSheetDateFormat(invoice.sendDate) : ""),
          days: String(srcSlot?.days ?? invoice.termsDays ?? 30),
          status: srcSlot?.status && srcSlot.status !== "None" ? srcSlot.status : (invoice.status !== "None" ? invoice.status : ""),
        };

        const rawExistingInvoices = Array.isArray(targetJobObj.invoices) ? targetJobObj.invoices : [];
        let replacedPlaceholder = false;
        const targetInvoices = replacePlaceholderSlot
          ? rawExistingInvoices.map((inv, idx) => {
              if (replacedPlaceholder || !inv) return inv;
              const repUuid = String(replacePlaceholderSlot.invoiceUuid || "").trim();
              const invUuid = String(inv.invoiceUuid || inv.uuid || "").trim();
              const uuidMatch = Boolean(repUuid && invUuid && repUuid === invUuid);
              const repSlotIdx = replacePlaceholderSlot.slotIndex;
              const slotIdxMatch = repSlotIdx !== null && repSlotIdx !== undefined && Number.isInteger(Number(repSlotIdx)) && idx === Number(repSlotIdx) && !repUuid;
              const repRow = Number(replacePlaceholderSlot.rowNumber || replacePlaceholderSlot.rowNum || 0);
              const repSlot = Number(replacePlaceholderSlot.slotNum || replacePlaceholderSlot.slotNumber || 0);
              const invRow = Number(inv.rowNumber || inv.childRowNum || inv.rowNum || 0);
              const invSlot = Number(inv.slotNum || inv.slotNumber || 0);
              const coordMatch = !repUuid && repRow > 0 && repSlot > 0 && invRow === repRow && invSlot === repSlot;
              const repRef = String(replacePlaceholderSlot.ref || "").trim().toLowerCase();
              const invRef = String(inv.ref || "").trim().toLowerCase();
              const repAmt = parseMoney(replacePlaceholderSlot.amount, thousandsSeparator) || 0;
              const invAmt = parseMoney(inv.amount, thousandsSeparator) || 0;
              const sigMatch = !repUuid && (repSlotIdx === null || repSlotIdx === undefined) && (!repRow || !repSlot) && repRef === invRef && Math.abs(repAmt - invAmt) < 0.01;
              if (uuidMatch || slotIdxMatch || coordMatch || sigMatch) {
                replacedPlaceholder = true;
                return { ...inv, ...newSlot };
              }
              return inv;
            })
          : [...rawExistingInvoices];
        if (!replacedPlaceholder) {
          targetInvoices.push(newSlot);
        }

        const postSlotRechSum = ROUND2(
          targetInvoices.reduce((s, inv) => {
            if (!inv) return s;
            const refStr = String(inv.ref || "").trim().toUpperCase();
            if (refStr.startsWith("PLACE-INV-")) return s;
            const rVal = parseMoney(inv.ofWhichRechgd, thousandsSeparator) || 0;
            return s + (rVal > 0 ? rVal : 0);
          }, 0)
        );
        const curTargetRech = Math.max(0, ROUND2(parseMoney(targetJobObj.rechargedExpenses, thousandsSeparator) || 0));
        const effectiveTargetRech = Math.max(curTargetRech, postSlotRechSum);
        const pureFeeTarget =
          updateJobRevenue && newJobRevenue !== undefined
            ? Math.max(0, ROUND2(Number(newJobRevenue) - effectiveTargetRech))
            : undefined;

        const saveTargetPayload = {
          ...targetJobObj,
          invoices: targetInvoices,
          ...(effectiveTargetRech > curTargetRech + 0.01 ? { rechargedExpenses: String(effectiveTargetRech) } : {}),
          ...(pureFeeTarget !== undefined ? { revenue: String(pureFeeTarget) } : {}),
        };
        const resTarget = await fetch("/api/portal/save-job", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId,
            clientName,
            job: saveTargetPayload,
          }),
        });
        const targetData = await resTarget.json().catch(() => ({}));
        if (!resTarget.ok || !targetData?.success) {
          throw new Error(targetData?.error || "Failed to add invoice to destination job.");
        }

        if (retainerFeeMode === "this_month_only" && newPeriodRevenue !== undefined) {
          const periodRes = await fetch("/api/portal/save-job", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "update_fixed_retainer_period_revenue",
              clientId,
              clientName,
              jobUuid: targetJobObj.jobUuid || null,
              retainerSeriesId: targetJobObj.retainerSeriesId || null,
              retainerPeriodId: retainerPeriodId || null,
              periodIndex: retainerPeriodIndex,
              rowOffset: retainerRowOffset,
              periodYm: String(retainerPeriodYm || ""),
              newPeriodRevenue,
            }),
          });
          const periodData = await periodRes.json().catch(() => ({}));
          if (!periodRes.ok || !periodData?.success) {
            throw new Error(periodData?.error || "Invoice added, but failed to update retainer period fee.");
          }
        } else if (retainerFeeMode === "from_month_onward" && newRetainerMonthlyFee !== undefined) {
          const ymParts = String(retainerPeriodYm || "").match(/^(\d{4})-(\d{2})$/);
          const cYear = retainerChangeYear ?? (ymParts ? Number(ymParts[1]) : null);
          const cMonth = retainerChangeMonth ?? (ymParts ? Number(ymParts[2]) - 1 : null);
          if (cYear && cMonth !== null) {
            const feeRes = await fetch("/api/portal/save-job", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "change_retainer_monthly_amount",
                clientId,
                clientName,
                client: normalizeEditableClientName(targetJobObj.client),
                jobName: targetJobObj.jobName || "",
                parentRowNum: targetJobObj.rowNumber || null,
                jobUuid: targetJobObj.jobUuid || null,
                retainerSeriesId: targetJobObj.retainerSeriesId || null,
                retainerPeriodId: retainerPeriodId || null,
                changeYear: cYear,
                changeMonth: cMonth,
                newMonthlyAmount: newRetainerMonthlyFee,
                changeWholeRetainer: false,
              }),
            });
            const feeData = await feeRes.json().catch(() => ({}));
            if (!feeRes.ok || !feeData?.success) {
              throw new Error(feeData?.error || "Invoice added, but failed to update ongoing retainer fee.");
            }
          }
        }

        if (srcRawJob) {
          const removeIndices = new Set(srcSlots.map((s) => s.slotIndex));
          const remaining = (srcRawJob.invoices || []).filter((_, idx) => !removeIndices.has(idx));
          const resSrc = await fetch("/api/portal/save-job", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              clientId,
              clientName,
              job: {
                ...srcRawJob,
                invoices: remaining,
              },
            }),
          });
          const srcData = await resSrc.json().catch(() => ({}));
          if (!resSrc.ok || !srcData?.success) {
            throw new Error(srcData?.error || "Invoice added to destination job, but failed removing from source job.");
          }
        }
      }

      await onMutated?.();
      const successMsg = pickerMode === "move" ? "Invoice moved to job." : "Invoice assigned to job.";
      setPickerMode(null);
      setPickerSourceJob(null);
      setActionSuccess(successMsg);
      toast.success(successMsg, { id: "inv-detail-assign", duration: 2800 });
    } catch (err) {
      const cleanMsg = sanitizeSpreadsheetTerms(err?.message || "Failed to update job assignment.");
      setActionError(cleanMsg);
      toast.error(cleanMsg, { id: "inv-detail-assign" });
    } finally {
      setActionBusy(false);
    }
  };

  const proceedAfterPlaceholderCheck = (
    candidate,
    { replacePlaceholderSlot = null, keepManualPlaceholders = false } = {}
  ) => {
    const targetJobObj = candidate.job;
    const srcSlotsTotal =
      pickerMode === "move" && pickerSourceJob && Array.isArray(pickerSourceJob.slots) && pickerSourceJob.slots.length > 0
        ? ROUND2(pickerSourceJob.slots.reduce((s, sl) => s + (parseMoney(sl?.amount, thousandsSeparator) || 0), 0))
        : null;
    const invNet =
      srcSlotsTotal !== null && srcSlotsTotal > 0
        ? srcSlotsTotal
        : (pickerMode === "assign" && invoice?.hasUnallocatedRemainder && Number(invoice?.unallocatedNetAmount) > 0
            ? Number(invoice.unallocatedNetAmount)
            : (Number(invoice?.netAmount) || 0));
    const replacedDeduction = computeReplacedBlankForecastDeduction(replacePlaceholderSlot);
    const effectiveInvoicedSoFar = Math.max(0, ROUND2(candidate.invoicedSoFar - replacedDeduction));
    if (invNet > 0.005) {
      if (isConfirmedVariableRetainerMonthJob(targetJobObj)) {
        const projected = ROUND2(effectiveInvoicedSoFar + invNet);
        if (Math.abs(projected - candidate.billable) > 0.01) {
          setOverrunPrompt({
            candidate,
            projectedTotal: projected,
            currentBillable: candidate.billable,
            replacePlaceholderSlot,
            keepManualPlaceholders,
            retainerKind: "variable",
            periodLabel: getRetainerRowMonthLabel(targetJobObj, 0, targetJobObj) || "this month",
          });
          return;
        }
      } else if (isConfirmedFixedRetainerJob(targetJobObj)) {
        const fixedPeriod = resolveFixedRetainerPlacementPeriod({
          job: targetJobObj,
          itemType: "invoice",
          replacePlaceholderSlot,
          itemMonthKeys: invoice?.sendDate ? [invoice.sendDate.slice(0, 7)] : [],
          thousandsSeparator,
        });
        if (fixedPeriod && !fixedPeriod.spansMultiplePeriods) {
          const invFee = Math.max(0, ROUND2(invNet - (Number(invoice?.rechargedAmount) || 0)));
          const projectedPeriodFee = ROUND2(fixedPeriod.existingCommittedAmount + invFee);
          if (Math.abs(projectedPeriodFee - fixedPeriod.expectedPeriodAmount) > 0.01) {
            setOverrunPrompt({
              candidate,
              projectedTotal: projectedPeriodFee,
              currentBillable: fixedPeriod.expectedPeriodAmount,
              replacePlaceholderSlot,
              keepManualPlaceholders,
              retainerKind: "fixed",
              fixedPeriod,
              periodLabel: fixedPeriod.periodLabel,
              impliedMonthlyRate: ROUND2(projectedPeriodFee / Math.max(1, fixedPeriod.intervalMonths || 1)),
            });
            return;
          }
        }
      } else if (candidate.billable > 0) {
        const projected = ROUND2(effectiveInvoicedSoFar + invNet);
        if (projected > candidate.billable + 0.01) {
          setOverrunPrompt({
            candidate,
            projectedTotal: projected,
            currentBillable: candidate.billable,
            replacePlaceholderSlot,
            keepManualPlaceholders,
          });
          return;
        }
      }
    }
    executeAssignOrMoveToJob(targetJobObj, {
      updateJobRevenue: false,
      replacePlaceholderSlot,
      keepManualPlaceholders,
    });
  };

  const handlePickJobForAssignOrMove = (candidate) => {
    const targetJobObj = candidate.job;
    const isAccountingTarget = Boolean(
      hasAccountingIntegration &&
        !invoice.isPlaceholder &&
        invoice.hasAccountingMatch &&
        !invoice.isMultiJobSplit &&
        invoice.invoiceNo
    );
    if (pickerMode === "assign" && isAccountingTarget && targetJobObj?.type === "Confirmed") {
      const manualPhs = (Array.isArray(targetJobObj.invoices) ? targetJobObj.invoices : [])
        .filter((s) => {
          if (!s) return false;
          const ref = String(s.ref || "").trim();
          const st = String(s.status || "").trim();
          const amt = parseMoney(s.amount, thousandsSeparator) || 0;
          if (isAutoPlaceholder(ref)) return false;
          const isManual =
            isPlaceholderInvoice(ref, st) ||
            ref.toUpperCase().startsWith("MANUAL") ||
            (!ref && Math.abs(amt) >= 0.005);
          const isBlankStatus = Boolean(ref && !st);
          return isManual || isBlankStatus;
        })
        .map((s) => {
          const ref = String(s.ref || "").trim();
          const st = String(s.status || "").trim();
          return { ...s, _isBlankStatusRef: Boolean(ref && !isAutoPlaceholder(ref) && !st) };
        });
      if (manualPhs.length > 0) {
        setPlaceholderChoicePrompt({
          candidate,
          manualPlaceholders: manualPhs,
        });
        return;
      }
    }
    proceedAfterPlaceholderCheck(candidate);
  };

  const handleRemoveFromJob = async (attJob) => {
    if (isReadOnly) return;
    const rawJob = jobsById?.[attJob.jobId];
    if (!rawJob) {
      setActionError("Unable to locate the attached job.");
      return;
    }

    setActionBusy(true);
    setActionError("");
    try {
      const canUnassignAccounting = Boolean(
        hasAccountingIntegration &&
        !invoice.isPlaceholder &&
        invoice.hasAccountingMatch &&
        invoice.invoiceNo &&
        attJob.type === "Confirmed"
      );

      if (canUnassignAccounting) {
        const unassignKeyList = Array.from(
          new Set(
            [
              ...(attJob.slots || []).map((s) => String(s?.ref || "").trim().toLowerCase()),
              normalizeInvRefKey(invoice.invoiceNo),
            ].filter(Boolean)
          )
        );
        const res = await fetch("/api/portal/assign-job-items", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "batch_assign",
            clientId,
            clientName,
            itemType: "invoice",
            targetJob: {
              jobUuid: rawJob.jobUuid || null,
              rowNumber: rawJob.rowNumber,
              client: normalizeEditableClientName(rawJob.client),
              jobName: rawJob.jobName,
              projectCode: rawJob.projectCode || "",
            },
            assignItems: [],
            unassignKeys: unassignKeyList,
          }),
        });
        const resData = await res.json().catch(() => ({}));
        if (!res.ok || !resData?.success) {
          throw new Error(resData?.error || "Failed to remove invoice from job.");
        }
      } else {
        const removeIndices = new Set((attJob.slots || []).map((s) => s.slotIndex));
        const remaining = (rawJob.invoices || []).filter((_, idx) => !removeIndices.has(idx));
        const res = await fetch("/api/portal/save-job", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId,
            clientName,
            job: {
              ...rawJob,
              invoices: remaining,
            },
          }),
        });
        const resData = await res.json().catch(() => ({}));
        if (!res.ok || !resData?.success) {
          throw new Error(resData?.error || "Failed to remove invoice from job.");
        }
      }

      setRemoveConfirmJob(null);
      setActionSuccess("Invoice removed from job.");
      await onMutated?.();
    } catch (err) {
      setActionError(sanitizeSpreadsheetTerms(err?.message || "Failed to remove invoice from job."));
    } finally {
      setActionBusy(false);
    }
  };

  const handleConfirmPermanentIgnore = async () => {
    if (isReadOnly || !invoice || actionBusy) return;
    const invKey = String(invoice.rawAccountingInvoiceNo || invoice.invoiceNo || invoice.externalId || "").replace(/^['#]+/, "").trim();
    if (!invKey) {
      setActionError("Unable to determine invoice reference to ignore.");
      return;
    }
    setActionBusy(true);
    setActionError("");
    try {
      const res = await fetch("/api/portal/ignored-items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "ignore",
          clientId,
          clientName,
          ignoreReason: ignoreReasonInput.trim(),
          items: [
            {
              itemType: "invoice",
              itemKey: invKey,
              externalId: String(invoice.externalId || invoice.invoiceId || "").trim(),
              accountingRecordId: invoice.accountingInvoiceId || null,
              displayRef: String(invoice.displayRef || invoice.invoiceNo || invKey).replace(/^['#]+/, "").trim(),
              partyName: normalizeEditableClientName(invoice.client),
              description: String(invoice.displayDescription || invoice.reference || "").trim(),
              txnDate: String(invoice.sendDate || "").trim(),
              netAmount: Number(invoice.netAmount ?? invoice.amount) || 0,
              grossAmount: Number(invoice.grossAmount ?? invoice.netAmount ?? invoice.amount) || 0,
              currencyCode: String(invoice.currencyCode || "GBP").trim() || "GBP",
              isCreditNote: Boolean(invoice.isCreditNote || (Number(invoice.netAmount ?? invoice.amount) || 0) < -0.005),
            },
          ],
        }),
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData?.success) {
        throw new Error(resData?.error || "Failed to ignore invoice.");
      }
      setIgnoreConfirmOpen(false);
      setIgnoreReasonInput("");
      await onMutated?.();
      onClose?.();
    } catch (err) {
      setActionError(sanitizeSpreadsheetTerms(err?.message || "Failed to ignore invoice."));
    } finally {
      setActionBusy(false);
    }
  };

  if (!isOpen || !invoice) return null;

  const isForeign = Boolean(invoice.isForeignCurrency);
  const nativeSym = getCurrencySymbolFromCode(invoice.currencyCode, currencySymbol);
  const pillStyle = getStatusPill(invoice.status === "None" ? "" : invoice.status);
  const lineItems = Array.isArray(acctDetail?.lineItems) ? acctDetail.lineItems : [];
  const lineItemsTotalGbp = ROUND2(lineItems.reduce((s, li) => s + (Number(li?.amountGbp ?? li?.amount) || 0), 0));
  const lineItemsTotalNative = ROUND2(lineItems.reduce((s, li) => s + (Number(li?.amount ?? li?.amountGbp) || 0), 0));

  const primaryAttJob = invoice.attachedJobs?.[0] || null;
  const primaryRawJob = primaryAttJob ? jobsById?.[primaryAttJob.jobId] : null;
  const noteKey = primaryRawJob
    ? buildInvoiceNoteKey(primaryRawJob, { ref: invoice.invoiceNo || primaryAttJob.slots?.[0]?.ref || "" }, (primaryAttJob.slots?.[0]?.slotIndex ?? 0) + 1)
    : `invoice:ref:${normalizeInvRefKey(invoice.invoiceNo || invoice.id)}`;
  const noteSum = getEntitySummary(noteKey);

  const cleanDisplayRef = String(invoice.displayRef || "").replace(/^#/, "");
  const isAccountingLocked = Boolean(
    hasAccountingIntegration && !invoice.isPlaceholder && invoice.hasAccountingMatch
  );
  const hasAttachedJobs = Array.isArray(invoice.attachedJobs) && invoice.attachedJobs.length > 0;
  const canEditDaysToPay = Boolean(!isReadOnly && !invoice.isCreditNote && invoice.status !== "Paid");
  const liveEditPreviewPaymentDate = editSendDate && !Number.isNaN(parseInt(editDays, 10))
    ? addDaysToYmd(parseInvoiceDateToYmd(editSendDate), parseInt(editDays, 10))
    : "";

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Invoice details ${cleanDisplayRef}`}
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(15, 23, 42, 0.55)",
        zIndex,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !actionBusy && !showNewJobModal) {
          onClose?.();
        }
      }}
    >
      <div
        style={{
          background: "#ffffff",
          borderRadius: "12px",
          width: mobileViewport ? "100%" : "min(96vw, 860px)",
          maxWidth: mobileViewport ? "100%" : "860px",
          maxHeight: mobileViewport ? "100%" : "min(95dvh, 100%)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 24px 64px rgba(15, 23, 42, 0.3)",
          fontFamily: "var(--font-pulse-sans)",
        }}
      >
        {/* Header */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            gap: "12px",
            padding: mobileViewport ? "12px 16px" : "10px 18px",
            borderBottom: "1px solid #e2e8f0",
            background: "#f8fafc",
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "6px", minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <h3 style={{ margin: 0, fontSize: "1.15rem", fontWeight: 700, color: "#0f172a" }}>
                {invoice.isCreditNote
                  ? `Credit note ${cleanDisplayRef}`
                  : invoice.isPlaceholder
                    ? "Placeholder invoice"
                    : `Invoice ${cleanDisplayRef}`}
              </h3>
              {invoice.isPlaceholder && (
                <PlaceholderPill
                  isAuto={invoice.isAutoPlaceholder}
                  disabled
                  size="sm"
                />
              )}
              <span
                style={{
                  ...pillStyle,
                  padding: "2px 9px",
                  borderRadius: "12px",
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  fontWeight: 700,
                }}
              >
                {invoice.status}
              </span>
              {invoice.isCreditNote && (
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: "12px",
                    fontSize: "var(--pma-text-xs, 11px)",
                    fontWeight: 700,
                    background: "#f3e8ff",
                    color: "#7e22ce",
                    border: "1px solid #e9d5ff",
                  }}
                >
                  Credit note
                </span>
              )}
              {invoice.isOverdue && (
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: "12px",
                    fontSize: "var(--pma-text-xs, 11px)",
                    fontWeight: 700,
                    background: "#fee2e2",
                    color: "#991b1b",
                    border: "1px solid #fecaca",
                  }}
                >
                  {invoice.overdueDays}d overdue
                </span>
              )}
              {invoice.isOverdueToSend && (
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: "12px",
                    fontSize: "var(--pma-text-xs, 11px)",
                    fontWeight: 700,
                    background: "#fffbeb",
                    color: "#b45309",
                    border: "1px solid #fde68a",
                  }}
                >
                  {invoice.overdueToSendDays}d overdue to send
                </span>
              )}
              {invoice.isUnassigned && (
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: "12px",
                    fontSize: "var(--pma-text-xs, 11px)",
                    fontWeight: 700,
                    background: "#fff7ed",
                    color: "#c2410c",
                    border: "1px solid #fed7aa",
                  }}
                >
                  Unassigned
                </span>
              )}
              {isForeign && (
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: "12px",
                    fontSize: "var(--pma-text-xs, 11px)",
                    fontWeight: 600,
                    background: "#eef2ff",
                    color: "#3730a3",
                    border: "1px solid #c7d2fe",
                  }}
                >
                  {invoice.currencyCode}
                </span>
              )}
            </div>
            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569" }}>
              Client: <strong style={{ color: "#0f172a" }}>{formatClientNameDisplay(invoice.client)}</strong>
              {invoice.displayDescription && (
                <span> · {invoice.displayDescription}</span>
              )}
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
            <PulseNoteTrigger
              variant="inline"
              label="Notes"
              count={noteSum?.count || 0}
              openNotifyCount={noteSum?.openNotifyCount || 0}
              unreadReplyCount={noteSum?.unreadReplyCount || 0}
              latestSnippet={noteSum?.latestSnippet || ""}
              onClick={() =>
                openNotes({
                  scopeType: "entity",
                  entityType: "invoice",
                  entityKey: noteKey,
                  ...(primaryRawJob ? { parentEntityKey: buildJobNoteKey(primaryRawJob) } : {}),
                  entityLabel: primaryRawJob
                    ? buildInvoiceNoteLabel(primaryRawJob, { ref: invoice.invoiceNo, amount: invoice.netAmount, sendDate: invoice.sendDate }, 1, currencySymbol)
                    : `${formatClientNameDisplay(invoice.client)} — ${cleanDisplayRef}`,
                  drawerTitle: "Invoice notes",
                  contextMeta: {
                    ref: invoice.invoiceNo || "",
                    amount: normalizeAmountFingerprint(invoice.netAmount),
                    sendDate: normalizeDateFingerprint(invoice.sendDate),
                  },
                })
              }
            />
            <button
              type="button"
              onClick={() => onClose?.()}
              aria-label="Close"
              style={{
                background: "none",
                border: "none",
                fontSize: "22px",
                cursor: "pointer",
                color: "#64748b",
                lineHeight: 1,
                padding: "2px 4px",
              }}
            >
              ×
            </button>
          </div>
        </div>

        {/* Body */}
        <div
          ref={modalBodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, modalBodyRef.current || e.currentTarget)}
          style={{
            flex: mobileViewport ? "1 1 auto" : "0 1 auto",
            minHeight: 0,
            overflowY: "auto",
            overflowX: "hidden",
            WebkitOverflowScrolling: "touch",
            overscrollBehavior: "contain",
            padding: mobileViewport ? "12px 16px" : "10px 18px",
            display: "flex",
            flexDirection: "column",
            gap: "8px",
          }}
        >
          {actionError && (
            <div
              role="alert"
              style={{
                padding: "10px 12px",
                borderRadius: "8px",
                background: "#fef2f2",
                border: "1px solid #fecaca",
                color: "#991b1b",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
              }}
            >
              {actionError}
            </div>
          )}
          {actionSuccess && (
            <div
              role="status"
              style={{
                padding: "10px 12px",
                borderRadius: "8px",
                background: "#f0fdf4",
                border: "1px solid #bbf7d0",
                color: "#166534",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
              }}
            >
              {actionSuccess}
            </div>
          )}

          {/* 5-card Totals Strip */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(125px, 1fr))",
              gap: "8px",
              flexShrink: 0,
            }}
          >
            {[
              {
                label: "Amount (excl. VAT)",
                value: fmtCurrency(invoice.netAmount, currencySymbol, thousandsSeparator),
                sub: isForeign ? fmtCurrency(invoice.nativeNetAmount, nativeSym, thousandsSeparator) : null,
                highlight: true,
              },
              {
                label: invoice.vatEstimated ? "VAT (est.)" : "VAT / tax",
                value: fmtCurrency(invoice.vatAmount, currencySymbol, thousandsSeparator),
                sub: null,
              },
              {
                label: "Total (incl. VAT)",
                value: fmtCurrency(invoice.grossAmount, currencySymbol, thousandsSeparator),
                sub: isForeign ? fmtCurrency(invoice.nativeGrossAmount, nativeSym, thousandsSeparator) : null,
              },
              {
                label: "Amount paid (excl. VAT)",
                value: fmtCurrency(invoice.paidNetAmount, currencySymbol, thousandsSeparator),
                sub: invoice.status === "Part-paid" ? `${invoice.percentPaid.toFixed(0)}% paid` : null,
              },
              {
                label: "Balance due (excl. VAT)",
                value: fmtCurrency(invoice.balanceNetAmount, currencySymbol, thousandsSeparator),
                sub: invoice.balanceGrossAmount !== invoice.balanceNetAmount
                  ? `${fmtCurrency(invoice.balanceGrossAmount, currencySymbol, thousandsSeparator)} incl. VAT`
                  : null,
                accent: invoice.balanceNetAmount > 0.01 ? (invoice.isOverdue ? "#b91c1c" : "#b45309") : "#15803d",
              },
            ].map((card) => (
              <div
                key={card.label}
                style={{
                  padding: "7px 10px",
                  borderRadius: "7px",
                  background: card.highlight ? "#f0f7ff" : "#f8fafc",
                  border: `1px solid ${card.highlight ? "#bfdbfe" : "#e2e8f0"}`,
                }}
              >
                <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#64748b", marginBottom: "2px" }}>
                  {card.label}
                </div>
                <div
                  style={{
                    fontSize: "var(--pma-text-md, 14px)",
                    fontWeight: 700,
                    color: card.accent || (card.highlight ? "#0047AB" : "#0f172a"),
                  }}
                >
                  {card.value}
                </div>
                {card.sub && (
                  <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", marginTop: "1px" }}>
                    {card.sub}
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* Part-paid progress bar */}
          {invoice.status === "Part-paid" && (
            <div style={{ display: "flex", flexDirection: "column", gap: "4px", flexShrink: 0 }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569", fontWeight: 600 }}>
                <span>Payment progress ({invoice.percentPaid.toFixed(1)}% received)</span>
                <span>
                  {fmtCurrency(invoice.paidNetAmount, currencySymbol, thousandsSeparator)} of{" "}
                  {fmtCurrency(invoice.netAmount, currencySymbol, thousandsSeparator)}
                </span>
              </div>
              <div style={{ width: "100%", height: "7px", background: "#f1f5f9", borderRadius: "4px", overflow: "hidden" }}>
                <div
                  style={{
                    width: `${Math.min(100, Math.max(0, invoice.percentPaid))}%`,
                    height: "100%",
                    background: "#10b981",
                  }}
                />
              </div>
            </div>
          )}

          {/* Key Metadata Strip */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(135px, 1fr))",
              gap: "10px",
              padding: "8px 12px",
              background: "#ffffff",
              border: "1px solid #e2e8f0",
              borderRadius: "8px",
              flexShrink: 0,
            }}
          >
            <div>
              <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#64748b", marginBottom: "1px" }}>Send date</div>
              <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#0f172a" }}>
                {formatInvoiceDateDdMmmYy(invoice.sendDate)}
              </div>
            </div>
            <div>
              <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#64748b", marginBottom: "1px" }}>
                {invoice.status === "Paid" ? "Days taken to pay" : "Days to pay"}
              </div>
              <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#0f172a" }}>
                  {invoice.sendDate ? `${invoice.daysToPay} ${Number(invoice.daysToPay) === 1 ? "day" : "days"}` : "—"}
                </span>
                {canEditDaysToPay && hasCash && !isEditingDaysToPay && (
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={handleStartEditDaysToPay}
                    style={{
                      padding: "1px 8px",
                      borderRadius: "5px",
                      border: "1px solid #cbd5e1",
                      background: "#f8fafc",
                      color: "#0047AB",
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      fontWeight: 600,
                      cursor: "pointer",
                      lineHeight: 1.4,
                    }}
                  >
                    Edit
                  </button>
                )}
              </div>
            </div>
            {invoice.accountingDueDate && invoice.paymentDateKind !== "actual" && (
              <div>
                <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#64748b", marginBottom: "2px" }}>Due date</div>
                <div
                  style={{
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    color: invoice.isOverdue ? "#b91c1c" : "#0f172a",
                  }}
                >
                  {formatInvoiceDateDdMmmYy(invoice.accountingDueDate)}
                </div>
              </div>
            )}
            <div>
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#64748b", marginBottom: "2px" }}>
                {invoice.paymentDateKind === "actual" ? "Paid date" : "Expected payment date"}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span
                  style={{
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    color:
                      invoice.paymentDateKind === "actual"
                        ? "#15803d"
                        : invoice.hasLapsedOverride
                          ? "#b45309"
                          : invoice.hasActiveOverride
                            ? "#0047AB"
                            : invoice.isOverdue && (!invoice.accountingDueDate || invoice.paymentDate === invoice.accountingDueDate)
                              ? "#b91c1c"
                              : "#0f172a",
                  }}
                >
                  {formatInvoiceDateDdMmmYy(invoice.paymentDate)}
                </span>
                {invoice.paymentDateKind !== "actual" && formatPaymentDateSourceShortLabel(invoice.paymentDateSource) && (
                  <span
                    title={formatPaymentDateSourceLongLabel(invoice.paymentDateSource)}
                    style={{
                      padding: "1px 6px",
                      borderRadius: "8px",
                      fontSize: "var(--pma-text-2xs, 10px)",
                      fontWeight: 600,
                      background: invoice.hasLapsedOverride
                        ? "#fef3c7"
                        : invoice.hasActiveOverride
                          ? "#eff6ff"
                          : "#f1f5f9",
                      color: invoice.hasLapsedOverride
                        ? "#92400e"
                        : invoice.hasActiveOverride
                          ? "#0047AB"
                          : "#475569",
                      border: invoice.hasLapsedOverride
                        ? "1px solid #fcd34d"
                        : invoice.hasActiveOverride
                          ? "1px solid #bfdbfe"
                          : "1px solid #cbd5e1",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {formatPaymentDateSourceShortLabel(invoice.paymentDateSource)}
                  </span>
                )}
              </div>
              {invoice.overrideNote && invoice.hasActiveOverride && (
                <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", marginTop: "2px", wordBreak: "break-word" }}>
                  {invoice.overrideNote}
                </div>
              )}
            </div>
            <div>
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#64748b", marginBottom: "2px" }}>Reference</div>
              <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#334155", wordBreak: "break-word" }}>
                {acctDetail?.reference || invoice.reference || "—"}
              </div>
            </div>
            {invoice.rechargedAmount > 0 && (
              <div>
                <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#64748b", marginBottom: "2px" }}>Of which recharged</div>
                <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, color: "#1d4ed8" }}>
                  {fmtCurrency(invoice.rechargedAmount, currencySymbol, thousandsSeparator)}
                </div>
              </div>
            )}
          </div>

          {/* Missed Promised Date Notice */}
          {hasCash && invoice.hasLapsedOverride && invoice.overridePaymentDate && !isEditingDaysToPay && (
            <div
              style={{
                padding: "8px 12px",
                background: "#fffbeb",
                border: "1px solid #fcd34d",
                borderRadius: "8px",
                fontSize: "var(--pma-text-sm, 12px)",
                color: "#92400e",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "10px",
                flexWrap: "wrap",
              }}
            >
              <span>
                <strong>Missed promised date:</strong> {formatInvoiceDateDdMmmYy(invoice.overridePaymentDate)}
                {invoice.overrideNote ? ` — ${invoice.overrideNote}` : ""}. Cashflow has rolled to{" "}
                <strong>{formatInvoiceDateDdMmmYy(invoice.paymentDate)}</strong>.
              </span>
              {canEditDaysToPay && (
                <button
                  type="button"
                  onClick={handleStartEditDaysToPay}
                  style={{
                    padding: "2px 8px",
                    borderRadius: "5px",
                    border: "1px solid #f59e0b",
                    background: "#ffffff",
                    color: "#92400e",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                  }}
                >
                  Set new date
                </button>
              )}
            </div>
          )}

          {/* Focused Expected Payment Date Editor (3-option progressive disclosure) */}
          {hasCash && !invoice.isPlaceholder && (invoice.primaryInvoiceUuid || invoice.canonicalInvoiceNo || invoice.invoiceNo || invoice.invoiceNumber) && (() => {
            const invNet = Number(invoice.netAmount ?? invoice.amount ?? 0);
            const invVat = Number(invoice.vatAmount ?? 0);
            const hasInvVat = Math.abs(invVat) > 0.005;
            const derivedVatRate = hasInvVat && Math.abs(invNet) > 0.005
              ? Math.round((Math.abs(invVat / invNet)) * 10000) / 10000
              : (Number.isFinite(Number(invoice.vatRate)) ? Number(invoice.vatRate) : 0.2);
            return (
              <PaymentTranchesSection
                domain="ar_invoice"
                clientId={clientId}
                clientName={clientName}
                jobInvoiceId={invoice.primaryInvoiceUuid || null}
                invoiceRef={invoice.canonicalInvoiceNo || invoice.invoiceNo || invoice.invoiceNumber || ""}
                totalNetAmount={invNet}
                vatApplicable={hasInvVat}
                vatRate={derivedVatRate}
                currencySymbol={currencySymbol}
                thousandsSeparator={thousandsSeparator}
                defaultFirstDateYmd={invoice.paymentDate || invoice.termsDueDate || invoice.accountingDueDate || ""}
                initialTranches={invoice.paymentTranches || null}
                parentStatus={invoice.status || ""}
                isReadOnly={isReadOnly}
                onMutated={onMutated}
              />
            );
          })()}
          {hasCash && isEditingDaysToPay && (() => {
            const sendYmd = parseInvoiceDateToYmd(invoice.sendDate);
            const hasPredOption = Boolean(invoice.predictedPaymentDate && Number(invoice.customerPaymentSampleCount || 0) >= 3);
            const defaultAutoMode = expectedPaymentDateMode !== "terms" && hasPredOption ? "predicted" : "terms";
            const termsDateYmd = parseInvoiceDateToYmd(invoice.termsDueDate || invoice.accountingDueDate);
            const optionBtnStyle = (active) => ({
              padding: "8px 10px",
              borderRadius: "7px",
              border: active ? "1px solid #0047AB" : "1px solid #cbd5e1",
              background: active ? "#eff6ff" : "#ffffff",
              color: active ? "#0047AB" : "#334155",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: active ? 700 : 500,
              textAlign: "left",
              cursor: "pointer",
              display: "flex",
              flexDirection: "column",
              gap: "2px",
              flex: "1 1 150px",
              minWidth: 0,
            });
            return (
              <div
                style={{
                  padding: "12px 14px",
                  background: "#f8fbff",
                  border: "1px solid #bfdbfe",
                  borderRadius: "8px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "10px",
                }}
              >
                <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0f172a" }}>
                  Expected payment date{invoice.status === "Part-paid" ? " (remaining balance)" : ""}
                </div>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                  {hasPredOption && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditTimingMode("predicted");
                        setEditOverrideDate(parseInvoiceDateToYmd(invoice.predictedPaymentDate));
                        if (sendYmd) {
                          const d = diffDaysBetweenYmd(sendYmd, parseInvoiceDateToYmd(invoice.predictedPaymentDate));
                          if (d !== null && d >= 0) setEditDays(String(d));
                        }
                      }}
                      style={optionBtnStyle(editTimingMode === "predicted")}
                    >
                      <span>Client average{defaultAutoMode === "predicted" ? " (default)" : ""}</span>
                      <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: editTimingMode === "predicted" ? "#1d4ed8" : "#64748b", fontWeight: 500 }}>
                        {formatInvoiceDateDdMmmYy(invoice.predictedPaymentDate)} · {invoice.predictedDaysToPay}d ({invoice.customerPaymentSampleCount} paid)
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setEditTimingMode("terms");
                      if (termsDateYmd) setEditOverrideDate(termsDateYmd);
                      setEditDays(String(invoice.termsDaysToPay ?? invoice.termsDays ?? 30));
                    }}
                    style={optionBtnStyle(editTimingMode === "terms")}
                  >
                    <span>Invoice terms{defaultAutoMode === "terms" ? " (default)" : ""}</span>
                    <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: editTimingMode === "terms" ? "#1d4ed8" : "#64748b", fontWeight: 500 }}>
                      {termsDateYmd ? formatInvoiceDateDdMmmYy(termsDateYmd) : "—"} · {invoice.termsDaysToPay ?? invoice.termsDays ?? 30}d
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditTimingMode("custom")}
                    style={optionBtnStyle(editTimingMode === "custom")}
                  >
                    <span>Custom date</span>
                    <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: editTimingMode === "custom" ? "#1d4ed8" : "#64748b", fontWeight: 500 }}>
                      Takes priority over predictions
                    </span>
                  </button>
                </div>

                {editTimingMode === "custom" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                    <div style={{ display: "flex", alignItems: "flex-end", gap: "10px", flexWrap: "wrap" }}>
                      <div>
                        <label
                          htmlFor="portal-invoice-edit-override-date"
                          style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#0f172a", marginBottom: "4px" }}
                        >
                          Expected date
                        </label>
                        <input
                          id="portal-invoice-edit-override-date"
                          type="date"
                          min={sendYmd || undefined}
                          value={editOverrideDate}
                          onChange={(e) => {
                            const val = e.target.value;
                            setEditOverrideDate(val);
                            if (sendYmd && val) {
                              const diff = diffDaysBetweenYmd(sendYmd, val);
                              if (diff !== null && diff >= 0) setEditDays(String(diff));
                            }
                          }}
                          style={{
                            padding: "5px 8px",
                            borderRadius: "6px",
                            border: "1px solid #93c5fd",
                            background: "#ffffff",
                            fontSize: "var(--pma-text-sm, 12.5px)",
                            fontWeight: 600,
                            boxSizing: "border-box",
                          }}
                        />
                      </div>
                      <div>
                        <label
                          htmlFor="portal-invoice-edit-days"
                          style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#0f172a", marginBottom: "4px" }}
                        >
                          Days to pay
                        </label>
                        <input
                          id="portal-invoice-edit-days"
                          type="number"
                          min="0"
                          max="3650"
                          value={editDays}
                          onChange={(e) => {
                            const raw = e.target.value;
                            setEditDays(raw);
                            const num = parseInt(String(raw).trim(), 10);
                            if (sendYmd && Number.isFinite(num) && num >= 0 && num <= 3650) {
                              setEditOverrideDate(addDaysToYmd(sendYmd, num));
                            }
                          }}
                          style={{
                            width: "92px",
                            padding: "5px 8px",
                            borderRadius: "6px",
                            border: "1px solid #93c5fd",
                            background: "#ffffff",
                            fontSize: "var(--pma-text-sm, 12.5px)",
                            fontWeight: 600,
                            boxSizing: "border-box",
                          }}
                        />
                      </div>
                      {customerPayStat && customerPayStat.sampleCount >= 3 && (
                        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", paddingBottom: "5px" }}>
                          Typical: {customerPayStat.medianDaysToPay}d (75th pct {customerPayStat.p75DaysToPay}d · {customerPayStat.sampleCount} paid)
                        </div>
                      )}
                    </div>
                    <div>
                      <label
                        htmlFor="portal-invoice-edit-override-note"
                        style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#0f172a", marginBottom: "4px" }}
                      >
                        Note (optional)
                      </label>
                      <input
                        id="portal-invoice-edit-override-note"
                        type="text"
                        maxLength={240}
                        placeholder="e.g. Confirmed for month-end payment run"
                        value={editOverrideNote}
                        onChange={(e) => setEditOverrideNote(e.target.value)}
                        style={{
                          width: "100%",
                          padding: "5px 8px",
                          borderRadius: "6px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          fontSize: "var(--pma-text-sm, 12.5px)",
                          boxSizing: "border-box",
                        }}
                      />
                    </div>
                  </div>
                )}

                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                  <div>
                    {(invoice.hasActiveOverride || invoice.hasLapsedOverride) && (
                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={() => handleSaveDaysToPay({ forceReset: true })}
                        style={{
                          padding: "5px 10px",
                          borderRadius: "6px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: "#475569",
                          fontSize: "var(--pma-text-sm, 12px)",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        Reset to automatic
                      </button>
                    )}
                  </div>
                  <div style={{ display: "flex", gap: "8px" }}>
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => handleSaveDaysToPay()}
                      style={{
                        padding: "6px 12px",
                        borderRadius: "6px",
                        border: "none",
                        background: "#0047AB",
                        color: "#ffffff",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 700,
                        cursor: "pointer",
                      }}
                    >
                      {actionBusy ? "Saving..." : "Save changes"}
                    </button>
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => setIsEditingDaysToPay(false)}
                      style={{
                        padding: "6px 10px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: "#475569",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                </div>

                {isAccountingLocked && (
                  <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                    Other invoice details (invoice number, amount, status and send date) are synced from your accounting software.
                  </div>
                )}
              </div>
            );
          })()}

          {/* Unassigned Action Banner (Admin & ClientManager only) */}
          {(invoice.isUnassigned || invoice.hasUnallocatedRemainder) && effectiveCanAssign && (
            <div
              style={{
                padding: "12px 14px",
                borderRadius: "8px",
                background: "#fff7ed",
                border: "1px solid #fed7aa",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: "10px",
              }}
            >
              <div>
                <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#9a3412" }}>
                  This invoice is not attached to a job in Pulse
                </div>
                <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#c2410c", marginTop: "2px" }}>
                  Assign it to an existing confirmed job or create a new job from this invoice.
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => {
                    setPickerMode("assign");
                    setPickerSourceJob(null);
                    setPickerSearch(normalizeEditableClientName(invoice.client));
                    setOverrunPrompt(null);
                  }}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: "none",
                    background: "#0047AB",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 700,
                    cursor: "pointer",
                  }}
                >
                  Assign to job
                </button>
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => setShowNewJobModal(true)}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#0f172a",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Create new job
                </button>
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => {
                    setPickerMode(null);
                    setActionError("");
                    setIgnoreConfirmOpen((v) => !v);
                  }}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: "1px solid #fecaca",
                    background: "#fef2f2",
                    color: "#b91c1c",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 700,
                    cursor: "pointer",
                  }}
                >
                  Permanently ignore
                </button>
              </div>
              {ignoreConfirmOpen && (
                <div style={{ width: "100%", marginTop: "6px", padding: "10px 12px", background: "#ffffff", border: "1px solid #fecaca", borderRadius: "7px", display: "flex", flexDirection: "column", gap: "8px" }}>
                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", lineHeight: 1.4 }}>
                    Hide this {invoice.isCreditNote ? "credit note" : "invoice"} from the unassigned inbox and missing-item alerts, even after future accounting syncs. You can restore it later from the Ignored tab.
                  </div>
                  <textarea
                    value={ignoreReasonInput}
                    onChange={(e) => setIgnoreReasonInput(e.target.value)}
                    rows={2}
                    placeholder="Reason for ignoring (optional)..."
                    style={{ width: "100%", boxSizing: "border-box", padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", fontFamily: "inherit", resize: "vertical" }}
                  />
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => setIgnoreConfirmOpen(false)}
                      style={{ padding: "5px 11px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, cursor: "pointer" }}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={handleConfirmPermanentIgnore}
                      style={{ padding: "5px 11px", borderRadius: "6px", border: "none", background: "#b91c1c", color: "#ffffff", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, cursor: actionBusy ? "not-allowed" : "pointer", opacity: actionBusy ? 0.65 : 1 }}
                    >
                      {actionBusy ? "Ignoring..." : "Confirm permanent ignore"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Job Picker (Assign / Move) */}
          {pickerMode && (
            <div
              style={{
                border: "1px solid #93c5fd",
                background: "#f8fbff",
                borderRadius: "8px",
                padding: "12px 14px",
                display: "flex",
                flexDirection: "column",
                gap: "10px",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0047AB" }}>
                  {pickerMode === "move"
                    ? `Move invoice ${cleanDisplayRef} to another confirmed job`
                    : `Assign invoice ${cleanDisplayRef} to a confirmed job`}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setPickerMode(null);
                    setOverrunPrompt(null);
                  }}
                  style={{
                    background: "none",
                    border: "none",
                    color: "#64748b",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Cancel
                </button>
              </div>

              {actionBusy && (
                <div
                  role="status"
                  aria-live="polite"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    padding: "8px 12px",
                    borderRadius: "6px",
                    background: "#eff6ff",
                    border: "1px solid #bfdbfe",
                    color: "#0047AB",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 700,
                  }}
                >
                  <Spinner size={13} color="#0047AB" />
                  <span>Saving...</span>
                </div>
              )}

              {overrunPrompt ? (
                <div
                  style={{
                    background: overrunPrompt.retainerKind === "fixed" ? "#eff6ff" : "#fffbeb",
                    border: overrunPrompt.retainerKind === "fixed" ? "1px solid #bfdbfe" : "1px solid #fcd34d",
                    borderRadius: "8px",
                    padding: "12px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "10px",
                  }}
                >
                  <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: overrunPrompt.retainerKind === "fixed" ? "#1e3a8a" : "#92400e", lineHeight: 1.45 }}>
                    {overrunPrompt.retainerKind === "fixed" && overrunPrompt.fixedPeriod ? (
                      <>
                        Adding this invoice to <strong>{overrunPrompt.candidate.job.jobName} ({overrunPrompt.periodLabel})</strong> sets the {overrunPrompt.periodLabel} fee to{" "}
                        <strong>{fmtCurrency(overrunPrompt.projectedTotal, currencySymbol, thousandsSeparator)}</strong>, which differs from the expected{" "}
                        <strong>{fmtCurrency(overrunPrompt.currentBillable, currencySymbol, thousandsSeparator)}</strong>.
                      </>
                    ) : overrunPrompt.retainerKind === "variable" ? (
                      <>
                        Adding this invoice to <strong>{overrunPrompt.candidate.job.jobName} ({overrunPrompt.periodLabel})</strong> takes {overrunPrompt.periodLabel} revenue to{" "}
                        <strong>{fmtCurrency(overrunPrompt.projectedTotal, currencySymbol, thousandsSeparator)}</strong>, which differs from the current{" "}
                        <strong>{fmtCurrency(overrunPrompt.currentBillable, currencySymbol, thousandsSeparator)}</strong>.
                      </>
                    ) : (
                      <>
                        Adding this invoice to <strong>{overrunPrompt.candidate.job.jobName}</strong> will take invoiced total to{" "}
                        <strong>{fmtCurrency(overrunPrompt.projectedTotal, currencySymbol, thousandsSeparator)}</strong>, which exceeds the current job billable total of{" "}
                        <strong>{fmtCurrency(overrunPrompt.currentBillable, currencySymbol, thousandsSeparator)}</strong>.
                      </>
                    )}
                  </div>
                  <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                    {overrunPrompt.retainerKind === "fixed" && overrunPrompt.fixedPeriod ? (
                      <>
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() =>
                            executeAssignOrMoveToJob(overrunPrompt.candidate.job, {
                              updateJobRevenue: false,
                              keepJobRevenue: true,
                              retainerFeeMode: "this_month_only",
                              newPeriodRevenue: Math.max(0, overrunPrompt.projectedTotal),
                              retainerPeriodIndex: overrunPrompt.fixedPeriod.periodIndex,
                              retainerRowOffset: overrunPrompt.fixedPeriod.rowOffset,
                              retainerPeriodYm: overrunPrompt.fixedPeriod.periodYm,
                              retainerPeriodId: overrunPrompt.fixedPeriod.retainerPeriodId || null,
                              replacePlaceholderSlot: overrunPrompt.replacePlaceholderSlot || null,
                              keepManualPlaceholders: Boolean(overrunPrompt.keepManualPlaceholders),
                            })
                          }
                          style={{
                            padding: "6px 12px",
                            borderRadius: "6px",
                            border: "none",
                            background: "#0047AB",
                            color: "#ffffff",
                            fontSize: "var(--pma-text-sm, 12px)",
                            fontWeight: 700,
                            cursor: "pointer",
                          }}
                        >
                          {`Apply to ${overrunPrompt.periodLabel} only`}
                        </button>
                        {overrunPrompt.fixedPeriod.periodYm &&
                          overrunPrompt.impliedMonthlyRate > 0.005 &&
                          Math.abs(overrunPrompt.impliedMonthlyRate - overrunPrompt.fixedPeriod.baseMonthlyAmount) > 0.01 && (
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() =>
                                executeAssignOrMoveToJob(overrunPrompt.candidate.job, {
                                  updateJobRevenue: false,
                                  keepJobRevenue: true,
                                  retainerFeeMode: "from_month_onward",
                                  newRetainerMonthlyFee: overrunPrompt.impliedMonthlyRate,
                                  retainerPeriodIndex: overrunPrompt.fixedPeriod.periodIndex,
                                  retainerRowOffset: overrunPrompt.fixedPeriod.rowOffset,
                                  retainerPeriodYm: overrunPrompt.fixedPeriod.periodYm,
                                  retainerPeriodId: overrunPrompt.fixedPeriod.retainerPeriodId || null,
                                  retainerChangeYear: overrunPrompt.fixedPeriod.changeYear,
                                  retainerChangeMonth: overrunPrompt.fixedPeriod.changeMonth,
                                  replacePlaceholderSlot: overrunPrompt.replacePlaceholderSlot || null,
                                  keepManualPlaceholders: Boolean(overrunPrompt.keepManualPlaceholders),
                                })
                              }
                              style={{
                                padding: "6px 12px",
                                borderRadius: "6px",
                                border: "1px solid #93c5fd",
                                background: "#ffffff",
                                color: "#1d4ed8",
                                fontSize: "var(--pma-text-sm, 12px)",
                                fontWeight: 600,
                                cursor: "pointer",
                              }}
                            >
                              {`Update ongoing fee to ${fmtCurrency(overrunPrompt.impliedMonthlyRate, currencySymbol, thousandsSeparator)}/mo from ${overrunPrompt.periodLabel}`}
                            </button>
                          )}
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() =>
                            executeAssignOrMoveToJob(overrunPrompt.candidate.job, {
                              updateJobRevenue: true,
                              newJobRevenue: overrunPrompt.projectedTotal,
                              replacePlaceholderSlot: overrunPrompt.replacePlaceholderSlot || null,
                              keepManualPlaceholders: Boolean(overrunPrompt.keepManualPlaceholders),
                            })
                          }
                          style={{
                            padding: "6px 12px",
                            borderRadius: "6px",
                            border: "none",
                            background: "#0047AB",
                            color: "#ffffff",
                            fontSize: "var(--pma-text-sm, 12px)",
                            fontWeight: 700,
                            cursor: "pointer",
                          }}
                        >
                          {overrunPrompt.retainerKind === "variable"
                            ? `Update ${overrunPrompt.periodLabel} revenue to ${fmtCurrency(overrunPrompt.projectedTotal, currencySymbol, thousandsSeparator)}`
                            : `Increase job revenue to ${fmtCurrency(overrunPrompt.projectedTotal, currencySymbol, thousandsSeparator)}`}
                        </button>
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() =>
                            executeAssignOrMoveToJob(overrunPrompt.candidate.job, {
                              updateJobRevenue: false,
                              keepJobRevenue: overrunPrompt.retainerKind === "variable",
                              replacePlaceholderSlot: overrunPrompt.replacePlaceholderSlot || null,
                              keepManualPlaceholders: Boolean(overrunPrompt.keepManualPlaceholders),
                            })
                          }
                          style={{
                            padding: "6px 12px",
                            borderRadius: "6px",
                            border: "1px solid #cbd5e1",
                            background: "#ffffff",
                            color: "#334155",
                            fontSize: "var(--pma-text-sm, 12px)",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          {overrunPrompt.retainerKind === "variable"
                            ? `Keep ${overrunPrompt.periodLabel} revenue at ${fmtCurrency(overrunPrompt.currentBillable, currencySymbol, thousandsSeparator)}`
                            : "Keep current job revenue"}
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => setOverrunPrompt(null)}
                      style={{
                        padding: "6px 10px",
                        borderRadius: "6px",
                        border: "none",
                        background: "transparent",
                        color: "#64748b",
                        fontSize: "var(--pma-text-sm, 12px)",
                        cursor: "pointer",
                      }}
                    >
                      Back
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <DeferredSearchInput
                    type="text"
                    value={pickerSearch}
                    onChange={(e) => setPickerSearch(e.target.value)}
                    placeholder="Search confirmed jobs by client, job name or code..."
                    showClearButton
                    style={{
                      padding: "7px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      width: "100%",
                      boxSizing: "border-box",
                    }}
                  />
                  <div style={{ maxHeight: "210px", overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: "6px", background: "#ffffff" }}>
                    {candidateConfirmedJobs.length === 0 ? (
                      <div style={{ padding: "14px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", textAlign: "center" }}>
                        No confirmed jobs match your search.
                      </div>
                    ) : (
                      candidateConfirmedJobs.slice(0, 40).map((cand) => {
                        const j = cand.job;
                        const remaining = ROUND2(cand.billable - cand.invoicedSoFar);
                        return (
                          <button
                            key={j.id}
                            type="button"
                            disabled={actionBusy}
                            onClick={() => handlePickJobForAssignOrMove(cand)}
                            style={{
                              width: "100%",
                              textAlign: "left",
                              padding: "9px 12px",
                              border: "none",
                              borderBottom: "1px solid #f1f5f9",
                              background: "#ffffff",
                              cursor: "pointer",
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: "10px",
                            }}
                          >
                            <div style={{ minWidth: 0 }}>
                              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0f172a" }}>
                                  {formatClientNameDisplay(j.client)}
                                </span>
                                <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155" }}>· {j.jobName}</span>
                                {cand.score >= candidateBadgeThreshold && (
                                  <span
                                    style={{
                                      padding: "1px 6px",
                                      borderRadius: "10px",
                                      fontSize: "var(--pma-text-2xs, 10px)",
                                      fontWeight: 700,
                                      background: "#dcfce7",
                                      color: "#166534",
                                    }}
                                  >
                                    Likely match
                                  </span>
                                )}
                              </div>
                              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "2px" }}>
                                Revenue: {fmtCurrency(cand.billable, currencySymbol, thousandsSeparator)} · Invoiced:{" "}
                                {fmtCurrency(cand.invoicedSoFar, currencySymbol, thousandsSeparator)} · Left:{" "}
                                {fmtCurrency(remaining, currencySymbol, thousandsSeparator)}
                              </div>
                            </div>
                            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB", whiteSpace: "nowrap" }}>
                              Select →
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {/* Attached Jobs & Other Invoices on Each Job */}
          {invoice.attachedJobs && invoice.attachedJobs.length > 0 && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "8px",
                flex: canFlexFitDesktop ? "0 1 auto" : "0 0 auto",
                minHeight: canFlexFitDesktop ? 0 : "auto",
              }}
            >
              <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0f172a", flexShrink: 0 }}>
                {invoice.attachedJobs.length > 1
                  ? `Attached jobs (${invoice.attachedJobs.length})`
                  : "Attached job"}
              </div>

              {invoice.attachedJobs.map((attJob) => {
                const prs = attJob.matchedPeriodRevenueSummary || null;
                const td = attJob.retainerToDateRevenueSummary || null;
                const primaryRevLabel =
                  attJob.isFixedRetainer && prs
                    ? `${prs.periodLabel} retainer fee`
                    : attJob.isVariableRetainer
                      ? `${attJob.varPeriodLabel || "Current month"} retainer fee`
                      : "Job revenue";
                const primaryRev =
                  attJob.isFixedRetainer && prs
                    ? ROUND2(prs.effectivePeriodRevenue || 0)
                    : ROUND2(attJob.revNum || 0);
                const primaryRech =
                  attJob.isFixedRetainer && prs
                    ? ROUND2(prs.periodRecharged || 0)
                    : ROUND2(attJob.rechargedExpenses || 0);
                const primaryDc =
                  attJob.isFixedRetainer && prs
                    ? ROUND2(prs.periodDirectCosts ?? attJob.dcNum ?? 0)
                    : ROUND2(attJob.dcNum || 0);
                const primaryBillable =
                  attJob.isFixedRetainer && prs
                    ? ROUND2(prs.periodBillable ?? (primaryRev + primaryRech))
                    : ROUND2(primaryRev + primaryRech);
                const primaryInvoiced =
                  attJob.isFixedRetainer && prs
                    ? ROUND2(prs.periodInvoicedTotal || 0)
                    : ROUND2(attJob.invoicedTotal || 0);
                const primaryLeftToInv =
                  attJob.isFixedRetainer && prs
                    ? ROUND2(prs.periodLeftToInvoice ?? Math.max(0, primaryBillable - primaryInvoiced))
                    : attJob.isVariableRetainer
                      ? Math.max(0, ROUND2(attJob.leftToInvoice ?? (primaryBillable - primaryInvoiced)))
                      : ROUND2(attJob.leftToInvoice ?? (primaryBillable - primaryInvoiced));
                const invoicedPct =
                  primaryBillable > 0
                    ? Math.min(100, Math.max(0, ROUND2((primaryInvoiced / primaryBillable) * 100)))
                    : prs?.isPeriodOverridden && primaryBillable === 0
                      ? 100
                      : 0;
                const canAdjustFixedPeriodFee = Boolean(
                  invoice.isPlaceholder && attJob.isFixedRetainer && attJob.type === "Confirmed" && prs
                );
                const isEditingThisRev = editingPeriodRevJobId === attJob.jobId;
                const siblingIds = invoice.siblingInvoiceIdsByJob?.[attJob.jobId] || [];
                const siblingInvoices = siblingIds
                  .map((sid) => allInvoicesById?.get(sid))
                  .filter(Boolean);
                const isThisEditing = isEditingSlot && editJobId === attJob.jobId;
                const isThisRemoving = removeConfirmJob === attJob.jobId;
                const canEditManualSlot = !isReadOnly && !isAccountingLocked;

                return (
                  <div
                    key={attJob.jobId}
                    style={{
                      border: "1px solid #cbd5e1",
                      borderRadius: "10px",
                      background: "#ffffff",
                      overflow: "hidden",
                      display: "flex",
                      flexDirection: "column",
                      flex: canFlexFitDesktop ? "0 1 auto" : "0 0 auto",
                      minHeight: canFlexFitDesktop ? 0 : "auto",
                    }}
                  >
                    {/* Job Summary Header */}
                    <div
                      style={{
                        padding: "12px 14px",
                        background: "#f8fafc",
                        borderBottom: "1px solid #e2e8f0",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "flex-start",
                        flexWrap: "wrap",
                        gap: "10px",
                      }}
                    >
                      <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                          <span style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0f172a" }}>
                            {attJob.displayJobName || attJob.jobName}
                          </span>
                          <span
                            style={{
                              padding: "1px 7px",
                              borderRadius: "10px",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: 700,
                              background: attJob.type === "Confirmed" ? "#dcfce7" : "#e0f2fe",
                              color: attJob.type === "Confirmed" ? "#166534" : "#0369a1",
                            }}
                          >
                            {attJob.type}
                          </span>
                          <span
                            style={{
                              padding: "1px 7px",
                              borderRadius: "4px",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: 600,
                              background: "#f1f5f9",
                              color: "#475569",
                            }}
                          >
                            {attJob.projectRetainer}
                          </span>
                          {(attJob.isFixedRetainer || attJob.isVariableRetainer) && attJob.linkedMonthFullLabel && (
                            <span
                              data-testid="attached-job-linked-month"
                              style={{
                                padding: "1px 8px",
                                borderRadius: "10px",
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                fontWeight: 700,
                                background: "#eff6ff",
                                color: "#0047AB",
                                border: "1px solid #bfdbfe",
                              }}
                            >
                              {attJob.linkedMonthFullLabel}
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
                          Client: <strong style={{ color: "#334155" }}>{formatClientNameDisplay(attJob.client)}</strong>
                          {(attJob.dateRangeLabel || attJob.startDate) && (
                            <span>
                              {" "}·{" "}
                              <PushedDateText
                                isPushed={Boolean(attJob.isDatePushed)}
                                iconSize={10}
                                tooltip={
                                  attJob.rawDateRangeLabel
                                    ? `Pushed forward from ${attJob.rawDateRangeLabel} based on pipeline past-date settings`
                                    : "Pushed forward based on pipeline past-date settings"
                                }
                              >
                                {attJob.dateRangeLabel ||
                                  `${formatInvoiceDateDdMmmYy(attJob.startDate)} – ${
                                    attJob.noEndDate ? "No end date" : formatInvoiceDateDdMmmYy(attJob.endDate)
                                  }`}
                              </PushedDateText>
                            </span>
                          )}
                          {(invoice.attachedJobs.length > 1 || Math.abs((attJob.allocatedNetAmount || 0) - (invoice.netAmount || 0)) > 0.05) && (
                            <span>
                              {" "}· Allocated on this job:{" "}
                              <strong style={{ color: "#0047AB" }}>
                                {fmtCurrency(attJob.allocatedNetAmount, currencySymbol, thousandsSeparator)}
                              </strong>
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Job Actions */}
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                        {onViewInJobs && (
                          <button
                            type="button"
                            onClick={() => onViewInJobs(attJob)}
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
                            {viewInJobsLabel}
                          </button>
                        )}
                        {canEditManualSlot && !isThisEditing && (
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => startEditingAttachedJob(attJob)}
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
                            Edit invoice
                          </button>
                        )}
                        {!isReadOnly && (invoice.isPlaceholder || effectiveCanAssign) && (
                          <>
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() => {
                                setPickerMode("move");
                                setPickerSourceJob(attJob);
                                setPickerSearch(normalizeEditableClientName(attJob.client));
                                setOverrunPrompt(null);
                              }}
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
                              Move to job
                            </button>
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() => setRemoveConfirmJob(isThisRemoving ? null : attJob.jobId)}
                              style={{
                                padding: "4px 9px",
                                borderRadius: "6px",
                                border: "1px solid #fecaca",
                                background: "#fef2f2",
                                color: "#b91c1c",
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                fontWeight: 600,
                                cursor: "pointer",
                              }}
                            >
                              Remove from job
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {/* Inline Remove Confirmation */}
                    {isThisRemoving && (
                      <div
                        style={{
                          padding: "10px 14px",
                          background: "#fef2f2",
                          borderBottom: "1px solid #fecaca",
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          flexWrap: "wrap",
                          gap: "8px",
                        }}
                      >
                        <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#991b1b", fontWeight: 600 }}>
                          {invoice.isPlaceholder
                            ? `Remove this placeholder invoice from "${attJob.displayJobName || attJob.jobName}"?`
                            : `Remove invoice ${cleanDisplayRef} from "${attJob.displayJobName || attJob.jobName}"?${isAccountingLocked ? " It will return to unassigned invoices." : ""}`}
                        </span>
                        <div style={{ display: "flex", gap: "8px" }}>
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => handleRemoveFromJob(attJob)}
                            style={{
                              padding: "5px 10px",
                              borderRadius: "6px",
                              border: "none",
                              background: "#dc2626",
                              color: "#ffffff",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 700,
                              cursor: "pointer",
                            }}
                          >
                            {actionBusy ? "Removing..." : "Confirm removal"}
                          </button>
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => setRemoveConfirmJob(null)}
                            style={{
                              padding: "5px 10px",
                              borderRadius: "6px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#475569",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 600,
                              cursor: "pointer",
                            }}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Inline Edit Panel */}
                    {isThisEditing && (
                      <div
                        style={{
                          padding: "12px 14px",
                          background: "#f8fbff",
                          borderBottom: "1px solid #bfdbfe",
                          display: "flex",
                          flexDirection: "column",
                          gap: "10px",
                        }}
                      >
                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB" }}>
                          {isAccountingLocked
                            ? "Edit payment terms (synced invoice number, amount and send date are managed in your accounting software)"
                            : "Edit invoice details"}
                        </div>
                        {(() => {
                          const isAutoEditLocked = Boolean(isPlaceholderInvoice(editRef, editStatus) && isAutoPlaceholder(editRef));
                          const autoLockTitle = isAutoEditLocked ? "Automatic placeholder. Click 'Placeholder - auto' to convert to a manual placeholder to edit." : undefined;
                          const fieldLockStyle = isAutoEditLocked ? { background: "#f1f5f9", color: "#64748b", cursor: "not-allowed" } : { background: "#ffffff" };
                          return (
                        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: "10px" }}>
                          {!isAccountingLocked && (
                            <>
                              <div>
                                <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                                  Invoice ref
                                </label>
                                {isAutoEditLocked ? (
                                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                    <PlaceholderPill
                                      isAuto={true}
                                      onToggle={() => setEditRef("")}
                                    />
                                  </div>
                                ) : (
                                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                    <input
                                      type="text"
                                      placeholder="Optional ref"
                                      value={editRef}
                                      onChange={(e) => setEditRef(e.target.value)}
                                      style={{ width: "100%", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", boxSizing: "border-box" }}
                                    />
                                    {isPlaceholderInvoice(editRef, editStatus) && (
                                      <PlaceholderPill
                                        isAuto={false}
                                        onToggle={() => setEditRef(generatePlaceholderInvoiceRef(editSendDate))}
                                      />
                                    )}
                                  </div>
                                )}
                              </div>
                              <div>
                                <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                                  Amount (excl. VAT)
                                </label>
                                <input
                                  type="number"
                                  step="0.01"
                                  value={editAmount}
                                  onChange={(e) => setEditAmount(e.target.value)}
                                  disabled={isAutoEditLocked}
                                  title={autoLockTitle}
                                  style={{ width: "100%", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", boxSizing: "border-box", ...fieldLockStyle }}
                                />
                              </div>
                              <div>
                                <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                                  Status
                                </label>
                                <select
                                  value={editStatus}
                                  onChange={(e) => setEditStatus(e.target.value)}
                                  disabled={isAutoEditLocked}
                                  title={autoLockTitle}
                                  style={{ width: "100%", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", boxSizing: "border-box", ...fieldLockStyle }}
                                >
                                  <option value="">None</option>
                                  <option value="Draft">Draft</option>
                                  <option value="Sent">Sent</option>
                                  <option value="Paid">Paid</option>
                                </select>
                              </div>
                              <div>
                                <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                                  Send date
                                </label>
                                <DateInput
                                  value={editSendDate}
                                  onChange={(e) => setEditSendDate(e.target.value)}
                                  disabled={isAutoEditLocked}
                                  title={autoLockTitle}
                                  style={{ width: "100%", padding: "5px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", boxSizing: "border-box", ...fieldLockStyle }}
                                />
                              </div>
                            </>
                          )}
                          <div>
                            <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                              Days to pay
                            </label>
                            <input
                              type="number"
                              min="0"
                              max="3650"
                              value={editDays}
                              onChange={(e) => setEditDays(e.target.value)}
                              disabled={isAutoEditLocked}
                              title={autoLockTitle}
                              style={{ width: "100%", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", boxSizing: "border-box", ...fieldLockStyle }}
                            />
                            {liveEditPreviewPaymentDate && (
                              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "3px" }}>
                                Expected payment: <strong>{formatInvoiceDateDdMmmYy(liveEditPreviewPaymentDate)}</strong>
                              </div>
                            )}
                          </div>
                        </div>
                          );
                        })()}
                        <div style={{ display: "flex", gap: "8px" }}>
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => handleSaveSlotEdits(attJob)}
                            style={{
                              padding: "6px 12px",
                              borderRadius: "6px",
                              border: "none",
                              background: "#0047AB",
                              color: "#ffffff",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 700,
                              cursor: "pointer",
                            }}
                          >
                            {actionBusy ? "Saving..." : "Save changes"}
                          </button>
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => setIsEditingSlot(false)}
                            style={{
                              padding: "6px 10px",
                              borderRadius: "6px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#475569",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 600,
                              cursor: "pointer",
                            }}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Job Financial Progress */}
                    <div
                      style={{
                        padding: "10px 12px",
                        display: "flex",
                        flexDirection: "column",
                        gap: "8px",
                        flex: canFlexFitDesktop ? "0 1 auto" : "0 0 auto",
                        minHeight: canFlexFitDesktop ? 0 : "auto",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", fontSize: "var(--pma-text-sm, 12px)", flexShrink: 0 }}>
                        <div style={{ display: "flex", gap: "14px", flexWrap: "wrap", alignItems: "center", color: "#475569" }}>
                          <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                            <span>
                              {primaryRevLabel}:{" "}
                              <strong style={{ color: "#0f172a" }}>
                                {fmtCurrency(primaryRev, currencySymbol, thousandsSeparator)}
                              </strong>
                            </span>
                            {attJob.isFixedRetainer && prs?.isPeriodOverridden && (
                              <span
                                title={`Custom retainer fee for ${prs.periodLabel} — differs from the retainer's default fee of ${fmtCurrency(prs.basePeriodRevenue, currencySymbol, thousandsSeparator)}${(prs.rowInterval || 1) > 1 ? "" : "/mo"}`}
                                style={{
                                  padding: "1px 7px",
                                  borderRadius: "10px",
                                  fontSize: "var(--pma-text-2xs, 10px)",
                                  fontWeight: 700,
                                  background: "#fef3c7",
                                  color: "#92400e",
                                  border: "1px solid #fde68a",
                                }}
                              >
                                {`Custom (default ${fmtCurrency(prs.basePeriodRevenue, currencySymbol, thousandsSeparator)}${(prs.rowInterval || 1) > 1 ? "" : "/mo"})`}
                              </span>
                            )}
                          </span>
                          {primaryRech > 0 && (
                            <span>
                              Recharged:{" "}
                              <strong style={{ color: "#0f172a" }}>
                                {fmtCurrency(primaryRech, currencySymbol, thousandsSeparator)}
                              </strong>
                            </span>
                          )}
                          <span>
                            Direct costs:{" "}
                            <strong style={{ color: "#0f172a" }}>
                              {fmtCurrency(primaryDc, currencySymbol, thousandsSeparator)}
                            </strong>
                          </span>
                        </div>
                        <div style={{ color: "#475569" }}>
                          Invoiced:{" "}
                          <strong style={{ color: "#0047AB" }}>
                            {fmtCurrency(primaryInvoiced, currencySymbol, thousandsSeparator)}
                          </strong>
                          {" · "}
                          Left to invoice:{" "}
                          <strong style={{ color: primaryLeftToInv > 0.01 ? "#b45309" : "#15803d" }}>
                            {fmtCurrency(primaryLeftToInv, currencySymbol, thousandsSeparator)}
                          </strong>
                        </div>
                      </div>
                      <div style={{ width: "100%", height: "6px", background: "#f1f5f9", borderRadius: "3px", overflow: "hidden", flexShrink: 0 }}>
                        <div
                          style={{
                            width: `${invoicedPct}%`,
                            height: "100%",
                            background: "#0047AB",
                          }}
                        />
                      </div>

                      {(td || (canAdjustFixedPeriodFee && !isReadOnly)) && (
                        <div
                          style={{
                            padding: "6px 10px",
                            borderRadius: "6px",
                            background: "#f8fafc",
                            border: "1px solid #e2e8f0",
                            display: "flex",
                            flexDirection: "column",
                            gap: "8px",
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            flexShrink: 0,
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", color: "#475569" }}>
                              {td ? (
                                <span>
                                  Retainer to date ({td.rangeLabel} · {td.monthCount} {td.monthCount === 1 ? "month" : "months"}):{" "}
                                  <strong style={{ color: "#0f172a" }}>
                                    {fmtCurrency(td.billableToDate, currencySymbol, thousandsSeparator)}
                                  </strong>{" "}
                                  expected ·{" "}
                                  <strong style={{ color: "#0047AB" }}>
                                    {fmtCurrency(td.invoicedToDate, currencySymbol, thousandsSeparator)}
                                  </strong>{" "}
                                  invoiced ·{" "}
                                  <strong style={{ color: td.leftToInvoiceToDate > 0.01 ? "#b45309" : "#15803d" }}>
                                    {fmtCurrency(td.leftToInvoiceToDate, currencySymbol, thousandsSeparator)}
                                  </strong>{" "}
                                  left to invoice
                                </span>
                              ) : attJob.isFixedRetainer && attJob.revNum > 0 ? (
                                <span>
                                  Scheduled monthly retainer fee:{" "}
                                  <strong style={{ color: "#0f172a" }}>
                                    {fmtCurrency(attJob.revNum, currencySymbol, thousandsSeparator)}/mo
                                  </strong>
                                </span>
                              ) : null}
                            </div>
                            {canAdjustFixedPeriodFee && !isReadOnly && (
                              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                                <button
                                  type="button"
                                  disabled={actionBusy}
                                  onClick={() => {
                                    setPeriodRevInput(String(prs.effectivePeriodRevenue ?? 0));
                                    setEditingPeriodRevJobId(isEditingThisRev ? null : attJob.jobId);
                                  }}
                                  style={{ background: "none", border: "none", padding: 0, color: "#0047AB", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer" }}
                                >
                                  {isEditingThisRev ? "Cancel" : "Adjust period fee"}
                                </button>
                                {prs.isPeriodOverridden && (
                                  <button
                                    type="button"
                                    disabled={actionBusy}
                                    onClick={() => handleSavePeriodRevenue(attJob, { resetToBase: true })}
                                    style={{ background: "none", border: "none", padding: 0, color: "#475569", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer", textDecoration: "underline" }}
                                  >
                                    Reset to {fmtCurrency(prs.basePeriodRevenue, currencySymbol, thousandsSeparator)}
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                          {canAdjustFixedPeriodFee && isEditingThisRev && (
                            <div style={{ display: "flex", alignItems: "flex-end", gap: "8px", flexWrap: "wrap", paddingTop: "6px", borderTop: "1px solid #e2e8f0" }}>
                              <div>
                                <label
                                  htmlFor={`portal-inv-period-rev-${attJob.jobId}`}
                                  style={{ display: "block", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#475569", marginBottom: "3px" }}
                                >
                                  Fee for {prs.periodLabel} (excl. VAT, £0 to pause)
                                </label>
                                <input
                                  id={`portal-inv-period-rev-${attJob.jobId}`}
                                  type="number"
                                  min="0"
                                  step="0.01"
                                  value={periodRevInput}
                                  onChange={(e) => setPeriodRevInput(e.target.value)}
                                  style={{ width: "145px", padding: "5px 8px", borderRadius: "6px", border: "1px solid #93c5fd", background: "#ffffff", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600 }}
                                />
                              </div>
                              <button
                                type="button"
                                disabled={actionBusy}
                                onClick={() => handleSavePeriodRevenue(attJob, { newAmount: 0 })}
                                style={{ padding: "5px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer" }}
                              >
                                Pause (£0.00)
                              </button>
                              <button
                                type="button"
                                disabled={actionBusy}
                                onClick={() => handleSavePeriodRevenue(attJob, { newAmount: periodRevInput })}
                                style={{ padding: "5px 12px", borderRadius: "6px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, cursor: "pointer" }}
                              >
                                {actionBusy ? "Saving..." : `Save ${prs.periodLabel} fee`}
                              </button>
                            </div>
                          )}
                        </div>
                      )}

                      {/* Sibling Invoices on This Job */}
                      {siblingInvoices.length > 0 && (
                        <div
                          style={{
                            marginTop: "2px",
                            display: "flex",
                            flexDirection: "column",
                            flex: canFlexFitDesktop ? "0 1 auto" : "0 0 auto",
                            minHeight: canFlexFitDesktop ? 0 : "auto",
                          }}
                        >
                          <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, color: "#475569", marginBottom: "5px", flexShrink: 0 }}>
                            Invoices on this job ({siblingInvoices.length})
                          </div>
                          <div
                            ref={(el) => {
                              if (el) jobInvoicesScrollRefs.current.set(attJob.jobId, el);
                              else jobInvoicesScrollRefs.current.delete(attJob.jobId);
                            }}
                            onWheel={() => {
                              userScrolledJobListRef.current = true;
                            }}
                            onTouchMove={() => {
                              userScrolledJobListRef.current = true;
                            }}
                            style={{
                              border: "1px solid #e2e8f0",
                              borderRadius: "6px",
                              flex: canFlexFitDesktop ? "0 1 auto" : "0 0 auto",
                              minHeight: canFlexFitDesktop && siblingInvoices.length > 2 ? "110px" : "auto",
                              maxHeight:
                                expandInnerListForOuterScroll && !mobileViewport
                                  ? "none"
                                  : canFlexFitDesktop
                                    ? "360px"
                                    : mobileViewport
                                      ? "240px"
                                      : "none",
                              overflowX: "auto",
                              overflowY:
                                expandInnerListForOuterScroll && !mobileViewport
                                  ? "visible"
                                  : canFlexFitDesktop || mobileViewport
                                    ? "auto"
                                    : "visible",
                              WebkitOverflowScrolling: "touch",
                              background: "#ffffff",
                            }}
                          >
                            <table style={{ width: "100%", minWidth: "500px", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)", tableLayout: "fixed" }}>
                              <thead>
                                <tr style={{ color: "#64748b", fontSize: "var(--pma-text-xs, 11px)" }}>
                                  <th style={{ position: "sticky", top: 0, zIndex: 2, background: "#f8fafc", borderBottom: "1px solid #e2e8f0", padding: "6px 10px", textAlign: "left", fontWeight: 600, width: "24%" }}>Invoice no.</th>
                                  <th style={{ position: "sticky", top: 0, zIndex: 2, background: "#f8fafc", borderBottom: "1px solid #e2e8f0", padding: "6px 10px", textAlign: "left", fontWeight: 600, width: "20%" }}>Status</th>
                                  <th style={{ position: "sticky", top: 0, zIndex: 2, background: "#f8fafc", borderBottom: "1px solid #e2e8f0", padding: "6px 10px", textAlign: "left", fontWeight: 600, width: "22%" }}>Send date</th>
                                  <th style={{ position: "sticky", top: 0, zIndex: 2, background: "#f8fafc", borderBottom: "1px solid #e2e8f0", padding: "6px 10px", textAlign: "right", fontWeight: 600, width: "20%", whiteSpace: "nowrap" }}>Amount (excl. VAT)</th>
                                  <th style={{ position: "sticky", top: 0, zIndex: 2, background: "#f8fafc", borderBottom: "1px solid #e2e8f0", padding: "6px 10px", textAlign: "right", fontWeight: 600, width: "14%" }} aria-label="Action" />
                                </tr>
                              </thead>
                              <tbody>
                                {siblingInvoices.map((sib, sIdx) => {
                                  const isCurrent = sib.id === invoice.id;
                                  const sibPill = getStatusPill(sib.status === "None" ? "" : sib.status);
                                  const cleanSibRef = String(sib.displayRef || "").replace(/^#/, "");
                                  return (
                                    <tr
                                      key={sib.id}
                                      ref={
                                        isCurrent
                                          ? (el) => {
                                              if (el) activeInvoiceRowRefs.current.set(attJob.jobId, el);
                                              else activeInvoiceRowRefs.current.delete(attJob.jobId);
                                            }
                                          : undefined
                                      }
                                      onClick={() => {
                                        if (!isCurrent) onSelectInvoice?.(sib);
                                      }}
                                      style={{
                                        borderBottom: sIdx === siblingInvoices.length - 1 ? "none" : "1px solid #e2e8f0",
                                        background: "#ffffff",
                                        cursor: isCurrent ? "default" : "pointer",
                                      }}
                                      onMouseEnter={(e) => {
                                        if (!isCurrent) e.currentTarget.style.backgroundColor = "#f8fafc";
                                      }}
                                      onMouseLeave={(e) => {
                                        e.currentTarget.style.backgroundColor = "#ffffff";
                                      }}
                                    >
                                      <td style={{ padding: "8px 10px", verticalAlign: "middle" }}>
                                        {sib.isPlaceholder ? (
                                          <span
                                            style={{
                                              display: "inline-flex",
                                              alignItems: "center",
                                              padding: "2px 8px",
                                              borderRadius: "12px",
                                              fontSize: "var(--pma-text-xs, 11px)",
                                              fontWeight: 600,
                                              background: "#f5f3ff",
                                              color: "#6b21a8",
                                              border: "1px solid #ddd6fe",
                                              lineHeight: 1.3,
                                              whiteSpace: "nowrap",
                                            }}
                                          >
                                            Placeholder
                                          </span>
                                        ) : (
                                          <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0f172a" }}>
                                            {cleanSibRef}
                                          </span>
                                        )}
                                      </td>
                                      <td style={{ padding: "8px 10px", verticalAlign: "middle" }}>
                                        <span
                                          style={{
                                            ...sibPill,
                                            display: "inline-block",
                                            padding: "1px 7px",
                                            borderRadius: "10px",
                                            fontSize: "var(--pma-text-2xs, 10.5px)",
                                            fontWeight: 600,
                                            whiteSpace: "nowrap",
                                          }}
                                        >
                                          {sib.status}
                                        </span>
                                      </td>
                                      <td style={{ padding: "8px 10px", verticalAlign: "middle", color: "#475569", whiteSpace: "nowrap" }}>
                                        {formatInvoiceDateDdMmmYy(sib.sendDate)}
                                      </td>
                                      <td
                                        style={{
                                          padding: "8px 10px",
                                          verticalAlign: "middle",
                                          textAlign: "right",
                                          fontSize: "var(--pma-text-sm, 12.5px)",
                                          fontWeight: 700,
                                          color: "#0f172a",
                                          fontVariantNumeric: "tabular-nums",
                                          whiteSpace: "nowrap",
                                        }}
                                      >
                                        {fmtCurrency(sib.netAmount, currencySymbol, thousandsSeparator)}
                                      </td>
                                      <td style={{ padding: "8px 10px", verticalAlign: "middle", textAlign: "right", whiteSpace: "nowrap" }}>
                                        {isCurrent ? (
                                          <span
                                            style={{
                                              display: "inline-block",
                                              padding: "1px 7px",
                                              borderRadius: "10px",
                                              fontSize: "var(--pma-text-2xs, 10.5px)",
                                              fontWeight: 600,
                                              background: "#f1f5f9",
                                              color: "#64748b",
                                              border: "1px solid #e2e8f0",
                                            }}
                                          >
                                            Viewing
                                          </span>
                                        ) : (
                                          <button
                                            type="button"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              onSelectInvoice?.(sib);
                                            }}
                                            style={{
                                              background: "transparent",
                                              border: "none",
                                              padding: 0,
                                              fontSize: "var(--pma-text-xs, 11.5px)",
                                              color: "#0047AB",
                                              fontWeight: 600,
                                              cursor: "pointer",
                                            }}
                                          >
                                            View →
                                          </button>
                                        )}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Line-by-line breakdown (positioned below Attached job) */}
          {!invoice.isPlaceholder && (
            <div
              style={{
                background: "#ffffff",
                border: "1px solid #e2e8f0",
                borderRadius: "8px",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  padding: "8px 12px",
                  background: "#f8fafc",
                  borderBottom: "1px solid #e2e8f0",
                }}
              >
                <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0f172a" }}>
                  Line-by-line breakdown
                </span>
                {lineItems.length > 0 && (
                  <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                    {lineItems.length} {lineItems.length === 1 ? "line" : "lines"}
                  </span>
                )}
              </div>

              {detailLoading ? (
                <div style={{ padding: "12px", display: "flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#1e40af" }}>
                  <Spinner size={14} color="#2563eb" />
                  <span>Loading invoice lines...</span>
                </div>
              ) : detailError ? (
                <div style={{ padding: "10px 12px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#991b1b" }}>
                  {detailError}
                </div>
              ) : lineItems.length > 0 ? (
                <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
                  <table style={{ width: "100%", minWidth: "460px", borderCollapse: "collapse", fontSize: "var(--pma-text-sm, 12.5px)", textAlign: "left" }}>
                    <thead>
                      <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#64748b", fontSize: "var(--pma-text-xs, 11px)" }}>
                        <th style={{ padding: "7px 10px", width: "28px", fontWeight: 600 }}>#</th>
                        <th style={{ padding: "7px 10px", fontWeight: 600 }}>Description</th>
                        <th style={{ padding: "7px 10px", fontWeight: 600 }}>Account / category</th>
                        <th style={{ padding: "7px 10px", textAlign: "right", fontWeight: 600, whiteSpace: "nowrap" }}>
                          Amount (excl. VAT)
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {lineItems.map((li, idx) => {
                        const amtBase = Number(li?.amountGbp ?? li?.amount) || 0;
                        const amtNative = Number(li?.amount ?? li?.amountGbp) || 0;
                        const acctLabel =
                          li.accountCode && li.accountName
                            ? `${li.accountCode} · ${li.accountName}`
                            : li.accountName || li.accountCode || "—";
                        return (
                          <tr
                            key={idx}
                            style={{
                              borderBottom: idx === lineItems.length - 1 ? "none" : "1px solid #f1f5f9",
                              background: li.isRecharged ? "#f8fbff" : "#ffffff",
                            }}
                          >
                            <td style={{ padding: "8px 10px", color: "#94a3b8", verticalAlign: "top" }}>{idx + 1}</td>
                            <td style={{ padding: "8px 10px", color: "#0f172a", verticalAlign: "top", wordBreak: "break-word" }}>
                              <div style={{ fontWeight: 500 }}>{li.description || "(No description)"}</div>
                              {li.isRecharged && (
                                <span
                                  style={{
                                    display: "inline-block",
                                    marginTop: "3px",
                                    padding: "1px 6px",
                                    borderRadius: "10px",
                                    fontSize: "var(--pma-text-2xs, 10px)",
                                    fontWeight: 600,
                                    background: "#dbeafe",
                                    color: "#1d4ed8",
                                  }}
                                >
                                  Recharged
                                </span>
                              )}
                            </td>
                            <td style={{ padding: "8px 10px", color: "#64748b", verticalAlign: "top", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                              {acctLabel}
                            </td>
                            <td style={{ padding: "8px 10px", textAlign: "right", fontWeight: 600, color: "#0f172a", verticalAlign: "top", whiteSpace: "nowrap" }}>
                              {isForeign && li.amount !== undefined ? (
                                <div>
                                  <div>{fmtCurrency(amtNative, nativeSym, thousandsSeparator)}</div>
                                  <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", fontWeight: 500 }}>
                                    {fmtCurrency(amtBase, currencySymbol, thousandsSeparator)}
                                  </div>
                                </div>
                              ) : (
                                fmtCurrency(amtBase, currencySymbol, thousandsSeparator)
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    {lineItems.length > 1 && (
                      <tfoot>
                        <tr style={{ background: "#f8fafc", borderTop: "1px solid #e2e8f0" }}>
                          <td colSpan={3} style={{ padding: "8px 10px", fontWeight: 700, color: "#334155", textAlign: "right" }}>
                            Line items total (excl. VAT)
                          </td>
                          <td style={{ padding: "8px 10px", textAlign: "right", fontWeight: 700, color: "#0f172a", whiteSpace: "nowrap" }}>
                            {isForeign ? (
                              <div>
                                <div>{fmtCurrency(lineItemsTotalNative, nativeSym, thousandsSeparator)}</div>
                                <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", fontWeight: 600 }}>
                                  {fmtCurrency(lineItemsTotalGbp, currencySymbol, thousandsSeparator)}
                                </div>
                              </div>
                            ) : (
                              fmtCurrency(lineItemsTotalGbp, currencySymbol, thousandsSeparator)
                            )}
                          </td>
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>
              ) : (
                <div style={{ padding: "12px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", textAlign: "center" }}>
                  No accounting line breakdown was found for this invoice.
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            padding: mobileViewport ? "10px 16px" : "8px 18px",
            borderTop: "1px solid #e2e8f0",
            background: "#f8fafc",
            flexShrink: 0,
          }}
        >
          <button
            type="button"
            onClick={() => onClose?.()}
            style={{
              padding: "8px 18px",
              background: "#ffffff",
              border: "1px solid #cbd5e1",
              borderRadius: "6px",
              cursor: "pointer",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: 600,
              color: "#334155",
            }}
          >
            Close
          </button>
        </div>
      </div>

      {showNewJobModal && (
        <InvoicesNewJobModal
          newJobData={{
            inv: {
              invoiceNo: invoice.invoiceNo || "",
              client: normalizeEditableClientName(invoice.client),
              job: invoice.accountingJobHint || invoice.reference || "",
              amount: invoice.netAmount,
              vatAmount: invoice.vatAmount,
              sentDate: invoice.sendDate ? toSheetDateFormat(invoice.sendDate) : "",
              dueDate: invoice.accountingDueDate ? toSheetDateFormat(invoice.accountingDueDate) : "",
              daysToPay: invoice.daysToPay ?? 30,
              status: invoice.status || "",
              isCreditNote: Boolean(invoice.isCreditNote),
              detectedRechargedAmount: invoice.rechargedAmount || 0,
            },
          }}
          invoicesClient={{
            clientId,
            clientName,
            defaultDaysToPay: 30,
          }}
          surface={isSysAdmin || effectiveCanAssign ? "portal" : "portal"}
          currencySymbol={currencySymbol}
          zIndex={Math.max(10060, (Number(zIndex) || 10050) + 10)}
          onClose={() => setShowNewJobModal(false)}
          onMarkPullPending={() => {}}
          onSuccess={async () => {
            setShowNewJobModal(false);
            setActionSuccess("Job created and invoice assigned.");
            await onMutated?.();
          }}
        />
      )}

      {placeholderChoicePrompt && (
        <PlaceholderChoiceModal
          isOpen={true}
          type="invoice"
          job={placeholderChoicePrompt.candidate.job}
          itemToPlace={{
            invoiceNo: invoice.rawAccountingInvoiceNo || invoice.invoiceNo || "",
            amount: invoice.netAmount,
            ref: invoice.invoiceNo || "",
          }}
          manualPlaceholders={placeholderChoicePrompt.manualPlaceholders}
          onReplaceManual={(chosen) => {
            const ctx = placeholderChoicePrompt;
            setPlaceholderChoicePrompt(null);
            proceedAfterPlaceholderCheck(ctx.candidate, {
              replacePlaceholderSlot: {
                invoiceUuid: chosen.invoiceUuid || chosen.uuid || null,
                slotIndex: chosen.slotIndex ?? null,
                slotNum: chosen.slotNumber || chosen.slotNum || 1,
                rowNumber: chosen.rowNumber || chosen.rowNum || null,
                ref: chosen.ref || "",
                amount: chosen.amount,
                allowReplaceBlankStatusRef: Boolean(chosen._isBlankStatusRef),
              },
              keepManualPlaceholders: true,
            });
          }}
          onUseAuto={() => {
            const ctx = placeholderChoicePrompt;
            setPlaceholderChoicePrompt(null);
            proceedAfterPlaceholderCheck(ctx.candidate, {
              replacePlaceholderSlot: null,
              keepManualPlaceholders: true,
            });
          }}
          onClose={() => setPlaceholderChoicePrompt(null)}
        />
      )}
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
