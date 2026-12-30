import React from "react";
import { getLondonTodayYmd } from "../utils/londonDate";
import Spinner from "./Spinner";
import DateInput from "./DateInput";
import TruncatedCode from "./TruncatedCode";
import CrmDataCorrectionAlertCard from "./CrmDataCorrectionAlertCard";
import CrmOverrideAlertCard from "./CrmOverrideAlertCard";
import ClosedMonthDateChangeAlertCard from "./alerts/ClosedMonthDateChangeAlertCard";
import UninvoicedRevenueQuickActions from "./UninvoicedRevenueQuickActions";
import ProactiveFinancialComparisonTable from "./alerts/ProactiveFinancialComparisonTable";
import ProactiveFinancialImpactNote from "./alerts/ProactiveFinancialImpactNote";
import ProactiveJobQuickActions from "./alerts/ProactiveJobQuickActions";
import OutgoingsGapQuickActions from "./alerts/OutgoingsGapQuickActions";
import AlertSnoozeMenu from "./alerts/AlertSnoozeMenu";
import AnimatedAlertExitWrapper from "./alerts/AnimatedAlertExitWrapper";
import UnallocatedCreditNoteCard from "./alerts/UnallocatedCreditNoteCard";
import UnlinkedCommissionPayeeCard from "./alerts/UnlinkedCommissionPayeeCard";
import PayableCommissionAlertCard from "./alerts/PayableCommissionAlertCard";
import StaleCarryoverAlertCard from "./cash/StaleCarryoverAlertCard";
import FixedDepreciationActualsAlertCard from "./expenses/FixedDepreciationActualsAlertCard";
import RetainerCreditAdjustedAlertCard from "./alerts/RetainerCreditAdjustedAlertCard";
import { useAuth } from "../hooks/useAuth";
import { useModalEscape } from "../hooks/useModalEscape";
import { ToastBottomOffsetReserve } from "./ToastHost";
import { toast } from "../utils/toastManager";
import { canUserOverrideCrm } from "../utils/crmSyncPermissions";
import { classifyRetroactiveOutgoingsYeJournalLink } from "../utils/yeJournalHelpers";
import { resolveProactiveJobTypeLabel } from "../utils/proactiveFinancialImpact";
import { getDiscrepancyAlertIdentityKey, getProactiveAlertIdentityKey } from "../utils/alertIdentityKeys";
import { collectAlertExitKeys, getAlertExitState } from "../utils/alertExitAnimation";
import { KNOWN_PROACTIVE_ALERT_TYPES, getProactiveAlertBulkKey, stripRowInfo, sanitizeSpreadsheetTerms, parseRetroactiveOutgoingsDetail, parseUnreceivedExpensesDetail, parseStaleExpenseDetail, parseInfoAlertDetail, resolveInfoAlertClientJob, getInfoCardTitle, getProactiveCardTitle, filterAnalysisResultsForAlert, getNoActionAnalysisBanner, getCleanPLCategoryName, getAlertJobTarget, formatSeenTimestamp, formatAlertNoteDate, parseRevenueMismatchDetail, parseDirectCostsMismatchDetail, toInputDateFormat, parseSheetDate, toSheetDateFormat, isNoEndDateSentinel, formatJobEndDateDisplay, isCreditNoteAlert, formatSignedGbp } from "../utils/helpers";

const KNOWN_PROACTIVE_TYPES = KNOWN_PROACTIVE_ALERT_TYPES;

export default function NonAdminAlertListView({
  styles,
  sessionId,
  groupedAlerts,
  groupedInfoAlerts,
  groupedProactiveAlerts,
  getGroupSectionHeader,
  getFlagName,
  PROACTIVE_TYPE_LABELS,
  renderAlertContent,
  selectAlert,
  selectedClient,
  setActiveNav,
  onNavInvoices,
  onNavOutgoings,
  onNavPassThrough,
  onNavCommissions,
  resolvedNoActionFlags,
  noActionAnalysis,
  noActionAnalysisLoading,
  analyzeNoActionFlag,
  handleMarkNoActionResolved,
  openCreateTaskModal,
  openSnoozeModal,
  openAlertNotesModal,
  getAlertNotesForItem,
  clientsWithFlags,
  allClientsMap,
  allClients = [],
  managedClient = null,
  setRetainerAlertResolution,
  setRetainerMoveInvoice,
  setRetainerSplitInvoice,
  setRetainerChangeSendDates,
  acknowledgeProactiveAlert,
  onRemoveResolvedProactiveAlert,
  onUpdateProactiveAlert,
  acknowledgingKey,
  exitingAlerts = null,
  exitingAlertKeys = new Set(),
  updatedPulseKeys = new Set(),
  onPulseUpdatedAlert,
  freqLabel,
  totalVisibleAlertsCount,
  onViewJob,
  onViewInvoiceDetails,
  onViewExpenseDetails,
  onDeleteInvoice,
  onDeleteExpense,
  onReviewYeJournals,
  proactiveBulkMode = false,
  proactiveBulkSelected = new Set(),
  setProactiveBulkSelected,
  proactiveBulkSubmitting = false,
  bulkAcknowledgeProactive,
  proactiveBulkSnooze,
  onOpenProactiveBulkTaskModal,
  refreshTaskCount,
  onSnoozeInfoAlert,
  onSnoozeProactiveAlert
}) {
  const [selectedClassifications, setSelectedClassifications] = React.useState({});
  const [applyingClassification, setApplyingClassification] = React.useState({});
  const [classificationMsg, setClassificationMsg] = React.useState({});
  const [expandedAutoLogAlerts, setExpandedAutoLogAlerts] = React.useState({});
  const [autoLogModalAlert, setAutoLogModalAlert] = React.useState(null);

  useModalEscape(Boolean(autoLogModalAlert), () => setAutoLogModalAlert(null));
  const [copiedAutoLog, setCopiedAutoLog] = React.useState(false);
  const [partPaidDates, setPartPaidDates] = React.useState({});
  const [updatingPartPaid, setUpdatingPartPaid] = React.useState({});
  const [partPaidMsg, setPartPaidMsg] = React.useState({});
  const [salaryForecastStartDates, setSalaryForecastStartDates] = React.useState({});
  const [resolvingSalaryForecast, setResolvingSalaryForecast] = React.useState({});
  const [salaryForecastMsg, setSalaryForecastMsg] = React.useState({});
  const [resolvingCrmBlock, setResolvingCrmBlock] = React.useState({});
  const [confirmOverrideCrmKey, setConfirmOverrideCrmKey] = React.useState(null);
  const [crmBlockFeedback, setCrmBlockFeedback] = React.useState({});
  const { user } = useAuth();
  const [resolvingCrmCorrection, setResolvingCrmCorrection] = React.useState({});
  const [crmCorrectionFeedback, setCrmCorrectionFeedback] = React.useState({});
  const [resolvingCrmOverride, setResolvingCrmOverride] = React.useState({});
  const [crmOverrideFeedback, setCrmOverrideFeedback] = React.useState({});
  const [resolvingClosedMonthDate, setResolvingClosedMonthDate] = React.useState({});
  const [closedMonthDateFeedback, setClosedMonthDateFeedback] = React.useState({});

  const handleResolveClosedMonthDateChange = async (alert, payload = {}) => {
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
        if (typeof onRemoveResolvedProactiveAlert === "function") {
          onRemoveResolvedProactiveAlert(alert.alertKey, alert.rowIndex);
        } else if (typeof acknowledgeProactiveAlert === "function") {
          acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex);
        }
      } else {
        setClosedMonthDateFeedback((prev) => ({
          ...prev,
          [alertKey]: { type: "info", text: sanitizeSpreadsheetTerms(data.message || "Updated.") },
        }));
      }
    } catch (err) {
      setClosedMonthDateFeedback((prev) => ({
        ...prev,
        [alertKey]: { type: "error", text: sanitizeSpreadsheetTerms(err.message || "Request failed.") },
      }));
    } finally {
      setResolvingClosedMonthDate((prev) => ({ ...prev, [alertKey]: null }));
    }
  };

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
        if (typeof onRemoveResolvedProactiveAlert === "function") {
          onRemoveResolvedProactiveAlert(alert.alertKey, alert.rowIndex);
        } else if (typeof acknowledgeProactiveAlert === "function") {
          acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex);
        }
      } else {
        setCrmOverrideFeedback(prev => ({
          ...prev,
          [alertKey]: { type: "info", text: sanitizeSpreadsheetTerms(data.message || "Updated.") },
        }));
      }
    } catch (err) {
      setCrmOverrideFeedback(prev => ({
        ...prev,
        [alertKey]: { type: "error", text: sanitizeSpreadsheetTerms(err.message || "Request failed.") },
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
        if (typeof onRemoveResolvedProactiveAlert === "function") {
          onRemoveResolvedProactiveAlert(alert.alertKey, alert.rowIndex);
        } else if (typeof acknowledgeProactiveAlert === "function") {
          acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex);
        }
      } else if (data.requiresClosedMonthConfirm) {
        setCrmCorrectionFeedback(prev => ({
          ...prev,
          [alertKey]: {
            type: "info",
            text: sanitizeSpreadsheetTerms(data.message || "Selected dates fall in a closed month."),
            requiresClosedMonthConfirm: true,
            closedMonthLabel: data.closedMonthLabel || "",
          },
        }));
      } else {
        setCrmCorrectionFeedback(prev => ({
          ...prev,
          [alertKey]: { type: "info", text: sanitizeSpreadsheetTerms(data.message || "Updated.") },
        }));
      }
    } catch (err) {
      setCrmCorrectionFeedback(prev => ({
        ...prev,
        [alertKey]: { type: "error", text: sanitizeSpreadsheetTerms(err.message || "Request failed.") },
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
        if (typeof onRemoveResolvedProactiveAlert === "function") {
          onRemoveResolvedProactiveAlert(alert.alertKey, alert.rowIndex);
        } else if (typeof acknowledgeProactiveAlert === "function") {
          acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex);
        }
      } else if (data.stillBlocked) {
        setCrmBlockFeedback(prev => ({
          ...prev,
          [alertKey]: { type: "info", text: sanitizeSpreadsheetTerms(data.message || "CRM sync is still outside the ±25% limit.") },
        }));
      } else {
        setCrmBlockFeedback(prev => ({
          ...prev,
          [alertKey]: { type: "info", text: sanitizeSpreadsheetTerms(data.message || "CRM sync retry triggered.") },
        }));
      }
    } catch (err) {
      setCrmBlockFeedback(prev => ({
        ...prev,
        [alertKey]: { type: "error", text: sanitizeSpreadsheetTerms(err.message || "Request failed.") },
      }));
    } finally {
      setResolvingCrmBlock(prev => ({ ...prev, [alertKey]: null }));
    }
  };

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

  const handleApplyPLClassification = async (alert) => {
    if (user?.isReadOnly) return;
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
        if (typeof onRemoveResolvedProactiveAlert === "function") {
          onRemoveResolvedProactiveAlert(alert.alertKey, alert.rowIndex, {
            kind: "actioned",
            label: "Applied",
            toastMessage: "P&L category mapped",
          });
        } else if (typeof acknowledgeProactiveAlert === "function") {
          acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex, {
            kind: "actioned",
            label: "Applied",
            toastMessage: "P&L category mapped",
          });
        }
      }, 250);
    } catch (err) {
      setClassificationMsg(prev => ({ ...prev, [alertKey]: `Error: ${sanitizeSpreadsheetTerms(err.message || "Failed to classify category")}` }));
    } finally {
      setApplyingClassification(prev => ({ ...prev, [alertKey]: false }));
    }
  };

  const handleSavePartPaidDate = async (alert) => {
    if (user?.isReadOnly) return;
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
      onPulseUpdatedAlert?.(alert);
      toast.success("Expected payment date updated", {
        id: "alert-action-feedback",
        duration: 3000,
      });
    } catch (err) {
      setPartPaidMsg(prev => ({ ...prev, [alertKey]: `Error: ${sanitizeSpreadsheetTerms(err.message || "Failed to update date")}` }));
    } finally {
      setUpdatingPartPaid(prev => ({ ...prev, [alertKey]: false }));
    }
  };

  const handleResolveSalaryForecast = async (alert, resolutionAction) => {
    if (user?.isReadOnly) return;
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

      if (sessionId && alertKey) {
        fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "remove_alert", sessionId, alertId: alertKey }),
        }).catch(() => { });
      }
      if (alertKey) {
        fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "resolve_proactive_alert",
            alertKey,
            rowIndex: alert.rowIndex,
            alertData: alert,
            ...(targetClientId ? { clientId: targetClientId } : {}),
            clientName,
            sessionId: sessionId || "",
            resolution: `Salary forecast mismatch resolved (${resolutionAction})`,
          }),
        })
          .then(async (resolveRes) => {
            const resolveData = await resolveRes.json().catch(() => ({}));
            if (!resolveRes.ok || resolveData?.success === false) {
              console.warn("resolve_proactive_alert failed:", resolveData?.error || resolveRes.status);
              toast.warning("Salary forecast updated, but the alert could not be cleared automatically.");
            }
          })
          .catch((resolveErr) => {
            console.warn("resolve_proactive_alert network error:", resolveErr?.message || resolveErr);
            toast.warning("Salary forecast updated, but the alert could not be cleared automatically.");
          });
      }

      const successLabel = resolutionAction === "zero_out"
        ? "✓ Zeroed out for month"
        : resolutionAction === "update_start_date"
          ? `✓ Start date moved to ${data.formattedStartDate || chosenStartDate}`
          : "✓ Confirmed to keep on forecast";
      setSalaryForecastMsg(prev => ({ ...prev, [alertKey]: successLabel }));

      setTimeout(() => {
        if (typeof onRemoveResolvedProactiveAlert === "function") {
          onRemoveResolvedProactiveAlert(alert.alertKey, alert.rowIndex, {
            kind: "actioned",
            label: "Updated",
            toastMessage: "Salary forecast updated",
          });
        } else if (typeof acknowledgeProactiveAlert === "function") {
          acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex, {
            kind: "actioned",
            label: "Updated",
            toastMessage: "Salary forecast updated",
          });
        }
      }, 250);
    } catch (err) {
      setSalaryForecastMsg(prev => ({ ...prev, [alertKey]: `Error: ${sanitizeSpreadsheetTerms(err.message || "Failed to update salary forecast item")}` }));
    } finally {
      setResolvingSalaryForecast(prev => ({ ...prev, [alertKey]: false }));
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "24px", minWidth: 0, maxWidth: "100%" }}>
      {/* 1. Actionable Groups */}
      {Object.keys(groupedAlerts).map((type) => {
        const groupAlerts = groupedAlerts[type];
        return (
          <div key={`act-${type}`}>
            <h3 style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: "bold", color: "#1976d2", margin: "0 0 10px 0" }}>
              {getGroupSectionHeader(type, groupAlerts)}
            </h3>
            <div style={{ display: "flex", flexDirection: "column", gap: 0, marginBottom: "-8px" }}>
              {(() => {
                const isInvoiceType = type === "invoiceDashboardDiscr";
                if (isInvoiceType) {
                  const drafts = groupAlerts
                    .filter(a => (a.summary?.status || "").toLowerCase() === "draft")
                    .sort((a, b) => parseInt(a.summary?.invoiceNo || 0) - parseInt(b.summary?.invoiceNo || 0));
                  const nonDrafts = groupAlerts
                    .filter(a => (a.summary?.status || "").toLowerCase() !== "draft")
                    .sort((a, b) => parseInt(a.summary?.invoiceNo || 0) - parseInt(b.summary?.invoiceNo || 0));
                  const renderSubList = (alerts, label) => alerts.length === 0 ? null : (
                    <div key={label} style={{ marginBottom: "16px", width: "100%", minWidth: 0, maxWidth: "100%" }}>
                      <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700", color: "#888", textTransform: "uppercase", letterSpacing: "0.05em", padding: "6px 0 6px" }}>
                        {label}
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 0, marginBottom: "-10px", width: "100%", minWidth: 0, maxWidth: "100%" }}>
                        {alerts.map((alert, idx) => {
                          const selKey = getDiscrepancyAlertIdentityKey(alert, idx);
                          const exitState = getAlertExitState(exitingAlerts || exitingAlertKeys, alert, selKey);
                          return (
                            <AnimatedAlertExitWrapper key={selKey} exitState={exitState} gapPx={10}>
                              {({ badge, cardExitStyle, cardClassName }) => (
                                <button
                                  className={`triage-btn pma-alert-card ${cardClassName}`}
                                  onClick={() => selectAlert(alert)}
                                  style={{
                                    ...styles.optionButton,
                                    display: "block",
                                    width: "100%",
                                    boxSizing: "border-box",
                                    textAlign: "left",
                                    padding: "14px 16px",
                                    border: "1px solid #cbd5e1",
                                    borderRadius: "8px",
                                    cursor: "pointer",
                                    backgroundColor: "#fff",
                                    fontSize: "var(--pma-text-base, 13px)",
                                    transition: "all 0.2s",
                                    ...cardExitStyle,
                                  }}
                                  onMouseEnter={(e) => { if (!exitState) { e.currentTarget.style.backgroundColor = "#f8fafc"; e.currentTarget.style.borderColor = "#2563eb"; } }}
                                  onMouseLeave={(e) => { if (!exitState) { e.currentTarget.style.backgroundColor = "#fff"; e.currentTarget.style.borderColor = "#cbd5e1"; } }}
                                >
                                  {renderAlertContent(alert)}
                                  {badge}
                                </button>
                              )}
                            </AnimatedAlertExitWrapper>
                          );
                        })}
                      </div>
                    </div>
                  );
                  return (
                    <div>
                      {renderSubList(nonDrafts, "Sent / non-draft")}
                      {renderSubList(drafts, "Draft")}
                      {selectedClient && (
                        <div style={{ display: "flex", justifyContent: "flex-start", marginTop: "8px" }}>
                          <button
                            className="triage-btn"
                            onClick={() => onNavInvoices ? onNavInvoices(selectedClient) : setActiveNav("invoices")}
                            style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "6px 14px", color: "#ea580c", borderColor: "#fdba74" }}
                          >
                            Assign invoices
                          </button>
                        </div>
                      )}
                    </div>
                  );
                }
                const isContractorExpenseGroup = type === "contractorsDashboardDiscr" || type === "expenseDashboardDiscr";
                const isPassThroughExpenseGroup = type === "passThroughDashboardDiscr";
                const isInvoiceGroup = type === "invoiceDashboardDiscr";
                return (
                  <>
                    {groupAlerts.map((alert, idx) => {
                      const selKey = getDiscrepancyAlertIdentityKey(alert, idx);
                      const exitState = getAlertExitState(exitingAlerts || exitingAlertKeys, alert, selKey);
                      return (
                        <AnimatedAlertExitWrapper key={selKey} exitState={exitState} gapPx={8}>
                          {({ badge, cardExitStyle, cardClassName }) => (
                            <button
                              className={`triage-btn pma-alert-card ${cardClassName}`}
                              onClick={() => selectAlert(alert)}
                              style={{
                                ...styles.optionButton,
                                display: "block",
                                width: "100%",
                                boxSizing: "border-box",
                                textAlign: "left",
                                padding: "14px 16px",
                                border: "1px solid #cbd5e1",
                                borderRadius: "8px",
                                cursor: "pointer",
                                backgroundColor: "#fff",
                                fontSize: "var(--pma-text-base, 13px)",
                                transition: "all 0.2s",
                                ...cardExitStyle,
                              }}
                              onMouseEnter={(e) => { if (!exitState) { e.currentTarget.style.backgroundColor = "#f8fafc"; e.currentTarget.style.borderColor = "#2563eb"; } }}
                              onMouseLeave={(e) => { if (!exitState) { e.currentTarget.style.backgroundColor = "#fff"; e.currentTarget.style.borderColor = "#cbd5e1"; } }}
                            >
                              {renderAlertContent(alert)}
                              {badge}
                            </button>
                          )}
                        </AnimatedAlertExitWrapper>
                      );
                    })}
                    {isContractorExpenseGroup && selectedClient && (
                      <div style={{ display: "flex", justifyContent: "flex-start", marginTop: "4px" }}>
                        <button
                          className="triage-btn"
                          onClick={() => onNavOutgoings ? onNavOutgoings(selectedClient) : setActiveNav("outgoings")}
                          style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "6px 14px", color: "#059669", borderColor: "#6ee7b7" }}
                        >
                          Assign contractor costs
                        </button>
                      </div>
                    )}
                    {isPassThroughExpenseGroup && selectedClient && (
                      <div style={{ display: "flex", justifyContent: "flex-start", marginTop: "4px" }}>
                        <button
                          className="triage-btn"
                          onClick={() => onNavPassThrough ? onNavPassThrough(selectedClient) : setActiveNav("passthrough")}
                          style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "6px 14px", color: "#059669", borderColor: "#6ee7b7" }}
                        >
                          Assign pass-through costs
                        </button>
                      </div>
                    )}
                    {isInvoiceGroup && selectedClient && (
                      <div style={{ display: "flex", justifyContent: "flex-start", marginTop: "4px" }}>
                        <button
                          className="triage-btn"
                          onClick={() => onNavInvoices ? onNavInvoices(selectedClient) : setActiveNav("invoices")}
                          style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "6px 14px", color: "#ea580c", borderColor: "#fdba74" }}
                        >
                          Assign invoices
                        </button>
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
          </div>
        );
      })}

      {/* 2. Informational Groups */}
      {Object.keys(groupedInfoAlerts).map(type => {
        const groupAlerts = (groupedInfoAlerts[type] || []).filter(na => {
          const alertId = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
          return (
            !resolvedNoActionFlags.has(alertId) &&
            (!na.fingerprintHash || !resolvedNoActionFlags.has(na.fingerprintHash)) &&
            (!na.id || !resolvedNoActionFlags.has(na.id)) &&
            (!na.flagDetail || !resolvedNoActionFlags.has(`${na.flagType}-${na.flagDetail}`))
          );
        });
        if (groupAlerts.length === 0) return null;
        return (
          <div key={`info-${type}`}>
            <h3 style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: "bold", color: "#1976d2", margin: "0 0 10px 0" }}>
              {getFlagName(type)}
            </h3>
            <div style={{ display: "flex", flexDirection: "column", gap: 0, marginBottom: "-10px" }}>
              {groupAlerts.map(na => {
                const alertId = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
                const isResolved = resolvedNoActionFlags.has(alertId);
                const isRichFlag = ["crmCopiedConfChecked", "crmCopiedConfUnchecked", "retainerInvoicesCreated", "retainerInvoicesDeleted", "crmCopiedConfDelete", "invoiceStaleUnsentChanges"].includes(na.flagType);
                const rawAnalysis = noActionAnalysis[alertId] || na.analysisResult;
                const isLoading = noActionAnalysisLoading[alertId];
                const displayedResults = filterAnalysisResultsForAlert(rawAnalysis?.results, na.flagDetail);
                const analysisBanner = getNoActionAnalysisBanner(na.flagType, displayedResults, rawAnalysis, false);
                const overallOk = analysisBanner.overallOk;
                const analysis = rawAnalysis ? { ...rawAnalysis, results: displayedResults, overallOk } : null;

                const parsed = parseInfoAlertDetail(na.flagType, na.flagDetail);
                const primaryResult = displayedResults[0] || null;
                const { client: displayClient, job: displayJob } = resolveInfoAlertClientJob(parsed, primaryResult);
                const displayProjectCode = parsed.projectCode || primaryResult?.projectCode || "";
                const displayJobType = parsed.jobType || primaryResult?.jobType || "";
                const displayInvoiceAmount = parsed.invoiceAmount || primaryResult?.invoiceAmount || "";
                const displayRevenue = parsed.revenue || primaryResult?.revenue || "";
                const displayDirectCosts = parsed.directCosts || primaryResult?.directCosts || "";
                const displayStartDate = parsed.startDate || primaryResult?.startDate || "";
                const rawDisplayEndDate = parsed.endDate || primaryResult?.endDate || "";
                const displayEndDate = rawDisplayEndDate ? formatJobEndDateDisplay(rawDisplayEndDate, rawDisplayEndDate) : "";
                const cardTitle = getInfoCardTitle(na, parsed, getFlagName, false);

                const exitState = getAlertExitState(exitingAlerts || exitingAlertKeys, na, alertId);
                const isExiting = Boolean(exitState);
                return (
                  <AnimatedAlertExitWrapper key={alertId} exitState={exitState} gapPx={10}>
                    {({ badge, cardExitStyle, cardClassName }) => (
                      <div className={`non-admin-alert-card pma-alert-card ${cardClassName}`} style={{
                        padding: "14px 16px",
                        borderRadius: "8px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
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
                          fontSize: "var(--pma-text-md, 14px)",
                          color: "#0f172a",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          flexWrap: "wrap",
                          gap: "8px",
                        }}>
                          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", minWidth: 0 }}>
                            <span>{cardTitle}</span>
                          </div>
                        </div>

                        <div style={{
                          fontSize: "var(--pma-text-sm, 12px)",
                          color: "#555",
                          display: "flex",
                          flexDirection: "column",
                          gap: "2px",
                          marginTop: "2px",
                        }}>
                          {parsed.tab && na.flagType !== "crmCopiedConfChecked" && na.flagType !== "invoiceStaleUnsentChanges" && <div><strong>Section:</strong> {sanitizeSpreadsheetTerms(parsed.tab === "Outgoings" ? "Expenses" : parsed.tab)}</div>}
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
                                    padding: "2px 7px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600",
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
                              {sanitizeSpreadsheetTerms(stripRowInfo(parsed.rawText))}
                            </div>
                          )}
                        </div>

                        {analysis && !isLoading && (
                          <div style={{ marginTop: "2px" }}>
                            <div style={{
                              padding: "6px 10px", borderRadius: "4px", marginBottom: "8px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600",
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
                                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#333", marginBottom: "4px" }}>
                                    {r.clientName && <span style={{ fontWeight: "400", color: "#666" }}>{r.clientName} - </span>}
                                    {r.contractor && !r.jobName && <span style={{ fontWeight: "600", color: "#333" }}>{r.contractor}</span>}
                                    {r.jobName || r.projectCode}
                                    {r.projectCode && r.jobName && <TruncatedCode code={r.projectCode} />}
                                    {r.periodLabel && <span style={{ fontWeight: "400", color: "#666", marginLeft: "6px" }}> - {r.periodLabel}</span>}
                                  </div>
                                )}
                                {r.message && (!r.checks || r.checks.length === 0) && (
                                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#666" }}>{sanitizeSpreadsheetTerms(stripRowInfo(r.message))}</div>
                                )}
                                {(r.checks || []).map((chk, ci) => (
                                  <div key={ci} style={{ fontSize: "var(--pma-text-sm, 12px)", color: chk.awaiting ? "#1e40af" : chk.ok ? "#2e7d32" : "#c62828", marginTop: "2px" }}>
                                    {sanitizeSpreadsheetTerms(stripRowInfo(chk.message || ""))}
                                  </div>
                                ))}
                              </div>
                            ))}
                          </div>
                        )}
                        {analysis && !analysis.success && (
                          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#c62828", marginTop: "4px" }}>Error: {sanitizeSpreadsheetTerms(analysis.error || "Analysis failed")}</div>
                        )}

                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginTop: "6px" }}>
                          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#888" }}>
                            {na.firstSeen ? `First seen: ${formatSeenTimestamp(na.firstSeen)}` : ""}
                            {na.firstSeen && na.lastSeen ? " · " : ""}
                            {na.lastSeen ? `Last seen: ${formatSeenTimestamp(na.lastSeen)}` : ""}
                          </div>
                          <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                            {isRichFlag && !analysis && !isLoading && (
                              <button className="triage-btn"
                                onClick={() => analyzeNoActionFlag(na)}
                                style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px" }}
                              >
                                Analyse
                              </button>
                            )}
                            {isRichFlag && isLoading && (
                              <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#888", padding: "4px 12px", display: "inline-flex", alignItems: "center", gap: "6px" }}><Spinner size={12} />Analysing…</span>
                            )}
                            {isRichFlag && analysis && !isLoading && (
                              <button className="triage-btn"
                                onClick={() => analyzeNoActionFlag(na)}
                                style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-xs, 11px)", padding: "4px 8px" }}
                              >
                                ↻ Re-run
                              </button>
                            )}
                            {(() => {
                              const cName = na.clientName || selectedClient?.clientName;
                              const clientInfo = getClientInfoForAlert(na, cName) || { clientName: cName };
                              const jobTarget = getAlertJobTarget(analysis ? { ...na, analysisResult: analysis } : na, true, clientInfo);
                              if (!jobTarget || !onViewJob) return null;
                              return (
                                <button
                                  className="triage-btn"
                                  onClick={() => onViewJob(jobTarget)}
                                  style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px", color: "#0284c7", borderColor: "#bae6fd" }}
                                  title={jobTarget.isOutgoings ? "View overhead expense details" : "View and edit job details in pop-up"}
                                >
                                  {jobTarget.isOutgoings ? "View expense" : "View job"}
                                </button>
                              );
                            })()}
                            <AlertSnoozeMenu
                              alert={na}
                              isProactive={false}
                              isInfo={true}
                              sessionId={sessionId}
                              isReadOnly={Boolean(user?.isReadOnly)}
                              refreshTaskCount={refreshTaskCount}
                              exitState={exitState}
                              onSnoozed={(_a, data, preset) => {
                                if (typeof onSnoozeInfoAlert === "function") onSnoozeInfoAlert(na, data, preset);
                              }}
                              onCustomTask={() => (openSnoozeModal || openCreateTaskModal)?.(na, false, true)}
                              buttonStyle={{ fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px" }}
                            />
                            {(() => {
                              const notes = getAlertNotesForItem ? getAlertNotesForItem(na) : [];
                              const latestNote = notes.length > 0 ? notes[notes.length - 1] : null;
                              return (
                                <>
                                  <button
                                    type="button"
                                    className="triage-btn"
                                    onClick={() => openAlertNotesModal?.(na, false, true)}
                                    style={{
                                      ...styles.buttonSecondary,
                                      fontSize: "var(--pma-text-sm, 12px)",
                                      padding: "4px 12px",
                                      color: notes.length > 0 ? "#4338ca" : "#475569",
                                      background: notes.length > 0 ? "#eef2ff" : "#ffffff",
                                      borderColor: notes.length > 0 ? "#c7d2fe" : "#cbd5e1",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {notes.length > 0 ? `Notes (${notes.length})` : "Notes"}
                                  </button>
                                  {latestNote && (
                                    <span
                                      role="button"
                                      tabIndex={0}
                                      onClick={() => openAlertNotesModal?.(na, false, true)}
                                      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") openAlertNotesModal?.(na, false, true); }}
                                      style={{
                                        fontSize: "var(--pma-text-xs, 11.5px)", color: "#4338ca", background: "#f5f3ff", border: "1px solid #e0e7ff",
                                        borderRadius: "5px", padding: "2px 8px", cursor: "pointer", maxWidth: "min(320px, 100%)", minWidth: 0, boxSizing: "border-box",
                                        overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                                      }}
                                      title={sanitizeSpreadsheetTerms(stripRowInfo(latestNote.text || ""))}
                                    >
                                      {latestNote.authorName || latestNote.author || latestNote.authorEmail ? `${latestNote.authorName || latestNote.author || latestNote.authorEmail}: ` : ""}
                                      {sanitizeSpreadsheetTerms(stripRowInfo(latestNote.text || ""))}
                                      {latestNote.timestamp || latestNote.createdAt ? ` · ${formatAlertNoteDate(latestNote.timestamp || latestNote.createdAt)}` : ""}
                                    </span>
                                  )}
                                </>
                              );
                            })()}
                            <button className="triage-btn no-click-spinner"
                              onClick={() => handleMarkNoActionResolved(na)}
                              disabled={isExiting || Boolean(user?.isReadOnly)}
                              style={{
                                ...styles.buttonSecondary,
                                fontSize: "var(--pma-text-sm, 12px)",
                                padding: "4px 12px",
                                whiteSpace: "nowrap",
                                ...(exitState?.kind === "acknowledged" ? { color: "#16a34a", borderColor: "#86efac", background: "#f0fdf4" } : {}),
                                ...(user?.isReadOnly ? { opacity: 0.5, cursor: "not-allowed" } : {}),
                              }}
                            >
                              {exitState?.kind === "acknowledged" ? "Acknowledged" : "Acknowledge"}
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

      {/* 3. Proactive Groups */}
      {!user?.isReadOnly && proactiveBulkMode && typeof setProactiveBulkSelected === "function" && Object.keys(groupedProactiveAlerts).length > 0 && (() => {
        const allProactive = Object.values(groupedProactiveAlerts).flat();
        const allKeys = allProactive.map(a => getProactiveAlertBulkKey(a)).filter(Boolean);
        const allSelected = allKeys.length > 0 && allKeys.every(k => proactiveBulkSelected.has(k));
        if (allKeys.length === 0) return null;
        return (
          <div style={{ marginBottom: "12px" }}>
            <button
              type="button"
              className="triage-btn"
              onClick={() => setProactiveBulkSelected(allSelected ? new Set() : new Set(allKeys))}
              style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-xs, 11px)", padding: "4px 10px" }}
            >
              {allSelected ? "Deselect all" : "Select all"}
            </button>
          </div>
        );
      })()}

      {Object.keys(groupedProactiveAlerts).map(type => {
        const groupAlerts = groupedProactiveAlerts[type];
        const groupKeys = groupAlerts.map(a => getProactiveAlertBulkKey(a)).filter(Boolean);
        const allGroupSelected = groupKeys.length > 0 && groupKeys.every(k => proactiveBulkSelected.has(k));
        return (
          <div key={`proactive-${type}`}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px", margin: "0 0 10px 0" }}>
              <h3 style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: "bold", color: "#1976d2", margin: 0 }}>
                {PROACTIVE_TYPE_LABELS[type] || type || "Proactive alert"}
              </h3>
              {!user?.isReadOnly && proactiveBulkMode && typeof setProactiveBulkSelected === "function" && groupKeys.length > 0 && (
                <button
                  type="button"
                  className="triage-btn"
                  onClick={() => {
                    setProactiveBulkSelected(prev => {
                      const next = new Set(prev);
                      if (allGroupSelected) groupKeys.forEach(k => next.delete(k));
                      else groupKeys.forEach(k => next.add(k));
                      return next;
                    });
                  }}
                  style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-xs, 11px)", padding: "3px 10px", whiteSpace: "nowrap" }}
                >
                  {allGroupSelected ? "Deselect group" : "Select group"}
                </button>
              )}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 0, marginBottom: "-12px" }}>
              {groupAlerts.map((alert, idx) => {
                const m = alert.metadata || {};
                const cardKey = getProactiveAlertIdentityKey(alert, idx);
                const exitState = getAlertExitState(exitingAlerts || exitingAlertKeys, alert, cardKey);
                const isExiting = Boolean(exitState);
                const isPulseUpdated = updatedPulseKeys instanceof Set && collectAlertExitKeys(alert).some(k => updatedPulseKeys.has(k));
                const bulkKey = getProactiveAlertBulkKey(alert);
                const isBulkSelected = Boolean(bulkKey) && proactiveBulkSelected.has(bulkKey);
                return (
                  <AnimatedAlertExitWrapper key={cardKey} exitState={exitState} gapPx={12} pulseHighlight={isPulseUpdated}>
                    {({ badge, cardExitStyle, cardClassName }) => (
                      <div className={`non-admin-alert-card pma-alert-card ${cardClassName}`} style={{ border: `1px solid ${proactiveBulkMode && isBulkSelected ? "#7c3aed" : "#cbd5e1"}`, borderRadius: "8px", padding: "14px 16px", backgroundColor: proactiveBulkMode && isBulkSelected ? "#ede9fe" : "#ffffff", boxSizing: "border-box", width: "100%", display: "flex", flexDirection: "column", gap: "4px", transition: "background-color 200ms ease, border-color 200ms ease", ...cardExitStyle }}>
                        {badge}
                        {!user?.isReadOnly && proactiveBulkMode && typeof setProactiveBulkSelected === "function" && (
                          <label style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px", cursor: "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#5b21b6" }}>
                            <input
                              type="checkbox"
                              checked={isBulkSelected}
                              onChange={() => {
                                setProactiveBulkSelected(prev => {
                                  const next = new Set(prev);
                                  if (isBulkSelected) next.delete(bulkKey); else if (bulkKey) next.add(bulkKey);
                                  return next;
                                });
                              }}
                              style={{ accentColor: "#7c3aed", cursor: "pointer" }}
                            />
                            Select for bulk action
                          </label>
                        )}
                        <div className="pma-alert-card-title" style={{ fontWeight: "600", fontSize: "var(--pma-text-md, 14px)", color: "#0f172a", marginBottom: "2px", wordBreak: "break-word" }}>
                          {getProactiveCardTitle(alert, false)}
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
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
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
                                    <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", marginBottom: "4px", background: "#fef2f2", color: "#991b1b", border: "1px solid #fecaca" }}>
                                      Possible retainer change - {possibleMatchConfidence === "high" ? "high" : "medium"} confidence
                                    </div>
                                  )}
                                  {effectiveMatchCase === "draft" && (
                                    <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", marginBottom: "4px", background: "#f0f9ff", color: "#0369a1", border: "1px solid #bae6fd" }}>
                                      Draft invoice found nearby
                                    </div>
                                  )}
                                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                    <span><strong>{effectiveMatchCase === "draft" ? "DRAFT invoice found:" : "Invoice found:"}</strong> #{possibleMatchInvoiceNo} for £{parseFloat(possibleMatchAmount || 0).toFixed(2)}, sent {possibleMatchSentDate}</span>
                                    {typeof onViewInvoiceDetails === "function" && (
                                      <button
                                        type="button"
                                        onClick={() => onViewInvoiceDetails(alert, possibleMatchInvoiceNo, {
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
                                          fontSize: "var(--pma-text-2xs, 10.5px)",
                                          fontWeight: "600",
                                          cursor: "pointer",
                                          whiteSpace: "nowrap",
                                        }}
                                      >
                                        View details
                                      </button>
                                    )}
                                  </div>
                                  <div>{possibleMatchConfirmedRow ? <>Already attached to a confirmed job</> : <>Not yet attached to any confirmed job</>}</div>
                                  {effectiveMatchCase === "changed" && <div style={{ marginTop: "4px" }}>This may mean the retainer value has changed.</div>}
                                  {effectiveMatchCase === "matches" && <div style={{ marginTop: "4px" }}>Matches the expected retainer amount.</div>}
                                  {effectiveMatchCase === "draft" && <div style={{ marginTop: "4px" }}>It likely just needs sending.</div>}
                                </div>
                              )}
                              <ProactiveFinancialImpactNote alert={alert} />
                              {jobName && (
                                <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0", display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                                  {possibleMatchInvoiceNo ? (
                                    <>
                                      {setRetainerMoveInvoice && (
                                        <button className="triage-btn" disabled={Boolean(user?.isReadOnly)} onClick={() => {
                                          if (user?.isReadOnly) return;
                                          const clientInfo = getClientInfoForAlert(alert);
                                          const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert.pulseClientId || alert.clientId || "";
                                          const targetClientName = alert.clientName || selectedClient?.clientName || "";
                                          setRetainerMoveInvoice({
                                            alertMeta: {
                                              ...alert,
                                              ...m,
                                              confirmedRow,
                                              jobName,
                                              endClientName,
                                              lastInvoiceDate,
                                              expectedByDate,
                                              possibleMatchSentDate,
                                              possibleMatchAmount,
                                              possibleMatchInvoiceNo,
                                              possibleMatchVatAmount: m.possibleMatchVatAmount || alert.possibleMatchVatAmount,
                                              possibleMatchStatus,
                                              possibleMatchConfirmedRow,
                                              clientName: targetClientName,
                                            },
                                            alertKey: alert.alertKey,
                                            ...(targetClientId ? { clientId: targetClientId } : {}),
                                          });
                                        }} style={{ padding: "6px 12px", background: user?.isReadOnly ? "#94a3b8" : "#059669", color: "#fff", border: "none", borderRadius: "6px", cursor: user?.isReadOnly ? "not-allowed" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600" }}>
                                          {possibleMatchConfirmedRow ? "Move invoice to retainer" : "Attach invoice to retainer"}
                                        </button>
                                      )}
                                      <button className="triage-btn" disabled={Boolean(user?.isReadOnly)} onClick={() => {
                                        if (user?.isReadOnly) return;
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
                                      }} style={{ padding: "6px 12px", background: user?.isReadOnly ? "#94a3b8" : "#1976d2", color: "#fff", border: "none", borderRadius: "6px", cursor: user?.isReadOnly ? "not-allowed" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600" }}>Change retainer amount</button>
                                      <button className="triage-btn" disabled={Boolean(user?.isReadOnly)} onClick={() => {
                                        if (user?.isReadOnly) return;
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
                                      }} style={{ padding: "6px 12px", background: user?.isReadOnly ? "#94a3b8" : "#0284c7", color: "#fff", border: "none", borderRadius: "6px", cursor: user?.isReadOnly ? "not-allowed" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600" }}>Split invoice</button>
                                    </>
                                  ) : (
                                    <button className="triage-btn" disabled={Boolean(user?.isReadOnly)} onClick={() => {
                                      if (user?.isReadOnly) return;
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
                                    }} style={{ padding: "6px 12px", background: user?.isReadOnly ? "#94a3b8" : "#dc2626", color: "#fff", border: "none", borderRadius: "6px", cursor: user?.isReadOnly ? "not-allowed" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600" }}>End retainer</button>
                                  )}
                                  {setRetainerChangeSendDates && (
                                    <button
                                      className="triage-btn"
                                      disabled={Boolean(user?.isReadOnly)}
                                      onClick={() => {
                                        if (user?.isReadOnly) return;
                                        const clientInfo = getClientInfoForAlert(alert);
                                        const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert.pulseClientId || alert.clientId || "";
                                        const targetClientName = alert.clientName || selectedClient?.clientName || "";
                                        setRetainerChangeSendDates({
                                          alert,
                                          alertMeta: {
                                            ...alert,
                                            ...m,
                                            jobName,
                                            endClientName,
                                            clientName: targetClientName
                                          },
                                          clientName: targetClientName,
                                          endClientName,
                                          jobName,
                                          confirmedRow: m.confirmedRow || alert.confirmedRow,
                                          ...(targetClientId ? { clientId: targetClientId } : {})
                                        });
                                      }}
                                      style={{ padding: "6px 12px", background: user?.isReadOnly ? "#94a3b8" : "#0284c7", color: "#fff", border: "none", borderRadius: "6px", cursor: user?.isReadOnly ? "not-allowed" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600" }}
                                    >
                                      Change send dates
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })()}

                        {alert.alertType === "retainer_credit_adjusted_invoice" && (
                          <RetainerCreditAdjustedAlertCard
                            alert={alert}
                            isAdmin={false}
                            onViewInvoiceDetails={onViewInvoiceDetails}
                          />
                        )}

                        {alert.alertType === "uninvoiced_new_job" && (() => {
                          const displayEndDate = m.endDate || alert.endDate || alert.detail?.match(/ends\s+([0-9a-zA-Z-]+)/i)?.[1];
                          return (
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                              {m.endClientName && <div><strong>End client:</strong> {m.endClientName}</div>}
                              {m.jobName && <div><strong>Job:</strong> {m.jobName}{m.projectCode ? ` [${m.projectCode}]` : ""}</div>}
                              {(m.jobType || alert.jobType || m.isRetainer !== undefined) && (
                                <div><strong>Job type:</strong> {m.jobType || alert.jobType || (String(m.isRetainer).toLowerCase() === "true" || String(m.isRetainer).toLowerCase() === "yes" ? "Retainer" : "Project")}</div>
                              )}
                              {m.startDate && <div><strong>Job started:</strong> {m.startDate}</div>}
                              {displayEndDate && <div><strong>Job end date:</strong> {formatJobEndDateDisplay(displayEndDate, displayEndDate)}</div>}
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
                                    isAdmin={false}
                                    user={user}
                                    onResolved={() => {
                                      if (typeof onRemoveResolvedProactiveAlert === "function") {
                                        onRemoveResolvedProactiveAlert(alert.alertKey, alert.rowIndex);
                                      } else if (typeof acknowledgeProactiveAlert === "function") {
                                        acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex);
                                      }
                                    }}
                                    onUpdated={onUpdateProactiveAlert}
                                  />
                                );
                              })()}
                            </div>
                          );
                        })()}

                        {alert.alertType === "uninvoiced_revenue" && (
                          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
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
                              const uninvClient = getClientInfoForAlert(alert, alert.clientName || selectedClient?.clientName || "");
                              return (
                                <ProactiveFinancialComparisonTable
                                  alertType="uninvoiced_revenue"
                                  actualsHeader="Invoiced (real)"
                                  diffHeader="Uninvoiced"
                                  currencySymbol={uninvClient?.currencySymbol || selectedClient?.currencySymbol || alert?.currencySymbol || "£"}
                                  thousandsSeparator={uninvClient?.thousandsSeparator || selectedClient?.thousandsSeparator || alert?.thousandsSeparator || ","}
                                  rows={[
                                    ...(hasRechRows ? [
                                      { label: "Fee revenue", budget: feeRevNum, actuals: feeInvNum, diff: Math.max(0, feeRevNum - feeInvNum) },
                                      { label: "Recharged expenses", budget: rechExpNum, actuals: rechInvNum, diff: Math.max(0, rechExpNum - rechInvNum) },
                                    ] : []),
                                    { label: "Total billable", budget: parseFloat(revTotalStr || 0), actuals: parseFloat(invTotalStr || 0), diff: uninvNum, isTotal: true },
                                  ]}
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
                                  isAdmin={false}
                                  user={user}
                                  onResolved={() => {
                                    if (typeof onRemoveResolvedProactiveAlert === "function") {
                                      onRemoveResolvedProactiveAlert(alert.alertKey, alert.rowIndex);
                                    } else if (typeof acknowledgeProactiveAlert === "function") {
                                      acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex);
                                    }
                                  }}
                                  onUpdated={onUpdateProactiveAlert}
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
                          const eDate = m.endDate || alert.endDate || parsed.endDate;
                          const dCosts = m.directCosts || alert.directCosts || parsed.directCosts;
                          const unrecAmt = m.unreceivedAmount || alert.unreceivedAmount || parsed.unreceivedAmount;
                          const pCount = parseInt(m.placeholderCount || alert.placeholderCount || parsed.placeholderCount || "0", 10);
                          const pTotal = parseFloat(m.placeholderTotal || alert.placeholderTotal || parsed.placeholderTotal || "0");

                          return (
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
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
                                const unrecClient = getClientInfoForAlert(alert, alert.clientName || selectedClient?.clientName || "");
                                return (
                                  <ProactiveFinancialComparisonTable
                                    alertType="unreceived_expenses"
                                    actualsHeader="Received (real)"
                                    diffHeader="Unreceived"
                                    currencySymbol={unrecClient?.currencySymbol || selectedClient?.currencySymbol || alert?.currencySymbol || "£"}
                                    thousandsSeparator={unrecClient?.thousandsSeparator || selectedClient?.thousandsSeparator || alert?.thousandsSeparator || ","}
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
                                    isAdmin={false}
                                    user={user}
                                    onResolved={() => {
                                      if (typeof onRemoveResolvedProactiveAlert === "function") {
                                        onRemoveResolvedProactiveAlert(alert.alertKey, alert.rowIndex);
                                      } else if (typeof acknowledgeProactiveAlert === "function") {
                                        acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex);
                                      }
                                    }}
                                    onUpdated={onUpdateProactiveAlert}
                                  />
                                );
                              })()}
                            </div>
                          );
                        })()}

                        {alert.alertType === "stale_unrecon_gap" && (() => {
                          const contractor = m.contractor || alert.contractor;
                          const month = m.month || alert.month;
                          const amount = m.amount || alert.amount;
                          const recDate = m.recDate || alert.recDate;
                          const payDate = m.payDate || alert.payDate;
                          const weeksAgo = m.weeksAgo || alert.weeksAgo;
                          const daysOverdue = parseInt(m.daysOverdue || alert.daysOverdue || "0", 10);
                          const desc = m.description || alert.description;
                          const overdueLabel = daysOverdue > 0 && daysOverdue < 14
                            ? `${daysOverdue} days overdue`
                            : weeksAgo ? `${weeksAgo} weeks ago - overdue` : "";

                          return (
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                              {contractor && <div><strong>Contractor:</strong> {contractor}</div>}
                              <div><strong>Location:</strong> Expenses{month ? ` (${month})` : ""}</div>
                              {amount && <div><strong>Amount:</strong> £{parseFloat(amount).toFixed(2)}</div>}
                              {recDate && <div><strong>Received date:</strong> {recDate} {overdueLabel ? <span style={{ color: "#b45309", fontWeight: "600" }}>({overdueLabel})</span> : null}</div>}
                              {payDate && <div><strong>Estimated pay date:</strong> {payDate}</div>}
                              {desc && <div style={{ marginTop: "2px", color: "#78716c", fontStyle: "italic" }}>{sanitizeSpreadsheetTerms(desc)}</div>}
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
                                    isAdmin={false}
                                    user={user}
                                    onResolved={() => {
                                      if (typeof onRemoveResolvedProactiveAlert === "function") {
                                        onRemoveResolvedProactiveAlert(alert.alertKey, alert.rowIndex);
                                      } else if (typeof acknowledgeProactiveAlert === "function") {
                                        acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex);
                                      }
                                    }}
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
                          const clientFyStart =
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
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", marginTop: "2px", marginBottom: "4px", lineHeight: "1.4" }}>
                              {yeLink.isYeJournalDriven && (
                                <div style={{ marginBottom: "5px" }}>
                                  <span
                                    style={{
                                      display: "inline-block",
                                      fontSize: "var(--pma-text-xs, 11px)",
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
                              <div style={{ whiteSpace: "pre-line", wordBreak: "break-word", overflowWrap: "anywhere" }}>
                                {parsed.basicLines.map(l => (l.match(/^\s*/)?.[0] || "") + sanitizeSpreadsheetTerms(l.trim())).join("\n")}
                              </div>

                              {parsed.hasMoreDetails && (
                                <div style={{ marginTop: "6px" }}>
                                  <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                                    <button
                                      type="button"
                                      className="triage-btn"
                                      onClick={() => setExpandedAutoLogAlerts(prev => ({ ...prev, [alert.alertKey]: !prev[alert.alertKey] }))}
                                      style={{
                                        fontSize: "var(--pma-text-xs, 11px)",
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
                                        fontSize: "var(--pma-text-xs, 11px)",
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
                                      fontSize: "var(--pma-text-xs, 11px)",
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
                              {typeof onReviewYeJournals === "function" && yeLink.isYeJournalDriven && (
                                <div style={{ marginTop: "6px" }}>
                                  <button
                                    type="button"
                                    onClick={() => onReviewYeJournals({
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
                                      fontSize: "var(--pma-text-sm, 12px)",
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

                        {alert.alertType === "ye_journal_review" && typeof onReviewYeJournals === "function" && (
                          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", display: "flex", flexDirection: "column", gap: "8px", marginTop: "4px" }}>
                            <div>{sanitizeSpreadsheetTerms(String(alert.detail || ""))}</div>
                            <div>
                              <button
                                type="button"
                                onClick={() => onReviewYeJournals({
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
                                  fontSize: "var(--pma-text-sm, 12px)",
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
                              user={user}
                              clientId={tClientId}
                              clientName={cName}
                              onOpenDepreciationSettings={
                                typeof onReviewYeJournals === "function"
                                  ? () => onReviewYeJournals({
                                      clientId: tClientId,
                                      clientName: cName,
                                      initialTab: "depreciation",
                                      alertKey: alert.alertKey || "",
                                      rowIndex: alert.rowIndex ?? null,
                                      openedFromAlert: true,
                                    })
                                  : undefined
                              }
                              onResolved={() => {
                                if (typeof onRemoveResolvedProactiveAlert === "function") {
                                  onRemoveResolvedProactiveAlert(alert.alertKey, alert.rowIndex);
                                } else if (typeof acknowledgeProactiveAlert === "function") {
                                  acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex);
                                }
                              }}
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
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "4px", marginTop: "2px", marginBottom: "4px" }}>
                              {plSectionType && (
                                <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px", marginTop: "2px", marginBottom: "2px" }}>
                                  <strong style={{ color: "#374151" }}>P&L section:</strong>
                                  <span style={{
                                    display: "inline-block",
                                    padding: "2px 8px",
                                    borderRadius: "4px",
                                    fontSize: "var(--pma-text-xs, 11px)",
                                    fontWeight: "600",
                                    backgroundColor: plSectionType.includes("Cost of sale") ? "#fef3c7" : plSectionType.includes("Operating") ? "#e0e7ff" : plSectionType.includes("Revenue") ? "#dcfce7" : "#f1f5f9",
                                    color: plSectionType.includes("Cost of sale") ? "#92400e" : plSectionType.includes("Operating") ? "#3730a3" : plSectionType.includes("Revenue") ? "#166534" : "#475569",
                                    border: "1px solid",
                                    borderColor: plSectionType.includes("Cost of sale") ? "#fde68a" : plSectionType.includes("Operating") ? "#c7d2fe" : plSectionType.includes("Revenue") ? "#bbf7d0" : "#cbd5e1"
                                  }}>
                                    {plSectionType}
                                  </span>
                                  {plSection && plSection.toLowerCase() !== plSectionType.toLowerCase() && (
                                    <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#6b7280" }}>({plSection})</span>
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
                                    fontSize: "var(--pma-text-sm, 12px)",
                                    fontWeight: "500",
                                    borderRadius: "6px",
                                    border: "1px solid #c4b5fd",
                                    backgroundColor: "#fff",
                                    color: "#1f2937",
                                    minWidth: 0,
                                    width: "min(280px, 100%)",
                                    maxWidth: "100%",
                                    boxSizing: "border-box",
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
                                  disabled={isApplying || Boolean(user?.isReadOnly)}
                                  style={{
                                    background: user?.isReadOnly ? "#94a3b8" : "#7c3aed",
                                    color: "#fff",
                                    border: "none",
                                    borderRadius: "6px",
                                    padding: "6px 14px",
                                    fontSize: "var(--pma-text-sm, 12px)",
                                    fontWeight: "600",
                                    cursor: (isApplying || user?.isReadOnly) ? "not-allowed" : "pointer",
                                    display: "flex",
                                    alignItems: "center",
                                    gap: "6px",
                                    opacity: isApplying ? 0.7 : 1,
                                    whiteSpace: "nowrap"
                                  }}
                                >
                                  {isApplying ? <><Spinner size={12} /> Confirming &amp; syncing...</> : "Confirm & apply"}
                                </button>

                                {msg && (
                                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: msg.startsWith("✓") ? "#16a34a" : "#dc2626" }}>
                                    {msg}
                                  </span>
                                )}
                              </div>
                            </div>
                          );
                        })()}

                        {alert.alertType === "crm_wipe" && (
                          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                            {m.timestamp && <div><strong>Log timestamp:</strong> {m.timestamp}</div>}
                            {m.sequenceType && <div><strong>Sequence:</strong> {m.sequenceType}</div>}
                            {m.summary && <div><strong>Summary:</strong> {sanitizeSpreadsheetTerms(m.summary)}</div>}
                            {m.jobInfo && <div><strong>Job:</strong> {sanitizeSpreadsheetTerms(m.jobInfo)}</div>}
                            {m.detailsSnippet && <div style={{ marginTop: "4px" }}><strong>Sync log details:</strong><div style={{ fontFamily: "monospace", fontSize: "var(--pma-text-xs, 11px)", color: "#666", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "4px", padding: "6px 8px", marginTop: "2px", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{sanitizeSpreadsheetTerms(stripRowInfo(m.detailsSnippet))}</div></div>}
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
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "3px", marginTop: "2px", marginBottom: "4px" }}>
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
                                  fontSize: "var(--pma-text-sm, 12px)",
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
                                      disabled={Boolean(user?.isReadOnly) || !canUserOverrideCrm(user) || !!busyMode}
                                      onClick={() => handleResolveCrmSyncBlock(alert, "retry")}
                                      style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "5px 12px", opacity: (Boolean(user?.isReadOnly) || !canUserOverrideCrm(user) || busyMode) ? 0.65 : 1 }}
                                    >
                                      {busyMode === "retry" ? <><Spinner size={12} /> Retrying...</> : "Retry sync"}
                                    </button>
                                    {canUserOverrideCrm(user) && !user?.isReadOnly && (
                                      <button
                                        type="button"
                                        className="triage-btn"
                                        disabled={!!busyMode}
                                        onClick={() => setConfirmOverrideCrmKey(blkKey)}
                                        style={{ padding: "6px 12px", background: "#d97706", color: "#fff", border: "none", borderRadius: "6px", cursor: busyMode ? "default" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", opacity: busyMode ? 0.65 : 1 }}
                                      >
                                        Override &amp; run sync
                                      </button>
                                    )}
                                  </>
                                ) : (
                                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", width: "100%", backgroundColor: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", padding: "8px 10px" }}>
                                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#92400e", fontWeight: "500" }}>
                                      Proceed with syncing {incomingCount} jobs from {crmTool}?
                                    </span>
                                    <button
                                      type="button"
                                      className="triage-btn"
                                      disabled={!!busyMode}
                                      onClick={() => handleResolveCrmSyncBlock(alert, "override")}
                                      style={{ padding: "5px 12px", background: "#b45309", color: "#fff", border: "none", borderRadius: "5px", cursor: busyMode ? "default" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "5px", opacity: busyMode ? 0.65 : 1 }}
                                    >
                                      {busyMode === "override" ? <><Spinner size={12} color="#fff" /> Syncing...</> : "Confirm override"}
                                    </button>
                                    <button
                                      type="button"
                                      className="triage-btn"
                                      disabled={!!busyMode}
                                      onClick={() => setConfirmOverrideCrmKey(null)}
                                      style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 10px" }}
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
                          const corrClient = getClientInfoForAlert(alert, alert.clientName || selectedClient?.clientName || "");
                          return (
                            <CrmDataCorrectionAlertCard
                              alert={alert}
                              alertKey={corrKey}
                              styles={styles}
                              busyMode={resolvingCrmCorrection[corrKey]}
                              feedback={crmCorrectionFeedback[corrKey]}
                              canAct={canUserOverrideCrm(user) && !user?.isReadOnly}
                              isSysAdmin={false}
                              currencySymbol={corrClient?.currencySymbol || selectedClient?.currencySymbol || alert?.currencySymbol || "£"}
                              thousandsSeparator={corrClient?.thousandsSeparator || selectedClient?.thousandsSeparator || alert?.thousandsSeparator || ","}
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
                              canAct={canUserOverrideCrm(user) && !user?.isReadOnly}
                              onResolve={handleResolveCrmOverride}
                            />
                          );
                        })()}

                        {alert.alertType === "closed_month_date_change" && (() => {
                          const cmKey = alert.alertKey || (alert.rowIndex != null ? `row-${alert.rowIndex}` : "");
                          return (
                            <ClosedMonthDateChangeAlertCard
                              alert={alert}
                              busyMode={resolvingClosedMonthDate[cmKey]}
                              feedback={closedMonthDateFeedback[cmKey]}
                              canAct={!user?.isReadOnly}
                              isSysAdmin={false}
                              onResolve={handleResolveClosedMonthDateChange}
                            />
                          );
                        })()}

                        {alert.alertType === "revenue_mismatch" && (() => {
                          const parsed = (!m.revenue && !alert.revenue && alert.detail) ? parseRevenueMismatchDetail(alert.detail) : {};
                          const clientName = m.endClientName || alert.endClientName || parsed.endClientName;
                          const jName = m.jobName || alert.jobName || parsed.jobName;
                          const pCode = m.projectCode || alert.projectCode || parsed.projectCode;
                          const rawEDate = m.endDate || alert.endDate || parsed.endDate;
                          const eDate = rawEDate ? (isNoEndDateSentinel(rawEDate) ? formatJobEndDateDisplay(rawEDate) : toSheetDateFormat(rawEDate)) : "";
                          const parsedEnd = eDate && !isNoEndDateSentinel(rawEDate) ? parseSheetDate(eDate) : null;
                          const londonTodayYmd = getLondonTodayYmd();
                          const [ltY, ltM, ltD] = londonTodayYmd.split("-").map(Number);
                          const todayMid = new Date(ltY, ltM - 1, ltD);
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
                          const isFixedRetPeriod = Boolean(m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod);
                          const primaryInvRef = String(m.primaryInvoiceRef || alert.primaryInvoiceRef || "").trim();
                          const primaryInvSendDate = String(m.primaryInvoiceSendDate || alert.primaryInvoiceSendDate || "").trim();
                          const rawPrimaryInvDesc = String(m.primaryInvoiceDescription || alert.primaryInvoiceDescription || "").trim();
                          const primaryInvDesc = rawPrimaryInvDesc ? sanitizeSpreadsheetTerms(rawPrimaryInvDesc) : "";

                          return (
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                              {clientName && <div><strong>End client:</strong> {clientName}</div>}
                              {jName && <div><strong>Job:</strong> {jName}{pCode ? ` [${pCode}]` : ""}</div>}
                              <div><strong>Job type:</strong> {resolveProactiveJobTypeLabel(alert)}</div>
                              {isFixedRetPeriod && (m.periodLabel || alert.periodLabel) && (
                                <div><strong>Billing period:</strong> {m.periodLabel || alert.periodLabel}</div>
                              )}
                              {eDate && <div><strong>{isFixedRetPeriod ? "Period ended:" : endLabel}</strong> {eDate}</div>}
                              {isFixedRetPeriod && primaryInvRef && (
                                <div>
                                  <strong>Invoice:</strong> {primaryInvRef}
                                  {primaryInvSendDate ? ` (sent ${toSheetDateFormat(primaryInvSendDate)})` : ""}
                                </div>
                              )}
                              {isFixedRetPeriod && primaryInvDesc && (
                                <div><strong>Description:</strong> {primaryInvDesc}</div>
                              )}
                              <ProactiveFinancialComparisonTable
                                alertType="revenue_mismatch"
                                actualsHeader="Invoiced"
                                diffHeader="Difference"
                                currencySymbol={getClientInfoForAlert(alert, alert.clientName || selectedClient?.clientName || "")?.currencySymbol || selectedClient?.currencySymbol || alert?.currencySymbol || "£"}
                                thousandsSeparator={getClientInfoForAlert(alert, alert.clientName || selectedClient?.clientName || "")?.thousandsSeparator || selectedClient?.thousandsSeparator || alert?.thousandsSeparator || ","}
                                rows={[
                                  ...(hasRechargedContext ? [
                                    { label: "Fee revenue", budget: feeRevNum, actuals: feeInvNum, diff: feeInvNum - feeRevNum, signedDiff: true },
                                    { label: "Recharged expenses", budget: rechExpNum, actuals: rechInvNum, diff: rechInvNum - rechExpNum, signedDiff: true },
                                  ] : []),
                                  {
                                    label: isFixedRetPeriod && !hasRechargedContext ? "Period fee" : "Total billable",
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
                                <div style={{ marginTop: "4px", display: "inline-block", padding: "2px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", background: "#fef3c7", color: "#92400e", border: "1px solid #fcd34d", width: "fit-content" }}>
                                  Schedule overflows contract by {m.overflowMonths ?? alert.overflowMonths ?? 1} month{(m.overflowMonths ?? alert.overflowMonths ?? 1) === 1 ? "" : "s"}
                                </div>
                              )}
                              {(m.mixedRetainerSplit?.isMixedRetainerInvoice || alert.mixedRetainerSplit?.isMixedRetainerInvoice) && (() => {
                                const split = m.mixedRetainerSplit || alert.mixedRetainerSplit;
                                return (
                                  <div style={{ marginTop: "4px", padding: "6px 8px", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "5px" }}>
                                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#334155", marginBottom: "4px" }}>
                                      Invoice line breakdown
                                    </div>
                                    <div style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11px)" }}>
                                      {(split.retainerLines || []).map((ln, idx) => (
                                        <div key={`na-ret-${idx}`} style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: "4px 12px", color: "#1e40af" }}>
                                          <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{ln.description || "Retainer fee"} <em>(retainer)</em></span>
                                          <strong>£{Number(ln.amount || 0).toFixed(2)}</strong>
                                        </div>
                                      ))}
                                      {(split.extraLines || []).map((ln, idx) => (
                                        <div key={`na-ext-${idx}`} style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: "4px 12px", color: "#b45309" }}>
                                          <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{ln.description || "Extra item"} <em>(extra ad-hoc)</em></span>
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
                                    isAdmin={false}
                                    user={user}
                                    onResolved={() => {
                                      if (typeof onRemoveResolvedProactiveAlert === "function") {
                                        onRemoveResolvedProactiveAlert(alert.alertKey, alert.rowIndex);
                                      } else if (typeof acknowledgeProactiveAlert === "function") {
                                        acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex);
                                      }
                                    }}
                                    onUpdated={onUpdateProactiveAlert}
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
                          const rawEDate = m.endDate || alert.endDate || parsed.endDate;
                          const eDate = rawEDate ? (isNoEndDateSentinel(rawEDate) ? formatJobEndDateDisplay(rawEDate) : toSheetDateFormat(rawEDate)) : "";
                          const parsedEnd = eDate && !isNoEndDateSentinel(rawEDate) ? parseSheetDate(eDate) : null;
                          const londonTodayYmd = getLondonTodayYmd();
                          const [ltY, ltM, ltD] = londonTodayYmd.split("-").map(Number);
                          const todayMid = new Date(ltY, ltM - 1, ltD);
                          const endLabel = isNoEndDateSentinel(rawEDate) || (parsedEnd && parsedEnd > todayMid) ? "Job ends:" : "Job ended:";
                          const dCosts = m.directCosts || alert.directCosts || parsed.directCosts;
                          const expenses = m.totalExpenses || alert.totalExpenses || parsed.totalExpenses || m.childExp || alert.childExp;
                          const diff = m.diff || alert.diff || parsed.diff;

                          return (
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                              {tabName && tabName !== "Confirmed" && (
                                <span style={{ display: "inline-block", marginBottom: "4px", padding: "2px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", background: "#f0f9ff", color: "#0369a1", border: "1px solid #bae6fd", width: "fit-content" }}>
                                  {sanitizeSpreadsheetTerms(tabName)}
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
                                const dcClient = getClientInfoForAlert(alert, alert.clientName || selectedClient?.clientName || "");
                                return (
                                  <ProactiveFinancialComparisonTable
                                    alertType="direct_costs_mismatch"
                                    actualsHeader="Expenses"
                                    diffHeader="Difference"
                                    currencySymbol={dcClient?.currencySymbol || selectedClient?.currencySymbol || alert?.currencySymbol || "£"}
                                    thousandsSeparator={dcClient?.thousandsSeparator || selectedClient?.thousandsSeparator || alert?.thousandsSeparator || ","}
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
                                    isAdmin={false}
                                    user={user}
                                    onResolved={() => {
                                      if (typeof onRemoveResolvedProactiveAlert === "function") {
                                        onRemoveResolvedProactiveAlert(alert.alertKey, alert.rowIndex);
                                      } else if (typeof acknowledgeProactiveAlert === "function") {
                                        acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex);
                                      }
                                    }}
                                    onUpdated={onUpdateProactiveAlert}
                                  />
                                );
                              })()}
                            </div>
                          );
                        })()}

                        {alert.alertType === "pipeline_confirmed_overlap" && (() => {
                          const md = alert.metadata || {};
                          return (
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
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
                            </div>
                          );
                        })()}

                        {alert.alertType === "duplicate_confirmed_job" && (() => {
                          const md = alert.metadata || {};
                          const clientNm = md.endClientName || alert.endClientName || "";
                          const jNm = md.jobName || alert.jobName || "";
                          const pCode = md.projectCode || alert.projectCode || "";
                          return (
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                              <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", marginBottom: "3px", background: "#fee2e2", color: "#991b1b", border: "1px solid #fca5a5", width: "fit-content" }}>
                                {md.duplicateCount || alert.duplicateCount || 2} duplicate entries
                              </div>
                              {clientNm && <div><strong>End client:</strong> {clientNm}</div>}
                              {jNm && <div><strong>Job:</strong> {jNm}{pCode ? ` [${pCode}]` : ""}</div>}
                              {(md.periodLabel || alert.periodLabel) && <div><strong>Dates:</strong> {md.periodLabel || alert.periodLabel}</div>}
                              {alert.detail && <div style={{ marginTop: "2px", color: "#475569" }}>{sanitizeSpreadsheetTerms(alert.detail)}</div>}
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
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                              <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", marginBottom: "3px", background: "#fef3c7", color: "#92400e", border: "1px solid #fcd34d", width: "fit-content" }}>
                                {badgeLabel}
                              </div>
                              {clientNm && <div><strong>End client:</strong> {clientNm}</div>}
                              {jNm && <div><strong>Job:</strong> {jNm}{pCode ? ` [${pCode}]` : ""}</div>}
                              {(md.periodLabel || alert.periodLabel) && <div><strong>Billing period:</strong> {md.periodLabel || alert.periodLabel}</div>}
                              {(md.invoiceRef || alert.invoiceRef) && <div><strong>Invoice:</strong> {md.invoiceRef || alert.invoiceRef}</div>}
                              {alert.detail && <div style={{ marginTop: "2px", color: "#475569" }}>{sanitizeSpreadsheetTerms(alert.detail)}</div>}
                              <ProactiveFinancialImpactNote alert={alert} />
                            </div>
                          );
                        })()}

                        {alert.alertType === "retainer_shrink_blocked" && (() => {
                          const md = alert.metadata || {};
                          return (
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                              {md.clientJobStr && <div style={{ marginBottom: "2px" }}><strong>Job:</strong> {sanitizeSpreadsheetTerms(stripRowInfo(String(md.clientJobStr)))}</div>}
                              {md.timestamp && <div style={{ marginBottom: "4px" }}><strong>First detected:</strong> {String(md.timestamp).slice(0, 10)}</div>}
                              <div style={{ color: "#0369a1", fontStyle: "italic" }}>A billing period falls outside the new contract period but contains actuals (invoices or expenses) so cannot be auto-removed. Manual review required.</div>
                              <ProactiveFinancialImpactNote alert={alert} />
                            </div>
                          );
                        })()}

                        {alert.alertType === "autolog_error" && (() => {
                          const md = alert.metadata || {};
                          const fullDetails = md.detailsSnippet || md.rawSnippet;
                          return (
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                              {md.category && <div style={{ marginBottom: "2px" }}><strong>Category / step:</strong> {sanitizeSpreadsheetTerms(stripRowInfo(String(md.category)))}</div>}
                              {md.occurrenceCount && <div style={{ marginBottom: "2px" }}><strong>Occurrences (last 100 log rows):</strong> {md.occurrenceCount}</div>}
                              {md.timestamp && <div style={{ marginBottom: "2px" }}><strong>Last seen in log:</strong> {formatSeenTimestamp(md.timestamp)}</div>}
                              {md.errorSnippet && (
                                <div style={{ marginTop: "4px" }}>
                                  <strong>Extracted error:</strong>
                                  <div style={{ fontFamily: "monospace", fontSize: "var(--pma-text-xs, 11px)", color: "#0369a1", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "4px", padding: "6px 8px", marginTop: "2px", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                                    {sanitizeSpreadsheetTerms(stripRowInfo(md.errorSnippet))}
                                  </div>
                                </div>
                              )}
                              {fullDetails && fullDetails.trim() !== (md.errorSnippet || "").trim() && (
                                <div style={{ marginTop: "4px" }}>
                                  <strong>Sync log details:</strong>
                                  <div style={{ fontFamily: "monospace", fontSize: "var(--pma-text-xs, 11px)", color: "#666", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "4px", padding: "6px 8px", marginTop: "2px", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                                    {sanitizeSpreadsheetTerms(stripRowInfo(fullDetails))}
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })()}

                        {alert.alertType === "infinite_loop" && (() => {
                          const md = alert.metadata || {};
                          return (
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                              <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", marginBottom: "4px", background: "#f0f9ff", color: "#0369a1", border: "1px solid #bae6fd", width: "fit-content" }}>
                                {(md.conflictType === "intra_run" || md.conflictType === "intra_run_oscillation") ? "Within-run oscillation" : "Multi-run flip-flop"}
                              </div>
                              {md.invoiceNo && (() => {
                                const isCnLoop = isCreditNoteAlert({ invoiceNo: md.invoiceNo, ...md, heading: alert.heading, detail: alert.detail });
                                return (
                                <div style={{ marginBottom: "2px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                  <span><strong>{isCnLoop ? "Credit note:" : "Invoice:"}</strong> {md.invoiceNo}</span>
                                  {typeof onViewInvoiceDetails === "function" && (
                                    <button
                                      type="button"
                                      onClick={() => onViewInvoiceDetails(alert, md.invoiceNo, {
                                        client: md.endClientName || alert.endClientName || "",
                                        jobName: md.jobName || alert.jobName || "",
                                      })}
                                      style={{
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
                                    </button>
                                  )}
                                </div>
                                );
                              })()}
                              {md.fieldName && <div style={{ marginBottom: "2px" }}><strong>Conflicting field:</strong> {sanitizeSpreadsheetTerms(stripRowInfo(String(md.fieldName)))}</div>}
                              {md.suggestion && (
                                <div style={{ marginTop: "4px", color: "#0369a1", fontStyle: "italic" }}>
                                  {sanitizeSpreadsheetTerms(stripRowInfo(String(md.suggestion)))}
                                </div>
                              )}
                            </div>
                          );
                        })()}

                        {alert.alertType === "deleted_invoice" && (() => {
                          const isCnDeleted = isCreditNoteAlert(alert);
                          const acctLabelInv = m.accountingTool || alert.accountingTool || "your accounting system";
                          return (
                          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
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
                                ? `Credit note reference appears in confirmed jobs but was not found in the accounting system (it may have been deleted or voided in ${acctLabelInv}).`
                                : `Invoice reference appears in confirmed jobs but was not found in the accounting system (it may have been deleted or voided in ${acctLabelInv}).`}
                            </div>
                            <ProactiveFinancialImpactNote alert={alert} />
                          </div>
                          );
                        })()}

                        {alert.alertType === "deleted_expense" && (() => {
                          const acctLabelExp = m.accountingTool || alert.accountingTool || "your accounting system";
                          return (
                          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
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

                        {alert.alertType === "part_paid_balance" && (() => {
                          const isExp = (m.itemType || alert.itemType) === "expense";
                          const clientName = m.endClientName || alert.endClientName || alert.clientName;
                          const jName = m.jobName || alert.jobName || m.contractor || alert.contractor;
                          const confRow = m.confirmedRow || alert.confirmedRow;
                          const slot = m.slot || alert.slot;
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
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "3px", marginTop: "2px", marginBottom: "4px" }}>
                              {clientName && <div><strong>{isExp ? "Contractor:" : "End client:"}</strong> {clientName}</div>}
                              {jName && !isExp && <div><strong>Job:</strong> {jName}</div>}
                              {ref && (
                                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                  <span><strong>{isExp ? "Expense ID:" : "Invoice ref:"}</strong> {ref}</span>
                                  {!isExp && typeof onViewInvoiceDetails === "function" && (
                                    <button
                                      type="button"
                                      onClick={() => onViewInvoiceDetails(alert, ref, {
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
                                        fontSize: "var(--pma-text-2xs, 10.5px)",
                                        fontWeight: "600",
                                        cursor: "pointer",
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      View details
                                    </button>
                                  )}
                                  {isExp && typeof onViewExpenseDetails === "function" && (
                                    <button
                                      type="button"
                                      onClick={() => onViewExpenseDetails(alert, ref, {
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
                                        fontSize: "var(--pma-text-2xs, 10.5px)",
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
                                {sanitizeSpreadsheetTerms(alert.explanation || "") || (
                                  <>
                                    Pulse is assuming this remaining balance will be {isExp ? "paid" : "collected"} on <strong>{targetDate}</strong> based on the {isExp ? "contractor monthly pay run rule (28th of the month, cutoff 20th)" : "overdue mid-month collection rule"}. You can select an alternative date below if agreed otherwise.
                                  </>
                                )}
                              </div>

                              <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0" }}>
                                <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", color: "#374151", marginBottom: "4px" }}>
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
                                      fontSize: "var(--pma-text-sm, 12px)",
                                      color: "#1e293b",
                                      backgroundColor: "#fff"
                                    }}
                                  />
                                  <button
                                    className="triage-btn"
                                    onClick={() => handleSavePartPaidDate(alert)}
                                    disabled={isUpdating || Boolean(user?.isReadOnly)}
                                    style={{
                                      padding: "5px 12px",
                                      background: user?.isReadOnly ? "#94a3b8" : "#7c3aed",
                                      color: "#fff",
                                      border: "none",
                                      borderRadius: "5px",
                                      cursor: (isUpdating || user?.isReadOnly) ? "not-allowed" : "pointer",
                                      fontSize: "var(--pma-text-sm, 12px)",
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
                                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: msg.startsWith("✓") ? "#16a34a" : "#dc2626" }}>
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
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "4px", marginTop: "2px", marginBottom: "4px" }}>
                              {empName && <div><strong>Employee:</strong> {empName}{empRole ? ` (${empRole})` : ""}</div>}
                              {monthLabel && <div><strong>Period:</strong> {monthLabel}</div>}
                              {startDate && <div><strong>Current start date:</strong> {startDate}</div>}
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
                                  disabled={isBusy || Boolean(user?.isReadOnly)}
                                  style={{ padding: "5px 11px", background: user?.isReadOnly ? "#94a3b8" : "#dc2626", color: "#fff", border: "none", borderRadius: "5px", cursor: (isBusy || user?.isReadOnly) ? "not-allowed" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", opacity: isBusy ? 0.65 : 1 }}
                                >
                                  {isBusy ? "Saving..." : `Zero out for ${monthLabel || "month"}`}
                                </button>
                                <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "4px" }}>
                                  <DateInput
                                    outputFormat="iso"
                                    value={chosenStart}
                                    onChange={(e) => setSalaryForecastStartDates(prev => ({ ...prev, [alert.alertKey]: e.target.value }))}
                                    disabled={isBusy || Boolean(user?.isReadOnly)}
                                    style={{ width: "auto", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", color: "#1e293b", backgroundColor: "#fff" }}
                                  />
                                  <button
                                    type="button"
                                    className="triage-btn"
                                    onClick={() => handleResolveSalaryForecast(alert, "update_start_date")}
                                    disabled={isBusy || !chosenStart || Boolean(user?.isReadOnly)}
                                    style={{ padding: "5px 11px", background: user?.isReadOnly ? "#94a3b8" : "#0369a1", color: "#fff", border: "none", borderRadius: "5px", cursor: (isBusy || !chosenStart || user?.isReadOnly) ? "not-allowed" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", opacity: (isBusy || !chosenStart) ? 0.65 : 1 }}
                                  >
                                    Move start date
                                  </button>
                                </div>
                                <button
                                  type="button"
                                  className="triage-btn"
                                  onClick={() => handleResolveSalaryForecast(alert, "keep_forecast")}
                                  disabled={isBusy || Boolean(user?.isReadOnly)}
                                  style={{ padding: "5px 11px", background: "#fff", color: "#475569", border: "1px solid #cbd5e1", borderRadius: "5px", cursor: (isBusy || user?.isReadOnly) ? "not-allowed" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", opacity: (isBusy || user?.isReadOnly) ? 0.65 : 1 }}
                                >
                                  Keep on forecast
                                </button>
                                {msg && (
                                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: msg.startsWith("✓") ? "#16a34a" : "#dc2626" }}>
                                    {msg}
                                  </span>
                                )}
                              </div>
                            </div>
                          );
                        })()}

                        {alert.alertType === "external_sheet_sync_error" && (
                          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "4px", marginTop: "2px", marginBottom: "4px" }}>
                            {(m.endClientName || alert.endClientName) && <div><strong>End client:</strong> {m.endClientName || alert.endClientName}</div>}
                            {(m.jobName || alert.jobName) && <div><strong>Job:</strong> {m.jobName || alert.jobName}</div>}
                            {(m.fieldLabel || alert.fieldLabel) && <div><strong>Linked field:</strong> {m.fieldLabel || alert.fieldLabel}</div>}
                            <div style={{ marginTop: "2px", padding: "6px 9px", backgroundColor: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", color: "#991b1b", lineHeight: "1.4" }}>
                              {sanitizeSpreadsheetTerms(m.lastError || alert.detail || "Failed to read linked external value.")}
                            </div>
                          </div>
                        )}

                        {alert.alertType === "unallocated_credit_note" && (
                          <UnallocatedCreditNoteCard
                            alert={alert}
                            onViewInvoiceDetails={onViewInvoiceDetails}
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
                              user={user}
                              clientId={tClientId}
                              clientName={cName}
                              sessionId={sessionId}
                              onResolved={() => {
                                if (typeof onRemoveResolvedProactiveAlert === "function") {
                                  onRemoveResolvedProactiveAlert(alert.alertKey, alert.rowIndex);
                                } else if (typeof acknowledgeProactiveAlert === "function") {
                                  acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex);
                                }
                              }}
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
                              user={user}
                              clientId={tClientId}
                              clientName={cName}
                              sessionId={sessionId}
                              onResolved={() => {
                                if (typeof onRemoveResolvedProactiveAlert === "function") {
                                  onRemoveResolvedProactiveAlert(alert.alertKey, alert.rowIndex);
                                } else if (typeof acknowledgeProactiveAlert === "function") {
                                  acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex);
                                }
                              }}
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
                              user={user}
                              clientId={tClientId}
                              clientName={cName}
                              onResolved={() => {
                                if (typeof onRemoveResolvedProactiveAlert === "function") {
                                  onRemoveResolvedProactiveAlert(alert.alertKey, alert.rowIndex);
                                } else if (typeof acknowledgeProactiveAlert === "function") {
                                  acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex);
                                }
                              }}
                            />
                          );
                        })()}

                        {alert.alertType === "unconfigured_initial_tax_placeholder" && (
                          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#334155", marginTop: "4px", marginBottom: "6px", display: "flex", flexDirection: "column", gap: "6px" }}>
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
                                  fontSize: "var(--pma-text-xs, 11.5px)",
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
                          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#334155", marginTop: "4px", marginBottom: "6px", display: "flex", flexDirection: "column", gap: "6px" }}>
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
                                  fontSize: "var(--pma-text-xs, 11.5px)",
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
                          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#334155", marginTop: "4px", marginBottom: "6px", display: "flex", flexDirection: "column", gap: "6px" }}>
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
                                  fontSize: "var(--pma-text-xs, 11.5px)",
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
                          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                            {(m.endClientName || alert.endClientName) && <div><strong>End client:</strong> {m.endClientName || alert.endClientName}</div>}
                            {(m.jobName || alert.jobName) && <div><strong>Job:</strong> {m.jobName || alert.jobName}{(m.projectCode || alert.projectCode) ? ` [${m.projectCode || alert.projectCode}]` : ""}</div>}
                            {alert.detail && (
                              <div style={{ marginTop: "4px", color: "#444" }}>
                                {sanitizeSpreadsheetTerms(stripRowInfo(alert.detail))}
                              </div>
                            )}
                          </div>
                        )}

                        {(() => {
                          const prevAck = alert.previousAckInfo || m.previousAckInfo;
                          if (!prevAck || (!prevAck.changeReason && !prevAck.acknowledgedAt)) return null;
                          const ackWhen = prevAck.acknowledgedAt ? formatSeenTimestamp(prevAck.acknowledgedAt) : "";
                          const ackWho = prevAck.acknowledgedBy ? ` by ${prevAck.acknowledgedBy}` : "";
                          const cleanReason = sanitizeSpreadsheetTerms(stripRowInfo(prevAck.changeReason || "Underlying figures changed"));
                          return (
                            <div style={{
                              marginTop: "6px",
                              marginBottom: "4px",
                              padding: "6px 10px",
                              borderRadius: "6px",
                              background: "#fffbeb",
                              border: "1px solid #fde68a",
                              color: "#92400e",
                              fontSize: "var(--pma-text-xs, 11.5px)",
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
                          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#888" }}>
                            {alert.firstSeen ? `First seen: ${formatSeenTimestamp(alert.firstSeen)}` : ""}
                            {alert.firstSeen && alert.lastSeen ? " · " : ""}
                            {alert.lastSeen ? `Last seen: ${formatSeenTimestamp(alert.lastSeen)}` : ""}
                          </div>
                          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                            {(() => {
                              const cName = alert.clientName || selectedClient?.clientName;
                              const clientInfo = getClientInfoForAlert(alert, cName) || { clientName: cName };
                              const jobTarget = getAlertJobTarget(alert, false, clientInfo);
                              return (
                                <>
                                  {jobTarget && onViewJob && (
                                    <button
                                      className="triage-btn"
                                      onClick={() => onViewJob({ ...jobTarget, sourceProactiveAlert: alert })}
                                      style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px", color: "#0284c7", borderColor: "#bae6fd" }}
                                      title={jobTarget.isOutgoings ? "View overhead expense details" : "View and edit job details in pop-up"}
                                    >
                                      {jobTarget.isOutgoings ? "View expense" : "View job"}
                                    </button>
                                  )}
                                  {alert.alertType === "deleted_invoice" && onDeleteInvoice && (() => {
                                    const isCnDeletedBtn = isCreditNoteAlert(alert);
                                    return (
                                    <button
                                      className="triage-btn"
                                      disabled={Boolean(user?.isReadOnly)}
                                      onClick={() => {
                                        if (user?.isReadOnly) return;
                                        const rowNum = m.confirmedRow || alert.confirmedRow || (alert.detail && alert.detail.match(/row\s*(\d+)/i)?.[1]);
                                        const slotNum = m.slotNum || alert.slotNum || (alert.detail && alert.detail.match(/invoice slot\s*(\d+)/i)?.[1]);
                                        const invoiceRef = m.stableJobKey || alert.stableJobKey || m.invoiceRef || alert.invoiceRef || (alert.detail && alert.detail.match(/(?:Invoice|Credit note)\s+([^\s(]+)/i)?.[1]);
                                        onDeleteInvoice({
                                          alert,
                                          clientInfo,
                                          clientName: cName,
                                          clientId: clientInfo?.clientId || alert.pulseClientId || alert.clientId || "",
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
                                      style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px", color: "#dc2626", borderColor: "#fecaca", ...(user?.isReadOnly ? { opacity: 0.5, cursor: "not-allowed" } : {}) }}
                                      title={isCnDeletedBtn ? "Delete this credit note entry from Pulse" : "Delete this invoice entry from Pulse"}
                                    >
                                      {isCnDeletedBtn ? "Delete credit note from Pulse" : "Delete invoice from Pulse"}
                                    </button>
                                    );
                                  })()}
                                  {alert.alertType === "deleted_expense" && onDeleteExpense && (
                                    <button
                                      className="triage-btn"
                                      disabled={Boolean(user?.isReadOnly)}
                                      onClick={() => {
                                        if (user?.isReadOnly) return;
                                        const rowNum = m.confirmedRow || alert.confirmedRow || (alert.detail && alert.detail.match(/row\s*(\d+)/i)?.[1]);
                                        const slotNum = m.slotNum || alert.slotNum || (alert.detail && alert.detail.match(/expense slot\s*(\d+)/i)?.[1]);
                                        const expRef = m.expRef || m.stableJobKey || alert.stableJobKey || (alert.detail && alert.detail.match(/Expense\s+([^\s(]+)/i)?.[1]);
                                        onDeleteExpense({
                                          alert,
                                          clientInfo,
                                          clientName: cName,
                                          clientId: clientInfo?.clientId || alert.pulseClientId || alert.clientId || "",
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
                                      style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px", color: "#dc2626", borderColor: "#fecaca", ...(user?.isReadOnly ? { opacity: 0.5, cursor: "not-allowed" } : {}) }}
                                      title="Delete this expense entry from Pulse"
                                    >
                                      Delete expense from Pulse
                                    </button>
                                  )}
                                  {(alert.alertType === "contractorsDashboardDiscr" || alert.alertType === "expenseDashboardDiscr") && clientInfo && (
                                    <button className="triage-btn" onClick={() => onNavOutgoings ? onNavOutgoings(selectedClient || clientInfo) : setActiveNav("outgoings")} style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px", color: "#059669", borderColor: "#6ee7b7", whiteSpace: "nowrap" }}>Assign contractor costs</button>
                                  )}
                                  {alert.alertType === "passThroughDashboardDiscr" && clientInfo && (
                                    <button className="triage-btn" onClick={() => onNavPassThrough ? onNavPassThrough(selectedClient || clientInfo) : setActiveNav("passthrough")} style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px", color: "#059669", borderColor: "#6ee7b7", whiteSpace: "nowrap" }}>Assign pass-through costs</button>
                                  )}
                                  {alert.alertType === "invoiceDashboardDiscr" && clientInfo && (
                                    <button className="triage-btn" onClick={() => onNavInvoices ? onNavInvoices(selectedClient || clientInfo) : setActiveNav("invoices")} style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px", color: "#ea580c", borderColor: "#fdba74", whiteSpace: "nowrap" }}>Assign invoices</button>
                                  )}
                                </>
                              );
                            })()}
                            <AlertSnoozeMenu
                              alert={alert}
                              isProactive={true}
                              isInfo={false}
                              sessionId={sessionId}
                              isReadOnly={Boolean(user?.isReadOnly)}
                              refreshTaskCount={refreshTaskCount}
                              exitState={exitState}
                              onSnoozed={(_a, data, preset) => {
                                if (typeof onSnoozeProactiveAlert === "function") {
                                  onSnoozeProactiveAlert(alert, data, preset);
                                } else if (typeof onRemoveResolvedProactiveAlert === "function") {
                                  onRemoveResolvedProactiveAlert(alert.alertKey, alert.rowIndex);
                                }
                              }}
                              onCustomTask={() => (openSnoozeModal || openCreateTaskModal)?.(alert, true)}
                              buttonStyle={{ fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px" }}
                            />
                            {(() => {
                              const notes = getAlertNotesForItem ? getAlertNotesForItem(alert) : [];
                              const latestNote = notes.length > 0 ? notes[notes.length - 1] : null;
                              return (
                                <>
                                  <button
                                    type="button"
                                    className="triage-btn"
                                    onClick={() => openAlertNotesModal?.(alert, true, false)}
                                    style={{
                                      ...styles.buttonSecondary,
                                      fontSize: "var(--pma-text-sm, 12px)",
                                      padding: "4px 12px",
                                      color: notes.length > 0 ? "#4338ca" : "#475569",
                                      background: notes.length > 0 ? "#eef2ff" : "#ffffff",
                                      borderColor: notes.length > 0 ? "#c7d2fe" : "#cbd5e1",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {notes.length > 0 ? `Notes (${notes.length})` : "Notes"}
                                  </button>
                                  {latestNote && (
                                    <span
                                      role="button"
                                      tabIndex={0}
                                      onClick={() => openAlertNotesModal?.(alert, true, false)}
                                      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") openAlertNotesModal?.(alert, true, false); }}
                                      style={{
                                        fontSize: "var(--pma-text-xs, 11.5px)", color: "#4338ca", background: "#f5f3ff", border: "1px solid #e0e7ff",
                                        borderRadius: "5px", padding: "2px 8px", cursor: "pointer", maxWidth: "min(320px, 100%)", minWidth: 0, boxSizing: "border-box",
                                        overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                                      }}
                                      title={sanitizeSpreadsheetTerms(stripRowInfo(latestNote.text || ""))}
                                    >
                                      {latestNote.authorName || latestNote.author || latestNote.authorEmail ? `${latestNote.authorName || latestNote.author || latestNote.authorEmail}: ` : ""}
                                      {sanitizeSpreadsheetTerms(stripRowInfo(latestNote.text || ""))}
                                      {latestNote.timestamp || latestNote.createdAt ? ` · ${formatAlertNoteDate(latestNote.timestamp || latestNote.createdAt)}` : ""}
                                    </span>
                                  )}
                                </>
                              );
                            })()}
                            <button
                              className="triage-btn no-click-spinner"
                              onClick={() => acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex)}
                              disabled={isExiting || Boolean(user?.isReadOnly)}
                              style={{
                                ...styles.buttonSecondary,
                                fontSize: "var(--pma-text-sm, 12px)",
                                padding: "4px 12px",
                                whiteSpace: "nowrap",
                                ...(exitState?.kind === "acknowledged" ? { color: "#16a34a", borderColor: "#86efac", background: "#f0fdf4" } : {}),
                                ...(user?.isReadOnly ? { opacity: 0.5, cursor: "not-allowed" } : {}),
                              }}
                            >
                              {exitState?.kind === "acknowledged" ? "Acknowledged" : "Acknowledge"}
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

      {/* Sticky bulk action bar for Proactive (Client Managers / Non-admins) */}
      {!user?.isReadOnly && proactiveBulkMode && proactiveBulkSelected?.size > 0 && (
        <div style={{
          position: "sticky", bottom: 0, background: "#fff", borderTop: "2px solid #7c3aed",
          padding: "12px", display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap",
          boxShadow: "0 -2px 8px rgba(0,0,0,0.08)", zIndex: 10, marginTop: "12px"
        }}>
          <ToastBottomOffsetReserve offsetKey="alert-bulk-nonadmin" heightPx={66} />
          <span style={{ fontSize: "var(--pma-text-base, 13px)", color: "#5b21b6", fontWeight: "600", flex: 1 }}>
            {proactiveBulkSelected.size} alert{proactiveBulkSelected.size !== 1 ? "s" : ""} selected
          </span>
          {typeof proactiveBulkSnooze === "function" && (
            <>
              <button
                type="button"
                className="triage-btn"
                onClick={() => proactiveBulkSnooze("1_week")}
                disabled={proactiveBulkSubmitting}
                style={{
                  background: "#fffbeb", color: "#b45309", border: "1px solid #fcd34d", borderRadius: "6px",
                  padding: "6px 12px", fontWeight: "600", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer",
                  opacity: proactiveBulkSubmitting ? 0.5 : 1
                }}
              >
                Snooze 1 week
              </button>
              <button
                type="button"
                className="triage-btn"
                onClick={() => proactiveBulkSnooze("month_end")}
                disabled={proactiveBulkSubmitting}
                style={{
                  background: "#fffbeb", color: "#b45309", border: "1px solid #fcd34d", borderRadius: "6px",
                  padding: "6px 12px", fontWeight: "600", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer",
                  opacity: proactiveBulkSubmitting ? 0.5 : 1
                }}
              >
                Until month-end
              </button>
            </>
          )}
          {typeof bulkAcknowledgeProactive === "function" && (
            <button
              type="button"
              className="triage-btn"
              onClick={bulkAcknowledgeProactive}
              disabled={proactiveBulkSubmitting}
              style={{
                background: "#f5f3ff", color: "#7c3aed", border: "1px solid #c4b5fd", borderRadius: "6px",
                padding: "6px 12px", fontWeight: "600", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer",
                opacity: proactiveBulkSubmitting ? 0.5 : 1
              }}
            >
              {proactiveBulkSubmitting ? <><Spinner />Acknowledging...</> : `Acknowledge ${proactiveBulkSelected.size} alert${proactiveBulkSelected.size !== 1 ? "s" : ""}`}
            </button>
          )}
          {typeof onOpenProactiveBulkTaskModal === "function" && (
            <button
              type="button"
              className="triage-btn"
              onClick={onOpenProactiveBulkTaskModal}
              disabled={proactiveBulkSubmitting}
              style={{
                background: "#d97706", color: "white", border: "none", borderRadius: "6px",
                padding: "6px 12px", fontWeight: "600", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer",
                opacity: proactiveBulkSubmitting ? 0.5 : 1
              }}
            >
              Snooze...
            </button>
          )}
        </div>
      )}

      {/* Full AutoLog entry modal */}
      {autoLogModalAlert && (() => {
        const modalRawDetail = autoLogModalAlert.detail || autoLogModalAlert.detailsSnippet || autoLogModalAlert.metadata?.details || "";
        const modalRawHeading = autoLogModalAlert.heading || autoLogModalAlert.metadata?.summary || "";
        const modalFullText = parseRetroactiveOutgoingsDetail(modalRawDetail, modalRawHeading).fullText || modalRawDetail;
        const modalDisplayText = String(modalFullText)
          .split(/\r?\n/)
          .map(l => (l.match(/^\s*/)?.[0] || "") + sanitizeSpreadsheetTerms(l.trim()))
          .join("\n");
        const modalCleanHeading = sanitizeSpreadsheetTerms(
          String(autoLogModalAlert.heading || "").replace(/\(\s*Δ\s*([+-]?£-?[\d,]+(?:\.\d+)?)\s*\)/g, "($1)")
        );

        return (
          <div style={styles.modalOverlay} onClick={e => { if (e.target === e.currentTarget) setAutoLogModalAlert(null); }}>
            <div style={{ ...styles.modalCard, maxWidth: "680px", width: "95%" }}>
              <h3 style={styles.modalTitle}>Retroactive P&amp;L expenses update</h3>
              <p style={{ ...styles.modalSubtitle, marginBottom: "8px" }}>
                <strong>Client:</strong> {autoLogModalAlert.clientName}
                {autoLogModalAlert.timestamp && <span style={{ marginLeft: "10px" }}>• <strong>Timestamp:</strong> {autoLogModalAlert.timestamp}</span>}
              </p>
              {modalCleanHeading && (
                <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#374151", marginBottom: "8px" }}>
                  {modalCleanHeading}
                </div>
              )}
              <div style={{
                fontFamily: "monospace",
                fontSize: "var(--pma-text-xs, 11px)",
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

      {totalVisibleAlertsCount === 0 && (
        <div style={{ textAlign: "center", padding: "40px 20px", color: "#666" }}>
          No alerts for this client
        </div>
      )}

      <style jsx>{`
        @media (max-width: 640px) {
          .non-admin-alert-card {
            padding: 12px 10px !important;
          }
        }
      `}</style>
    </div>
  );
}
