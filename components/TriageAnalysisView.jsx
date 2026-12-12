import React, { useState } from "react";
import Spinner from "./Spinner";
import DateInput from "./DateInput";
import TruncatedCode from "./TruncatedCode";
import { useTriage } from "../contexts/TriageContext";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useTasks } from "../contexts/TaskContext";
import { useAuth } from "../hooks/useAuth";
import { stripRowInfo, cleanUserFacingText, sanitizeSpreadsheetTerms, formatSeenTimestamp, isPlaceholderExpense, isPlaceholderInvoice, parseSheetDate, validateDateRange, isNoEndDateSentinel, formatJobEndDateDisplay, isCreditNoteAlert, formatSignedGbp } from "../utils/helpers";
import JobMatchCard, { buildJobsFromRows } from "./JobMatchCard";
import ExploreJobsModal from "./ExploreJobsModal";
import OutgoingsContractorPickerModal from "./OutgoingsContractorPickerModal";
import JobDetailModal from "./JobDetailModal";
import OutgoingsDetailModal from "./OutgoingsDetailModal";
import InvoicesNewJobModal from "./InvoicesNewJobModal";
import PlaceInvoiceModal from "./PlaceInvoiceModal";
import InvoiceDetailsModal from "./InvoiceDetailsModal";
import ExpenseDetailsModal from "./ExpenseDetailsModal";
import AlertSnoozeMenu from "./alerts/AlertSnoozeMenu";

export default function TriageAnalysisView({
  styles, setScreen, getFlagName, setActiveNav, handleNavTasks,
  isAdmin: propIsAdmin, user
}) {
  const auth = useAuth();
  const effectiveUser = user || auth?.user;
  const isSysAdmin = Boolean(
    !effectiveUser?.isReadOnly &&
    effectiveUser?.authProvider !== "EmailOTP" &&
    (effectiveUser?.isAdmin === true || effectiveUser?.role === "Admin") &&
    effectiveUser?.role !== "ClientManager" &&
    (propIsAdmin === undefined || propIsAdmin === true)
  );
  const isAdmin = isSysAdmin;
  const { openCreateTaskModal, setSnoozedTaskCount, refreshTaskCount } = useTasks();
  const {
    selectedClient, clientAlerts, currentClientAlertIndex, setCurrentClientAlertIndex,
    acceptError, setAcceptError, clientsWithFlags, setClientsWithFlags, fromCache, setFromCache,
    selectAlert, setClientAlerts, claudeAnalysis, setClaudeAnalysis,
    previousIgnoreReason, setPreviousIgnoreReason, acceptOption, isAccepting,
    isAnalyzing, setIsAnalyzing, existingTaskBanner, setExistingTaskBanner,
    showIgnoreModal, setShowIgnoreModal, ignoreReason, setIgnoreReason,
    ignoreReviewAfterDate, setIgnoreReviewAfterDate,
    isIgnoring, ignoreAlert, sessionId, processedAlerts, setProcessedAlerts,
    allNoActionResolved, resolvedNoActionFlags, handlePostClear,
    navigateAlertByDelta,
  } = useTriage();

  const { allClientsMap, addAssignedAppId, invalidateCachedClientData } = useAppGlobals();

  // Modals & Placement State
  const [exploreJobsOpen, setExploreJobsOpen] = useState(false);
  const [outgoingsPickerOpen, setOutgoingsPickerOpen] = useState(false);
  const [createNewJobOpen, setCreateNewJobOpen] = useState(false);
  const [placementPrompt, setPlacementPrompt] = useState(null);
  const [confirmJobModal, setConfirmJobModal] = useState(null);
  const [viewingJobTarget, setViewingJobTarget] = useState(null);
  const [viewingOutgoingsTarget, setViewingOutgoingsTarget] = useState(null);
  const [viewingInvoiceDetails, setViewingInvoiceDetails] = useState(null);
  const [viewingExpenseDetails, setViewingExpenseDetails] = useState(null);
  const [isSavingPlacement, setIsSavingPlacement] = useState(false);
  const [outgoingsOptionPrompt, setOutgoingsOptionPrompt] = useState(null);
  const [revenueMatchPromptModal, setRevenueMatchPromptModal] = useState(null);
  const [isCheckingCell, setIsCheckingCell] = useState(false);
  const [activeOptionIdx, setActiveOptionIdx] = useState(null);
  const [feedbackMessage, setFeedbackMessage] = useState("");
  const [splitDrafts, setSplitDrafts] = useState({});

  React.useEffect(() => {
    setRevenueMatchPromptModal(null);
  }, [currentClientAlertIndex]);

  React.useEffect(() => {
    if (!isAccepting && !isCheckingCell && !outgoingsOptionPrompt && !revenueMatchPromptModal) {
      setActiveOptionIdx(null);
    }
  }, [isAccepting, isCheckingCell, outgoingsOptionPrompt, revenueMatchPromptModal, currentClientAlertIndex]);

  React.useEffect(() => {
    if (!revenueMatchPromptModal || isAccepting) return;
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        setRevenueMatchPromptModal(null);
        setActiveOptionIdx(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [revenueMatchPromptModal, isAccepting]);

  React.useEffect(() => {
    if (
      showIgnoreModal ||
      exploreJobsOpen ||
      outgoingsPickerOpen ||
      createNewJobOpen ||
      placementPrompt ||
      confirmJobModal ||
      viewingJobTarget ||
      viewingOutgoingsTarget ||
      viewingInvoiceDetails ||
      viewingExpenseDetails ||
      outgoingsOptionPrompt ||
      revenueMatchPromptModal
    ) {
      return undefined;
    }
    const onKeyDown = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target;
      const tag = String(target?.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) return;
      if (e.key === "ArrowLeft" || e.key === "k" || e.key === "K") {
        e.preventDefault();
        navigateAlertByDelta(-1);
      } else if (e.key === "ArrowRight" || e.key === "j" || e.key === "J") {
        e.preventDefault();
        navigateAlertByDelta(1);
      } else if (e.key === "Escape") {
        e.preventDefault();
        setAcceptError("");
        setCurrentClientAlertIndex(0);
        setScreen("alertSelection");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    showIgnoreModal,
    exploreJobsOpen,
    outgoingsPickerOpen,
    createNewJobOpen,
    placementPrompt,
    confirmJobModal,
    viewingJobTarget,
    viewingOutgoingsTarget,
    viewingInvoiceDetails,
    viewingExpenseDetails,
    outgoingsOptionPrompt,
    revenueMatchPromptModal,
    navigateAlertByDelta,
    setAcceptError,
    setCurrentClientAlertIndex,
    setScreen,
  ]);

  const alert = clientAlerts[currentClientAlertIndex];
  let clientInfo = (clientsWithFlags || []).find(c => c.clientName === selectedClient?.clientName);
  if (!clientInfo?.clientId) {
    clientInfo = allClientsMap[selectedClient?.clientName] || selectedClient || {};
  }
  const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
  const targetClientName = selectedClient?.clientName || clientInfo?.clientName || alert?.clientName || "";
  const hasTargetClient = Boolean(targetClientId || targetClientName);
  const alertFlags = alert?.data?.flags || [];
  const isExpenseType = alert?.type === "expense" || alert?.flagType === "expenseDashboardDiscr" || alert?.flagType === "contractorsDashboardDiscr" || alert?.flagType === "passThroughDashboardDiscr" || alert?.sheetName === "DirComp";
  const isInvoiceType = alert?.type === "invoice" || alert?.flagType === "invoiceDashboardDiscr" || alert?.sheetName === "InvComp";
  const isCrmType = alert?.type === "crm" || alert?.sheetName === "CRMComp" || Boolean(alert?.alertType?.startsWith("crm")) || Boolean(alert?.flagType?.startsWith("crm"));

  const handleResolveAlertAfterPlacement = async (targetAlert, description) => {
    const alertId = `${targetAlert.sheetName}-${targetAlert.rowNumber}`;
    const uniqueId = targetAlert.fingerprintHash || `${targetAlert.flagType || targetAlert.type}-${targetAlert.sheetName}-${targetAlert.rowNumber}`;

    setProcessedAlerts(new Set([...processedAlerts, uniqueId]));
    if (targetClientId || targetClientName) {
      invalidateCachedClientData?.(targetClientId || targetClientName);
    }

    if (sessionId) {
      const scopedRemoveId = targetAlert?.fingerprintHash || `${targetAlert?.clientName || ""}:::${alertId}`;
      fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "remove_alert",
          sessionId,
          alertId: scopedRemoveId,
          ...(targetClientName ? { clientName: targetClientName } : {}),
        }),
      }).catch(() => { });
    }

    fetch("/api/triage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "record_decision",
        alert: targetAlert,
        decision: {
          action: "ACCEPTED",
          notes: description || "Placed from alert triage"
        }
      })
    }).catch(() => { });

    if (targetClientId || targetClientName) {
      fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "fire_outgoings_pull",
          ...(targetClientId ? { clientId: targetClientId } : {}),
          ...(targetClientName ? { clientName: targetClientName } : {})
        })
      }).catch(() => { });
    }

    const getAlertCategory = (a) => {
      if (!a) return "";
      if (a.type === "invoice" || a.sheetName === "InvComp" || a.flagType === "invoiceDashboardDiscr" || a.alertType === "invoiceDashboardDiscr") return "invoice";
      if (a.type === "expense" || a.sheetName === "DirComp" || String(a.flagType || "").includes("Discr") && !String(a.flagType || "").startsWith("crm")) return "expense";
      return a.type || a.sheetName || "";
    };
    const resolvedCategory = getAlertCategory(targetAlert);

    const targetFingerprint = targetAlert.fingerprintHash;
    const targetSheetRow = `${targetAlert.sheetName}-${targetAlert.rowNumber}`;
    const targetTxn = targetAlert.summary?.transactionId || targetAlert.summary?.appId;
    const siblingAlertsToRegenerate = [];
    const updatedAlerts = clientAlerts
      .filter(a => {
        if (targetFingerprint && a.fingerprintHash === targetFingerprint) return false;
        if (targetSheetRow && `${a.sheetName}-${a.rowNumber}` === targetSheetRow) return false;
        const aTxn = a.summary?.transactionId || a.summary?.appId;
        if (targetTxn && aTxn && String(aTxn) === String(targetTxn)) return false;
        return true;
      })
      .map(a => {
        if (resolvedCategory && getAlertCategory(a) === resolvedCategory) {
          const invalidated = { ...a, options: null };
          siblingAlertsToRegenerate.push(invalidated);
          return invalidated;
        }
        return a;
      });
    setClientAlerts(updatedAlerts);

    // Trigger immediate background regeneration of precomputed options for invalidated sibling alerts (max concurrency 2)
    if (siblingAlertsToRegenerate.length > 0) {
      const queue = [...siblingAlertsToRegenerate];
      const workerCount = Math.min(2, queue.length);
      Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (queue.length > 0) {
            const sibAlert = queue.shift();
            if (!sibAlert) break;
            try {
              const r = await fetch("/api/triage", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  action: "analyze_alert",
                  alert: sibAlert,
                  forceFresh: true,
                }),
              });
              const resData = await r.json();
              if (resData?.success && Array.isArray(resData.options)) {
                setClientAlerts((prev) =>
                  prev.map((item) =>
                    item.sheetName === sibAlert.sheetName && item.rowNumber === sibAlert.rowNumber
                      ? { ...item, options: resData.options }
                      : item
                  )
                );
              }
            } catch (_) { }
          }
        })
      );
    }

    let acceptedFlagType = targetAlert.flagType || targetAlert.alertType || targetAlert.type || "";
    if (acceptedFlagType === "invoice") acceptedFlagType = "invoiceDashboardDiscr";
    if (acceptedFlagType === "expense" || acceptedFlagType === "expenseDashboardDiscr") {
      acceptedFlagType = targetAlert.expenseCategoryType === "passthrough" ? "passThroughDashboardDiscr" : "contractorsDashboardDiscr";
    }
    if (acceptedFlagType === "crm") acceptedFlagType = "crmPipeAppDiscr";

    setClientsWithFlags(prev => prev.map(c => {
      if (c.clientName !== selectedClient?.clientName) return c;
      const updatedCounts = { ...(c.alertCounts || {}) };
      const updatedFlags = { ...(c.flags || {}) };
      if (updatedCounts[acceptedFlagType] > 0) updatedCounts[acceptedFlagType]--;
      if ((updatedCounts[acceptedFlagType] || 0) === 0) updatedFlags[acceptedFlagType] = false;
      return { ...c, alertCounts: updatedCounts, flags: updatedFlags };
    }));

    if (updatedAlerts.length === 0) {
      if (allNoActionResolved()) {
        handlePostClear([], resolvedNoActionFlags);
      } else {
        setScreen("alertSelection");
        setCurrentClientAlertIndex(0);
      }
    } else {
      setScreen("alertSelection");
      setCurrentClientAlertIndex(0);
    }
  };

  const handleInitiatePlaceOnJob = (jobArg, maybeSlotNum, maybeSlot, maybeRowNum, createNewRow = false, customLabel = null) => {
    let jobRow = jobArg;
    let slotNum = maybeSlotNum;
    let slot = maybeSlot;
    if (jobArg && typeof jobArg === "object" && jobArg.slotNum !== undefined && maybeSlotNum === undefined) {
      slotNum = jobArg.slotNum;
      slot = jobArg.slot;
      jobRow = {
        ...jobArg,
        client: jobArg.jobClient || jobArg.client,
        jobName: jobArg.jobName,
        projectCode: jobArg.projectCode,
        rowNum: jobArg.rowNum,
        tabName: jobArg.tabName || "Confirmed"
      };
    }
    const targetRowNum = maybeRowNum || jobRow.rowNum || jobRow.rows?.[0]?.rowNum;

    const isRetainer = String(jobRow.projectRetainer || jobRow.jobType || "").toLowerCase().includes("retainer");
    const slotLabel = customLabel || (createNewRow
      ? (isExpenseType ? "New Direct Cost" : "New Invoice Entry")
      : (isExpenseType
        ? `Direct Cost ${slotNum || 1}`
        : (isRetainer ? `Month ${slotNum || 1} Invoice` : `Invoice ${slotNum || 1}`)
      ));

    if (isExpenseType) {
      const amt = parseFloat(String(alert.summary?.amount || alert.data?.accounting?.[2] || "0").replace(/[£$€,\s]/g, "")) || 0;
      const desc = alert.summary?.description || alert.summary?.reference || alert.data?.accounting?.[1] || "Expense";
      const date = alert.summary?.date || alert.data?.accounting?.[0] || "";
      const vatRaw = alert.summary?.vatAmount !== undefined && alert.summary?.vatAmount !== "" ? alert.summary.vatAmount : (alert.data?.accounting?.[8] ?? "0");
      const vatNum = parseFloat(String(vatRaw).replace(/[£$€,\s]/g, "")) || 0;
      const vat = Math.abs(vatNum) > 0.005 ? "Yes" : "No";
      const txnId = alert.summary?.transactionId || alert.data?.accounting?.[6] || "";
      const status = alert.summary?.status || alert.data?.accounting?.[5] || "Received";

      setPlacementPrompt({
        type: "expense_job",
        jobClient: jobRow.client || selectedClient?.clientName,
        jobName: jobRow.jobName,
        projectCode: jobRow.projectCode || "",
        rowNum: targetRowNum,
        slotNum,
        slot,
        slotLabel,
        isRetainer,
        createNewRow: Boolean(createNewRow),
        tabName: "Confirmed",
        amount: amt,
        description: desc,
        date,
        vat,
        transactionId: txnId,
        status,
        daysToPay: 30
      });
    } else {
      const invNo = alert.summary?.invoiceNo || alert.data?.accounting?.[5] || "";
      const amt = parseFloat(String(alert.summary?.amount || alert.data?.accounting?.[2] || "0").replace(/[£$€,\s]/g, "")) || 0;
      const sentDate = alert.summary?.sentDate || alert.data?.accounting?.[6] || "";
      const datePaid = alert.summary?.datePaid || alert.data?.accounting?.[8] || "";
      const status = alert.summary?.status || alert.data?.accounting?.[9] || "Sent";
      const invoiceClient = String(alert.summary?.client || alert.data?.accounting?.[0] || "").trim();
      const existingJobClient = String(jobRow.client || "").trim();
      const clientDiffers = Boolean(invoiceClient && existingJobClient.toLowerCase() !== invoiceClient.toLowerCase());
      let computedDaysToPay = 30;
      if (String(status).toLowerCase() === "paid" && sentDate && datePaid) {
        const sDt = parseSheetDate(sentDate);
        const pDt = parseSheetDate(datePaid);
        if (sDt && pDt) {
          const diff = Math.round((pDt.getTime() - sDt.getTime()) / 86400000);
          if (!isNaN(diff) && diff >= 0 && diff <= 365) computedDaysToPay = diff;
        }
      }

      const detectedRechargedAmount = parseFloat(String(alert.summary?.rechargedAmount ?? alert.detectedRechargedAmount ?? 0)) || 0;
      const lineItems = Array.isArray(alert.summary?.lineItems)
        ? alert.summary.lineItems
        : (Array.isArray(alert.invoiceLineItems) ? alert.invoiceLineItems : []);

      const isCnItem = Boolean(alert?.isCreditNote || alert?.summary?.isCreditNote || isCreditNoteAlert(alert));
      const invTypeItem = alert?.invoiceType || alert?.summary?.invoiceType || "";
      const allocatedInvNumsItem = Array.isArray(alert?.allocatedInvoiceNumbers)
        ? alert.allocatedInvoiceNumbers
        : (Array.isArray(alert?.summary?.allocatedInvoiceNumbers) ? alert.summary.allocatedInvoiceNumbers : []);

      setPlacementPrompt({
        type: "invoice",
        job: jobRow,
        jobClient: existingJobClient || selectedClient?.clientName,
        existingJobClient,
        invoiceClient,
        clientDiffers,
        updateClientName: clientDiffers,
        jobName: jobRow.jobName,
        projectCode: jobRow.projectCode || "",
        rowNum: targetRowNum,
        slotNum,
        slot,
        slotLabel,
        isRetainer,
        createNewRow: Boolean(createNewRow),
        tabName: "Confirmed",
        invoiceNo: invNo,
        amount: amt,
        sentDate,
        status,
        daysToPay: computedDaysToPay,
        detectedRechargedAmount,
        lineItems,
        isCreditNote: isCnItem,
        invoiceType: invTypeItem,
        allocatedInvoiceNumbers: allocatedInvNumsItem,
        hasCashRefund: Boolean(alert?.hasCashRefund || alert?.summary?.hasCashRefund),
        remainingCredit: Number(alert?.remainingCredit ?? alert?.summary?.remainingCredit ?? 0) || 0,
      });
    }
  };

  const handleInitiatePlaceOnContractor = async ({ contractor, month, colLetter, sheetRow, cell, mode = "add_alongside" }) => {
    const amt = parseFloat(String(alert.summary?.amount || alert.data?.accounting?.[2] || "0").replace(/[£$€,\s]/g, "")) || 0;
    const desc = alert.summary?.description || alert.summary?.reference || alert.data?.accounting?.[1] || "Expense";
    const date = alert.summary?.date || alert.data?.accounting?.[0] || "";
    const status = alert.summary?.status || alert.data?.accounting?.[5] || "Received";
    const payDate = alert.summary?.datePaid || alert.summary?.payDate || alert.data?.accounting?.[7] || (status === "Paid" ? date : "");

    setIsSavingPlacement(true);
    setAcceptError("");
    try {
      const newBlock = {
        appId: alert.summary?.transactionId || alert.summary?.appId || alert.data?.accounting?.[6] || `EXP-${Date.now()}`,
        amount: amt,
        status: status || "",
        recDate: date || "",
        payDate: payDate || "",
        description: desc || ""
      };

      const existingBlocks = cell?.blocks || [];
      const rawCellNum =
        typeof cell?.numericValue === "number" && Number.isFinite(cell.numericValue)
          ? Math.round(cell.numericValue * 100) / 100
          : (cell?.value ? (parseFloat(String(cell.value).replace(/[£$€,\s]/g, "")) || 0) : 0);
      let effectiveExistingBlocks = existingBlocks;
      if (existingBlocks.length === 0 && rawCellNum > 0.001 && (mode === "add_alongside" || mode === "use_up")) {
        const cleanName = String(contractor?.name || "Row").trim().replace(/[^a-zA-Z0-9]/g, "");
        const shortCode = cleanName.slice(0, 5) || "Vend";
        const mMatch = String(month?.label || "").match(/([a-zA-Z]{3})[\s\-]*(\d{2,4})/);
        const dateStr = mMatch ? `${mMatch[1]}-${mMatch[2].slice(-2)}` : "Entry";
        const rand = Math.floor(1000 + Math.random() * 9000);
        effectiveExistingBlocks = [{
          appId: `PLACE-EXP-${dateStr}-${shortCode}-${rand}`,
          amount: rawCellNum,
          status: "",
          recDate: "",
          payDate: "",
          description: `Placeholder Entry - ${contractor?.name || "Contractor"}`,
        }];
      }
      const placeholderBlocks = effectiveExistingBlocks.filter(b => isPlaceholderExpense(b.appId, b.description, b.status));
      const nonPlaceholderBlocks = effectiveExistingBlocks.filter(b => !isPlaceholderExpense(b.appId, b.description, b.status));

      let updatedBlocks = [];
      if (mode === "replace") {
        updatedBlocks = [...nonPlaceholderBlocks, newBlock];
      } else if (mode === "use_up") {
        let remainingToDeduct = amt;
        const reducedPlaceholders = [];
        for (const pb of placeholderBlocks) {
          const pbAmount = parseFloat(pb.amount) || 0;
          const used = Math.min(remainingToDeduct, pbAmount);
          const newAmount = Math.round((pbAmount - used) * 100) / 100;
          remainingToDeduct -= used;
          if (newAmount > 0.004) {
            reducedPlaceholders.push({ ...pb, amount: newAmount });
          }
        }
        updatedBlocks = [...nonPlaceholderBlocks, ...reducedPlaceholders, newBlock];
      } else {
        updatedBlocks = [...effectiveExistingBlocks, newBlock];
      }

      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_outgoing_note",
          ...(targetClientId ? { clientId: targetClientId } : {}),
          clientName: selectedClient?.clientName || "",
          contractorName: contractor.name,
          sheetRow,
          colLetter,
          blocks: updatedBlocks,
        })
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Failed to update contractor note in Outgoings");

      if (addAssignedAppId && newBlock.appId) {
        addAssignedAppId(newBlock.appId, selectedClient?.clientName);
      }

      setOutgoingsPickerOpen(false);
      setPlacementPrompt(null);
      setFeedbackMessage(`✓ Placed expense of £${amt.toFixed(2)} on contractor ${contractor.name} (${month.label})`);
      await handleResolveAlertAfterPlacement(alert, `Placed expense of £${amt.toFixed(2)} on contractor ${contractor.name} (${month.label})`);
    } catch (err) {
      setAcceptError(`Error placing expense: ${err.message}`);
    } finally {
      setIsSavingPlacement(false);
    }
  };

  const handleOutgoingsOptionClick = async (option) => {
    setIsCheckingCell(true);
    setAcceptError("");
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "check_outgoings_cell",
          ...(targetClientId ? { clientId: targetClientId } : {}),
          clientName: targetClientName,
          categoryName: option.outgoingsData.categoryName,
          expenseMonth: option.outgoingsData.expenseMonth,
          expenseDate: option.outgoingsData.recDate || alert.summary?.date || "",
          amount: option.outgoingsData.amount
        })
      });
      const data = await res.json();
      if (!data.success) {
        await acceptOption(option, "add_alongside");
        return;
      }

      if (data.placeholderBlocks && data.placeholderBlocks.length > 0) {
        setOutgoingsOptionPrompt({
          option,
          contractorName: option.outgoingsData.categoryName,
          monthLabel: data.monthLabel,
          colLetter: data.colLetter,
          sheetRow: data.sheetRow,
          totalManual: data.totalManual,
          expAmount: parseFloat(option.outgoingsData.amount) || 0,
          canUseUp: data.canUseUp
        });
        return;
      }

      await acceptOption(option, "add_alongside");
    } catch (e) {
      console.error("check_outgoings_cell failed:", e);
      await acceptOption(option, "add_alongside");
    } finally {
      setIsCheckingCell(false);
    }
  };

  const executeConfirmedPlacement = async (modalConfirmData = null) => {
    if (!placementPrompt || !hasTargetClient) return;
    setIsSavingPlacement(true);
    setAcceptError("");

    try {
      if (placementPrompt.type === "invoice") {
        const confirmObj = modalConfirmData && typeof modalConfirmData === "object" && !modalConfirmData.nativeEvent ? modalConfirmData : {};
        const shouldSyncClient = confirmObj.updateClientName !== undefined
          ? Boolean(confirmObj.updateClientName && placementPrompt.invoiceClient)
          : Boolean(placementPrompt.updateClientName && placementPrompt.invoiceClient);
        const effectiveJobClient = shouldSyncClient ? placementPrompt.invoiceClient : placementPrompt.jobClient;
        const hasRech = confirmObj.ofWhichRechgd !== undefined && confirmObj.ofWhichRechgd !== "";
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "update_invoice_slot",
            fromTriage: true,
            ...(targetClientId ? { clientId: targetClientId } : {}),
            clientName: selectedClient?.clientName || targetClientName,
            tabName: placementPrompt.tabName || "Confirmed",
            rowNum: placementPrompt.rowNum,
            slotNum: placementPrompt.slotNum,
            ...(placementPrompt.jobUuid ? { jobUuid: placementPrompt.jobUuid } : {}),
            ...(placementPrompt.invoiceUuid ? { invoiceUuid: placementPrompt.invoiceUuid } : {}),
            createNewRow: Boolean(placementPrompt.createNewRow),
            jobClient: effectiveJobClient,
            jobName: placementPrompt.jobName,
            updateClientName: shouldSyncClient,
            newClientName: confirmObj.newClientName || placementPrompt.invoiceClient || "",
            updateJobRevenue: Boolean(confirmObj.updateJobRevenue),
            newJobRevenue: confirmObj.newJobRevenue,
            keepJobRevenue: Boolean(confirmObj.keepJobRevenue),
            unlinkExternalRevenue: Boolean(confirmObj.unlinkExternalRevenue),
            updateJobRecharged: Boolean(confirmObj.updateJobRecharged),
            newJobRecharged: confirmObj.newJobRecharged,
            invoice: {
              invoiceNo: placementPrompt.invoiceNo,
              amount: parseFloat(placementPrompt.amount) || 0,
              sentDate: placementPrompt.sentDate || "",
              daysToPay: placementPrompt.daysToPay !== undefined && placementPrompt.daysToPay !== null ? parseInt(placementPrompt.daysToPay, 10) : 30,
              status: placementPrompt.status || "Sent",
              ...(hasRech ? { ofWhichRechgd: confirmObj.ofWhichRechgd, costMonth: confirmObj.costMonth || "" } : {}),
            }
          })
        });
        const data = await res.json();
        const placedWord = placementPrompt.isCreditNote ? "credit note" : "invoice";
        if (!data.success) throw new Error(data.error || `Failed to place ${placedWord}`);

        if (addAssignedAppId && placementPrompt.invoiceNo) {
          addAssignedAppId(placementPrompt.invoiceNo, selectedClient?.clientName);
        }
        setPlacementPrompt(null);
        setExploreJobsOpen(false);
        const invDesc = placementPrompt.createNewRow
          ? `Added new ${placedWord} entry for ${placedWord} #${placementPrompt.invoiceNo} on ${placementPrompt.jobName}`
          : (placementPrompt.isRetainer && placementPrompt.slotLabel && !isPlaceholderInvoice(placementPrompt.slotLabel) && !placementPrompt.slotLabel.toLowerCase().includes("invoice") && !placementPrompt.slotLabel.toLowerCase().includes("placeholder")
            ? `Placed ${placedWord} #${placementPrompt.invoiceNo} on ${placementPrompt.jobName} (${placementPrompt.slotLabel})`
            : `Placed ${placedWord} #${placementPrompt.invoiceNo} on ${placementPrompt.jobName}`);
        await handleResolveAlertAfterPlacement(alert, invDesc);
      } else if (placementPrompt.type === "expense_job") {
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "update_expense_slot",
            fromTriage: true,
            ...(targetClientId ? { clientId: targetClientId } : {}),
            clientName: selectedClient?.clientName || targetClientName,
            tabName: placementPrompt.tabName || "Confirmed",
            rowNum: placementPrompt.rowNum,
            slotNum: placementPrompt.slotNum,
            ...(placementPrompt.jobUuid ? { jobUuid: placementPrompt.jobUuid } : {}),
            ...(placementPrompt.expenseUuid ? { expenseUuid: placementPrompt.expenseUuid } : {}),
            createNewRow: Boolean(placementPrompt.createNewRow),
            jobClient: placementPrompt.jobClient,
            jobName: placementPrompt.jobName,
            expense: {
              description: placementPrompt.description,
              amount: parseFloat(placementPrompt.amount) || 0,
              vat: placementPrompt.vat || "No",
              date: placementPrompt.date || "",
              daysToPay: parseInt(placementPrompt.daysToPay, 10) || 30,
              status: placementPrompt.status || "Received",
              transactionId: placementPrompt.transactionId || ""
            }
          })
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Failed to place expense on job");

        setPlacementPrompt(null);
        setExploreJobsOpen(false);
        const expDesc = placementPrompt.createNewRow
          ? `Added new direct cost entry for expense on ${placementPrompt.jobName}`
          : (placementPrompt.isRetainer && placementPrompt.slotLabel && !isPlaceholderExpense(placementPrompt.slotLabel) && !placementPrompt.slotLabel.toLowerCase().includes("cost") && !placementPrompt.slotLabel.toLowerCase().includes("placeholder")
            ? `Placed expense of £${placementPrompt.amount} on ${placementPrompt.jobName} (${placementPrompt.slotLabel})`
            : `Placed expense of £${placementPrompt.amount} on ${placementPrompt.jobName}`);
        await handleResolveAlertAfterPlacement(alert, expDesc);
      } else if (placementPrompt.type === "expense_contractor") {
        const newBlock = {
          appId: alert.summary?.transactionId || alert.summary?.appId || alert.data?.accounting?.[6] || `EXP-${Date.now()}`,
          amount: parseFloat(placementPrompt.amount) || 0,
          status: placementPrompt.status || "Received",
          recDate: placementPrompt.date || "",
          payDate: placementPrompt.payDate || "",
          description: placementPrompt.description || ""
        };
        const existingBlocks = placementPrompt.cell?.blocks || [];
        const updatedBlocks = [...existingBlocks, newBlock];

        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "update_outgoing_note",
            ...(targetClientId ? { clientId: targetClientId } : {}),
            clientName: selectedClient?.clientName || targetClientName,
            contractorName: placementPrompt.contractorName,
            sheetRow: placementPrompt.sheetRow,
            colLetter: placementPrompt.colLetter,
            blocks: updatedBlocks,
          })
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Failed to update contractor note in Outgoings");

        setPlacementPrompt(null);
        setOutgoingsPickerOpen(false);
        await handleResolveAlertAfterPlacement(alert, `Placed expense of £${placementPrompt.amount} on contractor ${placementPrompt.contractorName} (${placementPrompt.monthLabel})`);
      }
    } catch (err) {
      setAcceptError(`Error placing item: ${err.message}`);
    } finally {
      setIsSavingPlacement(false);
    }
  };

  const executeConfirmedJobCreation = async () => {
    if (!confirmJobModal || !hasTargetClient) return;
    const isRetainerModal = String(confirmJobModal.projectRetainer || "").toLowerCase() === "retainer";
    const dateCheck = validateDateRange(confirmJobModal.startDate, confirmJobModal.endDate, {
      allowNoEndDate: isRetainerModal && isNoEndDateSentinel(confirmJobModal.endDate),
      requireStart: false,
      requireEnd: false,
    });
    if (!dateCheck.valid) {
      setAcceptError(dateCheck.error || "End date cannot be earlier than start date.");
      return;
    }
    setIsSavingPlacement(true);
    setAcceptError("");

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "add_new_job",
          ...(targetClientId ? { clientId: targetClientId } : {}),
          clientName: selectedClient?.clientName || targetClientName,
          tabName: confirmJobModal.tabName || "Confirmed",
          jobData: {
            client: confirmJobModal.client.trim(),
            jobName: confirmJobModal.jobName.trim(),
            projectCode: confirmJobModal.projectCode.trim(),
            projectRetainer: confirmJobModal.projectRetainer || "Project",
            status: confirmJobModal.tabName || "Confirmed",
            likelihood: confirmJobModal.likelihood || "100",
            revenue: parseFloat(String(confirmJobModal.revenue || "0").replace(/[£$€,\s]/g, "")) || 0,
            directCosts: parseFloat(String(confirmJobModal.directCosts || "0").replace(/[£$€,\s]/g, "")) || 0,
            vat: confirmJobModal.vat || "Yes",
            dateConfirmed: new Date().toISOString().split("T")[0],
            startDate: confirmJobModal.startDate || "",
            endDate: confirmJobModal.endDate || "",
            invoices: [],
            expenses: []
          }
        })
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Failed to create job in Pulse");

      setConfirmJobModal(null);
      await handleResolveAlertAfterPlacement(alert, `Created new job "${confirmJobModal.jobName}" in Pulse from CRM`);
    } catch (err) {
      setAcceptError(`Error creating job: ${err.message}`);
    } finally {
      setIsSavingPlacement(false);
    }
  };
  const [isRefreshingCache, setIsRefreshingCache] = useState(false);
  const [updatingTaskAction, setUpdatingTaskAction] = useState(null); // "update" | "unsnooze" | null
  const [analyzingSource, setAnalyzingSource] = useState(null); // "rerun" | "ai" | null

  const progress = currentClientAlertIndex + 1;
  const isMissingFlag = String(alertFlags[0] || "").trim() === "1";
  const isMissingCost = isExpenseType && isMissingFlag;
  const isMissingInvoice = isInvoiceType && isMissingFlag;
  const isCrmMismatch = isCrmType && (alert?.subType === "field_mismatch" || (!isMissingFlag && alertFlags.length > 0));

  const otherDuplicateAlerts = (isInvoiceType && alert?.summary?.invoiceNo)
    ? clientAlerts.filter(a => {
      const thisId = alert.fingerprintHash || `${alert.sheetName}-${alert.rowNumber}`;
      const otherId = a.fingerprintHash || `${a.sheetName}-${a.rowNumber}`;
      if (thisId === otherId) return false;
      const otherInvNo = String(a.summary?.invoiceNo || a.data?.accounting?.[5] || "").trim();
      return otherInvNo && otherInvNo.toLowerCase() === String(alert.summary.invoiceNo).trim().toLowerCase();
    })
    : [];

  const isDuplicateInvoice = isInvoiceType && Boolean(
    alert?.isDuplicateInvoice ||
    (alert?.sheetName === "InvComp" && String(alert?.data?.flags?.[4] || "").trim() === "1") ||
    (alert?.spreadsheetItems && alert.spreadsheetItems.length > 1) ||
    otherDuplicateAlerts.length > 0
  );
  const spreadsheetItems = isInvoiceType ? (alert?.spreadsheetItems || []) : [];
  const rechargedDiagnosis = isInvoiceType ? (alert?.rechargedDiagnosis || null) : null;
  const hasRechargedInBreakdown = spreadsheetItems.some((it) => Number(it?.rechargedAmount || 0) > 0);

  const isDuplicateExpense = isExpenseType && Boolean(
    alert?.isDuplicateExpense ||
    (alert?.sheetName === "DirComp" && String(alert?.data?.flags?.[1] || "").trim() === "1") ||
    (alert?.expenseSpreadsheetItems && alert.expenseSpreadsheetItems.length > 1)
  );
  const expenseSpreadsheetItems = isExpenseType ? (alert?.expenseSpreadsheetItems || []) : [];
  const isContractorExpense = alert?.flagType === "contractorsDashboardDiscr" || alert?.expenseCategoryType === "contractor";
  const isCreditNote = isInvoiceType && isCreditNoteAlert(alert);
  const docLabel = isCreditNote ? "credit note" : "invoice";
  const DocLabel = isCreditNote ? "Credit note" : "Invoice";
  const allocatedInvNums = isCreditNote
    ? (Array.isArray(alert?.allocatedInvoiceNumbers)
      ? alert.allocatedInvoiceNumbers
      : (Array.isArray(alert?.summary?.allocatedInvoiceNumbers) ? alert.summary.allocatedInvoiceNumbers : []))
    : [];
  const rawAccTool = String(
    alert?.accountingTool ||
    selectedClient?.accountingTool ||
    allClientsMap?.[selectedClient?.clientName]?.accountingTool ||
    ""
  ).trim();
  const accountingLabel = rawAccTool && rawAccTool.toLowerCase() !== "none" ? rawAccTool : "Accounting";

  return (
    <div className="pma-page-container" style={styles.container}>
      <div style={styles.header}>
        <h1 style={styles.title}>Alerts</h1>
        <p style={styles.subtitle}>{selectedClient?.clientName} - Alert {progress} of {clientAlerts.length}</p>
      </div>

      <div style={styles.card}>
        {feedbackMessage && (
          <div style={{
            marginBottom: "16px",
            padding: "10px 16px",
            background: "#ecfdf5",
            border: "1px solid #6ee7b7",
            borderRadius: "8px",
            color: "#065f46",
            fontSize: "13px",
            fontWeight: "600",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between"
          }}>
            <span>{feedbackMessage}</span>
            <button
              type="button"
              onClick={() => setFeedbackMessage("")}
              style={{ background: "none", border: "none", color: "#065f46", cursor: "pointer", fontSize: "14px", fontWeight: "700" }}
            >
              ✕
            </button>
          </div>
        )}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px", marginBottom: "16px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <button className="triage-btn" onClick={() => { setAcceptError(""); setCurrentClientAlertIndex(0); setScreen("alertSelection"); }} style={{ ...styles.buttonSecondary, fontSize: "13px" }} title="Back to alerts (Esc)">
              ← Back to alerts
            </button>
            {clientAlerts.length > 1 && (
              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="triage-btn"
                  disabled={currentClientAlertIndex <= 0}
                  onClick={() => navigateAlertByDelta(-1)}
                  style={{ ...styles.buttonSecondary, fontSize: "12.5px", padding: "6px 10px", opacity: currentClientAlertIndex <= 0 ? 0.45 : 1 }}
                  title="Previous alert (← or k)"
                >
                  ← Previous
                </button>
                <button
                  type="button"
                  className="triage-btn"
                  disabled={currentClientAlertIndex >= clientAlerts.length - 1}
                  onClick={() => navigateAlertByDelta(1)}
                  style={{ ...styles.buttonSecondary, fontSize: "12.5px", padding: "6px 10px", opacity: currentClientAlertIndex >= clientAlerts.length - 1 ? 0.45 : 1 }}
                  title="Next alert (→ or j)"
                >
                  Next →
                </button>
              </div>
            )}
          </div>
        </div>
        <div style={styles.alertHeader}>
          <h2 className="pma-alert-detail-title" style={styles.alertTitle}>
            {alert.clientName || alert.type || "Financial Alert"}
            {isAdmin && fromCache && (
              <span style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                <span style={styles.cacheBadge}>⚡ Cached</span>
                <button className="triage-btn" disabled={isRefreshingCache} onClick={async () => {
                  setIsRefreshingCache(true);
                  try {
                    const bustRes = await fetch("/api/triage", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({
                        action: "bust_cache",
                        fingerprintHash: alert.fingerprintHash || undefined,
                        rowNumber: alert.rowNumber,
                        sheetName: alert.sheetName,
                      }),
                    });
                    const bustData = await bustRes.json();
                    if (!bustData.success) {
                      console.error("Cache bust failed:", bustData.error);
                      return;
                    }
                    setFromCache(false);

                    // CRITICAL FIX: Delete the old options from local React memory so selectAlert is forced to fetch fresh data
                    const freshAlert = { ...clientAlerts[currentClientAlertIndex] };
                    delete freshAlert.options;
                    delete freshAlert._liveRecheckedInSession;

                    setClientAlerts(prev => {
                      const newAlerts = [...prev];
                      newAlerts[currentClientAlertIndex] = freshAlert;
                      return newAlerts;
                    });

                    // Small delay to ensure Sheets write has committed before re-fetching
                    await new Promise(r => setTimeout(r, 1000));
                    await selectAlert(freshAlert);
                  } catch (e) { console.error("Cache bust failed:", e); }
                  finally { setIsRefreshingCache(false); }
                }} style={{ fontSize: "11px", padding: "2px 8px", background: "#f0f0f0", border: "1px solid #ccc", borderRadius: "4px", cursor: isRefreshingCache ? "default" : "pointer", color: "#555", display: "inline-flex", alignItems: "center", gap: "4px", opacity: isRefreshingCache ? 0.7 : 1 }}>
                  {isRefreshingCache ? <><Spinner size={10} color="#555" /> Refreshing...</> : "↻ Refresh"}
                </button>
              </span>
            )}
          </h2>
          <span style={styles.alertCounter}>{progress}/{clientAlerts.length}</span>
        </div>

        {(alert.flagType || alert.alertType || alert.type) && (() => {
          const key = alert.flagType || alert.alertType || alert.type;
          const fullName = getFlagName(key, alert);
          return (
            <div className="pma-alert-detail-banner" style={{ ...styles.alertMetadata, fontSize: "15px", fontWeight: "600", padding: "14px", marginBottom: "16px", color: "#1d4ed8", backgroundColor: "#eff6ff", borderLeft: "4px solid #3b82f6" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span>{fullName}</span>
                {(alert.firstSeen || alert.lastSeen) && (
                  <span style={{ fontSize: "11px", color: "#3b82f6", fontWeight: "500", opacity: 0.8 }}>
                    {alert.firstSeen ? `First seen: ${formatSeenTimestamp(alert.firstSeen)}` : ""}
                    {alert.firstSeen && alert.lastSeen ? " · " : ""}
                    {alert.lastSeen ? `Last seen: ${formatSeenTimestamp(alert.lastSeen)}` : ""}
                  </span>
                )}
              </div>
            </div>
          );
        })()}

        {alert.type === "locked" && alert.summary?.lockedMessage && (
          <div style={{ ...styles.alertSummary, marginBottom: "20px", backgroundColor: "#fff3e0", borderLeft: "4px solid #f59e0b" }}>
            <h3 style={{ fontSize: "13px", fontWeight: "700", marginBottom: "8px", color: "#92400e", textTransform: "uppercase", letterSpacing: "0.5px" }}>
              Automation in progress
            </h3>
            <div style={{ fontSize: "13px", lineHeight: "1.6", color: "#78350f" }}>
              {alert.summary.lockedMessage}
            </div>
          </div>
        )}

        {(isInvoiceType || isExpenseType) && alert.summary && alert.type !== "locked" && (
          <div className="pma-alert-card" style={{
            ...styles.alertSummary, marginBottom: "20px",
            backgroundColor: alert.type === "expense" ? "#fffbeb" : "#eff6ff",
            borderLeft: `4px solid ${alert.type === "expense" ? "#d97706" : "#2563eb"}`
          }}>
            <h3 className="pma-alert-detail-title" style={{ fontSize: "17px", fontWeight: "700", marginBottom: "8px", color: alert.type === "expense" ? "#92400e" : "#1e40af" }}>
              ⚠ {alert.type === "expense" ? (() => {
                const expFlags = alert.data?.flags || [];
                const isMissing = String(expFlags[0] || "").trim() === "1";
                if (isMissing) return "Expense in accounting system, missing from Pulse";
                const expFlagNames = [null, isAdmin ? "Duplicate app ID" : "Duplicate in Pulse", "Description mismatch", "Amount mismatch", "VAT mismatch", "Received date mismatch", "Pay date mismatch", "Status mismatch"];
                const active = expFlags.map((v, i) => String(v || "").trim() === "1" && expFlagNames[i] ? expFlagNames[i] : null).filter(Boolean);
                return active.length > 0 ? `Field mismatch: ${active.join(", ").toLowerCase()}` : "Expense discrepancy";
              })()
                : (() => {
                  const flags = alert.data?.flags || [];
                  const isMissing = String(flags[0] || "").trim() === "1";
                  if (isMissing) return `${DocLabel} in accounting system, missing from Pulse`;
                  const invFlagNames2 = [
                    null,
                    "Client mismatch",
                    "Amount mismatch",
                    isCreditNote ? "Issue date mismatch" : "Sent date mismatch",
                    isAdmin ? `Duplicate ${docLabel} in sheet` : `Duplicate ${docLabel} in Pulse`,
                    "Pay date mismatch",
                    "Status mismatch",
                  ];
                  const active = flags.map((v, i) => String(v || "").trim() === "1" && invFlagNames2[i] ? invFlagNames2[i] : null).filter(Boolean);
                  return active.length > 0 ? `Field mismatch: ${active.join(", ").toLowerCase()}` : `${DocLabel} discrepancy`;
                })()
              }
            </h3>
            <div style={{ fontSize: "13px", lineHeight: "1.6", color: "#333" }}>
              {alert.type === "expense" ? (
                // Expense display
                <>
                  {(alert.summary.transactionId || alert.summary.reference) && (
                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "2px" }}>
                      {alert.summary.reference && <span><strong>Reference:</strong> {alert.summary.reference}</span>}
                      <button
                        type="button"
                        onClick={() => {
                          setViewingExpenseDetails({
                            expenseId: alert.summary.transactionId || alert.summary.appId || "",
                            reference: alert.summary.reference || "",
                            description: alert.summary.description || "",
                            ...(targetClientId ? { clientId: targetClientId } : {}),
                            clientName: selectedClient?.clientName || clientInfo?.clientName || "",
                            fallbackSummary: {
                              description: alert.summary.description || "",
                              reference: alert.summary.reference || "",
                              accountName: alert.summary.accountName || "",
                              amount: alert.summary.amount,
                              vatAmount: alert.summary.vatAmount,
                              date: alert.summary.date || "",
                              status: alert.summary.status || "",
                            },
                          });
                        }}
                        style={{
                          padding: "2px 8px",
                          borderRadius: "5px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: "#475569",
                          fontSize: "11px",
                          fontWeight: "600",
                          cursor: "pointer",
                          whiteSpace: "nowrap",
                        }}
                      >
                        View details
                      </button>
                    </div>
                  )}
                  {alert.summary.description && <div><strong>Description:</strong> {alert.summary.description}</div>}
                  <div><strong>Amount:</strong> £{alert.summary.amount.toFixed(2)}{(() => {
                    const vat = parseFloat(String(alert.summary.vatAmount || "0").replace(/[£$€,\s]/g, "")) || 0;
                    return vat > 0 ? " +VAT" : " (no VAT)";
                  })()}</div>
                  {alert.summary.date && <div><strong>Date:</strong> {alert.summary.date}</div>}
                  {alert.summary.accountName && <div><strong>Account name:</strong> {alert.summary.accountName}</div>}
                  {alert.summary.status && <div><strong>Status:</strong> {alert.summary.status}</div>}
                  {alert.summary.transactionId && <div><strong>Transaction ID:</strong> {alert.summary.transactionId}</div>}
                </>
              ) : (
                // Invoice / Credit note display
                <>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    <span><strong>{isCreditNote ? "Credit note number:" : "Invoice number:"}</strong> {alert.summary.invoiceNo}</span>
                    {isCreditNote && (
                      <span style={{
                        padding: "1px 8px",
                        borderRadius: "10px",
                        fontSize: "11px",
                        fontWeight: "600",
                        background: "#ffe4e6",
                        color: "#9f1239",
                        border: "1px solid #fecdd3",
                      }}>
                        Credit note
                      </span>
                    )}
                    {alert.summary?.invoiceNo && (
                      <button
                        type="button"
                        onClick={() => {
                          setViewingInvoiceDetails({
                            invoiceNo: alert.summary.invoiceNo,
                            ...(targetClientId ? { clientId: targetClientId } : {}),
                            clientName: selectedClient?.clientName || clientInfo?.clientName || "",
                            initialLineItems: Array.isArray(alert.summary?.lineItems)
                              ? alert.summary.lineItems
                              : (Array.isArray(alert.invoiceLineItems) ? alert.invoiceLineItems : []),
                            fallbackSummary: {
                              client: alert.summary.client || "",
                              jobName: alert.summary.job || "",
                              amount: alert.summary.amount,
                              vatAmount: alert.summary.vatIncluded,
                              sentDate: alert.summary.sentDate || "",
                              status: alert.summary.status || "",
                              rechargedAmountGbp: Number(alert.summary.rechargedAmount || alert.detectedRechargedAmount || 0),
                              isCreditNote,
                            },
                          });
                        }}
                        style={{
                          padding: "2px 8px",
                          borderRadius: "5px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: "#475569",
                          fontSize: "11px",
                          fontWeight: "600",
                          cursor: "pointer",
                          whiteSpace: "nowrap",
                        }}
                      >
                        View details
                      </button>
                    )}
                  </div>
                  <div><strong>Amount:</strong> {formatSignedGbp(alert.summary.amount, { useCommas: false })}{alert.summary.vatIncluded && Math.abs(alert.summary.vatIncluded) > 0.005 ? " +VAT" : " (no VAT)"}</div>
                  {(Math.abs(alert.summary.rechargedAmount || 0) > 0.005 || Math.abs(alert.detectedRechargedAmount || 0) > 0.005) && (
                    <div>
                      <strong>Detected recharged expenses:</strong> {formatSignedGbp(alert.summary.rechargedAmount || alert.detectedRechargedAmount || 0, { useCommas: false })}
                    </div>
                  )}
                  <div><strong>Client:</strong> {alert.summary.client}</div>
                  {alert.summary.job && <div><strong>Description:</strong> {alert.summary.job}</div>}
                  {alert.summary.sentDate && <div><strong>{isCreditNote ? "Issue date:" : "Sent:"}</strong> {alert.summary.sentDate}</div>}
                  {isCreditNote && allocatedInvNums.length > 0 && (
                    <div><strong>Allocated to:</strong> {allocatedInvNums.map((n) => `#${String(n).replace(/^#/, "")}`).join(", ")}</div>
                  )}
                  {alert.summary.status && <div><strong>Status:</strong> {alert.summary.status}</div>}
                </>
              )}
            </div>
            {/* Field-by-field comparison lines & amount table for mismatched fields */}
            {(() => {
              const flags = alert.data?.flags || [];
              const isMissing = String(flags[0] || "").trim() === "1";
              if (isMissing) return null;
              const acc = alert.data?.accounting || [];
              const conf = alert.data?.confirmed || [];
              let mismatchLines = [];
              let amountComparison = null;

              const toNum = (val) => {
                if (val === null || val === undefined || val === "") return 0;
                const n = typeof val === "number" ? val : parseFloat(String(val).replace(/[£$€,\s]/g, ""));
                return Number.isFinite(n) ? n : 0;
              };
              const fmtMoney = (val) => formatSignedGbp(val, { useCommas: true });

              if (alert.type === "expense") {
                const expFlagNames = ["Missing cost", "Duplicate app ID", "Description mismatch", "Amount mismatch", "VAT mismatch", "Rec date mismatch", "Pay date mismatch", "Status mismatch"];
                const activeFlags = flags.map((v, i) => String(v || "").trim() === "1" && expFlagNames[i] ? expFlagNames[i] : null).filter(Boolean);

                const expAccNet = toNum(acc[2]);
                const expAccVat = toNum(acc[8]);
                const expAccGross = (acc[9] !== "" && acc[9] !== undefined)
                  ? toNum(acc[9])
                  : (expAccNet + expAccVat);
                const expPulseGross = toNum(conf[4]);
                const expPulseVat = toNum(conf[6]);
                const expPulseNet = (conf[5] !== "" && conf[5] !== undefined)
                  ? toNum(conf[5])
                  : (expPulseGross - expPulseVat);

                if (activeFlags.includes("Amount mismatch") || activeFlags.includes("VAT mismatch")) {
                  amountComparison = {
                    accNet: expAccNet,
                    accVat: expAccVat,
                    accGross: expAccGross,
                    pulseNet: expPulseNet,
                    pulseVat: expPulseVat,
                    pulseGross: expPulseGross,
                  };
                }

                const FIELD_DEFS = [
                  { name: "Duplicate app ID", line: `Duplicate entry: ${alert.summary?.reference ? `Expense ${alert.summary.reference}` : "This expense"} appears in multiple ${isAdmin ? "entries in the spreadsheet" : "entries in Pulse"} (${expenseSpreadsheetItems.length > 0 ? expenseSpreadsheetItems.length : 2} entries).` },
                  { name: "Description mismatch", line: `Description in ${accountingLabel}: ${acc[1] || "(blank)"}. Description in Pulse: ${conf[3] || "(blank)"}.` },
                  { name: "Rec date mismatch", line: `Received date in ${accountingLabel}: ${acc[0] || "(blank)"}. Received date in Pulse: ${conf[7] || "(blank)"}.` },
                  { name: "Pay date mismatch", line: `Pay date in ${accountingLabel}: ${acc[7] || "(blank)"}. Pay date in Pulse: ${conf[8] || "(blank)"}.` },
                  { name: "Status mismatch", line: `Status in ${accountingLabel}: ${acc[5] || "(blank)"}. Status in Pulse: ${conf[9] || "(blank)"}.` },
                ];
                mismatchLines = FIELD_DEFS.filter(f => activeFlags.includes(f.name));
              } else {
                const invFlagNames = ["Missing invoice", "Client mismatch", "Amount mismatch", "Sent date mismatch", "Duplicate invoice in sheet", "Pay date mismatch", "Status mismatch"];
                const activeFlags = flags.map((v, i) => String(v || "").trim() === "1" && invFlagNames[i] ? invFlagNames[i] : null).filter(Boolean);

                const accGrossNum = toNum(acc[2]);
                const accNetNum = toNum(acc[3]);
                const accVatNum = toNum(acc[4]);

                let pulseGross = alert.pulseAmounts?.gross;
                let pulseNet = alert.pulseAmounts?.net;
                let pulseVat = alert.pulseAmounts?.vat;

                if (pulseNet === undefined && spreadsheetItems.length > 0) {
                  pulseGross = spreadsheetItems.reduce((s, it) => s + (Number(it.grossAmount) || 0), 0);
                  pulseNet = spreadsheetItems.reduce((s, it) => s + (Number(it.netAmount) || 0), 0);
                  pulseVat = spreadsheetItems.reduce((s, it) => s + (Number(it.vatAmount) || 0), 0);
                }

                if (pulseGross === undefined || pulseGross === null) {
                  pulseGross = toNum(conf[2]);
                }

                if (pulseNet === undefined || pulseNet === null) {
                  const confGrossNum = toNum(conf[2]);
                  if (Math.abs(confGrossNum) > 0.005 && Math.abs(accNetNum) > 0.005 && Math.abs(accVatNum) > 0.005) {
                    const rate = accVatNum / accNetNum;
                    pulseNet = confGrossNum / (1 + rate);
                    pulseVat = confGrossNum - pulseNet;
                  } else if (Math.abs(confGrossNum) > 0.005) {
                    pulseNet = confGrossNum;
                    pulseVat = 0;
                  } else {
                    pulseNet = 0;
                    pulseVat = 0;
                  }
                }

                if (activeFlags.includes("Amount mismatch")) {
                  amountComparison = {
                    accNet: accNetNum,
                    accVat: accVatNum,
                    accGross: accGrossNum,
                    pulseNet: Number(pulseNet) || 0,
                    pulseVat: Number(pulseVat) || 0,
                    pulseGross: Number(pulseGross != null ? pulseGross : conf[2]) || 0,
                  };
                }

                const FIELD_DEFS = [
                  { name: "Client mismatch", line: `Client in ${accountingLabel}: ${acc[0] || "(blank)"}. Client in Pulse: ${conf[1] || "(blank)"}.` },
                  { name: "Sent date mismatch", line: `${isCreditNote ? "Issue date" : "Sent date"} in ${accountingLabel}: ${acc[6] || "(blank)"}. ${isCreditNote ? "Issue date" : "Sent date"} in Pulse: ${conf[3] || "(blank)"}.` },
                  { name: "Duplicate invoice in sheet", line: `Duplicate ${docLabel} number: ${DocLabel} #${alert.summary?.invoiceNo || acc[5] || conf[0]} appears in multiple ${isAdmin ? "rows in the spreadsheet" : "entries in Pulse"} (${spreadsheetItems.length > 0 ? spreadsheetItems.length : 2} entries).` },
                  { name: "Pay date mismatch", line: `Pay date in ${accountingLabel}: ${acc[8] || "(blank)"}. Pay date in Pulse: ${conf[4] || "(blank)"}.` },
                  { name: "Status mismatch", line: `Status in ${accountingLabel}: ${acc[9] || "(blank)"}. Status in Pulse: ${conf[5] || "(blank)"}.` },
                ];
                mismatchLines = FIELD_DEFS.filter(f => activeFlags.includes(f.name));
              }

              if (mismatchLines.length === 0 && !amountComparison) return null;

              const renderDiffCell = (accVal, pulseVal) => {
                const diff = Math.round(((Number(accVal) || 0) - (Number(pulseVal) || 0)) * 100) / 100;
                const isDiff = Math.abs(diff) >= 0.01;
                return (
                  <td
                    style={{
                      padding: "6px 10px",
                      textAlign: "right",
                      fontVariantNumeric: "tabular-nums",
                      fontWeight: isDiff ? "700" : "500",
                      color: isDiff ? "#b91c1c" : "#64748b",
                      backgroundColor: isDiff ? "#fef2f2" : "transparent",
                    }}
                  >
                    {isDiff ? formatSignedGbp(diff, { showPlus: true, useCommas: true }) : "£0.00"}
                  </td>
                );
              };

              return (
                <div style={{ display: "flex", flexDirection: "column", gap: "8px", fontSize: "13px", color: "#333", marginTop: "10px", paddingTop: "10px", borderTop: "1px solid rgba(0,0,0,0.08)" }}>
                  {amountComparison && (
                    <div style={{ background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: "6px", overflow: "hidden", maxWidth: "560px" }}>
                      <div style={{ background: "#f8fafc", padding: "5px 10px", fontSize: "11.5px", fontWeight: "700", color: "#334155", borderBottom: "1px solid #e2e8f0" }}>
                        Amount comparison ({accountingLabel} vs Pulse)
                      </div>
                      <div style={{ overflowX: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                          <thead>
                            <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569", fontSize: "11px" }}>
                              <th style={{ padding: "6px 10px", textAlign: "left", fontWeight: "600" }}>Source</th>
                              <th style={{ padding: "6px 10px", textAlign: "right", fontWeight: "600" }}>Net (excl. VAT)</th>
                              <th style={{ padding: "6px 10px", textAlign: "right", fontWeight: "600" }}>VAT</th>
                              <th style={{ padding: "6px 10px", textAlign: "right", fontWeight: "600" }}>Gross (incl. VAT)</th>
                            </tr>
                          </thead>
                          <tbody>
                            <tr style={{ borderBottom: "1px solid #f1f5f9", color: "#0f172a" }}>
                              <td style={{ padding: "6px 10px", fontWeight: "600" }}>{accountingLabel}</td>
                              <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtMoney(amountComparison.accNet)}</td>
                              <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtMoney(amountComparison.accVat)}</td>
                              <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", fontWeight: "600" }}>{fmtMoney(amountComparison.accGross)}</td>
                            </tr>
                            <tr style={{ borderBottom: "1px solid #e2e8f0", color: "#0f172a" }}>
                              <td style={{ padding: "6px 10px", fontWeight: "600" }}>Pulse</td>
                              <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtMoney(amountComparison.pulseNet)}</td>
                              <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtMoney(amountComparison.pulseVat)}</td>
                              <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", fontWeight: "600" }}>{fmtMoney(amountComparison.pulseGross)}</td>
                            </tr>
                            <tr style={{ background: "#f8fafc", borderTop: "1px solid #e2e8f0" }}>
                              <td style={{ padding: "6px 10px", fontWeight: "700", color: "#334155" }}>Difference</td>
                              {renderDiffCell(amountComparison.accNet, amountComparison.pulseNet)}
                              {renderDiffCell(amountComparison.accVat, amountComparison.pulseVat)}
                              {renderDiffCell(amountComparison.accGross, amountComparison.pulseGross)}
                            </tr>
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                  {mismatchLines.map(f => <div key={f.name}>{f.line}</div>)}
                </div>
              );
            })()}
          </div>
        )}

        {rechargedDiagnosis && (
          <div style={{
            backgroundColor: "#f0f9ff",
            border: "1.5px solid #7dd3fc",
            borderRadius: "8px",
            padding: "14px 16px",
            marginBottom: "16px",
            color: "#0c4a6e"
          }}>
            <div style={{ fontWeight: "700", fontSize: "14px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <span>{rechargedDiagnosis.isSplitInvoice ? "Split invoice — recharged expenses mismatch" : "Recharged expenses mismatch"}</span>
              <span style={{
                background: "#0284c7",
                color: "#ffffff",
                padding: "2px 8px",
                borderRadius: "4px",
                fontSize: "11px",
                fontWeight: "700"
              }}>
                {`${rechargedDiagnosis.rechargedDiff >= 0 ? "+" : "-"}£${Math.abs(rechargedDiagnosis.rechargedDiff || 0).toFixed(2)}`}
              </span>
            </div>
            <div style={{ fontSize: "13px", marginTop: "6px", lineHeight: "1.5" }}>
              {rechargedDiagnosis.summary}
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "10px", fontSize: "12px" }}>
              <span style={{ background: "#ffffff", border: "1px solid #bae6fd", borderRadius: "6px", padding: "4px 10px", color: "#0369a1" }}>
                <strong>Fee revenue matched:</strong> £{Number(rechargedDiagnosis.accountingFee || 0).toFixed(2)}
              </span>
              <span style={{ background: "#ffffff", border: "1px solid #bae6fd", borderRadius: "6px", padding: "4px 10px", color: "#334155" }}>
                <strong>Pulse recharged:</strong> £{Number(rechargedDiagnosis.pulseRecharged || 0).toFixed(2)}
              </span>
              <span style={{ background: "#ffffff", border: "1px solid #bae6fd", borderRadius: "6px", padding: "4px 10px", color: "#0f172a" }}>
                <strong>Invoice recharged:</strong> £{Number(rechargedDiagnosis.accountingRecharged || 0).toFixed(2)}
              </span>
            </div>
            {Array.isArray(rechargedDiagnosis.rechargedLines) && rechargedDiagnosis.rechargedLines.length > 0 && (
              <div style={{ marginTop: "10px", background: "#ffffff", border: "1px solid #bae6fd", borderRadius: "6px", padding: "8px 10px" }}>
                <div style={{ fontSize: "11px", fontWeight: "700", color: "#0369a1", marginBottom: "4px" }}>
                  Detected recharged invoice lines
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "12px", color: "#1e293b" }}>
                  {rechargedDiagnosis.rechargedLines.map((li, lIdx) => (
                    <div key={lIdx} style={{ display: "flex", justifyContent: "space-between", gap: "12px" }}>
                      <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
                        {li.description || "Recharged expense"}
                        {li.accountName ? <span style={{ color: "#64748b" }}> ({li.accountName})</span> : null}
                      </span>
                      <span style={{ fontWeight: "600", whiteSpace: "nowrap" }}>£{Number(li.amountGbp || 0).toFixed(2)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {rechargedDiagnosis.hasSplitCostMonth && (
              <div style={{ marginTop: "8px", fontSize: "12px", color: "#92400e", background: "#fffbeb", border: "1px solid #fcd34d", borderRadius: "5px", padding: "6px 10px" }}>
                This invoice uses split cost months — please review the monthly split in Edit invoice after applying this fix.
              </div>
            )}
          </div>
        )}

        {isDuplicateInvoice && (
          <div style={{
            backgroundColor: "#fffbeb", border: "1.5px solid #f59e0b",
            borderRadius: "6px", padding: "14px 16px", marginBottom: "16px",
            color: "#92400e"
          }}>
            <div style={{ fontWeight: "700", fontSize: "14px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <span>{rechargedDiagnosis?.isSplitInvoice ? `Split ${docLabel} breakdown` : `Duplicate ${docLabel} in Pulse notice`}</span>
              <span style={{ background: "#d97706", color: "white", padding: "2px 8px", borderRadius: "4px", fontSize: "11px", fontWeight: "700" }}>
                {spreadsheetItems.length > 0 ? `${spreadsheetItems.length} Pulse entries` : `Duplicate ${docLabel} no.`}
              </span>
              {alert.summary?.invoiceNo && <span style={{ fontSize: "13px", color: "#78350f" }}>{DocLabel} #{alert.summary.invoiceNo}</span>}
            </div>
            <div style={{ fontSize: "13px", marginTop: "6px", lineHeight: "1.5" }}>
              {rechargedDiagnosis?.isSplitInvoice ? (
                <>This {docLabel} is split across <strong>{spreadsheetItems.length} jobs in Pulse</strong> against a single accounting {docLabel}.</>
              ) : spreadsheetItems.length > 0 ? (
                <>This {docLabel} number appears in <strong>{spreadsheetItems.length} distinct entries/jobs in Pulse</strong>, but only <strong>once in accounting</strong>.</>
              ) : otherDuplicateAlerts.length > 0 ? (
                <>{DocLabel} <strong>#{alert.summary?.invoiceNo}</strong> also appears in <strong>{otherDuplicateAlerts.length}</strong> other entry/entries in this triage batch.</>
              ) : (
                <>This {docLabel} number is flagged as having multiple entries in Pulse.</>
              )}
            </div>

            {/* Pulse Line Items Table */}
            {spreadsheetItems.length > 0 && (
              <div style={{ marginTop: "12px", background: "white", border: "1px solid #fcd34d", borderRadius: "6px", overflow: "hidden" }}>
                <div style={{ background: "#fef3c7", padding: "6px 10px", fontWeight: "700", fontSize: "12px", color: "#92400e", borderBottom: "1px solid #fde68a" }}>
                  Pulse breakdown ({spreadsheetItems.length} items for {DocLabel} #{alert.summary?.invoiceNo})
                </div>
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", fontSize: "12px", borderCollapse: "collapse", textAlign: "left" }}>
                    <thead>
                      <tr style={{ background: "#fffdf5", borderBottom: "1px solid #fde68a", fontSize: "11px", color: "#78350f" }}>
                        <th style={{ padding: "6px 8px" }}>Pulse job / item</th>
                        <th style={{ padding: "6px 8px", textAlign: "right" }}>Excl VAT</th>
                        {hasRechargedInBreakdown && <th style={{ padding: "6px 8px", textAlign: "right" }}>Of which recharged</th>}
                        <th style={{ padding: "6px 8px", textAlign: "right" }}>VAT</th>
                        <th style={{ padding: "6px 8px", textAlign: "right" }}>Gross</th>
                        <th style={{ padding: "6px 8px" }}>{isCreditNote ? "Issued" : "Sent"}</th>
                        <th style={{ padding: "6px 8px" }}>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {spreadsheetItems.map((item, idx) => (
                        <tr key={idx} style={{ borderBottom: "1px solid #fef3c7" }}>
                          <td style={{ padding: "6px 8px", fontWeight: "600", color: "#111827" }}>
                            {item.job || item.jobName || "(No job name)"}
                            {(item.client || item.clientName) && <div style={{ fontSize: "10px", color: "#6b7280", fontWeight: "normal" }}>{item.client || item.clientName}</div>}
                          </td>
                          <td style={{ padding: "6px 8px", textAlign: "right" }}>{formatSignedGbp(item.netAmount || 0, { useCommas: false })}</td>
                          {hasRechargedInBreakdown && <td style={{ padding: "6px 8px", textAlign: "right", color: "#0369a1" }}>{formatSignedGbp(item.rechargedAmount || 0, { useCommas: false })}</td>}
                          <td style={{ padding: "6px 8px", textAlign: "right" }}>{formatSignedGbp(item.vatAmount || 0, { useCommas: false })}</td>
                          <td style={{ padding: "6px 8px", textAlign: "right", fontWeight: "600" }}>{formatSignedGbp(item.grossAmount || 0, { useCommas: false })}</td>
                          <td style={{ padding: "6px 8px", color: "#4b5563" }}>{item.sentDate || "-"}</td>
                          <td style={{ padding: "6px 8px" }}>
                            <span style={{ fontSize: "10px", padding: "1px 5px", borderRadius: "3px", background: "#f3f4f6", color: "#374151" }}>
                              {item.status || "-"}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    <tfoot>
                      <tr style={{ background: "#fff7ed", fontWeight: "700", borderTop: "1.5px solid #fed7aa", color: "#9a3412" }}>
                        <td style={{ padding: "6px 8px" }}>Pulse total ({spreadsheetItems.length} items):</td>
                        <td style={{ padding: "6px 8px", textAlign: "right" }}>
                          {formatSignedGbp(spreadsheetItems.reduce((s, it) => s + (Number(it.netAmount) || 0), 0), { useCommas: false })}
                        </td>
                        {hasRechargedInBreakdown && (
                          <td style={{ padding: "6px 8px", textAlign: "right" }}>
                            {formatSignedGbp(spreadsheetItems.reduce((s, it) => s + (Number(it.rechargedAmount) || 0), 0), { useCommas: false })}
                          </td>
                        )}
                        <td style={{ padding: "6px 8px", textAlign: "right" }}>
                          {formatSignedGbp(spreadsheetItems.reduce((s, it) => s + (Number(it.vatAmount) || 0), 0), { useCommas: false })}
                        </td>
                        <td style={{ padding: "6px 8px", textAlign: "right" }}>
                          {formatSignedGbp(spreadsheetItems.reduce((s, it) => s + (Number(it.grossAmount) || 0), 0), { useCommas: false })}
                        </td>
                        <td colSpan={2}></td>
                      </tr>
                      <tr style={{ background: "#eff6ff", fontWeight: "700", borderTop: "1px solid #bfdbfe", color: "#1e40af" }}>
                        <td style={{ padding: "6px 8px" }}>{accountingLabel} total:</td>
                        <td style={{ padding: "6px 8px", textAlign: "right" }}>
                          {formatSignedGbp(parseFloat(String(alert.data?.accounting?.[3] || "0").replace(/,/g, "")) || alert.summary?.amount || 0, { useCommas: false })}
                        </td>
                        {hasRechargedInBreakdown && (
                          <td style={{ padding: "6px 8px", textAlign: "right" }}>
                            {formatSignedGbp(rechargedDiagnosis?.accountingRecharged ?? alert.summary?.rechargedAmount ?? alert.detectedRechargedAmount ?? 0, { useCommas: false })}
                          </td>
                        )}
                        <td style={{ padding: "6px 8px", textAlign: "right" }}>
                          {formatSignedGbp(parseFloat(String(alert.data?.accounting?.[4] || "0").replace(/,/g, "")) || 0, { useCommas: false })}
                        </td>
                        <td style={{ padding: "6px 8px", textAlign: "right" }}>
                          {formatSignedGbp(parseFloat(String(alert.data?.accounting?.[2] || "0").replace(/,/g, "")) || 0, { useCommas: false })}
                        </td>
                        <td colSpan={2}></td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>
            )}

            <div style={{ fontSize: "12px", marginTop: "8px", color: "#b45309" }}>
              Review all Pulse entries against accounting before resolving this discrepancy.
            </div>
          </div>
        )}

        {isDuplicateExpense && (() => {
          const acc = alert.data?.accounting || [];
          const expAccNet = parseFloat(String(acc[2] || "0").replace(/[£$€,\s]/g, "")) || alert.summary?.amount || 0;
          const expAccVat = parseFloat(String(acc[8] || "0").replace(/[£$€,\s]/g, "")) || 0;
          const expAccGross = (acc[9] !== "" && acc[9] !== undefined)
            ? (parseFloat(String(acc[9] || "0").replace(/[£$€,\s]/g, "")) || 0)
            : (expAccNet + expAccVat);
          const isMissingFlag = String(alert.data?.flags?.[0] || "").trim() === "1";

          return (
            <div style={{
              backgroundColor: "#fffbeb", border: "1.5px solid #f59e0b",
              borderRadius: "6px", padding: "14px 16px", marginBottom: "16px",
              color: "#92400e"
            }}>
              <div style={{ fontWeight: "700", fontSize: "14px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <span>
                  {alert?.isPartPaidSplit
                    ? "Part-paid expense breakdown"
                    : isContractorExpense
                      ? "Duplicate contractor cost in Pulse notice"
                      : "Duplicate expense in Pulse notice"}
                </span>
                <span style={{ background: "#d97706", color: "white", padding: "2px 8px", borderRadius: "4px", fontSize: "11px", fontWeight: "700" }}>
                  {expenseSpreadsheetItems.length > 0
                    ? `${expenseSpreadsheetItems.length} Pulse entries`
                    : "Duplicate entry"}
                </span>
                {alert.summary?.reference && (
                  <span style={{ fontSize: "13px", color: "#78350f" }}>Ref {alert.summary.reference}</span>
                )}
              </div>
              <div style={{ fontSize: "13px", marginTop: "6px", lineHeight: "1.5" }}>
                {alert?.isPartPaidSplit ? (
                  <>This expense is split into <strong>{expenseSpreadsheetItems.length} part-payment tranches in Pulse</strong> against a single accounting expense.</>
                ) : expenseSpreadsheetItems.length > 0 ? (
                  <>This expense appears in <strong>{expenseSpreadsheetItems.length} distinct entries in Pulse</strong>, but only <strong>once in accounting</strong>.</>
                ) : (
                  <>This expense is flagged as having multiple entries in Pulse.</>
                )}
                {!isMissingFlag && (
                  <> Because this expense is already placed in Pulse, it will not appear in the unmatched placement inbox.</>
                )}
              </div>

              {expenseSpreadsheetItems.length > 0 && (
                <div style={{ marginTop: "12px", background: "white", border: "1px solid #fcd34d", borderRadius: "6px", overflow: "hidden" }}>
                  <div style={{ background: "#fef3c7", padding: "6px 10px", fontWeight: "700", fontSize: "12px", color: "#92400e", borderBottom: "1px solid #fde68a" }}>
                    Pulse breakdown ({expenseSpreadsheetItems.length} entries{alert.summary?.reference ? ` for ${alert.summary.reference}` : ""})
                  </div>
                  <div style={{ overflowX: "auto" }}>
                    <table style={{ width: "100%", fontSize: "12px", borderCollapse: "collapse", textAlign: "left" }}>
                      <thead>
                        <tr style={{ background: "#fffdf5", borderBottom: "1px solid #fde68a", fontSize: "11px", color: "#78350f" }}>
                          <th style={{ padding: "6px 8px" }}>Pulse entry</th>
                          <th style={{ padding: "6px 8px", textAlign: "right" }}>Excl VAT</th>
                          <th style={{ padding: "6px 8px", textAlign: "right" }}>VAT</th>
                          <th style={{ padding: "6px 8px", textAlign: "right" }}>Gross</th>
                          <th style={{ padding: "6px 8px" }}>Rec date</th>
                          <th style={{ padding: "6px 8px" }}>Pay date</th>
                          <th style={{ padding: "6px 8px" }}>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {expenseSpreadsheetItems.map((item, idx) => (
                          <tr key={idx} style={{ borderBottom: "1px solid #fef3c7" }}>
                            <td style={{ padding: "6px 8px", fontWeight: "600", color: "#111827" }}>
                              {item.source === "Outgoings" ? (
                                <>
                                  {item.contractor || "Contractor"}{item.month ? ` — ${item.month}` : ""}
                                  <div style={{ fontSize: "10px", color: "#6b7280", fontWeight: "normal" }}>
                                    Contractors{item.month ? ` (${item.month})` : ""}
                                  </div>
                                </>
                              ) : (
                                <>
                                  {item.job || "(No job name)"}
                                  <div style={{ fontSize: "10px", color: "#6b7280", fontWeight: "normal" }}>
                                    {item.client || ""}
                                  </div>
                                </>
                              )}
                            </td>
                            <td style={{ padding: "6px 8px", textAlign: "right" }}>£{Number(item.netAmount || 0).toFixed(2)}</td>
                            <td style={{ padding: "6px 8px", textAlign: "right" }}>£{Number(item.vatAmount || 0).toFixed(2)}</td>
                            <td style={{ padding: "6px 8px", textAlign: "right", fontWeight: "600" }}>£{Number(item.grossAmount || 0).toFixed(2)}</td>
                            <td style={{ padding: "6px 8px", color: "#4b5563" }}>{item.recDate || "-"}</td>
                            <td style={{ padding: "6px 8px", color: "#4b5563" }}>{item.payDate || "-"}</td>
                            <td style={{ padding: "6px 8px" }}>
                              <span style={{ fontSize: "10px", padding: "1px 5px", borderRadius: "3px", background: "#f3f4f6", color: "#374151" }}>
                                {item.status || "-"}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                      <tfoot>
                        <tr style={{ background: "#fff7ed", fontWeight: "700", borderTop: "1.5px solid #fed7aa", color: "#9a3412" }}>
                          <td style={{ padding: "6px 8px" }}>Pulse total ({expenseSpreadsheetItems.length} entries):</td>
                          <td style={{ padding: "6px 8px", textAlign: "right" }}>
                            £{expenseSpreadsheetItems.reduce((s, it) => s + (Number(it.netAmount) || 0), 0).toFixed(2)}
                          </td>
                          <td style={{ padding: "6px 8px", textAlign: "right" }}>
                            £{expenseSpreadsheetItems.reduce((s, it) => s + (Number(it.vatAmount) || 0), 0).toFixed(2)}
                          </td>
                          <td style={{ padding: "6px 8px", textAlign: "right" }}>
                            £{expenseSpreadsheetItems.reduce((s, it) => s + (Number(it.grossAmount) || 0), 0).toFixed(2)}
                          </td>
                          <td colSpan={3}></td>
                        </tr>
                        <tr style={{ background: "#eff6ff", fontWeight: "700", borderTop: "1px solid #bfdbfe", color: "#1e40af" }}>
                          <td style={{ padding: "6px 8px" }}>Accounting total:</td>
                          <td style={{ padding: "6px 8px", textAlign: "right" }}>£{expAccNet.toFixed(2)}</td>
                          <td style={{ padding: "6px 8px", textAlign: "right" }}>£{expAccVat.toFixed(2)}</td>
                          <td style={{ padding: "6px 8px", textAlign: "right" }}>£{expAccGross.toFixed(2)}</td>
                          <td colSpan={3}></td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </div>
              )}

              <div style={{ fontSize: "12px", marginTop: "8px", color: "#b45309" }}>
                Review all Pulse entries against accounting before resolving this discrepancy.
              </div>
            </div>
          );
        })()}

        {acceptError && (
          <div style={{ ...styles.errorBanner, marginBottom: "16px" }}>
            {isAdmin ? acceptError : sanitizeSpreadsheetTerms(acceptError)}
            {acceptError.includes("go back to the alert list") && (
              <div style={{ marginTop: "10px" }}>
                <button className="triage-btn"
                  onClick={() => { setAcceptError(""); setCurrentClientAlertIndex(0); setScreen("alertSelection"); }}
                  style={{ ...styles.buttonSecondary, fontSize: "13px" }}>
                  ← Back to Alert List
                </button>
              </div>
            )}
          </div>
        )}

        {claudeAnalysis && (
          <div>
            {previousIgnoreReason && (
              <div style={{ marginBottom: "12px", padding: "10px 14px", backgroundColor: "#fff8e1", borderLeft: "4px solid #f59e0b", borderRadius: "4px", fontSize: "13px", color: "#78350f" }}>
                <div><strong>⚠ Previously ignored:</strong> {previousIgnoreReason.ignoreReason}</div>
                {previousIgnoreReason.changeReason && (
                  <div style={{ marginTop: "6px", color: "#92400e", fontStyle: "italic" }}>
                    <strong>Resurfaced because:</strong> {previousIgnoreReason.changeReason}
                  </div>
                )}
              </div>
            )}
            {/* Discrepancy summary - what this alert actually is, and the specific field(s) at issue */}
            {(() => {
              const ft = alert?.flagType || alert?.alertType || alert?.type || "";
              const isCRM = ft.startsWith("crm");
              if (!isCRM) return null;
              const isPipeline = ft.includes("Pipe");
              const isMismatch = alert.subType === "field_mismatch";
              const tabLabel = isPipeline ? "Pipeline" : "Confirmed";
              const isDash = ft.includes("Dash");
              const sd = alert.data?.sheetData || [];
              const cd = alert.data?.crmData || [];

              // Helpers for formatting
              const formatCurrency = (val) => {
                if (val === null || val === undefined || String(val).trim() === "") return "(blank)";
                const clean = String(val).replace(/[£$€,\s]/g, "");
                const num = parseFloat(clean);
                if (isNaN(num)) return String(val);
                return "£" + num.toLocaleString("en-GB", { minimumFractionDigits: Number.isInteger(num) ? 0 : 2, maximumFractionDigits: 2 });
              };

              const formatLikelihood = (val) => {
                if (val === null || val === undefined || String(val).trim() === "") return "(blank)";
                const s = String(val).trim();
                if (s.endsWith("%")) return s;
                const num = parseFloat(s);
                if (isNaN(num)) return s;
                const pct = num <= 1 ? Math.round(num * 100) : Math.round(num);
                return `${pct}%`;
              };

              // Safely pull job type from options if available
              let optionJobType = "";
              try {
                const parsed = JSON.parse(claudeAnalysis);
                if (Array.isArray(parsed)) {
                  const withType = parsed.find(o => o.jobRowsData?.[0]?.projectRetainer || o.newJobData?.projectRetainer || o.matchingDetails?.unmatchedJobSummary?.projectRetainer);
                  if (withType?.jobRowsData?.[0]?.projectRetainer) optionJobType = withType.jobRowsData[0].projectRetainer;
                  else if (withType?.newJobData?.projectRetainer) optionJobType = withType.newJobData.projectRetainer;
                }
              } catch (e) { }

              // Column mapping:
              // Dash discrepancy:
              //   CRM (X:AJ):   [0]=client, [1]=job, [2]=code, [3]=revenue, [4]=dirCosts, [5]=start, [6]=end, [7]=likelihood, [8]=status, [9]=type
              //   Sheet (AO:AW): [0]=code, [1]=client, [2]=job, [3]=revenue, [4]=dirCosts, [5]=start, [6]=end, [7]=likelihood, [8]=type
              // App discrepancy:
              //   Sheet (EF:ER): [0]=client, [1]=job, [2]=code, [3]=revenue, [4]=dirCosts, [5]=start, [6]=end, [7]=likelihood
              //   CRM (EU:FD):   [0]=code, [1]=client, [2]=job, [3]=revenue, [4]=dirCosts, [5]=start, [6]=end, [7]=likelihood, [8]=status, [9]=type

              const crmClient = isDash ? cd[0] : cd[1];
              const crmJob = isDash ? cd[1] : cd[2];
              const crmCode = isDash ? cd[2] : cd[0];
              const crmRev = cd[3];
              const crmCosts = cd[4];
              const crmStart = cd[5];
              const crmEnd = cd[6];
              const crmLikely = cd[7];
              const crmType = cd[9];

              const shtClient = isDash ? sd[1] : sd[0];
              const shtJob = isDash ? sd[2] : sd[1];
              const shtCode = isDash ? sd[0] : sd[2];
              const shtRev = sd[3];
              const shtCosts = sd[4];
              const shtStart = sd[5];
              const shtEnd = sd[6];
              const shtLikely = sd[7];
              const shtType = (isDash ? sd[8] : optionJobType) || cd[9] || optionJobType || "";

              const pickVal = (v1, v2) => (v1 !== null && v1 !== undefined && String(v1).trim() !== "") ? v1 : v2;

              // Top title values
              const displayClient = (isDash ? (crmClient || shtClient) : (shtClient || crmClient)) || "";
              const displayJob = (isDash ? (crmJob || shtJob) : (shtJob || crmJob)) || "";
              const displayCode = (isDash ? (crmCode || shtCode) : (shtCode || crmCode)) || "";

              // Full details values (for missing job or summary grid)
              const displayRev = isDash ? pickVal(crmRev, shtRev) : pickVal(shtRev, crmRev);
              const displayCosts = isDash ? pickVal(crmCosts, shtCosts) : pickVal(shtCosts, crmCosts);
              const displayStart = isDash ? pickVal(crmStart, shtStart) : pickVal(shtStart, crmStart);
              const displayEnd = isDash ? pickVal(crmEnd, shtEnd) : pickVal(shtEnd, crmEnd);
              const displayLikely = isDash ? pickVal(crmLikely, shtLikely) : pickVal(shtLikely, crmLikely);
              const displayType = isDash ? pickVal(crmType, shtType) : pickVal(shtType, crmType);

              // Field mismatch definitions
              const FIELD_DEFS = [
                { name: "Client name", crm: crmClient, sheet: shtClient, fmt: v => v || "(blank)" },
                { name: "Job name", crm: crmJob, sheet: shtJob, fmt: v => v || "(blank)" },
                { name: "Revenue", crm: crmRev, sheet: shtRev, fmt: formatCurrency },
                { name: "Direct costs", crm: crmCosts, sheet: shtCosts, fmt: formatCurrency },
                { name: "Start date", crm: crmStart, sheet: shtStart, fmt: v => v || "(blank)" },
                { name: "End date", crm: crmEnd, sheet: shtEnd, fmt: v => v || "(blank)" },
                { name: "% Likelihood", crm: crmLikely, sheet: shtLikely, fmt: formatLikelihood },
              ];
              const mismatchedFieldNames = alert.mismatchFields || [];
              const mismatchedFields = FIELD_DEFS.filter(f => mismatchedFieldNames.includes(f.name));

              const subHeader = isMismatch
                ? `Field mismatch: ${mismatchedFieldNames.join(", ")}`
                : isDash
                  ? `Missing job - in CRM, not in Pulse ${tabLabel.toLowerCase()} jobs`
                  : `Missing job - in Pulse ${tabLabel.toLowerCase()} jobs, not in CRM`;

              const isMissingInCrm = !isMismatch && !isDash;
              const summaryRev = isMissingInCrm ? shtRev : crmRev;
              const summaryCosts = isMissingInCrm ? shtCosts : crmCosts;
              const summaryType = isMissingInCrm ? shtType : crmType;
              const summaryStart = isMissingInCrm ? shtStart : crmStart;
              const summaryEnd = isMissingInCrm ? shtEnd : crmEnd;
              const summaryLikely = isMissingInCrm ? shtLikely : crmLikely;

              return (
                <div style={{ marginBottom: "16px", padding: "14px 16px", backgroundColor: "#f5f3ff", borderLeft: "4px solid #7c3aed", borderRadius: "4px" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "8px", marginBottom: "8px" }}>
                    <div>
                      <div style={{ fontSize: "17px", fontWeight: "700", color: "#5b21b6", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        <span>⚠ {subHeader}</span>
                        {!isMissingInCrm && (
                          <span style={{ fontSize: "11px", fontWeight: "600", padding: "2px 8px", borderRadius: "4px", backgroundColor: "#7c3aed", color: "#ffffff" }}>
                            Details in CRM
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: "12px", color: "#6d28d9", marginTop: "2px", fontStyle: "italic" }}>
                        {isMissingInCrm
                          ? `The details below show what is currently recorded in your Pulse ${tabLabel.toLowerCase()} jobs:`
                          : "The details below show what is currently recorded in your CRM deal:"}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="triage-btn"
                      onClick={() => {
                        setViewingJobTarget({
                          ...(targetClientId ? { clientId: targetClientId } : {}),
                          clientName: displayClient || selectedClient?.clientName,
                          jobName: displayJob,
                          projectCode: displayCode || "",
                          tabName: tabLabel,
                          rowNum: alert.sheetRow || alert.rowNumber || null
                        });
                      }}
                      style={{
                        fontSize: "12px",
                        fontWeight: "600",
                        padding: "5px 12px",
                        borderRadius: "6px",
                        border: "1px solid #c4b5fd",
                        background: "#ffffff",
                        color: "#6d28d9",
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px"
                      }}
                      title="View and edit job details in pop-up"
                    >
                      🔍 View job
                    </button>
                  </div>
                  <div style={{ fontSize: "16px", fontWeight: "700", color: "#1a1a1a", marginBottom: "12px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", wordBreak: "break-word" }}>
                    <span style={{ wordBreak: "break-word" }}>{displayClient}{displayJob ? ` - ${displayJob}` : ""}</span>
                    {displayType && (
                      <span style={{ fontSize: "11px", fontWeight: "600", background: displayType.toLowerCase().includes("retainer") ? "#e0f2fe" : "#f3e8ff", color: displayType.toLowerCase().includes("retainer") ? "#0284c7" : "#7e22ce", padding: "2px 8px", borderRadius: "12px", whiteSpace: "nowrap" }}>
                        {displayType}
                      </span>
                    )}
                    {displayCode && (
                      <span style={{ fontFamily: "monospace", fontSize: "11px", fontWeight: "700", background: "#eff6ff", color: "#2563eb", padding: "1px 6px", borderRadius: "4px", border: "1px solid #bfdbfe", whiteSpace: "nowrap" }}>
                        {displayCode}
                      </span>
                    )}
                  </div>

                  {/* Full Job Details Grid */}
                  <div style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))",
                    gap: "8px 16px",
                    backgroundColor: "rgba(255, 255, 255, 0.75)",
                    border: "1px solid #e9d5ff",
                    borderRadius: "6px",
                    padding: "10px 14px",
                    fontSize: "13px",
                    color: "#374151"
                  }}>
                    <div>
                      <span style={{ color: "#6b7280", fontWeight: "500" }}>{isMissingInCrm ? "Revenue (Pulse): " : "Revenue (CRM): "}</span>
                      <strong style={{ color: "#111827" }}>{formatCurrency(summaryRev)}</strong>
                    </div>
                    <div>
                      <span style={{ color: "#6b7280", fontWeight: "500" }}>{isMissingInCrm ? "Direct costs (Pulse): " : "Direct costs (CRM): "}</span>
                      <strong style={{ color: "#111827" }}>{formatCurrency(summaryCosts)}</strong>
                    </div>
                    <div>
                      <span style={{ color: "#6b7280", fontWeight: "500" }}>{isMissingInCrm ? "Retainer / project (Pulse): " : "Retainer / project (CRM): "}</span>
                      <strong style={{ color: "#111827" }}>{summaryType || "(blank)"}</strong>
                    </div>
                    <div>
                      <span style={{ color: "#6b7280", fontWeight: "500" }}>{isMissingInCrm ? "Start date (Pulse): " : "Start date (CRM): "}</span>
                      <strong style={{ color: "#111827" }}>{summaryStart || "(blank)"}</strong>
                    </div>
                    <div>
                      <span style={{ color: "#6b7280", fontWeight: "500" }}>{isMissingInCrm ? "End date (Pulse): " : "End date (CRM): "}</span>
                      <strong style={{ color: "#111827" }}>{summaryEnd || "(blank)"}</strong>
                    </div>
                    {isPipeline && (
                      <div>
                        <span style={{ color: "#6b7280", fontWeight: "500" }}>{isMissingInCrm ? "Likelihood (Pulse): " : "Likelihood (CRM): "}</span>
                        <strong style={{ color: "#111827" }}>{formatLikelihood(summaryLikely)}</strong>
                      </div>
                    )}
                  </div>

                  {/* Field Mismatch Callout */}
                  {isMismatch && (
                    <div style={{ marginTop: "12px", paddingTop: "12px", borderTop: "1px solid #e9d5ff" }}>
                      <div style={{ fontSize: "12.5px", fontWeight: "700", color: "#5b21b6", marginBottom: "6px" }}>Field comparison</div>
                      <div style={{ border: "1px solid #ddd6fe", borderRadius: "6px", overflow: "hidden", backgroundColor: "#ffffff" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                          <thead>
                            <tr style={{ backgroundColor: "#f5f3ff", borderBottom: "1px solid #ddd6fe", color: "#5b21b6", textAlign: "left" }}>
                              <th style={{ padding: "6px 10px", fontWeight: "700" }}>Field</th>
                              <th style={{ padding: "6px 10px", fontWeight: "700" }}>CRM</th>
                              <th style={{ padding: "6px 10px", fontWeight: "700" }}>Pulse ({tabLabel.toLowerCase()} jobs)</th>
                            </tr>
                          </thead>
                          <tbody>
                            {mismatchedFields.map((f, idx) => (
                              <tr key={f.name} style={{ borderTop: idx > 0 ? "1px solid #f3e8ff" : "none", backgroundColor: "#faf5ff" }}>
                                <td style={{ padding: "6px 10px", fontWeight: "600", color: "#4c1d95" }}>{f.name}</td>
                                <td style={{ padding: "6px 10px", fontWeight: "600", color: "#111827" }}>{f.fmt(f.crm)}</td>
                                <td style={{ padding: "6px 10px", fontWeight: "600", color: "#b45309" }}>{f.fmt(f.sheet)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {/* For CRM Missing Job in Pulse: Clear 3-Action Cards */}
                  {!isMismatch && isDash && (
                    <div style={{ marginTop: "16px", paddingTop: "14px", borderTop: "1px solid #e9d5ff" }}>
                      <div style={{ fontSize: "16px", fontWeight: "700", color: "#5b21b6", marginBottom: "10px" }}>
                        Possible actions
                      </div>
                      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: "12px" }}>
                        {/* Option 1: Create Job in Pulse */}
                        <div style={{ background: "#ffffff", border: "1.5px solid #7c3aed", borderRadius: "8px", padding: "14px", display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
                          <div>
                            <div style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "4px" }}>
                              <span style={{ fontSize: "16px" }}>➕</span>
                              <strong style={{ color: "#6d28d9", fontSize: "14px" }}>Create job in Pulse</strong>
                            </div>
                            <p style={{ fontSize: "12px", color: "#4b5563", margin: "4px 0 12px 0", lineHeight: "1.4" }}>
                              Add this CRM deal to your <strong>{tabLabel}</strong> jobs in Pulse with the pre-filled revenue, dates, and client information.
                            </p>
                          </div>
                          <button
                            type="button"
                            className="triage-btn"
                            onClick={() => {
                              setConfirmJobModal({
                                client: displayClient,
                                jobName: displayJob,
                                projectCode: displayCode || "",
                                projectRetainer: displayType || "Project",
                                tabName: tabLabel,
                                likelihood: isPipeline ? (displayLikely || "50") : "100",
                                revenue: displayRev || 0,
                                directCosts: displayCosts || 0,
                                vat: "Yes",
                                startDate: displayStart || "",
                                endDate: displayEnd || ""
                              });
                            }}
                            style={{
                              ...styles.decisionButton,
                              ...styles.approveButton,
                              width: "100%",
                              padding: "9px 14px",
                              fontSize: "13px",
                              fontWeight: "600",
                              background: "#7c3aed",
                              borderColor: "#6d28d9",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              gap: "6px"
                            }}
                          >
                            ➕ Create job in Pulse
                          </button>
                        </div>

                        {/* Option 2: View Job in Pulse */}
                        <div style={{ background: "#ffffff", border: "1px solid #bae6fd", borderRadius: "8px", padding: "14px", display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
                          <div>
                            <div style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "4px" }}>
                              <span style={{ fontSize: "16px" }}>🔍</span>
                              <strong style={{ color: "#0284c7", fontSize: "14px" }}>View job in Pulse</strong>
                            </div>
                            <p style={{ fontSize: "12px", color: "#4b5563", margin: "4px 0 12px 0", lineHeight: "1.4" }}>
                              Inspect existing jobs in Pulse to check details or verify if this deal was recorded under a different name.
                            </p>
                          </div>
                          <button
                            type="button"
                            className="triage-btn"
                            onClick={() => {
                              setViewingJobTarget({
                                ...(targetClientId ? { clientId: targetClientId } : {}),
                                clientName: displayClient || selectedClient?.clientName,
                                jobName: displayJob,
                                projectCode: displayCode || "",
                                tabName: tabLabel,
                                rowNum: alert.sheetRow || alert.rowNumber || null
                              });
                            }}
                            style={{
                              ...styles.buttonSecondary,
                              width: "100%",
                              padding: "9px 14px",
                              fontSize: "13px",
                              fontWeight: "600",
                              color: "#0284c7",
                              borderColor: "#bae6fd",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              gap: "6px"
                            }}
                          >
                            🔍 View job
                          </button>
                        </div>

                        {/* Option 3: Ignore Deal */}
                        <div style={{ background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: "8px", padding: "14px", display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
                          <div>
                            <div style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "4px" }}>
                              <span style={{ fontSize: "16px" }}>🚫</span>
                              <strong style={{ color: "#475569", fontSize: "14px" }}>Ignore deal</strong>
                            </div>
                            <p style={{ fontSize: "12px", color: "#64748b", margin: "4px 0 12px 0", lineHeight: "1.4" }}>
                              Dismiss this alert if this deal should not be created or tracked in Pulse (e.g. test, duplicate, or cancelled).
                            </p>
                          </div>
                          <button
                            type="button"
                            className="triage-btn"
                            onClick={() => setShowIgnoreModal(true)}
                            style={{
                              ...styles.buttonSecondary,
                              width: "100%",
                              padding: "9px 14px",
                              fontSize: "13px",
                              fontWeight: "600",
                              color: "#64748b",
                              borderColor: "#cbd5e1",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "center",
                              gap: "6px"
                            }}
                          >
                            🚫 Ignore deal
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}

            {/* For CRM Missing Jobs (non-mismatch), actions are already rendered inside the CRM card above */}
            {(!((alert?.flagType || alert?.alertType || alert?.type || "").startsWith("crm")) || alert.subType === "field_mismatch" || !((alert?.flagType || alert?.alertType || alert?.type || "").includes("Dash"))) && (
              <>
                <h3 style={{ fontSize: "16px", fontWeight: "700", marginBottom: "12px", color: "#1e293b" }}>
                  Possible actions
                </h3>
                {(() => {
                  try {
                    const options = JSON.parse(claudeAnalysis);
                    if (Array.isArray(options)) {
                      const getOptionJobDetails = (opt, alertObj) => {
                        const m = opt?.matchingDetails?.matchedJobDetails || {};
                        const u = opt?.matchingDetails?.unmatchedJobSummary || {};
                        const j = opt?.jobDetails || {};
                        return {
                          client: j.client || j.clientName || m.clientName || m.client || alertObj?.summary?.client || alertObj?.clientName || "",
                          clientName: j.clientName || j.client || m.clientName || m.client || alertObj?.summary?.client || alertObj?.clientName || "",
                          jobName: j.jobName || j.job || m.jobName || m.job || alertObj?.summary?.jobName || "",
                          job: j.jobName || j.job || m.jobName || m.job || alertObj?.summary?.jobName || "",
                          projectCode: j.projectCode || m.projectCode || "",
                          revenue: (j.revenue && j.revenue !== "0") ? j.revenue : (m.revenue || opt?.slotBreakdown?.correctedTotal || alertObj?.summary?.amount || ""),
                          directCosts: (j.directCosts && j.directCosts !== "0") ? j.directCosts : (m.directCosts || "£0"),
                          rechargedExpenses: j.rechargedExpenses || m.rechargedExpenses || "",
                          projectRetainer: j.projectRetainer || j.type || m.projectRetainer || m.type || "",
                          type: j.projectRetainer || j.type || m.projectRetainer || m.type || "",
                          startDate: j.startDate || m.startDate || "",
                          endDate: j.endDate || m.endDate || "",
                          tabName: j.tabName || m.tabName || opt?.tabName || "Confirmed",
                          likelihood: j.likelihood ?? m.likelihood ?? opt?.likelihood ?? undefined,
                          rowNum: j.rowNum || opt?.jobRow || 1,
                          vatSetting: j.vatSetting || j.vat || m.vat || "Yes"
                        };
                      };

                      // Data mismatch alerts (amount mismatch, date mismatch, duplicate invoice, CRM field mismatch)
                      // must NOT be rendered as slot-placement candidate cards (JobMatchCard).
                      // They should be rendered directly as Action Cards.
                      const isDataMismatch = ((isInvoiceType || isExpenseType) && !isMissingFlag) || isCrmMismatch;

                      // Split-invoice multi-job recommendations (missing items only)
                      const splitInvoiceOptions = (isDataMismatch || isCrmType)
                        ? []
                        : options.filter(opt => opt.matchType === "split_invoice");

                      // Informational pipeline matches (when no Confirmed matches exist — display only, never actionable placement)
                      const pipelineInfoOptions = (isDataMismatch || isCrmType)
                        ? []
                        : options.filter(opt => opt.matchType === "pipeline_info" || opt.isPipelineInfo);

                      // Check if there are candidate job match options (only for unplaced / missing items, NEVER for CRM or data mismatches)
                      const candidateJobOptions = (isDataMismatch || isCrmType)
                        ? []
                        : options.filter(opt =>
                          opt.matchType !== "split_invoice" &&
                          !(opt.matchType === "pipeline_info" || opt.isPipelineInfo) &&
                          (
                            (Array.isArray(opt.jobRowsData) && opt.jobRowsData.length > 0) ||
                            opt.jobDetails ||
                            opt.matchType === "existing_job" ||
                            opt.matchType === "job_match"
                          )
                        );

                      // Suppress generic AI fallback option only when candidate job match cards actually exist
                      const otherOptions = options.filter(opt => {
                        if (splitInvoiceOptions.includes(opt) || candidateJobOptions.includes(opt) || pipelineInfoOptions.includes(opt)) return false;
                        if (candidateJobOptions.length > 0 || splitInvoiceOptions.length > 0) {
                          const title = String(opt.title || "").toLowerCase();
                          const reason = String(opt.matchAnalysis?.reasonForChoice || "").toLowerCase();
                          if (title.includes("manual investigation") || title.includes("no confident automatic match") || reason.includes("manual investigation required")) {
                            return false;
                          }
                        }
                        return true;
                      });

                      const noConfirmedMatchesMessage = isInvoiceType
                        ? (pipelineInfoOptions.length > 0
                            ? "No potential confirmed job matches found for this invoice."
                            : "No potential job matches found for this invoice.")
                        : isExpenseType
                          ? (pipelineInfoOptions.length > 0
                              ? "No potential confirmed job matches found for this expense."
                              : "No potential job matches found for this expense.")
                          : "No potential matches found for this alert.";

                      return (
                        <div>
                          {splitInvoiceOptions.length === 0 && candidateJobOptions.length === 0 && otherOptions.length === 0 && (
                            <div style={{
                              padding: "14px 18px",
                              backgroundColor: "#f8fafc",
                              border: "1px solid #e2e8f0",
                              borderRadius: "8px",
                              color: "#64748b",
                              fontSize: "13px",
                              marginBottom: "16px",
                              lineHeight: "1.5"
                            }}>
                              {noConfirmedMatchesMessage}
                            </div>
                          )}

                          {/* 0. Split Invoice Multi-Job Recommendation Cards */}
                          {splitInvoiceOptions.map((option, sIdx) => {
                            const draftKey = `${alert?.fingerprintHash || `${alert?.sheetName}-${alert?.rowNumber}`}-${sIdx}`;
                            const allocs = Array.isArray(option.splitAllocations) ? option.splitAllocations : [];
                            const draftRows = splitDrafts[draftKey] || allocs.map((a) => ({
                              enabled: true,
                              amount: Number(a.amount || 0).toFixed(2),
                            }));
                            const updateDraftRow = (aIdx, patch) => {
                              setSplitDrafts((prev) => {
                                const base = prev[draftKey] || allocs.map((a) => ({
                                  enabled: true,
                                  amount: Number(a.amount || 0).toFixed(2),
                                }));
                                return {
                                  ...prev,
                                  [draftKey]: base.map((item, i) => (i === aIdx ? { ...item, ...patch } : item)),
                                };
                              });
                            };

                            const preparedAllocations = [];
                            let hasInvalidAmount = false;
                            allocs.forEach((a, aIdx) => {
                              const dr = draftRows[aIdx] || { enabled: true, amount: String(a.amount || 0) };
                              if (!dr.enabled) return;
                              const amtNum = parseFloat(String(dr.amount || "").replace(/[£$,\s]/g, ""));
                              if (!Number.isFinite(amtNum) || amtNum <= 0) {
                                hasInvalidAmount = true;
                                return;
                              }
                              preparedAllocations.push({
                                ...a,
                                amount: Math.round(amtNum * 100) / 100,
                              });
                            });

                            const selectedTotal = Math.round(preparedAllocations.reduce((s, a) => s + a.amount, 0) * 100) / 100;
                            const invoiceTotalNum = Number(option.invoiceTotal || alert?.summary?.amount || 0);
                            const exceedsTotal = invoiceTotalNum > 0 && selectedTotal > invoiceTotalNum + 0.05;
                            const isFullCurrentSplit = Boolean(
                              option.isFullSplit &&
                              preparedAllocations.length === allocs.length &&
                              Math.abs(invoiceTotalNum - selectedTotal) <= 0.05
                            );
                            const unmatchedLines = Array.isArray(option.unmatchedLines) ? option.unmatchedLines : [];

                            return (
                              <div
                                key={`split-inv-${sIdx}`}
                                style={{
                                  background: "#ffffff",
                                  border: "1.5px solid #bae6fd",
                                  borderLeft: "4px solid #0284c7",
                                  borderRadius: "10px",
                                  padding: "16px",
                                  marginBottom: "18px",
                                  boxShadow: "0 1px 3px rgba(0,0,0,0.04)",
                                }}
                              >
                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", flexWrap: "wrap", marginBottom: "8px" }}>
                                  <div style={{ fontSize: "15px", fontWeight: "700", color: "#0f172a" }}>
                                    {cleanUserFacingText(option.title || "Recommended split allocation")}
                                  </div>
                                  <span style={{
                                    fontSize: "11px",
                                    fontWeight: "600",
                                    padding: "3px 9px",
                                    borderRadius: "12px",
                                    backgroundColor: isFullCurrentSplit ? "#dcfce7" : "#fef3c7",
                                    color: isFullCurrentSplit ? "#166534" : "#92400e",
                                    border: isFullCurrentSplit ? "1px solid #86efac" : "1px solid #fcd34d",
                                  }}>
                                    {isFullCurrentSplit ? "Full split" : "Partial split"}
                                  </span>
                                </div>

                                {option.explanation && (
                                  <div style={{ fontSize: "13px", color: "#475569", marginBottom: "12px", lineHeight: "1.5" }}>
                                    {cleanUserFacingText(option.explanation)}
                                  </div>
                                )}

                                <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "12px" }}>
                                  {allocs.map((alloc, aIdx) => {
                                    const dr = draftRows[aIdx] || { enabled: true, amount: String(alloc.amount || 0) };
                                    return (
                                      <div
                                        key={`split-alloc-${aIdx}`}
                                        style={{
                                          display: "flex",
                                          alignItems: "center",
                                          justifyContent: "space-between",
                                          gap: "10px",
                                          flexWrap: "wrap",
                                          padding: "10px 12px",
                                          borderRadius: "8px",
                                          border: dr.enabled ? "1px solid #cbd5e1" : "1px solid #e2e8f0",
                                          backgroundColor: dr.enabled ? "#f8fafc" : "#f1f5f9",
                                          opacity: dr.enabled ? 1 : 0.65,
                                        }}
                                      >
                                        <label style={{ display: "flex", alignItems: "flex-start", gap: "10px", flex: "1 1 260px", cursor: "pointer", minWidth: 0 }}>
                                          <input
                                            type="checkbox"
                                            checked={Boolean(dr.enabled)}
                                            onChange={(e) => updateDraftRow(aIdx, { enabled: e.target.checked })}
                                            style={{ marginTop: "3px", cursor: "pointer" }}
                                          />
                                          <div style={{ minWidth: 0 }}>
                                            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                              <span style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a" }}>
                                                {cleanUserFacingText(alloc.jobName || "Confirmed job")}
                                              </span>
                                              {alloc.projectCode && (
                                                <span style={{ fontSize: "11px", fontWeight: "600", padding: "1px 6px", borderRadius: "4px", backgroundColor: "#e0f2fe", color: "#0369a1" }}>
                                                  {alloc.projectCode}
                                                </span>
                                              )}
                                              {isAdmin && alloc.jobRow && (
                                                <span style={{ fontSize: "11px", color: "#64748b" }}>
                                                  Row {alloc.jobRow}
                                                </span>
                                              )}
                                            </div>
                                            {Array.isArray(alloc.lineDescriptions) && alloc.lineDescriptions.length > 0 && (
                                              <div style={{ fontSize: "12px", color: "#64748b", marginTop: "3px", wordBreak: "break-word" }}>
                                                {alloc.lineDescriptions.join(" • ")}
                                              </div>
                                            )}
                                          </div>
                                        </label>

                                        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                                          <div style={{ display: "flex", alignItems: "center", border: "1px solid #cbd5e1", borderRadius: "6px", background: "#ffffff", padding: "3px 8px" }}>
                                            <span style={{ fontSize: "12px", color: "#64748b", marginRight: "4px" }}>£</span>
                                            <input
                                              type="number"
                                              step="0.01"
                                              min="0.01"
                                              disabled={!dr.enabled}
                                              value={dr.amount}
                                              onChange={(e) => updateDraftRow(aIdx, { amount: e.target.value })}
                                              style={{ width: "86px", border: "none", outline: "none", fontSize: "13px", fontWeight: "600", color: "#0f172a", background: "transparent" }}
                                            />
                                          </div>
                                          <button
                                            type="button"
                                            className="triage-btn"
                                            onClick={() => setViewingJobTarget({
                                              ...(targetClientId ? { clientId: targetClientId } : {}),
                                              clientName: alloc.clientName || selectedClient?.clientName,
                                              jobName: alloc.jobName,
                                              projectCode: alloc.projectCode || "",
                                              rowNum: alloc.jobRow,
                                              tabName: "Confirmed",
                                            })}
                                            style={{
                                              fontSize: "12px",
                                              fontWeight: "600",
                                              padding: "5px 10px",
                                              borderRadius: "6px",
                                              border: "1px solid #cbd5e1",
                                              background: "#ffffff",
                                              color: "#334155",
                                              cursor: "pointer",
                                              whiteSpace: "nowrap",
                                            }}
                                          >
                                            View job
                                          </button>
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>

                                {unmatchedLines.length > 0 && (
                                  <div style={{
                                    padding: "10px 12px",
                                    borderRadius: "8px",
                                    backgroundColor: "#fffbeb",
                                    border: "1px solid #fde68a",
                                    marginBottom: "12px",
                                    fontSize: "12px",
                                    color: "#92400e",
                                  }}>
                                    <div style={{ fontWeight: "700", marginBottom: "4px" }}>
                                      Unmatched line items remaining open ({unmatchedLines.length})
                                    </div>
                                    {unmatchedLines.map((ul, uIdx) => (
                                      <div key={`unmatched-line-${uIdx}`} style={{ marginTop: "2px" }}>
                                        • {ul.description || "Line item"} — £{Number(ul.amount || 0).toFixed(2)}
                                        {ul.pipelineHint ? ` (${cleanUserFacingText(ul.pipelineHint)})` : ""}
                                      </div>
                                    ))}
                                  </div>
                                )}

                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap", paddingTop: "8px", borderTop: "1px solid #e2e8f0" }}>
                                  <div style={{ fontSize: "13px", fontWeight: "600", color: exceedsTotal ? "#b91c1c" : "#334155" }}>
                                    Selected total: £{selectedTotal.toFixed(2)}{invoiceTotalNum > 0 ? ` of £${invoiceTotalNum.toFixed(2)}` : ""}
                                    {exceedsTotal ? " (exceeds invoice total)" : ""}
                                  </div>
                                  <button
                                    type="button"
                                    className="triage-btn no-click-spinner"
                                    disabled={isAccepting || isCheckingCell || preparedAllocations.length === 0 || hasInvalidAmount || exceedsTotal}
                                    onClick={async () => {
                                      setActiveOptionIdx(`split-${sIdx}`);
                                      const res = await acceptOption({
                                        ...option,
                                        splitAllocations: preparedAllocations,
                                      });
                                      if (res?.partialSplit && res?.message) {
                                        setFeedbackMessage(res.message);
                                      }
                                    }}
                                    style={{
                                      padding: "9px 16px",
                                      borderRadius: "6px",
                                      fontSize: "13px",
                                      fontWeight: "600",
                                      border: "1px solid #0369a1",
                                      backgroundColor: "#0284c7",
                                      color: "#ffffff",
                                      cursor: (isAccepting || isCheckingCell || preparedAllocations.length === 0 || hasInvalidAmount || exceedsTotal) ? "not-allowed" : "pointer",
                                      opacity: (isAccepting || isCheckingCell || preparedAllocations.length === 0 || hasInvalidAmount || exceedsTotal) ? 0.6 : 1,
                                      display: "inline-flex",
                                      alignItems: "center",
                                      gap: "8px",
                                    }}
                                  >
                                    {(isAccepting && activeOptionIdx === `split-${sIdx}`) ? (
                                      <><Spinner color="white" />Saving...</>
                                    ) : (
                                      `Place split invoice (${preparedAllocations.length} ${preparedAllocations.length === 1 ? "job" : "jobs"})`
                                    )}
                                  </button>
                                </div>
                              </div>
                            );
                          })}

                          {/* 1. Candidate Job Match Cards (CRM Style - Missing items only) */}
                          {candidateJobOptions.map((option, idx) => {
                            const conf = option.matchAnalysis?.matchConfidence || (idx === 0 ? "High confidence" : null);
                            const reason = option.businessLogic || option.matchAnalysis?.reasonForChoice || (typeof option.matchAnalysis === 'string' ? option.matchAnalysis : null);
                            const fbDetails = getOptionJobDetails(option, alert);
                            const rawJobs = option.jobRowsData ? buildJobsFromRows(option.jobRowsData, fbDetails) : null;
                            const candidateJob = rawJobs?.[0] || null;

                            return (
                              <JobMatchCard
                                key={`candidate-job-${idx}`}
                                candidateIndex={idx}
                                job={candidateJob}
                                jobDetails={fbDetails}
                                mode={isExpenseType ? "expense" : "invoice"}
                                isAdmin={isAdmin}
                                confidence={conf}
                                recommendationReason={reason}
                                alertSummary={alert.summary}
                                onPlaceSlot={(job, slotNum, slot, rowNum, createNewRow, customLabel) => handleInitiatePlaceOnJob(job, slotNum, slot, rowNum, createNewRow, customLabel)}
                                onViewJob={(job) => {
                                  setViewingJobTarget({
                                    ...(targetClientId ? { clientId: targetClientId } : {}),
                                    clientName: job.client || selectedClient?.clientName,
                                    jobName: job.jobName,
                                    rowNum: job.rows?.[0]?.rowNum || job.rowNum,
                                    tabName: job.tabName || "Confirmed"
                                  });
                                }}
                              />
                            );
                          })}

                          {/* 1b. Potential Match in Pipeline Jobs (For information only) */}
                          {pipelineInfoOptions.length > 0 && (
                            <div style={{ marginBottom: "16px" }}>
                              <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "10px", flexWrap: "wrap" }}>
                                <span style={{ fontSize: "14px", fontWeight: "700", color: "#92400e" }}>
                                  Potential match in pipeline jobs
                                </span>
                                <span style={{
                                  fontSize: "11px",
                                  fontWeight: "600",
                                  padding: "2px 8px",
                                  borderRadius: "12px",
                                  backgroundColor: "#fef3c7",
                                  color: "#92400e",
                                  border: "1px solid #fcd34d"
                                }}>
                                  For information only
                                </span>
                              </div>
                              {pipelineInfoOptions.map((option, idx) => {
                                const conf = option.matchAnalysis?.matchConfidence || null;
                                const reason = option.explanation || option.matchAnalysis?.reasonForChoice || null;
                                const fbDetails = getOptionJobDetails({ ...option, tabName: "Pipeline" }, alert);
                                const rawJobs = option.jobRowsData ? buildJobsFromRows(option.jobRowsData, fbDetails) : null;
                                const candidateJob = rawJobs?.[0] || null;

                                return (
                                  <JobMatchCard
                                    key={`pipeline-info-job-${idx}`}
                                    candidateIndex={idx}
                                    job={candidateJob}
                                    jobDetails={fbDetails}
                                    mode={isExpenseType ? "expense" : "invoice"}
                                    isAdmin={isAdmin}
                                    infoOnly={true}
                                    confidence={conf}
                                    recommendationReason={reason}
                                    alertSummary={alert.summary}
                                    onViewJob={(job) => {
                                      setViewingJobTarget({
                                        ...(targetClientId ? { clientId: targetClientId } : {}),
                                        clientName: job.client || selectedClient?.clientName,
                                        jobName: job.jobName,
                                        projectCode: job.projectCode || fbDetails.projectCode || "",
                                        rowNum: job.rows?.[0]?.rowNum || job.rowNum,
                                        tabName: job.tabName || "Pipeline"
                                      });
                                    }}
                                  />
                                );
                              })}
                            </div>
                          )}

                          {/* 2. Generic / Info Options or Data Mismatch Action Cards */}
                          {otherOptions.map((option, idx) => {
                            const isDeleteAction = option.matchType === "delete";
                            const isIgnoreAction = option.matchType === "ignore";

                            // Resolve job target for "View job" / "View expense" on data mismatch cards
                            const optTab = option.tabName || (alert.mode === "Pipeline" || alert.alertType === "crmPipeAppDiscr" || alert.alertType === "crmPipeDashDiscr" ? "Pipeline" : "Confirmed");
                            const isOutgoings = optTab === "Outgoings";

                            let targetRowNum = null;
                            if (option.jobRow && Number(option.jobRow) > 1 && !isOutgoings && (!alert.rowNumber || Number(option.jobRow) !== Number(alert.rowNumber) || isCrmMismatch)) {
                              targetRowNum = Number(option.jobRow);
                            } else if (option.parentRowNum && Number(option.parentRowNum) > 1 && !isOutgoings) {
                              targetRowNum = Number(option.parentRowNum);
                            }

                            if (!targetRowNum && !isOutgoings && option.recommendedActions) {
                              for (const act of option.recommendedActions) {
                                const m = String(act).match(/\b(?:to\s+[A-Z]{1,3}|on\s+row|Row\s*)(\d+)\b/i);
                                if (m && Number(m[1]) > 1) {
                                  targetRowNum = Number(m[1]);
                                  break;
                                }
                              }
                            }

                            if (!targetRowNum && !isOutgoings && alert.spreadsheetItems?.[0]?.cellRef) {
                              const m = String(alert.spreadsheetItems[0].cellRef).match(/^[A-Z]+(\d+)$/i);
                              if (m && Number(m[1]) > 1) {
                                targetRowNum = Number(m[1]);
                              }
                            }

                            const targetJobName = option.jobName || alert.summary?.job || alert.data?.accounting?.[1] || "";
                            const targetClientName = option.matchingDetails?.unmatchedJobSummary?.clientName || option.clientName || alert.summary?.client || alert.clientName || selectedClient?.clientName || "";
                            const targetProjectCode = option.matchingDetails?.unmatchedJobSummary?.projectCode || "";

                            const canViewJob = Boolean(
                              !isOutgoings &&
                              hasTargetClient &&
                              (targetRowNum || targetJobName)
                            );

                            const canViewExpense = Boolean(
                              isOutgoings &&
                              hasTargetClient &&
                              (option.jobRow || targetJobName)
                            );

                            // Format clean user-facing title in sentence case
                            let rawTitle = cleanUserFacingText(option.title || "");
                            rawTitle = rawTitle.replace(/^IGNORE\s*[-—:]\s*/i, "Ignore discrepancy — ");
                            rawTitle = rawTitle.replace(/^DELETE\s*[-—:]\s*/i, "Delete — ");

                            // Consolidate into a single clear explanation section (no raw cell action bullets)
                            let singleExplanation = option.explanation;
                            if (!singleExplanation) {
                              if (isDeleteAction) {
                                singleExplanation = `Remove "${cleanUserFacingText(targetJobName || "this job")}" and all associated child entries from ${optTab === "Pipeline" ? "pipeline jobs" : "confirmed jobs"}. Please verify that no real invoices or expenses are linked before accepting.`;
                              } else if (isIgnoreAction) {
                                singleExplanation = `Mark this discrepancy as ignored to prevent it recurring. "${cleanUserFacingText(targetJobName || "this job")}" will remain in ${optTab === "Pipeline" ? "pipeline jobs" : "confirmed jobs"} with no changes made to Pulse or CRM.`;
                              } else if (option.matchAnalysis?.reasonForChoice) {
                                singleExplanation = option.matchAnalysis.reasonForChoice;
                              } else if (option.recommendedActions && option.recommendedActions.length > 0) {
                                singleExplanation = option.recommendedActions.filter(a => !String(a).toLowerCase().startsWith("write ") && !String(a).toLowerCase().startsWith("blank all cells")).join(". ") || option.recommendedActions[0];
                              }
                            }

                            if (option.vatUpdate) {
                              const vatText = `Update VAT setting from "${option.vatUpdate.currentValue}" to "${option.vatUpdate.newValue}".`;
                              singleExplanation = singleExplanation ? `${singleExplanation} • ${vatText}` : vatText;
                            }

                            if (option.revenueImpact) {
                              singleExplanation = singleExplanation
                                ? `${singleExplanation} • Revenue impact: ${cleanUserFacingText(option.revenueImpact)}`
                                : `Revenue impact: ${cleanUserFacingText(option.revenueImpact)}`;
                            }

                            const actionBtnText = option.actionButtonText || (
                              isDeleteAction
                                ? `Delete job from ${optTab}`
                                : isIgnoreAction
                                  ? `Ignore discrepancy`
                                  : option.matchType === "info"
                                    ? `Mark as resolved`
                                    : `Accept ${isDataMismatch ? 'action' : 'option'} ${candidateJobOptions.length + idx + 1}`
                            );

                            return (
                              <div
                                key={`other-opt-${idx}`}
                                style={{
                                  background: "#ffffff",
                                  border: isDeleteAction ? "1.5px solid #fecaca" : isIgnoreAction ? "1.5px solid #cbd5e1" : "1.5px solid #e2e8f0",
                                  borderLeft: isDeleteAction ? "4px solid #ef4444" : isIgnoreAction ? "4px solid #64748b" : "4px solid #0284c7",
                                  borderRadius: "10px",
                                  padding: "16px",
                                  marginBottom: "16px",
                                  boxShadow: "0 1px 3px rgba(0,0,0,0.03)"
                                }}
                              >
                                <div style={{
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  gap: "8px",
                                  flexWrap: "wrap",
                                  marginBottom: singleExplanation ? "10px" : "0"
                                }}>
                                  <span style={{
                                    flex: "1 1 200px",
                                    minWidth: 0,
                                    fontSize: "15px",
                                    fontWeight: "700",
                                    color: isDeleteAction ? "#b91c1c" : isIgnoreAction ? "#334155" : "#0f172a",
                                    lineHeight: "1.4",
                                    wordBreak: "break-word"
                                  }}>
                                    <span style={{ color: isDeleteAction ? "#b91c1c" : isIgnoreAction ? "#64748b" : "#475569", fontWeight: "600", marginRight: "4px" }}>
                                      {isDataMismatch ? `Action ${idx + 1}:` : `Option ${candidateJobOptions.length + idx + 1}:`}
                                    </span>
                                    {rawTitle}
                                  </span>
                                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                                    {canViewJob && (
                                      <button
                                        type="button"
                                        className="triage-btn"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setViewingJobTarget({
                                            ...(targetClientId ? { clientId: targetClientId } : {}),
                                            clientName: targetClientName,
                                            jobName: targetJobName,
                                            rowNum: targetRowNum,
                                            rowNumber: targetRowNum,
                                            projectCode: targetProjectCode,
                                            tabName: optTab
                                          });
                                        }}
                                        style={{
                                          fontSize: "12px",
                                          fontWeight: "600",
                                          padding: "4px 10px",
                                          borderRadius: "6px",
                                          border: "1px solid #cbd5e1",
                                          background: "#f8fafc",
                                          color: "#334155",
                                          cursor: "pointer",
                                          display: "inline-flex",
                                          alignItems: "center",
                                          gap: "4px",
                                          whiteSpace: "nowrap"
                                        }}
                                        title="View and edit job details in pop-up"
                                      >
                                        🔍 View job
                                      </button>
                                    )}
                                    {canViewExpense && (
                                      <button
                                        type="button"
                                        className="triage-btn"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setViewingOutgoingsTarget({
                                            ...(targetClientId ? { clientId: targetClientId } : {}),
                                            clientName: targetClientName,
                                            contractor: targetJobName,
                                            rowNum: option.jobRow,
                                            isOutgoings: true,
                                            sourceAlert: alert
                                          });
                                        }}
                                        style={{
                                          fontSize: "12px",
                                          fontWeight: "600",
                                          padding: "4px 10px",
                                          borderRadius: "6px",
                                          border: "1px solid #cbd5e1",
                                          background: "#f8fafc",
                                          color: "#334155",
                                          cursor: "pointer",
                                          display: "inline-flex",
                                          alignItems: "center",
                                          gap: "4px",
                                          whiteSpace: "nowrap"
                                        }}
                                        title="View overhead expense details"
                                      >
                                        🔍 View expense
                                      </button>
                                    )}
                                    {isDeleteAction && (
                                      <span style={{ fontSize: "11px", fontWeight: "600", color: "#dc2626", background: "#fee2e2", padding: "2px 8px", borderRadius: "12px", border: "1px solid #fca5a5" }}>
                                        Deletes job
                                      </span>
                                    )}
                                  </div>
                                </div>

                                {/* Single, clean explanation section that outlines what this option entails */}
                                {singleExplanation && (
                                  <div style={{
                                    marginTop: "10px",
                                    padding: "10px 14px",
                                    backgroundColor: isDeleteAction ? "#fef2f2" : isIgnoreAction ? "#f8fafc" : "#f0fdf4",
                                    border: isDeleteAction ? "1px solid #fee2e2" : isIgnoreAction ? "1px solid #e2e8f0" : "1px solid #dcfce7",
                                    borderLeft: isDeleteAction ? "3px solid #ef4444" : isIgnoreAction ? "3px solid #64748b" : "3px solid #16a34a",
                                    borderRadius: "6px",
                                    fontSize: "13px",
                                    lineHeight: "1.55",
                                    color: isDeleteAction ? "#991b1b" : isIgnoreAction ? "#334155" : "#166534"
                                  }}>
                                    {cleanUserFacingText(singleExplanation)}
                                  </div>
                                )}

                                <button
                                  type="button"
                                  className="triage-btn no-click-spinner"
                                  onClick={() => {
                                    if (option.matchType === "info") {
                                      const alert2 = clientAlerts[currentClientAlertIndex];
                                      const alertId = `${alert2.sheetName}-${alert2.rowNumber}`;
                                      const scopedInfoId = alert2.fingerprintHash || `${alert2.clientName || ""}:::${alertId}`;
                                      setProcessedAlerts(new Set([...processedAlerts, alertId]));
                                      if (sessionId) {
                                        fetch("/api/triage", {
                                          method: "POST",
                                          headers: { "Content-Type": "application/json" },
                                          body: JSON.stringify({
                                            action: "remove_alert",
                                            sessionId,
                                            alertId: scopedInfoId,
                                            ...(alert2.clientName ? { clientName: alert2.clientName } : {}),
                                          }),
                                          rank: 1,
                                        }).catch(() => { });
                                      }
                                      fetch("/api/triage", {
                                        method: "POST",
                                        headers: { "Content-Type": "application/json" },
                                        body: JSON.stringify({
                                          action: "record_decision",
                                          sessionId,
                                          alert: alert2,
                                          decision: {
                                            action: "ACCEPTED",
                                            notes: option.title || "Marked as reviewed in alert triage",
                                          },
                                        }),
                                      }).catch(() => { });
                                      const updatedAlerts = clientAlerts.filter((_, i) => i !== currentClientAlertIndex);
                                      setClientAlerts(updatedAlerts);
                                      if (updatedAlerts.length === 0) {
                                        if (allNoActionResolved()) { handlePostClear([], resolvedNoActionFlags); }
                                        else { setScreen("alertSelection"); setCurrentClientAlertIndex(0); }
                                      } else { setScreen("alertSelection"); setCurrentClientAlertIndex(0); }
                                    } else {
                                      setActiveOptionIdx(idx);
                                      const rmp = option.revenueMatchPrompt;
                                      const hasRevenueDelta = rmp && Math.abs((Number(rmp.newJobRevenue) || 0) - (Number(rmp.currentJobRevenue) || 0)) > 0.01;
                                      if ((alert.type === "expense" || alert.sheetName === "DirComp") && option.matchType === "category" && option.outgoingsData) {
                                        handleOutgoingsOptionClick(option);
                                      } else if (hasRevenueDelta) {
                                        setRevenueMatchPromptModal({ option, idx, prompt: rmp });
                                      } else {
                                        acceptOption(option);
                                      }
                                    }
                                  }}
                                  disabled={isAccepting || isCheckingCell}
                                  style={{
                                    marginTop: "14px",
                                    width: "100%",
                                    padding: "10px 16px",
                                    borderRadius: "6px",
                                    fontSize: "14px",
                                    fontWeight: "600",
                                    cursor: (isAccepting || isCheckingCell) ? "not-allowed" : "pointer",
                                    transition: "all 0.15s ease",
                                    display: "flex",
                                    alignItems: "center",
                                    justifyContent: "center",
                                    gap: "8px",
                                    ...(isDeleteAction
                                      ? { backgroundColor: "#dc2626", border: "1px solid #b91c1c", color: "#ffffff" }
                                      : isIgnoreAction
                                        ? { backgroundColor: "#334155", border: "1px solid #1e293b", color: "#ffffff" }
                                        : { backgroundColor: "#16a34a", border: "1px solid #15803d", color: "#ffffff" }),
                                    opacity: (isAccepting || isCheckingCell) ? 0.6 : 1
                                  }}
                                >
                                  {((isAccepting || isCheckingCell) && activeOptionIdx === idx) ? (
                                    <><Spinner color="white" />Saving ...</>
                                  ) : (
                                    actionBtnText
                                  )}
                                </button>
                              </div>
                            );
                          })}

                          {/* 3. Other Action Cards (Modeled on CRM Missing Job Layout - Missing items only) */}
                          {(isInvoiceType || isExpenseType) && !isDataMismatch && (
                            <div style={{ marginTop: "16px", paddingTop: "14px", borderTop: "1px solid #e2e8f0" }}>
                              <div style={{ fontSize: "16px", fontWeight: "700", color: "#334155", marginBottom: "10px" }}>
                                Other actions
                              </div>
                              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: "12px" }}>
                                {(() => {
                                  const expDirectCostsMode = alert?.directCostsMode || clientInfo?.directCostsMode || selectedClient?.directCostsMode || "Contractors";
                                  const isPassThroughAlert = alert?.flagType === "passThroughDashboardDiscr" || alert?.expenseCategoryType === "passthrough";
                                  const showJobSearch = isInvoiceType || (isExpenseType && (expDirectCostsMode !== "Pass-through" || isPassThroughAlert));
                                  const showContractorPlace = isExpenseType && (expDirectCostsMode !== "Pass-through" || !isPassThroughAlert);
                                  return (
                                    <>
                                      {/* Search all confirmed jobs */}
                                      {showJobSearch && (
                                        <div style={{ background: "#ffffff", border: "1px solid #fdba74", borderRadius: "8px", padding: "14px", display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
                                          <div>
                                            <div style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "4px" }}>
                                              <span style={{ fontSize: "16px" }}>🔍</span>
                                              <strong style={{ color: "#c2410c", fontSize: "14px" }}>Search all confirmed jobs</strong>
                                            </div>
                                            <p style={{ fontSize: "12px", color: "#4b5563", margin: "4px 0 12px 0", lineHeight: "1.4" }}>
                                              Search and select any job across the entire client list if this {isInvoiceType ? docLabel : "expense"} belongs to a different job.
                                            </p>
                                          </div>
                                          <button
                                            type="button"
                                            className="triage-btn"
                                            onClick={() => setExploreJobsOpen(true)}
                                            style={{
                                              ...styles.buttonSecondary,
                                              width: "100%",
                                              padding: "8px 14px",
                                              fontSize: "13px",
                                              fontWeight: "600",
                                              color: "#ea580c",
                                              borderColor: "#fdba74",
                                              background: "#fff7ed",
                                              display: "flex",
                                              alignItems: "center",
                                              justifyContent: "center",
                                              gap: "6px"
                                            }}
                                          >
                                            🔍 Search confirmed jobs
                                          </button>
                                        </div>
                                      )}

                                      {/* Create new job (Invoices only) */}
                                      {isInvoiceType && (
                                        <div style={{ background: "#ffffff", border: "1px solid #93c5fd", borderRadius: "8px", padding: "14px", display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
                                          <div>
                                            <div style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "4px" }}>
                                              <span style={{ fontSize: "16px" }}>➕</span>
                                              <strong style={{ color: "#1d4ed8", fontSize: "14px" }}>Create new job</strong>
                                            </div>
                                            <p style={{ fontSize: "12px", color: "#4b5563", margin: "4px 0 12px 0", lineHeight: "1.4" }}>
                                              Create a new confirmed job and assign this {docLabel} directly to it.
                                            </p>
                                          </div>
                                          <button
                                            type="button"
                                            className="triage-btn"
                                            onClick={() => setCreateNewJobOpen(true)}
                                            style={{
                                              ...styles.buttonSecondary,
                                              width: "100%",
                                              padding: "8px 14px",
                                              fontSize: "13px",
                                              fontWeight: "600",
                                              color: "#2563eb",
                                              borderColor: "#93c5fd",
                                              background: "#eff6ff",
                                              display: "flex",
                                              alignItems: "center",
                                              justifyContent: "center",
                                              gap: "6px"
                                            }}
                                          >
                                            ➕ Create new job
                                          </button>
                                        </div>
                                      )}

                                      {/* Place against contractor (Expenses only) */}
                                      {showContractorPlace && (
                                        <div style={{ background: "#ffffff", border: "1px solid #6ee7b7", borderRadius: "8px", padding: "14px", display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
                                          <div>
                                            <div style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "4px" }}>
                                              <span style={{ fontSize: "16px" }}>👷</span>
                                              <strong style={{ color: "#047857", fontSize: "14px" }}>Place against contractor</strong>
                                            </div>
                                            <p style={{ fontSize: "12px", color: "#4b5563", margin: "4px 0 12px 0", lineHeight: "1.4" }}>
                                              {isAdmin ? "Place on the Outgoings sheet if this is an agency contractor rather than a direct job cost." : "Allocate to Outgoings if this is an agency contractor rather than a direct job cost."}
                                            </p>
                                          </div>
                                          <button
                                            type="button"
                                            className="triage-btn"
                                            onClick={() => setOutgoingsPickerOpen(true)}
                                            style={{
                                              ...styles.buttonSecondary,
                                              width: "100%",
                                              padding: "8px 14px",
                                              fontSize: "13px",
                                              fontWeight: "600",
                                              color: "#059669",
                                              borderColor: "#6ee7b7",
                                              background: "#ecfdf5",
                                              display: "flex",
                                              alignItems: "center",
                                              justifyContent: "center",
                                              gap: "6px"
                                            }}
                                          >
                                            👷 Select contractor
                                          </button>
                                        </div>
                                      )}
                                    </>
                                  );
                                })()}

                                {/* Ignore alert / deal */}
                                {!options.some(opt => opt?.matchType === "ignore") && (
                                <div style={{ background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: "8px", padding: "14px", display: "flex", flexDirection: "column", justifyContent: "space-between" }}>
                                  <div>
                                    <div style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "4px" }}>
                                      <strong style={{ color: "#475569", fontSize: "14px" }}>Ignore alert</strong>
                                    </div>
                                    <p style={{ fontSize: "12px", color: "#64748b", margin: "4px 0 12px 0", lineHeight: "1.4" }}>
                                      Dismiss this alert if this transaction does not belong in Pulse tracking.
                                    </p>
                                  </div>
                                  <button
                                    type="button"
                                    className="triage-btn"
                                    onClick={() => setShowIgnoreModal(true)}
                                    style={{
                                      ...styles.buttonSecondary,
                                      width: "100%",
                                      padding: "8px 14px",
                                      fontSize: "13px",
                                      fontWeight: "600",
                                      color: "#64748b",
                                      borderColor: "#cbd5e1",
                                      display: "flex",
                                      alignItems: "center",
                                      justifyContent: "center",
                                      gap: "6px"
                                    }}
                                  >
                                    Ignore alert
                                  </button>
                                </div>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    }
                  } catch (e) {
                    // Show as plain text if not JSON
                    return (
                      <div style={styles.claudeAnalysis}>
                        {claudeAnalysis.split('\n').map((line, idx) => (
                          <div key={idx}>{line || <br />}</div>
                        ))}
                      </div>
                    );
                  }
                })()}
              </>
            )}
          </div>
        )}

        {isAnalyzing && (
          <div style={{ ...styles.claudeAnalysis, textAlign: "center", color: "#666", display: "flex", alignItems: "center", justifyContent: "center", gap: "8px" }}>
            <Spinner size={14} color="#666" />
            <span>Generating options for this alert...</span>
          </div>
        )}

        <div style={{ marginTop: "16px", display: "flex", gap: "12px", flexWrap: "wrap" }}>
          <button className="triage-btn"
            onClick={() => {
              const updatedAlerts = clientAlerts.filter((_, idx) => idx !== currentClientAlertIndex);
              setClientAlerts(updatedAlerts);
              setCurrentClientAlertIndex(0);
              if (updatedAlerts.length === 0) {
                if (allNoActionResolved()) { handlePostClear([], resolvedNoActionFlags); }
                else setScreen("alertSelection");
              } else { setScreen("alertSelection"); }
            }}
            style={{ ...styles.buttonSecondary, color: "#d97706", borderColor: "#d97706" }}
          >
            Skip alert
          </button>
          <button className="triage-btn"
            onClick={() => setShowIgnoreModal(true)}
            style={{ ...styles.buttonSecondary, color: "#c62828", borderColor: "#ef9a9a" }}
          >
            Ignore
          </button>
          <AlertSnoozeMenu
            alert={clientAlerts[currentClientAlertIndex]}
            isProactive={false}
            isInfo={false}
            sessionId={sessionId}
            isReadOnly={Boolean(effectiveUser?.isReadOnly)}
            refreshTaskCount={refreshTaskCount}
            onCustomTask={() => openCreateTaskModal(clientAlerts[currentClientAlertIndex], false)}
            onSnoozed={(snoozedAlert) => {
              const target = snoozedAlert || clientAlerts[currentClientAlertIndex];
              if (!target) return;
              const uniqueId = target.fingerprintHash || `${target.flagType || target.type}-${target.sheetName}-${target.rowNumber}`;
              setProcessedAlerts(new Set([...processedAlerts, uniqueId]));
              setSnoozedTaskCount?.(prev => prev + 1);
              const updatedAlerts = clientAlerts.filter((_, idx) => idx !== currentClientAlertIndex);
              setClientAlerts(updatedAlerts);
              const flagType = target.flagType || target.type;
              setClientsWithFlags(prev => prev.map(c => {
                if (c.clientName !== selectedClient?.clientName) return c;
                const updatedCounts = { ...(c.alertCounts || {}) };
                const updatedFlags = { ...(c.flags || {}) };
                if (updatedCounts[flagType] > 0) updatedCounts[flagType]--;
                if ((updatedCounts[flagType] || 0) === 0) updatedFlags[flagType] = false;
                return { ...c, alertCounts: updatedCounts, flags: updatedFlags };
              }));
              if (updatedAlerts.length === 0) {
                if (allNoActionResolved()) {
                  handlePostClear([], resolvedNoActionFlags);
                } else {
                  setScreen("alertSelection");
                  setCurrentClientAlertIndex(0);
                }
              } else {
                setScreen("alertSelection");
                setCurrentClientAlertIndex(0);
              }
            }}
          />
          <button className="triage-btn"
            onClick={() => openCreateTaskModal(clientAlerts[currentClientAlertIndex], false)}
            style={{ ...styles.buttonSecondary, color: "#7c3aed", borderColor: "#c4b5fd" }}
          >
            Create task
          </button>

          {/* Re-run analysis button */}
          <button className="triage-btn" disabled={isAnalyzing}
            onClick={async () => {
              setAnalyzingSource("rerun");
              setIsAnalyzing(true);
              setClaudeAnalysis("");
              try {
                const res = await fetch("/api/triage", {
                  method: "POST", headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ action: "analyze_alert", alert, forceFresh: true }),
                });
                const d = await res.json();
                if (d.success) {
                  const pir = d.previousIgnoreReason;
                  setPreviousIgnoreReason(pir && typeof pir === "object" ? pir : pir ? { ignoreReason: pir, changeReason: null } : null);
                  setClaudeAnalysis(JSON.stringify(d.options || [], null, 2));
                  setClientAlerts(prev => {
                    const newAlerts = [...prev];
                    const idx = newAlerts.findIndex(a => a.sheetName === alert.sheetName && a.rowNumber === alert.rowNumber);
                    if (idx !== -1) {
                      const patch = d.updatedAlertPatch || null;
                      newAlerts[idx] = {
                        ...newAlerts[idx],
                        options: d.options,
                        ...(d.accountingTool ? { accountingTool: d.accountingTool } : {}),
                        ...(patch ? {
                          ...(patch.isDuplicateInvoice !== undefined ? { isDuplicateInvoice: patch.isDuplicateInvoice } : {}),
                          ...(patch.spreadsheetItems !== undefined ? { spreadsheetItems: patch.spreadsheetItems } : {}),
                          ...(patch.isDuplicateExpense !== undefined ? { isDuplicateExpense: patch.isDuplicateExpense } : {}),
                          ...(patch.expenseSpreadsheetItems !== undefined ? { expenseSpreadsheetItems: patch.expenseSpreadsheetItems } : {}),
                          ...(patch.isPartPaidSplit !== undefined ? { isPartPaidSplit: patch.isPartPaidSplit } : {}),
                          ...(patch.pulseAmounts !== undefined ? { pulseAmounts: patch.pulseAmounts } : {}),
                          ...(patch.rechargedDiagnosis !== undefined ? { rechargedDiagnosis: patch.rechargedDiagnosis || null } : {}),
                          data: {
                            ...(newAlerts[idx].data || {}),
                            flags: Array.isArray(patch.liveFlags) ? patch.liveFlags : newAlerts[idx].data?.flags,
                          },
                        } : {}),
                      };
                    }
                    return newAlerts;
                  });
                } else {
                  setClaudeAnalysis("Error: " + (d.error || "Unknown error"));
                }
              } catch (e) {
                setClaudeAnalysis("Error: " + e.message);
              } finally {
                setIsAnalyzing(false);
                setAnalyzingSource(null);
              }
            }}
            style={{
              ...styles.buttonSecondary, color: "#4b5563", borderColor: "#cbd5e1",
              opacity: isAnalyzing ? 0.6 : 1,
              display: "inline-flex", alignItems: "center", gap: "6px"
            }}>
            {isAnalyzing && analyzingSource === "rerun" ? <><Spinner size={12} color="#4b5563" /> Re-running...</> : "↻ Re-run"}
          </button>

          {/* Use AI button - shown strictly only to System Admins */}
          {isSysAdmin && claudeAnalysis && (() => {
            const alert = clientAlerts[currentClientAlertIndex];
            const ft = alert?.flagType || alert?.alertType || alert?.type || "";
            const aiTypes = new Set(["invoiceDashboardDiscr", "expenseDashboardDiscr", "contractorsDashboardDiscr", "passThroughDashboardDiscr",
              "crmPipeDashDiscr", "crmConfDashDiscr", "crmPipeAppDiscr", "crmConfAppDiscr"]);
            if (!aiTypes.has(ft)) return null;
            return (
              <button className="triage-btn" disabled={isAnalyzing}
                onClick={async () => {
                  setAnalyzingSource("ai");
                  setIsAnalyzing(true);
                  setClaudeAnalysis("");
                  try {
                    const res = await fetch("/api/triage", {
                      method: "POST", headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ action: "analyze_alert_ai", alert }),
                    });
                    const d = await res.json();
                    if (d.success) {
                      const pir = d.previousIgnoreReason;
                      setPreviousIgnoreReason(pir && typeof pir === "object" ? pir : pir ? { ignoreReason: pir, changeReason: null } : null);
                      setClaudeAnalysis(JSON.stringify(d.options || [], null, 2));
                    } else {
                      setClaudeAnalysis("Error: " + (d.error || "Unknown error"));
                    }
                  } catch (e) { setClaudeAnalysis("Error: " + e.message); }
                  finally { setIsAnalyzing(false); setAnalyzingSource(null); }
                }}
                style={{
                  ...styles.buttonSecondary, color: "#059669", borderColor: "#6ee7b7",
                  opacity: isAnalyzing ? 0.6 : 1,
                  display: "inline-flex", alignItems: "center", gap: "6px"
                }}>
                {isAnalyzing && analyzingSource === "ai" ? <><Spinner size={12} color="#059669" /> Analyzing...</> : "Use AI"}
              </button>
            );
          })()}
        </div>

        {/* Existing task banner */}
        {existingTaskBanner && (
          <div style={{ marginTop: "12px", padding: "12px 16px", background: "#f3e8ff", border: "1px solid #c4b5fd", borderRadius: "6px" }}>
            <div style={{ fontSize: "13px", fontWeight: "600", color: "#7c3aed", marginBottom: "6px" }}>
              📋 This alert has an existing task{existingTaskBanner.dataChanged ? " - underlying data has changed since the task was created" : ""}
            </div>
            <div style={{ fontSize: "12px", color: "#555", marginBottom: "8px" }}>
              Created: {existingTaskBanner.taskCreatedAt ? new Date(existingTaskBanner.taskCreatedAt).toLocaleDateString("en-GB") : "unknown"}
              {existingTaskBanner.taskNote ? ` · Note: "${existingTaskBanner.taskNote}"` : ""}
              {existingTaskBanner.isSnoozed ? ` · Snoozed until ${new Date(existingTaskBanner.snoozedUntil).toLocaleString("en-GB")}` : ""}
            </div>
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
              <button className="triage-btn" onClick={() => { handleNavTasks(); setActiveNav("tasks"); }}
                style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "6px 12px", color: "#7c3aed", borderColor: "#c4b5fd" }}>
                View task
              </button>
              {existingTaskBanner.dataChanged && (
                <>
                  <button className="triage-btn"
                    disabled={updatingTaskAction !== null}
                    onClick={async () => {
                      setUpdatingTaskAction("update");
                      try {
                        const alert = clientAlerts[currentClientAlertIndex];
                        await fetch("/api/triage", {
                          method: "POST", headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({
                            action: "update_task",
                            fingerprintHash: existingTaskBanner.fingerprintHash,
                            newCachedOptionsJSON: claudeAnalysis,
                            newAlertData: JSON.stringify(alert),
                            unsnooze: false,
                          }),
                        });
                        setExistingTaskBanner(prev => ({ ...prev, dataChanged: false }));
                      } finally {
                        setUpdatingTaskAction(null);
                      }
                    }}
                    style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "6px 12px", display: "inline-flex", alignItems: "center", gap: "6px", opacity: updatingTaskAction !== null ? 0.7 : 1 }}>
                    {updatingTaskAction === "update" ? <><Spinner size={11} /> Updating...</> : "Update task"}
                  </button>
                  {existingTaskBanner.isSnoozed && (
                    <button className="triage-btn"
                      disabled={updatingTaskAction !== null}
                      onClick={async () => {
                        setUpdatingTaskAction("unsnooze");
                        try {
                          const alert = clientAlerts[currentClientAlertIndex];
                          await fetch("/api/triage", {
                            method: "POST", headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({
                              action: "update_task",
                              fingerprintHash: existingTaskBanner.fingerprintHash,
                              newCachedOptionsJSON: claudeAnalysis,
                              newAlertData: JSON.stringify(alert),
                              unsnooze: true,
                            }),
                          });
                          setExistingTaskBanner(prev => ({ ...prev, dataChanged: false, isSnoozed: false }));
                        } finally {
                          setUpdatingTaskAction(null);
                        }
                      }}
                      style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "6px 12px", color: "#7c3aed", borderColor: "#c4b5fd", display: "inline-flex", alignItems: "center", gap: "6px", opacity: updatingTaskAction !== null ? 0.7 : 1 }}>
                      {updatingTaskAction === "unsnooze" ? <><Spinner size={11} color="#7c3aed" /> Updating...</> : "Update & unsnooze"}
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        )}

        {/* Ignore reason modal */}
        {showIgnoreModal && (
          <div style={styles.modalOverlay} onClick={(e) => { if (e.target === e.currentTarget) setShowIgnoreModal(false); }}>
            <div style={styles.modalCard}>
              <h3 style={styles.modalTitle}>Ignore alert</h3>
              <p style={styles.modalSubtitle}>
                This alert will be hidden from all future triage runs unless its underlying data changes.
                Optionally add a reason or a review-after reminder date.
              </p>
              <textarea
                value={ignoreReason}
                onChange={(e) => setIgnoreReason(e.target.value)}
                placeholder="Reason for ignoring (optional)..."
                style={styles.modalTextarea}
                autoFocus
              />
              <div style={{ marginTop: "10px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <label style={{ fontSize: "12.5px", fontWeight: "600", color: "#475569" }}>Review after (optional):</label>
                <DateInput
                  outputFormat="iso"
                  value={ignoreReviewAfterDate}
                  min={new Date().toISOString().split("T")[0]}
                  onChange={(e) => setIgnoreReviewAfterDate(e.target.value)}
                  style={{ width: "auto", fontSize: "12.5px", padding: "5px 8px", border: "1px solid #cbd5e1", borderRadius: "4px" }}
                />
                {ignoreReviewAfterDate && (
                  <button
                    type="button"
                    onClick={() => setIgnoreReviewAfterDate("")}
                    style={{ fontSize: "12px", background: "none", border: "none", color: "#64748b", cursor: "pointer" }}
                  >
                    Clear
                  </button>
                )}
              </div>
              <div style={styles.modalButtons}>
                <button className="triage-btn"
                  onClick={() => { setShowIgnoreModal(false); setIgnoreReason(""); setIgnoreReviewAfterDate(""); }}
                  style={styles.buttonSecondary}
                >
                  Cancel
                </button>
                <button className="triage-btn"
                  onClick={ignoreAlert}
                  disabled={isIgnoring}
                  style={{ ...styles.ignoreButton, opacity: isIgnoring ? 0.5 : 1 }}
                >
                  {isIgnoring ? <><Spinner />Ignoring...</> : "Confirm ignore"}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Explore all Confirmed jobs modal */}
        {exploreJobsOpen && (
          <ExploreJobsModal
            isOpen={exploreJobsOpen}
            onClose={() => setExploreJobsOpen(false)}
            clientId={targetClientId}
            clientName={selectedClient?.clientName}
            mode={isExpenseType ? "expense" : "invoice"}
            alertItem={alert}
            onSelectSlot={(jobRow, slotNum, slot, rowNum, createNewRow, customLabel) => {
              handleInitiatePlaceOnJob(jobRow, slotNum, slot, rowNum, createNewRow, customLabel);
            }}
            onViewJob={(job) => {
              setViewingJobTarget({
                ...(targetClientId ? { clientId: targetClientId } : {}),
                clientName: job.client || selectedClient?.clientName,
                jobName: job.jobName,
                rowNum: job.rowNum,
                rowNumber: job.rowNum,
                tabName: "Confirmed"
              });
            }}
            isAdmin={isAdmin}
          />
        )}

        {/* Create new job from invoice / credit note modal */}
        {createNewJobOpen && (
          <InvoicesNewJobModal
            newJobData={{
              inv: {
                invoiceNo: alert?.summary?.invoiceNo || alert?.data?.accounting?.[5] || "",
                amount: parseFloat(String(alert?.summary?.amount ?? alert?.data?.accounting?.[3] ?? alert?.data?.accounting?.[2] ?? "0").replace(/[£$€,\s]/g, "")) || 0,
                client: alert?.summary?.client || alert?.data?.accounting?.[0] || selectedClient?.clientName || "",
                job: alert?.summary?.job || alert?.data?.accounting?.[1] || "",
                sentDate: alert?.summary?.sentDate || alert?.data?.accounting?.[6] || "",
                dueDate: alert?.summary?.dueDate || alert?.data?.accounting?.[7] || "",
                status: alert?.summary?.status || alert?.data?.accounting?.[9] || "Sent",
                vatAmount: (alert?.summary?.vatIncluded !== undefined && Math.abs(parseFloat(String(alert.summary.vatIncluded).replace(/,/g, "")) || 0) > 0.005)
                  ? parseFloat(String(alert.summary.vatIncluded).replace(/,/g, ""))
                  : ((alert?.summary?.vatAmount !== undefined && Math.abs(parseFloat(String(alert.summary.vatAmount).replace(/,/g, "")) || 0) > 0.005)
                    ? parseFloat(String(alert.summary.vatAmount).replace(/,/g, ""))
                    : (alert?.data?.accounting?.[4] ? parseFloat(String(alert.data.accounting[4]).replace(/,/g, "")) || 0 : 0)),
                detectedRechargedAmount: Number(alert?.summary?.rechargedAmount ?? alert?.detectedRechargedAmount ?? 0) || 0,
                lineItems: Array.isArray(alert?.summary?.lineItems) ? alert.summary.lineItems : (alert?.invoiceLineItems || []),
                isCreditNote: Boolean(isCreditNote),
                invoiceType: alert?.invoiceType || alert?.summary?.invoiceType || "",
                allocatedInvoiceNumbers: allocatedInvNums,
                hasCashRefund: Boolean(alert?.hasCashRefund || alert?.summary?.hasCashRefund),
                remainingCredit: Number(alert?.remainingCredit ?? alert?.summary?.remainingCredit ?? 0) || 0,
              }
            }}
            invoicesClient={{
              clientId: targetClientId,
              clientName: selectedClient?.clientName || clientInfo?.clientName || alert?.clientName || "",
              defaultDaysToPay: clientInfo?.defaultDaysToPay || selectedClient?.defaultDaysToPay || undefined,
            }}
            onClose={() => setCreateNewJobOpen(false)}
            onMarkPullPending={() => { }}
            onSuccess={async (inv) => {
              setCreateNewJobOpen(false);
              if (addAssignedAppId && inv?.invoiceNo) {
                addAssignedAppId(inv.invoiceNo, selectedClient?.clientName);
              }
              const invIdentifier = inv?.invoiceNo ? `${docLabel} #${inv.invoiceNo}` : docLabel;
              await handleResolveAlertAfterPlacement(alert, `Created new job for ${invIdentifier}`);
            }}
          />
        )}

        {/* Outgoings Contractor Grid Picker Modal */}
        {outgoingsPickerOpen && (
          <OutgoingsContractorPickerModal
            isOpen={outgoingsPickerOpen}
            onClose={() => setOutgoingsPickerOpen(false)}
            clientId={targetClientId}
            clientName={selectedClient?.clientName}
            expense={{
              vendor: alert?.summary?.description || alert?.summary?.reference || alert?.data?.accounting?.[1] || "",
              description: alert?.summary?.description || alert?.summary?.reference || alert?.data?.accounting?.[1] || "",
              date: alert?.summary?.date || alert?.data?.accounting?.[0] || "",
              amount: parseFloat(String(alert?.summary?.amount || alert?.data?.accounting?.[2] || "0").replace(/[£$€,\s]/g, "")) || 0,
              vatAmount: parseFloat(String((alert?.summary?.vatAmount !== undefined && alert?.summary?.vatAmount !== "" ? alert.summary.vatAmount : alert?.data?.accounting?.[8]) ?? "0").replace(/[£$€,\s]/g, "")) || 0,
              appId: alert?.summary?.transactionId || alert?.data?.accounting?.[6] || ""
            }}
            onSelectCell={(data) => {
              handleInitiatePlaceOnContractor(data);
            }}
            isAdmin={isAdmin}
          />
        )}

        {/* Outgoings Option Replacement Prompt (when Accept Option is clicked on cell with placeholder) */}
        {outgoingsOptionPrompt && (() => {
          const { option, contractorName, monthLabel, totalManual, expAmount, canUseUp } = outgoingsOptionPrompt;
          return (
            <div
              style={{
                position: "fixed",
                inset: 0,
                background: "rgba(15, 23, 42, 0.65)",
                backdropFilter: "blur(2px)",
                zIndex: 2000,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: "20px"
              }}
              onClick={(e) => {
                if (e.target === e.currentTarget) setOutgoingsOptionPrompt(null);
              }}
            >
              <div
                style={{
                  background: "#ffffff",
                  borderRadius: "12px",
                  padding: "24px",
                  width: "min(92vw, 500px)",
                  boxShadow: "0 25px 60px rgba(0,0,0,0.3)"
                }}
              >
                <h3 style={{ margin: "0 0 12px", fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
                  Placeholder exists
                </h3>
                <p style={{ margin: "0 0 16px", fontSize: "13px", color: "#475569", lineHeight: "1.5" }}>
                  This month already contains a placeholder / gap of <strong>£{totalManual.toFixed(2)}</strong>.<br />
                  You are placing 1 expense totaling <strong>£{expAmount.toFixed(2)}</strong> against <strong>{contractorName}</strong> ({monthLabel}).<br /><br />
                  Would you like to replace it, keep both, or use up part of the estimate?
                </p>
                <div style={{ display: "flex", gap: "10px", justifyContent: "flex-end", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="triage-btn"
                    onClick={() => setOutgoingsOptionPrompt(null)}
                    style={{ padding: "8px 16px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer", fontSize: "13px", color: "#475569" }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="triage-btn"
                    onClick={() => {
                      setOutgoingsOptionPrompt(null);
                      acceptOption(option, "add_alongside");
                    }}
                    style={{ padding: "8px 16px", background: "#f0f9ff", border: "1px solid #93c5fd", borderRadius: "6px", cursor: "pointer", fontSize: "13px", fontWeight: "600", color: "#1d4ed8" }}
                  >
                    Add alongside
                  </button>
                  {canUseUp && (
                    <button
                      type="button"
                      className="triage-btn"
                      onClick={() => {
                        setOutgoingsOptionPrompt(null);
                        acceptOption(option, "use_up");
                      }}
                      style={{ padding: "8px 16px", background: "#f0fdf4", border: "1px solid #86efac", borderRadius: "6px", cursor: "pointer", fontSize: "13px", fontWeight: "600", color: "#166534" }}
                    >
                      Use up
                    </button>
                  )}
                  <button
                    type="button"
                    className="triage-btn"
                    onClick={() => {
                      setOutgoingsOptionPrompt(null);
                      acceptOption(option, "replace");
                    }}
                    style={{ padding: "8px 16px", background: "#0284c7", color: "#ffffff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "13px", fontWeight: "600" }}
                  >
                    Replace
                  </button>
                </div>
              </div>
            </div>
          );
        })()}

        {/* Full-revenue invoice amount update prompt */}
        {revenueMatchPromptModal && (() => {
          const { option, prompt } = revenueMatchPromptModal;
          const curRev = Number(prompt?.currentJobRevenue) || 0;
          const nextRev = Number(prompt?.newJobRevenue) || 0;
          const oldAmt = Number(prompt?.currentInvoiceAmount ?? prompt?.oldAmount) || 0;
          const newAmt = Number(prompt?.newInvoiceAmount ?? prompt?.newAmount) || 0;
          const rechAmt = Number(prompt?.currentOfWhichRechgd) || 0;
          const invRefRaw = String(prompt?.invoiceNo ?? prompt?.invoiceRef ?? "").replace(/^#/, "").trim();
          const invRefLabel = invRefRaw ? ` #${invRefRaw}` : "";
          const jobLabel = prompt?.jobName || "this job";
          return (
            <div style={{
              position: "fixed", inset: 0, background: "rgba(15, 23, 42, 0.55)",
              zIndex: 10002, display: "flex", alignItems: "center", justifyContent: "center", padding: "16px"
            }}>
              <div style={{
                background: "#ffffff", borderRadius: "10px", maxWidth: "490px", width: "100%",
                padding: "24px", boxShadow: "0 20px 25px -5px rgba(0,0,0,0.1), 0 10px 10px -5px rgba(0,0,0,0.04)",
                border: "1px solid #e2e8f0"
              }}>
                <h3 style={{ margin: "0 0 12px", fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
                  Update job revenue to match?
                </h3>
                <p style={{ margin: "0 0 16px", fontSize: "13px", color: "#475569", lineHeight: "1.5" }}>
                  Invoice{invRefLabel} currently makes up the full fee revenue of <strong>&ldquo;{jobLabel}&rdquo;</strong> (<strong>£{curRev.toFixed(2)}</strong>
                  {rechAmt > 0 ? `, plus £${rechAmt.toFixed(2)} recharged` : ""}).<br />
                  You are updating the invoice amount from <strong>£{oldAmt.toFixed(2)}</strong> to <strong>£{newAmt.toFixed(2)}</strong>
                  {rechAmt > 0 ? <> (new fee portion: <strong>£{nextRev.toFixed(2)}</strong>)</> : null}.<br /><br />
                  Would you like to update the job&apos;s revenue to <strong>£{nextRev.toFixed(2)}</strong> to match?
                </p>
                <div style={{ display: "flex", gap: "10px", justifyContent: "flex-end", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="triage-btn"
                    disabled={isAccepting}
                    onClick={() => {
                      setRevenueMatchPromptModal(null);
                      setActiveOptionIdx(null);
                    }}
                    style={{ padding: "8px 16px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer", fontSize: "13px", color: "#475569" }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="triage-btn"
                    disabled={isAccepting}
                    onClick={() => {
                      setRevenueMatchPromptModal(null);
                      acceptOption(option, null, { keepJobRevenue: true, updateJobRevenue: false });
                    }}
                    style={{ padding: "8px 16px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer", fontSize: "13px", fontWeight: "600", color: "#334155" }}
                  >
                    No, keep revenue at £{curRev.toFixed(2)}
                  </button>
                  <button
                    type="button"
                    className="triage-btn"
                    disabled={isAccepting}
                    onClick={() => {
                      setRevenueMatchPromptModal(null);
                      acceptOption(option, null, { updateJobRevenue: true, keepJobRevenue: false });
                    }}
                    style={{ padding: "8px 16px", background: "#0284c7", color: "#ffffff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "13px", fontWeight: "600" }}
                  >
                    Yes, update revenue to £{nextRev.toFixed(2)}
                  </button>
                </div>
              </div>
            </div>
          );
        })()}

        {/* Confirm Placement Dialog */}
        {placementPrompt && placementPrompt.type === "invoice" && (
          <PlaceInvoiceModal
            isOpen={true}
            onClose={() => !isSavingPlacement && setPlacementPrompt(null)}
            onConfirm={(confirmResult) => executeConfirmedPlacement(confirmResult)}
            isSaving={isSavingPlacement}
            error={acceptError}
            job={placementPrompt.job || {
              client: placementPrompt.existingJobClient || placementPrompt.jobClient || "",
              jobName: placementPrompt.jobName || "",
              rows: [],
            }}
            invoice={{
              invoiceNo: placementPrompt.invoiceNo,
              amount: placementPrompt.amount,
              sentDate: placementPrompt.sentDate,
              status: placementPrompt.status,
              client: placementPrompt.invoiceClient,
              detectedRechargedAmount: placementPrompt.detectedRechargedAmount,
              lineItems: placementPrompt.lineItems,
              isCreditNote: Boolean(placementPrompt.isCreditNote),
              invoiceType: placementPrompt.invoiceType || "",
              allocatedInvoiceNumbers: placementPrompt.allocatedInvoiceNumbers || [],
              hasCashRefund: Boolean(placementPrompt.hasCashRefund),
              remainingCredit: Number(placementPrompt.remainingCredit || 0) || 0,
            }}
            targetRowNum={placementPrompt.rowNum}
            targetSlotNum={placementPrompt.slotNum}
            slot={placementPrompt.slot}
            slotLabel={placementPrompt.slotLabel}
            isRetainer={placementPrompt.isRetainer}
            createNewRow={placementPrompt.createNewRow}
            isAdmin={isAdmin}
            allowJobNameEdit={false}
          />
        )}
        {placementPrompt && placementPrompt.type !== "invoice" && (
          <div
            style={{ ...styles.modalOverlay, zIndex: 1200 }}
            onClick={(e) => {
              if (e.target === e.currentTarget && !isSavingPlacement) {
                setPlacementPrompt(null);
              }
            }}
          >
            <div style={{ ...styles.modalCard, maxWidth: "520px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "12px" }}>
                <span style={{ fontSize: "24px" }}>
                  {placementPrompt.type === "invoice" ? "📄" : placementPrompt.type === "expense_contractor" ? "👷" : "📦"}
                </span>
                <div>
                  <h3 style={{ ...styles.modalTitle, margin: 0 }}>Confirm placement</h3>
                  <p style={{ ...styles.modalSubtitle, margin: 0 }}>
                    {placementPrompt.type === "invoice"
                      ? "Please confirm that you want to place this invoice on the job."
                      : placementPrompt.type === "expense_job"
                        ? "Please confirm that you want to place this expense on the job."
                        : "Please confirm where this expense will be placed."}
                  </p>
                </div>
              </div>

              {/* Placement details card */}
              <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "14px", marginBottom: "16px" }}>
                {placementPrompt.type === "invoice" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "8px", fontSize: "13px" }}>
                    <div>
                      <span style={{ color: "#64748b" }}>Target job: </span>
                      <strong style={{ color: "#0f172a" }}>{placementPrompt.jobName}</strong>
                      {placementPrompt.jobClient && <span style={{ color: "#64748b" }}> ({placementPrompt.jobClient})</span>}
                    </div>
                    {placementPrompt.clientDiffers && (
                      <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", padding: "8px 10px", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "6px", fontSize: "12px", color: "#1e40af", cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          checked={Boolean(placementPrompt.updateClientName)}
                          onChange={(e) => setPlacementPrompt(prev => prev ? { ...prev, updateClientName: e.target.checked } : prev)}
                          style={{ marginTop: "2px", cursor: "pointer" }}
                        />
                        {placementPrompt.existingJobClient ? (
                          <span>
                            Update job client name from <strong>&ldquo;{placementPrompt.existingJobClient}&rdquo;</strong> to <strong>&ldquo;{placementPrompt.invoiceClient}&rdquo;</strong>
                          </span>
                        ) : (
                          <span>
                            Set job client name to <strong>&ldquo;{placementPrompt.invoiceClient}&rdquo;</strong>
                          </span>
                        )}
                      </label>
                    )}
                    {/* Retainer target month when a specific month is available */}
                    {placementPrompt.isRetainer && placementPrompt.slotLabel && !isPlaceholderInvoice(placementPrompt.slotLabel) && !placementPrompt.slotLabel.toLowerCase().includes("invoice") && !placementPrompt.slotLabel.toLowerCase().includes("entry") && !placementPrompt.slotLabel.toLowerCase().includes("placeholder") && (
                      <div>
                        <span style={{ color: "#64748b" }}>Target month: </span>
                        <span style={{ display: "inline-block", background: "#f0fdf4", border: "1px solid #86efac", padding: "2px 8px", borderRadius: "4px", fontWeight: "600", color: "#166534" }}>
                          {placementPrompt.slotLabel}
                        </span>
                      </div>
                    )}
                    {/* Notice only if replacing an existing real invoice (never for placeholders) */}
                    {placementPrompt.slot && (placementPrompt.slot.ref || (placementPrompt.slot.amount && parseFloat(placementPrompt.slot.amount) > 0)) && !isPlaceholderInvoice(placementPrompt.slot.ref, placementPrompt.slot.status) && (
                      <div style={{ padding: "6px 10px", background: "#fffbeb", border: "1px solid #fef3c7", borderRadius: "6px", fontSize: "12px", color: "#92400e" }}>
                        <strong>Notice:</strong> This entry currently has invoice #{placementPrompt.slot.ref || "(no number)"} (£{parseFloat(placementPrompt.slot.amount || 0).toLocaleString()}). Confirming will update this entry with the incoming invoice details.
                      </div>
                    )}
                    <div style={{ height: "1px", background: "#e2e8f0", margin: "4px 0" }} />
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
                      <div>
                        <span style={{ color: "#64748b", fontSize: "12px" }}>Invoice #:</span>
                        <div style={{ fontWeight: "600", color: "#0f172a" }}>#{placementPrompt.invoiceNo || "N/A"}</div>
                      </div>
                      <div>
                        <span style={{ color: "#64748b", fontSize: "12px" }}>Amount:</span>
                        <div style={{ fontWeight: "700", color: "#16a34a" }}>£{parseFloat(placementPrompt.amount || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
                      </div>
                      <div>
                        <span style={{ color: "#64748b", fontSize: "12px" }}>Sent date:</span>
                        <div style={{ fontWeight: "500", color: "#334155" }}>{placementPrompt.sentDate || "Not recorded"}</div>
                      </div>
                      <div>
                        <span style={{ color: "#64748b", fontSize: "12px" }}>Status:</span>
                        <div style={{ fontWeight: "500", color: "#334155" }}>{placementPrompt.status || "Sent"}</div>
                      </div>
                    </div>
                  </div>
                )}

                {placementPrompt.type === "expense_job" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "8px", fontSize: "13px" }}>
                    <div>
                      <span style={{ color: "#64748b" }}>Target job: </span>
                      <strong style={{ color: "#0f172a" }}>{placementPrompt.jobName}</strong>
                      {placementPrompt.jobClient && <span style={{ color: "#64748b" }}> ({placementPrompt.jobClient})</span>}
                    </div>
                    {placementPrompt.isRetainer && placementPrompt.slotLabel && !isPlaceholderExpense(placementPrompt.slotLabel) && !placementPrompt.slotLabel.toLowerCase().includes("cost") && !placementPrompt.slotLabel.toLowerCase().includes("entry") && !placementPrompt.slotLabel.toLowerCase().includes("placeholder") && (
                      <div>
                        <span style={{ color: "#64748b" }}>Target month: </span>
                        <span style={{ display: "inline-block", background: "#fffbeb", border: "1px solid #fcd34d", padding: "2px 8px", borderRadius: "4px", fontWeight: "600", color: "#92400e" }}>
                          {placementPrompt.slotLabel}
                        </span>
                      </div>
                    )}
                    {/* Notice only if replacing an existing real expense (never for placeholders) */}
                    {placementPrompt.slot && (placementPrompt.slot.description || (placementPrompt.slot.amount && parseFloat(placementPrompt.slot.amount) > 0)) && !isPlaceholderExpense(placementPrompt.slot?.transactionId || placementPrompt.slot?.appId, placementPrompt.slot?.description, placementPrompt.slot?.status) && (
                      <div style={{ padding: "6px 10px", background: "#fffbeb", border: "1px solid #fef3c7", borderRadius: "6px", fontSize: "12px", color: "#92400e" }}>
                        <strong>Notice:</strong> This entry currently has {placementPrompt.slot.description || "an expense"} (£{parseFloat(placementPrompt.slot.amount || 0).toLocaleString()}). Confirming will update this entry with the incoming expense.
                      </div>
                    )}
                    <div style={{ height: "1px", background: "#e2e8f0", margin: "4px 0" }} />
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
                      <div style={{ gridColumn: "span 2" }}>
                        <span style={{ color: "#64748b", fontSize: "12px" }}>Description:</span>
                        <div style={{ fontWeight: "600", color: "#0f172a" }}>{placementPrompt.description || "N/A"}</div>
                      </div>
                      <div>
                        <span style={{ color: "#64748b", fontSize: "12px" }}>Amount:</span>
                        <div style={{ fontWeight: "700", color: "#dc2626" }}>£{parseFloat(placementPrompt.amount || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
                      </div>
                      <div>
                        <span style={{ color: "#64748b", fontSize: "12px" }}>Date:</span>
                        <div style={{ fontWeight: "500", color: "#334155" }}>{placementPrompt.date || "Not recorded"}</div>
                      </div>
                      <div>
                        <span style={{ color: "#64748b", fontSize: "12px" }}>VAT:</span>
                        <div style={{ fontWeight: "500", color: "#334155" }}>{placementPrompt.vat || "No"}</div>
                      </div>
                      <div>
                        <span style={{ color: "#64748b", fontSize: "12px" }}>Status:</span>
                        <div style={{ fontWeight: "500", color: "#334155" }}>{placementPrompt.status || "Received"}</div>
                      </div>
                    </div>
                  </div>
                )}

                {placementPrompt.type === "expense_contractor" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "8px", fontSize: "13px" }}>
                    <div>
                      <span style={{ color: "#64748b" }}>Target contractor: </span>
                      <strong style={{ color: "#0f172a" }}>{placementPrompt.contractorName}</strong>
                    </div>
                    <div>
                      <span style={{ color: "#64748b" }}>Target month: </span>
                      <span style={{ display: "inline-block", background: "#ecfdf5", border: "1px solid #a7f3d0", padding: "2px 8px", borderRadius: "4px", fontWeight: "600", color: "#065f46" }}>
                        {placementPrompt.monthLabel}
                      </span>
                    </div>
                    <div style={{ height: "1px", background: "#e2e8f0", margin: "4px 0" }} />
                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
                      <div style={{ gridColumn: "span 2" }}>
                        <span style={{ color: "#64748b", fontSize: "12px" }}>Description:</span>
                        <div style={{ fontWeight: "600", color: "#0f172a" }}>{placementPrompt.description || "N/A"}</div>
                      </div>
                      <div>
                        <span style={{ color: "#64748b", fontSize: "12px" }}>Amount:</span>
                        <div style={{ fontWeight: "700", color: "#dc2626" }}>£{parseFloat(placementPrompt.amount || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
                      </div>
                      <div>
                        <span style={{ color: "#64748b", fontSize: "12px" }}>Date:</span>
                        <div style={{ fontWeight: "500", color: "#334155" }}>{placementPrompt.date || "Not recorded"}</div>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {acceptError && (
                <div style={{ marginBottom: "12px", padding: "8px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", color: "#dc2626", fontSize: "12px" }}>
                  {isAdmin ? acceptError : sanitizeSpreadsheetTerms(acceptError)}
                </div>
              )}

              {/* Modal action buttons */}
              <div style={styles.modalButtons}>
                <button
                  type="button"
                  className="triage-btn"
                  onClick={() => setPlacementPrompt(null)}
                  disabled={isSavingPlacement}
                  style={styles.buttonSecondary}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="triage-btn"
                  onClick={executeConfirmedPlacement}
                  disabled={isSavingPlacement}
                  style={{
                    ...styles.decisionButton,
                    ...styles.approveButton,
                    background: "#16a34a",
                    borderColor: "#15803d",
                    padding: "8px 16px",
                    opacity: isSavingPlacement ? 0.6 : 1,
                    display: "flex",
                    alignItems: "center",
                    gap: "6px"
                  }}
                >
                  {isSavingPlacement ? (
                    <>
                      <Spinner />
                      <span>Placing...</span>
                    </>
                  ) : (
                    "Confirm and place"
                  )}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Confirm Job Creation Dialog */}
        {confirmJobModal && (
          <div
            style={styles.modalOverlay}
            onClick={(e) => {
              if (e.target === e.currentTarget && !isSavingPlacement) {
                setConfirmJobModal(null);
              }
            }}
          >
            <div style={{ ...styles.modalCard, maxWidth: "520px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "12px" }}>
                <span style={{ fontSize: "24px" }}>➕</span>
                <div>
                  <h3 style={{ ...styles.modalTitle, margin: 0 }}>Confirm job creation</h3>
                  <p style={{ ...styles.modalSubtitle, margin: 0 }}>
                    Create a new job in Pulse based on this CRM deal.
                  </p>
                </div>
              </div>

              {/* Job details summary card */}
              <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "14px", marginBottom: "16px" }}>
                <div style={{ display: "flex", flexDirection: "column", gap: "10px", fontSize: "13px" }}>
                  <div>
                    <span style={{ color: "#64748b", fontSize: "12px" }}>Client:</span>
                    <div style={{ fontWeight: "700", color: "#0f172a", fontSize: "14px" }}>{confirmJobModal.client}</div>
                  </div>
                  <div>
                    <span style={{ color: "#64748b", fontSize: "12px" }}>Job Name:</span>
                    <div style={{ fontWeight: "600", color: "#0f172a" }}>{confirmJobModal.jobName}</div>
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
                    <div>
                      <span style={{ color: "#64748b", fontSize: "12px" }}>Project Code:</span>
                      <div style={{ fontWeight: "500", color: "#334155" }}>{confirmJobModal.projectCode || "Auto-assigned"}</div>
                    </div>
                    <div>
                      <span style={{ color: "#64748b", fontSize: "12px" }}>{isAdmin ? "Job Type / Tab:" : "Job type:"}</span>
                      <div style={{ display: "inline-block", background: "#f1f5f9", padding: "2px 8px", borderRadius: "4px", fontWeight: "600", color: "#334155" }}>
                        {confirmJobModal.projectRetainer} ({confirmJobModal.tabName})
                      </div>
                    </div>
                    <div>
                      <span style={{ color: "#64748b", fontSize: "12px" }}>Revenue:</span>
                      <div style={{ fontWeight: "700", color: "#16a34a" }}>
                        £{parseFloat(confirmJobModal.revenue || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </div>
                    </div>
                    <div>
                      <span style={{ color: "#64748b", fontSize: "12px" }}>Direct Costs:</span>
                      <div style={{ fontWeight: "700", color: "#dc2626" }}>
                        £{parseFloat(confirmJobModal.directCosts || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </div>
                    </div>
                    {confirmJobModal.startDate && (
                      <div>
                        <span style={{ color: "#64748b", fontSize: "12px" }}>Start Date:</span>
                        <div style={{ fontWeight: "500", color: "#334155" }}>{confirmJobModal.startDate}</div>
                      </div>
                    )}
                    {confirmJobModal.endDate && (
                      <div>
                        <span style={{ color: "#64748b", fontSize: "12px" }}>End Date:</span>
                        <div style={{ fontWeight: "500", color: "#334155" }}>{formatJobEndDateDisplay(confirmJobModal.endDate)}</div>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {acceptError && (
                <div style={{ marginBottom: "12px", padding: "8px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", color: "#dc2626", fontSize: "12px" }}>
                  {isAdmin ? acceptError : sanitizeSpreadsheetTerms(acceptError)}
                </div>
              )}

              {/* Modal action buttons */}
              <div style={styles.modalButtons}>
                <button
                  type="button"
                  className="triage-btn"
                  onClick={() => setConfirmJobModal(null)}
                  disabled={isSavingPlacement}
                  style={styles.buttonSecondary}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="triage-btn"
                  onClick={executeConfirmedJobCreation}
                  disabled={isSavingPlacement}
                  style={{
                    ...styles.decisionButton,
                    ...styles.approveButton,
                    background: "#7c3aed",
                    borderColor: "#6d28d9",
                    padding: "8px 16px",
                    opacity: isSavingPlacement ? 0.6 : 1,
                    display: "flex",
                    alignItems: "center",
                    gap: "6px"
                  }}
                >
                  {isSavingPlacement ? (
                    <>
                      <Spinner />
                      <span>Creating Job...</span>
                    </>
                  ) : (
                    "✓ Confirm & Create Job"
                  )}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Job Detail Modal for "View Job" */}
        {viewingJobTarget && (
          <JobDetailModal
            isOpen={!!viewingJobTarget}
            target={viewingJobTarget}
            onClose={(saved) => {
              const target = viewingJobTarget;
              setViewingJobTarget(null);
              if (saved === true) {
                const cacheKey = target?.clientId || target?.client?.clientId || targetClientId || target?.clientName || targetClientName;
                if (cacheKey) invalidateCachedClientData?.(cacheKey);
              }
            }}
            isAdmin={isAdmin}
          />
        )}

        {/* Outgoings Detail Modal for "View Expense" */}
        {viewingOutgoingsTarget && (
          <OutgoingsDetailModal
            isOpen={Boolean(viewingOutgoingsTarget)}
            target={viewingOutgoingsTarget}
            onClose={(saved) => {
              const target = viewingOutgoingsTarget;
              setViewingOutgoingsTarget(null);
              if (saved === true) {
                const cacheKey = target?.clientId || target?.client?.clientId || targetClientId || target?.clientName || targetClientName;
                if (cacheKey) invalidateCachedClientData?.(cacheKey);
              }
            }}
            onDeleted={(deletedTarget) => {
              const targetAlert = deletedTarget?.sourceAlert || alert;
              if (targetAlert) {
                handleResolveAlertAfterPlacement(targetAlert, "Deleted expense from Outgoings");
              }
            }}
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
      </div>
    </div>
  );
}