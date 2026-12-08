import React, { useEffect, useState } from "react";
import Spinner from "./Spinner";
import DateInput from "./DateInput";
import Skeleton, { PmaTasksSkeleton } from "./Skeleton";
import TruncatedCode from "./TruncatedCode";
import { useTasks } from "../contexts/TaskContext";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { filterAnalysisResultsForAlert, getNoActionAnalysisBanner, stripRowInfo, sanitizeSpreadsheetTerms } from "../utils/helpers";

const sanitizeTaskTextForUser = (text, isAdmin) => {
  if (isAdmin) return text;
  return sanitizeSpreadsheetTerms(stripRowInfo(String(text ?? "")));
};

function formatTaskNoteDate(note, includeTime = false) {
  const rawTs = note?.timestamp || note?.date || note?.createdAt;
  if (!rawTs) return "-";
  const d = new Date(rawTs);
  if (Number.isNaN(d.getTime())) return "-";
  return includeTime ? d.toLocaleString("en-GB") : d.toLocaleDateString("en-GB");
}
import { useTriage } from "../contexts/TriageContext";

export default function TasksView({
  styles,
  allClientsMap,
  automationCommanderSheetId,
  isAccepting,
  setIsAccepting,
  refreshTriage,
  isAdmin: propIsAdmin,
  user: propUser,
  managedClient,
  onClearManagedClient
}) {
  const auth = useAuth?.() || {};
  const { invalidateCachedClientData } = useAppGlobals?.() || {};
  const currentUser = propUser || auth.user;
  const isAdmin = propIsAdmin !== undefined
    ? propIsAdmin
    : !!(currentUser?.isAdmin || currentUser?.role === "Admin");

  const clientHasManager = (clientName) => {
    if (!allClientsMap || !clientName) return false;
    if (allClientsMap[clientName]) return !!allClientsMap[clientName].hasClientManager;
    const match = Object.values(allClientsMap).find(c => c.clientName && c.clientName.toLowerCase() === clientName.toLowerCase());
    return !!match?.hasClientManager;
  };

  const {
    tasks, setTasks, tasksLoading, tasksFilter, setTasksFilter,
    selectedTask, setSelectedTask, taskDetailOptions, setTaskDetailOptions,
    taskDetailAnalyzing, setTaskDetailAnalyzing, taskNoteInput, setTaskNoteInput,
    taskNoteSubmitting, setTaskNoteSubmitting,
    taskSnoozeDate, setTaskSnoozeDate, taskSnoozeTime, setTaskSnoozeTime,
    taskSnoozeSubmitting, setTaskSnoozeSubmitting, taskActionError, setTaskActionError,
    navTaskCount, snoozedTaskCount,
    otherActiveTaskCount, otherSnoozedTaskCount, resolvedTaskCount,
    tasksLoadedAt, loadTasks, refreshTaskCount
  } = useTasks();

  const triage = useTriage?.() || {};
  const {
    sessionId: triageSessionId,
    setProactiveAlerts,
    setProactiveCountsByClient,
    setClientsWithFlags,
    setClientAlerts,
    setClientNoActionAlerts,
    setProcessedAlerts,
    setResolvedNoActionFlags,
    selectedClient: triageSelectedClient,
  } = triage;

  const [isBulkMode, setIsBulkMode] = useState(false);
  const [selectedTaskHashes, setSelectedTaskHashes] = useState(new Set());
  const [bulkActionLoading, setBulkActionLoading] = useState(false);
  const [bulkActionType, setBulkActionType] = useState(null); // "resolve" | "snooze" | "unsnooze"
  const [showBulkSnoozeModal, setShowBulkSnoozeModal] = useState(false);
  const [bulkSnoozeDate, setBulkSnoozeDate] = useState("");
  const [bulkSnoozeTime, setBulkSnoozeTime] = useState("07:00");
  const [acceptingOptionIdx, setAcceptingOptionIdx] = useState(null);
  const [acceptingTaskHash, setAcceptingTaskHash] = useState(null);
  const [taskRevenueMatchModal, setTaskRevenueMatchModal] = useState(null);
  const [resolvingTaskHash, setResolvingTaskHash] = useState(null);
  const [revertingTaskHash, setRevertingTaskHash] = useState(null);
  const [unsnoozingTaskHash, setUnsnoozingTaskHash] = useState(null);
  const [snoozingTaskHash, setSnoozingTaskHash] = useState(null);

  const selectedHash = selectedTask?.fingerprintHash || null;
  const isResolvingSelectedTask = Boolean(selectedHash && resolvingTaskHash === selectedHash);
  const isRevertingSelectedTask = Boolean(selectedHash && revertingTaskHash === selectedHash);
  const isUnsnoozingSelectedTask = Boolean(selectedHash && unsnoozingTaskHash === selectedHash);
  const isSnoozingSelectedTask = Boolean(selectedHash && snoozingTaskHash === selectedHash);
  const isAcceptingSelectedTask = Boolean(selectedHash && acceptingTaskHash === selectedHash && isAccepting);

  useEffect(() => {
    setSelectedTaskHashes(new Set());
  }, [tasksFilter]);

  useEffect(() => {
    setTaskRevenueMatchModal(null);
  }, [selectedHash]);

  useEffect(() => {
    if (!taskRevenueMatchModal || isAcceptingSelectedTask) return;
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        setTaskRevenueMatchModal(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [taskRevenueMatchModal, isAcceptingSelectedTask]);

  useEffect(() => {
    if (!isAdmin && (tasksFilter === "other_active" || tasksFilter === "other_snoozed")) {
      setTasksFilter("active");
      loadTasks("active", true);
    }
  }, [isAdmin, tasksFilter, setTasksFilter, loadTasks]);

  useEffect(() => {
    if (!tasksLoading && Date.now() - tasksLoadedAt > 5 * 60 * 1000) {
      loadTasks(tasksFilter, true);
    }
    const interval = setInterval(() => {
      if (!tasksLoading) loadTasks(tasksFilter, true);
    }, 5 * 60 * 1000);
    return () => clearInterval(interval);
  }, [tasksFilter, tasksLoadedAt, tasksLoading, loadTasks]);

  const formatAlertType = (type) => {
    const map = {
      invoiceDashboardDiscr: "Invoice discrepancy", invoice: "Invoice",
      contractorsDashboardDiscr: "Contractors discrepancy",
      passThroughDashboardDiscr: "Pass-through discrepancy",
      expenseDashboardDiscr: "Contractors discrepancy", expense: "Expense",
      crmPipeDashDiscr: "CRM pipeline", crmConfDashDiscr: "CRM confirmed",
      crmPipeAppDiscr: "CRM pipeline (app)", crmConfAppDiscr: "CRM confirmed (app)",
      retainerInvoicesCreated: "Retainer invoices", retainerInvoicesDeleted: "Retainer deleted",
      proactive: "Proactive alert",
    };
    return map[type] || type || "Alert";
  };

  const openTask = async (task) => {
    setSelectedTask(task);
    setTaskDetailOptions([]);
    setTaskActionError("");
    setTaskNoteInput("");
    setTaskSnoozeDate("");
    setTaskSnoozeTime("07:00");

    if (task.cachedOptionsJSON) {
      try {
        const opts = JSON.parse(task.cachedOptionsJSON);
        if (Array.isArray(opts) && opts.length > 0 && opts[0].title) {
          setTaskDetailOptions(opts);
          return;
        }
      } catch (e) { }
    }

    if (task.alertDataJSON) {
      try {
        const alertObj = JSON.parse(task.alertDataJSON);
        setTaskDetailAnalyzing(true);
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "analyze_alert", alert: alertObj, automationCommanderSheetId }),
        });
        const data = await res.json();
        if (data.success && data.options) setTaskDetailOptions(data.options);
      } catch (e) {
        console.error("Failed to re-analyze task alert:", e);
      } finally {
        setTaskDetailAnalyzing(false);
      }
    }
  };

  const submitTaskNote = async () => {
    if (!selectedTask || !taskNoteInput.trim()) return;
    try {
      setTaskNoteSubmitting(true);
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "add_task_note",
          fingerprintHash: selectedTask.fingerprintHash,
          noteText: taskNoteInput.trim(),
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (data.success) {
        const newNote = { text: taskNoteInput.trim(), timestamp: new Date().toISOString() };
        setSelectedTask(prev => ({ ...prev, furtherNotes: [...(prev.furtherNotes || []), newNote] }));
        setTasks(prev => prev.map(t => t.fingerprintHash === selectedTask.fingerprintHash
          ? { ...t, furtherNotes: [...(t.furtherNotes || []), newNote] } : t));
        setTaskNoteInput("");
      } else setTaskActionError(data.error || "Failed to add note");
    } catch (e) { setTaskActionError(e.message); }
    finally { setTaskNoteSubmitting(false); }
  };

  const submitSnoozeTask = async () => {
    if (!selectedTask || !taskSnoozeDate) return;
    const targetHash = selectedTask.fingerprintHash;
    const localDt = new Date(`${taskSnoozeDate}T${taskSnoozeTime}:00`);
    const snoozedUntil = localDt.toISOString();
    try {
      setSnoozingTaskHash(targetHash);
      setTaskSnoozeSubmitting(true);
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "snooze_task",
          fingerprintHash: targetHash,
          snoozedUntil,
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setSelectedTask(prev => (prev?.fingerprintHash === targetHash ? null : prev));
        setSnoozingTaskHash(prev => (prev === targetHash ? null : prev));
        setTaskSnoozeSubmitting(false);
        void loadTasks(tasksFilter, true);
        refreshTaskCount?.(true);
      } else setTaskActionError(data.error || "Failed to snooze task");
    } catch (e) { setTaskActionError(e.message); }
    finally {
      setSnoozingTaskHash(prev => (prev === targetHash ? null : prev));
      setTaskSnoozeSubmitting(false);
    }
  };

  const resolveTask = async (fingerprintHash) => {
    try {
      setResolvingTaskHash(fingerprintHash);
      setTaskActionError("");
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "resolve_task", fingerprintHash, automationCommanderSheetId }),
      });
      const data = await res.json();
      if (data.success) {
        setSelectedTask(prev => (prev?.fingerprintHash === fingerprintHash ? null : prev));
        if (tasksFilter !== "resolved") {
          setTasks(prev => prev.filter(t => t.fingerprintHash !== fingerprintHash));
        }
        setResolvingTaskHash(prev => (prev === fingerprintHash ? null : prev));
        void loadTasks(tasksFilter, true);
        refreshTaskCount?.(true);
      } else setTaskActionError(data.error || "Failed to resolve task");
    } catch (e) { setTaskActionError(e.message); }
    finally { setResolvingTaskHash(prev => (prev === fingerprintHash ? null : prev)); }
  };

  const handleRevertTaskToAlert = async (fingerprintHash) => {
    try {
      setRevertingTaskHash(fingerprintHash);
      setTaskActionError("");
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "revert_task_to_alert",
          fingerprintHash,
          automationCommanderSheetId,
          sessionId: triageSessionId || undefined
        }),
      });
      const data = await res.json();
      if (data.success) {
        setSelectedTask(prev => (prev?.fingerprintHash === fingerprintHash ? null : prev));
        if (tasksFilter !== "resolved") {
          setTasks(prev => prev.filter(t => t.fingerprintHash !== fingerprintHash));
        }

        const restoredAlert = data.alert;
        const category = data.category || (restoredAlert?.isProactive ? "proactive" : (restoredAlert?.isNoAction ? "informational" : "discrepancy"));
        const clientName = data.clientName || restoredAlert?.clientName;

        const matchesClient = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();

        if (restoredAlert) {
          if (category === "proactive" || restoredAlert.isProactive) {
            setProactiveAlerts?.(prev => {
              const prevArr = Array.isArray(prev) ? prev : [];
              const exists = prevArr.some(a => (a.fingerprintHash && a.fingerprintHash === fingerprintHash) || (restoredAlert.alertKey && a.alertKey === restoredAlert.alertKey));
              if (exists) return prevArr;
              const updated = [restoredAlert, ...prevArr];
              const counts = {};
              updated.forEach(a => {
                const cName = a.clientName || a.metadata?.endClientName || a.metadata?.clientName;
                if (cName) counts[cName] = (counts[cName] || 0) + 1;
              });
              setProactiveCountsByClient?.(counts);
              try {
                localStorage.setItem("pulse_cached_proactive_alerts", JSON.stringify(updated));
              } catch {}
              return updated;
            });
          } else if (category === "informational" || restoredAlert.isNoAction) {
            const na = restoredAlert;
            const infoKey = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
            setResolvedNoActionFlags?.(prev => {
              const next = new Set(prev);
              next.delete(infoKey);
              if (na.fingerprintHash) next.delete(na.fingerprintHash);
              if (na.id) next.delete(na.id);
              if (na.flagDetail) next.delete(`${na.flagType}-${na.flagDetail}`);
              next.delete(na.flagType);
              return next;
            });
            if (triageSelectedClient && matchesClient(triageSelectedClient.clientName, clientName)) {
              setClientNoActionAlerts?.(prev => {
                const prevArr = Array.isArray(prev) ? prev : [];
                if (prevArr.some(a => (a.fingerprintHash && a.fingerprintHash === fingerprintHash) || (a.id && a.id === na.id))) return prevArr;
                return [restoredAlert, ...prevArr];
              });
            }
          } else {
            // Actionable discrepancy
            setProcessedAlerts?.(prev => {
              const next = new Set(prev);
              next.delete(fingerprintHash);
              if (restoredAlert.sheetName && restoredAlert.rowNumber != null) {
                next.delete(`${restoredAlert.sheetName}-${restoredAlert.rowNumber}`);
                next.delete(`${restoredAlert.flagType || restoredAlert.type}-${restoredAlert.sheetName}-${restoredAlert.rowNumber}`);
              }
              return next;
            });
            if (triageSelectedClient && matchesClient(triageSelectedClient.clientName, clientName)) {
              setClientAlerts?.(prev => {
                const prevArr = Array.isArray(prev) ? prev : [];
                if (prevArr.some(a => (a.fingerprintHash && a.fingerprintHash === fingerprintHash) || (a.sheetName && a.rowNumber && a.sheetName === restoredAlert.sheetName && String(a.rowNumber) === String(restoredAlert.rowNumber)))) return prevArr;
                return [restoredAlert, ...prevArr];
              });
            }
          }

          // Update clientsWithFlags if discrepancy or informational
          if (category !== "proactive" && !restoredAlert.isProactive) {
            let ft = restoredAlert.flagType || restoredAlert.alertType || restoredAlert.type || "";
            if (ft === "invoice") ft = "invoiceDashboardDiscr";
            if (ft === "expense" || ft === "expenseDashboardDiscr") {
              ft = restoredAlert.expenseCategoryType === "passthrough" ? "passThroughDashboardDiscr" : "contractorsDashboardDiscr";
            }
            if (ft === "crm") ft = "crmPipeAppDiscr";

            setClientsWithFlags?.(prev => {
              const prevArr = Array.isArray(prev) ? prev : [];
              const exists = prevArr.some(c => matchesClient(c.clientName, clientName));
              if (exists) {
                return prevArr.map(c => {
                  if (!matchesClient(c.clientName, clientName)) return c;
                  const updatedCounts = { ...(c.alertCounts || {}) };
                  const updatedFlags = { ...(c.flags || {}) };
                  if (ft) {
                    updatedCounts[ft] = (updatedCounts[ft] || 0) + 1;
                    updatedFlags[ft] = true;
                  }
                  return { ...c, alertCounts: updatedCounts, flags: updatedFlags };
                });
              } else if (clientName) {
                return [...prevArr, {
                  clientName,
                  flags: ft ? { [ft]: true } : {},
                  alertCounts: ft ? { [ft]: 1 } : {},
                  activeExpenseIds: [],
                  activeInvoiceIds: [],
                }];
              }
              return prevArr;
            });
          }
        }

        setRevertingTaskHash(prev => (prev === fingerprintHash ? null : prev));
        void loadTasks(tasksFilter, true);
        refreshTaskCount?.(true);
      } else {
        setTaskActionError(data.error || "Failed to revert task");
      }
    } catch (e) { setTaskActionError(e.message); }
    finally { setRevertingTaskHash(prev => (prev === fingerprintHash ? null : prev)); }
  };

  const handleAnalyzeTask = async (task) => {
    setTaskDetailAnalyzing(true);
    setTaskActionError("");
    try {
      const alertObj = JSON.parse(task.alertDataJSON || "{}");
      const clientInfo = (allClientsMap && (allClientsMap[task.clientName] || Object.values(allClientsMap).find(c => c.clientName?.toLowerCase() === task.clientName?.toLowerCase()))) || {};
      const acId = automationCommanderSheetId || "default";
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "analyze_noaction_flag",
          flagType: task.alertType || alertObj.flagType || alertObj.alertType || alertObj.type,
          clientSheetId: clientInfo.clientSheetId || alertObj.clientSheetId || alertObj.clientId,
          masterSheetId: clientInfo.masterSheetId || alertObj.masterSheetId || alertObj.clientId,
          automationCommanderSheetId: acId,
          clientName: task.clientName || alertObj.clientName,
          targetLine: alertObj.detail || alertObj.summary?.summary || task.alertSummary,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setSelectedTask(prev => ({ ...prev, analysisResult: data }));
      } else {
        setTaskActionError(data.error || "Analysis failed");
      }
    } catch (e) {
      setTaskActionError(e.message);
    } finally {
      setTaskDetailAnalyzing(false);
    }
  };

  const acceptTaskOption = async (option, idx = null, extraOptions = {}) => {
    if (!selectedTask?.alertDataJSON) return;
    const targetHash = selectedTask.fingerprintHash;
    try {
      const alertObj = JSON.parse(selectedTask.alertDataJSON);
      setAcceptingTaskHash(targetHash);
      setAcceptingOptionIdx(idx);
      setIsAccepting(true);
      setTaskActionError("");
      const action = option.matchType === "delete" ? "delete_job" : "accept_option";
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          alert: alertObj,
          option,
          ...(extraOptions?.updateJobRevenue ? { updateJobRevenue: true } : {}),
          ...(extraOptions?.keepJobRevenue ? { keepJobRevenue: true } : {}),
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (!data.success) { setTaskActionError(`Failed: ${data.error || "Unknown error"}`); return; }
      if (option.matchType !== "ignore" && typeof invalidateCachedClientData === "function") {
        const targetName = String(selectedTask?.clientName || alertObj?.clientName || "").trim();
        let mapClient = targetName && allClientsMap ? allClientsMap[targetName] : null;
        if (!mapClient && targetName && allClientsMap) {
          const lowerTarget = targetName.toLowerCase();
          mapClient =
            Object.values(allClientsMap).find(
              (c) => String(c?.clientName || "").trim().toLowerCase() === lowerTarget
            ) || null;
        }
        const candidateSheetIds = new Set(
          [
            alertObj?.clientSheetId,
            alertObj?.clientId,
            mapClient?.clientSheetId,
            managedClient?.clientSheetId,
          ]
            .map((s) => String(s || "").trim())
            .filter(Boolean)
        );
        for (const sid of candidateSheetIds) {
          invalidateCachedClientData(sid);
        }
      }
      await resolveTask(targetHash);
    } catch (e) { setTaskActionError(e.message); }
    finally {
      setAcceptingTaskHash(prev => (prev === targetHash ? null : prev));
      setIsAccepting(false);
      setAcceptingOptionIdx(null);
    }
  };

  const toggleSelectAll = () => {
    if (selectedTaskHashes.size === tasks.length) {
      setSelectedTaskHashes(new Set());
    } else {
      setSelectedTaskHashes(new Set(tasks.map(t => t.fingerprintHash)));
    }
  };

  const toggleSelectTask = (hash) => {
    setSelectedTaskHashes(prev => {
      const next = new Set(prev);
      if (next.has(hash)) next.delete(hash);
      else next.add(hash);
      return next;
    });
  };

  const setSnoozePreset = (daysFromNow, setToMonday = false) => {
    const d = new Date();
    if (setToMonday) {
      const day = d.getDay();
      const diff = ((8 - day) % 7) || 7;
      d.setDate(d.getDate() + diff);
    } else {
      d.setDate(d.getDate() + daysFromNow);
    }
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    setBulkSnoozeDate(`${yyyy}-${mm}-${dd}`);
    setBulkSnoozeTime("07:00");
  };

  const openBulkSnoozeModal = () => {
    if (selectedTaskHashes.size === 0) return;
    if (!bulkSnoozeDate) {
      setSnoozePreset(1);
    }
    setShowBulkSnoozeModal(true);
  };

  const handleBulkResolve = async () => {
    if (selectedTaskHashes.size === 0) return;
    const count = selectedTaskHashes.size;
    if (!confirm(`Are you sure you want to mark ${count} task${count > 1 ? "s" : ""} as complete?`)) return;
    try {
      setBulkActionType("resolve");
      setBulkActionLoading(true);
      setTaskActionError("");
      const hashes = Array.from(selectedTaskHashes);
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "resolve_task",
          fingerprintHashes: hashes,
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (data.success) {
        const removedSet = new Set(hashes);
        setSelectedTaskHashes(new Set());
        if (tasksFilter !== "resolved") {
          setTasks(prev => prev.filter(t => !removedSet.has(t.fingerprintHash)));
        }
        await loadTasks(tasksFilter, true);
        refreshTaskCount?.(true);
      } else {
        setTaskActionError(data.error || "Failed to resolve tasks");
      }
    } catch (e) {
      setTaskActionError(e.message);
    } finally {
      setBulkActionLoading(false);
      setBulkActionType(null);
    }
  };

  const handleBulkSnooze = async () => {
    if (selectedTaskHashes.size === 0 || !bulkSnoozeDate) return;
    const localDt = new Date(`${bulkSnoozeDate}T${bulkSnoozeTime || "07:00"}:00`);
    const snoozedUntil = localDt.toISOString();
    try {
      setBulkActionType("snooze");
      setBulkActionLoading(true);
      setTaskActionError("");
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "snooze_task",
          fingerprintHashes: Array.from(selectedTaskHashes),
          snoozedUntil,
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setShowBulkSnoozeModal(false);
        setSelectedTaskHashes(new Set());
        await loadTasks(tasksFilter, true);
        refreshTaskCount?.(true);
      } else {
        setTaskActionError(data.error || "Failed to snooze tasks");
      }
    } catch (e) {
      setTaskActionError(e.message);
    } finally {
      setBulkActionLoading(false);
      setBulkActionType(null);
    }
  };

  const handleBulkUnsnooze = async () => {
    if (selectedTaskHashes.size === 0) return;
    try {
      setBulkActionType("unsnooze");
      setBulkActionLoading(true);
      setTaskActionError("");
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "snooze_task",
          fingerprintHashes: Array.from(selectedTaskHashes),
          unsnooze: true,
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setSelectedTaskHashes(new Set());
        await loadTasks(tasksFilter, true);
        refreshTaskCount?.(true);
      } else {
        setTaskActionError(data.error || "Failed to unsnooze tasks");
      }
    } catch (e) {
      setTaskActionError(e.message);
    } finally {
      setBulkActionLoading(false);
      setBulkActionType(null);
    }
  };

  if (!selectedTask) {
    const filterTabs = isAdmin
      ? [
        { key: "active", label: "My active", count: navTaskCount },
        { key: "snoozed", label: "My snoozed", count: snoozedTaskCount },
        { key: "other_active", label: "Other active", count: otherActiveTaskCount },
        { key: "other_snoozed", label: "Other snoozed", count: otherSnoozedTaskCount },
        { key: "resolved", label: "Completed" },
      ]
      : [
        { key: "active", label: "Active", count: navTaskCount },
        { key: "snoozed", label: "Snoozed", count: snoozedTaskCount },
        { key: "resolved", label: "Completed" },
      ];

    const isSnoozedTab = tasksFilter === "snoozed" || tasksFilter === "other_snoozed";
    const isResolvedTab = tasksFilter === "resolved";

    return (
      <div className="pma-page-container" style={styles.container}>
        <div style={styles.header}>
          <h1 style={styles.title}>Tasks</h1>
          <p style={styles.subtitle}>Alerts that have been deferred for follow-up</p>
        </div>

        {taskActionError && <div style={styles.errorBanner}>{taskActionError}</div>}

        <div style={{ display: "flex", gap: "0", borderBottom: "1px solid #e2e8f0", marginBottom: "20px", flexWrap: "wrap", alignItems: "center" }}>
          {filterTabs.map(tab => (
            <a
              key={tab.key}
              href={`/pma?nav=tasks&filter=${encodeURIComponent(tab.key)}${managedClient?.clientName ? `&client=${encodeURIComponent(managedClient.clientName)}` : ""}`}
              className="triage-btn pulse-nav-item"
              onClick={(e) => {
                if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
                  e.preventDefault();
                  setTasksFilter(tab.key);
                  loadTasks(tab.key);
                }
              }}
              style={{
                background: "none", border: "none", cursor: "pointer", padding: "10px 18px",
                fontSize: "14px", fontWeight: tasksFilter === tab.key ? "600" : "500",
                color: tasksFilter === tab.key ? "#0047AB" : "#64748b",
                borderBottom: tasksFilter === tab.key ? "2px solid #0047AB" : "2px solid transparent",
                borderRadius: "0", display: "flex", alignItems: "center", gap: "6px",
                textDecoration: "none", boxSizing: "border-box"
              }}
            >
              {tab.label}
              {tab.key !== "resolved" && tab.count > 0 && (
                <span style={{
                  display: "inline-flex", alignItems: "center", justifyContent: "center",
                  background: tab.key.startsWith("other") ? "#64748b" : "#e53e3e",
                  color: "#fff", borderRadius: "10px",
                  fontSize: "10px", fontWeight: "700", minWidth: "17px", height: "17px",
                  padding: "0 5px", lineHeight: "1",
                }}>{tab.count > 99 ? "99+" : tab.count}</span>
              )}
            </a>
          ))}
          <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: "8px", paddingBottom: "4px" }}>
            <button className="triage-btn"
              onClick={() => {
                setIsBulkMode(!isBulkMode);
                setSelectedTaskHashes(new Set());
              }}
              style={{
                ...styles.buttonSecondary,
                fontSize: "12px",
                padding: "6px 14px",
                alignSelf: "center",
                background: isBulkMode ? "#4f46e5" : "#fff",
                color: isBulkMode ? "#fff" : "#4f46e5",
                borderColor: "#4f46e5",
                fontWeight: "600",
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
              }}>
              <span>{isBulkMode ? "✕ Exit bulk mode" : "☑ Bulk actions"}</span>
            </button>
            <button className="triage-btn" disabled={tasksLoading} onClick={() => loadTasks(tasksFilter, true)}
              style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "6px 14px", alignSelf: "center", display: "inline-flex", alignItems: "center", gap: "6px", opacity: tasksLoading ? 0.7 : 1 }}>
              {tasksLoading ? <><Spinner size={12} /> Refreshing...</> : "↻ Refresh"}
            </button>
          </div>
        </div>

        {/* Bulk Action Toolbar */}
        {isBulkMode && (
          <div style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            background: "#f8fafc",
            border: "1px solid #cbd5e1",
            borderRadius: "8px",
            padding: "10px 16px",
            marginBottom: "16px",
            flexWrap: "wrap",
            gap: "10px",
          }}>
            <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", cursor: "pointer", fontSize: "13px", fontWeight: "600", color: "#334155" }}>
                <input
                  type="checkbox"
                  checked={tasks.length > 0 && selectedTaskHashes.size === tasks.length}
                  onChange={toggleSelectAll}
                  style={{ width: "16px", height: "16px", cursor: "pointer", accentColor: "#4f46e5" }}
                />
                <span>{selectedTaskHashes.size === tasks.length && tasks.length > 0 ? "Deselect all" : "Select all"}</span>
              </label>
              <span style={{ fontSize: "13px", color: "#64748b" }}>
                ({selectedTaskHashes.size} of {tasks.length} selected)
              </span>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              {!isResolvedTab && (
                <button
                  className="triage-btn"
                  disabled={selectedTaskHashes.size === 0 || bulkActionLoading}
                  onClick={handleBulkResolve}
                  style={{
                    ...styles.buttonSecondary,
                    fontSize: "12px",
                    padding: "6px 14px",
                    background: selectedTaskHashes.size > 0 ? "#16a34a" : "#f1f5f9",
                    color: selectedTaskHashes.size > 0 ? "#fff" : "#94a3b8",
                    borderColor: selectedTaskHashes.size > 0 ? "#15803d" : "#e2e8f0",
                    cursor: selectedTaskHashes.size > 0 ? "pointer" : "not-allowed",
                    fontWeight: "600",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}>
                  {bulkActionLoading && bulkActionType === "resolve" ? <><Spinner size={12} color="#fff" /> Completing...</> : `✓ Mark complete (${selectedTaskHashes.size})`}
                </button>
              )}

              {!isResolvedTab && (
                <button
                  className="triage-btn"
                  disabled={selectedTaskHashes.size === 0 || bulkActionLoading}
                  onClick={openBulkSnoozeModal}
                  style={{
                    ...styles.buttonSecondary,
                    fontSize: "12px",
                    padding: "6px 14px",
                    background: selectedTaskHashes.size > 0 ? "#d97706" : "#f1f5f9",
                    color: selectedTaskHashes.size > 0 ? "#fff" : "#94a3b8",
                    borderColor: selectedTaskHashes.size > 0 ? "#b45309" : "#e2e8f0",
                    cursor: selectedTaskHashes.size > 0 ? "pointer" : "not-allowed",
                    fontWeight: "600",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}>
                  <span>⏰ Snooze ({selectedTaskHashes.size})</span>
                </button>
              )}

              {isSnoozedTab && (
                <button
                  className="triage-btn"
                  disabled={selectedTaskHashes.size === 0 || bulkActionLoading}
                  onClick={handleBulkUnsnooze}
                  style={{
                    ...styles.buttonSecondary,
                    fontSize: "12px",
                    padding: "6px 14px",
                    background: selectedTaskHashes.size > 0 ? "#4338ca" : "#f1f5f9",
                    color: selectedTaskHashes.size > 0 ? "#fff" : "#94a3b8",
                    borderColor: selectedTaskHashes.size > 0 ? "#3730a3" : "#e2e8f0",
                    cursor: selectedTaskHashes.size > 0 ? "pointer" : "not-allowed",
                    fontWeight: "600",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}>
                  {bulkActionLoading && bulkActionType === "unsnooze" ? <><Spinner size={12} color="#fff" /> Unsnoozing...</> : <span>🔔 Unsnooze ({selectedTaskHashes.size})</span>}
                </button>
              )}
            </div>
          </div>
        )}

        {tasksLoading && tasks.length === 0 ? (
          <PmaTasksSkeleton />
        ) : (() => {
          const visibleTasks = managedClient?.clientName
            ? tasks.filter(t => (t.clientName || "").toLowerCase() === managedClient.clientName.toLowerCase())
            : tasks;
          if (visibleTasks.length === 0) {
            return (
              <div style={{ textAlign: "center", padding: "40px", color: "#888", fontSize: "14px" }}>
                {managedClient
                  ? `No ${tasksFilter} tasks for ${managedClient.clientName}`
                  : tasksFilter === "active"
                    ? (isAdmin ? "No active tasks created by you" : "No active tasks")
                    : tasksFilter === "snoozed"
                      ? (isAdmin ? "No snoozed tasks created by you" : "No snoozed tasks")
                      : tasksFilter === "other_active"
                        ? "No other active tasks from team members"
                        : tasksFilter === "other_snoozed"
                          ? "No other snoozed tasks from team members"
                          : "No completed tasks"}
              </div>
            );
          }
          return (
            <div>
              {visibleTasks.map(task => {
                const isSelected = selectedTaskHashes.has(task.fingerprintHash);
                return (
                  <div key={task.fingerprintHash}
                    className="triage-client-card"
                    onClick={() => {
                      if (isBulkMode) {
                        toggleSelectTask(task.fingerprintHash);
                      } else {
                        openTask(task);
                      }
                    }}
                    style={{
                      ...styles.card,
                      cursor: "pointer",
                      marginBottom: "12px",
                      padding: "16px 20px",
                      borderWidth: isSelected ? "2px" : "1px",
                      borderColor: isSelected ? "#6366f1" : undefined,
                      backgroundColor: isSelected ? "#f8f9ff" : undefined,
                      transition: "border-color 0.15s, background-color 0.15s",
                    }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px" }}>
                      {isBulkMode && (
                        <div
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleSelectTask(task.fingerprintHash);
                          }}
                          style={{ paddingTop: "2px", marginRight: "6px", display: "flex", alignItems: "center" }}>
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => toggleSelectTask(task.fingerprintHash)}
                            style={{ width: "18px", height: "18px", cursor: "pointer", accentColor: "#4f46e5" }}
                          />
                        </div>
                      )}
                      <div style={{ flex: 1 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px", flexWrap: "wrap" }}>
                          <span style={{ fontSize: "13px", fontWeight: "700", color: "#1a1a1a" }}>{task.clientName}</span>
                          <span style={{ fontSize: "11px", background: "#f0f4ff", color: "#0066cc", padding: "2px 8px", borderRadius: "10px", fontWeight: "600" }}>
                            {formatAlertType(task.alertType)}
                          </span>
                          {task.isAdminOnly && clientHasManager(task.clientName) && (
                            <span style={{
                              fontSize: "10px",
                              fontWeight: "700",
                              background: "#f1f5f9",
                              border: "1px solid #cbd5e1",
                              color: "#64748b",
                              borderRadius: "10px",
                              padding: "1px 6px",
                              letterSpacing: "0.2px"
                            }} title="Created from an Admin-only alert">
                              Admin
                            </span>
                          )}
                          {task.isProactive && (
                            <span style={{ fontSize: "11px", background: "#fff3e0", color: "#e65100", padding: "2px 8px", borderRadius: "10px", fontWeight: "600" }}>Proactive</span>
                          )}
                        </div>
                        <div style={{ fontSize: "13px", color: "#555", marginBottom: "6px" }}>
                          {isAdmin ? task.alertSummary : stripRowInfo(sanitizeSpreadsheetTerms(task.alertSummary || ""))}
                        </div>

                        <div style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12px", color: "#475569", marginBottom: "4px" }}>
                          <span style={{ fontSize: "12px" }}>👤</span>
                          <span>Created by: <strong style={{ color: "#334155" }}>{task.createdByName || task.createdByEmail || "System / Unassigned"}</strong></span>
                        </div>

                        {task.taskNote && (
                          <div style={{ fontSize: "12px", color: "#7c3aed", fontStyle: "italic", marginBottom: "2px" }}>📋 {task.taskNote}</div>
                        )}
                        {task.furtherNotes?.length > 0 && (
                          <div style={{ fontSize: "11px", color: "#888", marginTop: "2px" }}>
                            {task.furtherNotes.length} note{task.furtherNotes.length > 1 ? "s" : ""} · Last: {formatTaskNoteDate(task.furtherNotes[task.furtherNotes.length - 1], false)}
                          </div>
                        )}
                      </div>
                      <div style={{ textAlign: "right", flexShrink: 0 }}>
                        <div style={{ fontSize: "11px", color: "#aaa" }}>
                          {task.taskCreatedAt ? new Date(task.taskCreatedAt).toLocaleDateString("en-GB") : "-"}
                        </div>
                        {task.isSnoozed && (
                          <div style={{ fontSize: "11px", color: "#d97706", marginTop: "2px" }}>
                            Snoozed → {new Date(task.snoozedUntil).toLocaleDateString("en-GB")}
                          </div>
                        )}
                        {task.isResolved && task.resolvedAt && (
                          <div style={{ fontSize: "11px", color: "#2e7d32", marginTop: "2px" }}>
                            Resolved {new Date(task.resolvedAt).toLocaleDateString("en-GB")}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          );
        })()}

        {/* Bulk Snooze Modal */}
        {showBulkSnoozeModal && (
          <div style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: "rgba(0,0,0,0.5)",
            zIndex: 1000,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "20px",
          }}>
            <div style={{
              background: "#fff",
              borderRadius: "10px",
              boxShadow: "0 20px 25px -5px rgba(0,0,0,0.1), 0 10px 10px -5px rgba(0,0,0,0.04)",
              maxWidth: "460px",
              width: "100%",
              padding: "24px",
            }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "16px" }}>
                <h3 style={{ margin: 0, fontSize: "16px", fontWeight: "700", color: "#1e293b" }}>
                  ⏰ Snooze Tasks
                </h3>
                <button
                  type="button"
                  onClick={() => setShowBulkSnoozeModal(false)}
                  style={{ background: "none", border: "none", fontSize: "18px", cursor: "pointer", color: "#94a3b8" }}>
                  ✕
                </button>
              </div>

              <p style={{ fontSize: "13px", color: "#64748b", margin: "0 0 16px 0" }}>
                Snoozing <strong>{selectedTaskHashes.size}</strong> selected task{selectedTaskHashes.size > 1 ? "s" : ""}. They will reappear in active tasks when the snooze expires.
              </p>

              {/* Quick presets */}
              <div style={{ marginBottom: "16px" }}>
                <div style={{ fontSize: "12px", fontWeight: "600", color: "#475569", marginBottom: "8px" }}>Quick presets:</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  <button
                    type="button"
                    className="triage-btn"
                    onClick={() => setSnoozePreset(1)}
                    style={{ fontSize: "11px", padding: "5px 10px", borderRadius: "6px", background: "#f1f5f9", border: "1px solid #cbd5e1", cursor: "pointer" }}>
                    Tomorrow 07:00
                  </button>
                  <button
                    type="button"
                    className="triage-btn"
                    onClick={() => setSnoozePreset(2)}
                    style={{ fontSize: "11px", padding: "5px 10px", borderRadius: "6px", background: "#f1f5f9", border: "1px solid #cbd5e1", cursor: "pointer" }}>
                    In 2 days
                  </button>
                  <button
                    type="button"
                    className="triage-btn"
                    onClick={() => setSnoozePreset(7)}
                    style={{ fontSize: "11px", padding: "5px 10px", borderRadius: "6px", background: "#f1f5f9", border: "1px solid #cbd5e1", cursor: "pointer" }}>
                    In 1 week
                  </button>
                  <button
                    type="button"
                    className="triage-btn"
                    onClick={() => setSnoozePreset(0, true)}
                    style={{ fontSize: "11px", padding: "5px 10px", borderRadius: "6px", background: "#f1f5f9", border: "1px solid #cbd5e1", cursor: "pointer" }}>
                    Next Monday 07:00
                  </button>
                </div>
              </div>

              {/* Date & Time picker */}
              <div style={{ display: "flex", gap: "12px", marginBottom: "20px" }}>
                <div style={{ flex: 1 }}>
                  <label style={{ display: "block", fontSize: "12px", fontWeight: "600", color: "#475569", marginBottom: "4px" }}>
                    Date
                  </label>
                  <DateInput
                    outputFormat="iso"
                    value={bulkSnoozeDate}
                    min={new Date().toISOString().split("T")[0]}
                    onChange={e => setBulkSnoozeDate(e.target.value)}
                    style={{ width: "100%", padding: "8px 10px", border: "1px solid #cbd5e1", borderRadius: "6px", fontSize: "13px" }}
                  />
                </div>
                <div style={{ width: "110px" }}>
                  <label style={{ display: "block", fontSize: "12px", fontWeight: "600", color: "#475569", marginBottom: "4px" }}>
                    Time
                  </label>
                  <input
                    type="time"
                    value={bulkSnoozeTime}
                    onChange={e => setBulkSnoozeTime(e.target.value)}
                    style={{ width: "100%", padding: "8px 10px", border: "1px solid #cbd5e1", borderRadius: "6px", fontSize: "13px" }}
                  />
                </div>
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
                <button
                  type="button"
                  className="triage-btn"
                  onClick={() => setShowBulkSnoozeModal(false)}
                  style={{ ...styles.buttonSecondary, fontSize: "13px", padding: "8px 16px" }}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="triage-btn"
                  disabled={!bulkSnoozeDate || bulkActionLoading}
                  onClick={handleBulkSnooze}
                  style={{
                    fontSize: "13px",
                    padding: "8px 18px",
                    borderRadius: "6px",
                    fontWeight: "600",
                    background: bulkSnoozeDate ? "#d97706" : "#cbd5e1",
                    color: "#fff",
                    border: `1px solid ${bulkSnoozeDate ? "#b45309" : "#cbd5e1"}`,
                    cursor: bulkSnoozeDate && !bulkActionLoading ? "pointer" : "not-allowed",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}>
                  {bulkActionLoading ? <Spinner size={14} color="#fff" /> : `Snooze (${selectedTaskHashes.size})`}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  const taskAlert = (() => { try { return JSON.parse(selectedTask.alertDataJSON || "{}"); } catch (e) { return {}; } })();
  const today = new Date();
  const todayStr = today.toISOString().split("T")[0];

  return (
    <div className="pma-page-container" style={styles.container}>
      <button className="triage-btn" onClick={() => setSelectedTask(null)} style={{ ...styles.buttonSecondary, marginBottom: "16px" }}>
        ← Back to tasks
      </button>

      {taskActionError && <div style={styles.errorBanner}>{taskActionError}</div>}

      <div style={{ ...styles.card, borderLeft: "4px solid #7c3aed", paddingTop: "16px", paddingBottom: "16px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px" }}>
          <div>
            <div style={{ fontSize: "16px", fontWeight: "700", color: "#1a1a1a", marginBottom: "4px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <span>{selectedTask.clientName}</span>
              <span style={{ fontSize: "12px", fontWeight: "600", background: "#f0f4ff", color: "#0066cc", padding: "2px 8px", borderRadius: "10px" }}>
                {formatAlertType(selectedTask.alertType)}
              </span>
              {selectedTask.isAdminOnly && clientHasManager(selectedTask.clientName) && (
                <span style={{
                  fontSize: "11px",
                  fontWeight: "700",
                  background: "#f1f5f9",
                  border: "1px solid #cbd5e1",
                  color: "#64748b",
                  borderRadius: "10px",
                  padding: "2px 8px",
                  letterSpacing: "0.2px"
                }} title="Created from an Admin-only alert">
                  Admin
                </span>
              )}
              {selectedTask.isProactive && (
                <span style={{ fontSize: "11px", background: "#fff3e0", color: "#e65100", padding: "2px 8px", borderRadius: "10px", fontWeight: "600" }}>Proactive</span>
              )}
            </div>
            <div style={{ fontSize: "13px", color: "#555", marginBottom: "6px" }}>{sanitizeTaskTextForUser(selectedTask.alertSummary, isAdmin)}</div>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "14px", fontSize: "12px", color: "#64748b", marginTop: "4px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                <span>👤</span>
                <span>Created by: <strong style={{ color: "#334155" }}>{selectedTask.createdByName || selectedTask.createdByEmail || "System / Unassigned"}</strong></span>
              </div>
              <div>
                Created: {selectedTask.taskCreatedAt ? new Date(selectedTask.taskCreatedAt).toLocaleString("en-GB") : "-"}
              </div>
              {selectedTask.isSnoozed && (
                <div style={{ color: "#d97706" }}>
                  ⏰ Snoozed until {new Date(selectedTask.snoozedUntil).toLocaleString("en-GB")}
                </div>
              )}
              {selectedTask.isResolved && selectedTask.resolvedAt && (
                <div style={{ color: "#2e7d32" }}>
                  ✓ Resolved {new Date(selectedTask.resolvedAt).toLocaleString("en-GB")}
                </div>
              )}
            </div>
          </div>
          {!selectedTask.isResolved && (
            <div style={{ display: "flex", flexDirection: "column", gap: "6px", flexShrink: 0 }}>
              <button className="triage-btn"
                disabled={isRevertingSelectedTask || isResolvingSelectedTask}
                onClick={() => handleRevertTaskToAlert(selectedTask.fingerprintHash)}
                style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "4px 12px", color: "#d97706", borderColor: "#fcd34d", display: "inline-flex", alignItems: "center", gap: "5px", opacity: (isRevertingSelectedTask || isResolvingSelectedTask) ? 0.7 : 1 }}>
                {isRevertingSelectedTask ? <><Spinner size={11} color="#d97706" /> Reverting...</> : "↩ Revert to alert"}
              </button>
              <button className="triage-btn"
                disabled={isResolvingSelectedTask || isRevertingSelectedTask}
                onClick={() => resolveTask(selectedTask.fingerprintHash)}
                style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "4px 12px", color: "#16a34a", borderColor: "#86efac", display: "inline-flex", alignItems: "center", gap: "5px", opacity: (isResolvingSelectedTask || isRevertingSelectedTask) ? 0.7 : 1 }}>
                {isResolvingSelectedTask ? <><Spinner size={11} color="#16a34a" /> Resolving...</> : "✓ Resolve task"}
              </button>
            </div>
          )}
        </div>

        {selectedTask.taskNote && (
          <div style={{ marginTop: "12px", padding: "10px 12px", background: "#f3e8ff", borderRadius: "6px", fontSize: "13px", color: "#4c1d95" }}>
            <strong>Note:</strong> {sanitizeTaskTextForUser(selectedTask.taskNote, isAdmin)}
          </div>
        )}

        {selectedTask.furtherNotes?.length > 0 && (
          <div style={{ marginTop: "12px" }}>
            <div style={{ fontSize: "12px", fontWeight: "600", color: "#888", marginBottom: "6px", textTransform: "uppercase", letterSpacing: "0.5px" }}>Notes Log</div>
            {selectedTask.furtherNotes.map((n, i) => {
              const rawText = n?.text || n?.note || "";
              const displayText = isAdmin ? rawText : sanitizeSpreadsheetTerms(rawText);
              return (
                <div key={i} style={{ padding: "8px 12px", background: n.system ? "#f0f9ff" : "#fafafa", borderLeft: `3px solid ${n.system ? "#3b82f6" : "#7c3aed"}`, marginBottom: "6px", borderRadius: "0 4px 4px 0" }}>
                  <div style={{ fontSize: "12px", color: "#888", marginBottom: "2px" }}>
                    {formatTaskNoteDate(n, true)}{n.system ? " · System" : ""}
                  </div>
                  <div style={{ fontSize: "13px", color: "#333" }}>{displayText}</div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {taskAlert.summary && (
        <div style={{ ...styles.alertSummary, marginBottom: "16px" }}>
          <div style={{ fontWeight: "700", fontSize: "13px", marginBottom: "8px", color: "#b45309" }}>ALERT DETAILS</div>
          {taskAlert.summary.invoiceNo && <div style={{ fontSize: "13px" }}><strong>Invoice:</strong> {taskAlert.summary.invoiceNo}</div>}
          {taskAlert.summary.amount && <div style={{ fontSize: "13px" }}><strong>Amount:</strong> £{parseFloat(taskAlert.summary.amount || 0).toFixed(2)}{taskAlert.summary.vatIncluded > 0 ? " +VAT" : ""}</div>}
          {taskAlert.summary.client && <div style={{ fontSize: "13px" }}><strong>Client:</strong> {taskAlert.summary.client}</div>}
          {taskAlert.summary.sentDate && <div style={{ fontSize: "13px" }}><strong>Sent:</strong> {taskAlert.summary.sentDate}</div>}
          {taskAlert.summary.status && <div style={{ fontSize: "13px" }}><strong>Status:</strong> {taskAlert.summary.status}</div>}
          {taskAlert.heading && <div style={{ fontSize: "13px" }}><strong>Alert:</strong> {isAdmin ? taskAlert.heading : sanitizeSpreadsheetTerms(stripRowInfo(taskAlert.heading))}</div>}
          {taskAlert.detail && <div style={{ fontSize: "13px", marginTop: "4px", color: "#555" }}>{isAdmin ? taskAlert.detail : sanitizeSpreadsheetTerms(stripRowInfo(taskAlert.detail))}</div>}
        </div>
      )}
      {!taskAlert.summary && taskAlert.heading && (
        <div style={{ ...styles.alertSummary, marginBottom: "16px" }}>
          <div style={{ fontWeight: "700", fontSize: "13px", marginBottom: "8px", color: "#b45309" }}>ALERT DETAILS</div>
          <div style={{ fontSize: "13px", fontWeight: "600", marginBottom: "4px" }}>{isAdmin ? taskAlert.heading : sanitizeSpreadsheetTerms(stripRowInfo(taskAlert.heading))}</div>
          {taskAlert.detail && <div style={{ fontSize: "13px", color: "#555", marginTop: "4px" }}>{isAdmin ? taskAlert.detail : sanitizeSpreadsheetTerms(stripRowInfo(taskAlert.detail))}</div>}
        </div>
      )}

      {["crmCopiedConfChecked", "crmCopiedConfUnchecked", "crmCopiedConfDelete", "retainerInvoicesCreated", "retainerInvoicesDeleted", "invoiceStaleUnsentChanges", "expenseAdded", "expenseUnreconGaps"].includes(selectedTask.alertType) && (
        <div style={{ ...styles.card, marginBottom: "16px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
            <div style={{ fontSize: "14px", fontWeight: "600", color: "#1a1a1a" }}>Live Verification</div>
            <button className="triage-btn" onClick={() => handleAnalyzeTask(selectedTask)} disabled={taskDetailAnalyzing} style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "4px 12px" }}>
              {taskDetailAnalyzing ? <><Spinner size={12} />Analysing...</> : "↻ Re-run Analysis"}
            </button>
          </div>

          {selectedTask.analysisResult ? (() => {
            const rawAnalysis = selectedTask.analysisResult;
            const taskDetail = selectedTask.alertSummary || "";
            const displayedResults = filterAnalysisResultsForAlert(rawAnalysis?.results, taskDetail);
            const analysisBanner = getNoActionAnalysisBanner(selectedTask.alertType, displayedResults, rawAnalysis, isAdmin);
            const overallOk = analysisBanner.overallOk;
            const analysis = { ...rawAnalysis, results: displayedResults, overallOk };
            return (
              <div>
                <div style={{
                  padding: "6px 10px", borderRadius: "4px", marginBottom: "8px", fontSize: "12px", fontWeight: "600",
                  background: analysisBanner.bg, color: analysisBanner.color,
                  border: `1px solid ${analysisBanner.border}`,
                }}>
                  {analysisBanner.text}
                </div>
                {(analysis.results || []).map((r, ri) => (
                  <div key={ri} style={{
                    marginBottom: "8px", padding: "8px 10px", borderRadius: "4px",
                    border: `1px solid ${r.status === "ok" ? "#c8e6c9" : r.status === "issue" ? "#ffccbc" : r.status === "awaiting_action" ? "#bfdbfe" : "#e0e0e0"}`,
                    background: r.status === "ok" ? "#f9fef9" : r.status === "issue" ? "#fff8f6" : r.status === "awaiting_action" ? "#f8faff" : "#fafafa",
                  }}>
                    {r.message && <div style={{ fontSize: "12px", color: "#333", fontWeight: "600", marginBottom: "4px" }}>{sanitizeTaskTextForUser(r.message, isAdmin)}</div>}
                    {(r.revenue || r.directCosts || r.startDate || r.endDate) && (
                      <div style={{ fontSize: "12px", color: "#555", marginBottom: "4px", display: "flex", flexWrap: "wrap", gap: "12px" }}>
                        {r.revenue && <span><strong>Revenue:</strong> {r.revenue}</span>}
                        {r.directCosts && <span><strong>Direct costs:</strong> {r.directCosts}</span>}
                        {r.startDate && <span><strong>Start date:</strong> {r.startDate}</span>}
                        {r.endDate && <span><strong>End date:</strong> {r.endDate}</span>}
                      </div>
                    )}
                    {(r.checks || []).map((chk, ci) => (
                      <div key={ci} style={{ fontSize: "12px", color: chk.awaiting ? "#1e40af" : chk.ok ? "#2e7d32" : "#c62828", marginTop: "2px" }}>
                        {(() => {
                          const parts = [];
                          const re = /\(([^)]{17,})\)/g;
                          let last = 0, m;
                          const rawMsg = chk.message || "";
                          const msg = sanitizeTaskTextForUser(rawMsg, isAdmin);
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
            );
          })() : (
            <div style={{ fontSize: "13px", color: "#666" }}>{isAdmin ? "Click to verify if the underlying issue has been resolved in the live sheet." : "Click to verify if the underlying issue has been resolved in Pulse."}</div>
          )}
        </div>
      )}

      {!selectedTask.isProactive && (
        <div style={{ ...styles.card, marginBottom: "16px" }}>
          <div style={{ fontSize: "15px", fontWeight: "700", color: "#1a1a1a", marginBottom: "12px" }}>Potential Actions</div>
          {taskDetailAnalyzing && (
            <div style={{ textAlign: "center", padding: "20px", color: "#666" }}><Spinner size={18} color="#0066cc" /> Re-analysing alert...</div>
          )}
          {!taskDetailAnalyzing && taskDetailOptions.length === 0 && (
            <div style={{ color: "#888", fontSize: "13px" }}>No options available - the alert may have been resolved already.</div>
          )}
          {taskDetailOptions.map((option, idx) => (
            <div key={idx} style={{ ...styles.optionCard, marginBottom: "12px" }}>
              <div style={styles.optionTitle}>Option {idx + 1}: {sanitizeTaskTextForUser(option.title, isAdmin)}</div>
              {option.matchType !== "info" && option.explanation && (
                <div style={{ padding: "8px 10px", background: "#fff8e1", borderLeft: "3px solid #f59e0b", fontSize: "13px", marginBottom: "8px", borderRadius: "0 4px 4px 0" }}>
                  {sanitizeTaskTextForUser(option.explanation, isAdmin)}
                </div>
              )}
              {option.facts && (
                <ul style={{ margin: "0 0 8px 0", paddingLeft: "18px", fontSize: "13px", color: "#333" }}>
                  {option.facts.jobType && <li><strong>Type:</strong> {option.facts.jobType}</li>}
                  {option.facts.totalRevenue && <li><strong>Revenue:</strong> £{option.facts.totalRevenue?.toLocaleString?.() || option.facts.totalRevenue}</li>}
                  {option.facts.invoiceMatchStatus && <li><strong>{option.facts.invoiceMatchStatus}</strong></li>}
                </ul>
              )}
              {option.recommendedActions?.length > 0 && (
                <div style={{ fontSize: "13px", marginBottom: "8px" }}>
                  <strong>Actions:</strong>
                  {option.recommendedActions.map((a, i) => {
                    const cleanAction = sanitizeTaskTextForUser(a, isAdmin);
                    return (
                      <div key={i} style={{ marginTop: "3px" }}>{i === 0 ? <strong style={{ color: "#059669" }}>✓ {cleanAction}</strong> : `• ${cleanAction}`}</div>
                    );
                  })}
                </div>
              )}
              {option.matchType !== "info" && (
                <button className="triage-btn triage-btn-primary no-click-spinner"
                  onClick={() => {
                    const rmp = option.revenueMatchPrompt;
                    const hasRevenueDelta = rmp && Math.abs((Number(rmp.newJobRevenue) || 0) - (Number(rmp.currentJobRevenue) || 0)) > 0.01;
                    if (hasRevenueDelta) {
                      setTaskRevenueMatchModal({ option, idx, prompt: rmp });
                    } else {
                      acceptTaskOption(option, idx);
                    }
                  }}
                  disabled={isAcceptingSelectedTask}
                  style={{ ...styles.decisionButton, ...styles.approveButton, width: "100%", marginTop: "4px" }}>
                  {(isAcceptingSelectedTask && acceptingOptionIdx === idx) ? <><Spinner />Applying...</> : `Accept option ${idx + 1}`}
                </button>
              )}
              {option.matchType === "info" && (
                <button className="triage-btn triage-btn-primary"
                  disabled={isResolvingSelectedTask}
                  onClick={() => resolveTask(selectedTask.fingerprintHash)}
                  style={{ ...styles.decisionButton, ...styles.approveButton, width: "100%", marginTop: "4px", display: "inline-flex", alignItems: "center", justifyContent: "center", gap: "6px", opacity: isResolvingSelectedTask ? 0.7 : 1 }}>
                  {isResolvingSelectedTask ? <><Spinner size={12} color="#fff" /> Resolving...</> : "✓ Mark as resolved"}
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      <div style={{ ...styles.card, marginBottom: "16px" }}>
        <div style={{ fontSize: "14px", fontWeight: "600", color: "#1a1a1a", marginBottom: "10px" }}>Add note</div>
        <textarea
          value={taskNoteInput}
          onChange={e => setTaskNoteInput(e.target.value)}
          placeholder="Add a note to the task log..."
          style={{ ...styles.modalTextarea, minHeight: "60px" }}
        />
        <button className="triage-btn"
          onClick={submitTaskNote}
          disabled={taskNoteSubmitting || !taskNoteInput.trim()}
          style={{ ...styles.buttonSecondary, marginTop: "8px", opacity: !taskNoteInput.trim() ? 0.5 : 1 }}>
          {taskNoteSubmitting ? <><Spinner />Adding...</> : "Add note"}
        </button>
      </div>

      {!selectedTask.isResolved && (
        <div style={{ ...styles.card, marginBottom: "16px" }}>
          <div style={{ fontSize: "14px", fontWeight: "600", color: "#1a1a1a", marginBottom: "10px" }}>
            {selectedTask.isSnoozed ? "Update snooze" : "Snooze task"}
          </div>
          {selectedTask.isSnoozed && (
            <div style={{ fontSize: "13px", color: "#d97706", marginBottom: "8px", display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
              <span>Currently snoozed until {new Date(selectedTask.snoozedUntil).toLocaleString("en-GB")}</span>
              <button className="triage-btn" disabled={isUnsnoozingSelectedTask} onClick={async () => {
                const targetHash = selectedTask.fingerprintHash;
                setUnsnoozingTaskHash(targetHash);
                try {
                  const res = await fetch("/api/triage", {
                    method: "POST", headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ action: "snooze_task", fingerprintHash: targetHash, unsnooze: true, automationCommanderSheetId }),
                  });
                  const data = await res.json().catch(() => ({}));
                  if (!res.ok || !data?.success) {
                    throw new Error(data?.error || `Failed to unsnooze task (HTTP ${res.status})`);
                  }
                  setSelectedTask(prev => (prev?.fingerprintHash === targetHash ? { ...prev, isSnoozed: false, snoozedUntil: "" } : prev));
                  setTasks(prev => prev.map(t => t.fingerprintHash === targetHash ? { ...t, isSnoozed: false, snoozedUntil: "" } : t));
                  void loadTasks(tasksFilter, true);
                  refreshTaskCount?.(true);
                } catch (err) {
                  alert(sanitizeTaskTextForUser(err?.message || "Failed to unsnooze task.", isAdmin));
                } finally {
                  setUnsnoozingTaskHash(prev => (prev === targetHash ? null : prev));
                }
              }} style={{ ...styles.linkButton, marginLeft: "2px", fontSize: "12px", display: "inline-flex", alignItems: "center", gap: "4px", opacity: isUnsnoozingSelectedTask ? 0.7 : 1 }}>
                {isUnsnoozingSelectedTask ? <><Spinner size={11} /> Unsnoozing...</> : "Unsnooze"}
              </button>
            </div>
          )}
          <div style={{ display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" }}>
            <div>
              <label style={{ fontSize: "12px", color: "#666", display: "block", marginBottom: "3px" }}>Date</label>
              <DateInput outputFormat="iso" min={todayStr} value={taskSnoozeDate} onChange={e => setTaskSnoozeDate(e.target.value)}
                style={{ width: "auto", border: "1px solid #ddd", borderRadius: "4px", padding: "6px 10px", fontSize: "13px" }} />
            </div>
            <div>
              <label style={{ fontSize: "12px", color: "#666", display: "block", marginBottom: "3px" }}>Time</label>
              <input type="time" value={taskSnoozeTime} onChange={e => setTaskSnoozeTime(e.target.value)}
                style={{ border: "1px solid #ddd", borderRadius: "4px", padding: "6px 10px", fontSize: "13px" }} />
            </div>
            <button className="triage-btn"
              onClick={submitSnoozeTask}
              disabled={isSnoozingSelectedTask || !taskSnoozeDate}
              style={{ ...styles.buttonSecondary, color: "#d97706", borderColor: "#fbbf24", alignSelf: "flex-end", opacity: !taskSnoozeDate ? 0.5 : 1 }}>
              {isSnoozingSelectedTask ? <><Spinner />Snoozing...</> : "⏰ Snooze"}
            </button>
          </div>
        </div>
      )}
      {taskRevenueMatchModal && (() => {
        const { option, idx, prompt } = taskRevenueMatchModal;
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
                  disabled={isAcceptingSelectedTask}
                  onClick={() => setTaskRevenueMatchModal(null)}
                  style={{ padding: "8px 16px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer", fontSize: "13px", color: "#475569" }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="triage-btn"
                  disabled={isAcceptingSelectedTask}
                  onClick={() => {
                    setTaskRevenueMatchModal(null);
                    acceptTaskOption(option, idx, { keepJobRevenue: true, updateJobRevenue: false });
                  }}
                  style={{ padding: "8px 16px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer", fontSize: "13px", fontWeight: "600", color: "#334155" }}
                >
                  No, keep revenue at £{curRev.toFixed(2)}
                </button>
                <button
                  type="button"
                  className="triage-btn"
                  disabled={isAcceptingSelectedTask}
                  onClick={() => {
                    setTaskRevenueMatchModal(null);
                    acceptTaskOption(option, idx, { updateJobRevenue: true, keepJobRevenue: false });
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
    </div>
  );
}