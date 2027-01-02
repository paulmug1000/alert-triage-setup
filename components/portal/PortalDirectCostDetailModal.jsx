import React, { useState, useEffect, useLayoutEffect, useMemo, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../utils/searchHelpers";
import { useModalEscape } from "../../hooks/useModalEscape";
import Spinner from "../Spinner";
import DateInput from "../DateInput";
import DeferredSearchInput from "../DeferredSearchInput";
import { toast } from "../../utils/toastManager";
import PlaceholderPill, { generatePlaceholderExpenseId, isAutoPlaceholder } from "../PlaceholderPill";
import PlaceholderChoiceModal from "../PlaceholderChoiceModal";
import { ExpenseDetailsContent } from "../ExpenseDetailsModal";
import MonthlyContractorCostsGrid from "../inbox/MonthlyContractorCostsGrid";
import ExpenseDetailsModal from "../ExpenseDetailsModal";
import AddContractorModal from "./AddContractorModal";
import PulseNoteTrigger from "./PulseNoteTrigger";
import DirectCostPaymentTimingSection from "./directCosts/DirectCostPaymentTimingSection";
import PaymentTranchesSection from "./PaymentTranchesSection";
import BillLineSplitterPanel from "./directCosts/BillLineSplitterPanel";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { PushedDateText } from "../PushedDateIndicator";
import { formatClientNameDisplay, normalizeEditableClientName } from "../../utils/noClientNameHelpers";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { resolveEffectiveContractorMonthState } from "../outgoings/ContractorsRoleExtensions";
import { formatMoney as formatDeepMoney, parseMoney } from "../../services/deepDiveHelper";
import {
  EXPENSE_STATUS_OPTIONS,
  canonicalizeExpenseStatus,
  getStatusPill,
  isPlaceholderExpense,
  sanitizeSpreadsheetTerms,
  toInputDateFormat,
  toSheetDateFormat,
  parseLocaleNumberInput,
} from "../../utils/helpers";
import {
  addDaysToYmd,
  buildDirectCostsByMonthGroups,
  formatInvoiceDateDdMmmYy,
  normalizeDirectCostAppIdKey,
  parseInvoiceDateToYmd,
} from "../../utils/portalDirectCostsHelpers";
import {
  isContractorCategoryHeader,
  resolveContractorCategoryName,
} from "../../utils/contractorCategoriesHelpers";
import { evaluateRetainerDirectCostPlacementPrompt } from "../../utils/retainerPlacementPromptHelpers";
import { computeReplacedBlankForecastDeduction } from "../../utils/jobItemsHelpers";
import {
  scoreOptionAJobCandidate,
  getPotentialMatchBadgeThreshold,
  findTopMonthlyContractorMatch,
} from "../../utils/invoiceJobMatchScoring";
import {
  buildJobExpenseNoteKey,
  buildJobExpenseNoteLabel,
  buildJobNoteKey,
  normalizeAmountFingerprint,
  normalizeDateFingerprint,
} from "../../utils/pulseNotesKeys";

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

function extractPlaceholderPeriodSuffix(sib) {
  const raw = String(sib?.displayDescription || "").trim();
  const match = /\(([^()]+)\)\s*$/.exec(raw);
  return match ? match[1].trim() : "";
}

function resolveJobCommittedDirectCosts(job, thousandsSep = ",") {
  if (!job || !Array.isArray(job.directExpenses)) return 0;
  let total = 0;
  for (const exp of job.directExpenses) {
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

export default function PortalDirectCostDetailModal({
  isOpen,
  item,
  allItemsById,
  jobsById,
  monthlyContractors = [],
  availableContractorMonths = [],
  directCostsMode = "Pass-through",
  clientId,
  clientName,
  currencySymbol = "£",
  thousandsSeparator = ",",
  hasAccountingIntegration = false,
  isReadOnly = false,
  isAdmin = false,
  canAssign = false,
  isSysAdmin = false,
  hasCash = true,
  onClose,
  onSelectItem,
  onViewInJobs,
  viewInJobsLabel = "View in jobs →",
  onMutated,
  zIndex = 10050,
}) {
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const { openNotes, getEntitySummary } = usePulseNotes();

  // Job picker sub-views: null | "assign" | "move"
  const [pickerMode, setPickerMode] = useState(null);
  const [pickerSourceJob, setPickerSourceJob] = useState(null);
  const [pickerSearch, setPickerSearch] = useState("");
  const [overrunPrompt, setOverrunPrompt] = useState(null);
  const [placeholderChoicePrompt, setPlaceholderChoicePrompt] = useState(null);
  const [removeConfirmJob, setRemoveConfirmJob] = useState(null);
  const [deleteConfirmJob, setDeleteConfirmJob] = useState(null);
  const [ignoreConfirmOpen, setIgnoreConfirmOpen] = useState(false);
  const [ignoreReasonInput, setIgnoreReasonInput] = useState("");
  const canAssignCosts = Boolean(!isReadOnly && canAssign);
  const effectiveSysAdmin = Boolean(!isReadOnly && (isSysAdmin || isAdmin));

  // Contractors-mode: assign unassigned bill to a Monthly contractor row
  const [showContractorPicker, setShowContractorPicker] = useState(false);
  const [selectedContractorUuid, setSelectedContractorUuid] = useState("");
  const [selectedContractorYm, setSelectedContractorYm] = useState("");
  const [contractorReplaceMode, setContractorReplaceMode] = useState("replace"); // "replace" | "append"
  const [showContractorCostsGrid, setShowContractorCostsGrid] = useState(false);
  const [inspectContractorBillTarget, setInspectContractorBillTarget] = useState(null);
  const [showAddContractorModal, setShowAddContractorModal] = useState(false);

  // Inline edit state for Days to pay & manual/placeholder expense slots
  const [isEditingDaysToPay, setIsEditingDaysToPay] = useState(false);
  const [isEditingSlot, setIsEditingSlot] = useState(false);
  const [editingPeriodBudgetJobId, setEditingPeriodBudgetJobId] = useState(null);
  const [periodBudgetInput, setPeriodBudgetInput] = useState("");
  const [editJobId, setEditJobId] = useState("");
  const [editDesc, setEditDesc] = useState("");
  const [editAmount, setEditAmount] = useState("");
  const [editVat, setEditVat] = useState("Yes");
  const [editRecDate, setEditRecDate] = useState("");
  const [editDays, setEditDays] = useState("30");
  const [editStatus, setEditStatus] = useState("");
  const [editAppId, setEditAppId] = useState("");

  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionSuccess, setActionSuccess] = useState("");
  const [expandInnerListForOuterScroll, setExpandInnerListForOuterScroll] = useState(false);
  const editDaysBaselineRef = useRef("");
  const editSlotBaselineRef = useRef("");
  const modalBodyRef = useRef(null);
  const userScrolledJobListRef = useRef(false);
  const jobCostsScrollRefs = useRef(new Map());
  const activeMonthHeaderRefs = useRef(new Map());

  const isContractorsMode = directCostsMode === "Contractors";

  const resetTransientStates = useCallback(() => {
    setPickerMode(null);
    setPickerSourceJob(null);
    setPickerSearch("");
    setOverrunPrompt(null);
    setRemoveConfirmJob(null);
    setDeleteConfirmJob(null);
    setPlaceholderChoicePrompt(null);
    setShowAddContractorModal(false);
    setIgnoreConfirmOpen(false);
    setIgnoreReasonInput("");
    setShowContractorPicker(false);
    setShowContractorCostsGrid(false);
    setInspectContractorBillTarget(null);
    setIsEditingDaysToPay(false);
    setIsEditingSlot(false);
    setEditingPeriodBudgetJobId(null);
    setPeriodBudgetInput("");
    setExpandInnerListForOuterScroll(false);
    userScrolledJobListRef.current = false;
    setActionError("");
    setActionSuccess("");
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    resetTransientStates();
  }, [isOpen, item?.id, resetTransientStates]);

  const canFlexFitDesktop = Boolean(
    !mobileViewport &&
    !expandInnerListForOuterScroll &&
    item?.attachedJobs?.length === 1 &&
    !pickerMode &&
    !showContractorPicker &&
    !isEditingDaysToPay &&
    !isEditingSlot &&
    !editingPeriodBudgetJobId &&
    !removeConfirmJob &&
    !deleteConfirmJob
  );

  useLayoutEffect(() => {
    if (!isOpen || !item?.id) return undefined;
    const alignActiveMonth = () => {
      for (const [jobId, containerEl] of jobCostsScrollRefs.current.entries()) {
        const monthHeaderEl = activeMonthHeaderRefs.current.get(jobId);
        if (!containerEl || !monthHeaderEl) continue;
        if (containerEl.scrollHeight <= containerEl.clientHeight + 1) continue;
        const theadEl = containerEl.querySelector("thead");
        const theadHeight = theadEl ? theadEl.getBoundingClientRect().height : 0;
        const delta = monthHeaderEl.getBoundingClientRect().top - containerEl.getBoundingClientRect().top;
        containerEl.scrollTop = Math.max(0, Math.round(containerEl.scrollTop + delta - theadHeight));
      }
      if (
        canFlexFitDesktop &&
        modalBodyRef.current &&
        modalBodyRef.current.scrollHeight > modalBodyRef.current.clientHeight + 4
      ) {
        setExpandInnerListForOuterScroll(true);
      }
    };
    alignActiveMonth();
    if (typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(() => {
      if (!userScrolledJobListRef.current) {
        alignActiveMonth();
      } else if (
        canFlexFitDesktop &&
        modalBodyRef.current &&
        modalBodyRef.current.scrollHeight > modalBodyRef.current.clientHeight + 4
      ) {
        setExpandInnerListForOuterScroll(true);
      }
    });
    if (modalBodyRef.current) ro.observe(modalBodyRef.current);
    for (const containerEl of jobCostsScrollRefs.current.values()) {
      if (containerEl) ro.observe(containerEl);
    }
    return () => ro.disconnect();
  }, [isOpen, item?.id, canFlexFitDesktop]);

  const selectableMonthlyContractors = useMemo(
    () => (monthlyContractors || []).filter((c) => !isContractorCategoryHeader(c)),
    [monthlyContractors]
  );

  const groupedMonthlyContractors = useMemo(() => {
    const hasCats = selectableMonthlyContractors.some((c) => resolveContractorCategoryName(c) !== "");
    if (!hasCats) return null;
    const groups = new Map();
    for (const c of selectableMonthlyContractors) {
      const label = resolveContractorCategoryName(c) || "Uncategorised";
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push(c);
    }
    return [...groups.entries()];
  }, [selectableMonthlyContractors]);

  // Initialize defaults when opening Monthly Contractor picker
  const openContractorAssignmentPanel = useCallback(() => {
    const fuzzy =
      findTopMonthlyContractorMatch(
        selectableMonthlyContractors,
        item?.supplier || "",
        item?.displayDescription || item?.description || ""
      )?.contractor || null;
    const defaultContractor = fuzzy || selectableMonthlyContractors[0] || null;
    setSelectedContractorUuid(defaultContractor?.outgoingItemUuid || "");

    const recYm = item?.recDate ? item.recDate.slice(0, 7) : "";
    const matchingMonth = availableContractorMonths.find((m) => m.ym === recYm && (!m.isReconciled || isAdmin));
    const firstEditableMonth = availableContractorMonths.find((m) => !m.isReconciled || isAdmin);
    setSelectedContractorYm(matchingMonth?.ym || firstEditableMonth?.ym || availableContractorMonths[0]?.ym || "");
    setContractorReplaceMode("replace");
    setPickerMode(null);
    setOverrunPrompt(null);
    setActionError("");
    setShowContractorCostsGrid(false);
    setShowContractorPicker(true);
  }, [selectableMonthlyContractors, availableContractorMonths, item, isAdmin]);

  const isDaysDirty = Boolean(
    isEditingDaysToPay && String(editDays ?? "") !== editDaysBaselineRef.current
  );
  const isSlotDirty = Boolean(
    isEditingSlot &&
      JSON.stringify({
        editJobId,
        editDesc,
        editAmount,
        editVat,
        editRecDate,
        editDays,
        editStatus,
        editAppId,
      }) !== editSlotBaselineRef.current
  );

  useModalEscape(Boolean(isOpen && item), () => onClose?.(), {
    isSaving: Boolean(actionBusy),
    hasUnsavedChanges: isDaysDirty || isSlotDirty,
    onBeforeEscape: () => {
      if (inspectContractorBillTarget) {
        setInspectContractorBillTarget(null);
        return true;
      }
      if (placeholderChoicePrompt) {
        setPlaceholderChoicePrompt(null);
        return true;
      }
      if (overrunPrompt) {
        setOverrunPrompt(null);
        return true;
      }
      if (pickerMode) {
        setPickerMode(null);
        setOverrunPrompt(null);
        return true;
      }
      if (showContractorPicker) {
        setShowContractorPicker(false);
        return true;
      }
      if (removeConfirmJob) {
        setRemoveConfirmJob(null);
        return true;
      }
      if (deleteConfirmJob) {
        setDeleteConfirmJob(null);
        return true;
      }
      if (ignoreConfirmOpen) {
        setIgnoreConfirmOpen(false);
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
      if (editingPeriodBudgetJobId) {
        setEditingPeriodBudgetJobId(null);
        return true;
      }
      return false;
    },
  });

  const candidateConfirmedJobs = useMemo(() => {
    const allJobs = Object.values(jobsById || {});
    const parsedSearch = compileSearchQuery(pickerSearch);
    const excludeJobIds = new Set((item?.attachedJobs || []).map((aj) => aj.jobId));
    return allJobs
      .filter((j) => {
        if (!j || j.type !== "Confirmed") return false;
        if (pickerMode === "move" && excludeJobIds.has(j.id)) return false;
        if (parsedSearch.isEmpty) return true;
        return matchesCompiledSearchQuery([j.client, j.jobName, j.projectCode], parsedSearch);
      })
      .map((j) => ({
        job: j,
        score: scoreOptionAJobCandidate("directCost", item, j, { thousandsSeparator }),
        committedSoFar: resolveJobCommittedDirectCosts(j, thousandsSeparator),
        budget: ROUND2(Number.isFinite(Number(j.dcNum)) ? Number(j.dcNum) : (parseMoney(j.directCosts, thousandsSeparator) || 0)),
      }))
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return String(a.job.jobName || "").localeCompare(String(b.job.jobName || ""));
      });
  }, [jobsById, pickerSearch, item, pickerMode, thousandsSeparator]);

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
    const nextDesc = String(primarySlot.desc || "");
    const nextAmount = String(primarySlot.amount ?? item?.netAmount ?? "");
    const nextVat = String(primarySlot.vat || "Yes") === "No" ? "No" : "Yes";
    const nextRecDate = toInputDateFormat(primarySlot.recDate || item?.recDate || "");
    const nextDays = String(primarySlot.days ?? item?.termsDays ?? 30);
    const nextStatus = canonicalizeExpenseStatus(primarySlot.status || "") || "";
    const nextAppId = String(primarySlot.appId || "");

    setEditJobId(nextJobId);
    setEditDesc(nextDesc);
    setEditAmount(nextAmount);
    setEditVat(nextVat);
    setEditRecDate(nextRecDate);
    setEditDays(nextDays);
    setEditStatus(nextStatus);
    setEditAppId(nextAppId);
    editSlotBaselineRef.current = JSON.stringify({
      editJobId: nextJobId,
      editDesc: nextDesc,
      editAmount: nextAmount,
      editVat: nextVat,
      editRecDate: nextRecDate,
      editDays: nextDays,
      editStatus: nextStatus,
      editAppId: nextAppId,
    });
    setIsEditingDaysToPay(false);
    setIsEditingSlot(true);
    setActionError("");
    setActionSuccess("");
  }, [isReadOnly, item]);

  const handleStartEditDaysToPay = useCallback(() => {
    if (!item || isReadOnly) return;
    const primaryAtt = item.attachedJobs?.[0];
    if (!primaryAtt) return;
    const balanceSlot = primaryAtt.slots?.find((s) => String(s.status || "").toLowerCase().includes("balance"));
    const primarySlot = balanceSlot || primaryAtt.slots?.[0];
    const nextDays = String(primarySlot?.days ?? item.termsDays ?? item.daysToPay ?? 30);
    setEditDays(nextDays);
    editDaysBaselineRef.current = nextDays;
    setIsEditingSlot(false);
    setIsEditingDaysToPay(true);
    setActionError("");
    setActionSuccess("");
  }, [isReadOnly, item]);

  const handleSaveDaysToPay = async () => {
    const attached = item?.attachedJobs || [];
    if (attached.length === 0) {
      setActionError("Unable to locate an attached job to save days to pay.");
      return;
    }

    const parsedDaysNum = parseInt(String(editDays).trim(), 10);
    const cleanDaysStr =
      Number.isFinite(parsedDaysNum) && parsedDaysNum >= 0 && parsedDaysNum <= 3650
        ? String(parsedDaysNum)
        : "30";

    const slotsByJobId = new Map();
    for (const attJob of attached) {
      const rawJob = jobsById?.[attJob.jobId];
      if (!rawJob) continue;
      if (!slotsByJobId.has(attJob.jobId)) {
        slotsByJobId.set(attJob.jobId, { rawJob, indices: new Set() });
      }
      const entry = slotsByJobId.get(attJob.jobId);
      const balanceSlot = attJob.slots?.find((s) => String(s.status || "").toLowerCase().includes("balance"));
      const targetSlot = balanceSlot || attJob.slots?.[0];
      if (targetSlot && Number.isInteger(targetSlot.slotIndex)) {
        entry.indices.add(targetSlot.slotIndex);
      }
    }

    if (slotsByJobId.size === 0) {
      setActionError("Unable to locate the attached job to save changes.");
      return;
    }

    setActionBusy(true);
    setActionError("");
    try {
      for (const { rawJob, indices } of slotsByJobId.values()) {
        if (indices.size === 0) continue;
        const updatedExps = (rawJob.directExpenses || []).map((slot, idx) =>
          indices.has(idx) ? { ...slot, days: cleanDaysStr } : slot
        );
        const res = await fetch("/api/portal/save-job", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId,
            clientName,
            job: {
              ...rawJob,
              directExpenses: updatedExps,
            },
          }),
        });
        const resData = await res.json().catch(() => ({}));
        if (!res.ok || !resData?.success) {
          throw new Error(resData?.error || "Failed to update days to pay.");
        }
      }
      setIsEditingDaysToPay(false);
      setActionSuccess("Days to pay updated.");
      await onMutated?.();
    } catch (err) {
      setActionError(sanitizeSpreadsheetTerms(err?.message || "Failed to update days to pay."));
    } finally {
      setActionBusy(false);
    }
  };

  const handleSavePeriodDirectCostBudget = async (attJob, { newAmount = undefined, resetToBase = false } = {}) => {
    const ps = attJob?.matchedPeriodSummary;
    if (!attJob || !ps || isReadOnly) return;

    let parsedAmount = 0;
    if (!resetToBase) {
      const cleaned = parseLocaleNumberInput(newAmount, thousandsSeparator);
      if (!Number.isFinite(cleaned) || cleaned < 0) {
        setActionError("Please enter a valid non-negative direct cost budget.");
        return;
      }
      parsedAmount = ROUND2(cleaned);
    }

    setActionBusy(true);
    setActionError("");
    try {
      const requestBody = attJob.isVariableRetainer
        ? {
            action: "update_variable_retainer_month",
            clientId,
            clientName,
            jobUuid: attJob.jobUuid || null,
            rowNumber: attJob.rowNumber ?? null,
            directCosts: resetToBase ? ROUND2(ps.basePeriodBudget ?? 0) : parsedAmount,
          }
        : {
            action: "update_fixed_retainer_period_direct_cost",
            clientId,
            clientName,
            jobUuid: attJob.jobUuid || null,
            retainerSeriesId: attJob.retainerSeriesId || null,
            retainerPeriodId: ps.retainerPeriodId || null,
            periodIndex: ps.periodIndex,
            rowOffset: ps.rowOffset,
            periodYm: ps.periodYm || "",
            ...(resetToBase ? { resetToBase: true } : { newPeriodDirectCosts: parsedAmount }),
          };
      const res = await fetch("/api/portal/save-job", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData?.success) {
        throw new Error(resData?.error || "Failed to update period direct cost budget.");
      }
      setEditingPeriodBudgetJobId(null);
      setDeleteConfirmJob(null);
      setIsEditingSlot(false);
      setActionSuccess(
        resetToBase
          ? `Reset ${ps.periodLabel} direct cost budget to ${fmtCurrency(ps.basePeriodBudget, currencySymbol, thousandsSeparator)}.`
          : `Updated ${ps.periodLabel} direct cost budget to ${fmtCurrency(parsedAmount, currencySymbol, thousandsSeparator)}.`
      );
      await onMutated?.();
    } catch (err) {
      setActionError(sanitizeSpreadsheetTerms(err?.message || "Failed to update period direct cost budget."));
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
      hasAccountingIntegration && !item.isPlaceholder && item.hasAccountingMatch
    );
    const balanceSlot = attJob.slots?.find((s) => String(s.status || "").toLowerCase().includes("balance"));
    const targetSlot = balanceSlot || attJob.slots?.[0];
    if (!targetSlot) return;

    const updatedExps = (rawJob.directExpenses || []).map((slot, idx) => {
      if (idx !== targetSlot.slotIndex) return slot;
      if (isAccountingLocked) {
        return {
          ...slot,
          days: String(editDays).trim() || "30",
        };
      }
      return {
        ...slot,
        desc: editDesc,
        amount: editAmount,
        vat: editVat,
        recDate: editRecDate ? toSheetDateFormat(editRecDate) : "",
        days: String(editDays).trim() || "30",
        status: editStatus === "None" ? "" : editStatus,
        appId: editAppId,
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
            directExpenses: updatedExps,
          },
        }),
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData?.success) {
        throw new Error(resData?.error || "Failed to save direct cost.");
      }
      setIsEditingSlot(false);
      setActionSuccess("Direct cost changes saved.");
      await onMutated?.();
    } catch (err) {
      setActionError(sanitizeSpreadsheetTerms(err?.message || "Failed to save direct cost."));
    } finally {
      setActionBusy(false);
    }
  };

  const executeAssignOrMoveToJob = async (
    targetJobObj,
    {
      updateJobBudget = false,
      newJobBudget = undefined,
      keepJobBudget = false,
      updatePeriodDirectCost = false,
      newPeriodDirectCosts = undefined,
      retainerPeriodIndex = null,
      retainerRowOffset = null,
      retainerPeriodYm = "",
      retainerPeriodId = null,
      replacePlaceholderSlot = null,
      keepManualPlaceholders = false,
    } = {}
  ) => {
    if (!targetJobObj || !item) return;
    setActionBusy(true);
    setActionError("");
    setOverrunPrompt(null);
    setPlaceholderChoicePrompt(null);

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
        !item.isPlaceholder &&
        item.hasAccountingMatch &&
        (!item.isMultiJobSplit || (pickerMode === "move" && pickerSourceJob?.type === "Confirmed" && targetJobObj?.type === "Confirmed")) &&
        item.appId &&
        (pickerMode === "assign" || pickerSourceJob?.type === "Confirmed")
      );

      if (isAccountingConfirmedAction) {
        const cleanKey = normalizeDirectCostAppIdKey(item.appId);
        const moveItemKey = String(pickerSourceJob?.slots?.[0]?.appId || item.appId || "").trim().toLowerCase();
        const srcRawJobForMove = pickerSourceJob ? jobsById?.[pickerSourceJob.jobId] : null;
        const body =
          pickerMode === "move"
            ? {
                action: "move",
                clientId,
                clientName,
                itemType: "directCost",
                itemKey: moveItemKey,
                ...(pickerSourceJob
                  ? {
                      sourceJob: {
                        jobUuid: srcRawJobForMove?.jobUuid || srcRawJobForMove?.id || null,
                        rowNum: srcRawJobForMove?.rowNumber || null,
                      },
                    }
                  : {}),
                targetJob: targetPayload,
                ...(replacePlaceholderSlot ? { replacePlaceholderSlot } : {}),
                ...(keepManualPlaceholders ? { keepManualPlaceholders: true } : {}),
                ...(updateJobBudget && newJobBudget !== undefined ? { updateJobBudget: true, newJobBudget } : {}),
                ...(keepJobBudget ? { keepJobBudget: true } : {}),
                ...(updatePeriodDirectCost && newPeriodDirectCosts !== undefined
                  ? {
                      updatePeriodDirectCost: true,
                      newPeriodDirectCosts,
                      retainerPeriodIndex,
                      retainerRowOffset,
                      retainerPeriodYm: String(retainerPeriodYm || ""),
                      retainerPeriodId: retainerPeriodId || null,
                    }
                  : {}),
              }
            : {
                action: "batch_assign",
                clientId,
                clientName,
                itemType: "directCost",
                targetJob: targetPayload,
                assignItems: [
                  {
                    key: cleanKey,
                    monthKey: item.recDate ? item.recDate.slice(0, 7) : "",
                  },
                ],
                unassignKeys: [],
                ...(replacePlaceholderSlot ? { replacePlaceholderSlot } : {}),
                ...(keepManualPlaceholders ? { keepManualPlaceholders: true } : {}),
                ...(updateJobBudget && newJobBudget !== undefined ? { updateJobBudget: true, newJobBudget } : {}),
                ...(keepJobBudget ? { keepJobBudget: true } : {}),
                ...(updatePeriodDirectCost && newPeriodDirectCosts !== undefined
                  ? {
                      updatePeriodDirectCost: true,
                      newPeriodDirectCosts,
                      retainerPeriodIndex,
                      retainerRowOffset,
                      retainerPeriodYm: String(retainerPeriodYm || ""),
                      retainerPeriodId: retainerPeriodId || null,
                    }
                  : {}),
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
        const srcRawJob = pickerSourceJob ? jobsById?.[pickerSourceJob.jobId] : null;
        const srcSlots = pickerSourceJob?.slots || [];
        const srcSlot = srcSlots[0];
        const fallbackDesc =
          item.supplier && item.displayDescription && !item.displayDescription.toLowerCase().includes(item.supplier.toLowerCase())
            ? `${item.supplier} (${item.displayDescription})`
            : (item.supplier || item.displayDescription || "");
        const newSlot = {
          desc: srcSlot ? srcSlot.desc : fallbackDesc,
          amount: srcSlot ? srcSlot.amount : item.netAmount,
          vat: srcSlot ? srcSlot.vat : (item.vatAmount > 0.005 ? "Yes" : "No"),
          recDate: srcSlot?.recDate ? toSheetDateFormat(srcSlot.recDate) : (item.recDate ? toSheetDateFormat(item.recDate) : ""),
          days: String(srcSlot?.days ?? item.termsDays ?? 30),
          status: srcSlot?.status && srcSlot.status !== "None" ? srcSlot.status : (item.status !== "None" ? item.status : ""),
          appId: srcSlot ? srcSlot.appId : item.appId || "",
        };

        const rawExistingExps = Array.isArray(targetJobObj.directExpenses) ? targetJobObj.directExpenses : [];
        let replacedPlaceholder = false;
        const targetExps = replacePlaceholderSlot
          ? rawExistingExps.map((exp, idx) => {
              if (replacedPlaceholder || !exp) return exp;
              const repUuid = String(replacePlaceholderSlot.expenseUuid || "").trim();
              const expUuid = String(exp.expenseUuid || exp.uuid || "").trim();
              const uuidMatch = Boolean(repUuid && expUuid && repUuid === expUuid);
              const repSlotIdx = replacePlaceholderSlot.slotIndex;
              const slotIdxMatch = repSlotIdx !== null && repSlotIdx !== undefined && Number.isInteger(Number(repSlotIdx)) && idx === Number(repSlotIdx) && !repUuid;
              const repRow = Number(replacePlaceholderSlot.rowNumber || replacePlaceholderSlot.rowNum || 0);
              const repSlot = Number(replacePlaceholderSlot.slotNum || replacePlaceholderSlot.slotNumber || 0);
              const expRow = Number(exp.rowNumber || exp.childRowNum || exp.rowNum || 0);
              const expSlot = Number(exp.slotNum || exp.slotNumber || idx + 1);
              const coordMatch = !repUuid && repRow > 0 && repSlot > 0 && expRow === repRow && expSlot === repSlot;
              const repId = String(replacePlaceholderSlot.appId || "").trim().toLowerCase();
              const expId = String(exp.appId || "").trim().toLowerCase();
              const repDesc = String(replacePlaceholderSlot.desc || replacePlaceholderSlot.description || "").trim().toLowerCase();
              const expDesc = String(exp.desc ?? exp.description ?? "").trim().toLowerCase();
              const repAmt = parseMoney(replacePlaceholderSlot.amount, thousandsSeparator) || 0;
              const expAmt = parseMoney(exp.amount, thousandsSeparator) || 0;
              const sigMatch = !repUuid && (repSlotIdx === null || repSlotIdx === undefined) && (!repRow || !repSlot) && repId === expId && repDesc === expDesc && Math.abs(repAmt - expAmt) < 0.01;
              if (uuidMatch || slotIdxMatch || coordMatch || sigMatch) {
                replacedPlaceholder = true;
                return { ...exp, ...newSlot };
              }
              return exp;
            })
          : [...rawExistingExps];
        if (!replacedPlaceholder) {
          targetExps.push(newSlot);
        }
        const saveTargetPayload = {
          ...targetJobObj,
          directExpenses: targetExps,
          ...(updateJobBudget && newJobBudget !== undefined ? { directCosts: String(newJobBudget) } : {}),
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
          throw new Error(targetData?.error || "Failed to add direct cost to destination job.");
        }

        if (updatePeriodDirectCost && newPeriodDirectCosts !== undefined) {
          await fetch("/api/portal/save-job", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "update_fixed_retainer_period_direct_cost",
              clientId,
              clientName,
              jobUuid: targetJobObj.jobUuid || null,
              retainerSeriesId: targetJobObj.retainerSeriesId || null,
              retainerPeriodId: retainerPeriodId || null,
              periodIndex: retainerPeriodIndex,
              rowOffset: retainerRowOffset,
              periodYm: String(retainerPeriodYm || ""),
              newPeriodDirectCosts,
            }),
          }).catch(() => {});
        }

        if (srcRawJob) {
          const removeIndices = new Set(srcSlots.map((s) => s.slotIndex));
          const remaining = (srcRawJob.directExpenses || []).filter((_, idx) => !removeIndices.has(idx));
          const resSrc = await fetch("/api/portal/save-job", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              clientId,
              clientName,
              job: {
                ...srcRawJob,
                directExpenses: remaining,
              },
            }),
          });
          const srcData = await resSrc.json().catch(() => ({}));
          if (!resSrc.ok || !srcData?.success) {
            throw new Error(srcData?.error || "Direct cost added to destination job, but failed removing from source job.");
          }
        }
      }

      await onMutated?.();
      const successMsg = pickerMode === "move" ? "Direct cost moved to job." : "Direct cost assigned to job.";
      setPickerMode(null);
      setPickerSourceJob(null);
      setActionSuccess(successMsg);
      toast.success(successMsg, { id: "dc-detail-assign", duration: 2800 });
    } catch (err) {
      const cleanMsg = sanitizeSpreadsheetTerms(err?.message || "Failed to update job assignment.");
      setActionError(cleanMsg);
      toast.error(cleanMsg, { id: "dc-detail-assign" });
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
    const costNet = srcSlotsTotal !== null && srcSlotsTotal > 0 ? srcSlotsTotal : (Number(item?.netAmount) || 0);
    if (costNet > 0) {
      const retainerDcEval = evaluateRetainerDirectCostPlacementPrompt({
        job: targetJobObj,
        incomingNetAmount: costNet,
        replacePlaceholderSlot,
        itemMonthKeys: item?.recDate ? [item.recDate.slice(0, 7)] : [],
        thousandsSeparator,
      });
      if (retainerDcEval?.shouldPrompt) {
        setOverrunPrompt({
          candidate,
          projectedTotal: retainerDcEval.projectedTotal,
          currentBudget: retainerDcEval.currentBudget,
          replacePlaceholderSlot,
          keepManualPlaceholders,
          retainerEval: retainerDcEval,
        });
        return;
      }
      const isRetainer = Boolean(
        targetJobObj.isRetainer ||
          targetJobObj.isVariableRetainer ||
          String(targetJobObj.projectRetainer || "").toLowerCase().includes("retainer")
      );
      if (!isRetainer && candidate.budget >= 0) {
        const replacedDeduction = computeReplacedBlankForecastDeduction(replacePlaceholderSlot);
        const effectiveCommitted = Math.max(0, ROUND2(candidate.committedSoFar - replacedDeduction));
        const projected = ROUND2(effectiveCommitted + costNet);
        if (projected > candidate.budget + 0.01) {
          setOverrunPrompt({
            candidate,
            projectedTotal: projected,
            currentBudget: candidate.budget,
            replacePlaceholderSlot,
            keepManualPlaceholders,
          });
          return;
        }
      }
    }
    executeAssignOrMoveToJob(targetJobObj, {
      updateJobBudget: false,
      replacePlaceholderSlot,
      keepManualPlaceholders,
    });
  };

  const handlePickJobForAssignOrMove = (candidate) => {
    const targetJobObj = candidate.job;
    const isAccountingTarget = Boolean(
      hasAccountingIntegration &&
        !item?.isPlaceholder &&
        item?.hasAccountingMatch &&
        !item?.isMultiJobSplit &&
        item?.appId &&
        (pickerMode === "assign" || pickerSourceJob?.type === "Confirmed")
    );
    if (isAccountingTarget && targetJobObj?.type === "Confirmed") {
      const manualPhs = (Array.isArray(targetJobObj.directExpenses) ? targetJobObj.directExpenses : [])
        .map((s, idx) => ({ ...s, slotNumber: s?.slotNumber || s?.slotNum || idx + 1 }))
        .filter((s) => {
          if (!s) return false;
          const ref = String(s.appId || s.ref || "").trim();
          const desc = String(s.desc ?? s.description ?? "").trim();
          const st = String(s.status || "").trim();
          const amt = parseMoney(s.amount, thousandsSeparator) || 0;
          if (isAutoPlaceholder(ref)) return false;
          const isManual =
            isPlaceholderExpense(ref, desc, st) ||
            ref.toUpperCase().startsWith("MANUAL") ||
            (!ref && Math.abs(amt) >= 0.005);
          const isBlankStatus = Boolean(ref && !st);
          return isManual || isBlankStatus;
        })
        .map((s) => {
          const ref = String(s.appId || s.ref || "").trim();
          const st = String(s.status || "").trim();
          return {
            ...s,
            _isBlankStatusRef: Boolean(ref && !isAutoPlaceholder(ref) && !st),
          };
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
        !item.isPlaceholder &&
        item.hasAccountingMatch &&
        item.appId &&
        attJob.type === "Confirmed"
      );

      if (canUnassignAccounting) {
        const unassignKeyList = Array.from(
          new Set(
            [
              ...(attJob.slots || []).map((s) => String(s?.appId || "").trim().toLowerCase()),
              normalizeDirectCostAppIdKey(item.appId),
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
            itemType: "directCost",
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
          throw new Error(resData?.error || "Failed to remove direct cost from job.");
        }
      } else {
        const removeIndices = new Set((attJob.slots || []).map((s) => s.slotIndex));
        const remaining = (rawJob.directExpenses || []).filter((_, idx) => !removeIndices.has(idx));
        const res = await fetch("/api/portal/save-job", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId,
            clientName,
            job: {
              ...rawJob,
              directExpenses: remaining,
            },
          }),
        });
        const resData = await res.json().catch(() => ({}));
        if (!res.ok || !resData?.success) {
          throw new Error(resData?.error || "Failed to remove direct cost from job.");
        }
      }

      setRemoveConfirmJob(null);
      setDeleteConfirmJob(null);
      setActionSuccess(item.isPlaceholder ? "Placeholder cost deleted from job." : "Direct cost removed from job.");
      await onMutated?.();
    } catch (err) {
      setActionError(sanitizeSpreadsheetTerms(err?.message || "Failed to remove direct cost from job."));
    } finally {
      setActionBusy(false);
    }
  };

  const selectedContractor = useMemo(
    () => selectableMonthlyContractors.find((c) => c?.outgoingItemUuid === selectedContractorUuid) || null,
    [selectableMonthlyContractors, selectedContractorUuid]
  );

  const selectedMonthLabel = useMemo(
    () => availableContractorMonths.find((m) => m.ym === selectedContractorYm)?.label || selectedContractorYm,
    [availableContractorMonths, selectedContractorYm]
  );

  const selectedMonthState = useMemo(() => {
    if (!selectedContractor || !selectedContractorYm) {
      return {
        effectiveBlocks: [],
        placeholderBlocks: [],
        nonPlaceholderBlocks: [],
        placeholderTotal: 0,
        realBillsTotal: 0,
        currentMonthTotal: 0,
        hasPlaceholder: false,
      };
    }
    return resolveEffectiveContractorMonthState(
      selectedContractor,
      selectedContractorYm,
      selectedMonthLabel,
      thousandsSeparator
    );
  }, [selectedContractor, selectedContractorYm, selectedMonthLabel, thousandsSeparator]);

  const selectedMonthExistingBlocks = selectedMonthState.effectiveBlocks;
  const selectedMonthPlaceholderTotal = selectedMonthState.placeholderTotal;
  const selectedMonthHasPlaceholder = selectedMonthState.hasPlaceholder;
  const selectedMonthCanUseUpPlaceholder = useMemo(() => {
    const net = ROUND2(item?.netAmount ?? 0);
    return selectedMonthHasPlaceholder && net > 0;
  }, [selectedMonthHasPlaceholder, item?.netAmount]);

  const handleAssignToMonthlyContractor = async () => {
    if (!selectedContractor?.outgoingItemUuid || !selectedContractorYm || !item?.appId) {
      setActionError("Please select a monthly contractor and month.");
      return;
    }

    const monthObj = availableContractorMonths.find((m) => m.ym === selectedContractorYm);
    if (monthObj?.isReconciled && !effectiveSysAdmin) {
      setActionError("That month is reconciled and locked.");
      return;
    }

    const billDesc =
      item.supplier &&
      item.displayDescription &&
      !item.displayDescription.toLowerCase().includes(item.supplier.toLowerCase())
        ? `${item.supplier} - ${item.displayDescription}`
        : item.displayDescription || item.supplier || "Contractor cost";

    const placedNet = ROUND2(item.netAmount ?? 0);
    const newBlock = {
      amount: placedNet,
      description: billDesc,
      appId: item.rawAppId || item.appId,
      status: item.status === "Paid" ? "Paid" : "Received",
      recDate: item.recDate ? toSheetDateFormat(item.recDate) || item.recDate : "",
      payDate: item.paidDate ? toSheetDateFormat(item.paidDate) || item.paidDate : "",
      vat: Math.abs(Number(item.vatAmount) || 0) > 0.005 ? "Yes" : "No",
    };

    const isCommBlock = (b) => String(b?.appId || "").trim().toUpperCase().startsWith("PLACE-COMM-");
    const isPhBlock = (b) => !isCommBlock(b) && isPlaceholderExpense(b?.appId, b?.description, b?.status);
    const nonPlaceholderBlocks = selectedMonthExistingBlocks.filter((b) => b && !isPhBlock(b));
    const placeholderBlocks = selectedMonthExistingBlocks.filter((b) => b && isPhBlock(b));

    let finalBlocks = [];
    if (contractorReplaceMode === "replace") {
      finalBlocks = [...nonPlaceholderBlocks, newBlock];
    } else if (contractorReplaceMode === "use_up") {
      let remainingToDeduct = placedNet;
      const adjustedPlaceholders = [];
      for (const pb of placeholderBlocks) {
        const pbAmt = ROUND2(parseMoney(pb?.amount, thousandsSeparator) || 0);
        if (remainingToDeduct > 0.004) {
          if (pbAmt > remainingToDeduct + 0.004) {
            adjustedPlaceholders.push({ ...pb, amount: ROUND2(pbAmt - remainingToDeduct) });
            remainingToDeduct = 0;
          } else {
            remainingToDeduct = ROUND2(remainingToDeduct - pbAmt);
          }
        } else {
          adjustedPlaceholders.push(pb);
        }
      }
      finalBlocks = [...nonPlaceholderBlocks, ...adjustedPlaceholders, newBlock];
    } else {
      finalBlocks = [...selectedMonthExistingBlocks.filter(Boolean), newBlock];
    }

    setActionBusy(true);
    setActionError("");
    try {
      const res = await fetch("/api/portal/update-outgoing-note", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          contractorName: selectedContractor.name,
          outgoingItemUuid: selectedContractor.outgoingItemUuid,
          periodYm: selectedContractorYm,
          blocks: finalBlocks,
        }),
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData?.success) {
        throw new Error(resData?.error || "Failed to assign bill to monthly contractor.");
      }

      await onMutated?.({ alsoRefreshKeyData: true });
      const successMsg = `Assigned to monthly contractor "${selectedContractor.name}".`;
      setShowContractorPicker(false);
      setActionSuccess(successMsg);
      toast.success(successMsg, { id: "dc-detail-monthly", duration: 2800 });
    } catch (err) {
      const cleanMsg = sanitizeSpreadsheetTerms(err?.message || "Failed to assign bill to monthly contractor.");
      setActionError(cleanMsg);
      toast.error(cleanMsg, { id: "dc-detail-monthly" });
    } finally {
      setActionBusy(false);
    }
  };

  if (!isOpen || !item) return null;

  const isForeign = Boolean(item.isForeignCurrency);
  const nativeSym = getCurrencySymbolFromCode(item.currencyCode, currencySymbol);
  const pillStyle = getStatusPill(item.status === "None" ? "" : item.status);

  const primaryAttJob = item.attachedJobs?.[0] || null;
  const primaryRawJob = primaryAttJob ? jobsById?.[primaryAttJob.jobId] : null;
  const primarySlotIndex = primaryAttJob?.slots?.[0]?.slotIndex ?? 0;
  const noteKey = primaryRawJob
    ? buildJobExpenseNoteKey(
        primaryRawJob,
        { appId: item.appId || primaryAttJob.slots?.[0]?.appId || "" },
        primarySlotIndex + 1
      )
    : `job_expense:id:${normalizeDirectCostAppIdKey(item.appId || item.id)}`;
  const noteSum = getEntitySummary(noteKey);

  const headerTitle = item.isPlaceholder
    ? "Placeholder cost"
    : item.supplier || item.displayDescription || "Direct cost";

  const isAccountingLocked = Boolean(
    hasAccountingIntegration && !item.isPlaceholder && item.hasAccountingMatch
  );
  const hasAttachedJobs = Array.isArray(item.attachedJobs) && item.attachedJobs.length > 0;
  const canEditDaysToPay = Boolean(!isReadOnly && hasAttachedJobs && item.status !== "Paid");
  const parsedEditDays = parseInt(String(editDays || "").trim(), 10);
  const daysEditPreviewPaymentDate =
    item.recDate && Number.isFinite(parsedEditDays) && parsedEditDays >= 0 && parsedEditDays <= 3650
      ? addDaysToYmd(item.recDate, parsedEditDays)
      : "";
  const liveEditPreviewPaymentDate =
    editRecDate && !Number.isNaN(parseInt(editDays, 10))
      ? addDaysToYmd(parseInvoiceDateToYmd(editRecDate), parseInt(editDays, 10))
      : "";

  const subViewSlug = isContractorsMode ? "contractors" : "passthrough";

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Direct cost details ${headerTitle}`}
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
        if (e.target === e.currentTarget && !actionBusy && !showAddContractorModal) {
          onClose?.();
        }
      }}
    >
      <div
        style={{
          background: "#ffffff",
          borderRadius: "12px",
          width: mobileViewport ? "100%" : showContractorPicker && showContractorCostsGrid ? "min(96vw, 1160px)" : "min(96vw, 860px)",
          maxWidth: mobileViewport ? "100%" : showContractorPicker && showContractorCostsGrid ? "1160px" : "860px",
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
                {headerTitle}
              </h3>
              {item.isPlaceholder && (
                <PlaceholderPill isAuto={item.isAutoPlaceholder} disabled size="sm" />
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
                {item.status}
              </span>
              {item.isCreditNote && (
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
              {item.isOverdue && (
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
                  {item.overdueDays}d overdue
                </span>
              )}
              {item.isOverdueToReceive && (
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
                  {item.overdueToReceiveDays}d overdue to receive
                </span>
              )}
              {item.isUnassigned && (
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
                  {item.currencyCode}
                </span>
              )}
            </div>
            {(item.displayDescription && item.displayDescription !== headerTitle) || item.reference ? (
              <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569" }}>
                {item.displayDescription && item.displayDescription !== headerTitle && (
                  <span>{item.displayDescription}</span>
                )}
                {item.reference && (
                  <span>
                    {item.displayDescription && item.displayDescription !== headerTitle ? " · " : ""}
                    Ref: <strong style={{ color: "#0f172a" }}>{item.reference}</strong>
                  </span>
                )}
              </div>
            ) : null}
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
                  entityType: "job_expense",
                  entityKey: noteKey,
                  ...(primaryRawJob ? { parentEntityKey: buildJobNoteKey(primaryRawJob) } : {}),
                  entityLabel: primaryRawJob
                    ? buildJobExpenseNoteLabel(
                        primaryRawJob,
                        { desc: item.displayDescription || item.supplier, amount: item.netAmount, recDate: item.recDate },
                        primarySlotIndex + 1,
                        currencySymbol
                      )
                    : `${item.supplier || clientName} — ${item.displayDescription || "Direct cost"}`,
                  drawerTitle: isContractorsMode ? "Contractor cost notes" : "Pass-through cost notes",
                  contextMeta: {
                    subView: subViewSlug,
                    appId: item.appId || "",
                    amount: normalizeAmountFingerprint(item.netAmount),
                    recDate: normalizeDateFingerprint(item.recDate),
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
                value: fmtCurrency(item.netAmount, currencySymbol, thousandsSeparator),
                sub: isForeign ? fmtCurrency(item.nativeNetAmount, nativeSym, thousandsSeparator) : null,
                highlight: true,
              },
              {
                label: item.vatEstimated ? "VAT (est.)" : "VAT / tax",
                value: fmtCurrency(item.vatAmount, currencySymbol, thousandsSeparator),
                sub: null,
              },
              {
                label: "Total (incl. VAT)",
                value: fmtCurrency(item.grossAmount, currencySymbol, thousandsSeparator),
                sub: isForeign ? fmtCurrency(item.nativeGrossAmount, nativeSym, thousandsSeparator) : null,
              },
              {
                label: "Amount paid (excl. VAT)",
                value: fmtCurrency(item.paidNetAmount, currencySymbol, thousandsSeparator),
                sub: item.status === "Part-paid" ? `${item.percentPaid.toFixed(0)}% paid` : null,
              },
              {
                label: "Balance due (excl. VAT)",
                value: fmtCurrency(item.balanceNetAmount, currencySymbol, thousandsSeparator),
                sub:
                  item.balanceGrossAmount !== item.balanceNetAmount
                    ? `${fmtCurrency(item.balanceGrossAmount, currencySymbol, thousandsSeparator)} incl. VAT`
                    : null,
                accent: item.balanceNetAmount > 0.01 ? (item.isOverdue ? "#b91c1c" : "#b45309") : "#15803d",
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
          {item.status === "Part-paid" && (
            <div style={{ display: "flex", flexDirection: "column", gap: "4px", flexShrink: 0 }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569", fontWeight: 600 }}>
                <span>Payment progress ({item.percentPaid.toFixed(1)}% paid)</span>
                <span>
                  {fmtCurrency(item.paidNetAmount, currencySymbol, thousandsSeparator)} of{" "}
                  {fmtCurrency(item.netAmount, currencySymbol, thousandsSeparator)}
                </span>
              </div>
              <div style={{ width: "100%", height: "7px", background: "#f1f5f9", borderRadius: "4px", overflow: "hidden" }}>
                <div
                  style={{
                    width: `${Math.min(100, Math.max(0, item.percentPaid))}%`,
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
              <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#64748b", marginBottom: "1px" }}>
                {item.status === "None" ? "Expected date" : "Received date"}
              </div>
              <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#0f172a" }}>
                {formatInvoiceDateDdMmmYy(item.recDate)}
              </div>
            </div>
            <div>
              <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#64748b", marginBottom: "1px" }}>
                {item.status === "Paid" ? "Days taken to pay" : "Days to pay"}
              </div>
              <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#0f172a" }}>
                  {item.recDate ? `${item.daysToPay} ${Number(item.daysToPay) === 1 ? "day" : "days"}` : "—"}
                </span>
                {canEditDaysToPay && !isEditingDaysToPay && (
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
            {item.paymentDateKind !== "actual" && item.dueDate && item.dueDate !== item.paymentDate && (
              <div>
                <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#64748b", marginBottom: "1px" }}>Due date</div>
                <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: item.isOverdue ? "#b91c1c" : "#0f172a" }}>
                  {formatInvoiceDateDdMmmYy(item.dueDate)}
                </div>
              </div>
            )}
            <div>
              <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#64748b", marginBottom: "1px" }}>
                {item.paymentDateKind === "actual" ? "Paid date" : "Expected payment date"}
              </div>
              <div
                style={{
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  color: item.paymentDateKind === "actual" ? "#15803d" : item.isOverdue ? "#b91c1c" : "#0f172a",
                }}
              >
                {formatInvoiceDateDdMmmYy(item.paymentDate)}
              </div>
            </div>
            <div>
              <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#64748b", marginBottom: "1px" }}>Account / category</div>
              <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", wordBreak: "break-word" }}>
                {item.accountName || item.reference || "—"}
              </div>
            </div>
          </div>

          {hasCash && (
            <DirectCostPaymentTimingSection
              clientId={clientId}
              clientName={clientName}
              accountingDirectCostId={item.accountingDirectCostId || null}
              expenseUuid={item.primaryExpenseUuid || null}
              externalAppId={item.appId || ""}
              status={item.status || ""}
              termsDueDate={item.termsDueDate || item.dueDate || ""}
              effectivePaymentDate={item.paymentDate || ""}
              overridePaymentDate={item.overridePaymentDate || ""}
              overrideNote={item.overrideNote || ""}
              overrideStatus={item.overrideStatus || ""}
              paymentDateSource={item.paymentDateSource || ""}
              isReadOnly={isReadOnly}
              onMutated={onMutated}
            />
          )}

          {hasCash && !item.isPlaceholder && !item.isUnassigned && (item.primaryExpenseUuid || item.appId) && (() => {
            const itemNet = Number(item.netAmount ?? 0);
            const itemVat = Number(item.vatAmount ?? 0);
            const hasItemVat = Math.abs(itemVat) > 0.005;
            const derivedVatRate = hasItemVat && Math.abs(itemNet) > 0.005
              ? Math.round((Math.abs(itemVat / itemNet)) * 10000) / 10000
              : (Number.isFinite(Number(item.vatRate)) ? Number(item.vatRate) : 0.2);
            return (
              <PaymentTranchesSection
                domain="ap_job_expense"
                clientId={clientId}
                clientName={clientName}
                jobExpenseId={item.primaryExpenseUuid || null}
                externalAppId={item.appId || ""}
                totalNetAmount={itemNet}
                vatApplicable={hasItemVat}
                vatRate={derivedVatRate}
                currencySymbol={currencySymbol}
                thousandsSeparator={thousandsSeparator}
                defaultFirstDateYmd={item.paymentDate || item.dueDate || ""}
                initialTranches={item.paymentTranches || null}
                parentStatus={item.status || ""}
                isReadOnly={isReadOnly}
                onMutated={onMutated}
              />
            );
          })()}

          {canAssignCosts && !item.isPlaceholder && (item.accountingDirectCostId || item.hasAccountingMatch) && (
            <BillLineSplitterPanel
              clientId={clientId}
              clientName={clientName}
              accountingDirectCostId={item.accountingDirectCostId || null}
              externalAppId={item.appId || ""}
              billNetAmount={item.netAmount}
              billVatApplicable={Number(item.vatAmount || 0) > 0.005 ? "Yes" : "No"}
              billLines={Array.isArray(item.billLines) ? item.billLines : []}
              jobsList={Object.values(jobsById || {})}
              currencySymbol={currencySymbol}
              thousandsSeparator={thousandsSeparator}
              isReadOnly={isReadOnly}
              canAssign={canAssignCosts}
              onMutated={onMutated}
            />
          )}

          {/* Focused Days to Pay Edit Box */}
          {isEditingDaysToPay && (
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
              <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", flexWrap: "wrap", gap: "12px" }}>
                <div style={{ display: "flex", alignItems: "flex-end", gap: "12px", flexWrap: "wrap" }}>
                  <div>
                    <label
                      htmlFor="portal-dc-edit-days"
                      style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, color: "#0f172a", marginBottom: "4px" }}
                    >
                      Days to pay
                    </label>
                    <input
                      id="portal-dc-edit-days"
                      type="number"
                      min="0"
                      max="3650"
                      value={editDays}
                      onChange={(e) => setEditDays(e.target.value)}
                      style={{
                        width: "110px",
                        padding: "6px 8px",
                        borderRadius: "6px",
                        border: "1px solid #93c5fd",
                        background: "#ffffff",
                        fontSize: "var(--pma-text-input, 13px)",
                        fontWeight: 600,
                        boxSizing: "border-box",
                      }}
                    />
                  </div>
                  {daysEditPreviewPaymentDate && (
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", paddingBottom: "6px" }}>
                      Expected payment date:{" "}
                      <strong style={{ color: "#0f172a" }}>
                        {formatInvoiceDateDdMmmYy(daysEditPreviewPaymentDate)}
                      </strong>
                    </div>
                  )}
                </div>

                <div style={{ display: "flex", gap: "8px" }}>
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={handleSaveDaysToPay}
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
                  Other bill details (supplier, description, amount, status and received date) are synced from your accounting software.
                </div>
              )}
            </div>
          )}

          {/* Unassigned Action Banner */}
          {item.isUnassigned && canAssignCosts && (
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
                  This bill is not assigned to a job in Pulse
                </div>
                <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#c2410c", marginTop: "2px" }}>
                  {isContractorsMode
                    ? "Assign it to an existing confirmed job or allocate it to a monthly contractor."
                    : "Assign it to an existing confirmed job."}
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => {
                    setShowContractorPicker(false);
                    setPickerMode("assign");
                    setPickerSourceJob(null);
                    setPickerSearch(item.supplier || "");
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
                {isContractorsMode && (
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={openContractorAssignmentPanel}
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
                    Assign to monthly contractor
                  </button>
                )}
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => {
                    setShowContractorPicker(false);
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
                    Hide this bill from the unassigned inbox and missing-item alerts, even after future accounting syncs. You can restore it later from the Ignored tab.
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
                      onClick={async () => {
                        const dcKey = String(item.externalId || item.appId || item.appIdKey || "").replace(/^['#]+/, "").trim();
                        if (!dcKey) {
                          setActionError("Unable to determine bill identifier to ignore.");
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
                                  itemType: "direct_cost",
                                  itemKey: dcKey,
                                  externalId: dcKey,
                                  accountingRecordId: item.accountingDirectCostId || null,
                                  displayRef: String(item.reference || item.supplier || dcKey).trim(),
                                  partyName: String(item.supplier || "").trim(),
                                  description: String(item.displayDescription || item.description || "").trim(),
                                  txnDate: String(item.recDate || item.txnDate || "").trim(),
                                  netAmount: Number(item.netAmount ?? item.amount) || 0,
                                  grossAmount: Number(item.grossAmount ?? item.netAmount ?? item.amount) || 0,
                                  currencyCode: String(item.currencyCode || "GBP").trim() || "GBP",
                                  isCreditNote: Boolean(item.isCreditNote || (Number(item.netAmount ?? item.amount) || 0) < -0.005),
                                  costSubtype: isContractorsMode ? "contractors" : "passthrough",
                                },
                              ],
                            }),
                          });
                          const resData = await res.json().catch(() => ({}));
                          if (!res.ok || !resData?.success) {
                            throw new Error(resData?.error || "Failed to ignore bill.");
                          }
                          setPlaceholderChoicePrompt(null);
    setShowAddContractorModal(false);
    setIgnoreConfirmOpen(false);
                          setIgnoreReasonInput("");
                          await onMutated?.();
                          onClose?.();
                        } catch (err) {
                          setActionError(sanitizeSpreadsheetTerms(err?.message || "Failed to ignore bill."));
                        } finally {
                          setActionBusy(false);
                        }
                      }}
                      style={{ padding: "5px 11px", borderRadius: "6px", border: "none", background: "#b91c1c", color: "#ffffff", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, cursor: actionBusy ? "not-allowed" : "pointer", opacity: actionBusy ? 0.65 : 1 }}
                    >
                      {actionBusy ? "Ignoring..." : "Confirm permanent ignore"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Monthly Contractor Assignment Picker (Contractors mode only) */}
          {showContractorPicker && isContractorsMode && canAssignCosts && (
            <div
              style={{
                border: "1px solid #93c5fd",
                background: "#f8fbff",
                borderRadius: "8px",
                padding: "14px",
                display: "flex",
                flexDirection: "column",
                gap: "12px",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0047AB" }}>
                  Assign to monthly contractor
                </span>
                <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    data-testid="detail-toggle-view-monthly-costs"
                    aria-expanded={showContractorCostsGrid}
                    onClick={() => setShowContractorCostsGrid((v) => !v)}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                      padding: "4px 9px",
                      borderRadius: "6px",
                      border: "1px solid #0047AB",
                      background: showContractorCostsGrid ? "#0047AB" : "#ffffff",
                      color: showContractorCostsGrid ? "#ffffff" : "#0047AB",
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      fontWeight: 700,
                      cursor: "pointer",
                    }}
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                      <line x1="3" y1="9" x2="21" y2="9" />
                      <line x1="3" y1="15" x2="21" y2="15" />
                      <line x1="9" y1="3" x2="9" y2="21" />
                      <line x1="15" y1="3" x2="15" y2="21" />
                    </svg>
                    <span>{showContractorCostsGrid ? "Hide monthly costs" : "View monthly costs"}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowContractorCostsGrid(false);
                      setShowContractorPicker(false);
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
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "10px" }}>
                <div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "4px" }}>
                    <label
                      htmlFor="portal-dc-monthly-contractor"
                      style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155" }}
                    >
                      Contractor
                    </label>
                    <button
                      type="button"
                      onClick={() => setShowAddContractorModal(true)}
                      style={{
                        background: "none",
                        border: "none",
                        color: "#0047AB",
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        fontWeight: 700,
                        cursor: "pointer",
                        padding: 0,
                      }}
                    >
                      + Add new contractor
                    </button>
                  </div>
                  <select
                    id="portal-dc-monthly-contractor"
                    value={selectedContractorUuid}
                    onChange={(e) => setSelectedContractorUuid(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "7px 9px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 600,
                      color: "#0f172a",
                      boxSizing: "border-box",
                    }}
                  >
                    {selectableMonthlyContractors.length === 0 ? (
                      <option value="">No monthly contractors yet</option>
                    ) : groupedMonthlyContractors ? (
                      groupedMonthlyContractors.map(([catLabel, catItems]) => (
                        <optgroup key={catLabel} label={catLabel}>
                          {catItems.map((c) => (
                            <option key={c.outgoingItemUuid || c.name} value={c.outgoingItemUuid}>
                              {c.name}
                            </option>
                          ))}
                        </optgroup>
                      ))
                    ) : (
                      selectableMonthlyContractors.map((c) => (
                        <option key={c.outgoingItemUuid || c.name} value={c.outgoingItemUuid}>
                          {c.name}
                        </option>
                      ))
                    )}
                  </select>
                </div>

                <div>
                  <label
                    htmlFor="portal-dc-monthly-ym"
                    style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}
                  >
                    Month
                  </label>
                  <select
                    id="portal-dc-monthly-ym"
                    value={selectedContractorYm}
                    onChange={(e) => setSelectedContractorYm(e.target.value)}
                    style={{
                      width: "100%",
                      padding: "7px 9px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 600,
                      color: "#0f172a",
                      boxSizing: "border-box",
                    }}
                  >
                    {availableContractorMonths.map((m) => (
                      <option key={m.ym} value={m.ym} disabled={Boolean(m.isReconciled && !effectiveSysAdmin)}>
                        {m.label}{m.isReconciled ? " (Reconciled)" : ""}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {showContractorCostsGrid && (
                <MonthlyContractorCostsGrid
                  monthlyContractors={selectableMonthlyContractors}
                  availableContractorMonths={availableContractorMonths}
                  selectedContractorId={selectedContractorUuid}
                  selectedYm={selectedContractorYm}
                  supplierHint={item?.supplier || item?.displayDescription || ""}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  canSelectReconciled={effectiveSysAdmin}
                  onSelectContractor={setSelectedContractorUuid}
                  onSelectMonth={setSelectedContractorYm}
                  onSelectCell={(cId, ym) => {
                    setSelectedContractorUuid(cId);
                    setSelectedContractorYm(ym);
                  }}
                  onInspectBill={(entry, contrName) => {
                    if (!entry?.appId) return;
                    setInspectContractorBillTarget({
                      appId: entry.appId,
                      reference: entry.reference || "",
                      description: entry.description || "",
                      clientId,
                      clientName,
                      surface: "portal",
                      fallbackSummary: {
                        client: clientName,
                        supplier: entry.supplier || contrName || "",
                        reference: entry.reference || "",
                        description: entry.description || "",
                        amount: entry.amount,
                        vatAmount: entry.vatAmount,
                        grossAmount: entry.grossAmount,
                        status: entry.status,
                        receivedDate: entry.recDate,
                        paidDate: entry.payDate,
                      },
                    });
                  }}
                />
              )}

              {selectedMonthHasPlaceholder && (
                <div
                  style={{
                    padding: "10px 12px",
                    borderRadius: "6px",
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                  }}
                >
                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#92400e" }}>
                    This contractor month already has a placeholder entry ({fmtCurrency(selectedMonthPlaceholderTotal, currencySymbol, thousandsSeparator)}).
                  </div>
                  <div style={{ display: "flex", gap: "12px", flexWrap: "wrap", fontSize: "var(--pma-text-sm, 12px)", color: "#334155" }}>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
                      <input
                        type="radio"
                        name="dcContractorPlaceholderMode"
                        value="replace"
                        checked={contractorReplaceMode === "replace"}
                        onChange={() => setContractorReplaceMode("replace")}
                      />
                      <span>Replace placeholder</span>
                    </label>
                    {selectedMonthCanUseUpPlaceholder && (() => {
                      const billNet = ROUND2(item?.netAmount ?? 0);
                      const isPartial = billNet < selectedMonthPlaceholderTotal - 0.004;
                      const rem = ROUND2(Math.max(0, selectedMonthPlaceholderTotal - billNet));
                      const over = ROUND2(Math.max(0, billNet - selectedMonthPlaceholderTotal));
                      return (
                        <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
                          <input
                            type="radio"
                            name="dcContractorPlaceholderMode"
                            value="use_up"
                            checked={contractorReplaceMode === "use_up"}
                            onChange={() => setContractorReplaceMode("use_up")}
                          />
                          <span>
                            {isPartial
                              ? `Use up placeholder (${fmtCurrency(rem, currencySymbol, thousandsSeparator)} left)`
                              : `Use up placeholder (consumes full forecast${over > 0.004 ? `; +${fmtCurrency(over, currencySymbol, thousandsSeparator)}` : ""})`}
                          </span>
                        </label>
                      );
                    })()}
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
                      <input
                        type="radio"
                        name="dcContractorPlaceholderMode"
                        value="append"
                        checked={contractorReplaceMode === "append"}
                        onChange={() => setContractorReplaceMode("append")}
                      />
                      <span>Add alongside placeholder</span>
                    </label>
                  </div>
                </div>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  disabled={actionBusy || !selectedContractorUuid || !selectedContractorYm}
                  onClick={handleAssignToMonthlyContractor}
                  style={{
                    padding: "6px 14px",
                    borderRadius: "6px",
                    border: "none",
                    background: !selectedContractorUuid || !selectedContractorYm ? "#94a3b8" : "#0047AB",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 700,
                    cursor: actionBusy || !selectedContractorUuid || !selectedContractorYm ? "not-allowed" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {actionBusy ? (
                    <>
                      <Spinner size={12} color="#ffffff" />
                      <span>Saving...</span>
                    </>
                  ) : (
                    "Confirm assignment"
                  )}
                </button>
              </div>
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
                    ? "Move cost to another confirmed job"
                    : "Assign bill to a confirmed job"}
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

              {overrunPrompt ? (() => {
                const re = overrunPrompt.retainerEval || null;
                const isUnderrun = Boolean(re?.isUnderrun);
                return (
                <div
                  style={{
                    background: isUnderrun ? "#eff6ff" : "#fffbeb",
                    border: isUnderrun ? "1px solid #bfdbfe" : "1px solid #fcd34d",
                    borderRadius: "8px",
                    padding: "12px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "10px",
                  }}
                >
                  <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: isUnderrun ? "#1e3a8a" : "#92400e", lineHeight: 1.45 }}>
                    {re ? (
                      isUnderrun ? (
                        <>
                          Adding this cost to <strong>{overrunPrompt.candidate.job.jobName} ({re.periodLabel})</strong> brings committed direct costs for {re.periodLabel} to{" "}
                          <strong>{fmtCurrency(re.projectedTotal, currencySymbol, thousandsSeparator)}</strong>, against the current {re.periodLabel} budget of{" "}
                          <strong>{fmtCurrency(re.currentBudget, currencySymbol, thousandsSeparator)}</strong>. If no more bills are expected for {re.periodLabel}, cap this month&apos;s budget to remove the{" "}
                          <strong>{fmtCurrency(re.remainingPlaceholderIfKept, currencySymbol, thousandsSeparator)}</strong> remaining placeholder.
                        </>
                      ) : (
                        <>
                          Adding this cost to <strong>{overrunPrompt.candidate.job.jobName} ({re.periodLabel})</strong> brings committed direct costs for {re.periodLabel} to{" "}
                          <strong>{fmtCurrency(re.projectedTotal, currencySymbol, thousandsSeparator)}</strong>, which exceeds the current {re.periodLabel} budget of{" "}
                          <strong>{fmtCurrency(re.currentBudget, currencySymbol, thousandsSeparator)}</strong>.
                        </>
                      )
                    ) : (
                      <>
                        Adding this cost to <strong>{overrunPrompt.candidate.job.jobName}</strong> will bring committed direct costs to{" "}
                        <strong>{fmtCurrency(overrunPrompt.projectedTotal, currencySymbol, thousandsSeparator)}</strong>, which exceeds the current direct costs budget of{" "}
                        <strong>{fmtCurrency(overrunPrompt.currentBudget, currencySymbol, thousandsSeparator)}</strong>.
                      </>
                    )}
                  </div>
                  <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() =>
                        executeAssignOrMoveToJob(overrunPrompt.candidate.job, {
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
                      {re
                        ? `${isUnderrun ? "Set" : "Update"} ${re.periodLabel} budget to ${fmtCurrency(re.projectedTotal, currencySymbol, thousandsSeparator)}`
                        : `Update direct costs budget to ${fmtCurrency(overrunPrompt.projectedTotal, currencySymbol, thousandsSeparator)}`}
                    </button>
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() =>
                        executeAssignOrMoveToJob(overrunPrompt.candidate.job, {
                          updateJobBudget: false,
                          keepJobBudget: Boolean(re),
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
                      {re
                        ? `Keep ${re.periodLabel} budget at ${fmtCurrency(re.currentBudget, currencySymbol, thousandsSeparator)}`
                        : "Keep current budget"}
                    </button>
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
                );
              })() : (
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
                        const remaining = ROUND2(cand.budget - cand.committedSoFar);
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
                                Direct costs budget: {fmtCurrency(cand.budget, currencySymbol, thousandsSeparator)} · Committed:{" "}
                                {fmtCurrency(cand.committedSoFar, currencySymbol, thousandsSeparator)} · Remaining:{" "}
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

          {/* Attached Jobs & Other Direct Costs on Each Job */}
          {item.attachedJobs && item.attachedJobs.length > 0 && (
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
                {item.attachedJobs.length > 1
                  ? `Attached jobs (${item.attachedJobs.length})`
                  : "Attached job"}
              </div>

              {item.attachedJobs.map((attJob) => {
                const dcBudget = ROUND2(attJob.dcNum || 0);
                const committedTotal = ROUND2(attJob.committedDirectCosts || 0);
                const remainingBudget = ROUND2(attJob.remainingBudget ?? (dcBudget - committedTotal));
                const committedPct = dcBudget > 0 ? Math.min(100, Math.max(0, ROUND2((committedTotal / dcBudget) * 100))) : 0;
                const siblingIds = item.siblingItemIdsByJob?.[attJob.jobId] || [];
                const siblingItems = siblingIds
                  .map((sid) => allItemsById?.get(sid))
                  .filter(Boolean);
                const { groups: monthGroups } = buildDirectCostsByMonthGroups(siblingItems, attJob, item.id);
                const isThisEditing = isEditingSlot && editJobId === attJob.jobId;
                const isThisEditingPeriodBudget = editingPeriodBudgetJobId === attJob.jobId;
                const isThisRemoving = removeConfirmJob === attJob.jobId;
                const isThisDeleting = deleteConfirmJob === attJob.jobId;
                const canEditManualSlot = !isReadOnly && !isAccountingLocked;
                const ps = attJob.matchedPeriodSummary || null;
                const td = attJob.retainerToDateSummary || null;
                const isRetainerAutoPlaceholder = Boolean(
                  item.isPlaceholder &&
                  item.isAutoPlaceholder &&
                  (attJob.isFixedRetainer || attJob.isVariableRetainer) &&
                  attJob.type === "Confirmed" &&
                  ps
                );
                const primaryBudgetLabel =
                  attJob.isFixedRetainer && ps
                    ? `${ps.periodLabel} direct costs budget`
                    : attJob.isVariableRetainer
                      ? `${attJob.varPeriodLabel || "Current month"} direct costs budget`
                      : "Job direct costs budget";
                const primaryBudget =
                  attJob.isFixedRetainer && ps ? ROUND2(ps.effectivePeriodBudget || 0) : dcBudget;
                const primaryCommitted =
                  attJob.isFixedRetainer && ps ? ROUND2(ps.periodCommittedDirectCosts || 0) : committedTotal;
                const primaryRemaining =
                  attJob.isFixedRetainer && ps
                    ? ROUND2(ps.periodRemainingBudget ?? (primaryBudget - primaryCommitted))
                    : remainingBudget;
                const primaryPct =
                  primaryBudget > 0
                    ? Math.min(100, Math.max(0, ROUND2((primaryCommitted / primaryBudget) * 100)))
                    : primaryCommitted > 0.01
                      ? 100
                      : 0;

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
                        padding: "10px 12px",
                        background: "#f8fafc",
                        borderBottom: "1px solid #e2e8f0",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "flex-start",
                        flexWrap: "wrap",
                        gap: "10px",
                        flexShrink: 0,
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
                          {(item.attachedJobs.length > 1 || Math.abs((attJob.allocatedNetAmount || 0) - (item.netAmount || 0)) > 0.05) && (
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
                        {canEditManualSlot && !isThisEditing && !isThisEditingPeriodBudget && (
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => {
                              if (isRetainerAutoPlaceholder) {
                                setPeriodBudgetInput(String(ps.effectivePeriodBudget ?? 0));
                                setIsEditingSlot(false);
                                setDeleteConfirmJob(null);
                                setEditingPeriodBudgetJobId(attJob.jobId);
                              } else {
                                startEditingAttachedJob(attJob);
                              }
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
                            Edit cost
                          </button>
                        )}
                        {!isReadOnly && (item.isPlaceholder || canAssignCosts) && (
                          <>
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() => {
                                setShowContractorPicker(false);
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
                            {item.isPlaceholder ? (
                              <button
                                type="button"
                                disabled={actionBusy}
                                onClick={() => setDeleteConfirmJob(isThisDeleting ? null : attJob.jobId)}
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
                                Delete
                              </button>
                            ) : canAssignCosts ? (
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
                            ) : null}
                          </>
                        )}
                      </div>
                    </div>

                    {/* Inline Remove / Delete Confirmation */}
                    {(isThisRemoving || isThisDeleting) && (
                      isThisDeleting && isRetainerAutoPlaceholder ? (
                        <div
                          style={{
                            padding: "12px 14px",
                            background: "#fef2f2",
                            borderBottom: "1px solid #fecaca",
                            display: "flex",
                            flexDirection: "column",
                            gap: "10px",
                          }}
                        >
                          <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#991b1b", lineHeight: 1.45 }}>
                            <strong>This automatic placeholder fills the remaining {ps.periodLabel} retainer budget</strong>{" "}
                            ({fmtCurrency(ps.effectivePeriodBudget, currencySymbol, thousandsSeparator)}).
                            To remove it permanently, lower the {ps.periodLabel} expected direct costs budget.
                          </div>
                          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() =>
                                handleSavePeriodDirectCostBudget(attJob, {
                                  newAmount: ps.periodCommittedDirectCosts,
                                })
                              }
                              style={{
                                padding: "6px 12px",
                                borderRadius: "6px",
                                border: "none",
                                background: "#dc2626",
                                color: "#ffffff",
                                fontSize: "var(--pma-text-sm, 12px)",
                                fontWeight: 700,
                                cursor: "pointer",
                              }}
                            >
                              {actionBusy
                                ? "Updating..."
                                : `Set ${ps.periodLabel} budget to ${fmtCurrency(ps.periodCommittedDirectCosts, currencySymbol, thousandsSeparator)} & remove placeholder`}
                            </button>
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() => {
                                setDeleteConfirmJob(null);
                                setPeriodBudgetInput(String(ps.periodCommittedDirectCosts ?? 0));
                                setEditingPeriodBudgetJobId(attJob.jobId);
                              }}
                              style={{
                                padding: "6px 11px",
                                borderRadius: "6px",
                                border: "1px solid #93c5fd",
                                background: "#ffffff",
                                color: "#0047AB",
                                fontSize: "var(--pma-text-sm, 12px)",
                                fontWeight: 600,
                                cursor: "pointer",
                              }}
                            >
                              Set custom {ps.periodLabel} budget…
                            </button>
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() => setDeleteConfirmJob(null)}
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
                      ) : (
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
                            {item.isPlaceholder
                              ? `Delete this placeholder cost from "${attJob.displayJobName || attJob.jobName}"?`
                              : `Remove this cost from "${attJob.displayJobName || attJob.jobName}"?${isAccountingLocked ? " It will return to unassigned bills." : ""}`}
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
                              {actionBusy ? "Removing..." : "Confirm"}
                            </button>
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() => {
                                setRemoveConfirmJob(null);
                                setDeleteConfirmJob(null);
                              }}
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
                      )
                    )}

                    {/* Inline Period Direct Cost Budget Editor (Fixed Retainer) */}
                    {isThisEditingPeriodBudget && ps && (
                      <div
                        style={{
                          padding: "12px 14px",
                          background: "#f0f7ff",
                          borderBottom: "1px solid #bfdbfe",
                          display: "flex",
                          flexDirection: "column",
                          gap: "10px",
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                          <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0047AB" }}>
                            {ps.periodLabel} expected direct costs (excl. VAT)
                          </span>
                          <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                            Default monthly budget: <strong>{fmtCurrency(ps.basePeriodBudget, currencySymbol, thousandsSeparator)}</strong>
                          </span>
                        </div>
                        <div style={{ display: "flex", alignItems: "flex-end", gap: "8px", flexWrap: "wrap" }}>
                          <div>
                            <label
                              htmlFor={`portal-dc-period-budget-${attJob.jobId}`}
                              style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}
                            >
                              Budget for {ps.periodLabel}
                            </label>
                            <input
                              id={`portal-dc-period-budget-${attJob.jobId}`}
                              type="number"
                              min="0"
                              step="0.01"
                              value={periodBudgetInput}
                              onChange={(e) => setPeriodBudgetInput(e.target.value)}
                              style={{
                                width: "145px",
                                padding: "6px 8px",
                                borderRadius: "6px",
                                border: "1px solid #93c5fd",
                                background: "#ffffff",
                                fontSize: "var(--pma-text-input, 13px)",
                                fontWeight: 600,
                                boxSizing: "border-box",
                              }}
                            />
                          </div>
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => setPeriodBudgetInput(String(ps.periodCommittedDirectCosts ?? 0))}
                            style={{
                              padding: "6px 10px",
                              borderRadius: "6px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#0047AB",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 600,
                              cursor: "pointer",
                            }}
                          >
                            Match committed ({fmtCurrency(ps.periodCommittedDirectCosts, currencySymbol, thousandsSeparator)})
                          </button>
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() =>
                              handleSavePeriodDirectCostBudget(attJob, { newAmount: periodBudgetInput })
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
                            {actionBusy ? "Saving..." : `Save ${ps.periodLabel} budget`}
                          </button>
                          {ps.isPeriodOverridden && (
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() =>
                                handleSavePeriodDirectCostBudget(attJob, { resetToBase: true })
                              }
                              style={{
                                padding: "6px 10px",
                                borderRadius: "6px",
                                border: "1px solid #cbd5e1",
                                background: "#ffffff",
                                color: "#334155",
                                fontSize: "var(--pma-text-sm, 12px)",
                                fontWeight: 600,
                                cursor: "pointer",
                              }}
                            >
                              Reset to {fmtCurrency(ps.basePeriodBudget, currencySymbol, thousandsSeparator)}
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => setEditingPeriodBudgetJobId(null)}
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
                        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                          Changing this only adjusts {ps.periodLabel}. Other billing periods keep the retainer&apos;s monthly budget.
                        </div>
                      </div>
                    )}

                    {/* Inline Edit Panel (for placeholders & manual slots) */}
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
                          {item.isPlaceholder ? "Edit placeholder cost" : "Edit direct cost"}
                        </div>
                        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: "10px" }}>
                          <div>
                            <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                              Type / placeholder
                            </label>
                            {isPlaceholderExpense(editAppId, editDesc, editStatus) && isAutoPlaceholder(editAppId) ? (
                              <PlaceholderPill
                                isAuto={true}
                                onToggle={() => {
                                  setEditAppId("");
                                  if (/^placeholder/i.test(String(editDesc || "").trim())) {
                                    setEditDesc("");
                                  }
                                }}
                              />
                            ) : (
                              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                <PlaceholderPill
                                  isAuto={false}
                                  onToggle={() => setEditAppId(generatePlaceholderExpenseId(editRecDate))}
                                />
                              </div>
                            )}
                          </div>
                          <div>
                            <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                              Description / supplier
                            </label>
                            <input
                              type="text"
                              value={editDesc}
                              onChange={(e) => setEditDesc(e.target.value)}
                              disabled={isAutoPlaceholder(editAppId)}
                              placeholder="Supplier or description"
                              style={{
                                width: "100%",
                                padding: "6px 8px",
                                borderRadius: "6px",
                                border: "1px solid #cbd5e1",
                                fontSize: "var(--pma-text-sm, 12.5px)",
                                boxSizing: "border-box",
                                background: isAutoPlaceholder(editAppId) ? "#f1f5f9" : "#ffffff",
                              }}
                            />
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
                              disabled={isAutoPlaceholder(editAppId)}
                              style={{
                                width: "100%",
                                padding: "6px 8px",
                                borderRadius: "6px",
                                border: "1px solid #cbd5e1",
                                fontSize: "var(--pma-text-sm, 12.5px)",
                                boxSizing: "border-box",
                                background: isAutoPlaceholder(editAppId) ? "#f1f5f9" : "#ffffff",
                              }}
                            />
                          </div>
                          <div>
                            <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                              VAT
                            </label>
                            <select
                              value={editVat}
                              onChange={(e) => setEditVat(e.target.value)}
                              disabled={isAutoPlaceholder(editAppId)}
                              style={{
                                width: "100%",
                                padding: "6px 8px",
                                borderRadius: "6px",
                                border: "1px solid #cbd5e1",
                                fontSize: "var(--pma-text-sm, 12.5px)",
                                boxSizing: "border-box",
                                background: isAutoPlaceholder(editAppId) ? "#f1f5f9" : "#ffffff",
                              }}
                            >
                              <option value="Yes">Yes</option>
                              <option value="No">No</option>
                            </select>
                          </div>
                          <div>
                            <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                              Status
                            </label>
                            <select
                              value={editStatus}
                              onChange={(e) => setEditStatus(e.target.value)}
                              style={{
                                width: "100%",
                                padding: "6px 8px",
                                borderRadius: "6px",
                                border: "1px solid #cbd5e1",
                                fontSize: "var(--pma-text-sm, 12.5px)",
                                boxSizing: "border-box",
                                background: "#ffffff",
                              }}
                            >
                              <option value="">None</option>
                              {EXPENSE_STATUS_OPTIONS.map((st) => (
                                <option key={st} value={st}>
                                  {st}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                              Received / expected date
                            </label>
                            <DateInput
                              value={editRecDate}
                              outputFormat="iso"
                              onChange={(e) => setEditRecDate(e.target.value)}
                              disabled={isAutoPlaceholder(editAppId)}
                              style={{
                                width: "100%",
                                padding: "6px 8px",
                                borderRadius: "6px",
                                border: "1px solid #cbd5e1",
                                fontSize: "var(--pma-text-sm, 12.5px)",
                                boxSizing: "border-box",
                              }}
                            />
                          </div>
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
                              disabled={editStatus === "Paid" || isAutoPlaceholder(editAppId)}
                              style={{
                                width: "100%",
                                padding: "6px 8px",
                                borderRadius: "6px",
                                border: "1px solid #cbd5e1",
                                fontSize: "var(--pma-text-sm, 12.5px)",
                                boxSizing: "border-box",
                              }}
                            />
                          </div>
                        </div>
                        {liveEditPreviewPaymentDate && (
                          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                            Projected payment date:{" "}
                            <strong style={{ color: "#0f172a" }}>
                              {formatInvoiceDateDdMmmYy(liveEditPreviewPaymentDate)}
                            </strong>
                          </div>
                        )}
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

                    {/* Job Direct Cost Budget Progress & Sibling Costs */}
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
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", color: "#475569" }}>
                          <span>
                            {primaryBudgetLabel}:{" "}
                            <strong style={{ color: "#0f172a" }}>
                              {fmtCurrency(primaryBudget, currencySymbol, thousandsSeparator)}
                            </strong>
                          </span>
                          {(attJob.isFixedRetainer || attJob.isVariableRetainer) && ps?.isPeriodOverridden && (
                            <span
                              title={`Custom direct costs budget for ${ps.periodLabel} — differs from the retainer's default budget of ${fmtCurrency(ps.basePeriodBudget, currencySymbol, thousandsSeparator)}${(ps.rowInterval || 1) > 1 ? "" : "/mo"}`}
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
                              {`Custom (default ${fmtCurrency(ps.basePeriodBudget, currencySymbol, thousandsSeparator)}${(ps.rowInterval || 1) > 1 ? "" : "/mo"})`}
                            </span>
                          )}
                        </div>
                        <div style={{ color: "#475569" }}>
                          Committed:{" "}
                          <strong style={{ color: "#0047AB" }}>
                            {fmtCurrency(primaryCommitted, currencySymbol, thousandsSeparator)}
                          </strong>
                          {" · "}
                          Remaining budget:{" "}
                          <strong style={{ color: primaryRemaining >= -0.01 ? "#15803d" : "#b91c1c" }}>
                            {fmtCurrency(primaryRemaining, currencySymbol, thousandsSeparator)}
                          </strong>
                        </div>
                      </div>
                      <div style={{ width: "100%", height: "6px", background: "#f1f5f9", borderRadius: "3px", overflow: "hidden", flexShrink: 0 }}>
                        <div
                          style={{
                            width: `${primaryPct}%`,
                            height: "100%",
                            background: primaryCommitted > primaryBudget + 0.01 ? "#dc2626" : "#0047AB",
                          }}
                        />
                      </div>

                      {(td || (ps && !isReadOnly)) && (
                        <div
                          style={{
                            padding: "6px 10px",
                            borderRadius: "6px",
                            background: "#f8fafc",
                            border: "1px solid #e2e8f0",
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            flexWrap: "wrap",
                            gap: "8px",
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            flexShrink: 0,
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", color: "#475569" }}>
                            {td ? (
                              <span>
                                Retainer to date ({td.rangeLabel} · {td.monthCount} {td.monthCount === 1 ? "month" : "months"}):{" "}
                                <strong style={{ color: "#0f172a" }}>
                                  {fmtCurrency(td.budgetToDate, currencySymbol, thousandsSeparator)}
                                </strong>{" "}
                                budget ·{" "}
                                <strong style={{ color: "#0047AB" }}>
                                  {fmtCurrency(td.committedToDate, currencySymbol, thousandsSeparator)}
                                </strong>{" "}
                                committed ·{" "}
                                <strong style={{ color: td.remainingToDate >= -0.01 ? "#15803d" : "#b91c1c" }}>
                                  {fmtCurrency(td.remainingToDate, currencySymbol, thousandsSeparator)}
                                </strong>{" "}
                                remaining
                              </span>
                            ) : attJob.isFixedRetainer && attJob.monthlyDcNum > 0 ? (
                              <span>
                                Scheduled monthly direct costs:{" "}
                                <strong style={{ color: "#0f172a" }}>
                                  {fmtCurrency(attJob.monthlyDcNum, currencySymbol, thousandsSeparator)}/mo
                                </strong>
                              </span>
                            ) : null}
                          </div>
                          {ps && !isReadOnly && (
                            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                              <button
                                type="button"
                                disabled={actionBusy}
                                onClick={() => {
                                  setPeriodBudgetInput(String(ps.effectivePeriodBudget ?? 0));
                                  setIsEditingSlot(false);
                                  setDeleteConfirmJob(null);
                                  setEditingPeriodBudgetJobId(attJob.jobId);
                                }}
                                style={{
                                  background: "none",
                                  border: "none",
                                  padding: 0,
                                  color: "#0047AB",
                                  fontSize: "var(--pma-text-xs, 11.5px)",
                                  fontWeight: 600,
                                  cursor: "pointer",
                                }}
                              >
                                Adjust period budget
                              </button>
                              {ps.isPeriodOverridden && (
                                <button
                                  type="button"
                                  disabled={actionBusy}
                                  onClick={() =>
                                    handleSavePeriodDirectCostBudget(attJob, { resetToBase: true })
                                  }
                                  style={{
                                    background: "none",
                                    border: "none",
                                    padding: 0,
                                    color: "#475569",
                                    fontSize: "var(--pma-text-xs, 11.5px)",
                                    fontWeight: 600,
                                    cursor: "pointer",
                                    textDecoration: "underline",
                                  }}
                                >
                                  Reset to {fmtCurrency(ps.basePeriodBudget, currencySymbol, thousandsSeparator)}
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )}

                      {siblingItems.length > 0 && (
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
                            Direct costs on this job ({siblingItems.length})
                          </div>
                          <div
                            ref={(el) => {
                              if (el) jobCostsScrollRefs.current.set(attJob.jobId, el);
                              else jobCostsScrollRefs.current.delete(attJob.jobId);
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
                              minHeight: canFlexFitDesktop && siblingItems.length > 2 ? "110px" : "auto",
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
                            <table style={{ width: "100%", minWidth: "520px", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)", tableLayout: "fixed" }}>
                              <thead>
                                <tr style={{ color: "#64748b", fontSize: "var(--pma-text-xs, 11px)" }}>
                                  <th style={{ position: "sticky", top: 0, zIndex: 2, background: "#f8fafc", borderBottom: "1px solid #e2e8f0", padding: "6px 10px", textAlign: "left", fontWeight: 600, width: "34%" }}>Supplier / description</th>
                                  <th style={{ position: "sticky", top: 0, zIndex: 2, background: "#f8fafc", borderBottom: "1px solid #e2e8f0", padding: "6px 10px", textAlign: "left", fontWeight: 600, width: "18%" }}>Status</th>
                                  <th style={{ position: "sticky", top: 0, zIndex: 2, background: "#f8fafc", borderBottom: "1px solid #e2e8f0", padding: "6px 10px", textAlign: "left", fontWeight: 600, width: "18%" }}>Received date</th>
                                  <th style={{ position: "sticky", top: 0, zIndex: 2, background: "#f8fafc", borderBottom: "1px solid #e2e8f0", padding: "6px 10px", textAlign: "right", fontWeight: 600, width: "18%", whiteSpace: "nowrap" }}>Amount (excl. VAT)</th>
                                  <th style={{ position: "sticky", top: 0, zIndex: 2, background: "#f8fafc", borderBottom: "1px solid #e2e8f0", padding: "6px 10px", textAlign: "right", fontWeight: 600, width: "12%" }} aria-label="Action" />
                                </tr>
                              </thead>
                              <tbody>
                                {monthGroups.map((group, gIdx) => (
                                  <React.Fragment key={group.monthKey}>
                                    <tr
                                      ref={
                                        group.isActiveMonth
                                          ? (el) => {
                                              if (el) activeMonthHeaderRefs.current.set(attJob.jobId, el);
                                              else activeMonthHeaderRefs.current.delete(attJob.jobId);
                                            }
                                          : undefined
                                      }
                                      data-month-key={group.monthKey}
                                      data-active-month={group.isActiveMonth ? "true" : "false"}
                                      style={{
                                        background: group.isActiveMonth ? "#eff6ff" : "#f1f5f9",
                                        borderTop: gIdx === 0 ? "none" : "1px solid #cbd5e1",
                                        borderBottom: "1px solid #cbd5e1",
                                      }}
                                    >
                                      <td colSpan={5} style={{ padding: "5px 10px" }}>
                                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "var(--pma-text-xs, 11px)" }}>
                                          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                            <span style={{ fontWeight: 700, color: group.isActiveMonth ? "#0047AB" : "#0f172a" }}>
                                              {group.monthLabel}
                                            </span>
                                            {group.entries.length > 1 && (
                                              <span style={{ color: "#64748b", fontWeight: 500 }}>
                                                · {group.entries.length} costs
                                              </span>
                                            )}
                                          </div>
                                          <div style={{ color: "#475569", fontVariantNumeric: "tabular-nums" }}>
                                            {(attJob.isFixedRetainer || attJob.isVariableRetainer) && group.periodBudget !== null ? (
                                              <span>
                                                Budget: <strong style={{ color: "#0f172a" }}>{fmtCurrency(group.periodBudget, currencySymbol, thousandsSeparator)}</strong>
                                                {" · "}
                                                Committed: <strong style={{ color: group.committedNetAmount > group.periodBudget + 0.01 ? "#b91c1c" : "#0047AB" }}>{fmtCurrency(group.committedNetAmount, currencySymbol, thousandsSeparator)}</strong>
                                              </span>
                                            ) : (
                                              <span>
                                                Total: <strong style={{ color: "#0f172a" }}>{fmtCurrency(group.totalNetAmount, currencySymbol, thousandsSeparator)}</strong>
                                              </span>
                                            )}
                                          </div>
                                        </div>
                                      </td>
                                    </tr>
                                    {group.entries.map((entry, eIdx) => {
                                      const sib = entry.item;
                                      const isCurrent = sib.id === item.id;
                                      const sibPill = getStatusPill(sib.status === "None" ? "" : sib.status);
                                      const sibTitle = sib.isPlaceholder
                                        ? "Placeholder"
                                        : sib.supplier || sib.displayDescription || "Direct cost";
                                      const isLastRow = gIdx === monthGroups.length - 1 && eIdx === group.entries.length - 1;
                                      return (
                                        <tr
                                          key={`${group.monthKey}:${sib.id}:${eIdx}`}
                                          onClick={() => {
                                            if (!isCurrent) onSelectItem?.(sib);
                                          }}
                                          style={{
                                            borderBottom: isLastRow ? "none" : "1px solid #e2e8f0",
                                            background: isCurrent ? "#f8fbff" : "#ffffff",
                                            cursor: isCurrent ? "default" : "pointer",
                                          }}
                                          onMouseEnter={(e) => {
                                            if (!isCurrent) e.currentTarget.style.backgroundColor = "#f8fafc";
                                          }}
                                          onMouseLeave={(e) => {
                                            e.currentTarget.style.backgroundColor = isCurrent ? "#f8fbff" : "#ffffff";
                                          }}
                                        >
                                          <td style={{ padding: "7px 10px", verticalAlign: "middle", overflowWrap: "break-word" }}>
                                            {sib.isPlaceholder ? (
                                              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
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
                                                    whiteSpace: "nowrap",
                                                  }}
                                                >
                                                  Placeholder
                                                </span>
                                                {extractPlaceholderPeriodSuffix(sib) && (
                                                  <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 500, whiteSpace: "nowrap" }}>
                                                    {extractPlaceholderPeriodSuffix(sib)}
                                                  </span>
                                                )}
                                              </div>
                                            ) : (
                                              <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0f172a" }}>
                                                {sibTitle}
                                              </span>
                                            )}
                                          </td>
                                          <td style={{ padding: "7px 10px", verticalAlign: "middle" }}>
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
                                          <td style={{ padding: "7px 10px", verticalAlign: "middle", color: "#475569", whiteSpace: "nowrap" }}>
                                            {formatInvoiceDateDdMmmYy(sib.recDate)}
                                          </td>
                                          <td
                                            style={{
                                              padding: "7px 10px",
                                              verticalAlign: "middle",
                                              textAlign: "right",
                                              fontSize: "var(--pma-text-sm, 12.5px)",
                                              fontWeight: 700,
                                              color: "#0f172a",
                                              fontVariantNumeric: "tabular-nums",
                                              whiteSpace: "nowrap",
                                            }}
                                          >
                                            {fmtCurrency(entry.displayNetAmount, currencySymbol, thousandsSeparator)}
                                          </td>
                                          <td style={{ padding: "7px 10px", verticalAlign: "middle", textAlign: "right", whiteSpace: "nowrap" }}>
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
                                                Current
                                              </span>
                                            ) : (
                                              <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: "#0047AB" }}>
                                                View →
                                              </span>
                                            )}
                                          </td>
                                        </tr>
                                      );
                                    })}
                                  </React.Fragment>
                                ))}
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

          {/* Accounting Line Items & Bill Attachments (embedded, deduplicated — positioned below Attached job) */}
          {!item.isPlaceholder && hasAccountingIntegration && Boolean(item.appId || item.reference) && (
            <ExpenseDetailsContent
              embedded={true}
              surface="portal"
              isAdmin={effectiveSysAdmin}
              clientId={clientId}
              clientName={clientName}
              expenseId={item.appId || ""}
              reference={item.reference || ""}
              description={item.rawDescription || item.displayDescription || ""}
              fallbackSummary={{
                supplierName: item.supplier,
                amount: item.netAmount,
                vatAmount: item.vatAmount,
                grossAmount: item.grossAmount,
                status: item.accountingStatus || item.status,
                date: item.recDate,
                dueDate: item.dueDate,
                datePaid: item.paidDate,
                sourceType: item.sourceType || "",
                accountName: item.accountName,
                currencyCode: item.currencyCode,
              }}
            />
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            padding: mobileViewport ? "10px 16px" : "8px 18px",
            borderTop: "1px solid #e2e8f0",
            background: "#f8fafc",
            display: "flex",
            justifyContent: "flex-end",
            flexShrink: 0,
          }}
        >
          <button
            type="button"
            disabled={actionBusy}
            onClick={() => onClose?.()}
            style={{
              padding: "7px 14px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#334155",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Close
          </button>
        </div>
      </div>

      {showAddContractorModal && (
        <AddContractorModal
          clientId={clientId}
          clientName={clientName}
          initialName={item.supplier || ""}
          initialVat={Math.abs(Number(item.vatAmount) || 0) > 0.005 ? "Yes" : "No"}
          zIndex={Math.max(10065, (Number(zIndex) || 10050) + 10)}
          onClose={() => setShowAddContractorModal(false)}
          onSuccess={async (newItem) => {
            setShowAddContractorModal(false);
            if (newItem?.id) {
              setSelectedContractorUuid(newItem.id);
            }
            await onMutated?.({ alsoRefreshKeyData: true });
          }}
        />
      )}

      {placeholderChoicePrompt && (
        <PlaceholderChoiceModal
          isOpen={true}
          type="expense"
          job={placeholderChoicePrompt.candidate.job}
          itemToPlace={{
            appId: item.rawAppId || item.appId || "",
            amount: item.netAmount,
            desc: item.supplier || item.displayDescription || "",
          }}
          manualPlaceholders={placeholderChoicePrompt.manualPlaceholders}
          onReplaceManual={(chosen) => {
            const ctx = placeholderChoicePrompt;
            setPlaceholderChoicePrompt(null);
            proceedAfterPlaceholderCheck(ctx.candidate, {
              replacePlaceholderSlot: {
                expenseUuid: chosen.expenseUuid || chosen.uuid || null,
                slotIndex: chosen.slotIndex ?? null,
                slotNum: chosen.slotNumber || chosen.slotNum || 1,
                rowNumber: chosen.rowNumber || null,
                appId: chosen.appId || "",
                desc: chosen.desc || chosen.description || "",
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

      <ExpenseDetailsModal
        isOpen={Boolean(inspectContractorBillTarget)}
        target={inspectContractorBillTarget}
        surface="portal"
        isAdmin={effectiveSysAdmin}
        onClose={() => setInspectContractorBillTarget(null)}
      />
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
