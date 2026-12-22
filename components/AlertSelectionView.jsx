import React, { useState, useMemo, useEffect } from "react";
import Link from "next/link";
import Spinner from "./Spinner";
import DateInput from "./DateInput";
import TruncatedCode from "./TruncatedCode";
import RetainerAlertResolutionModal from "./RetainerAlertResolutionModal";
import RetainerSplitInvoiceModal from "./RetainerSplitInvoiceModal";
import RetainerChangeSendDatesModal from "./RetainerChangeSendDatesModal";
import NonAdminAlertListView from "./NonAdminAlertListView";
import PmaJobModalHost from "./jobs/PmaJobModalHost";
import OutgoingsDetailModal from "./OutgoingsDetailModal";
import InvoiceDetailsModal from "./InvoiceDetailsModal";
import ExpenseDetailsModal from "./ExpenseDetailsModal";
import DeleteInvoiceFromPulseModal from "./DeleteInvoiceFromPulseModal";
import DeleteExpenseFromPulseModal from "./DeleteExpenseFromPulseModal";
import YeJournalReviewModal from "./expenses/YeJournalReviewModal";
import FixedDepreciationActualsAlertCard from "./expenses/FixedDepreciationActualsAlertCard";
import CrmDataCorrectionAlertCard from "./CrmDataCorrectionAlertCard";
import CrmOverrideAlertCard from "./CrmOverrideAlertCard";
import UninvoicedRevenueQuickActions from "./UninvoicedRevenueQuickActions";
import ProactiveFinancialComparisonTable from "./alerts/ProactiveFinancialComparisonTable";
import ProactiveFinancialImpactNote from "./alerts/ProactiveFinancialImpactNote";
import ProactiveJobQuickActions from "./alerts/ProactiveJobQuickActions";
import OutgoingsGapQuickActions from "./alerts/OutgoingsGapQuickActions";
import AlertSnoozeMenu from "./alerts/AlertSnoozeMenu";
import AnimatedAlertExitWrapper, { getAlertExitCardStyle } from "./alerts/AnimatedAlertExitWrapper";
import UnallocatedCreditNoteCard from "./alerts/UnallocatedCreditNoteCard";
import UnlinkedCommissionPayeeCard from "./alerts/UnlinkedCommissionPayeeCard";
import PayableCommissionAlertCard from "./alerts/PayableCommissionAlertCard";
import StaleCarryoverAlertCard from "./cash/StaleCarryoverAlertCard";
import { canUserOverrideCrm } from "../utils/crmSyncPermissions";
import { classifyRetroactiveOutgoingsYeJournalLink } from "../utils/yeJournalHelpers";
import { resolveProactiveJobTypeLabel } from "../utils/proactiveFinancialImpact";
import { useBulkActions } from "../hooks/useBulkActions";
import { useAlertExitMap } from "../hooks/useAlertExitMap";
import { useTasks } from "../contexts/TaskContext";
import { useTriage } from "../contexts/TriageContext";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useAuth } from "../hooks/useAuth";
import { useModalEscape } from "../hooks/useModalEscape";
import { ToastBottomOffsetReserve } from "./ToastHost";
import {
  buildAlertRemovalIds,
  getDiscrepancyAlertIdentityKey,
  getProactiveAlertIdentityKey,
} from "../utils/alertIdentityKeys";
import {
  ALERT_EXIT_TOTAL_MS,
  collectAlertExitKeys,
  formatSnoozeFeedback,
  getAlertExitState,
} from "../utils/alertExitAnimation";
import { toast } from "../utils/toastManager";
import { ADMIN_ONLY_ALERT_TYPES, KNOWN_PROACTIVE_ALERT_TYPES, INFO_ALERT_TYPE_ORDER, PROACTIVE_ALERT_TYPE_ORDER, ALERT_PRIORITY_TIERS, ALERT_PRIORITY_META, getAlertPriorityTier, computeSnoozePresetIso, formatSnoozePresetShortDate, recordRecentCustomSnooze, formatAlertNoteDate, groupAlertsDeterministically, getProactiveAlertBulkKey, stripRowInfo, sanitizeSpreadsheetTerms, parseRetroactiveOutgoingsDetail, parseUnreceivedExpensesDetail, parseStaleExpenseDetail, parseInfoAlertDetail, getInfoCardTitle, getProactiveCardTitle, filterAnalysisResultsForAlert, getNoActionAnalysisBanner, getCleanPLCategoryName, getAlertJobTarget, formatSeenTimestamp, formatLikelihood, parseRevenueMismatchDetail, parseDirectCostsMismatchDetail, toInputDateFormat, parseSheetDate, toSheetDateFormat, isNoEndDateSentinel, formatJobEndDateDisplay, isStaleInvoiceSuppressedByRetainerAlert, isCreditNoteAlert, isPlaceholderExpense, getExpenseSourceTypeInfo, formatSignedGbp } from "../utils/helpers";

const RICH_NOACTION_FLAG_GROUP = {
  crmCopiedConfChecked: "crm",
  crmCopiedConfUnchecked: "crm",
  crmCopiedConfDelete: "crm",
  retainerInvoicesCreated: "invoice",
  retainerInvoicesDeleted: "invoice",
  invoiceStaleUnsentChanges: "invoice",
};

const KNOWN_PROACTIVE_TYPES = KNOWN_PROACTIVE_ALERT_TYPES;

function AdminBadge({ style = {}, show = true }) {
  if (!show) return null;
  return (
    <span
      title="Visible to Admins only"
      style={{
        display: "inline-block",
        marginLeft: "8px",
        padding: "1px 6px",
        fontSize: "10px",
        fontWeight: "700",
        textTransform: "uppercase",
        letterSpacing: "0.5px",
        borderRadius: "10px",
        backgroundColor: "#f1f5f9",
        color: "#64748b",
        border: "1px solid #cbd5e1",
        lineHeight: "13px",
        verticalAlign: "middle",
        ...style,
      }}
    >
      Admin
    </span>
  );
}

export default function AlertSelectionView({
  styles, setScreen, getFlagName, getAlertSummary,
  PROACTIVE_TYPE_LABELS, openCreateTaskModal: propOpenCreateTaskModal, setActiveNav,
  onNavInvoices, onNavOutgoings, onNavPassThrough, onNavCommissions,
  isAdmin: propIsAdmin, user,
  managedClient, onClearManagedClient,
  allClients = [], isSingleClientUser = false,
  isAssignOverlayOpen = false
}) {
  const auth = useAuth();
  const currentUser = user || auth.user;
  const effectiveUserEmail =
    currentUser?.email ||
    (typeof window !== "undefined" ? window.__PULSE_SESSION_USER__?.email : "") ||
    "";
  const isAdmin = propIsAdmin !== undefined
    ? propIsAdmin
    : !!(currentUser?.isAdmin || currentUser?.role === "Admin");
  const [retainerAlertResolution, setRetainerAlertResolution] = useState(null);
  const [retainerSplitInvoice, setRetainerSplitInvoice] = useState(null);
  const [retainerChangeSendDates, setRetainerChangeSendDates] = useState(null);
  const [acknowledgingKey, setAcknowledgingKey] = useState(null);
  const localExitMap = useAlertExitMap();
  const [selectedClassifications, setSelectedClassifications] = useState({});
  const [applyingClassification, setApplyingClassification] = useState({});
  const [classificationMsg, setClassificationMsg] = useState({});
  const [partPaidDates, setPartPaidDates] = useState({});
  const [updatingPartPaid, setUpdatingPartPaid] = useState({});
  const [partPaidMsg, setPartPaidMsg] = useState({});
  const [viewingJobTarget, setViewingJobTarget] = useState(null);
  const [viewingOutgoingsTarget, setViewingOutgoingsTarget] = useState(null);
  const [viewingInvoiceDetails, setViewingInvoiceDetails] = useState(null);
  const [viewingExpenseDetails, setViewingExpenseDetails] = useState(null);
  const [deleteInvoiceTarget, setDeleteInvoiceTarget] = useState(null);
  const [deleteExpenseTarget, setDeleteExpenseTarget] = useState(null);
  const [yeJournalModalTarget, setYeJournalModalTarget] = useState(null);
  const [tidyingAlertKey, setTidyingAlertKey] = useState(null);
  const [expandedAutoLogAlerts, setExpandedAutoLogAlerts] = useState({});
  const [autoLogModalAlert, setAutoLogModalAlert] = useState(null);
  const [copiedAutoLog, setCopiedAutoLog] = useState(false);
  const [alertSearchQuery, setAlertSearchQuery] = useState("");
  const [alertPriorityFilter, setAlertPriorityFilter] = useState("all");
  const [alertTypeFilter, setAlertTypeFilter] = useState("all");
  const [bulkReviewAfterDate, setBulkReviewAfterDate] = useState("");
  const [bulkAlsoIgnoreInInbox, setBulkAlsoIgnoreInInbox] = useState(false);

  const { allClientsMap, invalidateCachedClientData } = useAppGlobals();

  const {
    selectedClient, clientAlerts, setClientAlerts, clientNoActionAlerts, proactiveAlerts,
    setProactiveAlerts, setProactiveCountsByClient, groupedAlerts: rawGroupedAlerts, clientsWithFlags,
    acceptError, setAcceptError, selectAlert, resolvedNoActionFlags, setResolvedNoActionFlags,
    setClientsWithFlags, sessionId, autoClearFlags, handlePostClear, noActionAnalysis,
    noActionAnalysisLoading, analyzeNoActionFlag, setProcessedAlerts, allNoActionResolved,
    loadProactiveAlerts, isLoading, selectingClient, markProactiveAlertDismissed, unmarkProactiveAlertDismissed,
    exitingAlerts: ctxExitingAlerts,
    updatedPulseKeys: ctxUpdatedPulseKeys,
    isAlertExiting: ctxIsAlertExiting,
    beginAlertExit: ctxBeginAlertExit,
    clearAlertExit: ctxClearAlertExit,
    animateAlertExit: ctxAnimateAlertExit,
    pulseUpdatedAlerts: ctxPulseUpdatedAlerts,
  } = useTriage();

  const exitingAlerts = ctxExitingAlerts || localExitMap.exitingAlerts;
  const updatedPulseKeys = ctxUpdatedPulseKeys || localExitMap.updatedPulseKeys;
  const isAlertExiting = ctxIsAlertExiting || localExitMap.isAlertExiting;
  const beginAlertExit = ctxBeginAlertExit || localExitMap.beginAlertExit;
  const clearAlertExit = ctxClearAlertExit || localExitMap.clearAlertExit;
  const animateAlertExit = ctxAnimateAlertExit || localExitMap.animateAlertExit;
  const pulseUpdatedAlerts = ctxPulseUpdatedAlerts || localExitMap.pulseUpdatedAlerts;

  const resolvedNoActionFlagsRef = React.useRef(resolvedNoActionFlags);
  useEffect(() => {
    resolvedNoActionFlagsRef.current = resolvedNoActionFlags;
  }, [resolvedNoActionFlags]);

  useEffect(() => {
    setAlertSearchQuery("");
    setAlertPriorityFilter("all");
    setAlertTypeFilter("all");
  }, [selectedClient?.clientId, selectedClient?.clientName]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 768px) and (orientation: portrait)");
    const resetIfPortrait = (matches) => {
      if (matches) {
        setAlertSearchQuery("");
        setAlertPriorityFilter("all");
        setAlertTypeFilter("all");
      }
    };
    resetIfPortrait(mq.matches);
    const handleChange = (e) => resetIfPortrait(e.matches);
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", handleChange);
      return () => mq.removeEventListener("change", handleChange);
    }
    if (typeof mq.addListener === "function") {
      mq.addListener(handleChange);
      return () => mq.removeListener(handleChange);
    }
  }, []);

  const clientHasManager = useMemo(() => {
    if (selectedClient?.hasClientManager !== undefined) return !!selectedClient.hasClientManager;
    const cName = selectedClient?.clientName;
    if (!cName || !allClientsMap) return false;
    if (allClientsMap[cName]) return !!allClientsMap[cName].hasClientManager;
    const match = Object.values(allClientsMap).find(c => c.clientName && c.clientName.toLowerCase() === cName.toLowerCase());
    return !!match?.hasClientManager;
  }, [selectedClient, allClientsMap]);

  const getClientInfoForAlert = (alertObj, explicitClientName = "") => {
    const cName = explicitClientName || alertObj?.clientName || selectedClient?.clientName || "";
    const cNameLower = String(cName).trim().toLowerCase();

    const fromFlags = (clientsWithFlags || []).find(c =>
      c?.clientName && (c.clientName === cName || (cNameLower && c.clientName.toLowerCase() === cNameLower))
    ) || null;

    const fromMap = (allClientsMap && cName)
      ? (allClientsMap[cName] || Object.values(allClientsMap).find(cl => cl?.clientName && cl.clientName.toLowerCase() === cNameLower) || null)
      : null;

    const fromAllClients = (allClients || []).find(c =>
      c?.clientName && (c.clientName === cName || (cNameLower && c.clientName.toLowerCase() === cNameLower))
    ) || null;

    const fromSelected = (selectedClient && (!cNameLower || selectedClient.clientName?.toLowerCase() === cNameLower))
      ? selectedClient
      : null;

    const fromManaged = (managedClient && cNameLower && managedClient.clientName?.toLowerCase() === cNameLower)
      ? managedClient
      : null;

    const sources = [fromSelected, fromMap, fromAllClients, fromManaged, fromFlags, alertObj, alertObj?.metadata];
    const resolvedClientId = sources.find(s => s?.pulseClientId || s?.clientId)?.pulseClientId
      || sources.find(s => s?.clientId)?.clientId
      || "";

    if (!fromFlags && !fromMap && !fromAllClients && !fromSelected && !fromManaged && !resolvedClientId && !cName) {
      return null;
    }

    return {
      ...(fromMap || {}),
      ...(fromAllClients || {}),
      ...(fromFlags || {}),
      ...(fromManaged || {}),
      ...(fromSelected || {}),
      clientName: cName || fromSelected?.clientName || fromMap?.clientName || fromAllClients?.clientName || fromFlags?.clientName || "",
      ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
    };
  };

  const handleViewJobOrExpense = (target) => {
    if (!target) return;
    if (target.isOutgoings) {
      setViewingOutgoingsTarget(target);
    } else {
      setViewingJobTarget(target);
    }
  };

  const openInvoiceDetailsFromAlert = (alertObj, invoiceNo, fallbackSummary = {}, initialLineItems = []) => {
    const cleanNo = String(invoiceNo || "").replace(/^#/, "").trim();
    if (!cleanNo) return;
    const cInfo = getClientInfoForAlert(alertObj);
    const resolvedClientId = cInfo?.clientId || selectedClient?.clientId || alertObj?.pulseClientId || alertObj?.clientId || "";
    setViewingInvoiceDetails({
      invoiceNo: cleanNo,
      ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
      clientName: alertObj?.clientName || cInfo?.clientName || selectedClient?.clientName || "",
      initialLineItems: Array.isArray(initialLineItems) ? initialLineItems : [],
      fallbackSummary,
    });
  };

  const openExpenseDetailsFromAlert = (alertObj, expenseId, fallbackSummary = {}) => {
    const cleanId = String(expenseId || "").replace(/^#/, "").trim();
    const cleanRef = String(fallbackSummary?.reference || "").trim();
    if (!cleanId && !cleanRef) return;
    const cInfo = getClientInfoForAlert(alertObj);
    setViewingExpenseDetails({
      expenseId: cleanId,
      reference: cleanRef,
      description: fallbackSummary?.description || "",
      ...(cInfo?.clientId || selectedClient?.clientId || alertObj?.pulseClientId || alertObj?.clientId
        ? { clientId: cInfo?.clientId || selectedClient?.clientId || alertObj?.pulseClientId || alertObj?.clientId }
        : {}),
      clientName: alertObj?.clientName || cInfo?.clientName || selectedClient?.clientName || "",
      fallbackSummary,
    });
  };

  const {
    setSnoozedTaskCount,
    refreshTaskCount,
    openSnoozeModal: ctxOpenSnoozeModal,
    openAlertNotesModal,
    getAlertNotesForItem,
    loadClientAlertNotes,
  } = useTasks();
  const handleOpenSnoozeModal = ctxOpenSnoozeModal || propOpenCreateTaskModal;

  const lastNotesClientRef = React.useRef("");
  useEffect(() => {
    const cName = selectedClient?.clientName || "";
    if (!cName || lastNotesClientRef.current === cName) return;
    lastNotesClientRef.current = cName;
    loadClientAlertNotes?.(cName);
  }, [selectedClient?.clientName, loadClientAlertNotes]);

  const renderNotesPreviewAndButton = (item, isProactive = false, isInfo = false, stopProp = false) => {
    const notes = getAlertNotesForItem ? getAlertNotesForItem(item) : [];
    const latestNote = notes.length > 0 ? notes[notes.length - 1] : null;
    const handleOpen = (e) => {
      if (stopProp) {
        e.stopPropagation();
        e.preventDefault();
      }
      if (openAlertNotesModal) {
        openAlertNotesModal(item, isProactive, isInfo);
      }
    };
    return (
      <div
        style={{
          marginTop: stopProp ? "6px" : "0",
          display: "flex",
          alignItems: "center",
          gap: "8px",
          flexWrap: "wrap",
          pointerEvents: stopProp ? "auto" : undefined,
        }}
      >
        <button
          type="button"
          className="triage-btn"
          onClick={handleOpen}
          onKeyDown={(e) => {
            if (stopProp && (e.key === "Enter" || e.key === " ")) {
              handleOpen(e);
            }
          }}
          style={{
            ...styles.buttonSecondary,
            fontSize: stopProp ? "11.5px" : "12px",
            padding: stopProp ? "3px 10px" : "4px 12px",
            color: notes.length > 0 ? "#4338ca" : "#475569",
            background: notes.length > 0 ? "#eef2ff" : "#ffffff",
            borderColor: notes.length > 0 ? "#c7d2fe" : "#cbd5e1",
            whiteSpace: "nowrap",
          }}
          title={notes.length > 0 ? `View or add notes (${notes.length})` : "Add a note to this alert"}
        >
          {notes.length > 0 ? `Notes (${notes.length})` : "Notes"}
        </button>
        {latestNote && (
          <span
            role="button"
            tabIndex={0}
            onClick={handleOpen}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") handleOpen(e);
            }}
            style={{
              fontSize: "11.5px",
              color: "#4338ca",
              background: "#f5f3ff",
              border: "1px solid #e0e7ff",
              borderRadius: "5px",
              padding: "2px 8px",
              cursor: "pointer",
              maxWidth: "420px",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
            title={sanitizeSpreadsheetTerms(stripRowInfo(latestNote.text || ""))}
          >
            {latestNote.authorName || latestNote.author || latestNote.authorEmail ? `${latestNote.authorName || latestNote.author || latestNote.authorEmail}: ` : ""}
            {sanitizeSpreadsheetTerms(stripRowInfo(latestNote.text || ""))}
            {latestNote.timestamp || latestNote.createdAt ? ` · ${formatAlertNoteDate(latestNote.timestamp || latestNote.createdAt)}` : ""}
          </span>
        )}
      </div>
    );
  };
  const {
    bulkMode, setBulkMode, bulkSelected, setBulkSelected,
    showBulkIgnoreModal, setShowBulkIgnoreModal, showBulkTaskModal, setShowBulkTaskModal,
    bulkIgnoreReason, setBulkIgnoreReason, bulkTaskNote, setBulkTaskNote,
    bulkTaskSnoozeDate, setBulkTaskSnoozeDate, bulkTaskSnoozeTime, setBulkTaskSnoozeTime,
    bulkSubmitting, setBulkSubmitting,
    proactiveBulkMode, setProactiveBulkMode, proactiveBulkSelected, setProactiveBulkSelected,
    proactiveBulkSubmitting, setProactiveBulkSubmitting, showProactiveBulkTaskModal, setShowProactiveBulkTaskModal,
    proactiveBulkTaskNote, setProactiveBulkTaskNote, proactiveBulkTaskSnoozeDate, setProactiveBulkTaskSnoozeDate,
    proactiveBulkTaskSnoozeTime, setProactiveBulkTaskSnoozeTime,
    infoBulkMode, setInfoBulkMode, infoBulkSelected, setInfoBulkSelected,
    infoBulkSubmitting, setInfoBulkSubmitting, showInfoBulkTaskModal, setShowInfoBulkTaskModal,
    infoBulkTaskNote, setInfoBulkTaskNote, infoBulkTaskSnoozeDate, setInfoBulkTaskSnoozeDate,
    infoBulkTaskSnoozeTime, setInfoBulkTaskSnoozeTime
  } = useBulkActions();

  const infoBulkBaseRef = React.useRef("");
  const prevInfoBulkRef = React.useRef(false);
  useEffect(() => {
    if (showInfoBulkTaskModal && !prevInfoBulkRef.current) {
      infoBulkBaseRef.current = JSON.stringify({
        note: infoBulkTaskNote || "",
        date: infoBulkTaskSnoozeDate || "",
        time: infoBulkTaskSnoozeTime || "07:00",
      });
    }
    prevInfoBulkRef.current = Boolean(showInfoBulkTaskModal);
  }, [showInfoBulkTaskModal, infoBulkTaskNote, infoBulkTaskSnoozeDate, infoBulkTaskSnoozeTime]);

  const proactiveBulkBaseRef = React.useRef("");
  const prevProactiveBulkRef = React.useRef(false);
  useEffect(() => {
    if (showProactiveBulkTaskModal && !prevProactiveBulkRef.current) {
      proactiveBulkBaseRef.current = JSON.stringify({
        note: proactiveBulkTaskNote || "",
        date: proactiveBulkTaskSnoozeDate || "",
        time: proactiveBulkTaskSnoozeTime || "07:00",
      });
    }
    prevProactiveBulkRef.current = Boolean(showProactiveBulkTaskModal);
  }, [showProactiveBulkTaskModal, proactiveBulkTaskNote, proactiveBulkTaskSnoozeDate, proactiveBulkTaskSnoozeTime]);

  const bulkTaskBaseRef = React.useRef("");
  const prevBulkTaskRef = React.useRef(false);
  useEffect(() => {
    if (showBulkTaskModal && !prevBulkTaskRef.current) {
      bulkTaskBaseRef.current = JSON.stringify({
        note: bulkTaskNote || "",
        date: bulkTaskSnoozeDate || "",
        time: bulkTaskSnoozeTime || "07:00",
      });
    }
    prevBulkTaskRef.current = Boolean(showBulkTaskModal);
  }, [showBulkTaskModal, bulkTaskNote, bulkTaskSnoozeDate, bulkTaskSnoozeTime]);

  useModalEscape(Boolean(showInfoBulkTaskModal), () => setShowInfoBulkTaskModal(false), {
    isSaving: Boolean(infoBulkSubmitting),
    hasUnsavedChanges: () =>
      Boolean(
        showInfoBulkTaskModal &&
          (infoBulkTaskNote.trim() !== "" ||
            JSON.stringify({
              note: infoBulkTaskNote || "",
              date: infoBulkTaskSnoozeDate || "",
              time: infoBulkTaskSnoozeTime || "07:00",
            }) !== infoBulkBaseRef.current)
      ),
  });

  useModalEscape(Boolean(showProactiveBulkTaskModal), () => setShowProactiveBulkTaskModal(false), {
    isSaving: Boolean(proactiveBulkSubmitting),
    hasUnsavedChanges: () =>
      Boolean(
        showProactiveBulkTaskModal &&
          (proactiveBulkTaskNote.trim() !== "" ||
            JSON.stringify({
              note: proactiveBulkTaskNote || "",
              date: proactiveBulkTaskSnoozeDate || "",
              time: proactiveBulkTaskSnoozeTime || "07:00",
            }) !== proactiveBulkBaseRef.current)
      ),
  });

  useModalEscape(Boolean(showBulkIgnoreModal), () => setShowBulkIgnoreModal(false), {
    isSaving: Boolean(bulkSubmitting),
    hasUnsavedChanges: Boolean(bulkIgnoreReason.trim() || bulkReviewAfterDate),
  });

  useModalEscape(Boolean(showBulkTaskModal), () => setShowBulkTaskModal(false), {
    isSaving: Boolean(bulkSubmitting),
    hasUnsavedChanges: () =>
      Boolean(
        showBulkTaskModal &&
          (bulkTaskNote.trim() !== "" ||
            JSON.stringify({
              note: bulkTaskNote || "",
              date: bulkTaskSnoozeDate || "",
              time: bulkTaskSnoozeTime || "07:00",
            }) !== bulkTaskBaseRef.current)
      ),
  });

  useModalEscape(Boolean(autoLogModalAlert), () => setAutoLogModalAlert(null));

  const isNoActionResolved = (na, resolvedSet = resolvedNoActionFlags) => {
    if (!resolvedSet || resolvedSet.size === 0) return false;
    const alertId = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
    return (
      resolvedSet.has(alertId) ||
      (na.fingerprintHash && resolvedSet.has(na.fingerprintHash)) ||
      (na.id && resolvedSet.has(na.id)) ||
      (na.flagDetail && resolvedSet.has(`${na.flagType}-${na.flagDetail}`))
    );
  };

  const acknowledgeProactiveAlert = (alertKey, rowIndex, options = {}) => {
    const alertData = proactiveAlerts.find(a => a.alertKey === alertKey || (rowIndex != null && a.rowIndex === rowIndex)) || null;
    const activeTarget = alertData || { alertKey, rowIndex };
    const activeKey = alertKey || (rowIndex != null ? `row-${rowIndex}` : null);
    if ((!activeKey && !alertData) || isAlertExiting(activeTarget)) return;

    if (typeof document !== "undefined" && document.activeElement) {
      document.activeElement.blur();
    }

    const exitHandle = beginAlertExit(activeTarget, {
      kind: options?.kind || "acknowledged",
      label: options?.label || "Acknowledged",
    });

    markProactiveAlertDismissed?.(alertData || alertKey, rowIndex);

    const matchesTargetAlert = (a) => {
      if (rowIndex != null && a.rowIndex != null) return a.rowIndex === rowIndex;
      if (alertKey && a.alertKey) return a.alertKey === alertKey;
      return false;
    };

    const syncProactiveCountsAndCache = (list) => {
      const counts = {};
      list.forEach(a => {
        const cName = a.clientName || a.metadata?.endClientName || a.metadata?.clientName;
        if (cName) counts[cName] = (counts[cName] || 0) + 1;
      });
      setProactiveCountsByClient(counts);
      try {
        localStorage.setItem("pulse_cached_proactive_alerts", JSON.stringify(list));
      } catch { }
    };

    let ackFailed = false;
    let ackSucceeded = false;
    let removedFromList = false;
    let pendingPostClear = false;

    const triggerPostClearIfReady = () => {
      if (!selectedClient || ackFailed) return;
      setProactiveAlerts(curr => {
        const remainingClientProactive = curr.filter(a => a.clientName === selectedClient?.clientName && !matchesTargetAlert(a));
        const infoDone = clientNoActionAlerts.every(na => isNoActionResolved(na) || isStaleInvoiceSuppressedByRetainerAlert(na, remainingClientProactive));
        if (clientAlerts.length === 0 && infoDone && remainingClientProactive.length === 0) {
          handlePostClear([], resolvedNoActionFlagsRef.current);
        }
        return curr;
      });
    };

    const removeTimer = setTimeout(() => {
      if (ackFailed) return;
      removedFromList = true;
      clearAlertExit(exitHandle.keys, exitHandle.token);

      setProactiveAlerts(prev => {
        const remaining = prev.filter(a => !matchesTargetAlert(a));
        syncProactiveCountsAndCache(remaining);
        return remaining;
      });

      if (ackSucceeded && pendingPostClear) {
        pendingPostClear = false;
        triggerPostClearIfReady();
      }
    }, ALERT_EXIT_TOTAL_MS);

    fetch("/api/triage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "acknowledge_proactive_alert",
        alertKey,
        rowIndex,
        ...(alertData?.pulseClientId || alertData?.clientId || selectedClient?.clientId
          ? { clientId: alertData?.pulseClientId || alertData?.clientId || selectedClient?.clientId }
          : {}),
        clientName: alertData?.clientName || selectedClient?.clientName,
        sessionId,
        alertData,
      }),
    }).then(async res => {
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not acknowledge alert. Please try again.");
      }
      ackSucceeded = true;
      toast.success(options?.toastMessage || "Alert acknowledged", {
        id: "alert-action-feedback",
        duration: 2800,
      });

      if (sessionId) {
        const alertIdsToRemove = [
          alertKey,
          alertData?.alertKey,
          alertData?.legacyAlertKey,
          alertData?.metadata?.legacyAlertKey,
          alertData?.fingerprintHash,
          rowIndex != null ? String(rowIndex) : null,
        ].filter(Boolean);
        fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "remove_alert", sessionId, alertIds: alertIdsToRemove }),
        }).catch(() => { });
      }

      if (removedFromList) {
        triggerPostClearIfReady();
      } else {
        pendingPostClear = true;
      }
    }).catch(err => {
      ackFailed = true;
      clearTimeout(removeTimer);
      unmarkProactiveAlertDismissed?.(alertData || alertKey, rowIndex);
      exitHandle.cancel();
      if (alertData) {
        setProactiveAlerts(prev => {
          const alreadyPresent = prev.some(a => matchesTargetAlert(a));
          const restored = alreadyPresent ? prev : [alertData, ...prev];
          syncProactiveCountsAndCache(restored);
          return restored;
        });
      }
      const rawMsg = err?.message || "Could not acknowledge alert. Please try again.";
      const displayMsg = isAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg);
      toast.error(displayMsg);
      console.error("Failed to acknowledge proactive alert:", err);
    });
  };

  /** Optimistically animates out and removes a resolved/deleted/snoozed proactive alert, syncing counts and local cache. */
  const removeResolvedProactiveAlert = (alertKey, rowIndex, options = {}) => {
    const resolvedAlertData = proactiveAlerts.find(a =>
      (rowIndex != null && a.rowIndex === rowIndex) || (alertKey && a.alertKey === alertKey)
    ) || null;
    const activeTarget = resolvedAlertData || { alertKey, rowIndex };
    if (isAlertExiting(activeTarget)) return;

    markProactiveAlertDismissed?.(resolvedAlertData || alertKey, rowIndex);
    const kind = options?.kind || "actioned";
    const label = options?.label || (kind === "snoozed" ? "Snoozed" : "Actioned");
    const toastMessage = options?.toastMessage === false
      ? null
      : (options?.toastMessage || (kind === "snoozed" ? "Alert snoozed" : "Alert actioned"));

    animateAlertExit(activeTarget, {
      kind,
      label,
      toastMessage,
      onComplete: () => {
        setProactiveAlerts(prev => {
          const remaining = prev.filter(a => {
            if (rowIndex != null && a.rowIndex != null) return a.rowIndex !== rowIndex;
            if (alertKey && a.alertKey) return a.alertKey !== alertKey;
            return true;
          });
          const counts = {};
          remaining.forEach(a => {
            const cName = a.clientName || a.metadata?.endClientName || a.metadata?.clientName;
            if (cName) counts[cName] = (counts[cName] || 0) + 1;
          });
          setProactiveCountsByClient(counts);
          try {
            localStorage.setItem("pulse_cached_proactive_alerts", JSON.stringify(remaining));
          } catch { }
          const remainingClientProactive = remaining.filter(a => a.clientName === selectedClient?.clientName);
          const infoDone = clientNoActionAlerts.every(na => isNoActionResolved(na) || isStaleInvoiceSuppressedByRetainerAlert(na, remainingClientProactive));
          if (selectedClient && clientAlerts.length === 0 && infoDone && remainingClientProactive.length === 0) {
            handlePostClear([], resolvedNoActionFlagsRef.current);
          }
          return remaining;
        });
      },
    });
  };

  const handleTidyJobLayout = async (alert, clientInfo, cName) => {
    if (!alert) return;
    const alertKey = alert.alertKey || (alert.rowIndex != null ? `row-${alert.rowIndex}` : "");
    const m = alert.metadata || {};
    const mergedClientInfo = getClientInfoForAlert(alert, cName);
    const resolvedClientName = cName || alert.clientName || mergedClientInfo?.clientName || selectedClient?.clientName || "";
    const resolvedClientId = clientInfo?.clientId || mergedClientInfo?.clientId || alert.pulseClientId || alert.clientId || selectedClient?.clientId || "";
    if (!resolvedClientId && !resolvedClientName) {
      setAcceptError(isAdmin ? "Could not find client configuration for this job." : "Could not find client configuration in Pulse.");
      return;
    }
    setTidyingAlertKey(alertKey);
    setAcceptError("");
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "tidy_job_layout",
          ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
          clientName: resolvedClientName,
          tabName: "Confirmed",
          confirmedRow: m.confirmedRow || alert.confirmedRow,
          jobUuid: m.jobUuid || alert.jobUuid || undefined,
          endClientName: m.endClientName || alert.endClientName || "",
          jobName: m.jobName || alert.jobName || "",
        }),
      });
      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || "Failed to tidy sheet layout.");
      }

      if (alert.alertKey) {
        await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "resolve_proactive_alert",
            alertKey: alert.alertKey,
            rowIndex: alert.rowIndex,
            alertData: alert,
            ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
            clientName: resolvedClientName,
            sessionId: sessionId || "",
            resolution: "Tidied sheet layout",
          }),
        }).catch((resolveErr) => {
          console.warn("Failed to mark proactive alert as resolved:", resolveErr);
        });
      }

      removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex);
    } catch (err) {
      console.error("Error tidying sheet layout:", err);
      setAcceptError(isAdmin ? (err.message || "Failed to tidy sheet layout.") : sanitizeSpreadsheetTerms(err.message || "Failed to tidy sheet layout."));
    } finally {
      setTidyingAlertKey(null);
    }
  };

  const handleApplyPLClassification = async (alert) => {
    const alertKey = alert.alertKey;
    const classification = selectedClassifications[alertKey] || alert.metadata?.suggestedClassification || alert.suggestedClassification || "delivery_expense";
    const categoryName = getCleanPLCategoryName(alert);
    const clientName = alert.clientName || selectedClient?.clientName;
    const clientInfo = getClientInfoForAlert(alert, clientName);
    const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
    setApplyingClassification(prev => ({ ...prev, [alertKey]: true }));
    setClassificationMsg(prev => ({ ...prev, [alertKey]: "" }));
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "classify_pl_category",
          ...(targetClientId ? { clientId: targetClientId } : {}),
          clientName,
          categoryName,
          classification,
          sessionId,
          alertKey,
          fingerprintHash: alert.fingerprintHash
        })
      });
      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || "Failed to classify category");
      }
      setClassificationMsg(prev => ({ ...prev, [alertKey]: "✓ Applied and synced!" }));

      setTimeout(() => {
        removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex, {
          kind: "actioned",
          label: "Applied",
          toastMessage: "P&L category mapped",
        });
      }, 250);
    } catch (err) {
      setClassificationMsg(prev => ({ ...prev, [alertKey]: `Error: ${err.message}` }));
    } finally {
      setApplyingClassification(prev => ({ ...prev, [alertKey]: false }));
    }
  };

  const handleSavePartPaidDate = async (alert) => {
    const alertKey = alert.alertKey;
    const m = alert.metadata || {};
    const defaultIso = m.isoTargetDate || toInputDateFormat(m.targetDate || alert.targetDate);
    const chosenDate = partPaidDates[alertKey] || defaultIso;
    if (!chosenDate) return;

    setUpdatingPartPaid(prev => ({ ...prev, [alertKey]: true }));
    setPartPaidMsg(prev => ({ ...prev, [alertKey]: "" }));

    try {
      const clientName = alert.clientName || selectedClient?.clientName;
      const clientInfo = getClientInfoForAlert(alert, clientName);
      const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";

      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_part_paid_date",
          ...(targetClientId ? { clientId: targetClientId } : {}),
          clientName,
          itemType: m.itemType || alert.itemType || "invoice",
          rowNumber: m.confirmedRow || alert.confirmedRow,
          slot: m.slot || alert.slot,
          jobUuid: m.jobUuid || alert.jobUuid || undefined,
          invoiceUuid: m.invoiceUuid || alert.invoiceUuid || undefined,
          outgoingItemUuid: m.outgoingItemUuid || alert.outgoingItemUuid || undefined,
          periodYm: m.periodYm || alert.periodYm || undefined,
          sendDate: m.sendDate || alert.sendDate,
          cellCoord: m.cellCoord || alert.cellCoord,
          appId: m.appId || alert.appId,
          newDate: chosenDate,
          alertKey: alert.alertKey || undefined,
          fingerprintHash: alert.fingerprintHash || undefined,
        })
      });

      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || "Failed to update date");
      }

      setPartPaidMsg(prev => ({ ...prev, [alertKey]: `✓ Updated to ${data.formattedNewDate}!` }));
      pulseUpdatedAlerts(alert);
      toast.success("Expected payment date updated", {
        id: "alert-action-feedback",
        duration: 3000,
      });

      setProactiveAlerts(prev => prev.map(a => {
        if (a.alertKey === alertKey) {
          const updatedMeta = {
            ...(a.metadata || {}),
            targetDate: data.formattedNewDate,
            isoTargetDate: data.isoDate,
            daysToPay: String(data.newDaysToPay ?? a.metadata?.daysToPay ?? "")
          };
          return {
            ...a,
            targetDate: data.formattedNewDate,
            isoTargetDate: data.isoDate,
            daysToPay: String(data.newDaysToPay ?? a.daysToPay ?? ""),
            metadata: updatedMeta
          };
        }
        return a;
      }));
    } catch (err) {
      setPartPaidMsg(prev => ({ ...prev, [alertKey]: `Error: ${err.message}` }));
    } finally {
      setUpdatingPartPaid(prev => ({ ...prev, [alertKey]: false }));
    }
  };

  const [salaryForecastStartDates, setSalaryForecastStartDates] = useState({});
  const [resolvingSalaryForecast, setResolvingSalaryForecast] = useState({});
  const [salaryForecastMsg, setSalaryForecastMsg] = useState({});
  const [resolvingCrmBlock, setResolvingCrmBlock] = useState({});
  const [confirmOverrideCrmKey, setConfirmOverrideCrmKey] = useState(null);
  const [crmBlockFeedback, setCrmBlockFeedback] = useState({});
  const [resolvingCrmCorrection, setResolvingCrmCorrection] = useState({});
  const [crmCorrectionFeedback, setCrmCorrectionFeedback] = useState({});
  const [resolvingCrmOverride, setResolvingCrmOverride] = useState({});
  const [crmOverrideFeedback, setCrmOverrideFeedback] = useState({});

  const handleResolveCrmOverride = async (alert, payload = {}) => {
    const alertKey = alert.alertKey || (alert.rowIndex != null ? `row-${alert.rowIndex}` : "");
    const m = alert.metadata || {};
    const clientName = alert.clientName || selectedClient?.clientName;
    const projectCode = m.projectCode || alert.projectCode || "";
    if (!alertKey || !clientName || !projectCode) return;

    const clientInfo = getClientInfoForAlert(alert, clientName);
    const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
    const mode = payload.mode || "extend";

    setResolvingCrmOverride(prev => ({ ...prev, [alertKey]: mode }));
    setCrmOverrideFeedback(prev => ({ ...prev, [alertKey]: null }));

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "resolve_crm_override",
          ...(targetClientId ? { clientId: targetClientId } : {}),
          clientName,
          projectCode,
          alertType: alert.alertType,
          alertKey: alert.alertKey,
          rowIndex: alert.rowIndex,
          sessionId,
          ...payload,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to update CRM override.");
      }

      if (data.resolved) {
        if (targetClientId) {
          invalidateCachedClientData(targetClientId);
        }
        removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex, {
          kind: "actioned",
          label: "Updated",
          toastMessage: "CRM alert resolved",
        });
      } else {
        setCrmOverrideFeedback(prev => ({
          ...prev,
          [alertKey]: { type: "info", text: data.message || "Updated." },
        }));
      }
    } catch (err) {
      setCrmOverrideFeedback(prev => ({
        ...prev,
        [alertKey]: { type: "error", text: err.message || "Request failed." },
      }));
    } finally {
      setResolvingCrmOverride(prev => ({ ...prev, [alertKey]: null }));
    }
  };

  const handleResolveCrmDataCorrection = async (alert, payload = {}) => {
    const alertKey = alert.alertKey || (alert.rowIndex != null ? `row-${alert.rowIndex}` : "");
    const m = alert.metadata || {};
    const clientName = alert.clientName || selectedClient?.clientName;
    const projectCode = m.projectCode || alert.projectCode || "";
    const rawFingerprint = m.rawFingerprint || alert.rawFingerprint || "";
    if (!alertKey || !clientName || !projectCode || !rawFingerprint) return;

    const clientInfo = getClientInfoForAlert(alert, clientName);
    const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
    const mode = payload.mode || "use_alternative_dates";

    setResolvingCrmCorrection(prev => ({ ...prev, [alertKey]: mode }));
    setCrmCorrectionFeedback(prev => ({ ...prev, [alertKey]: null }));

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "resolve_crm_data_correction",
          ...(targetClientId ? { clientId: targetClientId } : {}),
          clientName,
          projectCode,
          rawFingerprint,
          stage: m.stage || alert.stage || "Pipeline",
          alertKey: alert.alertKey,
          rowIndex: alert.rowIndex,
          sessionId,
          ...payload,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to apply CRM date resolution.");
      }

      if (data.resolved) {
        removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex, {
          kind: "actioned",
          label: "Updated",
          toastMessage: "CRM alert resolved",
        });
      } else if (data.requiresClosedMonthConfirm) {
        setCrmCorrectionFeedback(prev => ({
          ...prev,
          [alertKey]: {
            type: "info",
            text: data.message || "Selected dates fall in a closed month.",
            requiresClosedMonthConfirm: true,
            closedMonthLabel: data.closedMonthLabel || "",
          },
        }));
      } else {
        setCrmCorrectionFeedback(prev => ({
          ...prev,
          [alertKey]: { type: "info", text: data.message || "Updated." },
        }));
      }
    } catch (err) {
      setCrmCorrectionFeedback(prev => ({
        ...prev,
        [alertKey]: { type: "error", text: err.message || "Request failed." },
      }));
    } finally {
      setResolvingCrmCorrection(prev => ({ ...prev, [alertKey]: null }));
    }
  };

  const handleResolveCrmSyncBlock = async (alert, mode) => {
    const alertKey = alert.alertKey || (alert.rowIndex != null ? `row-${alert.rowIndex}` : "");
    const m = alert.metadata || {};
    const clientName = alert.clientName || selectedClient?.clientName;
    if (!alertKey || !clientName) return;

    const clientInfo = getClientInfoForAlert(alert, clientName);
    const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";

    setResolvingCrmBlock(prev => ({ ...prev, [alertKey]: mode }));
    setCrmBlockFeedback(prev => ({ ...prev, [alertKey]: null }));

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "resolve_crm_sync_block",
          mode,
          ...(targetClientId ? { clientId: targetClientId } : {}),
          clientName,
          alertKey: alert.alertKey,
          rowIndex: alert.rowIndex,
          sessionId,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to update CRM sync status.");
      }

      setConfirmOverrideCrmKey(null);
      if (data.resolved) {
        removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex, {
          kind: "actioned",
          label: "Updated",
          toastMessage: "CRM alert resolved",
        });
      } else if (data.stillBlocked) {
        setCrmBlockFeedback(prev => ({
          ...prev,
          [alertKey]: { type: "info", text: data.message || "CRM sync is still outside the ±25% limit." },
        }));
      } else {
        setCrmBlockFeedback(prev => ({
          ...prev,
          [alertKey]: { type: "info", text: data.message || "CRM sync retry triggered." },
        }));
      }
    } catch (err) {
      setCrmBlockFeedback(prev => ({
        ...prev,
        [alertKey]: { type: "error", text: err.message || "Request failed." },
      }));
    } finally {
      setResolvingCrmBlock(prev => ({ ...prev, [alertKey]: null }));
    }
  };

  const handleResolveSalaryForecast = async (alert, resolutionAction) => {
    const alertKey = alert.alertKey;
    const m = alert.metadata || {};
    const chosenStartDate = salaryForecastStartDates[alertKey] ?? m.suggestedNextStartIso ?? alert.suggestedNextStartIso ?? "";
    const clientName = alert.clientName || selectedClient?.clientName;
    const clientInfo = getClientInfoForAlert(alert);
    const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";

    setResolvingSalaryForecast(prev => ({ ...prev, [alertKey]: true }));
    setSalaryForecastMsg(prev => ({ ...prev, [alertKey]: "" }));

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "resolve_salary_forecast_mismatch",
          ...(targetClientId ? { clientId: targetClientId } : {}),
          clientName,
          sheetRow: m.sheetRow || alert.sheetRow,
          colStartLetter: m.colStartLetter || alert.colStartLetter,
          monthLabel: m.monthLabel || alert.monthLabel,
          resolutionAction,
          newStartDate: chosenStartDate,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to update salary forecast item");
      }

      if (alertKey) {
        fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "resolve_proactive_alert",
            alertKey,
            ...(targetClientId ? { clientId: targetClientId } : {}),
            clientName,
            sessionId,
            alertData: alert,
            rowIndex: alert.rowIndex,
            resolution: data.message || `Resolved salary forecast (${resolutionAction})`,
          }),
        }).catch(() => {});
      }

      const successLabel = resolutionAction === "zero_out"
        ? "✓ Zeroed out for month"
        : resolutionAction === "update_start_date"
          ? `✓ Start date moved to ${data.formattedStartDate || chosenStartDate}`
          : "✓ Confirmed to keep on forecast";

      setSalaryForecastMsg(prev => ({ ...prev, [alertKey]: successLabel }));

      setTimeout(() => {
        removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex, {
          kind: "actioned",
          label: "Updated",
          toastMessage: "Salary forecast updated",
        });
      }, 250);
    } catch (err) {
      setSalaryForecastMsg(prev => ({ ...prev, [alertKey]: `Error: ${err.message}` }));
    } finally {
      setResolvingSalaryForecast(prev => ({ ...prev, [alertKey]: false }));
    }
  };

  const [markingOverlapId, setMarkingOverlapId] = useState(null);

  const markPipelineCopied = async (alert) => {
    const md = alert.metadata || {};
    const clientInfo = getClientInfoForAlert(alert);
    const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
    const targetClientName = clientInfo?.clientName || alert?.clientName || selectedClient?.clientName || "";
    if (!md.pipelineRow || (!targetClientId && !targetClientName)) {
      console.error("Cannot mark pipeline copied: missing pipelineRow or client identity");
      return;
    }
    const overlapKey = alert.alertKey || alert.rowIndex || md.pipelineRow;
    setMarkingOverlapId(overlapKey);
    try {
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "mark_pipeline_copied",
          ...(targetClientId ? { clientId: targetClientId } : {}),
          clientName: targetClientName,
          pipelineRow: md.pipelineRow,
        }),
      });
      const data = await res.json();
      if (!data.success) {
        console.error(`❌ mark_pipeline_copied failed: ${data.error}`);
        return;
      }
      console.log(`✅ Marked Pipeline row ${md.pipelineRow} as copied to confirmed`);

      if (alert.alertKey) {
        try {
          await fetch("/api/triage", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "resolve_proactive_alert",
              alertKey: alert.alertKey,
              ...(targetClientId ? { clientId: targetClientId } : {}),
              clientName: selectedClient?.clientName,
              sessionId,
              resolution: "Marked \"Copied to confirmed?\" = Yes in Pipeline"
            }),
          });
        } catch (resolveErr) { console.error("Failed to mark alert resolved:", resolveErr); }
      }

      removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex, {
        kind: "actioned",
        label: "Updated",
        toastMessage: "Marked as copied to confirmed",
      });
    } catch (err) {
      console.error("Failed to mark pipeline copied:", err);
    } finally {
      setMarkingOverlapId(null);
    }
  };

  const clientProactiveAlertsList = proactiveAlerts.filter(a =>
    a.clientName === selectedClient.clientName &&
    KNOWN_PROACTIVE_TYPES.has(a.alertType) &&
    (isAdmin || !ADMIN_ONLY_ALERT_TYPES.has(a.alertType))
  );

  const visibleNoActionAlerts = (isAdmin
    ? clientNoActionAlerts
    : clientNoActionAlerts.filter(na => !ADMIN_ONLY_ALERT_TYPES.has(na.flagType))
  ).filter(na => !isNoActionResolved(na) && !isStaleInvoiceSuppressedByRetainerAlert(na, clientProactiveAlertsList));

  const freqLabel = (days) => {
    if (days <= 31) return "monthly";
    if (days <= 65) return "bi-monthly";
    if (days <= 95) return "quarterly";
    if (days <= 190) return "semi-annual";
    return "annual";
  };

  const groupedInfoAlerts = groupAlertsDeterministically(
    visibleNoActionAlerts,
    (na) => na.flagType || "unknown",
    INFO_ALERT_TYPE_ORDER
  );

  const groupedProactiveAlerts = groupAlertsDeterministically(
    clientProactiveAlertsList,
    (pa) => pa.alertType || "unknown",
    PROACTIVE_ALERT_TYPE_ORDER
  );

  const getAlertSearchText = (item, fallbackType = "") => {
    const m = item?.metadata || {};
    const acct = Array.isArray(item?.data?.accounting) ? item.data.accounting : [];
    const crmD = Array.isArray(item?.data?.crmData) ? item.data.crmData : [];
    const shtD = Array.isArray(item?.data?.sheetData) ? item.data.sheetData : [];
    return [
      fallbackType,
      item?.flagName,
      item?.heading,
      item?.detail,
      item?.flagDetail,
      item?.alertSummary,
      item?.summary?.client,
      item?.summary?.job,
      item?.summary?.description,
      item?.summary?.invoiceNo,
      item?.summary?.reference,
      m.endClientName,
      m.jobName,
      m.projectCode,
      m.invoiceNo,
      m.invoiceRef,
      m.expRef,
      m.contractor,
      m.employeeName,
      m.categoryName,
      item?.endClientName,
      item?.jobName,
      item?.projectCode,
      item?.invoiceRef,
      acct[0], acct[1], acct[3], acct[5],
      crmD[0], crmD[1], crmD[2],
      shtD[0], shtD[1], shtD[2],
    ].filter(Boolean).join(" ").toLowerCase();
  };

  const priorityTierCounts = useMemo(() => {
    const counts = { all: 0, action_required: 0, financial_check: 0, info: 0 };
    for (const [t, arr] of Object.entries(rawGroupedAlerts || {})) {
      const len = (arr || []).length;
      const tier = getAlertPriorityTier(t);
      counts.all += len;
      counts[tier] = (counts[tier] || 0) + len;
    }
    for (const na of visibleNoActionAlerts || []) {
      const tier = getAlertPriorityTier(na?.flagType || na);
      counts.all += 1;
      counts[tier] = (counts[tier] || 0) + 1;
    }
    for (const pa of clientProactiveAlertsList || []) {
      const tier = getAlertPriorityTier(pa?.alertType || pa);
      counts.all += 1;
      counts[tier] = (counts[tier] || 0) + 1;
    }
    return counts;
  }, [rawGroupedAlerts, visibleNoActionAlerts, clientProactiveAlertsList]);

  const presentAlertTypes = useMemo(() => {
    const list = [];
    const seen = new Set();
    for (const t of Object.keys(rawGroupedAlerts || {})) {
      if ((rawGroupedAlerts[t] || []).length > 0 && !seen.has(t)) {
        seen.add(t);
        list.push({ key: t, label: getFlagName(t) || t });
      }
    }
    for (const t of Object.keys(groupedInfoAlerts || {})) {
      if ((groupedInfoAlerts[t] || []).length > 0 && !seen.has(t)) {
        seen.add(t);
        list.push({ key: t, label: getFlagName(t) || t });
      }
    }
    for (const t of Object.keys(groupedProactiveAlerts || {})) {
      if ((groupedProactiveAlerts[t] || []).length > 0 && !seen.has(t)) {
        seen.add(t);
        list.push({ key: t, label: PROACTIVE_TYPE_LABELS[t] || t });
      }
    }
    return list;
  }, [rawGroupedAlerts, groupedInfoAlerts, groupedProactiveAlerts, getFlagName, PROACTIVE_TYPE_LABELS]);

  const itemMatchesAlertFilters = (item, typeKey) => {
    if (alertTypeFilter !== "all" && typeKey !== alertTypeFilter) return false;
    if (alertPriorityFilter !== "all" && getAlertPriorityTier(typeKey) !== alertPriorityFilter) return false;
    const q = alertSearchQuery.trim().toLowerCase();
    if (q) {
      const typeLabel = PROACTIVE_TYPE_LABELS[typeKey] || getFlagName(typeKey) || typeKey;
      const hay = `${typeLabel} ${getAlertSearchText(item, typeKey)}`;
      if (!hay.toLowerCase().includes(q)) return false;
    }
    return true;
  };

  const groupedAlerts = useMemo(() => {
    const out = {};
    for (const [t, arr] of Object.entries(rawGroupedAlerts || {})) {
      const kept = (arr || []).filter(a => itemMatchesAlertFilters(a, t));
      if (kept.length > 0) out[t] = kept;
    }
    return out;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawGroupedAlerts, alertSearchQuery, alertPriorityFilter, alertTypeFilter]);

  const filteredGroupedInfoAlerts = useMemo(() => {
    const out = {};
    for (const [t, arr] of Object.entries(groupedInfoAlerts || {})) {
      const kept = (arr || []).filter(na => itemMatchesAlertFilters(na, t));
      if (kept.length > 0) out[t] = kept;
    }
    return out;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupedInfoAlerts, alertSearchQuery, alertPriorityFilter, alertTypeFilter]);

  const filteredGroupedProactiveAlerts = useMemo(() => {
    const out = {};
    for (const [t, arr] of Object.entries(groupedProactiveAlerts || {})) {
      const kept = (arr || []).filter(pa => itemMatchesAlertFilters(pa, t));
      if (kept.length > 0) out[t] = kept;
    }
    return out;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupedProactiveAlerts, alertSearchQuery, alertPriorityFilter, alertTypeFilter]);

  const filteredVisibleCount =
    Object.values(groupedAlerts).reduce((s, a) => s + a.length, 0) +
    Object.values(filteredGroupedInfoAlerts).reduce((s, a) => s + a.length, 0) +
    Object.values(filteredGroupedProactiveAlerts).reduce((s, a) => s + a.length, 0);
  const hasActiveAlertFilters = Boolean(alertSearchQuery.trim() || alertPriorityFilter !== "all" || alertTypeFilter !== "all");

  const handleMarkNoActionResolved = (na) => {
    const alertId = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
    if (!alertId || isAlertExiting(na, { fallbackKey: alertId })) return;

    if (typeof document !== "undefined" && document.activeElement) {
      document.activeElement.blur();
    }

    const exitHandle = beginAlertExit(na, { kind: "acknowledged", label: "Acknowledged" });
    toast.success("Alert acknowledged", {
      id: "alert-action-feedback",
      duration: 2800,
    });

    setTimeout(() => {
      clearAlertExit(exitHandle.keys, exitHandle.token);

      const newResolved = new Set(resolvedNoActionFlagsRef.current);
      newResolved.add(alertId);
      resolvedNoActionFlagsRef.current = newResolved;
      setResolvedNoActionFlags(prev => {
        const next = new Set(prev);
        next.add(alertId);
        return next;
      });
      setInfoBulkSelected(prev => {
        if (!prev.has(alertId)) return prev;
        const next = new Set(prev);
        next.delete(alertId);
        return next;
      });

      const remainingOfType = clientNoActionAlerts.filter(n => n.flagType === na.flagType && !isNoActionResolved(n, newResolved));
      const isLastOfType = remainingOfType.length === 0;

      setClientsWithFlags(prev => prev.map(c => {
        if (c.clientName !== selectedClient?.clientName) return c;
        const updatedCounts = { ...c.alertCounts };
        if (updatedCounts[na.flagType] > 0) updatedCounts[na.flagType]--;
        const updatedFlags = { ...c.flags };
        if (isLastOfType) updatedFlags[na.flagType] = false;
        return { ...c, alertCounts: updatedCounts, flags: updatedFlags };
      }));

      if (sessionId && selectedClient) {
        fetch("/api/triage", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "resolve_noaction_flag", sessionId, ...(selectedClient.clientId ? { clientId: selectedClient.clientId } : {}), clientName: selectedClient.clientName, flagType: na.flagType, fingerprintHash: na.fingerprintHash || alertId }),
        }).catch(() => { });

        if (isLastOfType) {
          fetch("/api/triage", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "update_session_flags", sessionId, clientName: selectedClient.clientName, clearedFlagKeys: [na.flagType] }),
          }).catch(() => { });
        }
      }

      if (RICH_NOACTION_FLAG_GROUP[na.flagType] && isLastOfType) {
        autoClearFlags(clientAlerts, newResolved).catch(() => { });
      }
      const remainingClientProactive = proactiveAlerts.filter(a => a.clientName === selectedClient?.clientName);
      const allResolved = clientNoActionAlerts.every(n => isNoActionResolved(n, newResolved) || isStaleInvoiceSuppressedByRetainerAlert(n, remainingClientProactive));
      const proactiveDone = remainingClientProactive.length === 0;
      if (allResolved && proactiveDone && clientAlerts.length === 0) {
        handlePostClear([], newResolved);
      }
    }, ALERT_EXIT_TOTAL_MS);
  };

  const resolveOutgoingsAlerts = (actionTarget, { resolution = "" } = {}) => {
    if (!actionTarget) return;
    const handledKeys = new Set();
    const cName = actionTarget.clientName || actionTarget.client?.clientName || selectedClient?.clientName || "";
    const resolvedClientId =
      actionTarget.clientId ||
      actionTarget.client?.clientId ||
      selectedClient?.clientId ||
      (cName && allClientsMap?.[cName]?.clientId) ||
      "";

    const clearProactiveAlert = (alertObj) => {
      if (!alertObj) return;
      const alertKey = alertObj.alertKey;
      const rowIndex = alertObj.rowIndex;
      if (resolution && alertKey) {
        fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "resolve_proactive_alert",
            alertKey,
            rowIndex,
            alertData: alertObj,
            ...(resolvedClientId || alertObj.pulseClientId || alertObj.clientId
              ? { clientId: resolvedClientId || alertObj.pulseClientId || alertObj.clientId }
              : {}),
            clientName: alertObj.clientName || cName,
            sessionId: sessionId || "",
            resolution,
          }),
        }).catch(() => {});
        if (sessionId) {
          fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "remove_alert",
              sessionId,
              alertId: alertKey,
            }),
          }).catch(() => {});
        }
        removeResolvedProactiveAlert(alertKey, rowIndex);
      } else {
        acknowledgeProactiveAlert(alertKey, rowIndex);
      }
    };

    const sourceAlert = actionTarget.sourceAlert || actionTarget.sourceProactiveAlert;
    if (sourceAlert) {
      if (sourceAlert.alertKey || sourceAlert.alertType) {
        const k = sourceAlert.alertKey || (sourceAlert.rowIndex != null ? `row-${sourceAlert.rowIndex}` : null);
        if (k) handledKeys.add(k);
        clearProactiveAlert(sourceAlert);
      } else if (sourceAlert.flagType) {
        const id = sourceAlert.fingerprintHash || `${sourceAlert.flagType}-${sourceAlert.flagDetail || ""}`;
        if (id) handledKeys.add(id);
        handleMarkNoActionResolved(sourceAlert);
      }
    }

    const targetRowNum = actionTarget.sheetRow ? Number(actionTarget.sheetRow) : (actionTarget.rowNum ? Number(actionTarget.rowNum) : null);
    const contractorName = String(actionTarget.contractor || "").trim().toLowerCase();
    const monthStr = String(actionTarget.fromMonth || actionTarget.month || "").trim().toLowerCase();

    if (cName) {
      (proactiveAlerts || []).forEach(a => {
        if ((a.clientName === cName || a.metadata?.clientName === cName) && a.alertType === "stale_unrecon_gap") {
          const aRowNum = a.metadata?.rowNum || a.rowNum;
          const aContractor = String(a.metadata?.contractor || a.contractor || "").trim().toLowerCase();
          const aMonth = String(a.metadata?.month || a.month || "").trim().toLowerCase();
          const k = a.alertKey || (a.rowIndex != null ? `row-${a.rowIndex}` : null);
          const sameMonthOk = !monthStr || !aMonth || aMonth === monthStr;
          const isRowMatch = Boolean(targetRowNum && Number(aRowNum) === targetRowNum && sameMonthOk);
          const isContractorMonthMatch = Boolean(contractorName && monthStr && aContractor === contractorName && aMonth === monthStr);
          if ((isRowMatch || isContractorMonthMatch) && k && !handledKeys.has(k)) {
            handledKeys.add(k);
            clearProactiveAlert(a);
          }
        }
      });

      (clientNoActionAlerts || []).forEach(na => {
        if (na.flagType === "expenseUnreconGaps") {
          const parsed = parseInfoAlertDetail(na.flagType, na.flagDetail);
          const naRowNum = parsed?.rowNum || parsed?.outgoingsRow;
          const naContractor = String(parsed?.contractor || "").trim().toLowerCase();
          const naMonth = String(parsed?.month || "").trim().toLowerCase();
          const id = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
          const sameMonthOk = !monthStr || !naMonth || naMonth === monthStr;
          const isRowMatch = Boolean(targetRowNum && Number(naRowNum) === targetRowNum && sameMonthOk);
          const isContractorMonthMatch = Boolean(contractorName && monthStr && naContractor === contractorName && naMonth === monthStr);
          if ((isRowMatch || isContractorMonthMatch) && id && !handledKeys.has(id)) {
            handledKeys.add(id);
            handleMarkNoActionResolved(na);
          }
        }
      });
    }
  };

  const handleOutgoingsDeleted = (deletedTarget) => {
    resolveOutgoingsAlerts(deletedTarget, { resolution: "Deleted expense from Outgoings" });
  };

  const handleOutgoingsMoved = (movedTarget) => {
    if (!movedTarget) return;
    const cName = movedTarget.clientName || movedTarget.client?.clientName || selectedClient?.clientName;
    const cacheKey = movedTarget.clientId || movedTarget.client?.clientId || selectedClient?.clientId || (cName && allClientsMap?.[cName]?.clientId) || cName || "";
    if (cacheKey) invalidateCachedClientData?.(cacheKey);
    resolveOutgoingsAlerts(movedTarget, {
      resolution: movedTarget.resolutionMessage || `Moved expense to ${movedTarget.toMonth || "another month"}`,
    });
  };

  const getGroupSectionHeader = (type, groupAlerts) => {
    const isDash = type === "crmPipeDashDiscr" || type === "crmConfDashDiscr";
    const isApp = type === "crmPipeAppDiscr" || type === "crmConfAppDiscr";
    const tab = (type === "crmPipeDashDiscr" || type === "crmPipeAppDiscr") ? "Pipeline" : "Confirmed";
    if (isDash) {
      const hasNotFound = groupAlerts.some(a => !a.subType || a.subType === "not_found");
      const hasMismatch = groupAlerts.some(a => a.subType === "field_mismatch");
      if (hasMismatch && !hasNotFound) return `Job discrepancy - Pulse details don’t match CRM details (${tab})`;
      if (!hasMismatch && hasNotFound) return `Job discrepancy - in CRM but not in Pulse (${tab})`;
      return `Job discrepancy - Pulse-CRM (${tab})`;
    }
    if (isApp) {
      const hasNotFound = groupAlerts.some(a => !a.subType || a.subType === "not_found");
      const hasMismatch = groupAlerts.some(a => a.subType === "field_mismatch");
      if (hasMismatch && !hasNotFound) return `Job discrepancy - details in Pulse do not match those in CRM (${tab})`;
      if (!hasMismatch && hasNotFound) return `Job discrepancy - in Pulse but not in CRM (${tab})`;
      return `Job discrepancy - Pulse-CRM (${tab})`;
    }
    if (type === "invoiceDashboardDiscr" && Array.isArray(groupAlerts) && groupAlerts.length > 0) {
      const cnCount = groupAlerts.filter(a => isCreditNoteAlert(a)).length;
      if (cnCount === groupAlerts.length) return "Credit note discrepancy";
      if (cnCount > 0) return "Invoice & credit note discrepancies";
    }
    return getFlagName(type);
  };

  const getBulkSelectedAlerts = () => {
    return clientAlerts.filter(a => bulkSelected.has(getDiscrepancyAlertIdentityKey(a)));
  };

  useEffect(() => {
    if (!showBulkIgnoreModal) {
      setBulkAlsoIgnoreInInbox(false);
      return;
    }
    const selectedAlertsForIgn = clientAlerts.filter((a) =>
      bulkSelected.has(getDiscrepancyAlertIdentityKey(a))
    );
    const missingInboxAlerts = selectedAlertsForIgn.filter((a) => {
      const t = String(a?.flagType || a?.alertType || a?.type || "");
      const isInvOrDc =
        t === "invoiceDashboardDiscr" ||
        t === "invoice" ||
        t === "contractorsDashboardDiscr" ||
        t === "passThroughDashboardDiscr" ||
        t === "expenseDashboardDiscr" ||
        t === "expense";
      return isInvOrDc && Array.isArray(a?.data?.flags) && String(a.data.flags[0] || "").trim() === "1";
    });
    const hasDraft = missingInboxAlerts.some(
      (a) => String(a?.summary?.status || a?.data?.accounting?.[9] || a?.data?.accounting?.[5] || "").trim().toLowerCase() === "draft"
    );
    setBulkAlsoIgnoreInInbox(Boolean(missingInboxAlerts.length > 0 && !hasDraft));
  }, [showBulkIgnoreModal, clientAlerts, bulkSelected]);

  const bulkIgnore = async () => {
    const alerts = getBulkSelectedAlerts();
    if (!alerts.length) return;
    try {
      setBulkSubmitting(true);
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "bulk_ignore_alerts",
          alerts,
          ignoreReason: bulkIgnoreReason,
          ...(bulkAlsoIgnoreInInbox ? { alsoIgnoreInInbox: true } : {}),
          ...(bulkReviewAfterDate ? { reviewAfterDate: bulkReviewAfterDate } : {}),
          sessionId,
        }),
      });
      const data = await res.json();
      if (!data.success) { setAcceptError(data.error || "Bulk ignore failed"); return; }
      if (bulkAlsoIgnoreInInbox) {
        const cid = selectedClient?.clientId || allClientsMap?.[selectedClient?.clientName]?.clientId;
        if (cid) invalidateCachedClientData?.(cid);
      }

      const hashesToRemove = new Set(alerts.map(a => getDiscrepancyAlertIdentityKey(a)));
      const updatedAlerts = clientAlerts.filter(a => !hashesToRemove.has(getDiscrepancyAlertIdentityKey(a)));

      if (sessionId) {
        setProcessedAlerts(prev => new Set([...prev, ...hashesToRemove]));
        const alertIds = alerts.flatMap(a => buildAlertRemovalIds(a));
        fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "remove_alert", sessionId, alertIds }),
        }).catch(() => { });
      }

      const countDeltas = {};
      for (const a of alerts) {
        let ft = a.flagType || a.alertType || a.type || "";
        if (ft === "invoice") ft = "invoiceDashboardDiscr";
        if (ft === "expense" || ft === "expenseDashboardDiscr") {
          ft = a.expenseCategoryType === "passthrough" ? "passThroughDashboardDiscr" : "contractorsDashboardDiscr";
        }
        if (ft === "crm") ft = "crmPipeAppDiscr";
        countDeltas[ft] = (countDeltas[ft] || 0) + 1;
      }
      setClientsWithFlags(prev => prev.map(c => {
        if (c.clientName !== selectedClient?.clientName) return c;
        const updatedCounts = { ...c.alertCounts };
        const updatedFlags = { ...c.flags };
        for (const [ft, delta] of Object.entries(countDeltas)) {
          if ((updatedCounts[ft] || 0) > 0) {
            updatedCounts[ft] = Math.max(0, updatedCounts[ft] - delta);
            if (updatedCounts[ft] === 0) {
              updatedFlags[ft] = false;
            }
          }
        }
        return { ...c, alertCounts: updatedCounts, flags: updatedFlags };
      }));

      setBulkSelected(new Set());
      setBulkMode(false);
      setShowBulkIgnoreModal(false);
      setBulkIgnoreReason("");
      setBulkReviewAfterDate("");
      setBulkAlsoIgnoreInInbox(false);

      await animateAlertExit(alerts, {
        kind: "ignored",
        label: "Ignored",
        toastMessage: `${alerts.length} alert${alerts.length === 1 ? "" : "s"} ignored`,
        onComplete: () => {
          setClientAlerts(updatedAlerts);
          if (updatedAlerts.length === 0 && allNoActionResolved()) {
            handlePostClear([], resolvedNoActionFlags);
          }
        },
      });
    } catch (err) {
      setAcceptError(`Bulk ignore error: ${err.message}`);
    } finally {
      setBulkSubmitting(false);
    }
  };

  const bulkCreateTasks = async () => {
    const alerts = getBulkSelectedAlerts();
    if (!alerts.length) return;
    try {
      setBulkSubmitting(true);
      const snoozedUntil = bulkTaskSnoozeDate
        ? new Date(`${bulkTaskSnoozeDate}T${bulkTaskSnoozeTime}:00`).toISOString()
        : null;
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "bulk_create_tasks", alerts, taskNote: bulkTaskNote, snoozedUntil, sessionId }),
      });
      const data = await res.json();
      if (!data.success) { setAcceptError(data.error || "Bulk task creation failed"); return; }

      if (snoozedUntil) {
        recordRecentCustomSnooze(snoozedUntil, { userEmail: effectiveUserEmail });
      }

      const hashesToRemove = new Set(alerts.map(a => getDiscrepancyAlertIdentityKey(a)));
      const updatedAlerts = clientAlerts.filter(a => !hashesToRemove.has(getDiscrepancyAlertIdentityKey(a)));

      if (sessionId) {
        setProcessedAlerts(prev => new Set([...prev, ...hashesToRemove]));
        const alertIds = alerts.flatMap(a => buildAlertRemovalIds(a));
        fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "remove_alert", sessionId, alertIds }),
        }).catch(() => { });
      }

      const countDeltas = {};
      for (const a of alerts) {
        let ft = a.flagType || a.alertType || a.type || "";
        if (ft === "invoice") ft = "invoiceDashboardDiscr";
        if (ft === "expense" || ft === "expenseDashboardDiscr") {
          ft = a.expenseCategoryType === "passthrough" ? "passThroughDashboardDiscr" : "contractorsDashboardDiscr";
        }
        if (ft === "crm") ft = "crmPipeAppDiscr";
        countDeltas[ft] = (countDeltas[ft] || 0) + 1;
      }
      setClientsWithFlags(prev => prev.map(c => {
        if (c.clientName !== selectedClient?.clientName) return c;
        const updatedCounts = { ...c.alertCounts };
        const updatedFlags = { ...c.flags };
        for (const [ft, delta] of Object.entries(countDeltas)) {
          if ((updatedCounts[ft] || 0) > 0) {
            updatedCounts[ft] = Math.max(0, updatedCounts[ft] - delta);
            if (updatedCounts[ft] === 0) {
              updatedFlags[ft] = false;
            }
          }
        }
        return { ...c, alertCounts: updatedCounts, flags: updatedFlags };
      }));

      const tasksAdded = (data.results || []).filter(r => !r.error).length;
      setSnoozedTaskCount(prev => prev + tasksAdded);
      refreshTaskCount?.(true);

      const snoozeFb = formatSnoozeFeedback({ snoozedUntil, count: alerts.length });
      setBulkSelected(new Set());
      setBulkMode(false);
      setShowBulkTaskModal(false);
      setBulkTaskNote("");
      setBulkTaskSnoozeDate(computeSnoozePresetIso("1_week").slice(0, 10));
      setBulkTaskSnoozeTime("07:00");

      await animateAlertExit(alerts, {
        kind: "snoozed",
        label: snoozeFb.badgeLabel,
        toastMessage: snoozeFb.toastMessage,
        onComplete: () => {
          setClientAlerts(updatedAlerts);
          if (updatedAlerts.length === 0 && allNoActionResolved()) {
            handlePostClear([], resolvedNoActionFlags);
          }
        },
      });
    } catch (err) {
      setAcceptError(`Bulk snooze error: ${err.message}`);
    } finally {
      setBulkSubmitting(false);
    }
  };

  const bulkResolveInfo = async () => {
    const alerts = clientNoActionAlerts.filter(a => infoBulkSelected.has(a.fingerprintHash || `${a.flagType}-${a.flagDetail || ""}`));
    if (!alerts.length) return;
    try {
      setInfoBulkSubmitting(true);
      if (typeof document !== "undefined" && document.activeElement) {
        document.activeElement.blur();
      }
      const exitHandle = beginAlertExit(alerts, { kind: "acknowledged", label: "Acknowledged" });
      toast.success(`${alerts.length} alert${alerts.length === 1 ? "" : "s"} acknowledged`, {
        id: "alert-action-feedback",
        duration: 2800,
      });

      await new Promise(r => setTimeout(r, ALERT_EXIT_TOTAL_MS));

      clearAlertExit(exitHandle.keys, exitHandle.token);

      const newResolved = new Set(resolvedNoActionFlags);
      alerts.forEach(a => newResolved.add(a.fingerprintHash || `${a.flagType}-${a.flagDetail || ""}`));
      resolvedNoActionFlagsRef.current = newResolved;
      setResolvedNoActionFlags(newResolved);

      const typesToClear = new Set();
      setClientsWithFlags(prev => prev.map(c => {
        if (c.clientName !== selectedClient?.clientName) return c;
        const updatedCounts = { ...c.alertCounts };
        const updatedFlags = { ...c.flags };

        alerts.forEach(na => {
          if (updatedCounts[na.flagType] > 0) updatedCounts[na.flagType]--;
          const remainingOfType = clientNoActionAlerts.filter(n => n.flagType === na.flagType && !isNoActionResolved(n, newResolved));
          if (remainingOfType.length === 0) {
            updatedFlags[na.flagType] = false;
            typesToClear.add(na.flagType);
          }
        });
        return { ...c, alertCounts: updatedCounts, flags: updatedFlags };
      }));

      if (sessionId && selectedClient) {
        const flagItems = alerts.map(na => {
          const alertId = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
          return { flagType: na.flagType, fingerprintHash: na.fingerprintHash || alertId };
        });

        fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "bulk_resolve_noaction_flags",
            sessionId,
            clientName: selectedClient.clientName,
            flags: flagItems,
            clearedFlagKeys: Array.from(typesToClear),
            preserveTaskStatus: true,
          }),
        }).catch(err => console.error("Failed to bulk resolve flags:", err));
      }

      const remainingClientProactive = proactiveAlerts.filter(a => a.clientName === selectedClient?.clientName);
      const allResolved = clientNoActionAlerts.every(n => isNoActionResolved(n, newResolved) || isStaleInvoiceSuppressedByRetainerAlert(n, remainingClientProactive));
      const proactiveDone = remainingClientProactive.length === 0;
      if (allResolved && proactiveDone && clientAlerts.length === 0) {
        handlePostClear([], newResolved);
      }

      setInfoBulkSelected(new Set());
      setInfoBulkMode(false);
    } catch (err) {
      console.error(err);
    } finally {
      setInfoBulkSubmitting(false);
    }
  };

  const infoBulkCreateTasks = async () => {
    const alerts = clientNoActionAlerts.filter(a => infoBulkSelected.has(a.fingerprintHash || `${a.flagType}-${a.flagDetail || ""}`));
    if (!alerts.length) return;
    try {
      setInfoBulkSubmitting(true);
      setAcceptError("");
      const snoozedUntil = infoBulkTaskSnoozeDate
        ? new Date(`${infoBulkTaskSnoozeDate}T${infoBulkTaskSnoozeTime || "07:00"}:00`).toISOString()
        : null;

      let successCount = 0;
      const newResolved = new Set(resolvedNoActionFlags);
      const successfulAlerts = [];

      for (const na of alerts) {
        const alertPayload = { ...na, heading: na.flagName, detail: na.flagDetail, summary: { summary: na.flagDetail } };
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "create_task",
            alert: alertPayload,
            taskNote: infoBulkTaskNote,
            snoozedUntil,
            sessionId,
            isProactive: false,
            isInfo: true,
          }),
        });
        const data = await res.json();
        if (data.success) {
          successCount++;
          successfulAlerts.push(na);
          const alertId = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
          newResolved.add(alertId);
          if (na.fingerprintHash) newResolved.add(na.fingerprintHash);
          if (na.id) newResolved.add(na.id);
          if (na.flagDetail) newResolved.add(`${na.flagType}-${na.flagDetail}`);
          newResolved.add(na.flagType);
        }
      }

      if (successCount === 0) {
        setAcceptError("Failed to snooze selected alerts");
        return;
      }

      if (snoozedUntil) {
        recordRecentCustomSnooze(snoozedUntil, { userEmail: effectiveUserEmail });
      }

      const snoozeFb = formatSnoozeFeedback({ snoozedUntil, count: successfulAlerts.length });
      setInfoBulkSelected(new Set());
      setInfoBulkMode(false);
      setShowInfoBulkTaskModal(false);
      setInfoBulkTaskNote("");
      setInfoBulkTaskSnoozeDate(computeSnoozePresetIso("1_week").slice(0, 10));
      setInfoBulkTaskSnoozeTime("07:00");

      await animateAlertExit(successfulAlerts, {
        kind: "snoozed",
        label: snoozeFb.badgeLabel,
        toastMessage: snoozeFb.toastMessage,
        onComplete: () => {
          resolvedNoActionFlagsRef.current = newResolved;
          setResolvedNoActionFlags(newResolved);
          const typesToClear = new Set();

          setClientsWithFlags(prev => prev.map(c => {
            if (c.clientName !== selectedClient?.clientName) return c;
            const updatedCounts = { ...c.alertCounts };
            const updatedFlags = { ...c.flags };

            successfulAlerts.forEach(na => {
              if (updatedCounts[na.flagType] > 0) updatedCounts[na.flagType]--;
              const remainingOfType = clientNoActionAlerts.filter(n => n.flagType === na.flagType && !isNoActionResolved(n, newResolved));
              if (remainingOfType.length === 0) {
                updatedFlags[na.flagType] = false;
                typesToClear.add(na.flagType);
              }
            });
            return { ...c, alertCounts: updatedCounts, flags: updatedFlags };
          }));

          if (sessionId && selectedClient && successfulAlerts.length > 0) {
            const flagItems = successfulAlerts.map(na => {
              const alertId = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
              return { flagType: na.flagType, fingerprintHash: na.fingerprintHash || alertId };
            });

            fetch("/api/triage", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "bulk_resolve_noaction_flags",
                sessionId,
                clientName: selectedClient.clientName,
                flags: flagItems,
                clearedFlagKeys: Array.from(typesToClear),
                preserveTaskStatus: true,
              }),
            }).catch(err => console.error("Failed to bulk resolve flags:", err));
          }

          setSnoozedTaskCount(prev => prev + successCount);
          refreshTaskCount?.(true);

          const remainingClientProactive = proactiveAlerts.filter(a => a.clientName === selectedClient?.clientName);
          const allResolved = clientNoActionAlerts.every(n => isNoActionResolved(n, newResolved) || isStaleInvoiceSuppressedByRetainerAlert(n, remainingClientProactive));
          const proactiveDone = remainingClientProactive.length === 0;
          if (allResolved && proactiveDone && clientAlerts.length === 0) {
            handlePostClear([], newResolved);
          }
        },
      });

    } catch (err) {
      setAcceptError(`Bulk snooze error: ${err.message}`);
    } finally {
      setInfoBulkSubmitting(false);
    }
  };

  const bulkAcknowledgeProactive = async () => {
    const alerts = proactiveAlerts.filter(a => proactiveBulkSelected.has(getProactiveAlertBulkKey(a)));
    if (!alerts.length) return;
    const alertKeys = alerts.map(a => a.alertKey).filter(Boolean);
    let exitHandle = null;
    try {
      setProactiveBulkSubmitting(true);
      if (typeof document !== "undefined" && document.activeElement) {
        document.activeElement.blur();
      }
      alerts.forEach(a => markProactiveAlertDismissed?.(a, a.rowIndex));
      exitHandle = beginAlertExit(alerts, { kind: "acknowledged", label: "Acknowledged" });

      const [res] = await Promise.all([
        fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "bulk_acknowledge_proactive_alerts",
            alertKeys,
            alerts,
            ...(selectedClient?.clientId ? { clientId: selectedClient.clientId } : {}),
            clientName: selectedClient?.clientName,
            sessionId,
          }),
        }),
        new Promise(r => setTimeout(r, ALERT_EXIT_TOTAL_MS)),
      ]);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Could not acknowledge selected alerts. Please try again.");
      }

      clearAlertExit(exitHandle.keys, exitHandle.token);
      toast.success(`${alerts.length} alert${alerts.length === 1 ? "" : "s"} acknowledged`, {
        id: "alert-action-feedback",
        duration: 2800,
      });

      const selectedBulkKeys = new Set(alerts.map(a => getProactiveAlertBulkKey(a)).filter(Boolean));
      setProactiveAlerts(prev => {
        const remaining = prev.filter(a => !selectedBulkKeys.has(getProactiveAlertBulkKey(a)));
        const counts = {};
        remaining.forEach(a => {
          const cName = a.clientName || a.metadata?.endClientName || a.metadata?.clientName;
          if (cName) counts[cName] = (counts[cName] || 0) + 1;
        });
        setProactiveCountsByClient(counts);
        try {
          localStorage.setItem("pulse_cached_proactive_alerts", JSON.stringify(remaining));
        } catch { }
        const remainingClientProactive = remaining.filter(a => a.clientName === selectedClient?.clientName);
        const remainingProactiveCount = remainingClientProactive.length;

        const infoDone = clientNoActionAlerts.every(na => isNoActionResolved(na) || isStaleInvoiceSuppressedByRetainerAlert(na, remainingClientProactive));
        if (clientAlerts.length === 0 && infoDone && remainingProactiveCount === 0) {
          handlePostClear([], resolvedNoActionFlagsRef.current);
        }
        return remaining;
      });

      setProactiveBulkSelected(new Set());
      setProactiveBulkMode(false);
    } catch (err) {
      alerts.forEach(a => unmarkProactiveAlertDismissed?.(a, a.rowIndex));
      exitHandle?.cancel();
      const rawMsg = err?.message || "Could not acknowledge selected alerts. Please try again.";
      const displayMsg = isAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg);
      toast.error(displayMsg);
      console.error("Failed to bulk acknowledge:", err);
    } finally {
      setProactiveBulkSubmitting(false);
    }
  };

  const proactiveBulkCreateTasks = async () => {
    const alerts = proactiveAlerts.filter(a => proactiveBulkSelected.has(getProactiveAlertBulkKey(a)));
    if (!alerts.length) return;
    try {
      setProactiveBulkSubmitting(true);
      setAcceptError("");
      const snoozedUntil = proactiveBulkTaskSnoozeDate
        ? new Date(`${proactiveBulkTaskSnoozeDate}T${proactiveBulkTaskSnoozeTime || "07:00"}:00`).toISOString()
        : null;

      let successCount = 0;
      const successfulRowIndexes = new Set();
      const successfulKeys = new Set();
      const removeIdsSet = new Set();
      for (const alert of alerts) {
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "create_task",
            alert: alert,
            taskNote: proactiveBulkTaskNote,
            snoozedUntil,
            sessionId,
            isProactive: true,
            proactiveAlertKey: alert.alertKey,
          }),
        });
        const data = await res.json();
        if (data.success) {
          successCount++;
          markProactiveAlertDismissed?.(alert, alert.rowIndex);
          if (alert.rowIndex != null) {
            successfulRowIndexes.add(String(alert.rowIndex));
            removeIdsSet.add(String(alert.rowIndex));
          }
          if (alert.alertKey) {
            successfulKeys.add(alert.alertKey);
            removeIdsSet.add(alert.alertKey);
          }
          if (alert.fingerprintHash) {
            successfulKeys.add(alert.fingerprintHash);
            removeIdsSet.add(alert.fingerprintHash);
          }
          const legKey = alert.legacyAlertKey || alert.metadata?.legacyAlertKey;
          if (legKey) removeIdsSet.add(legKey);
          if (data.fingerprintHash) removeIdsSet.add(data.fingerprintHash);
        }
      }

      if (successCount === 0) {
        setAcceptError("Failed to snooze selected alerts");
        return;
      }

      if (snoozedUntil) {
        recordRecentCustomSnooze(snoozedUntil, { userEmail: effectiveUserEmail });
      }

      if (sessionId && removeIdsSet.size > 0) {
        fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "remove_alert",
            sessionId,
            alertIds: Array.from(removeIdsSet)
          }),
        }).catch(() => { });
      }

      const isSuccessfulMatch = (a) => {
        if (!a) return false;
        if (a.rowIndex != null && successfulRowIndexes.has(String(a.rowIndex))) return true;
        if (a.alertKey && successfulKeys.has(a.alertKey)) return true;
        if (a.fingerprintHash && successfulKeys.has(a.fingerprintHash)) return true;
        return false;
      };
      const matchedAlerts = proactiveAlerts.filter(a => isSuccessfulMatch(a));
      const snoozeFb = formatSnoozeFeedback({ snoozedUntil, count: successCount });

      setProactiveBulkSelected(new Set());
      setProactiveBulkMode(false);
      setShowProactiveBulkTaskModal(false);
      setProactiveBulkTaskNote("");
      setProactiveBulkTaskSnoozeDate(computeSnoozePresetIso("1_week").slice(0, 10));
      setProactiveBulkTaskSnoozeTime("07:00");
      setSnoozedTaskCount(prev => prev + successCount);
      refreshTaskCount?.(true);

      await animateAlertExit(matchedAlerts, {
        kind: "snoozed",
        label: snoozeFb.badgeLabel,
        toastMessage: snoozeFb.toastMessage,
        onComplete: () => {
          setProactiveAlerts(prev => {
            const remaining = prev.filter(a => !isSuccessfulMatch(a));
            const counts = {};
            remaining.forEach(a => {
              const cName = a.clientName || a.metadata?.endClientName || a.metadata?.clientName;
              if (cName) counts[cName] = (counts[cName] || 0) + 1;
            });
            setProactiveCountsByClient(counts);
            try {
              localStorage.setItem("pulse_cached_proactive_alerts", JSON.stringify(remaining));
            } catch { }
            const remainingClientProactive = remaining.filter(a => a.clientName === selectedClient?.clientName);
            const remainingProactiveCount = remainingClientProactive.length;

            const infoDone = clientNoActionAlerts.every(na => isNoActionResolved(na) || isStaleInvoiceSuppressedByRetainerAlert(na, remainingClientProactive));
            if (clientAlerts.length === 0 && infoDone && remainingProactiveCount === 0) {
              handlePostClear([], resolvedNoActionFlags);
            }
            return remaining;
          });
        },
      });
    } catch (err) {
      setAcceptError(`Bulk snooze error: ${err.message}`);
    } finally {
      setProactiveBulkSubmitting(false);
    }
  };

  const applyQuickAdjustProactivePatch = (targetAlert, data = {}) => {
    const upd = data?.updates && typeof data.updates === "object" ? data.updates : data;
    setProactiveAlerts(prev => prev.map(a => {
      if ((targetAlert.alertKey && a.alertKey === targetAlert.alertKey) || (targetAlert.rowIndex != null && a.rowIndex === targetAlert.rowIndex)) {
        const nextMeta = {
          ...(a.metadata || {}),
          ...(upd.feeRevenue !== undefined ? { feeRevenue: String(upd.feeRevenue) } : {}),
          ...(upd.rechargedExpenses !== undefined ? { rechargedExpenses: String(upd.rechargedExpenses) } : {}),
          ...(upd.billableBudget !== undefined ? { billableBudget: String(upd.billableBudget), revenue: String(upd.billableBudget) } : {}),
          ...(data.billableBudget !== undefined && upd.billableBudget === undefined ? { billableBudget: String(data.billableBudget), revenue: String(data.billableBudget) } : {}),
          ...(data.totalInvoiced !== undefined ? { totalInvoiced: String(Number(data.totalInvoiced).toFixed(2)) } : {}),
          ...(data.feeInvoiced !== undefined ? { feeInvoiced: String(Number(data.feeInvoiced).toFixed(2)) } : {}),
          ...(data.rechargedInvoiced !== undefined ? { rechargedInvoiced: String(Number(data.rechargedInvoiced).toFixed(2)) } : {}),
          ...(data.manualPlaceholderCount !== undefined ? { manualPlaceholderCount: Number(data.manualPlaceholderCount) } : {}),
          ...(data.manualPlaceholderTotal !== undefined ? { manualPlaceholderTotal: String(Number(data.manualPlaceholderTotal).toFixed(2)) } : {}),
          ...(data.manualPlaceholderFee !== undefined ? { manualPlaceholderFee: String(Number(data.manualPlaceholderFee).toFixed(2)) } : {}),
          ...(data.manualPlaceholderRecharged !== undefined ? { manualPlaceholderRecharged: String(Number(data.manualPlaceholderRecharged).toFixed(2)) } : {}),
          ...(data.actualTotalInvoiced !== undefined ? { actualTotalInvoiced: String(Number(data.actualTotalInvoiced).toFixed(2)) } : {}),
          ...(data.actualFeeInvoiced !== undefined ? { actualFeeInvoiced: String(Number(data.actualFeeInvoiced).toFixed(2)) } : {}),
          ...(data.actualRechargedInvoiced !== undefined ? { actualRechargedInvoiced: String(Number(data.actualRechargedInvoiced).toFixed(2)) } : {}),
          ...(upd.directCosts !== undefined ? { directCosts: String(upd.directCosts) } : {}),
          ...(upd.startDateSheet ? { startDate: String(upd.startDateSheet) } : {}),
          ...(upd.endDateSheet ? { endDate: String(upd.endDateSheet) } : {}),
          ...(data.diff !== undefined ? { diff: String(Number(data.diff || 0).toFixed(2)) } : {}),
          ...(data.uninvoicedAmount !== undefined ? { uninvoicedAmount: String(Number(data.uninvoicedAmount || 0).toFixed(2)) } : {}),
          ...(data.uninvoicedFee !== undefined ? { uninvoicedFee: String(Number(data.uninvoicedFee || 0).toFixed(2)) } : {}),
          ...(data.uninvoicedRecharged !== undefined ? { uninvoicedRecharged: String(Number(data.uninvoicedRecharged || 0).toFixed(2)) } : {}),
          ...(targetAlert.alertType === "unreceived_expenses" && data.diff !== undefined ? { unreceivedAmount: String(Number(data.diff || 0).toFixed(2)) } : {}),
        };
        return {
          ...a,
          ...(nextMeta.feeRevenue !== undefined ? { feeRevenue: nextMeta.feeRevenue } : {}),
          ...(nextMeta.rechargedExpenses !== undefined ? { rechargedExpenses: nextMeta.rechargedExpenses } : {}),
          ...(nextMeta.billableBudget !== undefined ? { billableBudget: nextMeta.billableBudget, revenue: nextMeta.billableBudget } : {}),
          ...(nextMeta.totalInvoiced !== undefined ? { totalInvoiced: nextMeta.totalInvoiced } : {}),
          ...(nextMeta.feeInvoiced !== undefined ? { feeInvoiced: nextMeta.feeInvoiced } : {}),
          ...(nextMeta.rechargedInvoiced !== undefined ? { rechargedInvoiced: nextMeta.rechargedInvoiced } : {}),
          ...(nextMeta.manualPlaceholderCount !== undefined ? { manualPlaceholderCount: nextMeta.manualPlaceholderCount } : {}),
          ...(nextMeta.manualPlaceholderTotal !== undefined ? { manualPlaceholderTotal: nextMeta.manualPlaceholderTotal } : {}),
          ...(nextMeta.manualPlaceholderFee !== undefined ? { manualPlaceholderFee: nextMeta.manualPlaceholderFee } : {}),
          ...(nextMeta.manualPlaceholderRecharged !== undefined ? { manualPlaceholderRecharged: nextMeta.manualPlaceholderRecharged } : {}),
          ...(nextMeta.actualTotalInvoiced !== undefined ? { actualTotalInvoiced: nextMeta.actualTotalInvoiced } : {}),
          ...(nextMeta.actualFeeInvoiced !== undefined ? { actualFeeInvoiced: nextMeta.actualFeeInvoiced } : {}),
          ...(nextMeta.actualRechargedInvoiced !== undefined ? { actualRechargedInvoiced: nextMeta.actualRechargedInvoiced } : {}),
          ...(nextMeta.directCosts !== undefined ? { directCosts: nextMeta.directCosts } : {}),
          ...(nextMeta.startDate !== undefined ? { startDate: nextMeta.startDate } : {}),
          ...(nextMeta.endDate !== undefined ? { endDate: nextMeta.endDate } : {}),
          ...(nextMeta.diff !== undefined ? { diff: nextMeta.diff } : {}),
          ...(nextMeta.unreceivedAmount !== undefined ? { unreceivedAmount: nextMeta.unreceivedAmount } : {}),
          ...(nextMeta.uninvoicedAmount !== undefined ? { uninvoicedAmount: nextMeta.uninvoicedAmount } : {}),
          metadata: nextMeta,
        };
      }
      return a;
    }));
  };

  const handleInfoAlertSnoozed = (na, _data, preset) => {
    if (!na) return;
    const alertId = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
    if (isAlertExiting(na, { fallbackKey: alertId })) return;

    const snoozeFb = formatSnoozeFeedback({
      snoozedUntil: preset?.iso,
      presetLabel: preset?.label,
    });
    const newResolved = new Set(resolvedNoActionFlagsRef.current);
    newResolved.add(alertId);
    if (na.fingerprintHash) newResolved.add(na.fingerprintHash);
    if (na.id) newResolved.add(na.id);
    if (na.flagDetail) newResolved.add(`${na.flagType}-${na.flagDetail}`);
    newResolved.add(na.flagType);

    if (sessionId && selectedClient) {
      const remainingOfType = clientNoActionAlerts.filter(n => n.flagType === na.flagType && !isNoActionResolved(n, newResolved));
      fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "bulk_resolve_noaction_flags",
          sessionId,
          clientName: selectedClient.clientName,
          flags: [{ flagType: na.flagType, fingerprintHash: na.fingerprintHash || alertId }],
          clearedFlagKeys: remainingOfType.length === 0 ? [na.flagType] : [],
          preserveTaskStatus: true,
        }),
      }).catch(() => {});
    }

    setSnoozedTaskCount(prev => prev + 1);

    animateAlertExit(na, {
      kind: "snoozed",
      label: snoozeFb.badgeLabel,
      toastMessage: snoozeFb.toastMessage,
      onComplete: () => {
        resolvedNoActionFlagsRef.current = newResolved;
        setResolvedNoActionFlags(newResolved);

        setClientsWithFlags(prev => prev.map(c => {
          if (c.clientName !== selectedClient?.clientName) return c;
          const updatedCounts = { ...(c.alertCounts || {}) };
          const updatedFlags = { ...(c.flags || {}) };
          if (updatedCounts[na.flagType] > 0) updatedCounts[na.flagType]--;
          const remainingOfType = clientNoActionAlerts.filter(n => n.flagType === na.flagType && !isNoActionResolved(n, newResolved));
          if (remainingOfType.length === 0) {
            updatedFlags[na.flagType] = false;
          }
          return { ...c, alertCounts: updatedCounts, flags: updatedFlags };
        }));

        const remainingClientProactive = proactiveAlerts.filter(a => a.clientName === selectedClient?.clientName);
        const allResolved = clientNoActionAlerts.every(n => isNoActionResolved(n, newResolved) || isStaleInvoiceSuppressedByRetainerAlert(n, remainingClientProactive));
        if (allResolved && remainingClientProactive.length === 0 && clientAlerts.length === 0) {
          handlePostClear([], newResolved);
        }
      },
    });
  };

  const handleProactiveAlertSnoozed = (targetAlert, _data, preset) => {
    if (!targetAlert) return;
    if (isAlertExiting(targetAlert)) return;
    const snoozeFb = formatSnoozeFeedback({
      snoozedUntil: preset?.iso,
      presetLabel: preset?.label,
    });
    setSnoozedTaskCount(prev => prev + 1);
    removeResolvedProactiveAlert(targetAlert.alertKey, targetAlert.rowIndex, {
      kind: "snoozed",
      label: snoozeFb.badgeLabel,
      toastMessage: snoozeFb.toastMessage,
    });
  };

  const proactiveBulkSnooze = async (preset) => {
    const alerts = proactiveAlerts.filter(a => proactiveBulkSelected.has(getProactiveAlertBulkKey(a)));
    if (!alerts.length) return;
    const snoozedUntilIso = computeSnoozePresetIso(preset);
    if (!snoozedUntilIso) return;
    const presetLabel = preset === "1_week"
      ? `Snooze 1 week (${formatSnoozePresetShortDate(snoozedUntilIso)})`
      : `Until month-end (${formatSnoozePresetShortDate(snoozedUntilIso)})`;
    try {
      setProactiveBulkSubmitting(true);
      setAcceptError("");
      const payloadAlerts = alerts.map(a => ({ ...a, isProactive: true, proactiveAlertKey: a.alertKey }));
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "bulk_create_tasks",
          alerts: payloadAlerts,
          taskNote: `Snoozed (${presetLabel})`,
          snoozedUntil: new Date(snoozedUntilIso).toISOString(),
          sessionId,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to snooze selected alerts.");
      }

      const succeededResults = (Array.isArray(data.results) ? data.results : []).filter(r => r && !r.error);
      const countCreated = succeededResults.length || Number(data.tasksAdded || alerts.length);
      alerts.forEach(a => markProactiveAlertDismissed?.(a, a.rowIndex));
      const snoozeFb = formatSnoozeFeedback({ snoozedUntil: snoozedUntilIso, count: countCreated });

      const selectedBulkKeys = new Set(alerts.map(a => getProactiveAlertBulkKey(a)).filter(Boolean));
      setSnoozedTaskCount(prev => prev + countCreated);
      refreshTaskCount?.(true);
      setProactiveBulkSelected(new Set());
      setProactiveBulkMode(false);

      await animateAlertExit(alerts, {
        kind: "snoozed",
        label: snoozeFb.badgeLabel,
        toastMessage: snoozeFb.toastMessage,
        onComplete: () => {
          setProactiveAlerts(prev => {
            const remaining = prev.filter(a => !selectedBulkKeys.has(getProactiveAlertBulkKey(a)));
            const counts = {};
            remaining.forEach(a => {
              const cName = a.clientName || a.metadata?.endClientName || a.metadata?.clientName;
              if (cName) counts[cName] = (counts[cName] || 0) + 1;
            });
            setProactiveCountsByClient(counts);
            try {
              localStorage.setItem("pulse_cached_proactive_alerts", JSON.stringify(remaining));
            } catch { }
            const remainingClientProactive = remaining.filter(a => a.clientName === selectedClient?.clientName);
            const infoDone = clientNoActionAlerts.every(na => isNoActionResolved(na) || isStaleInvoiceSuppressedByRetainerAlert(na, remainingClientProactive));
            if (clientAlerts.length === 0 && infoDone && remainingClientProactive.length === 0) {
              handlePostClear([], resolvedNoActionFlagsRef.current);
            }
            return remaining;
          });
        },
      });
    } catch (err) {
      setAcceptError(`Bulk snooze error: ${err.message}`);
    } finally {
      setProactiveBulkSubmitting(false);
    }
  };

  const getActionableDetail = (alert) => {
    const type = alert.flagType || alert.alertType || alert.type || "";
    if (type.startsWith("expense") || type === "contractorsDashboardDiscr" || type === "passThroughDashboardDiscr") {
      const flags = alert.data?.flags || [];
      const isMissing = String(flags[0] || "").trim() === "1";
      if (isMissing) return "Missing Expense";
      const expFlagNames = [null, isAdmin ? "Duplicate app ID" : "Duplicate in Pulse", "Description mismatch", "Amount mismatch", "VAT mismatch", "Rec date mismatch", "Pay date mismatch", "Status mismatch"];
      const active = flags.map((v, i) => String(v || "").trim() === "1" && expFlagNames[i] ? expFlagNames[i] : null).filter(Boolean);
      return active.length > 0 ? `Mismatch: ${active.join(", ")}` : "";
    }
    if (type.startsWith("invoice")) {
      const isCn = isCreditNoteAlert(alert);
      const flags = alert.data?.flags || [];
      const isMissing = String(flags[0] || "").trim() === "1";
      if (isMissing) return isCn ? "Missing credit note" : "Missing invoice";
      const invFlagNames = [null, "Client mismatch", "Amount mismatch", isCn ? "Issue date mismatch" : "Sent date mismatch", null, "Pay date mismatch", "Status mismatch"];
      const active = flags.map((v, i) => String(v || "").trim() === "1" && invFlagNames[i] ? invFlagNames[i] : null).filter(Boolean);
      return active.length > 0 ? `Mismatch: ${active.join(", ")}` : "";
    }
    return "";
  };

  const renderAlertContent = (alert) => {
    const detailSub = getActionableDetail(alert);
    const alertDates = (alert.firstSeen || alert.lastSeen) ? (
      <div style={{ fontSize: "11px", color: "#888", marginTop: "6px" }}>
        {alert.firstSeen ? `First seen: ${formatSeenTimestamp(alert.firstSeen)}` : ""}
        {alert.firstSeen && alert.lastSeen ? " · " : ""}
        {alert.lastSeen ? `Last seen: ${formatSeenTimestamp(alert.lastSeen)}` : ""}
      </div>
    ) : null;

    const ignoreBanner = alert.previousIgnoreReason ? (
      <div style={{ backgroundColor: "#fef3c7", color: "#92400e", padding: "8px 10px", borderRadius: "6px", fontSize: "11px", marginTop: "8px", border: "1px solid #fde68a", pointerEvents: "auto" }}>
        <strong>⚠ Previously ignored:</strong> {alert.previousIgnoreReason.ignoreReason || "No reason provided"}
        <div style={{ marginTop: "4px", color: "#b45309" }}>
          <em>Resurfaced: {alert.previousIgnoreReason.changeReason}</em>
        </div>
      </div>
    ) : null;

    const ft = alert.flagType || alert.alertType || "";
    const isAppDiscr = ft === "crmConfAppDiscr" || ft === "crmPipeAppDiscr";
    const isDashDiscr = ft === "crmPipeDashDiscr" || ft === "crmConfDashDiscr";

    if (isAppDiscr) {
      const sd = alert.data?.sheetData || [];
      const client = String(sd[0] || alert.data?.crmData?.[1] || alert.options?.[0]?.jobRowsData?.[0]?.client || "").trim() || "(No client)";
      const job = sd[1] || "";
      const code = sd[2] || "";
      const revVal = sd[3] ? parseFloat(String(sd[3]).replace(/[£$€,\s]/g, "")) : null;
      const rev = revVal !== null && !isNaN(revVal) ? (revVal % 1 === 0 ? `£${revVal}` : `£${revVal.toFixed(2)}`) : (sd[3] ? `£${sd[3]}` : "");
      const start = sd[5] || ""; const end = sd[6] || "";
      const likely = sd[7] || "";
      const isPipeline = ft === "crmPipeAppDiscr";
      const isMismatch = alert.subType === "field_mismatch";
      return (
        <div className="pma-alert-card-body" style={{ pointerEvents: "none", width: "100%" }}>
          <div className="pma-alert-card-title" style={{ fontWeight: "600", fontSize: "13.5px", color: "#0f172a", display: "flex", alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap", gap: "6px", wordBreak: "break-word" }}>
            <span style={{ wordBreak: "break-word", flex: "1 1 auto" }}>{client}{job ? ` - ${job}` : ""}</span>
            {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(ft) && <AdminBadge show={clientHasManager} />}
          </div>
          {code && <div style={{ fontSize: "12px", color: "#555", marginTop: "2px", wordBreak: "break-word" }}>Code: {code}</div>}
          {rev && <div style={{ fontSize: "12px", color: "#555", wordBreak: "break-word" }}>Revenue: {rev}</div>}
          {(start || end) && <div style={{ fontSize: "12px", color: "#555", wordBreak: "break-word" }}>Dates: {start}{end ? ` → ${end}` : ""}</div>}
          {isPipeline && likely && <div style={{ fontSize: "12px", color: "#555", wordBreak: "break-word" }}>Likelihood: {formatLikelihood(likely)}</div>}
          {isMismatch ? (
            <div style={{ fontSize: "12px", color: "#d97706", marginTop: "4px", wordBreak: "break-word" }}>
              ⚠ Field mismatch: {(alert.mismatchFields || []).join(", ")}
            </div>
          ) : (
            <div style={{ fontSize: "12px", color: "#c62828", marginTop: "4px", wordBreak: "break-word" }}>
              {isPipeline ? "In Pulse pipeline jobs - not in CRM" : "In Pulse confirmed jobs - not in CRM"}
            </div>
          )}
          {ignoreBanner}
          {alertDates}
          {renderNotesPreviewAndButton(alert, false, false, true)}
        </div>
      );
    }

    if (isDashDiscr) {
      const cd = alert.data?.crmData || [];
      const client = String(cd[0] || alert.data?.sheetData?.[1] || alert.options?.[0]?.jobRowsData?.[0]?.client || "").trim() || "(No client)";
      const job = cd[1] || "";
      const code = cd[2] || "";
      const revVal = cd[3] ? parseFloat(String(cd[3]).replace(/[£$€,\s]/g, "")) : null;
      const rev = revVal !== null && !isNaN(revVal) ? (revVal % 1 === 0 ? `£${revVal}` : `£${revVal.toFixed(2)}`) : (cd[3] ? `£${cd[3]}` : "");
      const start = cd[5] || ""; const end = cd[6] || ""; const likely = cd[7] || "";
      const isMismatch = alert.subType === "field_mismatch";
      const isPipeline = ft === "crmPipeDashDiscr";
      const mismatchFields = alert.mismatchFields || [];
      return (
        <div className="pma-alert-card-body" style={{ pointerEvents: "none", width: "100%" }}>
          <div className="pma-alert-card-title" style={{ fontWeight: "600", fontSize: "13.5px", color: "#0f172a", display: "flex", alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap", gap: "6px", wordBreak: "break-word" }}>
            <span style={{ wordBreak: "break-word", flex: "1 1 auto" }}>{client}{job ? ` - ${job}` : ""}</span>
            {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(ft) && <AdminBadge show={clientHasManager} />}
          </div>
          {code && <div style={{ fontSize: "12px", color: "#555", marginTop: "2px", wordBreak: "break-word" }}>Code: {code}</div>}
          {rev && <div style={{ fontSize: "12px", color: "#555", wordBreak: "break-word" }}>Revenue: {rev}</div>}
          {(start || end) && <div style={{ fontSize: "12px", color: "#555", wordBreak: "break-word" }}>Dates: {start}{end ? ` → ${end}` : ""}</div>}
          {isPipeline && likely && <div style={{ fontSize: "12px", color: "#555", wordBreak: "break-word" }}>Likelihood: {formatLikelihood(likely)}</div>}
          {isMismatch ? (
            <div style={{ fontSize: "12px", color: "#d97706", marginTop: "4px", wordBreak: "break-word" }}>
              ⚠ Field mismatch: {mismatchFields.join(", ")}
            </div>
          ) : (
            <div style={{ fontSize: "12px", color: "#c62828", marginTop: "4px", wordBreak: "break-word" }}>
              {isPipeline ? "In CRM - not in Pulse pipeline jobs" : "In CRM - not in Pulse confirmed jobs"}
            </div>
          )}
          {ignoreBanner}
          {alertDates}
          {renderNotesPreviewAndButton(alert, false, false, true)}
        </div>
      );
    }

    const isInvoiceType = ft === "invoiceDashboardDiscr" || alert.type === "invoice" || ft.startsWith("invoice");
    if (isInvoiceType) {
      const inv = alert.summary || {};
      const acct = alert.data?.accounting || [];
      const flags = alert.data?.flags || [];
      const invNo = inv.invoiceNo || inv.reference || acct[5] || "";
      const isCn = isCreditNoteAlert(alert);
      const clientName = inv.client || acct[0] || alert.clientName || "";
      const invDesc = inv.job || inv.description || acct[1] || "";
      const sentDate = inv.sentDate || acct[6] || "";
      const datePaid = inv.datePaid || acct[8] || "";
      const status = inv.status || acct[9] || "";
      const allocatedInvNums = Array.isArray(alert.allocatedInvoiceNumbers)
        ? alert.allocatedInvoiceNumbers
        : (Array.isArray(inv.allocatedInvoiceNumbers) ? inv.allocatedInvoiceNumbers : []);

      let amt = null;
      if (typeof inv.amount === "number") amt = inv.amount;
      else if (inv.amount) amt = parseFloat(String(inv.amount).replace(/[£$€,\s]/g, ""));
      else if (acct[2] || acct[3]) amt = parseFloat(String(acct[3] || acct[2]).replace(/,/g, ""));

      const vatIncluded = inv.vatIncluded !== undefined ? inv.vatIncluded : (parseFloat(String(acct[4] || "0")) || 0);
      const vatLabel = vatIncluded && Math.abs(vatIncluded) > 0.005 ? " +VAT" : " (no VAT)";
      const formattedAmt = amt !== null && !isNaN(amt) ? formatSignedGbp(amt, { useCommas: true }) : "";
      const detectedRech = parseFloat(inv.rechargedAmount ?? alert.detectedRechargedAmount ?? 0) || 0;

      const title = clientName && invDesc
        ? `${clientName} - ${invDesc}`
        : (clientName ? `${clientName}${invNo ? ` - ${isCn ? "Credit note" : "Invoice"} #${invNo}` : ""}` : (invNo ? `${isCn ? "Credit note" : "Invoice"} #${invNo}` : (isCn ? "Credit note" : "Invoice")));

      const isMissing = String(flags[0] || "").trim() === "1";
      const invFlagNames = [null, "Client mismatch", "Amount mismatch", isCn ? "Issue date mismatch" : "Sent date mismatch", null, "Pay date mismatch", "Status mismatch"];
      const activeMismatches = flags.map((v, i) => String(v || "").trim() === "1" && invFlagNames[i] ? invFlagNames[i] : null).filter(Boolean);

      return (
        <div className="pma-alert-card-body" style={{ pointerEvents: "none", width: "100%" }}>
          <div className="pma-alert-card-title" style={{ fontWeight: "600", fontSize: "13.5px", color: "#0f172a", display: "flex", alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap", gap: "6px", wordBreak: "break-word" }}>
            <span style={{ wordBreak: "break-word", flex: "1 1 auto" }}>{title}</span>
            {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(ft) && <AdminBadge show={clientHasManager} />}
          </div>
          {invNo && (
            <div style={{ fontSize: "12px", color: "#555", marginTop: "2px", wordBreak: "break-word", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <span>{isCn ? "Credit note number:" : "Invoice number:"} {String(invNo).startsWith("#") ? invNo : `#${invNo}`}</span>
              {isCn && (
                <span style={{
                  fontSize: "10.5px",
                  fontWeight: "600",
                  background: "#ffe4e6",
                  color: "#9f1239",
                  border: "1px solid #fecdd3",
                  padding: "1px 6px",
                  borderRadius: "10px",
                }}>
                  Credit note
                </span>
              )}
              <span
                role="button"
                tabIndex={0}
                onClick={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  openInvoiceDetailsFromAlert(
                    alert,
                    invNo,
                    {
                      client: clientName,
                      jobName: invDesc,
                      amount: amt,
                      vatAmount: vatIncluded,
                      sentDate,
                      fullyPaidDate: datePaid,
                      status,
                      rechargedAmountGbp: detectedRech,
                      isCreditNote: isCn,
                    },
                    Array.isArray(inv.lineItems) ? inv.lineItems : (Array.isArray(alert.invoiceLineItems) ? alert.invoiceLineItems : [])
                  );
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.stopPropagation();
                    e.preventDefault();
                    openInvoiceDetailsFromAlert(
                      alert,
                      invNo,
                      {
                        client: clientName,
                        jobName: invDesc,
                        amount: amt,
                        vatAmount: vatIncluded,
                        sentDate,
                        fullyPaidDate: datePaid,
                        status,
                        rechargedAmountGbp: detectedRech,
                        isCreditNote: isCn,
                      },
                      Array.isArray(inv.lineItems) ? inv.lineItems : (Array.isArray(alert.invoiceLineItems) ? alert.invoiceLineItems : [])
                    );
                  }
                }}
                style={{
                  pointerEvents: "auto",
                  padding: "1px 7px",
                  borderRadius: "5px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  fontSize: "10.5px",
                  fontWeight: "600",
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                View details
              </span>
            </div>
          )}
          {formattedAmt && (
            <div style={{ fontSize: "12px", color: "#555", wordBreak: "break-word", display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
              <span>Amount: {formattedAmt}{vatLabel}</span>
              {Math.abs(detectedRech) > 0.005 && (
                <span style={{ fontSize: "10.5px", fontWeight: "600", background: "#dbeafe", color: "#1d4ed8", padding: "1px 6px", borderRadius: "10px" }}>
                  Incl. {formatSignedGbp(detectedRech, { useCommas: true })} recharged
                </span>
              )}
            </div>
          )}
          {(sentDate || datePaid) && (
            <div style={{ fontSize: "12px", color: "#555", wordBreak: "break-word" }}>
              {sentDate && datePaid
                ? `Dates: ${isCn ? "Issued" : "Sent"} ${sentDate} → ${isCn ? "Applied" : "Paid"} ${datePaid}`
                : (sentDate ? `${isCn ? "Issue date:" : "Sent date:"} ${sentDate}` : `Paid date: ${datePaid}`)}
            </div>
          )}
          {isCn && allocatedInvNums.length > 0 && (
            <div style={{ fontSize: "12px", color: "#9f1239", wordBreak: "break-word" }}>
              Allocated to: {allocatedInvNums.map(n => `#${String(n).replace(/^#/, "")}`).join(", ")}
            </div>
          )}
          {status && (
            <div style={{ fontSize: "12px", color: "#555", wordBreak: "break-word" }}>
              Status: {status}
            </div>
          )}
          {isMissing ? (
            <div style={{ fontSize: "12px", color: "#c62828", marginTop: "4px", wordBreak: "break-word" }}>
              {isCn ? "Credit note in accounting - not in Pulse confirmed jobs" : "In accounting - not in Pulse confirmed jobs"}
            </div>
          ) : activeMismatches.length > 0 ? (
            <div style={{ fontSize: "12px", color: "#d97706", marginTop: "4px", wordBreak: "break-word" }}>
              ⚠ Field mismatch: {activeMismatches.join(", ")}
            </div>
          ) : detailSub ? (
            <div style={{ fontSize: "12px", color: "#d97706", marginTop: "4px", wordBreak: "break-word" }}>
              ⚠ {detailSub}
            </div>
          ) : null}
          {ignoreBanner}
          {alertDates}
          {renderNotesPreviewAndButton(alert, false, false, true)}
        </div>
      );
    }

    const isExpenseType = ft === "expenseDashboardDiscr" || ft === "contractorsDashboardDiscr" || ft === "passThroughDashboardDiscr" || alert.type === "expense" || ft.startsWith("expense") || alert.sheetName === "DirComp";
    if (isExpenseType) {
      const exp = alert.summary || {};
      const acct = alert.data?.accounting || [];
      const flags = alert.data?.flags || [];

      const rawDesc = exp.description || acct[1] || "";
      const reference = exp.reference || acct[3] || "";
      const date = exp.date || acct[0] || "";
      const datePaid = exp.datePaid || acct[7] || "";
      const accountName = exp.accountName || acct[4] || "";
      const status = exp.status || acct[5] || "";

      let amt = null;
      if (typeof exp.amount === "number") amt = exp.amount;
      else if (exp.amount) amt = parseFloat(String(exp.amount).replace(/[£$€,\s]/g, ""));
      else if (acct[2]) amt = parseFloat(String(acct[2]).replace(/,/g, ""));

      const vatVal = parseFloat(String(exp.vatAmount || acct[8] || "0").replace(/[£$€,\s]/g, "")) || 0;
      const vatLabel = vatVal > 0 ? " +VAT" : " (no VAT)";
      const formattedAmt = amt !== null && !isNaN(amt) ? `£${amt.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "";

      let vendorName = "";
      let cleanDesc = "";
      const parenIdx = rawDesc.indexOf("(");
      if (parenIdx > 0) {
        vendorName = rawDesc.substring(0, parenIdx).trim();
        cleanDesc = rawDesc.substring(parenIdx + 1).replace(/\)+$/, "").trim();
      } else {
        vendorName = rawDesc.trim();
      }
      if (!vendorName) vendorName = alert.clientName || "Expense";

      const title = vendorName && cleanDesc ? `${vendorName} - ${cleanDesc}` : vendorName;
      const expTxId = String(exp.transactionId || exp.appId || alert.transactionId || alert.appId || acct[6] || acct[11] || "").trim();
      const expCleanRef = reference && reference !== "-" ? String(reference).trim() : "";
      const formatCompactId = (val) => {
        const s = String(val || "").trim();
        return s.length > 20 ? `${s.slice(0, 8)}…${s.slice(-4)}` : s;
      };

      const isMissing = String(flags[0] || "").trim() === "1";
      const expFlagNames = [null, isAdmin ? "Duplicate app ID" : "Duplicate in Pulse", "Description mismatch", "Amount mismatch", "VAT mismatch", "Rec date mismatch", "Pay date mismatch", "Status mismatch"];
      const activeExpMismatches = flags.map((v, i) => String(v || "").trim() === "1" && expFlagNames[i] ? expFlagNames[i] : null).filter(Boolean);
      const expSourceInfo = getExpenseSourceTypeInfo(alert, alert.accountingTool);

      return (
        <div className="pma-alert-card-body" style={{ pointerEvents: "none", width: "100%" }}>
          <div className="pma-alert-card-title" style={{ fontWeight: "600", fontSize: "13.5px", color: "#0f172a", display: "flex", alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap", gap: "6px", wordBreak: "break-word" }}>
            <span style={{ wordBreak: "break-word", flex: "1 1 auto" }}>{title}</span>
            {expSourceInfo.isNonBill && (
              <span
                title={expSourceInfo.whereToFindHint}
                style={{
                  background: "#fef3c7",
                  color: "#92400e",
                  border: "1px solid #fcd34d",
                  fontSize: "10.5px",
                  fontWeight: 700,
                  padding: "1px 7px",
                  borderRadius: "10px",
                  whiteSpace: "nowrap",
                }}
              >
                {expSourceInfo.badgeLabel}
              </span>
            )}
            {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(ft) && <AdminBadge show={clientHasManager} />}
          </div>
          {(expCleanRef || expTxId) && (
            <div style={{ fontSize: "12px", color: "#555", marginTop: "2px", wordBreak: "break-word", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <span title={expCleanRef ? undefined : expTxId}>
                {expCleanRef ? `Reference: ${expCleanRef}` : `Expense ID: ${formatCompactId(expTxId)}`}
              </span>
              <span
                role="button"
                tabIndex={0}
                onClick={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  openExpenseDetailsFromAlert(alert, expTxId, {
                    supplierName: vendorName,
                    description: rawDesc,
                    reference: expCleanRef,
                    accountName,
                    amount: amt,
                    vatAmount: vatVal,
                    date,
                    datePaid,
                    status,
                    sourceType: expSourceInfo.raw,
                  });
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.stopPropagation();
                    e.preventDefault();
                    openExpenseDetailsFromAlert(alert, expTxId, {
                      supplierName: vendorName,
                      description: rawDesc,
                      reference: expCleanRef,
                      accountName,
                      amount: amt,
                      vatAmount: vatVal,
                      date,
                      datePaid,
                      status,
                      sourceType: expSourceInfo.raw,
                    });
                  }
                }}
                style={{
                  pointerEvents: "auto",
                  padding: "1px 7px",
                  borderRadius: "5px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  fontSize: "10.5px",
                  fontWeight: "600",
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                View details
              </span>
            </div>
          )}
          {formattedAmt && (
            <div style={{ fontSize: "12px", color: "#555", marginTop: !reference || reference === "-" ? "2px" : 0, wordBreak: "break-word" }}>
              Amount: {formattedAmt}{vatLabel}
            </div>
          )}
          {(date || datePaid) && (
            <div style={{ fontSize: "12px", color: "#555", wordBreak: "break-word" }}>
              {date && datePaid && date !== datePaid ? `Dates: ${date} → Paid ${datePaid}` : (date ? `Date: ${date}` : `Paid date: ${datePaid}`)}
            </div>
          )}
          {accountName && (
            <div style={{ fontSize: "12px", color: "#555", wordBreak: "break-word" }}>
              Category: {accountName}
            </div>
          )}
          {status && (
            <div style={{ fontSize: "12px", color: "#555", wordBreak: "break-word" }}>
              Status: {status}
            </div>
          )}
          {isMissing ? (
            <div style={{ fontSize: "12px", color: "#c62828", marginTop: "4px", wordBreak: "break-word" }}>
              In accounting - not in Pulse confirmed jobs
            </div>
          ) : activeExpMismatches.length > 0 ? (
            <div style={{ fontSize: "12px", color: "#d97706", marginTop: "4px", wordBreak: "break-word" }}>
              ⚠ Field mismatch: {activeExpMismatches.join(", ")}
            </div>
          ) : detailSub ? (
            <div style={{ fontSize: "12px", color: "#d97706", marginTop: "4px", wordBreak: "break-word" }}>
              ⚠ {detailSub}
            </div>
          ) : null}
          {ignoreBanner}
          {alertDates}
          {renderNotesPreviewAndButton(alert, false, false, true)}
        </div>
      );
    }

    return (
      <div className="pma-alert-card-body" style={{ pointerEvents: "none", width: "100%" }}>
        <div className="pma-alert-card-title" style={{ fontWeight: "600", fontSize: "13.5px", color: "#0f172a", display: "flex", alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap", gap: "6px", wordBreak: "break-word" }}>
          <span style={{ wordBreak: "break-word", flex: "1 1 auto" }}>{getAlertSummary(alert)}</span>
          {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(ft) && <AdminBadge show={clientHasManager} />}
        </div>
        {detailSub && <div style={{ fontSize: "12px", fontWeight: "600", color: "#d97706", marginTop: "4px", wordBreak: "break-word" }}>⚠ {detailSub}</div>}
        {ignoreBanner}
        {alertDates}
        {renderNotesPreviewAndButton(alert, false, false, true)}
      </div>
    );
  };

  const totalVisibleAlertsCount = Object.values(rawGroupedAlerts || {}).reduce((sum, arr) => sum + arr.length, 0) + visibleNoActionAlerts.length + clientProactiveAlertsList.length;

  const enrichedNoActionRef = React.useRef(new Set());
  useEffect(() => {
    visibleNoActionAlerts.forEach((na) => {
      if (na.flagType !== "crmCopiedConfChecked" && na.flagType !== "crmCopiedConfUnchecked" && na.flagType !== "invoiceStaleUnsentChanges") return;
      const alertId = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
      if (enrichedNoActionRef.current.has(alertId) || noActionAnalysisLoading[alertId]) return;
      const rawAnalysis = noActionAnalysis[alertId] || na.analysisResult;
      const needsEnrichment = !rawAnalysis || (
        Array.isArray(rawAnalysis.results) &&
        rawAnalysis.results.length > 0 &&
        (na.flagType === "invoiceStaleUnsentChanges"
          ? rawAnalysis.results[0].jobType === undefined
          : rawAnalysis.results[0].revenue === undefined)
      );
      if (needsEnrichment) {
        enrichedNoActionRef.current.add(alertId);
        analyzeNoActionFlag(na);
      }
    });
  }, [visibleNoActionAlerts, noActionAnalysis, noActionAnalysisLoading, analyzeNoActionFlag]);

  useEffect(() => {
    if (totalVisibleAlertsCount === 0 && !isLoading && !selectingClient && !isAssignOverlayOpen) {
      handlePostClear([], resolvedNoActionFlags);
    }
  }, [totalVisibleAlertsCount, isLoading, selectingClient, isAssignOverlayOpen, handlePostClear, resolvedNoActionFlags]);

  return (
    <div className="pma-page-container" style={styles.container}>
      <div style={styles.header}>
        <h1 style={styles.title}>{selectedClient.clientName}</h1>
        <p style={styles.subtitle}>{totalVisibleAlertsCount} alert(s)</p>
      </div>

      <div className="alert-selection-card" style={styles.card}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "16px" }}>
          {!managedClient && !isSingleClientUser && (!allClients || allClients.length > 1) && (
            <button className="triage-btn" onClick={() => {
              setAcceptError("");
              setScreen("clientSelection");
            }} style={{ ...styles.buttonSecondary, fontSize: "13px", whiteSpace: "nowrap" }}>
              ← Back to clients
            </button>
          )}
          <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
            {!currentUser?.isReadOnly && (isAdmin ? totalVisibleAlertsCount > 1 : (visibleNoActionAlerts.length + clientProactiveAlertsList.length) > 1) && (
              <button className="triage-btn" onClick={() => {
                const next = !(bulkMode || infoBulkMode || proactiveBulkMode);
                if (isAdmin) setBulkMode(next);
                setInfoBulkMode(next);
                setProactiveBulkMode(next);
                setBulkSelected(new Set());
                setInfoBulkSelected(new Set());
                setProactiveBulkSelected(new Set());
              }}
                style={{
                  ...styles.buttonSecondary, fontSize: "12px", padding: "5px 10px", whiteSpace: "nowrap",
                  ...((bulkMode || infoBulkMode || proactiveBulkMode) ? { background: "#ede9fe", borderColor: "#7c3aed", color: "#5b21b6" } : {})
                }}>
                {(bulkMode || infoBulkMode || proactiveBulkMode) ? "✕ Cancel bulk" : "☑ Bulk actions"}
              </button>
            )}
          </div>
        </div>

        {acceptError && <div style={styles.errorBanner}>{acceptError}</div>}

        {totalVisibleAlertsCount > 1 && (
          <div className="pma-alerts-filter-bar" style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center", marginBottom: "16px", padding: "10px 12px", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px" }}>
            <input
              type="text"
              value={alertSearchQuery}
              onChange={(e) => setAlertSearchQuery(e.target.value)}
              placeholder="Search client, job, invoice ref, or keyword..."
              style={{ flex: "1 1 200px", fontSize: "12.5px", padding: "6px 10px", border: "1px solid #cbd5e1", borderRadius: "6px", backgroundColor: "#ffffff" }}
            />
            <div style={{ display: "flex", gap: "5px", flexWrap: "wrap", alignItems: "center" }}>
              {[
                { key: "all", label: "All", count: priorityTierCounts.all, bg: "#e2e8f0", color: "#0f172a" },
                ...ALERT_PRIORITY_TIERS.map((tierKey) => ({
                  key: tierKey,
                  label: ALERT_PRIORITY_META[tierKey].label,
                  count: priorityTierCounts[tierKey] || 0,
                  bg: ALERT_PRIORITY_META[tierKey].bg,
                  color: ALERT_PRIORITY_META[tierKey].color,
                })),
              ].map((pill) => {
                const isActive = alertPriorityFilter === pill.key;
                return (
                  <button
                    key={pill.key}
                    type="button"
                    onClick={() => setAlertPriorityFilter(pill.key)}
                    style={{
                      fontSize: "11.5px",
                      fontWeight: isActive ? "700" : "500",
                      padding: "4px 9px",
                      borderRadius: "999px",
                      cursor: "pointer",
                      border: `1px solid ${isActive ? pill.color : "#cbd5e1"}`,
                      backgroundColor: isActive ? pill.bg : "#ffffff",
                      color: isActive ? pill.color : "#475569",
                    }}
                  >
                    {pill.label} ({pill.count})
                  </button>
                );
              })}
            </div>
            {presentAlertTypes.length > 1 && (
              <select
                value={alertTypeFilter}
                onChange={(e) => setAlertTypeFilter(e.target.value)}
                style={{ fontSize: "12.5px", padding: "6px 9px", border: "1px solid #cbd5e1", borderRadius: "6px", backgroundColor: "#ffffff", color: "#334155", maxWidth: "220px" }}
              >
                <option value="all">All alert types</option>
                {presentAlertTypes.map((opt) => (
                  <option key={opt.key} value={opt.key}>{opt.label}</option>
                ))}
              </select>
            )}
            {hasActiveAlertFilters && (
              <button
                type="button"
                onClick={() => {
                  setAlertSearchQuery("");
                  setAlertPriorityFilter("all");
                  setAlertTypeFilter("all");
                }}
                style={{ fontSize: "12px", background: "none", border: "none", color: "#0066cc", cursor: "pointer", fontWeight: "600" }}
              >
                Clear
              </button>
            )}
          </div>
        )}

        {hasActiveAlertFilters && filteredVisibleCount === 0 && (
          <div style={{ textAlign: "center", padding: "24px", color: "#64748b", fontSize: "13px", border: "1px dashed #cbd5e1", borderRadius: "8px", marginBottom: "16px" }}>
            No alerts match the current search or filter criteria.
          </div>
        )}

        {!isAdmin ? (
          <NonAdminAlertListView
            styles={styles}
            sessionId={sessionId}
            groupedAlerts={groupedAlerts}
            groupedInfoAlerts={filteredGroupedInfoAlerts}
            groupedProactiveAlerts={filteredGroupedProactiveAlerts}
            getGroupSectionHeader={getGroupSectionHeader}
            getFlagName={getFlagName}
            PROACTIVE_TYPE_LABELS={PROACTIVE_TYPE_LABELS}
            renderAlertContent={renderAlertContent}
            selectAlert={selectAlert}
            selectedClient={selectedClient}
            setActiveNav={setActiveNav}
            resolvedNoActionFlags={resolvedNoActionFlags}
            noActionAnalysis={noActionAnalysis}
            noActionAnalysisLoading={noActionAnalysisLoading}
            analyzeNoActionFlag={analyzeNoActionFlag}
            handleMarkNoActionResolved={handleMarkNoActionResolved}
            openCreateTaskModal={handleOpenSnoozeModal}
            openSnoozeModal={handleOpenSnoozeModal}
            openAlertNotesModal={openAlertNotesModal}
            getAlertNotesForItem={getAlertNotesForItem}
            clientsWithFlags={clientsWithFlags}
            allClientsMap={allClientsMap}
            allClients={allClients}
            managedClient={managedClient}
            setRetainerAlertResolution={setRetainerAlertResolution}
            setRetainerSplitInvoice={setRetainerSplitInvoice}
            setRetainerChangeSendDates={setRetainerChangeSendDates}
            acknowledgeProactiveAlert={acknowledgeProactiveAlert}
            onRemoveResolvedProactiveAlert={removeResolvedProactiveAlert}
            onUpdateProactiveAlert={applyQuickAdjustProactivePatch}
            acknowledgingKey={acknowledgingKey}
            exitingAlerts={exitingAlerts}
            updatedPulseKeys={updatedPulseKeys}
            onPulseUpdatedAlert={pulseUpdatedAlerts}
            onNavInvoices={onNavInvoices}
            onNavOutgoings={onNavOutgoings}
            onNavPassThrough={onNavPassThrough}
            onNavCommissions={onNavCommissions}
            freqLabel={freqLabel}
            totalVisibleAlertsCount={totalVisibleAlertsCount}
            onViewJob={handleViewJobOrExpense}
            onViewInvoiceDetails={openInvoiceDetailsFromAlert}
            onViewExpenseDetails={openExpenseDetailsFromAlert}
            onDeleteInvoice={setDeleteInvoiceTarget}
            onDeleteExpense={setDeleteExpenseTarget}
            onReviewYeJournals={setYeJournalModalTarget}
            proactiveBulkMode={proactiveBulkMode}
            proactiveBulkSelected={proactiveBulkSelected}
            setProactiveBulkSelected={setProactiveBulkSelected}
            proactiveBulkSubmitting={proactiveBulkSubmitting}
            bulkAcknowledgeProactive={bulkAcknowledgeProactive}
            proactiveBulkSnooze={proactiveBulkSnooze}
            onOpenProactiveBulkTaskModal={() => setShowProactiveBulkTaskModal(true)}
            refreshTaskCount={refreshTaskCount}
            onSnoozeInfoAlert={handleInfoAlertSnoozed}
            onSnoozeProactiveAlert={handleProactiveAlertSnoozed}
          />
        ) : (
          <>
            {/* Actionable Alerts Section */}
            {Object.keys(groupedAlerts).length > 0 && (
              <div style={{ marginBottom: "24px" }}>
                <div>
                  {Object.keys(groupedAlerts).map((type) => {
                    const groupAlerts = groupedAlerts[type];
                    const groupKeys = groupAlerts.map((alert, idx) => getDiscrepancyAlertIdentityKey(alert, idx));
                    const allSelected = groupKeys.every(k => bulkSelected.has(k));
                    const anySelected = groupKeys.some(k => bulkSelected.has(k));
                    return (
                      <div key={type} style={{ marginBottom: "20px" }}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "10px" }}>
                          <h3 style={{ fontSize: "14px", fontWeight: "bold", color: "#1976d2", margin: 0, display: "flex", alignItems: "center" }}>
                            <span>{getGroupSectionHeader(type, groupAlerts)}</span>
                            {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(type) && <AdminBadge show={clientHasManager} />}
                          </h3>
                          {bulkMode && groupAlerts.length > 1 && (
                            <button className="triage-btn" onClick={() => {
                              const newSel = new Set(bulkSelected);
                              if (allSelected) { groupKeys.forEach(k => newSel.delete(k)); }
                              else { groupKeys.forEach(k => newSel.add(k)); }
                              setBulkSelected(newSel);
                            }} style={{
                              ...styles.buttonSecondary, fontSize: "11px", padding: "3px 8px",
                              ...(anySelected && !allSelected ? { background: "#eef4ff", borderColor: "#93c5fd", color: "#1d4ed8" } : {})
                            }}>
                              {allSelected ? "Deselect all" : anySelected ? `− Select remaining (${groupKeys.length - groupKeys.filter(k => bulkSelected.has(k)).length})` : "Select all"}
                            </button>
                          )}
                        </div>
                        <div style={{ display: "flex", flexDirection: "column", gap: 0, marginBottom: "-8px" }}>
                          {(() => {
                            const isInvoiceType = type === "invoiceDashboardDiscr";
                            if (isInvoiceType) {
                              const drafts = groupAlerts.filter(a => (a.summary?.status || "").toLowerCase() === "draft")
                                .sort((a, b) => parseInt(a.summary?.invoiceNo || 0) - parseInt(b.summary?.invoiceNo || 0));
                              const nonDrafts = groupAlerts.filter(a => (a.summary?.status || "").toLowerCase() !== "draft")
                                .sort((a, b) => parseInt(a.summary?.invoiceNo || 0) - parseInt(b.summary?.invoiceNo || 0));
                              const renderGroup = (alerts, label, globalOffset) => alerts.length === 0 ? null : (
                                <div key={label} style={{ marginBottom: "16px", width: "100%" }}>
                                  <div style={{ fontSize: "11px", fontWeight: "700", color: "#888", textTransform: "uppercase", letterSpacing: "0.05em", padding: "6px 0 6px" }}>{label}</div>
                                  <div style={{ display: "flex", flexDirection: "column", gap: 0, marginBottom: "-10px", width: "100%" }}>
                                    {alerts.map((alert, localIdx) => {
                                      const selKey = getDiscrepancyAlertIdentityKey(alert, localIdx);
                                      const isChecked = bulkSelected.has(selKey);
                                      const exitState = getAlertExitState(exitingAlerts, alert, selKey);

                                      return (
                                        <AnimatedAlertExitWrapper key={selKey} exitState={exitState} gapPx={10}>
                                          {({ badge, cardExitStyle, cardClassName }) =>
                                            bulkMode ? (
                                              <div
                                                className={cardClassName}
                                                onClick={() => {
                                                  const newSel = new Set(bulkSelected);
                                                  if (isChecked) newSel.delete(selKey); else newSel.add(selKey);
                                                  setBulkSelected(newSel);
                                                }}
                                                style={{ display: "flex", alignItems: "flex-start", gap: "12px", padding: "14px 16px", border: `1px solid ${isChecked ? "#7c3aed" : "#cbd5e1"}`, borderRadius: "8px", cursor: "pointer", backgroundColor: isChecked ? "#ede9fe" : "#fff", fontSize: "13px", width: "100%", boxSizing: "border-box", ...cardExitStyle }}
                                              >
                                                <input type="checkbox" checked={isChecked} onChange={() => { }} style={{ marginTop: "3px", accentColor: "#7c3aed", flexShrink: 0 }} />
                                                <div style={{ flex: 1, width: "100%" }}>{renderAlertContent(alert)}</div>
                                                {badge}
                                              </div>
                                            ) : (
                                              <button
                                                className={`triage-btn pma-alert-card ${cardClassName}`}
                                                onClick={() => selectAlert(alert)}
                                                style={{ ...styles.optionButton, display: "block", width: "100%", boxSizing: "border-box", textAlign: "left", padding: "14px 16px", border: "1px solid #cbd5e1", borderRadius: "8px", cursor: "pointer", backgroundColor: "#fff", fontSize: "13px", transition: "all 0.2s", ...cardExitStyle }}
                                                onMouseEnter={(e) => { if (!exitState) { e.currentTarget.style.backgroundColor = "#f8fafc"; e.currentTarget.style.borderColor = "#2563eb"; } }}
                                                onMouseLeave={(e) => { if (!exitState) { e.currentTarget.style.backgroundColor = "#fff"; e.currentTarget.style.borderColor = "#cbd5e1"; } }}
                                              >
                                                {renderAlertContent(alert)}
                                                {badge}
                                              </button>
                                            )
                                          }
                                        </AnimatedAlertExitWrapper>
                                      );
                                    })}
                                  </div>
                                </div>
                              );

                              return (
                                <div>
                                  {renderGroup(nonDrafts, "Sent / non-draft", 0)}
                                  {renderGroup(drafts, "Draft", nonDrafts.length)}
                                  {selectedClient && (
                                    <div style={{ display: "flex", justifyContent: "flex-start", marginTop: "8px" }}>
                                      <button className="triage-btn"
                                        onClick={() => onNavInvoices ? onNavInvoices(selectedClient) : setActiveNav("invoices")}
                                        style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "6px 14px", color: "#ea580c", borderColor: "#fdba74" }}>
                                        Assign invoices
                                      </button>
                                    </div>
                                  )}
                                </div>
                              );
                            }
                            const isContractorExpenseGroup = type === "contractorsDashboardDiscr" || type === "expenseDashboardDiscr";
                            const isPassThroughExpenseGroup = type === "passThroughDashboardDiscr";
                            const alertBtns = groupAlerts.map((alert, idx) => {
                              const selKey = getDiscrepancyAlertIdentityKey(alert, idx);
                              const isChecked = bulkSelected.has(selKey);
                              const exitState = getAlertExitState(exitingAlerts, alert, selKey);

                              return (
                                <AnimatedAlertExitWrapper key={selKey} exitState={exitState} gapPx={8}>
                                  {({ badge, cardExitStyle, cardClassName }) =>
                                    bulkMode ? (
                                      <div
                                        className={cardClassName}
                                        onClick={() => {
                                          const newSel = new Set(bulkSelected);
                                          if (isChecked) newSel.delete(selKey); else newSel.add(selKey);
                                          setBulkSelected(newSel);
                                        }}
                                        style={{ display: "flex", alignItems: "flex-start", gap: "12px", padding: "14px 16px", border: `1px solid ${isChecked ? "#7c3aed" : "#cbd5e1"}`, borderRadius: "8px", cursor: "pointer", backgroundColor: isChecked ? "#ede9fe" : "#fff", fontSize: "13px", width: "100%", boxSizing: "border-box", ...cardExitStyle }}
                                      >
                                        <input type="checkbox" checked={isChecked} onChange={() => { }} style={{ marginTop: "3px", accentColor: "#7c3aed", flexShrink: 0 }} />
                                        <div style={{ flex: 1, width: "100%" }}>{renderAlertContent(alert)}</div>
                                        {badge}
                                      </div>
                                    ) : (
                                      <button
                                        className={`triage-btn pma-alert-card ${cardClassName}`}
                                        onClick={() => selectAlert(alert)}
                                        style={{ ...styles.optionButton, display: "block", width: "100%", boxSizing: "border-box", textAlign: "left", padding: "14px 16px", border: "1px solid #cbd5e1", borderRadius: "8px", cursor: "pointer", backgroundColor: "#fff", fontSize: "13px", transition: "all 0.2s", ...cardExitStyle }}
                                        onMouseEnter={(e) => { if (!exitState) { e.currentTarget.style.backgroundColor = "#f8fafc"; e.currentTarget.style.borderColor = "#2563eb"; } }}
                                        onMouseLeave={(e) => { if (!exitState) { e.currentTarget.style.backgroundColor = "#fff"; e.currentTarget.style.borderColor = "#cbd5e1"; } }}
                                      >
                                        {renderAlertContent(alert)}
                                        {badge}
                                      </button>
                                    )
                                  }
                                </AnimatedAlertExitWrapper>
                              );
                            });
                            const isInvoiceGroup = type === "invoiceDashboardDiscr";
                            const finalBtns = isContractorExpenseGroup && selectedClient
                              ? [...alertBtns, (
                                <div key="assign-btn-exp" style={{ display: "flex", justifyContent: "flex-start", marginTop: "4px" }}>
                                  <button className="triage-btn"
                                    onClick={() => onNavOutgoings ? onNavOutgoings(selectedClient) : setActiveNav("outgoings")}
                                    style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "6px 14px", color: "#059669", borderColor: "#6ee7b7" }}>
                                    Assign contractor costs
                                  </button>
                                </div>
                              )]
                              : isPassThroughExpenseGroup && selectedClient
                                ? [...alertBtns, (
                                  <div key="assign-btn-passthrough" style={{ display: "flex", justifyContent: "flex-start", marginTop: "4px" }}>
                                    <button className="triage-btn"
                                      onClick={() => onNavPassThrough ? onNavPassThrough(selectedClient) : setActiveNav("passthrough")}
                                      style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "6px 14px", color: "#059669", borderColor: "#6ee7b7" }}>
                                      Assign pass-through costs
                                    </button>
                                  </div>
                                )]
                                : isInvoiceGroup && selectedClient
                                  ? [...alertBtns, (
                                    <div key="assign-btn-inv" style={{ display: "flex", justifyContent: "flex-start", marginTop: "4px" }}>
                                      <button className="triage-btn"
                                        onClick={() => onNavInvoices ? onNavInvoices(selectedClient) : setActiveNav("invoices")}
                                        style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "6px 14px", color: "#ea580c", borderColor: "#fdba74" }}>
                                        Assign invoices
                                      </button>
                                    </div>
                                  )]
                                  : alertBtns;

                            return finalBtns;
                          })()}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Sticky bulk action bar for Actionable */}
                {bulkMode && bulkSelected.size > 0 && (
                  <div style={{
                    position: "sticky", bottom: 0, background: "#fff", borderTop: "2px solid #7c3aed",
                    padding: "12px", display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap",
                    boxShadow: "0 -2px 8px rgba(0,0,0,0.08)", zIndex: 10, marginTop: "12px"
                  }}>
                    <ToastBottomOffsetReserve offsetKey="alert-bulk-actionable" heightPx={66} />
                    <span style={{ fontSize: "13px", color: "#5b21b6", fontWeight: "600", flex: 1 }}>
                      {bulkSelected.size} alert{bulkSelected.size !== 1 ? "s" : ""} selected
                    </span>
                    <button className="triage-btn" onClick={() => setShowBulkIgnoreModal(true)}
                      style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "6px 12px", color: "#dc2626", borderColor: "#fca5a5" }}>
                      🚫 Ignore selected
                    </button>
                    <button className="triage-btn" onClick={() => setShowBulkTaskModal(true)}
                      style={{
                        background: "#d97706", color: "white", border: "none", borderRadius: "6px",
                        padding: "6px 12px", fontWeight: "600", fontSize: "12px", cursor: "pointer"
                      }}>
                      Snooze...
                    </button>
                  </div>
                )}
              </div>
            )}

            {visibleNoActionAlerts.length > 0 && (
              <div style={{ marginBottom: "24px" }}>
                {infoBulkMode && visibleNoActionAlerts.length > 0 && (() => {
                  const allKeys = visibleNoActionAlerts.map(a => a.fingerprintHash || `${a.flagType}-${a.flagDetail || ""}`);
                  const allSelected = allKeys.every(k => infoBulkSelected.has(k));
                  return (
                    <div style={{ marginBottom: "16px" }}>
                      <button className="triage-btn" onClick={() => {
                        setInfoBulkSelected(allSelected ? new Set() : new Set(allKeys));
                      }} style={{ ...styles.buttonSecondary, fontSize: "11px", padding: "4px 10px" }}>
                        {allSelected ? "Deselect all" : "Select all"}
                      </button>
                    </div>
                  );
                })()}

                <div>
                  {Object.keys(filteredGroupedInfoAlerts).map(type => {
                    const groupAlerts = filteredGroupedInfoAlerts[type];
                    return (
                      <div key={type} style={{ marginBottom: "20px" }}>
                        <h3 style={{ fontSize: "14px", fontWeight: "bold", color: "#1976d2", margin: "0 0 10px 0", display: "flex", alignItems: "center" }}>
                          <span>{getFlagName(type)}</span>
                          {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(type) && <AdminBadge show={clientHasManager} />}
                        </h3>
                        <div style={{ display: "flex", flexDirection: "column", gap: 0, marginBottom: "-12px" }}>
                          {groupAlerts.map((na) => {
                            const alertId = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
                            const isResolved = resolvedNoActionFlags.has(alertId);
                            const isRichFlag = ["crmCopiedConfChecked", "crmCopiedConfUnchecked", "retainerInvoicesCreated", "retainerInvoicesDeleted", "crmCopiedConfDelete", "invoiceStaleUnsentChanges"].includes(na.flagType);
                            const rawAnalysis = noActionAnalysis[alertId] || na.analysisResult;
                            const isLoading = noActionAnalysisLoading[alertId];
                            const displayedResults = filterAnalysisResultsForAlert(rawAnalysis?.results, na.flagDetail);
                            const analysisBanner = getNoActionAnalysisBanner(na.flagType, displayedResults, rawAnalysis, isAdmin);
                            const overallOk = analysisBanner.overallOk;
                            const analysis = rawAnalysis ? { ...rawAnalysis, results: displayedResults, overallOk } : null;

                            const cName = na.clientName || selectedClient?.clientName;
                            const clientInfo = getClientInfoForAlert(na, cName);
                            const parsed = parseInfoAlertDetail(na.flagType, na.flagDetail);
                            const primaryResult = displayedResults[0] || null;
                            const displayClient = parsed.client || primaryResult?.clientName || "";
                            const displayJob = parsed.job || (primaryResult?.jobName && primaryResult.jobName !== "-" ? primaryResult.jobName : "") || "";
                            const displayProjectCode = parsed.projectCode || primaryResult?.projectCode || "";
                            const displayJobType = parsed.jobType || primaryResult?.jobType || "";
                            const displayInvoiceAmount = parsed.invoiceAmount || primaryResult?.invoiceAmount || "";
                            const displayRevenue = parsed.revenue || primaryResult?.revenue || "";
                            const displayDirectCosts = parsed.directCosts || primaryResult?.directCosts || "";
                            const displayStartDate = parsed.startDate || primaryResult?.startDate || "";
                            const rawDisplayEndDate = parsed.endDate || primaryResult?.endDate || "";
                            const displayEndDate = rawDisplayEndDate ? formatJobEndDateDisplay(rawDisplayEndDate, rawDisplayEndDate) : "";
                            const isBulkSelected = infoBulkSelected.has(alertId);

                            const cardTitle = getInfoCardTitle(na, parsed, getFlagName, isAdmin);

                            const exitState = getAlertExitState(exitingAlerts, na, alertId);
                            const isExiting = Boolean(exitState);
                            return (
                              <AnimatedAlertExitWrapper key={alertId} exitState={exitState} gapPx={12}>
                                {({ badge, cardExitStyle, cardClassName }) => (
                                  <div className={`pma-alert-card ${cardClassName}`} style={{
                                    padding: "14px 16px",
                                    borderRadius: "8px",
                                    border: infoBulkMode && isBulkSelected ? "1px solid #7c3aed" : "1px solid #cbd5e1",
                                    background: infoBulkMode && isBulkSelected ? "#ede9fe" : "#ffffff",
                                    display: "flex",
                                    flexDirection: "column",
                                    gap: "4px",
                                    boxSizing: "border-box",
                                    width: "100%",
                                    transition: "background-color 200ms ease, border-color 200ms ease",
                                    ...cardExitStyle,
                                  }}>
                                    {badge}
                                    <div className="pma-alert-card-title" style={{
                                      fontWeight: "600",
                                      fontSize: "13.5px",
                                      color: "#0f172a",
                                      display: "flex",
                                      alignItems: "center",
                                      justifyContent: "space-between",
                                      flexWrap: "wrap",
                                      gap: "8px",
                                    }}>
                                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", minWidth: 0 }}>
                                        {infoBulkMode && (
                                          <input type="checkbox" checked={isBulkSelected} onChange={() => {
                                            setInfoBulkSelected(prev => {
                                              const next = new Set(prev);
                                              if (next.has(alertId)) next.delete(alertId); else next.add(alertId);
                                              return next;
                                            });
                                          }} style={{ accentColor: "#7c3aed", cursor: "pointer", flexShrink: 0 }} />
                                        )}
                                        <span>{cardTitle}</span>
                                        {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(na.flagType) && <AdminBadge show={clientHasManager} />}
                                      </div>
                                    </div>

                                    <div style={{
                                      fontSize: "12px",
                                      color: "#555",
                                      display: "flex",
                                      flexDirection: "column",
                                      gap: "2px",
                                      marginTop: "2px",
                                    }}>
                                      {parsed.tab && na.flagType !== "crmCopiedConfChecked" && na.flagType !== "invoiceStaleUnsentChanges" && (
                                        <div><strong>Section:</strong> {parsed.tab === "Confirmed" ? "Confirmed jobs" : parsed.tab === "Pipeline" ? "Pipeline jobs" : parsed.tab}</div>
                                      )}
                                      {parsed.month && <div><strong>Month:</strong> {parsed.month}</div>}
                                      {displayClient && <div><strong>End client:</strong> {displayClient}</div>}
                                      {parsed.contractor && <div><strong>{parsed.tab === "Outgoings" ? "Vendor:" : "Contractor:"}</strong> {parsed.contractor}</div>}
                                      {displayJob && <div><strong>Job:</strong> {displayJob}{displayProjectCode ? ` [${displayProjectCode}]` : ""}</div>}
                                      {!displayJob && displayProjectCode && <div><strong>Project code:</strong> {displayProjectCode}</div>}
                                      {displayJobType && <div><strong>Job type:</strong> {displayJobType}</div>}
                                      {displayInvoiceAmount && <div><strong>Invoice amount:</strong> {displayInvoiceAmount}</div>}
                                      {displayRevenue && <div><strong>Revenue:</strong> {displayRevenue}</div>}
                                      {displayDirectCosts && <div><strong>Direct costs:</strong> {displayDirectCosts}</div>}
                                      {displayStartDate && <div><strong>Start date:</strong> {displayStartDate}</div>}
                                      {displayEndDate && <div><strong>End date:</strong> {displayEndDate}</div>}
                                      {parsed.amount && <div><strong>Amount:</strong> {parsed.amount}</div>}
                                      {parsed.changes && parsed.changes.length > 0 && (
                                        <div style={{ marginTop: "3px" }}>
                                          <strong style={{ display: "block", marginBottom: "3px" }}>Date updates:</strong>
                                          <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                                            {parsed.changes.map((ch, ci) => (
                                              <span key={ci} style={{
                                                padding: "2px 7px", borderRadius: "4px", fontSize: "11px", fontWeight: "600",
                                                background: "#f1f5f9",
                                                color: "#334155",
                                                border: "1px solid #cbd5e1",
                                              }}>
                                                {ch.label}
                                              </span>
                                            ))}
                                          </div>
                                        </div>
                                      )}
                                      {parsed.rawText && (
                                        <div style={{ marginTop: "2px", color: "#666", lineHeight: "1.4" }}>
                                          {sanitizeSpreadsheetTerms(parsed.rawText)}
                                        </div>
                                      )}
                                    </div>

                                    {analysis && !isLoading && (
                                      <div style={{ marginTop: "2px" }}>
                                        <div style={{
                                          padding: "6px 10px", borderRadius: "4px", marginBottom: "8px", fontSize: "12px", fontWeight: "600",
                                          background: analysisBanner.bg, color: analysisBanner.color,
                                          border: `1px solid ${analysisBanner.border}`
                                        }}>
                                          {analysisBanner.text}
                                        </div>
                                        {(analysis.results || []).map((r, ri) => (
                                          <div key={ri} style={{
                                            marginBottom: "8px", padding: "8px 10px", borderRadius: "4px",
                                            border: `1px solid ${r.status === "ok" ? "#c8e6c9" : r.status === "issue" ? "#ffccbc" : r.status === "awaiting_action" ? "#bfdbfe" : "#e0e0e0"}`,
                                            background: "#ffffff",
                                          }}>
                                            {(r.jobName || r.projectCode || r.contractor) && (
                                              <div style={{ fontSize: "12px", fontWeight: "600", color: "#333", marginBottom: "4px" }}>
                                                {r.clientName && <span style={{ fontWeight: "400", color: "#666" }}>{r.clientName} - </span>}
                                                {r.contractor && !r.jobName && <span style={{ fontWeight: "600", color: "#333" }}>{r.contractor}</span>}
                                                {r.jobName || r.projectCode}
                                                {r.projectCode && r.jobName && <TruncatedCode code={r.projectCode} />}
                                                {r.periodLabel && <span style={{ fontWeight: "400", color: "#666", marginLeft: "6px" }}> - {r.periodLabel}</span>}
                                              </div>
                                            )}
                                            {r.message && (!r.checks || r.checks.length === 0) && (
                                              <div style={{ fontSize: "12px", color: "#666" }}>{r.message}</div>
                                            )}
                                            {(r.checks || []).map((chk, ci) => (
                                              <div key={ci} style={{ fontSize: "12px", color: chk.awaiting ? "#1e40af" : chk.ok ? "#2e7d32" : "#c62828", marginTop: "2px" }}>
                                                {(() => {
                                                  const parts = [];
                                                  const re = /\(([^)]{17,})\)/g;
                                                  let last = 0, m;
                                                  const msg = chk.message || "";
                                                  while ((m = re.exec(msg)) !== null) {
                                                    if (m.index > last) parts.push(msg.slice(last, m.index));
                                                    parts.push(<TruncatedCode key={m.index} code={m[1]} />);
                                                    last = m.index + m[0].length;
                                                  }
                                                  if (last < msg.length) parts.push(msg.slice(last));
                                                  return parts.length > 1 ? parts : msg;
                                                })()}
                                              </div>
                                            ))}
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                    {analysis && !analysis.success && (
                                      <div style={{ fontSize: "12px", color: "#c62828", marginTop: "4px" }}>Error: {analysis.error}</div>
                                    )}

                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginTop: "6px" }}>
                                      <div style={{ fontSize: "11px", color: "#888" }}>
                                        {na.firstSeen ? `First seen: ${formatSeenTimestamp(na.firstSeen)}` : ""}
                                        {na.firstSeen && na.lastSeen ? " · " : ""}
                                        {na.lastSeen ? `Last seen: ${formatSeenTimestamp(na.lastSeen)}` : ""}
                                      </div>
                                      <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                                        {(() => {
                                          const jobTarget = getAlertJobTarget(analysis ? { ...na, analysisResult: analysis } : na, true, clientInfo);
                                          if (!jobTarget) return null;
                                          return (
                                            <button
                                              className="triage-btn"
                                              onClick={() => handleViewJobOrExpense(jobTarget)}
                                              style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "4px 12px", color: "#0284c7", borderColor: "#bae6fd" }}
                                              title={jobTarget.isOutgoings ? "View Outgoings expense details" : "View and edit job details in pop-up"}
                                            >
                                              {jobTarget.isOutgoings ? "View expense" : "View job"}
                                            </button>
                                          );
                                        })()}
                                        {isRichFlag && !analysis && !isLoading && (
                                          <button className="triage-btn"
                                            onClick={() => analyzeNoActionFlag(na)}
                                            style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "4px 12px" }}
                                          >
                                            🔍 Analyse
                                          </button>
                                        )}
                                        {isRichFlag && isLoading && (
                                          <span style={{ fontSize: "12px", color: "#888", padding: "4px 12px", display: "inline-flex", alignItems: "center", gap: "6px" }}><Spinner size={12} />Analysing…</span>
                                        )}
                                        {isRichFlag && analysis && !isLoading && (
                                          <button className="triage-btn"
                                            onClick={() => analyzeNoActionFlag(na)}
                                            style={{ ...styles.buttonSecondary, fontSize: "11px", padding: "4px 8px" }}
                                          >
                                            ↻ Re-run
                                          </button>
                                        )}
                                        <AlertSnoozeMenu
                                          alert={na}
                                          isProactive={false}
                                          isInfo={true}
                                          sessionId={sessionId}
                                          isReadOnly={Boolean(currentUser?.isReadOnly)}
                                          refreshTaskCount={refreshTaskCount}
                                          exitState={exitState}
                                          onSnoozed={(_a, data, preset) => handleInfoAlertSnoozed(na, data, preset)}
                                          onCustomTask={() => handleOpenSnoozeModal(na, false, true)}
                                          buttonStyle={{ fontSize: "12px", padding: "4px 12px" }}
                                        />
                                        {renderNotesPreviewAndButton(na, false, true, false)}
                                        <button className="triage-btn no-click-spinner"
                                          onClick={() => handleMarkNoActionResolved(na)}
                                          disabled={isExiting}
                                          style={{
                                            ...styles.buttonSecondary,
                                            fontSize: "12px",
                                            padding: "4px 12px",
                                            ...(exitState?.kind === "acknowledged" ? { color: "#16a34a", borderColor: "#86efac", background: "#f0fdf4" } : {})
                                          }}
                                        >
                                          {exitState?.kind === "acknowledged" ? "✓ Acknowledged" : "✓ Acknowledge"}
                                        </button>
                                      </div>
                                    </div>
                                  </div>
                                )}
                              </AnimatedAlertExitWrapper>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Sticky bulk action bar for Info */}
                {infoBulkMode && infoBulkSelected.size > 0 && (
                  <div style={{
                    position: "sticky", bottom: 0, background: "#fff", borderTop: "2px solid #7c3aed",
                    padding: "12px", display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap",
                    boxShadow: "0 -2px 8px rgba(0,0,0,0.08)", zIndex: 10, marginTop: "12px"
                  }}>
                    <ToastBottomOffsetReserve offsetKey="alert-bulk-info" heightPx={66} />
                    <span style={{ fontSize: "13px", color: "#5b21b6", fontWeight: "600", flex: 1 }}>
                      {infoBulkSelected.size} alert{infoBulkSelected.size !== 1 ? "s" : ""} selected
                    </span>
                    <button className="triage-btn" onClick={bulkResolveInfo} disabled={infoBulkSubmitting}
                      style={{
                        background: "#f5f3ff", color: "#7c3aed", border: "1px solid #c4b5fd", borderRadius: "6px",
                        padding: "6px 12px", fontWeight: "600", fontSize: "12px", cursor: "pointer",
                        opacity: infoBulkSubmitting ? 0.5 : 1
                      }}>
                      {infoBulkSubmitting ? <><Spinner />Acknowledging...</> : `✓ Acknowledge (${infoBulkSelected.size})`}
                    </button>
                    <button className="triage-btn" onClick={() => setShowInfoBulkTaskModal(true)} disabled={infoBulkSubmitting}
                      style={{
                        background: "#d97706", color: "white", border: "none", borderRadius: "6px",
                        padding: "6px 12px", fontWeight: "600", fontSize: "12px", cursor: "pointer",
                        opacity: infoBulkSubmitting ? 0.5 : 1
                      }}>
                      Snooze...
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Info bulk snooze modal */}
            {showInfoBulkTaskModal && (
              <div style={styles.modalOverlay} onClick={e => { if (e.target === e.currentTarget && !infoBulkSubmitting) setShowInfoBulkTaskModal(false); }}>
                <div style={styles.modalCard}>
                  <h3 style={styles.modalTitle}>Snooze {infoBulkSelected.size} alert{infoBulkSelected.size !== 1 ? "s" : ""}</h3>
                  <p style={styles.modalSubtitle}>Snoozed alerts move to the Snoozed tab and are shared with everyone assigned to this client. They will return automatically when the snooze date arrives.</p>
                  <textarea value={infoBulkTaskNote} onChange={e => setInfoBulkTaskNote(e.target.value)}
                    placeholder="Optional note for these alerts..." style={styles.modalTextarea} autoFocus />
                  <div style={{ marginTop: "12px", borderTop: "1px solid #eee", paddingTop: "12px" }}>
                    <div style={{ fontSize: "13px", fontWeight: "600", color: "#444", marginBottom: "8px" }}>Snooze until</div>
                    <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                      <DateInput outputFormat="iso" value={infoBulkTaskSnoozeDate}
                        min={new Date().toISOString().split("T")[0]}
                        onChange={e => setInfoBulkTaskSnoozeDate(e.target.value)}
                        style={{ width: "auto", fontSize: "13px", padding: "6px 8px", border: "1px solid #ddd", borderRadius: "4px" }} />
                      {infoBulkTaskSnoozeDate && (
                        <input type="time" value={infoBulkTaskSnoozeTime}
                          onChange={e => setInfoBulkTaskSnoozeTime(e.target.value)}
                          style={{ fontSize: "13px", padding: "6px 8px", border: "1px solid #ddd", borderRadius: "4px", width: "100px" }} />
                      )}
                    </div>
                    {infoBulkTaskSnoozeDate && (
                      <div style={{ fontSize: "12px", color: "#d97706", marginTop: "6px" }}>
                        Alerts will be snoozed until {new Date(`${infoBulkTaskSnoozeDate}T${infoBulkTaskSnoozeTime}:00`).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}.
                      </div>
                    )}
                  </div>
                  <div style={styles.modalButtons}>
                    <button className="triage-btn" disabled={infoBulkSubmitting} onClick={() => setShowInfoBulkTaskModal(false)} style={styles.buttonSecondary}>Cancel</button>
                    <button className="triage-btn" onClick={infoBulkCreateTasks} disabled={infoBulkSubmitting || !infoBulkTaskSnoozeDate}
                      style={{
                        background: "#d97706", color: "white", border: "none",
                        borderRadius: "6px", padding: "9px 18px", fontWeight: "600", fontSize: "13px",
                        cursor: infoBulkSubmitting || !infoBulkTaskSnoozeDate ? "not-allowed" : "pointer", opacity: infoBulkSubmitting || !infoBulkTaskSnoozeDate ? 0.5 : 1
                      }}>
                      {infoBulkSubmitting ? <><Spinner />Snoozing...</> : `Snooze ${infoBulkSelected.size} alert${infoBulkSelected.size !== 1 ? "s" : ""}`}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {clientProactiveAlertsList.length > 0 && (
              <div style={{ marginBottom: "24px" }}>
                {proactiveBulkMode && clientProactiveAlertsList.length > 0 && (() => {
                  const allKeys = clientProactiveAlertsList.map(a => getProactiveAlertBulkKey(a)).filter(Boolean);
                  const allSelected = allKeys.length > 0 && allKeys.every(k => proactiveBulkSelected.has(k));
                  return (
                    <div style={{ marginBottom: "16px" }}>
                      <button className="triage-btn" onClick={() => {
                        setProactiveBulkSelected(allSelected ? new Set() : new Set(allKeys));
                      }} style={{ ...styles.buttonSecondary, fontSize: "11px", padding: "4px 10px" }}>
                        {allSelected ? "Deselect all" : "Select all"}
                      </button>
                    </div>
                  );
                })()}

                <div>
                  {Object.keys(filteredGroupedProactiveAlerts).map(type => {
                    const groupAlerts = filteredGroupedProactiveAlerts[type];
                    const groupKeys = groupAlerts.map(a => getProactiveAlertBulkKey(a)).filter(Boolean);
                    const allGroupSelected = groupKeys.length > 0 && groupKeys.every(k => proactiveBulkSelected.has(k));
                    return (
                      <div key={type} style={{ marginBottom: "20px" }}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", margin: "0 0 10px 0" }}>
                          <h3 style={{ fontSize: "14px", fontWeight: "bold", color: "#1976d2", margin: 0, display: "flex", alignItems: "center" }}>
                            <span>{PROACTIVE_TYPE_LABELS[type] || type || "Proactive Alert"}</span>
                            {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(type) && <AdminBadge show={clientHasManager} />}
                          </h3>
                          {proactiveBulkMode && groupKeys.length > 0 && (
                            <button
                              type="button"
                              className="triage-btn"
                              onClick={() => {
                                setProactiveBulkSelected(prev => {
                                  const next = new Set(prev);
                                  if (allGroupSelected) {
                                    groupKeys.forEach(k => next.delete(k));
                                  } else {
                                    groupKeys.forEach(k => next.add(k));
                                  }
                                  return next;
                                });
                              }}
                              style={{ ...styles.buttonSecondary, fontSize: "11px", padding: "3px 10px", whiteSpace: "nowrap" }}
                            >
                              {allGroupSelected ? "Deselect group" : "Select group"}
                            </button>
                          )}
                        </div>
                        <div style={{ display: "flex", flexDirection: "column", gap: 0, marginBottom: "-12px" }}>
                          {groupAlerts.map((alert, idx) => {
                            const m = alert.metadata || {};
                            const cardKey = getProactiveAlertIdentityKey(alert, idx);
                            const exitState = getAlertExitState(exitingAlerts, alert, cardKey);
                            const isExiting = Boolean(exitState);
                            const isPulseUpdated = collectAlertExitKeys(alert).some(k => updatedPulseKeys.has(k));
                            const bulkKey = getProactiveAlertBulkKey(alert);
                            const isBulkSelected = Boolean(bulkKey) && proactiveBulkSelected.has(bulkKey);
                            return (
                              <AnimatedAlertExitWrapper key={cardKey} exitState={exitState} gapPx={12} pulseHighlight={isPulseUpdated}>
                                {({ badge, cardExitStyle, cardClassName }) => (
                                  <div className={`pma-alert-card ${cardClassName}`} style={{ border: `1px solid ${proactiveBulkMode && isBulkSelected ? "#7c3aed" : "#cbd5e1"}`, borderRadius: "8px", padding: "14px 16px", backgroundColor: proactiveBulkMode && isBulkSelected ? "#ede9fe" : "#ffffff", boxSizing: "border-box", width: "100%", display: "flex", flexDirection: "column", gap: "4px", transition: "background-color 200ms ease, border-color 200ms ease", ...cardExitStyle }}>
                                    {badge}
                                    {proactiveBulkMode && (
                                      <label style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px", cursor: "pointer", fontSize: "12px", fontWeight: "600", color: "#5b21b6" }}>
                                        <input type="checkbox" checked={isBulkSelected} onChange={() => {
                                          setProactiveBulkSelected(prev => {
                                            const next = new Set(prev);
                                            if (isBulkSelected) next.delete(bulkKey); else if (bulkKey) next.add(bulkKey);
                                            return next;
                                          });
                                        }} style={{ accentColor: "#7c3aed", cursor: "pointer" }} />
                                        Select for bulk action
                                      </label>
                                    )}
                                    <div className="pma-alert-card-title" style={{ fontWeight: "600", fontSize: "13.5px", color: "#0f172a", marginBottom: "2px", display: "flex", alignItems: "center" }}>
                                      <span>{getProactiveCardTitle(alert, isAdmin)}</span>
                                      {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(alert.alertType) && <AdminBadge show={clientHasManager} />}
                                    </div>
                                    {alert.alertType === "retainer_invoice" && (() => {
                                      const confirmedRow = m.confirmedRow || alert.confirmedRow;
                                      const jobName = m.jobName || alert.jobName;
                                      const endClientName = m.endClientName || alert.endClientName;
                                      const revenue = m.revenue || alert.revenue;
                                      const startDate = m.startDate || alert.startDate;
                                      const endDate = m.endDate || alert.endDate;
                                      const frequencyDays = m.frequencyDays || alert.frequencyDays;
                                      const lastInvoiceDate = m.lastInvoiceDate || alert.lastInvoiceDate;
                                      const expectedByDate = m.expectedByDate || alert.expectedByDate;
                                      const possibleMatchInvoiceNo = m.possibleMatchInvoiceNo || alert.possibleMatchInvoiceNo;
                                      const possibleMatchAmount = m.possibleMatchAmount || alert.possibleMatchAmount;
                                      const possibleMatchSentDate = m.possibleMatchSentDate || alert.possibleMatchSentDate;
                                      const possibleMatchConfidence = m.possibleMatchConfidence || alert.possibleMatchConfidence;
                                      const possibleMatchConfirmedRow = m.possibleMatchConfirmedRow || alert.possibleMatchConfirmedRow;
                                      const possibleMatchStatus = m.possibleMatchStatus || alert.possibleMatchStatus;
                                      const effectiveMatchCase = m.possibleMatchCase || alert.possibleMatchCase || (
                                        possibleMatchInvoiceNo
                                          ? ((possibleMatchAmount && revenue && Math.abs(parseFloat(possibleMatchAmount || 0) - parseFloat(revenue || 0)) > 0.01) ? "changed" : (possibleMatchStatus && !["sent", "paid"].includes(String(possibleMatchStatus).toLowerCase()) ? "draft" : "matches"))
                                          : ""
                                      );
                                      return (
                                        <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          {endClientName && <div><strong>End client:</strong> {endClientName}</div>}
                                          {jobName && <div><strong>Job:</strong> {jobName}</div>}
                                          {revenue && <div><strong>Monthly revenue:</strong> {revenue}</div>}
                                          {startDate && <div><strong>Contract period:</strong> {startDate} → {formatJobEndDateDisplay(endDate, endDate)}</div>}
                                          {frequencyDays && <div><strong>Invoice frequency:</strong> {freqLabel(frequencyDays)} (every ~{frequencyDays} days)</div>}
                                          {lastInvoiceDate && <div><strong>Last invoice sent:</strong> {lastInvoiceDate}</div>}
                                          {expectedByDate && <div><strong>Next expected by:</strong> {expectedByDate}</div>}
                                          {possibleMatchInvoiceNo && (
                                            <div style={{ marginTop: "6px", paddingTop: "6px", borderTop: "1px solid #e2e8f0" }}>
                                              {effectiveMatchCase === "changed" && (
                                                <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "11px", fontWeight: "600", marginBottom: "4px", background: "#fef2f2", color: "#991b1b", border: "1px solid #fecaca" }}>
                                                  Possible retainer change - {possibleMatchConfidence === "high" ? "high" : "medium"} confidence
                                                </div>
                                              )}
                                              {effectiveMatchCase === "draft" && (
                                                <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "11px", fontWeight: "600", marginBottom: "4px", background: "#f0f9ff", color: "#0369a1", border: "1px solid #bae6fd" }}>
                                                  Draft invoice found nearby
                                                </div>
                                              )}
                                              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                                <span><strong>{effectiveMatchCase === "draft" ? "DRAFT invoice found:" : "Invoice found:"}</strong> #{possibleMatchInvoiceNo} for £{parseFloat(possibleMatchAmount || 0).toFixed(2)}, sent {possibleMatchSentDate}</span>
                                                <button
                                                  type="button"
                                                  onClick={() => openInvoiceDetailsFromAlert(alert, possibleMatchInvoiceNo, {
                                                    client: endClientName,
                                                    jobName,
                                                    amount: parseFloat(possibleMatchAmount || 0) || 0,
                                                    sentDate: possibleMatchSentDate || "",
                                                    status: effectiveMatchCase === "draft" ? "Draft" : "",
                                                  })}
                                                  style={{
                                                    padding: "1px 7px",
                                                    borderRadius: "5px",
                                                    border: "1px solid #cbd5e1",
                                                    background: "#ffffff",
                                                    color: "#475569",
                                                    fontSize: "10.5px",
                                                    fontWeight: "600",
                                                    cursor: "pointer",
                                                    whiteSpace: "nowrap",
                                                  }}
                                                >
                                                  View details
                                                </button>
                                              </div>
                                              <div>{possibleMatchConfirmedRow ? <>Already attached to a confirmed job in Pulse</> : <>Not yet attached to any confirmed job in Pulse</>}</div>
                                              {effectiveMatchCase === "changed" && <div style={{ marginTop: "4px" }}>This may mean the retainer value has changed.</div>}
                                              {effectiveMatchCase === "matches" && <div style={{ marginTop: "4px" }}>Matches the expected retainer amount.</div>}
                                              {effectiveMatchCase === "draft" && <div style={{ marginTop: "4px" }}>It likely just needs sending.</div>}
                                            </div>
                                          )}
                                          <ProactiveFinancialImpactNote alert={alert} />
                                          {(confirmedRow || jobName) && (
                                            <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0", display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                                              {possibleMatchInvoiceNo ? (
                                                <>
                                                  <button className="triage-btn" onClick={() => {
                                                    const clientInfo = getClientInfoForAlert(alert);
                                                    const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert.pulseClientId || alert.clientId || "";
                                                    const targetClientName = alert.clientName || selectedClient?.clientName || "";
                                                    setRetainerAlertResolution({
                                                      resolutionType: "changeAmount",
                                                      alertMeta: {
                                                        ...alert,
                                                        ...m,
                                                        confirmedRow,
                                                        jobName,
                                                        endClientName,
                                                        lastInvoiceDate,
                                                        possibleMatchSentDate,
                                                        possibleMatchAmount,
                                                        possibleMatchInvoiceNo,
                                                        possibleMatchConfirmedRow,
                                                        clientName: targetClientName
                                                      },
                                                      alertKey: alert.alertKey,
                                                      ...(targetClientId ? { clientId: targetClientId } : {})
                                                    });
                                                  }} style={{ padding: "6px 12px", background: "#7c3aed", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "12px", fontWeight: "600" }}>Change retainer amount</button>
                                                  <button className="triage-btn" onClick={() => {
                                                    const clientInfo = getClientInfoForAlert(alert);
                                                    const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert.pulseClientId || alert.clientId || "";
                                                    const targetClientName = alert.clientName || selectedClient?.clientName || "";
                                                    setRetainerSplitInvoice({
                                                      alertMeta: {
                                                        ...alert,
                                                        ...m,
                                                        confirmedRow,
                                                        jobName,
                                                        endClientName,
                                                        lastInvoiceDate,
                                                        possibleMatchSentDate,
                                                        possibleMatchAmount,
                                                        possibleMatchInvoiceNo,
                                                        possibleMatchConfirmedRow,
                                                        clientName: targetClientName
                                                      },
                                                      alertKey: alert.alertKey,
                                                      ...(targetClientId ? { clientId: targetClientId } : {})
                                                    });
                                                  }} style={{ padding: "6px 12px", background: "#0891b2", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "12px", fontWeight: "600" }}>Split invoice</button>
                                                </>
                                              ) : (
                                                <button className="triage-btn" onClick={() => {
                                                  const clientInfo = getClientInfoForAlert(alert);
                                                  const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert.pulseClientId || alert.clientId || "";
                                                  const targetClientName = alert.clientName || selectedClient?.clientName || "";
                                                  setRetainerAlertResolution({
                                                    resolutionType: "end",
                                                    alertMeta: {
                                                      ...alert,
                                                      ...m,
                                                      confirmedRow,
                                                      jobName,
                                                      endClientName,
                                                      lastInvoiceDate,
                                                      clientName: targetClientName
                                                    },
                                                    alertKey: alert.alertKey,
                                                    ...(targetClientId ? { clientId: targetClientId } : {})
                                                  });
                                                }} style={{ padding: "6px 12px", background: "#dc2626", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "12px", fontWeight: "600" }}>End retainer</button>
                                              )}
                                              <button
                                                className="triage-btn"
                                                onClick={() => {
                                                  const clientInfo = getClientInfoForAlert(alert);
                                                  const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert.pulseClientId || alert.clientId || "";
                                                  const targetClientName = alert.clientName || selectedClient?.clientName || "";
                                                  setRetainerChangeSendDates({
                                                    alert,
                                                    alertMeta: {
                                                      ...alert,
                                                      ...m,
                                                      confirmedRow,
                                                      jobName,
                                                      endClientName,
                                                      clientName: targetClientName
                                                    },
                                                    clientName: targetClientName,
                                                    endClientName,
                                                    jobName,
                                                    confirmedRow,
                                                    ...(targetClientId ? { clientId: targetClientId } : {})
                                                  });
                                                }}
                                                style={{ padding: "6px 12px", background: "#0284c7", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "12px", fontWeight: "600" }}
                                              >
                                                Change send dates
                                              </button>
                                              {(() => {
                                                const cName = alert.clientName || selectedClient?.clientName;
                                                const clientInfo = getClientInfoForAlert(alert, cName);
                                                const jobTarget = getAlertJobTarget(alert, false, clientInfo);
                                                if (!jobTarget) return null;
                                                return (
                                                  <button
                                                    className="triage-btn"
                                                    onClick={() => handleViewJobOrExpense(jobTarget)}
                                                    style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "5px 12px", color: "#0284c7", borderColor: "#bae6fd", display: "inline-flex", alignItems: "center", gap: "4px" }}
                                                    title="View and edit job details in pop-up"
                                                  >
                                                    🔍 View job
                                                  </button>
                                                );
                                              })()}
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "uninvoiced_new_job" && (
                                      <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                        {m.endClientName && <div><strong>End client:</strong> {m.endClientName}</div>}
                                        {m.jobName && <div><strong>Job:</strong> {m.jobName}{m.projectCode ? ` [${m.projectCode}]` : ""}</div>}
                                        {(m.jobType || alert.jobType || m.isRetainer !== undefined) && (
                                          <div><strong>Job type:</strong> {m.jobType || alert.jobType || (String(m.isRetainer).toLowerCase() === "true" || String(m.isRetainer).toLowerCase() === "yes" ? "Retainer" : "Project")}</div>
                                        )}
                                        {m.startDate && <div><strong>Job started:</strong> {m.startDate}</div>}
                                        {(() => {
                                          const displayEndDate = m.endDate || alert.endDate || alert.detail?.match(/ends\s+([0-9a-zA-Z-]+)/i)?.[1];
                                          return displayEndDate ? <div><strong>Job end date:</strong> {formatJobEndDateDisplay(displayEndDate, displayEndDate)}</div> : null;
                                        })()}
                                        {(() => {
                                          const feeRevNum = parseFloat(m.feeRevenue ?? alert.feeRevenue ?? 0);
                                          const rechExpNum = parseFloat(m.rechargedExpenses ?? alert.rechargedExpenses ?? 0);
                                          const revTotalStr = m.billableBudget || m.revenue || alert.revenue;
                                          if (!revTotalStr) return null;
                                          if (rechExpNum > 0) {
                                            return (
                                              <div>
                                                <strong>Billable budget:</strong> £{parseFloat(revTotalStr).toFixed(2)}{" "}
                                                <span style={{ color: "#64748b" }}>(£{feeRevNum.toFixed(2)} fee + £{rechExpNum.toFixed(2)} recharged expenses)</span>
                                              </div>
                                            );
                                          }
                                          return <div><strong>Revenue:</strong> £{parseFloat(revTotalStr).toFixed(2)}</div>;
                                        })()}
                                        <div style={{ marginTop: "4px", color: "#c62828" }}>Over a month elapsed with zero real invoices sent.</div>
                                        <ProactiveFinancialImpactNote alert={alert} />
                                        {(() => {
                                          const cName = alert.clientName || selectedClient?.clientName || "";
                                          const cInfo = getClientInfoForAlert(alert, cName);
                                          const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                          return (
                                            <ProactiveJobQuickActions
                                              alert={alert}
                                              clientName={cName}
                                              clientId={tClientId}
                                              sessionId={sessionId}
                                              isAdmin={isAdmin}
                                              user={currentUser}
                                              onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                              onUpdated={(a, data) => applyQuickAdjustProactivePatch(a, data)}
                                            />
                                          );
                                        })()}
                                      </div>
                                    )}

                                    {alert.alertType === "uninvoiced_revenue" && (
                                      <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                        {m.endClientName && <div><strong>End client:</strong> {m.endClientName}</div>}
                                        {m.jobName && <div><strong>Job:</strong> {m.jobName}{m.projectCode ? ` [${m.projectCode}]` : ""}</div>}
                                        <div><strong>Job type:</strong> {resolveProactiveJobTypeLabel(alert)}</div>
                                        {(m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod) && (m.periodLabel || alert.periodLabel) && (
                                          <div><strong>Billing period:</strong> {m.periodLabel || alert.periodLabel}</div>
                                        )}
                                        {m.endDate && <div><strong>{(m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod) ? "Period ended:" : "Job ended:"}</strong> {formatJobEndDateDisplay(m.endDate, m.endDate)}</div>}
                                        {(() => {
                                          const feeRevNum = parseFloat(m.feeRevenue ?? alert.feeRevenue ?? 0);
                                          const rechExpNum = parseFloat(m.rechargedExpenses ?? alert.rechargedExpenses ?? 0);
                                          const feeInvNum = parseFloat(m.feeInvoiced ?? alert.feeInvoiced ?? 0);
                                          const rechInvNum = parseFloat(m.rechargedInvoiced ?? alert.rechargedInvoiced ?? 0);
                                          const revTotalStr = m.billableBudget || m.revenue || alert.revenue;
                                          const invTotalStr = m.totalInvoiced || alert.totalInvoiced;
                                          const uninvNum = parseFloat(m.uninvoicedAmount || alert.uninvoicedAmount || 0);
                                          const hasRechRows = rechExpNum > 0 || rechInvNum > 0;
                                          const compRows = [
                                            ...(hasRechRows ? [
                                              { label: "Fee revenue", budget: feeRevNum, actuals: feeInvNum, diff: Math.max(0, feeRevNum - feeInvNum) },
                                              { label: "Recharged expenses", budget: rechExpNum, actuals: rechInvNum, diff: Math.max(0, rechExpNum - rechInvNum) },
                                            ] : []),
                                            { label: "Total billable", budget: parseFloat(revTotalStr || 0), actuals: parseFloat(invTotalStr || 0), diff: uninvNum, isTotal: true },
                                          ];
                                          return (
                                            <ProactiveFinancialComparisonTable
                                              alertType="uninvoiced_revenue"
                                              actualsHeader="Invoiced (real)"
                                              diffHeader="Uninvoiced"
                                              rows={compRows}
                                            />
                                          );
                                        })()}
                                        {m.uninvoicedAmount && <div style={{ marginTop: "4px", fontWeight: "600", color: "#c62828" }}>£{parseFloat(m.uninvoicedAmount).toFixed(2)} uninvoiced (placeholders and drafts excluded)</div>}
                                        {m.draftCount && parseInt(m.draftCount) > 0 && <div style={{ marginTop: "4px", color: "#d97706" }}>{m.draftCount} invoice{parseInt(m.draftCount) > 1 ? "s" : ""} totalling £{parseFloat(m.draftTotal || 0).toFixed(2)} {parseInt(m.draftCount) > 1 ? "have" : "has"} a reference but {parseInt(m.draftCount) > 1 ? "are" : "is"} still <strong>Draft</strong> (not yet sent) - not counted as invoiced above.</div>}
                                        <ProactiveFinancialImpactNote alert={alert} />
                                        {(() => {
                                          const cName = alert.clientName || selectedClient?.clientName || "";
                                          const cInfo = getClientInfoForAlert(alert, cName);
                                          const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                          return (
                                            <UninvoicedRevenueQuickActions
                                              alert={alert}
                                              clientName={cName}
                                              clientId={tClientId}
                                              sessionId={sessionId}
                                              isAdmin={isAdmin}
                                              user={currentUser}
                                              onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                              onUpdated={(_, data) => {
                                                setProactiveAlerts(prev => prev.map(a => {
                                                  if ((alert.alertKey && a.alertKey === alert.alertKey) || (alert.rowIndex != null && a.rowIndex === alert.rowIndex)) {
                                                    const nextMeta = {
                                                      ...(a.metadata || {}),
                                                      feeRevenue: String(data.feeRevenue),
                                                      rechargedExpenses: String(data.rechargedExpenses),
                                                      billableBudget: String(data.billableBudget),
                                                      revenue: String(data.billableBudget),
                                                      uninvoicedAmount: String(Number(data.uninvoicedAmount || 0).toFixed(2)),
                                                      uninvoicedFee: String(Number(data.uninvoicedFee || 0).toFixed(2)),
                                                      uninvoicedRecharged: String(Number(data.uninvoicedRecharged || 0).toFixed(2)),
                                                    };
                                                    return {
                                                      ...a,
                                                      feeRevenue: nextMeta.feeRevenue,
                                                      rechargedExpenses: nextMeta.rechargedExpenses,
                                                      billableBudget: nextMeta.billableBudget,
                                                      revenue: nextMeta.revenue,
                                                      uninvoicedAmount: nextMeta.uninvoicedAmount,
                                                      uninvoicedFee: nextMeta.uninvoicedFee,
                                                      uninvoicedRecharged: nextMeta.uninvoicedRecharged,
                                                      metadata: nextMeta,
                                                    };
                                                  }
                                                  return a;
                                                }));
                                              }}
                                            />
                                          );
                                        })()}
                                      </div>
                                    )}

                                    {alert.alertType === "unreceived_expenses" && (() => {
                                      const parsed = (!m.directCosts && !alert.directCosts) ? parseUnreceivedExpensesDetail(alert.detail) : {};
                                      const clientName = m.endClientName || m.jobClient || alert.endClientName || alert.jobClient || parsed.endClientName;
                                      const jName = m.jobName || alert.jobName || parsed.jobName;
                                      const pCode = m.projectCode || alert.projectCode || parsed.projectCode;
                                      const confRow = m.confirmedRow || alert.confirmedRow || parsed.confirmedRow;
                                      const eDate = m.endDate || alert.endDate || parsed.endDate;
                                      const dCosts = m.directCosts || alert.directCosts || parsed.directCosts;
                                      const unrecAmt = m.unreceivedAmount || alert.unreceivedAmount || parsed.unreceivedAmount;
                                      const pCount = parseInt(m.placeholderCount || alert.placeholderCount || parsed.placeholderCount || "0", 10);
                                      const pTotal = parseFloat(m.placeholderTotal || alert.placeholderTotal || parsed.placeholderTotal || "0");

                                      return (
                                        <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          {clientName && <div><strong>End client:</strong> {clientName}</div>}
                                          {jName && <div><strong>Job:</strong> {jName}{pCode ? ` [${pCode}]` : ""}</div>}
                                          <div><strong>Job type:</strong> {resolveProactiveJobTypeLabel(alert)}</div>
                                          {(m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod) && (m.periodLabel || alert.periodLabel) && (
                                            <div><strong>Billing period:</strong> {m.periodLabel || alert.periodLabel}</div>
                                          )}
                                          {eDate && <div><strong>{(m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod) ? "Period ended:" : "Job ended:"}</strong> {formatJobEndDateDisplay(eDate, eDate)}</div>}
                                          {(() => {
                                            const budgetNum = parseFloat(dCosts || 0);
                                            const unrecNum = parseFloat(unrecAmt || 0);
                                            const receivedNum = Math.max(0, Math.round((budgetNum - unrecNum) * 100) / 100);
                                            return (
                                              <ProactiveFinancialComparisonTable
                                                alertType="unreceived_expenses"
                                                actualsHeader="Received (real)"
                                                diffHeader="Unreceived"
                                                rows={[{ label: "Direct costs", budget: budgetNum, actuals: receivedNum, diff: unrecNum, isTotal: true }]}
                                              />
                                            );
                                          })()}
                                          {unrecAmt && <div style={{ marginTop: "4px", fontWeight: "600", color: "#c62828" }}>£{parseFloat(unrecAmt).toFixed(2)} unreceived (placeholders and estimates excluded)</div>}
                                          {pCount > 0 && (
                                            <div style={{ marginTop: "4px", color: "#d97706" }}>
                                              {pCount} expense{pCount > 1 ? "s" : ""} totalling £{pTotal.toFixed(2)} {pCount > 1 ? "are placeholders - not counted as received above." : "is a placeholder - not counted as received above."}
                                            </div>
                                          )}
                                          <ProactiveFinancialImpactNote alert={alert} />
                                          {(() => {
                                            const cName = alert.clientName || selectedClient?.clientName || "";
                                            const cInfo = getClientInfoForAlert(alert, cName);
                                            const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                            return (
                                              <ProactiveJobQuickActions
                                                alert={alert}
                                                clientName={cName}
                                                clientId={tClientId}
                                                sessionId={sessionId}
                                                isAdmin={isAdmin}
                                                user={currentUser}
                                                onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                                onUpdated={(a, data) => applyQuickAdjustProactivePatch(a, data)}
                                              />
                                            );
                                          })()}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "stale_unrecon_gap" && (() => {
                                      const contractor = m.contractor || alert.contractor;
                                      const cellCoord = m.cellCoord || alert.cellCoord;
                                      const month = m.month || alert.month;
                                      const amount = m.amount || alert.amount;
                                      const recDate = m.recDate || alert.recDate;
                                      const payDate = m.payDate || alert.payDate;
                                      const weeksAgo = m.weeksAgo || alert.weeksAgo;
                                      const daysOverdue = parseInt(m.daysOverdue || alert.daysOverdue || "0", 10);
                                      const appId = m.appId || alert.appId;
                                      const desc = m.description || alert.description;
                                      const overdueLabel = daysOverdue > 0 && daysOverdue < 14
                                        ? `${daysOverdue} days overdue`
                                        : weeksAgo ? `${weeksAgo} weeks ago - overdue` : "";

                                      return (
                                        <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          {contractor && <div><strong>Contractor:</strong> {contractor}</div>}
                                          <div><strong>Location:</strong> {isAdmin ? `Outgoings${month ? ` (${month})` : ""}` : `Contractors${month ? ` (${month})` : ""}`}</div>
                                          {isAdmin && appId && <div><strong>App ID:</strong> {appId}</div>}
                                          {amount && <div><strong>Amount:</strong> £{parseFloat(amount).toFixed(2)}</div>}
                                          {recDate && <div><strong>Received date:</strong> {recDate} {overdueLabel ? <span style={{ color: "#b45309", fontWeight: "600" }}>({overdueLabel})</span> : null}</div>}
                                          {payDate && <div><strong>Estimated pay date:</strong> {payDate}</div>}
                                          {desc && <div style={{ marginTop: "2px", color: "#78716c", fontStyle: "italic" }}>{desc}</div>}
                                          {(() => {
                                            const cName = alert.clientName || selectedClient?.clientName || "";
                                            const cInfo = getClientInfoForAlert(alert, cName);
                                            const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                            return (
                                              <OutgoingsGapQuickActions
                                                alert={alert}
                                                clientName={cName}
                                                clientId={tClientId}
                                                sessionId={sessionId}
                                                isAdmin={isAdmin}
                                                user={currentUser}
                                                onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                              />
                                            );
                                          })()}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "retroactive_outgoings_update" && (() => {
                                      const detailRaw = alert.detail || alert.detailsSnippet || m.details || "";
                                      const parsed = parseRetroactiveOutgoingsDetail(detailRaw, alert.heading || m.summary || "");
                                      const isExpanded = !!expandedAutoLogAlerts[alert.alertKey];
                                      const cInfoYe = getClientInfoForAlert(alert, alert.clientName || selectedClient?.clientName || "");
                                      const clientFyStart =
                                        cInfoYe?.fyStartDate ||
                                        cInfoYe?.fy_start_date ||
                                        selectedClient?.fyStartDate ||
                                        selectedClient?.fy_start_date ||
                                        m.fyStartDate ||
                                        "";
                                      const yeLink = classifyRetroactiveOutgoingsYeJournalLink({
                                        summary: alert.heading || alert.title || m.summary || "",
                                        details: detailRaw,
                                        fyStartDateRaw: clientFyStart,
                                        existingMetadata: m,
                                      });

                                      return (
                                        <div style={{ fontSize: "12px", color: "#555", marginTop: "2px", marginBottom: "4px", lineHeight: "1.4" }}>
                                          {yeLink.isYeJournalDriven && (
                                            <div style={{ marginBottom: "5px" }}>
                                              <span
                                                style={{
                                                  display: "inline-block",
                                                  fontSize: "11px",
                                                  fontWeight: 600,
                                                  padding: "2px 8px",
                                                  borderRadius: "999px",
                                                  background: yeLink.yeJournalOrigin === "actioned_ye_journal" ? "#DBEAFE" : "#FEF3C7",
                                                  color: yeLink.yeJournalOrigin === "actioned_ye_journal" ? "#1E40AF" : "#92400E",
                                                  border: yeLink.yeJournalOrigin === "actioned_ye_journal" ? "1px solid #93C5FD" : "1px solid #FCD34D",
                                                }}
                                              >
                                                {yeLink.yeJournalLabel}
                                              </span>
                                            </div>
                                          )}
                                          <div style={{ whiteSpace: "pre-line" }}>
                                            {parsed.basicLines.map(l => (l.match(/^\s*/)?.[0] || "") + sanitizeSpreadsheetTerms(l.trim())).join("\n")}
                                          </div>

                                          {parsed.hasMoreDetails && (
                                            <div style={{ marginTop: "6px" }}>
                                              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                                <button
                                                  type="button"
                                                  className="triage-btn"
                                                  onClick={() => setExpandedAutoLogAlerts(prev => ({ ...prev, [alert.alertKey]: !prev[alert.alertKey] }))}
                                                  style={{
                                                    fontSize: "11px",
                                                    padding: "2px 8px",
                                                    color: "#6366f1",
                                                    borderColor: "#c7d2fe",
                                                    background: "#f5f7ff",
                                                    cursor: "pointer",
                                                    borderRadius: "4px"
                                                  }}
                                                >
                                                  {isExpanded ? "Hide full log details ▴" : "View full log details ▾"}
                                                </button>
                                                <button
                                                  type="button"
                                                  className="triage-btn"
                                                  onClick={() => setAutoLogModalAlert(alert)}
                                                  style={{
                                                    fontSize: "11px",
                                                    padding: "2px 8px",
                                                    color: "#475569",
                                                    borderColor: "#cbd5e1",
                                                    background: "#f8fafc",
                                                    cursor: "pointer",
                                                    borderRadius: "4px"
                                                  }}
                                                >
                                                  Open in modal ↗
                                                </button>
                                              </div>

                                              {isExpanded && (
                                                <div style={{
                                                  fontFamily: "monospace",
                                                  fontSize: "11px",
                                                  color: "#334155",
                                                  backgroundColor: "#f8fafc",
                                                  border: "1px solid #e2e8f0",
                                                  borderRadius: "4px",
                                                  padding: "6px 8px",
                                                  marginTop: "6px",
                                                  whiteSpace: "pre-wrap",
                                                  wordBreak: "break-word",
                                                  maxHeight: "220px",
                                                  overflowY: "auto"
                                                }}>
                                                  {parsed.fullText.split(/\r?\n/).map(l => (l.match(/^\s*/)?.[0] || "") + sanitizeSpreadsheetTerms(l.trim())).join("\n")}
                                                </div>
                                              )}
                                            </div>
                                          )}
                                          {yeLink.isYeJournalDriven && (
                                            <div style={{ marginTop: "6px" }}>
                                              <button
                                                type="button"
                                                onClick={() => setYeJournalModalTarget({
                                                  clientId: alert.metadata?.clientId || selectedClient?.clientId || "",
                                                  clientName: alert.clientName || selectedClient?.clientName || "",
                                                  focusPeriodYm: yeLink.yeJournalPeriodYm || "",
                                                  alertKey: alert.alertKey || "",
                                                  rowIndex: alert.rowIndex ?? null,
                                                  openedFromAlert: true,
                                                })}
                                                style={{
                                                  padding: "5px 10px",
                                                  borderRadius: "6px",
                                                  border: "1px solid #023f98",
                                                  background: "#EFF6FF",
                                                  color: "#023f98",
                                                  fontSize: "12px",
                                                  fontWeight: 600,
                                                  cursor: "pointer",
                                                }}
                                              >
                                                Review year-end journal lines
                                              </button>
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "ye_journal_review" && (
                                      <div style={{ fontSize: "12px", color: "#475569", display: "flex", flexDirection: "column", gap: "8px", marginTop: "4px" }}>
                                        <div>{sanitizeSpreadsheetTerms(String(alert.detail || ""))}</div>
                                        <div>
                                          <button
                                            type="button"
                                            onClick={() => setYeJournalModalTarget({
                                              clientId: alert.metadata?.clientId || selectedClient?.clientId || "",
                                              clientName: alert.clientName || selectedClient?.clientName || "",
                                              focusPeriodYm: alert.metadata?.periodYm || "",
                                              alertKey: alert.alertKey || "",
                                              rowIndex: alert.rowIndex ?? null,
                                              openedFromAlert: true,
                                            })}
                                            style={{
                                              padding: "6px 12px",
                                              borderRadius: "6px",
                                              border: "none",
                                              background: "#023f98",
                                              color: "#FFFFFF",
                                              fontSize: "12px",
                                              fontWeight: 600,
                                              cursor: "pointer",
                                            }}
                                          >
                                            Review journal lines
                                          </button>
                                        </div>
                                      </div>
                                    )}

                                    {alert.alertType === "fixed_depreciation_actuals_detected" && (() => {
                                      const cName = alert.clientName || selectedClient?.clientName || "";
                                      const cInfo = getClientInfoForAlert(alert, cName);
                                      const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                      return (
                                        <FixedDepreciationActualsAlertCard
                                          alert={alert}
                                          user={currentUser}
                                          clientId={tClientId}
                                          clientName={cName}
                                          onOpenDepreciationSettings={() => setYeJournalModalTarget({
                                            clientId: tClientId,
                                            clientName: cName,
                                            initialTab: "depreciation",
                                            alertKey: alert.alertKey || "",
                                            rowIndex: alert.rowIndex ?? null,
                                            openedFromAlert: true,
                                          })}
                                          onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                        />
                                      );
                                    })()}

                                    {alert.alertType === "unmapped_pl_category" && (() => {
                                      const catName = alert.metadata?.categoryName || alert.metadata?.cleanName || alert.heading;
                                      const cleanCatName = String(catName || "")
                                        .replace(/^["“]+|["”]+$/g, "")
                                        .replace(/^unmapped\s+p&l\s+(?:category|account):\s*["“]?/i, "")
                                        .replace(/^["“]+|["”]+$/g, "")
                                        .replace(/^\d+\s*[-–]\s*/, "")
                                        .toLowerCase()
                                        .trim();
                                      const isOtherExpenses = /^other\s+expenses?$/i.test(cleanCatName);
                                      const plSectionType = alert.metadata?.plSectionType || alert.plSectionType;
                                      const plSection = alert.metadata?.plSection || alert.plSection;
                                      const suggestedChoice = isOtherExpenses
                                        ? "non_delivery_expense"
                                        : (alert.metadata?.suggestedClassification || alert.suggestedClassification || "delivery_expense");
                                      const currentChoice = selectedClassifications[alert.alertKey] || suggestedChoice;
                                      const isApplying = !!applyingClassification[alert.alertKey];
                                      const msg = classificationMsg[alert.alertKey];

                                      const OPTIONS = [
                                        { value: "delivery_expense", label: "Delivery expense (other costs of sale)" },
                                        { value: "non_delivery_expense", label: "Non-delivery expense (overheads)" },
                                        { value: "revenue", label: "Revenue" },
                                        { value: "cos_staff", label: "CoS staff cost" },
                                        { value: "non_cos_staff", label: "Non-CoS staff cost" },
                                        { value: "contractor", label: "Track as a contractor" },
                                        { value: "corporation_tax", label: "Corporation tax" },
                                        { value: "depreciation", label: "Depreciation" },
                                        { value: "non_operating_income", label: "Non-operating income" },
                                        { value: "non_operating_expense", label: "Non-operating expense" },
                                        { value: "ignore", label: "Ignore entirely" }
                                      ];

                                      return (
                                        <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "4px", marginTop: "2px", marginBottom: "4px" }}>
                                          {plSectionType && (
                                            <div style={{ display: "flex", alignItems: "center", gap: "6px", marginTop: "2px", marginBottom: "2px" }}>
                                              <strong style={{ color: "#374151" }}>P&L section:</strong>
                                              <span style={{
                                                display: "inline-block",
                                                padding: "2px 8px",
                                                borderRadius: "4px",
                                                fontSize: "11px",
                                                fontWeight: "600",
                                                backgroundColor: plSectionType.includes("Cost of sale") ? "#fef3c7" : plSectionType.includes("Operating") ? "#e0e7ff" : plSectionType.includes("Revenue") ? "#dcfce7" : "#f1f5f9",
                                                color: plSectionType.includes("Cost of sale") ? "#92400e" : plSectionType.includes("Operating") ? "#3730a3" : plSectionType.includes("Revenue") ? "#166534" : "#475569",
                                                border: "1px solid",
                                                borderColor: plSectionType.includes("Cost of sale") ? "#fde68a" : plSectionType.includes("Operating") ? "#c7d2fe" : plSectionType.includes("Revenue") ? "#bbf7d0" : "#cbd5e1"
                                              }}>
                                                {plSectionType}
                                              </span>
                                              {plSection && plSection.toLowerCase() !== plSectionType.toLowerCase() && (
                                                <span style={{ fontSize: "11px", color: "#6b7280" }}>({plSection})</span>
                                              )}
                                            </div>
                                          )}

                                          <div style={{ color: "#4b5563", lineHeight: "1.4" }}>
                                            This account is currently quarantined to ensure unverified expenses are not included. Select how it should be mapped:
                                          </div>

                                          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "10px", marginTop: "4px" }}>
                                            <select
                                              value={currentChoice}
                                              onChange={(e) => setSelectedClassifications(prev => ({ ...prev, [alert.alertKey]: e.target.value }))}
                                              disabled={isApplying}
                                              style={{
                                                padding: "6px 10px",
                                                fontSize: "12px",
                                                fontWeight: "500",
                                                borderRadius: "6px",
                                                border: "1px solid #c4b5fd",
                                                backgroundColor: "#fff",
                                                color: "#1f2937",
                                                minWidth: "260px",
                                                cursor: "pointer"
                                              }}
                                            >
                                              {OPTIONS.map(opt => (
                                                <option key={opt.value} value={opt.value}>{opt.label}</option>
                                              ))}
                                            </select>

                                            <button
                                              className="triage-btn"
                                              onClick={() => handleApplyPLClassification(alert)}
                                              disabled={isApplying}
                                              style={{
                                                background: "#7c3aed",
                                                color: "#fff",
                                                border: "none",
                                                borderRadius: "6px",
                                                padding: "6px 14px",
                                                fontSize: "12px",
                                                fontWeight: "600",
                                                cursor: isApplying ? "default" : "pointer",
                                                display: "flex",
                                                alignItems: "center",
                                                gap: "6px",
                                                opacity: isApplying ? 0.7 : 1
                                              }}
                                            >
                                              {isApplying ? <><Spinner size={12} /> Confirming &amp; syncing...</> : "Confirm & apply"}
                                            </button>

                                            {msg && (
                                              <span style={{ fontSize: "12px", fontWeight: "600", color: msg.startsWith("✓") ? "#16a34a" : "#dc2626" }}>
                                                {msg}
                                              </span>
                                            )}
                                          </div>
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "crm_wipe" && (
                                      <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                        {m.timestamp && <div><strong>Log timestamp:</strong> {m.timestamp}</div>}
                                        {m.sequenceType && <div><strong>Sequence:</strong> {m.sequenceType}</div>}
                                        {m.summary && <div><strong>Summary:</strong> {m.summary}</div>}
                                        {m.jobInfo && <div><strong>Job:</strong> {m.jobInfo}</div>}
                                        {m.detailsSnippet && <div style={{ marginTop: "4px" }}><strong>AutoLog details:</strong><div style={{ fontFamily: "monospace", fontSize: "11px", color: "#666", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "4px", padding: "6px 8px", marginTop: "2px", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{m.detailsSnippet}</div></div>}
                                      </div>
                                    )}

                                    {alert.alertType === "crm_sync_blocked" && (() => {
                                      const blkKey = alert.alertKey || (alert.rowIndex != null ? `row-${alert.rowIndex}` : "");
                                      const crmTool = m.crmTool || alert.crmTool || "CRM";
                                      const existingCount = m.existingCount ?? alert.existingCount;
                                      const incomingCount = m.incomingCount ?? alert.incomingCount;
                                      const delta = Number(m.delta ?? alert.delta ?? (Number(incomingCount) - Number(existingCount)));
                                      const pctChange = Number(m.pctChange ?? alert.pctChange ?? 0);
                                      const thresholdPct = Number(m.thresholdPct ?? alert.thresholdPct ?? 25);
                                      const blockedAt = m.blockedAt || alert.blockedAt;
                                      const busyMode = resolvingCrmBlock[blkKey];
                                      const isConfirming = confirmOverrideCrmKey === blkKey;
                                      const feedback = crmBlockFeedback[blkKey];
                                      const sign = delta >= 0 ? "+" : "";

                                      return (
                                        <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "3px", marginTop: "2px", marginBottom: "4px" }}>
                                          <div><strong>CRM source:</strong> {crmTool}</div>
                                          {existingCount !== undefined && existingCount !== null && (
                                            <div><strong>Currently synced jobs:</strong> {existingCount}</div>
                                          )}
                                          {incomingCount !== undefined && incomingCount !== null && (
                                            <div><strong>Jobs returned by CRM:</strong> {incomingCount}</div>
                                          )}
                                          {Number.isFinite(delta) && (
                                            <div>
                                              <strong>Change:</strong>{" "}
                                              <span style={{ fontWeight: "600", color: "#b45309" }}>
                                                {sign}{delta} jobs ({sign}{pctChange}%, safety threshold ±{thresholdPct}%)
                                              </span>
                                            </div>
                                          )}
                                          {blockedAt && <div><strong>Paused at:</strong> {formatSeenTimestamp(blockedAt)}</div>}

                                          <div style={{ marginTop: "6px", padding: "8px 10px", backgroundColor: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", color: "#92400e", lineHeight: "1.45" }}>
                                            Sync was paused to protect your Pulse jobs from an accidental CRM filter or view change. If unintentional, fix the filter in your CRM and click Retry sync. If intentional, approve the override to proceed.
                                          </div>

                                          {feedback && (
                                            <div style={{
                                              marginTop: "4px",
                                              padding: "7px 10px",
                                              borderRadius: "6px",
                                              fontSize: "12px",
                                              backgroundColor: feedback.type === "error" ? "#fef2f2" : "#fffbeb",
                                              border: `1px solid ${feedback.type === "error" ? "#fecaca" : "#fde68a"}`,
                                              color: feedback.type === "error" ? "#991b1b" : "#92400e",
                                            }}>
                                              {feedback.text}
                                            </div>
                                          )}

                                          <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                            {!isConfirming ? (
                                              <>
                                                <button
                                                  type="button"
                                                  className="triage-btn"
                                                  disabled={!!busyMode}
                                                  onClick={() => handleResolveCrmSyncBlock(alert, "retry")}
                                                  style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "5px 12px", opacity: busyMode ? 0.65 : 1 }}
                                                >
                                                  {busyMode === "retry" ? <><Spinner size={12} /> Retrying...</> : "Retry sync"}
                                                </button>
                                                <button
                                                  type="button"
                                                  className="triage-btn"
                                                  disabled={!!busyMode}
                                                  onClick={() => setConfirmOverrideCrmKey(blkKey)}
                                                  style={{ padding: "6px 12px", background: "#d97706", color: "#fff", border: "none", borderRadius: "6px", cursor: busyMode ? "default" : "pointer", fontSize: "12px", fontWeight: "600", opacity: busyMode ? 0.65 : 1 }}
                                                >
                                                  Override &amp; run sync
                                                </button>
                                              </>
                                            ) : (
                                              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", width: "100%", backgroundColor: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", padding: "8px 10px" }}>
                                                <span style={{ fontSize: "12px", color: "#92400e", fontWeight: "500" }}>
                                                  Proceed with syncing {incomingCount} jobs from {crmTool}?
                                                </span>
                                                <button
                                                  type="button"
                                                  className="triage-btn"
                                                  disabled={!!busyMode}
                                                  onClick={() => handleResolveCrmSyncBlock(alert, "override")}
                                                  style={{ padding: "5px 12px", background: "#b45309", color: "#fff", border: "none", borderRadius: "5px", cursor: busyMode ? "default" : "pointer", fontSize: "12px", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "5px", opacity: busyMode ? 0.65 : 1 }}
                                                >
                                                  {busyMode === "override" ? <><Spinner size={12} color="#fff" /> Syncing...</> : "Confirm override"}
                                                </button>
                                                <button
                                                  type="button"
                                                  className="triage-btn"
                                                  disabled={!!busyMode}
                                                  onClick={() => setConfirmOverrideCrmKey(null)}
                                                  style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "4px 10px" }}
                                                >
                                                  Cancel
                                                </button>
                                              </div>
                                            )}
                                          </div>
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "crm_data_auto_corrected" && (() => {
                                      const corrKey = alert.alertKey || (alert.rowIndex != null ? `row-${alert.rowIndex}` : "");
                                      return (
                                        <CrmDataCorrectionAlertCard
                                          alert={alert}
                                          alertKey={corrKey}
                                          styles={styles}
                                          busyMode={resolvingCrmCorrection[corrKey]}
                                          feedback={crmCorrectionFeedback[corrKey]}
                                          onResolve={handleResolveCrmDataCorrection}
                                        />
                                      );
                                    })()}

                                    {(alert.alertType === "crm_override_conflict" ||
                                      alert.alertType === "crm_override_superseded" ||
                                      alert.alertType === "crm_override_stale") && (() => {
                                      const ovKey = alert.alertKey || (alert.rowIndex != null ? `row-${alert.rowIndex}` : "");
                                      return (
                                        <CrmOverrideAlertCard
                                          alert={alert}
                                          alertKey={ovKey}
                                          styles={styles}
                                          busyMode={resolvingCrmOverride[ovKey]}
                                          feedback={crmOverrideFeedback[ovKey]}
                                          canAct={canUserOverrideCrm(currentUser)}
                                          onResolve={handleResolveCrmOverride}
                                        />
                                      );
                                    })()}

                                    {alert.alertType === "revenue_mismatch" && (() => {
                                      const parsed = (!m.revenue && !alert.revenue && alert.detail) ? parseRevenueMismatchDetail(alert.detail) : {};
                                      const clientName = m.endClientName || alert.endClientName || parsed.endClientName;
                                      const jName = m.jobName || alert.jobName || parsed.jobName;
                                      const pCode = m.projectCode || alert.projectCode || parsed.projectCode;
                                      const confRow = m.confirmedRow || alert.confirmedRow || parsed.confirmedRow;
                                      const rawEDate = m.endDate || alert.endDate || parsed.endDate;
                                      const eDate = rawEDate ? (isNoEndDateSentinel(rawEDate) ? formatJobEndDateDisplay(rawEDate) : toSheetDateFormat(rawEDate)) : "";
                                      const parsedEnd = eDate && !isNoEndDateSentinel(rawEDate) ? parseSheetDate(eDate) : null;
                                      const todayMid = new Date();
                                      todayMid.setHours(0, 0, 0, 0);
                                      const endLabel = isNoEndDateSentinel(rawEDate) || (parsedEnd && parsedEnd > todayMid) ? "Job ends:" : "Job ended:";
                                      const rev = m.billableBudget || m.revenue || alert.revenue || parsed.revenue;
                                      const feeRevNum = parseFloat(m.feeRevenue ?? alert.feeRevenue ?? parsed.feeRevenue ?? 0);
                                      const rechExpNum = parseFloat(m.rechargedExpenses ?? alert.rechargedExpenses ?? parsed.rechargedExpenses ?? 0);
                                      const inv = m.totalInvoiced || alert.totalInvoiced || parsed.totalInvoiced;
                                      const feeInvNum = parseFloat(m.feeInvoiced ?? alert.feeInvoiced ?? parsed.feeInvoiced ?? 0);
                                      const rechInvNum = parseFloat(m.rechargedInvoiced ?? alert.rechargedInvoiced ?? parsed.rechargedInvoiced ?? 0);
                                      const rechDiffNum = parseFloat(m.rechargedDiff ?? alert.rechargedDiff ?? 0);
                                      const diff = m.diff || alert.diff || parsed.diff;
                                      const hasRechargedContext = rechExpNum > 0 || rechInvNum > 0;
                                      const manualPhCount = parseInt(m.manualPlaceholderCount ?? alert.manualPlaceholderCount ?? 0, 10) || 0;
                                      const manualPhTotal = parseFloat(m.manualPlaceholderTotal ?? alert.manualPlaceholderTotal ?? 0) || 0;
                                      const manualPhNote = manualPhCount > 0
                                        ? `Includes ${manualPhCount} manual placeholder${manualPhCount === 1 ? "" : "s"} (${formatSignedGbp(manualPhTotal, { useCommas: true })})`
                                        : "";

                                      return (
                                        <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          {clientName && <div><strong>End client:</strong> {clientName}</div>}
                                          {jName && <div><strong>Job:</strong> {jName}{pCode ? ` [${pCode}]` : ""}</div>}
                                          <div><strong>Job type:</strong> {resolveProactiveJobTypeLabel(alert)}</div>
                                          {(m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod) && (m.periodLabel || alert.periodLabel) && (
                                            <div><strong>Billing period:</strong> {m.periodLabel || alert.periodLabel}</div>
                                          )}
                                          {eDate && <div><strong>{(m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod) ? "Period ended:" : endLabel}</strong> {eDate}</div>}
                                          <ProactiveFinancialComparisonTable
                                            alertType="revenue_mismatch"
                                            actualsHeader="Invoiced"
                                            diffHeader="Difference"
                                            rows={[
                                              ...(hasRechargedContext ? [
                                                { label: "Fee revenue", budget: feeRevNum, actuals: feeInvNum, diff: feeInvNum - feeRevNum, signedDiff: true },
                                                { label: "Recharged expenses", budget: rechExpNum, actuals: rechInvNum, diff: rechInvNum - rechExpNum, signedDiff: true },
                                              ] : []),
                                              {
                                                label: "Total billable",
                                                budget: parseFloat(rev || 0),
                                                actuals: parseFloat(inv || 0),
                                                ...(manualPhNote ? { actualsNote: manualPhNote } : {}),
                                                diff: parseFloat(inv || 0) - parseFloat(rev || 0),
                                                signedDiff: true,
                                                isTotal: true,
                                              },
                                            ]}
                                          />
                                          {diff && (
                                            rechDiffNum > 0.01 && Math.abs((parseFloat(inv || 0)) - (parseFloat(rev || 0))) <= 1.0 ? (
                                              <div style={{ marginTop: "4px", fontWeight: "600", color: "#c62828" }}>
                                                Recharged expenses difference: £{rechDiffNum.toFixed(2)}
                                              </div>
                                            ) : (
                                              <div style={{ marginTop: "4px", fontWeight: "600", color: "#c62828" }}>
                                                Difference: £{parseFloat(diff).toFixed(2)}
                                                {rechDiffNum > 0.01 ? ` (incl. £${rechDiffNum.toFixed(2)} recharged expenses diff)` : ""}
                                              </div>
                                            )
                                          )}
                                          {(m.scheduleOverflow || alert.scheduleOverflow) && (
                                            <div style={{ marginTop: "4px", display: "inline-block", padding: "2px 8px", borderRadius: "4px", fontSize: "11px", fontWeight: "600", background: "#fef3c7", color: "#92400e", border: "1px solid #fcd34d", width: "fit-content" }}>
                                              Schedule overflows contract by {m.overflowMonths ?? alert.overflowMonths ?? 1} month{(m.overflowMonths ?? alert.overflowMonths ?? 1) === 1 ? "" : "s"}
                                            </div>
                                          )}
                                          {(m.mixedRetainerSplit?.isMixedRetainerInvoice || alert.mixedRetainerSplit?.isMixedRetainerInvoice) && (() => {
                                            const split = m.mixedRetainerSplit || alert.mixedRetainerSplit;
                                            return (
                                              <div style={{ marginTop: "4px", padding: "6px 8px", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "5px" }}>
                                                <div style={{ fontSize: "11px", fontWeight: "600", color: "#334155", marginBottom: "4px" }}>
                                                  Invoice line breakdown
                                                </div>
                                                <div style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "11px" }}>
                                                  {(split.retainerLines || []).map((ln, idx) => (
                                                    <div key={`ret-${idx}`} style={{ display: "flex", justifyContent: "space-between", gap: "12px", color: "#1e40af" }}>
                                                      <span>{ln.description || "Retainer fee"} <em>(retainer)</em></span>
                                                      <strong>£{Number(ln.amount || 0).toFixed(2)}</strong>
                                                    </div>
                                                  ))}
                                                  {(split.extraLines || []).map((ln, idx) => (
                                                    <div key={`ext-${idx}`} style={{ display: "flex", justifyContent: "space-between", gap: "12px", color: "#b45309" }}>
                                                      <span>{ln.description || "Extra item"} <em>(extra ad-hoc)</em></span>
                                                      <strong>£{Number(ln.amount || 0).toFixed(2)}</strong>
                                                    </div>
                                                  ))}
                                                </div>
                                              </div>
                                            );
                                          })()}
                                          <ProactiveFinancialImpactNote alert={alert} />
                                          {(!(alert.isRetainer || m.isRetainer) || ((alert.isFixedRetainerPeriod || m.isFixedRetainerPeriod) && !(alert.rechargedOnlyMismatch || m.rechargedOnlyMismatch))) && (() => {
                                            const cName = alert.clientName || selectedClient?.clientName || "";
                                            const cInfo = getClientInfoForAlert(alert, cName);
                                            const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                            return (
                                              <ProactiveJobQuickActions
                                                alert={alert}
                                                clientName={cName}
                                                clientId={tClientId}
                                                sessionId={sessionId}
                                                isAdmin={isAdmin}
                                                user={currentUser}
                                                onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                                onUpdated={(a, data) => applyQuickAdjustProactivePatch(a, data)}
                                              />
                                            );
                                          })()}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "direct_costs_mismatch" && (() => {
                                      const parsed = (!m.directCosts && !alert.directCosts && alert.detail) ? parseDirectCostsMismatchDetail(alert.detail) : {};
                                      const tabName = m.tab || alert.tab || parsed.tab || "Confirmed";
                                      const clientName = m.endClientName || alert.endClientName || parsed.endClientName;
                                      const jName = m.jobName || alert.jobName || parsed.jobName;
                                      const pCode = m.projectCode || alert.projectCode || parsed.projectCode;
                                      const rowNum = m.confirmedRow || alert.confirmedRow || alert.sheetRow || parsed.rowNum;
                                      const rawEDate = m.endDate || alert.endDate || parsed.endDate;
                                      const eDate = rawEDate ? (isNoEndDateSentinel(rawEDate) ? formatJobEndDateDisplay(rawEDate) : toSheetDateFormat(rawEDate)) : "";
                                      const parsedEnd = eDate && !isNoEndDateSentinel(rawEDate) ? parseSheetDate(eDate) : null;
                                      const todayMid = new Date();
                                      todayMid.setHours(0, 0, 0, 0);
                                      const endLabel = isNoEndDateSentinel(rawEDate) || (parsedEnd && parsedEnd > todayMid) ? "Job ends:" : "Job ended:";
                                      const dCosts = m.directCosts || alert.directCosts || parsed.directCosts;
                                      const expenses = m.totalExpenses || alert.totalExpenses || parsed.totalExpenses || m.childExp || alert.childExp;
                                      const diff = m.diff || alert.diff || parsed.diff;

                                      return (
                                        <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          {tabName && tabName !== "Confirmed" && (
                                            <span style={{ display: "inline-block", marginBottom: "4px", padding: "2px 8px", borderRadius: "4px", fontSize: "11px", fontWeight: "600", background: "#f0f9ff", color: "#0369a1", border: "1px solid #bae6fd", width: "fit-content" }}>
                                              {tabName} jobs
                                            </span>
                                          )}
                                          {clientName && <div><strong>End client:</strong> {clientName}</div>}
                                          {jName && <div><strong>Job:</strong> {jName}{pCode ? ` [${pCode}]` : ""}</div>}
                                          <div><strong>Job type:</strong> {resolveProactiveJobTypeLabel(alert)}</div>
                                          {(m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod) && (m.periodLabel || alert.periodLabel) && (
                                            <div><strong>Billing period:</strong> {m.periodLabel || alert.periodLabel}</div>
                                          )}
                                          {eDate && <div><strong>{(m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod) ? "Period ended:" : endLabel}</strong> {eDate}</div>}
                                          {(() => {
                                            const budgetVal = parseFloat(m.expectedForRow ?? alert.expectedForRow ?? dCosts ?? 0);
                                            const expVal = parseFloat(expenses || 0);
                                            return (
                                              <ProactiveFinancialComparisonTable
                                                alertType="direct_costs_mismatch"
                                                actualsHeader="Expenses"
                                                diffHeader="Difference"
                                                rows={[{ label: "Direct costs", budget: budgetVal, actuals: expVal, diff: expVal - budgetVal, signedDiff: true, isTotal: true }]}
                                              />
                                            );
                                          })()}
                                          {diff && <div style={{ marginTop: "4px", fontWeight: "600", color: "#c62828" }}>Difference: £{parseFloat(diff).toFixed(2)}</div>}
                                          <ProactiveFinancialImpactNote alert={alert} />
                                          {!(alert.isRetainer || m.isRetainer) && (() => {
                                            const cName = alert.clientName || selectedClient?.clientName || "";
                                            const cInfo = getClientInfoForAlert(alert, cName);
                                            const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                            return (
                                              <ProactiveJobQuickActions
                                                alert={alert}
                                                clientName={cName}
                                                clientId={tClientId}
                                                sessionId={sessionId}
                                                isAdmin={isAdmin}
                                                user={currentUser}
                                                onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                                onUpdated={(a, data) => applyQuickAdjustProactivePatch(a, data)}
                                              />
                                            );
                                          })()}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "pipeline_confirmed_overlap" && (() => {
                                      const md = alert.metadata || {};
                                      return (
                                        <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          <div style={{ marginBottom: "2px" }}><strong>Confirmed jobs</strong></div>
                                          {md.endClientName && <div style={{ paddingLeft: "8px", marginBottom: "2px" }}>Client: {md.endClientName}</div>}
                                          {md.jobName && <div style={{ paddingLeft: "8px", marginBottom: "2px" }}>Job: {md.jobName}</div>}
                                          {md.projectCode && <div style={{ paddingLeft: "8px", marginBottom: "2px" }}>Project code: {md.projectCode}</div>}
                                          {md.jobType && <div style={{ paddingLeft: "8px", marginBottom: "2px" }}>Job type: {md.jobType}</div>}
                                          <div style={{ marginBottom: "2px", marginTop: "4px" }}><strong>Pipeline jobs</strong></div>
                                          <div style={{ paddingLeft: "8px", marginBottom: "2px" }}>Likelihood: <strong>{md.likelihood ? (parseFloat(md.likelihood) * 100).toFixed(0) + "%" : "(blank)"}</strong></div>
                                          <div style={{ paddingLeft: "8px", marginBottom: "2px" }}>&quot;Copied to confirmed?&quot;: <strong>{md.copiedToConf || "(blank)"}</strong></div>
                                          <div style={{ marginTop: "4px", color: "#0369a1", fontStyle: "italic" }}>Expected fix: set Pipeline likelihood to 0% or mark &quot;Copied to confirmed?&quot; as Yes.</div>
                                          <ProactiveFinancialImpactNote alert={alert} />
                                          {md.pipelineRow && (() => {
                                            const overlapKey = alert.alertKey || alert.rowIndex || md.pipelineRow;
                                            const isMarking = markingOverlapId === overlapKey;
                                            return (
                                              <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0" }}>
                                                <button className="triage-btn" disabled={isMarking} onClick={() => markPipelineCopied(alert)} style={{ padding: "6px 14px", background: "#16a34a", color: "#fff", border: "none", borderRadius: "6px", cursor: isMarking ? "default" : "pointer", fontSize: "12px", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "6px", opacity: isMarking ? 0.75 : 1 }}>
                                                  {isMarking ? <><Spinner size={12} color="#fff" /> Saving...</> : <>Mark &quot;Copied to confirmed?&quot; = Yes</>}
                                                </button>
                                              </div>
                                            );
                                          })()}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "retainer_shrink_blocked" && (() => {
                                      const md = alert.metadata || {};
                                      return (
                                        <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          {md.clientJobStr && <div style={{ marginBottom: "2px" }}><strong>Job:</strong> {md.clientJobStr}</div>}
                                          {md.timestamp && <div style={{ marginBottom: "4px" }}><strong>First detected:</strong> {String(md.timestamp).slice(0, 10)}</div>}
                                          <div style={{ color: "#0369a1", fontStyle: "italic" }}>
                                            A scheduled billing entry falls outside the new contract period but contains actuals (invoices or expenses) so cannot be auto-removed. Manual review required.
                                          </div>
                                          <ProactiveFinancialImpactNote alert={alert} />
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "autolog_error" && (() => {
                                      const md = alert.metadata || {};
                                      const fullDetails = md.detailsSnippet || md.rawSnippet;
                                      return (
                                        <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          {md.category && <div style={{ marginBottom: "2px" }}><strong>Category / step:</strong> {md.category}</div>}
                                          {md.occurrenceCount && <div style={{ marginBottom: "2px" }}><strong>Occurrences (last 100 log rows):</strong> {md.occurrenceCount}</div>}
                                          {md.timestamp && <div style={{ marginBottom: "2px" }}><strong>Last seen in log:</strong> {formatSeenTimestamp(md.timestamp)}</div>}
                                          {md.errorSnippet && (
                                            <div style={{ marginTop: "4px" }}>
                                              <strong>Extracted error:</strong>
                                              <div style={{ fontFamily: "monospace", fontSize: "11px", color: "#0369a1", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "4px", padding: "6px 8px", marginTop: "2px", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                                                {md.errorSnippet}
                                              </div>
                                            </div>
                                          )}
                                          {fullDetails && fullDetails.trim() !== (md.errorSnippet || "").trim() && (
                                            <div style={{ marginTop: "4px" }}>
                                              <strong>AutoLog details:</strong>
                                              <div style={{ fontFamily: "monospace", fontSize: "11px", color: "#666", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "4px", padding: "6px 8px", marginTop: "2px", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                                                {fullDetails}
                                              </div>
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "duplicate_confirmed_job" && (() => {
                                      const md = alert.metadata || {};
                                      const clientNm = md.endClientName || alert.endClientName || "";
                                      const jNm = md.jobName || alert.jobName || "";
                                      const pCode = md.projectCode || alert.projectCode || "";
                                      const dupRows = Array.isArray(md.duplicateRows) ? md.duplicateRows : [];
                                      return (
                                        <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "11px", fontWeight: "600", marginBottom: "3px", background: "#fee2e2", color: "#991b1b", border: "1px solid #fca5a5", width: "fit-content" }}>
                                            {md.duplicateCount || alert.duplicateCount || 2} duplicate entries
                                          </div>
                                          {clientNm && <div><strong>End client:</strong> {clientNm}</div>}
                                          {jNm && <div><strong>Job:</strong> {jNm}{pCode ? ` [${pCode}]` : ""}</div>}
                                          {(md.periodLabel || alert.periodLabel) && <div><strong>Dates:</strong> {md.periodLabel || alert.periodLabel}</div>}
                                          {isAdmin && dupRows.length > 0 && (
                                            <div style={{ color: "#64748b" }}><strong>Rows:</strong> {dupRows.join(", ")}</div>
                                          )}
                                          {alert.detail && <div style={{ marginTop: "2px", color: "#475569" }}>{alert.detail}</div>}
                                          <ProactiveFinancialImpactNote alert={alert} />
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "retainer_schedule_anomaly" && (() => {
                                      const md = alert.metadata || {};
                                      const clientNm = md.endClientName || alert.endClientName || "";
                                      const jNm = md.jobName || alert.jobName || "";
                                      const pCode = md.projectCode || alert.projectCode || "";
                                      const kind = md.anomalyKind || alert.anomalyKind || "";
                                      const badgeLabel = kind === "schedule_overflow"
                                        ? "Contract overflow"
                                        : kind === "duplicate_month_invoices"
                                          ? "Duplicate monthly invoices"
                                          : kind === "full_month_date_shift"
                                            ? "Full-month date shift"
                                            : "Schedule review";
                                      return (
                                        <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "11px", fontWeight: "600", marginBottom: "3px", background: "#fef3c7", color: "#92400e", border: "1px solid #fcd34d", width: "fit-content" }}>
                                            {badgeLabel}
                                          </div>
                                          {clientNm && <div><strong>End client:</strong> {clientNm}</div>}
                                          {jNm && <div><strong>Job:</strong> {jNm}{pCode ? ` [${pCode}]` : ""}</div>}
                                          {(md.periodLabel || alert.periodLabel) && <div><strong>Billing period:</strong> {md.periodLabel || alert.periodLabel}</div>}
                                          {(md.invoiceRef || alert.invoiceRef) && <div><strong>Invoice:</strong> {md.invoiceRef || alert.invoiceRef}</div>}
                                          {alert.detail && <div style={{ marginTop: "2px", color: "#475569" }}>{alert.detail}</div>}
                                          <ProactiveFinancialImpactNote alert={alert} />
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "sheet_bridge_retainer_edit" && (() => {
                                      const md = alert.metadata || {};
                                      const clientNm = md.endClientName || alert.endClientName || "";
                                      const jNm = md.jobName || alert.jobName || "";
                                      const pCode = md.projectCode || alert.projectCode || "";
                                      const cName = alert.clientName || selectedClient?.clientName || "";
                                      const cInfo = getClientInfoForAlert(alert, cName);
                                      const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                      const split = md.mixedRetainerSplit || alert.mixedRetainerSplit;
                                      return (
                                        <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "11px", fontWeight: "600", marginBottom: "3px", background: "#fee2e2", color: "#991b1b", border: "1px solid #fca5a5", width: "fit-content" }}>
                                            Admin only · Google Sheet edit
                                          </div>
                                          {clientNm && <div><strong>End client:</strong> {clientNm}</div>}
                                          {jNm && <div><strong>Job:</strong> {jNm}{pCode ? ` [${pCode}]` : ""}</div>}
                                          {(md.invoiceRef || alert.invoiceRef) && <div><strong>Invoice:</strong> {md.invoiceRef || alert.invoiceRef}</div>}
                                          {alert.detail && <div style={{ marginTop: "2px", color: "#475569" }}>{alert.detail}</div>}
                                          {split?.isMixedRetainerInvoice && (
                                            <div style={{ marginTop: "4px", padding: "6px 8px", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "5px" }}>
                                              <div style={{ fontSize: "11px", fontWeight: "600", color: "#334155", marginBottom: "4px" }}>
                                                Invoice line breakdown
                                              </div>
                                              <div style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "11px" }}>
                                                {(split.retainerLines || []).map((ln, idx) => (
                                                  <div key={`b-ret-${idx}`} style={{ display: "flex", justifyContent: "space-between", gap: "12px", color: "#1e40af" }}>
                                                    <span>{ln.description || "Retainer fee"} <em>(retainer)</em></span>
                                                    <strong>£{Number(ln.amount || 0).toFixed(2)}</strong>
                                                  </div>
                                                ))}
                                                {(split.extraLines || []).map((ln, idx) => (
                                                  <div key={`b-ext-${idx}`} style={{ display: "flex", justifyContent: "space-between", gap: "12px", color: "#b45309" }}>
                                                    <span>{ln.description || "Extra item"} <em>(extra ad-hoc)</em></span>
                                                    <strong>£{Number(ln.amount || 0).toFixed(2)}</strong>
                                                  </div>
                                                ))}
                                              </div>
                                            </div>
                                          )}
                                          {(md.primaryJobInvoiceId || alert.primaryJobInvoiceId) && (
                                            <ProactiveJobQuickActions
                                              alert={alert}
                                              clientName={cName}
                                              clientId={tClientId}
                                              sessionId={sessionId}
                                              isAdmin={isAdmin}
                                              user={currentUser}
                                              onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                              onUpdated={(a, data) => applyQuickAdjustProactivePatch(a, data)}
                                            />
                                          )}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "infinite_loop" && (() => {
                                      const md = alert.metadata || {};
                                      return (
                                        <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "11px", fontWeight: "600", marginBottom: "4px", background: "#f0f9ff", color: "#0369a1", border: "1px solid #bae6fd", width: "fit-content" }}>
                                            {(md.conflictType === "intra_run" || md.conflictType === "intra_run_oscillation") ? "Within-run oscillation" : "Multi-run flip-flop"}
                                          </div>
                                          {md.invoiceNo && (() => {
                                            const isCnLoop = isCreditNoteAlert({ invoiceNo: md.invoiceNo, ...md, heading: alert.heading, detail: alert.detail });
                                            return (
                                            <div style={{ marginBottom: "2px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                              <span><strong>{isCnLoop ? "Credit note:" : "Invoice:"}</strong> {md.invoiceNo}</span>
                                              <button
                                                type="button"
                                                onClick={() => openInvoiceDetailsFromAlert(alert, md.invoiceNo, {
                                                  client: md.endClientName || alert.endClientName || "",
                                                  jobName: md.jobName || alert.jobName || "",
                                                })}
                                                style={{
                                                  padding: "1px 7px",
                                                  borderRadius: "5px",
                                                  border: "1px solid #cbd5e1",
                                                  background: "#ffffff",
                                                  color: "#475569",
                                                  fontSize: "10.5px",
                                                  fontWeight: "600",
                                                  cursor: "pointer",
                                                  whiteSpace: "nowrap",
                                                }}
                                              >
                                                View details
                                              </button>
                                            </div>
                                            );
                                          })()}
                                          {md.fieldName && <div style={{ marginBottom: "2px" }}><strong>Conflicting field:</strong> {md.fieldName}</div>}
                                          {(md.transition1 || md.transition2) && (
                                            <div style={{ marginTop: "4px" }}>
                                              <strong>Conflicting transitions:</strong>
                                              <div style={{ fontFamily: "monospace", fontSize: "11px", color: "#0369a1", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "4px", padding: "6px 8px", marginTop: "2px" }}>
                                                {md.transition1 && <div>1. {md.transition1}</div>}
                                                {md.transition2 && <div>2. {md.transition2}</div>}
                                              </div>
                                            </div>
                                          )}
                                          {md.suggestion && (
                                            <div style={{ marginTop: "4px", color: "#0369a1", fontStyle: "italic" }}>
                                              💡 {md.suggestion}
                                            </div>
                                          )}
                                          {md.rawSnippet && (
                                            <div style={{ marginTop: "4px" }}>
                                              <strong>AutoLog context:</strong>
                                              <div style={{ fontFamily: "monospace", fontSize: "11px", color: "#666", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "4px", padding: "6px 8px", marginTop: "2px", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                                                {md.rawSnippet}
                                              </div>
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "deleted_invoice" && (() => {
                                      const isCnDeleted = isCreditNoteAlert(alert);
                                      const acctLabelInv = m.accountingTool || alert.accountingTool || "your accounting system";
                                      return (
                                      <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                        {(m.endClientName || alert.endClientName) && <div><strong>End client:</strong> {m.endClientName || alert.endClientName}</div>}
                                        {(m.jobName || alert.jobName) && <div><strong>Job:</strong> {m.jobName || alert.jobName}{(m.projectCode || alert.projectCode) ? ` [${m.projectCode || alert.projectCode}]` : ""}</div>}
                                        {(m.jobType || alert.jobType || m.isRetainer !== undefined || alert.isRetainer !== undefined) && (
                                          <div><strong>Job type:</strong> {resolveProactiveJobTypeLabel(alert)}</div>
                                        )}
                                        {(m.stableJobKey || alert.stableJobKey || m.invoiceRef || alert.invoiceRef) && <div><strong>{isCnDeleted ? "Credit note number:" : "Invoice ref:"}</strong> {m.stableJobKey || alert.stableJobKey || m.invoiceRef || alert.invoiceRef}</div>}
                                        {(m.amount || alert.amount) && <div><strong>Amount:</strong> {formatSignedGbp(m.amount || alert.amount, { useCommas: false })}</div>}
                                        {(m.sentDate || alert.sentDate) && <div><strong>{isCnDeleted ? "Issue date:" : "Sent date:"}</strong> {m.sentDate || alert.sentDate}</div>}
                                        <div style={{ marginTop: "4px", color: "#c62828" }}>
                                          {isCnDeleted
                                            ? `Credit note reference appears in Pulse confirmed jobs but was not found in the accounting system (it may have been deleted or voided in ${acctLabelInv}).`
                                            : `Invoice reference appears in Pulse confirmed jobs but was not found in the accounting system (it may have been deleted or voided in ${acctLabelInv}).`}
                                        </div>
                                        <ProactiveFinancialImpactNote alert={alert} />
                                      </div>
                                      );
                                    })()}

                                    {alert.alertType === "deleted_expense" && (() => {
                                      const acctLabelExp = m.accountingTool || alert.accountingTool || "your accounting system";
                                      return (
                                      <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                        {(m.endClientName || alert.endClientName) && <div><strong>End client:</strong> {m.endClientName || alert.endClientName}</div>}
                                        {(m.jobName || alert.jobName) && <div><strong>Job:</strong> {m.jobName || alert.jobName}</div>}
                                        {(m.expRef || m.stableJobKey || alert.stableJobKey) && <div><strong>Expense ID / Ref:</strong> {m.expRef || m.stableJobKey || alert.stableJobKey}</div>}
                                        {(m.description || alert.description) && <div><strong>Description:</strong> {m.description || alert.description}</div>}
                                        {(m.amount || alert.amount) && <div><strong>Amount:</strong> £{parseFloat(String(m.amount || alert.amount).replace(/[£,\s]/g, "")).toFixed(2)}</div>}
                                        {(m.recDate || alert.recDate) && <div><strong>Date:</strong> {m.recDate || alert.recDate}</div>}
                                        <div style={{ marginTop: "4px", color: "#c62828" }}>
                                          Expense reference appears in Pulse but was not found in the accounting system (it may have been deleted or voided in {acctLabelExp}).
                                        </div>
                                        <ProactiveFinancialImpactNote alert={alert} />
                                      </div>
                                      );
                                    })()}

                                    {alert.alertType === "job_structure_error" && (
                                      <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                        {(m.endClientName || alert.endClientName) && <div><strong>End client:</strong> {m.endClientName || alert.endClientName}</div>}
                                        {(m.jobName || alert.jobName) && <div><strong>Job:</strong> {m.jobName || alert.jobName}{(m.projectCode || alert.projectCode) ? ` [${m.projectCode || alert.projectCode}]` : ""}</div>}
                                        {alert.detail && (
                                          <div style={{ marginTop: "4px", color: "#c62828" }}>
                                            {sanitizeSpreadsheetTerms(alert.detail)}
                                          </div>
                                        )}
                                      </div>
                                    )}

                                    {alert.alertType === "part_paid_balance" && (() => {
                                      const isExp = (m.itemType || alert.itemType) === "expense";
                                      const clientName = m.endClientName || alert.endClientName || alert.clientName;
                                      const jName = m.jobName || alert.jobName || m.contractor || alert.contractor;
                                      const ref = m.ref || alert.ref || (isExp ? (m.appId || alert.appId) : "");
                                      const balance = m.balanceAmount || alert.balanceAmount;
                                      const totalAmount = m.totalAmount || alert.totalAmount;
                                      const parsedTotal = totalAmount !== undefined && totalAmount !== null && totalAmount !== "" ? parseFloat(totalAmount) : NaN;
                                      const sendDate = m.sendDate || alert.sendDate || m.recDate || alert.recDate;
                                      const targetDate = m.targetDate || alert.targetDate;
                                      const defaultIso = m.isoTargetDate || toInputDateFormat(targetDate);
                                      const currentSelectedDate = partPaidDates[alert.alertKey] ?? defaultIso;
                                      const isUpdating = !!updatingPartPaid[alert.alertKey];
                                      const msg = partPaidMsg[alert.alertKey];

                                      return (
                                        <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "3px", marginTop: "2px", marginBottom: "4px" }}>
                                          {clientName && <div><strong>{isExp ? "Contractor:" : "End client:"}</strong> {clientName}</div>}
                                          {jName && !isExp && <div><strong>Job:</strong> {jName}</div>}
                                          {ref && (
                                            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                              <span title={ref.length > 20 ? ref : undefined}>
                                                <strong>{isExp ? "Expense ID:" : "Invoice ref:"}</strong>{" "}
                                                {ref.length > 20 ? `${ref.slice(0, 8)}…${ref.slice(-4)}` : ref}
                                              </span>
                                              {!isExp ? (
                                                <button
                                                  type="button"
                                                  onClick={() => openInvoiceDetailsFromAlert(alert, ref, {
                                                    client: clientName,
                                                    jobName: jName,
                                                    amount: !isNaN(parsedTotal) && parsedTotal > 0 ? parsedTotal : undefined,
                                                    sentDate: sendDate || "",
                                                  })}
                                                  style={{
                                                    padding: "1px 7px",
                                                    borderRadius: "5px",
                                                    border: "1px solid #cbd5e1",
                                                    background: "#ffffff",
                                                    color: "#475569",
                                                    fontSize: "10.5px",
                                                    fontWeight: "600",
                                                    cursor: "pointer",
                                                    whiteSpace: "nowrap",
                                                  }}
                                                >
                                                  View details
                                                </button>
                                              ) : (
                                                <button
                                                  type="button"
                                                  onClick={() => openExpenseDetailsFromAlert(alert, ref, {
                                                    supplierName: clientName,
                                                    jobName: jName,
                                                    amount: !isNaN(parsedTotal) && parsedTotal > 0 ? parsedTotal : undefined,
                                                    date: sendDate || "",
                                                  })}
                                                  style={{
                                                    padding: "1px 7px",
                                                    borderRadius: "5px",
                                                    border: "1px solid #cbd5e1",
                                                    background: "#ffffff",
                                                    color: "#475569",
                                                    fontSize: "10.5px",
                                                    fontWeight: "600",
                                                    cursor: "pointer",
                                                    whiteSpace: "nowrap",
                                                  }}
                                                >
                                                  View details
                                                </button>
                                              )}
                                            </div>
                                          )}
                                          {!isNaN(parsedTotal) && parsedTotal > 0 && (
                                            <div>
                                              <strong>{isExp ? "Total expense amount:" : "Total invoice amount:"}</strong>{" "}
                                              <span style={{ fontWeight: "600", color: "#0f172a" }}>
                                                £{parsedTotal.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                              </span>
                                            </div>
                                          )}
                                          {balance && <div><strong>Unpaid balance:</strong> <span style={{ fontWeight: "600", color: "#0f172a" }}>£{parseFloat(balance).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></div>}
                                          {sendDate && <div><strong>{isExp ? "Received date:" : "Sent date:"}</strong> {sendDate}</div>}

                                          <div style={{
                                            marginTop: "6px",
                                            padding: "8px 10px",
                                            backgroundColor: "#f5f3ff",
                                            border: "1px solid #ddd6fe",
                                            borderRadius: "6px",
                                            color: "#5b21b6",
                                            lineHeight: "1.4"
                                          }}>
                                            {alert.explanation ? sanitizeSpreadsheetTerms(alert.explanation) : (
                                              <>
                                                Pulse is assuming this remaining balance will be {isExp ? "paid" : "collected"} on <strong>{targetDate}</strong> based on the {isExp ? "contractor monthly pay run rule (28th of the month, cutoff 20th)" : "overdue mid-month collection rule"}. You can select an alternative date below if agreed otherwise.
                                              </>
                                            )}
                                          </div>

                                          <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0" }}>
                                            <label style={{ display: "block", fontSize: "11.5px", fontWeight: "600", color: "#374151", marginBottom: "4px" }}>
                                              Adjust expected payment date:
                                            </label>
                                            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                              <DateInput
                                                outputFormat="iso"
                                                value={currentSelectedDate}
                                                onChange={(e) => setPartPaidDates(prev => ({ ...prev, [alert.alertKey]: e.target.value }))}
                                                disabled={isUpdating}
                                                style={{
                                                  width: "auto",
                                                  padding: "5px 8px",
                                                  borderRadius: "5px",
                                                  border: "1px solid #cbd5e1",
                                                  fontSize: "12px",
                                                  color: "#1e293b",
                                                  backgroundColor: "#fff"
                                                }}
                                              />
                                              <button
                                                className="triage-btn"
                                                onClick={() => handleSavePartPaidDate(alert)}
                                                disabled={isUpdating}
                                                style={{
                                                  padding: "5px 12px",
                                                  background: "#7c3aed",
                                                  color: "#fff",
                                                  border: "none",
                                                  borderRadius: "5px",
                                                  cursor: isUpdating ? "default" : "pointer",
                                                  fontSize: "12px",
                                                  fontWeight: "600",
                                                  display: "flex",
                                                  alignItems: "center",
                                                  gap: "5px",
                                                  opacity: isUpdating ? 0.7 : 1
                                                }}
                                              >
                                                {isUpdating ? <><Spinner size={12} /> Updating...</> : "Update date"}
                                              </button>
                                              {msg && (
                                                <span style={{ fontSize: "12px", fontWeight: "600", color: msg.startsWith("✓") ? "#16a34a" : "#dc2626" }}>
                                                  {msg}
                                                </span>
                                              )}
                                            </div>
                                          </div>
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "salary_forecast_in_actual_month" && (() => {
                                      const empName = m.employeeName || alert.employeeName;
                                      const empRole = m.role || alert.role;
                                      const monthLabel = m.monthLabel || alert.monthLabel;
                                      const forecastTotal = Number(m.forecastEmployerCost ?? alert.forecastEmployerCost ?? 0);
                                      const forecastSal = Number(m.forecastSalary ?? alert.forecastSalary ?? 0);
                                      const forecastErNic = Number(m.forecastErNic ?? alert.forecastErNic ?? 0);
                                      const forecastErPen = Number(m.forecastErPen ?? alert.forecastErPen ?? 0);
                                      const contractorAmt = Number(m.contractorAmount ?? alert.contractorAmount ?? 0);
                                      const startDate = m.startDate || alert.startDate;
                                      const defaultStartIso = m.suggestedNextStartIso || alert.suggestedNextStartIso || "";
                                      const chosenStart = salaryForecastStartDates[alert.alertKey] ?? defaultStartIso;
                                      const isBusy = !!resolvingSalaryForecast[alert.alertKey];
                                      const msg = salaryForecastMsg[alert.alertKey];

                                      return (
                                        <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "4px", marginTop: "2px", marginBottom: "4px" }}>
                                          {empName && <div><strong>Employee:</strong> {empName}{empRole ? ` (${empRole})` : ""}</div>}
                                          {monthLabel && <div><strong>Period:</strong> {monthLabel}</div>}
                                          {startDate && <div><strong>Current start date:</strong> {startDate}</div>}
                                          {isAdmin && (m.sheetRow || alert.sheetRow) && (
                                            <div><strong>Salaries row:</strong> {m.sheetRow || alert.sheetRow}{(m.colStartLetter || alert.colStartLetter) ? `, col ${m.colStartLetter || alert.colStartLetter}` : ""}</div>
                                          )}
                                          <div>
                                            <strong>Forecast amount included:</strong>{" "}
                                            <span style={{ fontWeight: "700", color: "#b91c1c" }}>
                                              £{forecastTotal.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                            </span>{" "}
                                            <span style={{ color: "#64748b" }}>
                                              (Salary £{forecastSal.toFixed(2)}, Er NICs £{forecastErNic.toFixed(2)}, Er pension £{forecastErPen.toFixed(2)})
                                            </span>
                                          </div>
                                          {contractorAmt > 0 && (
                                            <div style={{ color: "#92400e", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "5px", padding: "5px 8px", marginTop: "2px" }}>
                                              Also recorded under Contractors in {monthLabel}: <strong>£{contractorAmt.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
                                            </div>
                                          )}
                                          {(m.explanation || alert.explanation) && (
                                            <div style={{ marginTop: "4px", padding: "7px 10px", backgroundColor: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", color: "#991b1b", lineHeight: "1.4" }}>
                                              {sanitizeSpreadsheetTerms(m.explanation || alert.explanation)}
                                            </div>
                                          )}
                                          <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                            <button
                                              type="button"
                                              className="triage-btn"
                                              onClick={() => handleResolveSalaryForecast(alert, "zero_out")}
                                              disabled={isBusy}
                                              style={{ padding: "5px 11px", background: "#dc2626", color: "#fff", border: "none", borderRadius: "5px", cursor: isBusy ? "default" : "pointer", fontSize: "12px", fontWeight: "600", opacity: isBusy ? 0.65 : 1 }}
                                            >
                                              {isBusy ? "Saving..." : `Zero out for ${monthLabel || "month"}`}
                                            </button>
                                            <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                              <DateInput
                                                outputFormat="iso"
                                                value={chosenStart}
                                                onChange={(e) => setSalaryForecastStartDates(prev => ({ ...prev, [alert.alertKey]: e.target.value }))}
                                                disabled={isBusy}
                                                style={{ width: "auto", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "12px", color: "#1e293b", backgroundColor: "#fff" }}
                                              />
                                              <button
                                                type="button"
                                                className="triage-btn"
                                                onClick={() => handleResolveSalaryForecast(alert, "update_start_date")}
                                                disabled={isBusy || !chosenStart}
                                                style={{ padding: "5px 11px", background: "#0369a1", color: "#fff", border: "none", borderRadius: "5px", cursor: (isBusy || !chosenStart) ? "default" : "pointer", fontSize: "12px", fontWeight: "600", opacity: (isBusy || !chosenStart) ? 0.65 : 1 }}
                                              >
                                                Move start date
                                              </button>
                                            </div>
                                            <button
                                              type="button"
                                              className="triage-btn"
                                              onClick={() => handleResolveSalaryForecast(alert, "keep_forecast")}
                                              disabled={isBusy}
                                              style={{ padding: "5px 11px", background: "#fff", color: "#475569", border: "1px solid #cbd5e1", borderRadius: "5px", cursor: isBusy ? "default" : "pointer", fontSize: "12px", fontWeight: "600", opacity: isBusy ? 0.65 : 1 }}
                                            >
                                              Keep on forecast
                                            </button>
                                            {msg && (
                                              <span style={{ fontSize: "12px", fontWeight: "600", color: msg.startsWith("✓") ? "#16a34a" : "#dc2626" }}>
                                                {msg}
                                              </span>
                                            )}
                                          </div>
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "external_sheet_sync_error" && (
                                      <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "4px", marginTop: "2px", marginBottom: "4px" }}>
                                        {(m.endClientName || alert.endClientName) && <div><strong>End client:</strong> {m.endClientName || alert.endClientName}</div>}
                                        {(m.jobName || alert.jobName) && <div><strong>Job:</strong> {m.jobName || alert.jobName}</div>}
                                        {(m.fieldLabel || alert.fieldLabel) && <div><strong>Linked field:</strong> {m.fieldLabel || alert.fieldLabel}</div>}
                                        {(m.externalSheetName || alert.externalSheetName) && (m.externalCellRef || alert.externalCellRef) && (
                                          <div><strong>Source reference:</strong> {m.externalSheetName || alert.externalSheetName}!{m.externalCellRef || alert.externalCellRef}</div>
                                        )}
                                        <div style={{ marginTop: "2px", padding: "6px 9px", backgroundColor: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", color: "#991b1b", lineHeight: "1.4" }}>
                                          {isAdmin ? (m.lastError || alert.detail) : sanitizeSpreadsheetTerms(m.lastError || alert.detail || "Failed to read linked Google Sheet cell.")}
                                        </div>
                                      </div>
                                    )}

                                    {alert.alertType === "accounting_cross_check_drift" && isAdmin && (
                                      <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "4px", marginTop: "2px", marginBottom: "6px" }}>
                                        {(m.monthLabel || alert.monthLabel) && (
                                          <div><strong>Closed month:</strong> {m.monthLabel || alert.monthLabel}</div>
                                        )}
                                        {Array.isArray(m.issues || alert.issues) && (m.issues || alert.issues).map((iss, idx) => (
                                          <div
                                            key={iss.key || idx}
                                            style={{
                                              padding: "5px 9px",
                                              backgroundColor: "#fef2f2",
                                              border: "1px solid #fecaca",
                                              borderRadius: "6px",
                                              color: "#991b1b",
                                              display: "flex",
                                              justifyContent: "space-between",
                                              gap: "12px",
                                              flexWrap: "wrap",
                                            }}
                                          >
                                            <span>
                                              <strong>{iss.label}</strong>
                                              {iss.status === "drifted_since_signoff" ? " (drifted since sign-off)" : ""}
                                            </span>
                                            <span>
                                              Pulse: £{Number(iss.pulseAmount || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                              {" · "}
                                              Accounting: £{Number(iss.accountingAmount || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                              {" · "}
                                              <strong>Variance: {Number(iss.variance || 0) < 0 ? "-" : ""}£{Math.abs(Number(iss.variance || 0)).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
                                            </span>
                                          </div>
                                        ))}
                                      </div>
                                    )}

                                    {alert.alertType === "unallocated_credit_note" && (
                                      <UnallocatedCreditNoteCard
                                        alert={alert}
                                        onViewInvoiceDetails={openInvoiceDetailsFromAlert}
                                      />
                                    )}

                                    {alert.alertType === "unlinked_commission_payee" && (() => {
                                      const cName = alert.clientName || selectedClient?.clientName || "";
                                      const cInfo = getClientInfoForAlert(alert, cName);
                                      const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                      const targetClient = cInfo
                                        ? { ...cInfo, ...(tClientId ? { clientId: tClientId } : {}), clientName: cName || cInfo.clientName || "" }
                                        : { ...(tClientId ? { clientId: tClientId } : {}), clientName: cName };
                                      return (
                                        <UnlinkedCommissionPayeeCard
                                          alert={alert}
                                          user={currentUser}
                                          clientId={tClientId}
                                          clientName={cName}
                                          sessionId={sessionId}
                                          invalidateCachedClientData={invalidateCachedClientData}
                                          onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                          onOpenCommissions={
                                            typeof onNavCommissions === "function"
                                              ? () => onNavCommissions(targetClient)
                                              : typeof setActiveNav === "function"
                                                ? () => setActiveNav("commissions")
                                                : null
                                          }
                                        />
                                      );
                                    })()}

                                    {alert.alertType === "commission_payable_on_payment" && (() => {
                                      const cName = alert.clientName || selectedClient?.clientName || "";
                                      const cInfo = getClientInfoForAlert(alert, cName);
                                      const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                      const targetClient = cInfo
                                        ? { ...cInfo, ...(tClientId ? { clientId: tClientId } : {}), clientName: cName || cInfo.clientName || "" }
                                        : { ...(tClientId ? { clientId: tClientId } : {}), clientName: cName };
                                      return (
                                        <PayableCommissionAlertCard
                                          alert={alert}
                                          user={currentUser}
                                          clientId={tClientId}
                                          clientName={cName}
                                          sessionId={sessionId}
                                          invalidateCachedClientData={invalidateCachedClientData}
                                          onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                          onOpenCommissions={
                                            typeof onNavCommissions === "function"
                                              ? () => onNavCommissions(targetClient)
                                              : typeof setActiveNav === "function"
                                                ? () => setActiveNav("commissions")
                                                : null
                                          }
                                        />
                                      );
                                    })()}

                                    {alert.alertType === "stale_cash_recon_carryover" && (() => {
                                      const cName = alert.clientName || selectedClient?.clientName || "";
                                      const cInfo = getClientInfoForAlert(alert, cName);
                                      const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                      return (
                                        <StaleCarryoverAlertCard
                                          alert={alert}
                                          user={currentUser}
                                          clientId={tClientId}
                                          clientName={cName}
                                          onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                        />
                                      );
                                    })()}

                                    {alert.alertType === "unconfigured_initial_tax_placeholder" && (
                                      <div style={{ fontSize: "12px", color: "#334155", marginTop: "4px", marginBottom: "6px", display: "flex", flexDirection: "column", gap: "6px" }}>
                                        <div>{sanitizeSpreadsheetTerms(alert.detail || "Initial tax estimates need confirmation with an actual bill or best estimate.")}</div>
                                        <div>
                                          <a
                                            href={m.taxesUrl || alert.taxesUrl || `/pma?nav=taxes&client=${encodeURIComponent(alert.clientName || selectedClient?.clientName || "")}`}
                                            style={{
                                              display: "inline-block",
                                              padding: "4px 10px",
                                              borderRadius: "6px",
                                              background: "#0047AB",
                                              color: "#ffffff",
                                              fontSize: "11.5px",
                                              fontWeight: 600,
                                              textDecoration: "none",
                                            }}
                                          >
                                            Review tax bills and estimates
                                          </a>
                                        </div>
                                      </div>
                                    )}

                                    {alert.alertType === "sub_zero_cash_dip" && (
                                      <div style={{ fontSize: "12px", color: "#334155", marginTop: "4px", marginBottom: "6px", display: "flex", flexDirection: "column", gap: "6px" }}>
                                        <div>{sanitizeSpreadsheetTerms(alert.detail || "Projected operating cash balance dips below zero.")}</div>
                                        <div>
                                          <a
                                            href={m.cashUrl || alert.cashUrl || `/pma?nav=cash&client=${encodeURIComponent(alert.clientName || selectedClient?.clientName || "")}`}
                                            style={{
                                              display: "inline-block",
                                              padding: "4px 10px",
                                              borderRadius: "6px",
                                              background: "#b91c1c",
                                              color: "#ffffff",
                                              fontSize: "11.5px",
                                              fontWeight: 600,
                                              textDecoration: "none",
                                            }}
                                          >
                                            Open cashflow forecast
                                          </a>
                                        </div>
                                      </div>
                                    )}

                                    {alert.alertType === "tax_pot_shortfall" && (
                                      <div style={{ fontSize: "12px", color: "#334155", marginTop: "4px", marginBottom: "6px", display: "flex", flexDirection: "column", gap: "6px" }}>
                                        <div>{sanitizeSpreadsheetTerms(alert.detail || "Saved tax savings pot balance is below accrued unpaid tax.")}</div>
                                        <div>
                                          <a
                                            href={m.taxesUrl || alert.taxesUrl || `/pma?nav=taxes&client=${encodeURIComponent(alert.clientName || selectedClient?.clientName || "")}`}
                                            style={{
                                              display: "inline-block",
                                              padding: "4px 10px",
                                              borderRadius: "6px",
                                              background: "#b91c1c",
                                              color: "#ffffff",
                                              fontSize: "11.5px",
                                              fontWeight: 600,
                                              textDecoration: "none",
                                            }}
                                          >
                                            Open taxes
                                          </a>
                                        </div>
                                      </div>
                                    )}

                                    {!KNOWN_PROACTIVE_TYPES.has(alert.alertType) && (
                                      <div style={{ fontSize: "12px", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                        {(m.endClientName || alert.endClientName) && <div><strong>End client:</strong> {m.endClientName || alert.endClientName}</div>}
                                        {(m.jobName || alert.jobName) && <div><strong>Job:</strong> {m.jobName || alert.jobName}{(m.projectCode || alert.projectCode) ? ` [${m.projectCode || alert.projectCode}]` : ""}</div>}
                                        {alert.detail && (
                                          <div style={{ marginTop: "4px", color: "#444" }}>
                                            {sanitizeSpreadsheetTerms(alert.detail)}
                                          </div>
                                        )}
                                      </div>
                                    )}

                                    {(() => {
                                      const prevAck = alert.previousAckInfo || m.previousAckInfo;
                                      if (!prevAck || (!prevAck.changeReason && !prevAck.acknowledgedAt)) return null;
                                      const ackWhen = prevAck.acknowledgedAt ? formatSeenTimestamp(prevAck.acknowledgedAt) : "";
                                      const ackWho = prevAck.acknowledgedBy ? ` by ${prevAck.acknowledgedBy}` : "";
                                      const rawReason = prevAck.changeReason || "Underlying figures changed";
                                      const cleanReason = isAdmin ? rawReason : sanitizeSpreadsheetTerms(stripRowInfo(rawReason));
                                      return (
                                        <div style={{
                                          marginTop: "6px",
                                          marginBottom: "4px",
                                          padding: "6px 10px",
                                          borderRadius: "6px",
                                          background: "#fffbeb",
                                          border: "1px solid #fde68a",
                                          color: "#92400e",
                                          fontSize: "11.5px",
                                          lineHeight: "1.4",
                                        }}>
                                          <strong>Previously acknowledged</strong>
                                          {ackWhen || ackWho ? ` (${ackWhen}${ackWho})` : ""}
                                          {" — re-raised: "}
                                          {cleanReason}
                                        </div>
                                      );
                                    })()}

                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginTop: "6px" }}>
                                      <div style={{ fontSize: "11px", color: "#888" }}>
                                        {alert.firstSeen ? `First seen: ${formatSeenTimestamp(alert.firstSeen)}` : ""}
                                        {alert.firstSeen && alert.lastSeen ? " · " : ""}
                                        {alert.lastSeen ? `Last seen: ${formatSeenTimestamp(alert.lastSeen)}` : ""}
                                      </div>
                                      <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                                        {(() => {
                                          const cName = alert.clientName || selectedClient?.clientName;
                                          const clientInfo = getClientInfoForAlert(alert, cName);
                                          const jobTarget = getAlertJobTarget(alert, false, clientInfo);
                                          return (
                                            <>
                                              {alert.alertType === "accounting_cross_check_drift" && isAdmin && (
                                                <Link
                                                  href={`/pma?nav=crosscheck&client=${encodeURIComponent(cName || "")}&month=${encodeURIComponent(m.periodYm || alert.periodYm || "")}`}
                                                  className="triage-btn"
                                                  style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "4px 12px", color: "#0047AB", borderColor: "#bfdbfe", textDecoration: "none" }}
                                                >
                                                  Open cross-check
                                                </Link>
                                              )}
                                              {jobTarget && (
                                                <button
                                                  className="triage-btn"
                                                  onClick={() => handleViewJobOrExpense({ ...jobTarget, sourceProactiveAlert: alert })}
                                                  style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "4px 12px", color: "#0284c7", borderColor: "#bae6fd" }}
                                                  title={jobTarget.isOutgoings ? "View Outgoings expense details" : "View and edit job details in pop-up"}
                                                >
                                                  {jobTarget.isOutgoings ? "🔍 View expense" : "🔍 View job"}
                                                </button>
                                              )}
                                              {alert.alertType === "deleted_invoice" && (() => {
                                                const isCnDeletedBtn = isCreditNoteAlert(alert);
                                                return (
                                                <button
                                                  className="triage-btn"
                                                  onClick={() => {
                                                    const rowNum = m.confirmedRow || alert.confirmedRow || (alert.detail && alert.detail.match(/row\s*(\d+)/i)?.[1]);
                                                    const slotNum = m.slotNum || alert.slotNum || (alert.detail && alert.detail.match(/invoice slot\s*(\d+)/i)?.[1]);
                                                    const invoiceRef = m.stableJobKey || alert.stableJobKey || m.invoiceRef || alert.invoiceRef || (alert.detail && alert.detail.match(/(?:Invoice|Credit note)\s+([^\s(]+)/i)?.[1]);
                                                    setDeleteInvoiceTarget({
                                                      alert,
                                                      clientInfo,
                                                      clientName: cName,
                                                      clientId: clientInfo?.clientId || selectedClient?.clientId || alert.pulseClientId || alert.clientId || "",
                                                      confirmedRow: rowNum ? Number(rowNum) : null,
                                                      slotNum: slotNum ? Number(slotNum) : null,
                                                      invoiceRef: invoiceRef ? String(invoiceRef).trim() : "",
                                                      jobName: m.jobName || alert.jobName,
                                                      endClientName: m.endClientName || alert.endClientName,
                                                      projectCode: m.projectCode || alert.projectCode,
                                                      amount: m.amount || alert.amount,
                                                      sentDate: m.sentDate || alert.sentDate,
                                                      isCreditNote: isCnDeletedBtn,
                                                    });
                                                  }}
                                                  style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "4px 12px", color: "#dc2626", borderColor: "#fecaca" }}
                                                  title={isCnDeletedBtn ? "Delete this credit note entry from Pulse" : "Delete this invoice entry from Pulse"}
                                                >
                                                  {isCnDeletedBtn ? "Delete credit note from Pulse" : "Delete invoice from Pulse"}
                                                </button>
                                                );
                                              })()}
                                              {alert.alertType === "deleted_expense" && (
                                                <button
                                                  className="triage-btn"
                                                  onClick={() => {
                                                    const rowNum = m.confirmedRow || alert.confirmedRow || (alert.detail && alert.detail.match(/row\s*(\d+)/i)?.[1]);
                                                    const slotNum = m.slotNum || alert.slotNum || (alert.detail && alert.detail.match(/expense slot\s*(\d+)/i)?.[1]);
                                                    const expRef = m.expRef || m.stableJobKey || alert.stableJobKey || (alert.detail && alert.detail.match(/Expense\s+([^\s(]+)/i)?.[1]);
                                                    setDeleteExpenseTarget({
                                                      alert,
                                                      clientInfo,
                                                      clientName: cName,
                                                      clientId: clientInfo?.clientId || selectedClient?.clientId || alert.pulseClientId || alert.clientId || "",
                                                      confirmedRow: rowNum ? Number(rowNum) : null,
                                                      slotNum: slotNum ? Number(slotNum) : null,
                                                      expRef: expRef ? String(expRef).trim() : "",
                                                      jobName: m.jobName || alert.jobName,
                                                      endClientName: m.endClientName || alert.endClientName,
                                                      description: m.description || alert.description,
                                                      amount: m.amount || alert.amount,
                                                      recDate: m.recDate || alert.recDate,
                                                    });
                                                  }}
                                                  style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "4px 12px", color: "#dc2626", borderColor: "#fecaca" }}
                                                  title="Delete this expense entry from Pulse"
                                                >
                                                  Delete expense from Pulse
                                                </button>
                                              )}
                                              {isAdmin &&
                                                alert.alertType === "job_structure_error" &&
                                                !(clientInfo?.clientMode === "supabase" && clientInfo?.sheetBridgeMode === "off") &&
                                                (m.sheetBridgeMode || alert.sheetBridgeMode) !== "off" &&
                                                (m.scope || alert.scope) !== "domain" &&
                                                (m.canAutoTidy || alert.canAutoTidy || /slot\s+[123]|empty.*slot|after an automatic placeholder/i.test(alert.detail || "")) && (
                                                <button
                                                  className="triage-btn"
                                                  disabled={tidyingAlertKey === (alert.alertKey || `row-${alert.rowIndex}`)}
                                                  onClick={() => handleTidyJobLayout(alert, clientInfo, cName)}
                                                  style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "4px 12px", color: "#0f766e", borderColor: "#99f6e4", whiteSpace: "nowrap" }}
                                                  title="Compact and resync invoice and expense entries on the paired Google Sheet"
                                                >
                                                  {tidyingAlertKey === (alert.alertKey || `row-${alert.rowIndex}`) ? "Tidying..." : "Tidy sheet layout"}
                                                </button>
                                              )}
                                              {(alert.alertType === "contractorsDashboardDiscr" || alert.alertType === "expenseDashboardDiscr") && clientInfo && (
                                                <button className="triage-btn" onClick={() => onNavOutgoings ? onNavOutgoings(selectedClient || clientInfo) : setActiveNav("outgoings")} style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "4px 12px", color: "#059669", borderColor: "#6ee7b7", whiteSpace: "nowrap" }}>Assign contractor costs</button>
                                              )}
                                              {alert.alertType === "passThroughDashboardDiscr" && clientInfo && (
                                                <button className="triage-btn" onClick={() => onNavPassThrough ? onNavPassThrough(selectedClient || clientInfo) : setActiveNav("passthrough")} style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "4px 12px", color: "#059669", borderColor: "#6ee7b7", whiteSpace: "nowrap" }}>Assign pass-through costs</button>
                                              )}
                                              {alert.alertType === "invoiceDashboardDiscr" && clientInfo && (
                                                <button className="triage-btn" onClick={() => onNavInvoices ? onNavInvoices(selectedClient || clientInfo) : setActiveNav("invoices")} style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "4px 12px", color: "#ea580c", borderColor: "#fdba74", whiteSpace: "nowrap" }}>Assign invoices</button>
                                              )}
                                            </>
                                          );
                                        })()}
                                        <AlertSnoozeMenu
                                          alert={alert}
                                          isProactive={true}
                                          isInfo={false}
                                          sessionId={sessionId}
                                          isReadOnly={Boolean(currentUser?.isReadOnly)}
                                          refreshTaskCount={refreshTaskCount}
                                          exitState={exitState}
                                          onSnoozed={(_a, data, preset) => handleProactiveAlertSnoozed(alert, data, preset)}
                                          onCustomTask={() => handleOpenSnoozeModal(alert, true)}
                                          buttonStyle={{ fontSize: "12px", padding: "4px 12px" }}
                                        />
                                        {renderNotesPreviewAndButton(alert, true, false, false)}
                                        <button
                                          className="triage-btn no-click-spinner"
                                          onClick={() => acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex)}
                                          disabled={isExiting}
                                          style={{
                                            ...styles.buttonSecondary,
                                            fontSize: "12px",
                                            padding: "4px 12px",
                                            ...(exitState?.kind === "acknowledged" ? { color: "#16a34a", borderColor: "#86efac", background: "#f0fdf4" } : {})
                                          }}
                                        >
                                          {exitState?.kind === "acknowledged" ? "✓ Acknowledged" : "✓ Acknowledge"}
                                        </button>
                                      </div>
                                    </div>
                                  </div>
                                )}
                              </AnimatedAlertExitWrapper>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Sticky bulk action bar for Proactive */}
                {proactiveBulkMode && proactiveBulkSelected.size > 0 && (
                  <div style={{
                    position: "sticky", bottom: 0, background: "#fff", borderTop: "2px solid #7c3aed",
                    padding: "12px", display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap",
                    boxShadow: "0 -2px 8px rgba(0,0,0,0.08)", zIndex: 10, marginTop: "12px"
                  }}>
                    <ToastBottomOffsetReserve offsetKey="alert-bulk-proactive" heightPx={66} />
                    <span style={{ fontSize: "13px", color: "#5b21b6", fontWeight: "600", flex: 1 }}>
                      {proactiveBulkSelected.size} alert{proactiveBulkSelected.size !== 1 ? "s" : ""} selected
                    </span>
                    <button className="triage-btn" onClick={() => proactiveBulkSnooze("1_week")} disabled={proactiveBulkSubmitting}
                      style={{
                        background: "#fffbeb", color: "#b45309", border: "1px solid #fcd34d", borderRadius: "6px",
                        padding: "6px 12px", fontWeight: "600", fontSize: "12px", cursor: "pointer",
                        opacity: proactiveBulkSubmitting ? 0.5 : 1
                      }}>
                      Snooze 1 week
                    </button>
                    <button className="triage-btn" onClick={() => proactiveBulkSnooze("month_end")} disabled={proactiveBulkSubmitting}
                      style={{
                        background: "#fffbeb", color: "#b45309", border: "1px solid #fcd34d", borderRadius: "6px",
                        padding: "6px 12px", fontWeight: "600", fontSize: "12px", cursor: "pointer",
                        opacity: proactiveBulkSubmitting ? 0.5 : 1
                      }}>
                      Until month-end
                    </button>
                    <button className="triage-btn" onClick={bulkAcknowledgeProactive} disabled={proactiveBulkSubmitting}
                      style={{
                        background: "#f5f3ff", color: "#7c3aed", border: "1px solid #c4b5fd", borderRadius: "6px",
                        padding: "6px 12px", fontWeight: "600", fontSize: "12px", cursor: "pointer",
                        opacity: proactiveBulkSubmitting ? 0.5 : 1
                      }}>
                      {proactiveBulkSubmitting ? <><Spinner />Acknowledging...</> : `✓ Acknowledge ${proactiveBulkSelected.size} alert${proactiveBulkSelected.size !== 1 ? "s" : ""}`}
                    </button>
                    <button className="triage-btn" onClick={() => setShowProactiveBulkTaskModal(true)} disabled={proactiveBulkSubmitting}
                      style={{
                        background: "#d97706", color: "white", border: "none", borderRadius: "6px",
                        padding: "6px 12px", fontWeight: "600", fontSize: "12px", cursor: "pointer",
                        opacity: proactiveBulkSubmitting ? 0.5 : 1
                      }}>
                      Snooze...
                    </button>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {/* Proactive bulk snooze modal */}
        {showProactiveBulkTaskModal && (
          <div style={styles.modalOverlay} onClick={e => { if (e.target === e.currentTarget && !proactiveBulkSubmitting) setShowProactiveBulkTaskModal(false); }}>
            <div style={styles.modalCard}>
              <h3 style={styles.modalTitle}>Snooze {proactiveBulkSelected.size} alert{proactiveBulkSelected.size !== 1 ? "s" : ""}</h3>
              <p style={styles.modalSubtitle}>Snoozed alerts move to the Snoozed tab and are shared with everyone assigned to this client. They will return automatically when the snooze date arrives.</p>
              <textarea value={proactiveBulkTaskNote} onChange={e => setProactiveBulkTaskNote(e.target.value)}
                placeholder="Optional note for these alerts..." style={styles.modalTextarea} autoFocus />
              <div style={{ marginTop: "12px", borderTop: "1px solid #eee", paddingTop: "12px" }}>
                <div style={{ fontSize: "13px", fontWeight: "600", color: "#444", marginBottom: "8px" }}>Snooze until</div>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                  <DateInput outputFormat="iso" value={proactiveBulkTaskSnoozeDate}
                    min={new Date().toISOString().split("T")[0]}
                    onChange={e => setProactiveBulkTaskSnoozeDate(e.target.value)}
                    style={{ width: "auto", fontSize: "13px", padding: "6px 8px", border: "1px solid #ddd", borderRadius: "4px" }} />
                  {proactiveBulkTaskSnoozeDate && (
                    <input type="time" value={proactiveBulkTaskSnoozeTime}
                      onChange={e => setProactiveBulkTaskSnoozeTime(e.target.value)}
                      style={{ fontSize: "13px", padding: "6px 8px", border: "1px solid #ddd", borderRadius: "4px", width: "100px" }} />
                  )}
                </div>
                {proactiveBulkTaskSnoozeDate && (
                  <div style={{ fontSize: "12px", color: "#d97706", marginTop: "6px" }}>
                    Alerts will be snoozed until {new Date(`${proactiveBulkTaskSnoozeDate}T${proactiveBulkTaskSnoozeTime}:00`).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}.
                  </div>
                )}
              </div>
              <div style={styles.modalButtons}>
                <button className="triage-btn" disabled={proactiveBulkSubmitting} onClick={() => setShowProactiveBulkTaskModal(false)} style={styles.buttonSecondary}>Cancel</button>
                <button className="triage-btn" onClick={proactiveBulkCreateTasks} disabled={proactiveBulkSubmitting || !proactiveBulkTaskSnoozeDate}
                  style={{
                    background: "#d97706", color: "white", border: "none",
                    borderRadius: "6px", padding: "9px 18px", fontWeight: "600", fontSize: "13px",
                    cursor: proactiveBulkSubmitting || !proactiveBulkTaskSnoozeDate ? "not-allowed" : "pointer", opacity: proactiveBulkSubmitting || !proactiveBulkTaskSnoozeDate ? 0.5 : 1
                  }}>
                  {proactiveBulkSubmitting ? <><Spinner />Snoozing...</> : `Snooze ${proactiveBulkSelected.size} alert${proactiveBulkSelected.size !== 1 ? "s" : ""}`}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Bulk ignore modal */}
        {showBulkIgnoreModal && (
          <div style={styles.modalOverlay} onClick={e => { if (e.target === e.currentTarget && !bulkSubmitting) setShowBulkIgnoreModal(false); }}>
            <div style={styles.modalCard}>
              <h3 style={styles.modalTitle}>Ignore {bulkSelected.size} alert{bulkSelected.size !== 1 ? "s" : ""}</h3>
              <p style={styles.modalSubtitle}>These alerts will be marked as ignored and removed from future triage runs.</p>
              <textarea value={bulkIgnoreReason} onChange={e => setBulkIgnoreReason(e.target.value)}
                placeholder="Reason for ignoring (optional)..." style={styles.modalTextarea} autoFocus />
              <div style={{ marginTop: "10px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <label style={{ fontSize: "12.5px", fontWeight: "600", color: "#475569" }}>Review after (optional):</label>
                <DateInput
                  outputFormat="iso"
                  value={bulkReviewAfterDate}
                  min={new Date().toISOString().split("T")[0]}
                  onChange={(e) => setBulkReviewAfterDate(e.target.value)}
                  style={{ width: "auto", fontSize: "12.5px", padding: "5px 8px", border: "1px solid #cbd5e1", borderRadius: "4px" }}
                />
                {bulkReviewAfterDate && (
                  <button
                    type="button"
                    onClick={() => setBulkReviewAfterDate("")}
                    style={{ fontSize: "12px", background: "none", border: "none", color: "#64748b", cursor: "pointer" }}
                  >
                    Clear
                  </button>
                )}
              </div>
              {(() => {
                const selectedAlertsForIgn = getBulkSelectedAlerts();
                const missingInboxAlerts = selectedAlertsForIgn.filter((a) => {
                  const t = String(a?.flagType || a?.alertType || a?.type || "");
                  const isInvOrDc =
                    t === "invoiceDashboardDiscr" ||
                    t === "invoice" ||
                    t === "contractorsDashboardDiscr" ||
                    t === "passThroughDashboardDiscr" ||
                    t === "expenseDashboardDiscr" ||
                    t === "expense";
                  return isInvOrDc && Array.isArray(a?.data?.flags) && String(a.data.flags[0] || "").trim() === "1";
                });
                if (missingInboxAlerts.length === 0) return null;
                const hasDraft = missingInboxAlerts.some(
                  (a) => String(a?.summary?.status || a?.data?.accounting?.[9] || a?.data?.accounting?.[5] || "").trim().toLowerCase() === "draft"
                );
                return (
                  <label style={{ marginTop: "10px", display: "flex", alignItems: "flex-start", gap: "8px", fontSize: "12.5px", color: "#334155", cursor: "pointer", background: "#f8fafc", padding: "8px 10px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                    <input
                      type="checkbox"
                      checked={bulkAlsoIgnoreInInbox}
                      onChange={(e) => setBulkAlsoIgnoreInInbox(e.target.checked)}
                      style={{ marginTop: "2px", cursor: "pointer" }}
                    />
                    <span>
                      <strong>Also permanently hide from the unassigned inbox</strong>
                      <span style={{ display: "block", fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                        {hasDraft
                          ? "One or more selected items are Draft — leave unticked if you still expect to assign them once issued."
                          : "Removes these items from Invoices / Direct costs inbox and KPI counts until restored."}
                      </span>
                    </span>
                  </label>
                );
              })()}
              <div style={styles.modalButtons}>
                <button className="triage-btn" disabled={bulkSubmitting} onClick={() => { setShowBulkIgnoreModal(false); setBulkAlsoIgnoreInInbox(false); }} style={styles.buttonSecondary}>Cancel</button>
                <button className="triage-btn" onClick={bulkIgnore} disabled={bulkSubmitting}
                  style={{
                    background: "#dc2626", color: "white", border: "none", borderRadius: "6px",
                    padding: "9px 18px", fontWeight: "600", fontSize: "13px", cursor: "pointer",
                    opacity: bulkSubmitting ? 0.5 : 1
                  }}>
                  {bulkSubmitting ? <><Spinner />Ignoring...</> : `Ignore ${bulkSelected.size} alert${bulkSelected.size !== 1 ? "s" : ""}`}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Bulk snooze modal */}
        {showBulkTaskModal && (
          <div style={styles.modalOverlay} onClick={e => { if (e.target === e.currentTarget && !bulkSubmitting) setShowBulkTaskModal(false); }}>
            <div style={styles.modalCard}>
              <h3 style={styles.modalTitle}>Snooze {bulkSelected.size} alert{bulkSelected.size !== 1 ? "s" : ""}</h3>
              <p style={styles.modalSubtitle}>Snoozed alerts move to the Snoozed tab and are shared with everyone assigned to this client. They will return automatically when the snooze date arrives.</p>
              <textarea value={bulkTaskNote} onChange={e => setBulkTaskNote(e.target.value)}
                placeholder="Optional note for these alerts..." style={styles.modalTextarea} autoFocus />
              <div style={{ marginTop: "12px", borderTop: "1px solid #eee", paddingTop: "12px" }}>
                <div style={{ fontSize: "13px", fontWeight: "600", color: "#444", marginBottom: "8px" }}>Snooze until</div>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                  <DateInput outputFormat="iso" value={bulkTaskSnoozeDate}
                    min={new Date().toISOString().split("T")[0]}
                    onChange={e => setBulkTaskSnoozeDate(e.target.value)}
                    style={{ width: "auto", fontSize: "13px", padding: "6px 8px", border: "1px solid #ddd", borderRadius: "4px" }} />
                  {bulkTaskSnoozeDate && (
                    <input type="time" value={bulkTaskSnoozeTime}
                      onChange={e => setBulkTaskSnoozeTime(e.target.value)}
                      style={{ fontSize: "13px", padding: "6px 8px", border: "1px solid #ddd", borderRadius: "4px", width: "100px" }} />
                  )}
                </div>
                {bulkTaskSnoozeDate && (
                  <div style={{ fontSize: "12px", color: "#d97706", marginTop: "6px" }}>
                    Alerts will be snoozed until {new Date(`${bulkTaskSnoozeDate}T${bulkTaskSnoozeTime}:00`).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}.
                  </div>
                )}
              </div>
              <div style={styles.modalButtons}>
                <button className="triage-btn" disabled={bulkSubmitting} onClick={() => setShowBulkTaskModal(false)} style={styles.buttonSecondary}>Cancel</button>
                <button className="triage-btn" onClick={bulkCreateTasks} disabled={bulkSubmitting || !bulkTaskSnoozeDate}
                  style={{
                    background: "#d97706", color: "white", border: "none",
                    borderRadius: "6px", padding: "9px 18px", fontWeight: "600", fontSize: "13px",
                    cursor: bulkSubmitting || !bulkTaskSnoozeDate ? "not-allowed" : "pointer", opacity: bulkSubmitting || !bulkTaskSnoozeDate ? 0.5 : 1
                  }}>
                  {bulkSubmitting ? <><Spinner />Snoozing...</> : `Snooze ${bulkSelected.size} alert${bulkSelected.size !== 1 ? "s" : ""}`}
                </button>
              </div>
            </div>
          </div>
        )}

      </div>

      {/* Full AutoLog entry modal */}
      {autoLogModalAlert && (() => {
        const modalRawDetail = autoLogModalAlert.detail || autoLogModalAlert.detailsSnippet || autoLogModalAlert.metadata?.details || "";
        const modalRawHeading = autoLogModalAlert.heading || autoLogModalAlert.metadata?.summary || "";
        const modalFullText = parseRetroactiveOutgoingsDetail(modalRawDetail, modalRawHeading).fullText || modalRawDetail;
        const modalDisplayText = isAdmin
          ? modalFullText
          : String(modalFullText)
              .split(/\r?\n/)
              .map(l => (l.match(/^\s*/)?.[0] || "") + sanitizeSpreadsheetTerms(l.trim()))
              .join("\n");
        const modalCleanHeading = String(autoLogModalAlert.heading || "").replace(/\(\s*Δ\s*([+-]?£-?[\d,]+(?:\.\d+)?)\s*\)/g, "($1)");
        const modalDisplayHeading = isAdmin ? modalCleanHeading : sanitizeSpreadsheetTerms(modalCleanHeading);

        return (
          <div style={styles.modalOverlay} onClick={e => { if (e.target === e.currentTarget) setAutoLogModalAlert(null); }}>
            <div style={{ ...styles.modalCard, maxWidth: "680px", width: "95%" }}>
              <h3 style={styles.modalTitle}>AutoLog entry: Retroactive P&L outgoings update</h3>
              <p style={{ ...styles.modalSubtitle, marginBottom: "8px" }}>
                <strong>Client:</strong> {autoLogModalAlert.clientName}
                {autoLogModalAlert.timestamp && <span style={{ marginLeft: "10px" }}>• <strong>Timestamp:</strong> {autoLogModalAlert.timestamp}</span>}
              </p>
              {modalDisplayHeading && (
                <div style={{ fontSize: "12px", fontWeight: "600", color: "#374151", marginBottom: "8px" }}>
                  {modalDisplayHeading}
                </div>
              )}
              <div style={{
                fontFamily: "monospace",
                fontSize: "11px",
                color: "#1e293b",
                backgroundColor: "#f8fafc",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                padding: "10px 12px",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                maxHeight: "380px",
                overflowY: "auto"
              }}>
                {modalDisplayText}
              </div>
              <div style={{ ...styles.modalButtons, marginTop: "16px", display: "flex", justifyContent: "flex-end", gap: "8px" }}>
                <button
                  type="button"
                  className="triage-btn"
                  onClick={() => {
                    navigator.clipboard.writeText(modalDisplayText);
                    setCopiedAutoLog(true);
                    setTimeout(() => setCopiedAutoLog(false), 2000);
                  }}
                  style={styles.buttonSecondary}
                >
                  {copiedAutoLog ? "Copied" : "Copy to clipboard"}
                </button>
                <button
                  type="button"
                  className="triage-btn"
                  onClick={() => setAutoLogModalAlert(null)}
                  style={{ ...styles.buttonSecondary, background: "#1f2937", color: "#fff", borderColor: "#1f2937" }}
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {retainerAlertResolution && (
        <RetainerAlertResolutionModal
          resolutionType={retainerAlertResolution.resolutionType}
          alertMeta={retainerAlertResolution.alertMeta}
          alertKey={retainerAlertResolution.alertKey}
          sessionId={sessionId}
          clientId={retainerAlertResolution.clientId || selectedClient?.clientId || ""}
          clientName={retainerAlertResolution.alertMeta?.clientName || selectedClient?.clientName}
          isAdmin={isAdmin}
          onClose={() => setRetainerAlertResolution(null)}
          onResolved={(resolvedKey, resolvedRowIndex) => removeResolvedProactiveAlert(resolvedKey, resolvedRowIndex)}
        />
      )}
      {retainerSplitInvoice && (
        <RetainerSplitInvoiceModal
          alertMeta={retainerSplitInvoice.alertMeta}
          alertKey={retainerSplitInvoice.alertKey}
          sessionId={sessionId}
          clientId={retainerSplitInvoice.clientId || selectedClient?.clientId || ""}
          clientName={retainerSplitInvoice.alertMeta?.clientName || selectedClient?.clientName}
          isAdmin={isAdmin}
          onClose={() => setRetainerSplitInvoice(null)}
          onResolved={(resolvedKey, resolvedRowIndex) => removeResolvedProactiveAlert(resolvedKey, resolvedRowIndex)}
        />
      )}

      {retainerChangeSendDates && (
        <RetainerChangeSendDatesModal
          isOpen={Boolean(retainerChangeSendDates)}
          target={retainerChangeSendDates}
          onClose={() => setRetainerChangeSendDates(null)}
          onUpdated={async (result) => {
            const activeTarget = retainerChangeSendDates;
            const activeAlert = activeTarget?.alert;
            if (activeAlert?.alertType === "retainer_invoice" && result?.movedIntoFuture) {
              if (activeAlert.alertKey) {
                try {
                  const resolutionText = result.updatedExpectedDate
                    ? `Changed expected retainer send date to ${result.updatedExpectedDate} (moved into the future)`
                    : "Changed expected retainer send dates into the future";
                  const targetId = activeTarget.clientId || activeAlert.pulseClientId || activeAlert.clientId || selectedClient?.clientId || "";
                  await fetch("/api/triage", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      action: "resolve_proactive_alert",
                      alertKey: activeAlert.alertKey,
                      ...(targetId ? { clientId: targetId } : {}),
                      clientName: activeTarget.clientName || activeAlert.clientName || selectedClient?.clientName,
                      sessionId,
                      alertData: activeAlert,
                      rowIndex: activeAlert.rowIndex,
                      resolution: resolutionText,
                    }),
                  });
                } catch (resolveErr) {
                  console.error("Failed to auto-acknowledge retainer alert after moving send dates:", resolveErr);
                }
              }
              removeResolvedProactiveAlert(activeAlert.alertKey, activeAlert.rowIndex);
            } else {
              loadProactiveAlerts();
            }
          }}
        />
      )}

      {viewingJobTarget && (
        <PmaJobModalHost
          isOpen={Boolean(viewingJobTarget)}
          target={viewingJobTarget}
          isAdmin={isAdmin}
          onClose={(saved, closeMeta) => {
            const target = viewingJobTarget;
            setViewingJobTarget(null);
            if ((saved === true || closeMeta?.commissionsSaved) && target) {
              const cName = target.clientName || target.client?.clientName || selectedClient?.clientName;
              const cacheKey = target.clientId || target.client?.clientId || selectedClient?.clientId || (cName && allClientsMap?.[cName]?.clientId) || cName || "";
              if (cacheKey) {
                invalidateCachedClientData?.(cacheKey, saved === true ? null : undefined);
              }
              const srcAlert = target.sourceProactiveAlert;
              if (srcAlert?.alertType) {
                fetch("/api/triage", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    action: "revalidate_proactive_alert",
                    clientName: srcAlert.clientName || cName || "",
                    ...(target.clientId || selectedClient?.clientId ? { clientId: target.clientId || selectedClient?.clientId } : {}),
                    alertType: srcAlert.alertType,
                    alertKey: srcAlert.alertKey || "",
                    legacyAlertKey: srcAlert.legacyAlertKey || srcAlert.metadata?.legacyAlertKey || "",
                    stableJobKey: srcAlert.stableJobKey || srcAlert.metadata?.stableJobKey || "",
                    confirmedRow: srcAlert.confirmedRow || srcAlert.metadata?.confirmedRow || null,
                    rowIndex: srcAlert.rowIndex ?? null,
                    sessionId,
                  }),
                })
                  .then((r) => r.json())
                  .then((data) => {
                    if (!data?.success) return;
                    if (data.resolved) {
                      removeResolvedProactiveAlert(srcAlert.alertKey, srcAlert.rowIndex, {
                        kind: "actioned",
                        label: "Resolved",
                        toastMessage: data.message || "Alert automatically cleared after saving job changes.",
                      });
                    } else if (data.updatedAlert) {
                      setProactiveAlerts((prev) =>
                        prev.map((a) =>
                          (srcAlert.alertKey && a.alertKey === srcAlert.alertKey) ||
                          (srcAlert.rowIndex != null && a.rowIndex === srcAlert.rowIndex)
                            ? { ...a, ...data.updatedAlert, metadata: { ...(a.metadata || {}), ...(data.updatedAlert.metadata || {}) } }
                            : a
                        )
                      );
                    }
                  })
                  .catch(() => { });
              }
            }
          }}
        />
      )}

      {viewingOutgoingsTarget && (
        <OutgoingsDetailModal
          isOpen={Boolean(viewingOutgoingsTarget)}
          target={viewingOutgoingsTarget}
          onClose={(saved) => {
            const target = viewingOutgoingsTarget;
            setViewingOutgoingsTarget(null);
            if (saved === true && target) {
              const cName = target.clientName || target.client?.clientName || selectedClient?.clientName;
              const cacheKey = target.clientId || target.client?.clientId || selectedClient?.clientId || (cName && allClientsMap?.[cName]?.clientId) || cName || "";
              if (cacheKey) invalidateCachedClientData?.(cacheKey);
            }
          }}
          onSaved={({ target, blocks, cellTotal, isAlertedEntry, updatedBlock, resolvedAlert, resolutionMessage }) => {
            if (!target) return;
            const cName = target.clientName || target.client?.clientName || selectedClient?.clientName;
            const cacheKey = target.clientId || target.client?.clientId || selectedClient?.clientId || (cName && allClientsMap?.[cName]?.clientId) || cName || "";
            if (cacheKey) invalidateCachedClientData?.(cacheKey);
            if (resolvedAlert === true) {
              resolveOutgoingsAlerts(target, {
                resolution: resolutionMessage || "Updated expense details",
              });
              return;
            }
            const srcAlert = target.sourceProactiveAlert || target.sourceAlert;
            if (srcAlert?.alertType === "stale_unrecon_gap" && Array.isArray(blocks)) {
              const realReceivedTotal = Math.round(
                blocks
                  .filter((b) => {
                    const bId = String(b?.appId || "").trim();
                    const bUpper = bId.toUpperCase();
                    if (!bId || bUpper.startsWith("PLACE-COMM-")) return false;
                    return !isPlaceholderExpense(bId, b?.description, b?.status);
                  })
                  .reduce((sum, b) => sum + (parseFloat(String(b?.amount ?? "").replace(/[£$€,\s]/g, "")) || 0), 0) * 100
              ) / 100;
              const cellBudgetTotal = Math.round((Number(cellTotal) || 0) * 100) / 100;
              setProactiveAlerts((prev) =>
                prev.map((a) => {
                  const isMatch =
                    (srcAlert.alertKey && a.alertKey === srcAlert.alertKey) ||
                    (srcAlert.rowIndex != null && a.rowIndex === srcAlert.rowIndex);
                  if (!isMatch) return a;
                  const patchFields = {
                    cellBudgetTotal: cellBudgetTotal.toFixed(2),
                    realReceivedTotal: realReceivedTotal.toFixed(2),
                  };
                  if (isAlertedEntry && updatedBlock) {
                    const nextAmt = parseFloat(String(updatedBlock.amount ?? "").replace(/[£$€,\s]/g, ""));
                    if (Number.isFinite(nextAmt)) patchFields.amount = nextAmt.toFixed(2);
                    if (updatedBlock.recDate !== undefined) patchFields.recDate = updatedBlock.recDate;
                    if (updatedBlock.payDate !== undefined) patchFields.payDate = updatedBlock.payDate;
                    if (updatedBlock.description !== undefined) patchFields.description = updatedBlock.description;
                    if (updatedBlock.appId) patchFields.appId = updatedBlock.appId;
                  }
                  return {
                    ...a,
                    ...patchFields,
                    metadata: { ...(a.metadata || {}), ...patchFields },
                  };
                })
              );
            }
          }}
          onDeleted={handleOutgoingsDeleted}
          onMoved={handleOutgoingsMoved}
          isAdmin={isAdmin}
        />
      )}

      {viewingInvoiceDetails && (
        <InvoiceDetailsModal
          isOpen={Boolean(viewingInvoiceDetails)}
          target={viewingInvoiceDetails}
          surface="pma"
          isAdmin={isAdmin}
          onClose={() => setViewingInvoiceDetails(null)}
        />
      )}

      {viewingExpenseDetails && (
        <ExpenseDetailsModal
          isOpen={Boolean(viewingExpenseDetails)}
          target={viewingExpenseDetails}
          surface="pma"
          isAdmin={isAdmin}
          onClose={() => setViewingExpenseDetails(null)}
        />
      )}

      {deleteInvoiceTarget && (
        <DeleteInvoiceFromPulseModal
          isOpen={Boolean(deleteInvoiceTarget)}
          target={deleteInvoiceTarget}
          sessionId={sessionId}
          isAdmin={isAdmin}
          onClose={() => setDeleteInvoiceTarget(null)}
          onDeleted={(alertKey, rowIndex) => {
            setDeleteInvoiceTarget(null);
            removeResolvedProactiveAlert(alertKey, rowIndex);
          }}
        />
      )}

      {deleteExpenseTarget && (
        <DeleteExpenseFromPulseModal
          isOpen={Boolean(deleteExpenseTarget)}
          target={deleteExpenseTarget}
          sessionId={sessionId}
          isAdmin={isAdmin}
          onClose={() => setDeleteExpenseTarget(null)}
          onDeleted={(alertKey, rowIndex) => {
            setDeleteExpenseTarget(null);
            removeResolvedProactiveAlert(alertKey, rowIndex);
          }}
        />
      )}

      {yeJournalModalTarget && (
        <YeJournalReviewModal
          isOpen={Boolean(yeJournalModalTarget)}
          onClose={() => setYeJournalModalTarget(null)}
          clientId={yeJournalModalTarget.clientId || selectedClient?.clientId || ""}
          clientName={yeJournalModalTarget.clientName || selectedClient?.clientName || ""}
          focusPeriodYm={yeJournalModalTarget.focusPeriodYm || ""}
          initialTab={yeJournalModalTarget.initialTab || "journals"}
          openedFromAlert={Boolean(yeJournalModalTarget.openedFromAlert)}
          originAlertKey={yeJournalModalTarget.alertKey || ""}
          sessionId={sessionId || ""}
          onSaved={(saveRes) => {
            const targetKey = yeJournalModalTarget.alertKey;
            const targetRow = yeJournalModalTarget.rowIndex;
            const targetClientId = yeJournalModalTarget.clientId || selectedClient?.clientId || "";
            const targetClientName = yeJournalModalTarget.clientName || selectedClient?.clientName || "";
            const extraKeys = Array.isArray(saveRes?.autoAcknowledgedAlertKeys)
              ? saveRes.autoAcknowledgedAlertKeys
              : [];
            setYeJournalModalTarget(null);
            if (targetClientId || targetClientName) {
              invalidateCachedClientData?.(
                targetClientId ? { clientId: targetClientId, clientName: targetClientName } : targetClientName,
                ["expenses", "outgoings", "views", "cash", "performance", "dashboard", "nbtofind"]
              );
            }
            const allKeys = [...new Set([targetKey, ...extraKeys].filter(Boolean))];
            for (const k of allKeys) {
              removeResolvedProactiveAlert(k, k === targetKey ? targetRow : null);
            }
          }}
        />
      )}

      <style jsx>{`
        @media (max-width: 640px) {
          .alert-selection-card {
            padding: 14px 12px !important;
          }
        }
      `}</style>
    </div>
  );
}