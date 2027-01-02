import React, { useState, useMemo, useEffect } from "react";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../utils/searchHelpers";
import Link from "next/link";
import Spinner from "./Spinner";
import DateInput from "./DateInput";
import TruncatedCode from "./TruncatedCode";
import RetainerAlertResolutionModal from "./RetainerAlertResolutionModal";
import RetainerSplitInvoiceModal from "./RetainerSplitInvoiceModal";
import RetainerChangeSendDatesModal from "./RetainerChangeSendDatesModal";
import NonAdminAlertListView from "./NonAdminAlertListView";
import PmaJobModalHost from "./jobs/PmaJobModalHost";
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
import { NO_CLIENT_NAME_LABEL } from "../utils/noClientNameHelpers";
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
import { formatMoney as formatMoneyUtil, parseMoney as parseMoneyUtil } from "../utils/formatMoney";
import { ADMIN_ONLY_ALERT_TYPES, KNOWN_PROACTIVE_ALERT_TYPES, INFO_ALERT_TYPE_ORDER, PROACTIVE_ALERT_TYPE_ORDER, ALERT_PRIORITY_TIERS, ALERT_PRIORITY_META, getAlertPriorityTier, computeSnoozePresetIso, formatSnoozePresetShortDate, recordRecentCustomSnooze, formatAlertNoteDate, groupAlertsDeterministically, getProactiveAlertBulkKey, stripRowInfo, sanitizeSpreadsheetTerms, parseRetroactiveOutgoingsDetail, parseUnreceivedExpensesDetail, parseStaleExpenseDetail, parseInfoAlertDetail, getInfoCardTitle, getProactiveCardTitle, filterAnalysisResultsForAlert, getNoActionAnalysisBanner, getCleanPLCategoryName, getAlertJobTarget, formatSeenTimestamp, formatLikelihood, parseRevenueMismatchDetail, parseDirectCostsMismatchDetail, toInputDateFormat, parseSheetDate, toSheetDateFormat, isNoEndDateSentinel, formatJobEndDateDisplay, isStaleInvoiceSuppressedByRetainerAlert, isCreditNoteAlert, isPlaceholderExpense, getExpenseSourceTypeInfo, resolveEffectiveAlertRechargedAmount, isRetiredAlertType } from "../utils/helpers";
import { AlertSelectionSurfaceSection } from "./alerts/AlertSelectionSurfaceSection";
import { writeScopedLocalCache } from "../utils/pmaClientCacheStore";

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
        fontSize: "var(--pma-text-2xs, 10px)",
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
  const isReadOnly = Boolean(currentUser?.isReadOnly);
  const isAdmin = Boolean(
    !isReadOnly &&
    (propIsAdmin !== undefined
      ? propIsAdmin
      : (currentUser?.isAdmin || currentUser?.role === "Admin"))
  );
  const cleanErr = (m) => (isAdmin ? String(m || "") : sanitizeSpreadsheetTerms(String(m || "")));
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
          minWidth: 0,
          maxWidth: "100%",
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
            fontSize: stopProp ? "var(--pma-text-xs, 11.5px)" : "var(--pma-text-sm, 12px)",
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
              fontSize: "var(--pma-text-xs, 11.5px)",
              color: "#4338ca",
              background: "#f5f3ff",
              border: "1px solid #e0e7ff",
              borderRadius: "5px",
              padding: "2px 8px",
              cursor: "pointer",
              maxWidth: "min(420px, 100%)",
              minWidth: 0,
              boxSizing: "border-box",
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

    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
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
      writeScopedLocalCache("pulse_cached_proactive_alerts", currentUser, list);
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
          writeScopedLocalCache("pulse_cached_proactive_alerts", currentUser, remaining);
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
    if (isReadOnly) return;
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
      setClassificationMsg(prev => ({ ...prev, [alertKey]: `Error: ${cleanErr(err.message)}` }));
    } finally {
      setApplyingClassification(prev => ({ ...prev, [alertKey]: false }));
    }
  };

  const handleSavePartPaidDate = async (alert) => {
    if (isReadOnly) return;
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
      setPartPaidMsg(prev => ({ ...prev, [alertKey]: `Error: ${cleanErr(err.message)}` }));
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
  const [resolvingClosedMonthDate, setResolvingClosedMonthDate] = useState({});
  const [closedMonthDateFeedback, setClosedMonthDateFeedback] = useState({});

  const handleResolveClosedMonthDateChange = async (alert, payload = {}) => {
    if (isReadOnly) return;
    const alertKey = alert.alertKey || (alert.rowIndex != null ? `row-${alert.rowIndex}` : "");
    const m = alert.metadata || {};
    const clientName = alert.clientName || selectedClient?.clientName;
    const jobId = m.jobId || alert.jobUuid || "";
    const projectCode = m.projectCode || alert.projectCode || "";
    const mode = payload.mode === "lock_closed" ? "lock_closed" : "even_all";
    if (!alertKey || !clientName || (!jobId && !projectCode)) return;

    const clientInfo = getClientInfoForAlert(alert, clientName);
    const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";

    setResolvingClosedMonthDate((prev) => ({ ...prev, [alertKey]: mode }));
    setClosedMonthDateFeedback((prev) => ({ ...prev, [alertKey]: null }));

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "resolve_closed_month_date_change",
          ...(targetClientId ? { clientId: targetClientId } : {}),
          clientName,
          jobId,
          projectCode,
          mode,
          alertType: alert.alertType,
          alertKey: alert.alertKey,
          rowIndex: alert.rowIndex,
          sessionId,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to apply closed-month spread option.");
      }

      if (data.resolved) {
        if (targetClientId) {
          invalidateCachedClientData(targetClientId);
        }
        removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex, {
          kind: "actioned",
          label: "Updated",
          toastMessage: mode === "lock_closed" ? "Closed months locked" : "Even spread confirmed",
        });
      } else {
        setClosedMonthDateFeedback((prev) => ({
          ...prev,
          [alertKey]: { type: "info", text: data.message || "Updated." },
        }));
      }
    } catch (err) {
      setClosedMonthDateFeedback((prev) => ({
        ...prev,
        [alertKey]: { type: "error", text: cleanErr(err.message || "Request failed.") },
      }));
    } finally {
      setResolvingClosedMonthDate((prev) => ({ ...prev, [alertKey]: null }));
    }
  };

  const handleResolveCrmOverride = async (alert, payload = {}) => {
    if (isReadOnly) return;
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
        [alertKey]: { type: "error", text: cleanErr(err.message || "Request failed.") },
      }));
    } finally {
      setResolvingCrmOverride(prev => ({ ...prev, [alertKey]: null }));
    }
  };

  const handleResolveCrmDataCorrection = async (alert, payload = {}) => {
    if (isReadOnly) return;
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
        [alertKey]: { type: "error", text: cleanErr(err.message || "Request failed.") },
      }));
    } finally {
      setResolvingCrmCorrection(prev => ({ ...prev, [alertKey]: null }));
    }
  };

  const handleResolveCrmSyncBlock = async (alert, mode) => {
    if (isReadOnly) return;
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
        [alertKey]: { type: "error", text: cleanErr(err.message || "Request failed.") },
      }));
    } finally {
      setResolvingCrmBlock(prev => ({ ...prev, [alertKey]: null }));
    }
  };

  const handleResolveSalaryForecast = async (alert, resolutionAction) => {
    if (isReadOnly) return;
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
          ...((m.sheetRow || alert.sheetRow) ? { sheetRow: m.sheetRow || alert.sheetRow } : {}),
          ...((m.employeeUuid || alert.employeeUuid) ? { employeeUuid: m.employeeUuid || alert.employeeUuid } : {}),
          employeeName: m.employeeName || alert.employeeName || alert.jobName || "",
          colStartLetter: m.colStartLetter || alert.colStartLetter,
          ...((m.monthKey || alert.monthKey) ? { monthKey: m.monthKey || alert.monthKey } : {}),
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
      setSalaryForecastMsg(prev => ({ ...prev, [alertKey]: `Error: ${isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed to update salary forecast item")}` }));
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
    const pipelineJobUuid = md?.pipelineJobUuid || alert?.pipelineJobUuid || md?.jobUuid || alert?.jobUuid || null;
    const jobUuid = md?.jobUuid || alert?.jobUuid || "";
    if ((!md.pipelineRow && !pipelineJobUuid && !jobUuid) || (!targetClientId && !targetClientName)) {
      console.error("Cannot mark pipeline copied: missing pipeline job identity or client identity");
      toast.error("Cannot mark as copied: missing job or client identity.");
      return;
    }
    const overlapKey = alert.alertKey || alert.rowIndex || pipelineJobUuid || jobUuid || md.pipelineRow;
    setMarkingOverlapId(overlapKey);
    try {
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "mark_pipeline_copied",
          ...(targetClientId ? { clientId: targetClientId } : {}),
          clientName: targetClientName,
          ...(md.pipelineRow ? { pipelineRow: md.pipelineRow } : {}),
          pipelineJobUuid: pipelineJobUuid || null,
          ...(jobUuid ? { jobUuid } : {}),
        }),
      });
      const data = await res.json();
      if (!data.success) {
        console.error(`❌ mark_pipeline_copied failed: ${data.error}`);
        toast.error(isAdmin ? (data.error || "Failed to mark job as copied to confirmed.") : sanitizeSpreadsheetTerms(data.error || "Failed to mark job as copied to confirmed."));
        return;
      }
      console.log(`✅ Marked Pipeline row ${md.pipelineRow || pipelineJobUuid || jobUuid} as copied to confirmed`);

      if (alert.alertKey) {
        try {
          await fetch("/api/triage", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "resolve_proactive_alert",
              alertKey: alert.alertKey,
              ...(targetClientId ? { clientId: targetClientId } : {}),
              clientName: targetClientName,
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
      toast.error(isAdmin ? (err?.message || "Failed to mark job as copied to confirmed.") : sanitizeSpreadsheetTerms(err?.message || "Failed to mark job as copied to confirmed."));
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
  ).filter(na => !isRetiredAlertType(na.flagType || na.alertType) && !isNoActionResolved(na) && !isStaleInvoiceSuppressedByRetainerAlert(na, clientProactiveAlertsList));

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
    ].filter(Boolean).join("\n").toLowerCase();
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
    const parsedSearch = compileSearchQuery(alertSearchQuery);
    if (!parsedSearch.isEmpty) {
      const typeLabel = PROACTIVE_TYPE_LABELS[typeKey] || getFlagName(typeKey) || typeKey;
      if (!matchesCompiledSearchQuery([typeLabel, getAlertSearchText(item, typeKey)], parsedSearch)) return false;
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
    if (isReadOnly) return;
    const alertId = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
    if (!alertId || isAlertExiting(na, { fallbackKey: alertId })) return;

    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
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
        const prevClientSnapshot = clientsWithFlags.find(c => c.clientName === selectedClient.clientName);
        const prevCount = prevClientSnapshot?.alertCounts?.[na.flagType];
        const prevFlag = prevClientSnapshot?.flags?.[na.flagType];
        const rollbackNoAction = () => {
          const restored = new Set(resolvedNoActionFlagsRef.current);
          restored.delete(alertId);
          resolvedNoActionFlagsRef.current = restored;
          setResolvedNoActionFlags(prev => {
            if (!prev.has(alertId)) return prev;
            const next = new Set(prev);
            next.delete(alertId);
            return next;
          });
          setClientsWithFlags(prev => prev.map(c => {
            if (c.clientName !== selectedClient?.clientName) return c;
            const updatedCounts = { ...c.alertCounts };
            const updatedFlags = { ...c.flags };
            if (prevCount !== undefined) updatedCounts[na.flagType] = prevCount;
            if (prevFlag !== undefined) updatedFlags[na.flagType] = prevFlag;
            return { ...c, alertCounts: updatedCounts, flags: updatedFlags };
          }));
          toast.error("Could not mark alert as resolved. Please try again.");
        };

        fetch("/api/triage", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "resolve_noaction_flag", sessionId, ...(selectedClient.clientId ? { clientId: selectedClient.clientId } : {}), clientName: selectedClient.clientName, flagType: na.flagType, fingerprintHash: na.fingerprintHash || alertId }),
        })
          .then(async (res) => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data?.success === false) {
              console.warn("resolve_noaction_flag failed:", data?.error || res.status);
              rollbackNoAction();
            }
          })
          .catch((err) => {
            console.warn("resolve_noaction_flag network error:", err?.message || err);
            rollbackNoAction();
          });

        if (isLastOfType) {
          fetch("/api/triage", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "update_session_flags", sessionId, clientName: selectedClient.clientName, clearedFlagKeys: [na.flagType] }),
          }).catch((err) => {
            console.warn("update_session_flags failed:", err?.message || err);
          });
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
        })
          .then(async (res) => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data?.success === false) {
              const rawMsg = data?.error || "Could not mark alert as resolved. Please try again.";
              console.warn("resolve_proactive_alert failed:", rawMsg);
              toast.error(isAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg));
            }
          })
          .catch((err) => {
            console.warn("resolve_proactive_alert network error:", err?.message || err);
            toast.error("Could not mark alert as resolved. Please try again.");
          });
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

    const targetOutgoingUuid = String(actionTarget.outgoingItemUuid || sourceAlert?.outgoingItemUuid || sourceAlert?.metadata?.outgoingItemUuid || "").trim();
    const normYm = (raw) => {
      const s = String(raw || "").trim();
      if (!s) return "";
      if (/^\d{4}-\d{2}$/.test(s)) return s;
      const d = parseSheetDate(s);
      if (d && !Number.isNaN(d.getTime())) {
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      }
      return s.toLowerCase();
    };
    const targetPeriodYm = normYm(actionTarget.periodYm || actionTarget.fromMonth || actionTarget.month || sourceAlert?.metadata?.periodYm || sourceAlert?.metadata?.month);
    const targetRowNum = actionTarget.sheetRow ? Number(actionTarget.sheetRow) : (actionTarget.rowNum ? Number(actionTarget.rowNum) : null);
    const contractorName = String(actionTarget.contractor || "").trim().toLowerCase();
    const monthStr = String(actionTarget.fromMonth || actionTarget.month || "").trim().toLowerCase();

    if (cName) {
      (proactiveAlerts || []).forEach(a => {
        if ((a.clientName === cName || a.metadata?.clientName === cName) && a.alertType === "stale_unrecon_gap") {
          const aUuid = String(a.outgoingItemUuid || a.metadata?.outgoingItemUuid || "").trim();
          const aPeriodYm = normYm(a.periodYm || a.metadata?.periodYm || a.metadata?.month || a.month);
          const aRowNum = a.metadata?.rowNum || a.rowNum;
          const aContractor = String(a.metadata?.contractor || a.contractor || "").trim().toLowerCase();
          const aMonth = String(a.metadata?.month || a.month || "").trim().toLowerCase();
          const k = a.alertKey || (a.rowIndex != null ? `row-${a.rowIndex}` : null);
          const sameYmOk = !targetPeriodYm || !aPeriodYm || aPeriodYm === targetPeriodYm;
          const sameMonthOk = !monthStr || !aMonth || aMonth === monthStr;
          const isUuidMatch = Boolean(targetOutgoingUuid && aUuid && targetOutgoingUuid === aUuid && sameYmOk);
          const isRowMatch = Boolean(!aUuid && targetRowNum && Number(aRowNum) === targetRowNum && sameMonthOk);
          const isContractorMonthMatch = Boolean((!targetOutgoingUuid || !aUuid) && contractorName && monthStr && aContractor === contractorName && (aMonth === monthStr || (targetPeriodYm && aPeriodYm === targetPeriodYm)));
          if ((isUuidMatch || isRowMatch || isContractorMonthMatch) && k && !handledKeys.has(k)) {
            handledKeys.add(k);
            clearProactiveAlert(a);
          }
        }
      });

      (clientNoActionAlerts || []).forEach(na => {
        if (na.flagType === "expenseUnreconGaps") {
          const parsed = parseInfoAlertDetail(na.flagType, na.flagDetail);
          const naUuid = String(na.outgoingItemUuid || parsed?.outgoingItemUuid || "").trim();
          const naPeriodYm = normYm(na.periodYm || parsed?.periodYm || parsed?.month);
          const naRowNum = parsed?.rowNum || parsed?.outgoingsRow;
          const naContractor = String(parsed?.contractor || "").trim().toLowerCase();
          const naMonth = String(parsed?.month || "").trim().toLowerCase();
          const id = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
          const sameYmOk = !targetPeriodYm || !naPeriodYm || naPeriodYm === targetPeriodYm;
          const sameMonthOk = !monthStr || !naMonth || naMonth === monthStr;
          const isUuidMatch = Boolean(targetOutgoingUuid && naUuid && targetOutgoingUuid === naUuid && sameYmOk);
          const isRowMatch = Boolean(!naUuid && targetRowNum && Number(naRowNum) === targetRowNum && sameMonthOk);
          const isContractorMonthMatch = Boolean((!targetOutgoingUuid || !naUuid) && contractorName && monthStr && naContractor === contractorName && (naMonth === monthStr || (targetPeriodYm && naPeriodYm === targetPeriodYm)));
          if ((isUuidMatch || isRowMatch || isContractorMonthMatch) && id && !handledKeys.has(id)) {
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
    if (isReadOnly) return;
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
      if (!data.success) { setAcceptError(cleanErr(data.error || "Bulk ignore failed")); return; }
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
      setAcceptError(cleanErr(`Bulk ignore error: ${err.message}`));
    } finally {
      setBulkSubmitting(false);
    }
  };

  const bulkCreateTasks = async () => {
    if (isReadOnly) return;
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
      if (!data.success) { setAcceptError(cleanErr(data.error || "Bulk task creation failed")); return; }

      if (snoozedUntil) {
        recordRecentCustomSnooze(snoozedUntil, { userEmail: effectiveUserEmail });
      }

      const resultsArr = Array.isArray(data.results) ? data.results : null;
      const succeededAlerts = resultsArr
        ? alerts.filter((a, idx) => {
            const byHash = a?.fingerprintHash ? resultsArr.find((r) => r?.fingerprintHash === a.fingerprintHash) : null;
            const r = byHash || (resultsArr.length === alerts.length ? resultsArr[idx] : null);
            return Boolean(r && !r.error);
          })
        : alerts;
      if (resultsArr && succeededAlerts.length === 0) {
        const firstErr = resultsArr.find((r) => r?.error)?.error;
        throw new Error(firstErr || "Failed to snooze selected alerts.");
      }

      const hashesToRemove = new Set(succeededAlerts.map(a => getDiscrepancyAlertIdentityKey(a)));
      const updatedAlerts = clientAlerts.filter(a => !hashesToRemove.has(getDiscrepancyAlertIdentityKey(a)));

      if (sessionId) {
        setProcessedAlerts(prev => new Set([...prev, ...hashesToRemove]));
        const alertIds = succeededAlerts.flatMap(a => buildAlertRemovalIds(a));
        fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "remove_alert", sessionId, alertIds }),
        }).catch(() => { });
      }

      const countDeltas = {};
      for (const a of succeededAlerts) {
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

      const tasksAdded = succeededAlerts.length;
      setSnoozedTaskCount(prev => prev + tasksAdded);
      refreshTaskCount?.(true);

      const snoozeFb = formatSnoozeFeedback({ snoozedUntil, count: tasksAdded });
      setBulkSelected(new Set());
      setBulkMode(false);
      setShowBulkTaskModal(false);
      setBulkTaskNote("");
      setBulkTaskSnoozeDate(computeSnoozePresetIso("1_week").slice(0, 10));
      setBulkTaskSnoozeTime("07:00");

      await animateAlertExit(succeededAlerts, {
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
      setAcceptError(cleanErr(`Bulk snooze error: ${err.message}`));
    } finally {
      setBulkSubmitting(false);
    }
  };

  const bulkResolveInfo = async () => {
    if (isReadOnly) return;
    const alerts = clientNoActionAlerts.filter(a => infoBulkSelected.has(a.fingerprintHash || `${a.flagType}-${a.flagDetail || ""}`));
    if (!alerts.length) return;
    try {
      setInfoBulkSubmitting(true);
      if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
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
    if (isReadOnly) return;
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

      for (let i = 0; i < alerts.length; i += 5) {
        const chunk = alerts.slice(i, i + 5);
        const chunkResults = await Promise.all(
          chunk.map(async (na) => {
            try {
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
              const data = await res.json().catch(() => ({}));
              return { na, data: res.ok ? data : { success: false, error: data?.error } };
            } catch (err) {
              return { na, data: { success: false, error: err?.message } };
            }
          })
        );
        for (const { na, data } of chunkResults) {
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
      setAcceptError(cleanErr(`Bulk snooze error: ${err.message}`));
    } finally {
      setInfoBulkSubmitting(false);
    }
  };

  const bulkAcknowledgeProactive = async () => {
    if (isReadOnly) return;
    const alerts = proactiveAlerts.filter(a => proactiveBulkSelected.has(getProactiveAlertBulkKey(a)));
    if (!alerts.length) return;
    const alertKeys = alerts.map(a => a.alertKey).filter(Boolean);
    let exitHandle = null;
    try {
      setProactiveBulkSubmitting(true);
      if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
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
        writeScopedLocalCache("pulse_cached_proactive_alerts", currentUser, remaining);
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
    if (isReadOnly) return;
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
      for (let i = 0; i < alerts.length; i += 5) {
        const chunk = alerts.slice(i, i + 5);
        const chunkResults = await Promise.all(
          chunk.map(async (alert) => {
            try {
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
              const data = await res.json().catch(() => ({}));
              return { alert, data: res.ok ? data : { success: false, error: data?.error } };
            } catch (err) {
              return { alert, data: { success: false, error: err?.message } };
            }
          })
        );
        for (const { alert, data } of chunkResults) {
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
            writeScopedLocalCache("pulse_cached_proactive_alerts", currentUser, remaining);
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
      setAcceptError(cleanErr(`Bulk snooze error: ${err.message}`));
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
    if (isReadOnly) return;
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

      const resultsArr = Array.isArray(data.results) ? data.results : null;
      const succeededAlerts = resultsArr
        ? alerts.filter((a, idx) => {
            const byHash = a?.fingerprintHash ? resultsArr.find((r) => r?.fingerprintHash === a.fingerprintHash) : null;
            const r = byHash || (resultsArr.length === alerts.length ? resultsArr[idx] : null);
            return Boolean(r && !r.error);
          })
        : alerts;
      if (resultsArr && succeededAlerts.length === 0) {
        const firstErr = resultsArr.find((r) => r?.error)?.error;
        throw new Error(firstErr || "Failed to snooze selected alerts.");
      }

      const countCreated = succeededAlerts.length;
      succeededAlerts.forEach(a => markProactiveAlertDismissed?.(a, a.rowIndex));
      const snoozeFb = formatSnoozeFeedback({ snoozedUntil: snoozedUntilIso, count: countCreated });

      const selectedBulkKeys = new Set(succeededAlerts.map(a => getProactiveAlertBulkKey(a)).filter(Boolean));
      setSnoozedTaskCount(prev => prev + countCreated);
      refreshTaskCount?.(true);
      setProactiveBulkSelected(new Set());
      setProactiveBulkMode(false);

      await animateAlertExit(succeededAlerts, {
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
            writeScopedLocalCache("pulse_cached_proactive_alerts", currentUser, remaining);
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
      setAcceptError(cleanErr(`Bulk snooze error: ${err.message}`));
    } finally {
      setProactiveBulkSubmitting(false);
    }
  };

  const getActionableDetail = (alert) => {
    const type = alert.flagType || alert.alertType || alert.type || "";
    if (type.startsWith("expense") || type === "contractorsDashboardDiscr" || type === "passThroughDashboardDiscr") {
      const flags = alert.data?.flags || [];
      const isMissing = String(flags[0] || "").trim() === "1";
      if (isMissing) return "Missing expense";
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
      <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#888", marginTop: "6px" }}>
        {alert.firstSeen ? `First seen: ${formatSeenTimestamp(alert.firstSeen)}` : ""}
        {alert.firstSeen && alert.lastSeen ? " · " : ""}
        {alert.lastSeen ? `Last seen: ${formatSeenTimestamp(alert.lastSeen)}` : ""}
      </div>
    ) : null;

    const ignoreBanner = alert.previousIgnoreReason ? (
      <div style={{ backgroundColor: "#fef3c7", color: "#92400e", padding: "8px 10px", borderRadius: "6px", fontSize: "var(--pma-text-xs, 11px)", marginTop: "8px", border: "1px solid #fde68a", pointerEvents: "auto" }}>
        <strong>⚠ Previously ignored:</strong> {alert.previousIgnoreReason.ignoreReason || "No reason provided"}
        <div style={{ marginTop: "4px", color: "#b45309" }}>
          <em>Resurfaced: {alert.previousIgnoreReason.changeReason}</em>
        </div>
      </div>
    ) : null;

    const ft = alert.flagType || alert.alertType || "";
    const isAppDiscr = ft === "crmConfAppDiscr" || ft === "crmPipeAppDiscr";
    const isDashDiscr = ft === "crmPipeDashDiscr" || ft === "crmConfDashDiscr";

    const alertClientInfo = getClientInfoForAlert(alert, alert?.clientName || selectedClient?.clientName);
    const alertCurrencySym = alertClientInfo?.currencySymbol || selectedClient?.currencySymbol || "£";
    const alertThousandsSep = alertClientInfo?.thousandsSeparator || selectedClient?.thousandsSeparator || (alertCurrencySym === "€" ? "." : ",");
    const fmtAlertMoney = (val) => formatMoneyUtil(val, Number(val) % 1 === 0 ? 0 : 2, alertCurrencySym, alertThousandsSep);
    const fmtAlertMoney2 = (val) => formatMoneyUtil(val, 2, alertCurrencySym, alertThousandsSep);

    if (isAppDiscr) {
      const sd = alert.data?.sheetData || [];
      const client = String(sd[0] || alert.data?.crmData?.[1] || alert.options?.[0]?.jobRowsData?.[0]?.client || "").trim() || NO_CLIENT_NAME_LABEL;
      const job = sd[1] || "";
      const code = sd[2] || "";
      const revVal = sd[3] !== undefined && sd[3] !== null && String(sd[3]).trim() !== "" ? parseMoneyUtil(sd[3], alertThousandsSep) : null;
      const rev = revVal !== null && Number.isFinite(revVal) ? fmtAlertMoney(revVal) : (sd[3] ? `${alertCurrencySym}${sd[3]}` : "");
      const start = sd[5] || ""; const end = sd[6] || "";
      const likely = sd[7] || "";
      const isPipeline = ft === "crmPipeAppDiscr";
      const isMismatch = alert.subType === "field_mismatch";
      return (
        <div className="pma-alert-card-body" style={{ pointerEvents: "none", width: "100%", minWidth: 0, maxWidth: "100%", overflowWrap: "anywhere" }}>
          <div className="pma-alert-card-title" style={{ fontWeight: "600", fontSize: "var(--pma-text-md, 14px)", color: "#0f172a", display: "flex", alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap", gap: "6px", wordBreak: "break-word" }}>
            <span style={{ wordBreak: "break-word", flex: "1 1 auto" }}>{client}{job ? ` - ${job}` : ""}</span>
            {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(ft) && <AdminBadge show={clientHasManager} />}
          </div>
          {code && <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", marginTop: "2px", wordBreak: "break-word" }}>Code: {code}</div>}
          {rev && <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", wordBreak: "break-word" }}>Revenue: {rev}</div>}
          {(start || end) && <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", wordBreak: "break-word" }}>Dates: {start}{end ? ` → ${end}` : ""}</div>}
          {isPipeline && likely && <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", wordBreak: "break-word" }}>Likelihood: {formatLikelihood(likely)}</div>}
          {isMismatch ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#d97706", marginTop: "4px", wordBreak: "break-word" }}>
              ⚠ Field mismatch: {(alert.mismatchFields || []).join(", ")}
            </div>
          ) : (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#c62828", marginTop: "4px", wordBreak: "break-word" }}>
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
      const client = String(cd[0] || alert.data?.sheetData?.[1] || alert.options?.[0]?.jobRowsData?.[0]?.client || "").trim() || NO_CLIENT_NAME_LABEL;
      const job = cd[1] || "";
      const code = cd[2] || "";
      const revVal = cd[3] !== undefined && cd[3] !== null && String(cd[3]).trim() !== "" ? parseMoneyUtil(cd[3], alertThousandsSep) : null;
      const rev = revVal !== null && Number.isFinite(revVal) ? fmtAlertMoney(revVal) : (cd[3] ? `${alertCurrencySym}${cd[3]}` : "");
      const start = cd[5] || ""; const end = cd[6] || ""; const likely = cd[7] || "";
      const isMismatch = alert.subType === "field_mismatch";
      const isPipeline = ft === "crmPipeDashDiscr";
      const mismatchFields = alert.mismatchFields || [];
      return (
        <div className="pma-alert-card-body" style={{ pointerEvents: "none", width: "100%", minWidth: 0, maxWidth: "100%", overflowWrap: "anywhere" }}>
          <div className="pma-alert-card-title" style={{ fontWeight: "600", fontSize: "var(--pma-text-md, 14px)", color: "#0f172a", display: "flex", alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap", gap: "6px", wordBreak: "break-word" }}>
            <span style={{ wordBreak: "break-word", flex: "1 1 auto" }}>{client}{job ? ` - ${job}` : ""}</span>
            {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(ft) && <AdminBadge show={clientHasManager} />}
          </div>
          {code && <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", marginTop: "2px", wordBreak: "break-word" }}>Code: {code}</div>}
          {rev && <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", wordBreak: "break-word" }}>Revenue: {rev}</div>}
          {(start || end) && <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", wordBreak: "break-word" }}>Dates: {start}{end ? ` → ${end}` : ""}</div>}
          {isPipeline && likely && <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", wordBreak: "break-word" }}>Likelihood: {formatLikelihood(likely)}</div>}
          {isMismatch ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#d97706", marginTop: "4px", wordBreak: "break-word" }}>
              ⚠ Field mismatch: {mismatchFields.join(", ")}
            </div>
          ) : (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#c62828", marginTop: "4px", wordBreak: "break-word" }}>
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
      else if (inv.amount) amt = parseMoneyUtil(inv.amount, alertThousandsSep);
      else if (acct[2] || acct[3]) amt = parseMoneyUtil(acct[3] || acct[2], alertThousandsSep);

      const vatIncluded = inv.vatIncluded !== undefined ? inv.vatIncluded : (parseFloat(String(acct[4] || "0")) || 0);
      const vatLabel = vatIncluded && Math.abs(vatIncluded) > 0.005 ? " +VAT" : " (no VAT)";
      const formattedAmt = amt !== null && Number.isFinite(amt) ? fmtAlertMoney2(amt) : "";
      const detectedRech = resolveEffectiveAlertRechargedAmount({ ...alert, summary: inv }, { isCreditNote: isCn });
      const signedRech = isCn ? -Math.abs(detectedRech) : Math.abs(detectedRech);
      const amtExclRech = amt !== null && Number.isFinite(amt) && Math.abs(detectedRech) > 0.005
        ? Math.round((amt - signedRech) * 100) / 100
        : null;

      const title = clientName && invDesc
        ? `${clientName} - ${invDesc}`
        : (clientName ? `${clientName}${invNo ? ` - ${isCn ? "Credit note" : "Invoice"} #${invNo}` : ""}` : (invNo ? `${isCn ? "Credit note" : "Invoice"} #${invNo}` : (isCn ? "Credit note" : "Invoice")));

      const isMissing = String(flags[0] || "").trim() === "1";
      const invFlagNames = [null, "Client mismatch", "Amount mismatch", isCn ? "Issue date mismatch" : "Sent date mismatch", null, "Pay date mismatch", "Status mismatch"];
      const activeMismatches = flags.map((v, i) => String(v || "").trim() === "1" && invFlagNames[i] ? invFlagNames[i] : null).filter(Boolean);

      return (
        <div className="pma-alert-card-body" style={{ pointerEvents: "none", width: "100%", minWidth: 0, maxWidth: "100%", overflowWrap: "anywhere" }}>
          <div className="pma-alert-card-title" style={{ fontWeight: "600", fontSize: "var(--pma-text-md, 14px)", color: "#0f172a", display: "flex", alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap", gap: "6px", wordBreak: "break-word" }}>
            <span style={{ wordBreak: "break-word", flex: "1 1 auto" }}>{title}</span>
            {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(ft) && <AdminBadge show={clientHasManager} />}
          </div>
          {invNo && (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", marginTop: "2px", wordBreak: "break-word", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <span>{isCn ? "Credit note number:" : "Invoice number:"} {String(invNo).startsWith("#") ? invNo : `#${invNo}`}</span>
              {isCn && (
                <span style={{
                  fontSize: "var(--pma-text-2xs, 10.5px)",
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
                  fontSize: "var(--pma-text-2xs, 10.5px)",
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
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", wordBreak: "break-word", display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
              <span>Amount: {formattedAmt}{vatLabel}</span>
              {Math.abs(detectedRech) > 0.005 && (
                <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: "600", background: "#dbeafe", color: "#1d4ed8", padding: "1px 6px", borderRadius: "10px" }}>
                  Incl. {detectedRech > 0 ? `+${fmtAlertMoney2(detectedRech)}` : fmtAlertMoney2(detectedRech)} recharged
                </span>
              )}
              {amtExclRech !== null && (
                <span style={{ color: "#334155", fontWeight: "600" }}>
                  Excl. recharged: {fmtAlertMoney2(amtExclRech)}
                </span>
              )}
            </div>
          )}
          {(sentDate || datePaid) && (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", wordBreak: "break-word" }}>
              {sentDate && datePaid
                ? `Dates: ${isCn ? "Issued" : "Sent"} ${sentDate} → ${isCn ? "Applied" : "Paid"} ${datePaid}`
                : (sentDate ? `${isCn ? "Issue date:" : "Sent date:"} ${sentDate}` : `Paid date: ${datePaid}`)}
            </div>
          )}
          {isCn && allocatedInvNums.length > 0 && (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#9f1239", wordBreak: "break-word" }}>
              Allocated to: {allocatedInvNums.map(n => `#${String(n).replace(/^#/, "")}`).join(", ")}
            </div>
          )}
          {status && (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", wordBreak: "break-word" }}>
              Status: {status}
            </div>
          )}
          {isMissing ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#c62828", marginTop: "4px", wordBreak: "break-word", display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
              <span>{isCn ? "Credit note in accounting - not in Pulse confirmed jobs" : "In accounting - not in Pulse confirmed jobs"}</span>
              {alert.missingInvoiceAutoMatchExcluded && (
                <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: "600", background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a", padding: "1px 7px", borderRadius: "10px" }}>
                  Manual review (missing invoices excluded)
                </span>
              )}
            </div>
          ) : activeMismatches.length > 0 ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#d97706", marginTop: "4px", wordBreak: "break-word" }}>
              ⚠ Field mismatch: {activeMismatches.join(", ")}
            </div>
          ) : detailSub ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#d97706", marginTop: "4px", wordBreak: "break-word" }}>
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
      else if (exp.amount) amt = parseMoneyUtil(exp.amount, alertThousandsSep);
      else if (acct[2]) amt = parseMoneyUtil(acct[2], alertThousandsSep);

      const vatVal = parseMoneyUtil(exp.vatAmount || acct[8] || 0, alertThousandsSep) || 0;
      const vatLabel = vatVal > 0 ? " +VAT" : " (no VAT)";
      const formattedAmt = amt !== null && Number.isFinite(amt) ? fmtAlertMoney2(amt) : "";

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
        <div className="pma-alert-card-body" style={{ pointerEvents: "none", width: "100%", minWidth: 0, maxWidth: "100%", overflowWrap: "anywhere" }}>
          <div className="pma-alert-card-title" style={{ fontWeight: "600", fontSize: "var(--pma-text-md, 14px)", color: "#0f172a", display: "flex", alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap", gap: "6px", wordBreak: "break-word" }}>
            <span style={{ wordBreak: "break-word", flex: "1 1 auto" }}>{title}</span>
            {expSourceInfo.isNonBill && (
              <span
                title={expSourceInfo.whereToFindHint}
                style={{
                  background: "#fef3c7",
                  color: "#92400e",
                  border: "1px solid #fcd34d",
                  fontSize: "var(--pma-text-2xs, 10.5px)",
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
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", marginTop: "2px", wordBreak: "break-word", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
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
                  fontSize: "var(--pma-text-2xs, 10.5px)",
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
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", marginTop: !reference || reference === "-" ? "2px" : 0, wordBreak: "break-word" }}>
              Amount: {formattedAmt}{vatLabel}
            </div>
          )}
          {(date || datePaid) && (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", wordBreak: "break-word" }}>
              {date && datePaid && date !== datePaid ? `Dates: ${date} → Paid ${datePaid}` : (date ? `Date: ${date}` : `Paid date: ${datePaid}`)}
            </div>
          )}
          {accountName && (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", wordBreak: "break-word" }}>
              Category: {accountName}
            </div>
          )}
          {status && (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", wordBreak: "break-word" }}>
              Status: {status}
            </div>
          )}
          {isMissing ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#c62828", marginTop: "4px", wordBreak: "break-word" }}>
              In accounting - not in Pulse confirmed jobs
            </div>
          ) : activeExpMismatches.length > 0 ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#d97706", marginTop: "4px", wordBreak: "break-word" }}>
              ⚠ Field mismatch: {activeExpMismatches.join(", ")}
            </div>
          ) : detailSub ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#d97706", marginTop: "4px", wordBreak: "break-word" }}>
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
      <div className="pma-alert-card-body" style={{ pointerEvents: "none", width: "100%", minWidth: 0, maxWidth: "100%", overflowWrap: "anywhere" }}>
        <div className="pma-alert-card-title" style={{ fontWeight: "600", fontSize: "var(--pma-text-md, 14px)", color: "#0f172a", display: "flex", alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap", gap: "6px", wordBreak: "break-word" }}>
          <span style={{ wordBreak: "break-word", flex: "1 1 auto" }}>{getAlertSummary(alert)}</span>
          {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(ft) && <AdminBadge show={clientHasManager} />}
        </div>
        {detailSub && <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#d97706", marginTop: "4px", wordBreak: "break-word" }}>⚠ {detailSub}</div>}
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

  const __surfaceCtx = {
    PROACTIVE_TYPE_LABELS,
    acceptError,
    acknowledgeProactiveAlert,
    acknowledgingKey,
    alertPriorityFilter,
    alertSearchQuery,
    alertTypeFilter,
    allClients,
    allClientsMap,
    analyzeNoActionFlag,
    applyQuickAdjustProactivePatch,
    applyingClassification,
    autoLogModalAlert,
    bulkAcknowledgeProactive,
    bulkAlsoIgnoreInInbox,
    bulkCreateTasks,
    bulkIgnore,
    bulkIgnoreReason,
    bulkMode,
    bulkResolveInfo,
    bulkReviewAfterDate,
    bulkSelected,
    bulkSubmitting,
    bulkTaskNote,
    bulkTaskSnoozeDate,
    bulkTaskSnoozeTime,
    classificationMsg,
    clientHasManager,
    clientProactiveAlertsList,
    clientsWithFlags,
    confirmOverrideCrmKey,
    copiedAutoLog,
    crmBlockFeedback,
    crmCorrectionFeedback,
    crmOverrideFeedback,
    closedMonthDateFeedback,
    currentUser,
    deleteExpenseTarget,
    deleteInvoiceTarget,
    exitingAlerts,
    expandedAutoLogAlerts,
    filteredGroupedInfoAlerts,
    filteredGroupedProactiveAlerts,
    filteredVisibleCount,
    freqLabel,
    getAlertNotesForItem,
    getBulkSelectedAlerts,
    getClientInfoForAlert,
    getFlagName,
    getGroupSectionHeader,
    groupedAlerts,
    handleApplyPLClassification,
    handleInfoAlertSnoozed,
    handleMarkNoActionResolved,
    handleOpenSnoozeModal,
    handleOutgoingsDeleted,
    handleOutgoingsMoved,
    handleProactiveAlertSnoozed,
    handleResolveCrmDataCorrection,
    handleResolveCrmOverride,
    handleResolveClosedMonthDateChange,
    handleResolveCrmSyncBlock,
    handleResolveSalaryForecast,
    handleSavePartPaidDate,
    handleTidyJobLayout,
    handleViewJobOrExpense,
    hasActiveAlertFilters,
    infoBulkCreateTasks,
    infoBulkMode,
    infoBulkSelected,
    infoBulkSubmitting,
    infoBulkTaskNote,
    infoBulkTaskSnoozeDate,
    infoBulkTaskSnoozeTime,
    invalidateCachedClientData,
    isAdmin,
    isSingleClientUser,
    loadProactiveAlerts,
    managedClient,
    markPipelineCopied,
    markingOverlapId,
    noActionAnalysis,
    noActionAnalysisLoading,
    onNavCommissions,
    onNavInvoices,
    onNavOutgoings,
    onNavPassThrough,
    openAlertNotesModal,
    openExpenseDetailsFromAlert,
    openInvoiceDetailsFromAlert,
    partPaidDates,
    partPaidMsg,
    presentAlertTypes,
    priorityTierCounts,
    proactiveBulkCreateTasks,
    proactiveBulkMode,
    proactiveBulkSelected,
    proactiveBulkSnooze,
    proactiveBulkSubmitting,
    proactiveBulkTaskNote,
    proactiveBulkTaskSnoozeDate,
    proactiveBulkTaskSnoozeTime,
    pulseUpdatedAlerts,
    refreshTaskCount,
    removeResolvedProactiveAlert,
    renderAlertContent,
    renderNotesPreviewAndButton,
    resolveOutgoingsAlerts,
    resolvedNoActionFlags,
    resolvingCrmBlock,
    resolvingCrmCorrection,
    resolvingCrmOverride,
    resolvingClosedMonthDate,
    resolvingSalaryForecast,
    retainerAlertResolution,
    retainerChangeSendDates,
    retainerSplitInvoice,
    salaryForecastMsg,
    salaryForecastStartDates,
    selectAlert,
    selectedClassifications,
    selectedClient,
    sessionId,
    setAcceptError,
    setActiveNav,
    setAlertPriorityFilter,
    setAlertSearchQuery,
    setAlertTypeFilter,
    setAutoLogModalAlert,
    setBulkAlsoIgnoreInInbox,
    setBulkIgnoreReason,
    setBulkMode,
    setBulkReviewAfterDate,
    setBulkSelected,
    setBulkTaskNote,
    setBulkTaskSnoozeDate,
    setBulkTaskSnoozeTime,
    setConfirmOverrideCrmKey,
    setCopiedAutoLog,
    setDeleteExpenseTarget,
    setDeleteInvoiceTarget,
    setExpandedAutoLogAlerts,
    setInfoBulkMode,
    setInfoBulkSelected,
    setInfoBulkTaskNote,
    setInfoBulkTaskSnoozeDate,
    setInfoBulkTaskSnoozeTime,
    setPartPaidDates,
    setProactiveAlerts,
    setProactiveBulkMode,
    setProactiveBulkSelected,
    setProactiveBulkTaskNote,
    setProactiveBulkTaskSnoozeDate,
    setProactiveBulkTaskSnoozeTime,
    setRetainerAlertResolution,
    setRetainerChangeSendDates,
    setRetainerSplitInvoice,
    setSalaryForecastStartDates,
    setScreen,
    setSelectedClassifications,
    setShowBulkIgnoreModal,
    setShowBulkTaskModal,
    setShowInfoBulkTaskModal,
    setShowProactiveBulkTaskModal,
    setViewingExpenseDetails,
    setViewingInvoiceDetails,
    setViewingJobTarget,
    setViewingOutgoingsTarget,
    setYeJournalModalTarget,
    showBulkIgnoreModal,
    showBulkTaskModal,
    showInfoBulkTaskModal,
    showProactiveBulkTaskModal,
    styles,
    tidyingAlertKey,
    totalVisibleAlertsCount,
    updatedPulseKeys,
    updatingPartPaid,
    viewingExpenseDetails,
    viewingInvoiceDetails,
    viewingJobTarget,
    viewingOutgoingsTarget,
    visibleNoActionAlerts,
    yeJournalModalTarget,
  };
  return <AlertSelectionSurfaceSection ctx={__surfaceCtx} />;
}

export { AdminBadge, KNOWN_PROACTIVE_TYPES };
