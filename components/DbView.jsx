import React, { useState, useEffect, useCallback, useRef } from "react";
import dynamic from "next/dynamic";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import {
  invalidateComparisonModalCache,
  invalidateClientSheetModalCache,
  invalidateReconSheetModalCache,
  invalidateTimeCompModalCache,
} from "../utils/sheetModalCache";
import { sortReconMonthTabsDescending } from "../utils/reconSheetSpecs";
import SupabaseBackupManagerPanel from "./SupabaseBackupManagerPanel";
import AllStagesParitySuite from "./AllStagesParitySuite";
const AdminWorkbookInspectorModal = dynamic(() => import("./AdminWorkbookInspectorModal"), { ssr: false });
const AdminRelationalInspectorModal = dynamic(() => import("./AdminRelationalInspectorModal"), { ssr: false });
const MasterComparisonSheetModal = dynamic(() => import("./MasterComparisonSheetModal"), { ssr: false });
const ClientSheetModal = dynamic(() => import("./ClientSheetModal"), { ssr: false });
const ReconSheetModal = dynamic(() => import("./ReconSheetModal"), { ssr: false });
const TimeCompSheetModal = dynamic(() => import("./TimeCompSheetModal"), { ssr: false });
import { cardStyle, formatCronScheduleLabel } from "./dbViewHelpers";
import DbViewCoreSections from "./DbViewCoreSections";

function ElapsedTimer({ startedAt, suffix = "", wrapParens = false }) {
  const [elapsedMs, setElapsedMs] = useState(() => (startedAt ? Math.max(0, Date.now() - startedAt) : 0));
  useEffect(() => {
    if (!startedAt) {
      setElapsedMs(0);
      return;
    }
    setElapsedMs(Math.max(0, Date.now() - startedAt));
    const id = setInterval(() => {
      setElapsedMs(Math.max(0, Date.now() - startedAt));
    }, 200);
    return () => clearInterval(id);
  }, [startedAt]);
  const text = `${(elapsedMs / 1000).toFixed(1)}s${suffix ? ` ${suffix}` : ""}`;
  return <>{wrapParens ? `(${text})` : text}</>;
}

export default function DbView({
  automationCommanderSheetId,
  isAdmin = false,
  user,
  managedClient = null,
  initialClientName = "",
  onSelectClient,
}) {
  const effectiveIsAdmin = !user?.isReadOnly && Boolean(isAdmin || user?.isAdmin || user?.role === "Admin");

  const [selectedClient, setSelectedClient] = useState(() => {
    if (managedClient?.clientName) return String(managedClient.clientName).trim();
    if (initialClientName) return String(initialClientName).trim();
    return "APPTEST";
  });
  const [overviewClientFilter, setOverviewClientFilter] = useState("active_all");
  const [stage2Data, setStage2Data] = useState(null);
  const [stage2Loading, setStage2Loading] = useState(true);
  const [parityReport, setParityReport] = useState(null);

  // Live operation progress & feedback state
  const [activeOp, setActiveOp] = useState(null); // { key, label, startedAt }
  const [feedbackMsg, setFeedbackMsg] = useState(null);
  const [toastMsg, setToastMsg] = useState(null);
  const toastTimerRef = useRef(null);

  // Alert memory panel state
  const [showAlertMemoryTool, setShowAlertMemoryTool] = useState(false);
  const [amQuery, setAmQuery] = useState("");
  const [amStatusFilter, setAmStatusFilter] = useState("handled_only");
  const [amEntries, setAmEntries] = useState([]);
  const [amLoading, setAmLoading] = useState(false);
  const [amDeletingHash, setAmDeletingHash] = useState("");
  const [amManualHash, setAmManualHash] = useState("");
  const [amFlushing, setAmFlushing] = useState(false);

  // Inspector & formatted sheet modals
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorInitialRole, setInspectorInitialRole] = useState("master");
  const [relationalInspectorOpen, setRelationalInspectorOpen] = useState(false);
  const [relationalInspectorTab, setRelationalInspectorTab] = useState("relational");
  const [comparisonModalOpen, setComparisonModalOpen] = useState(false);
  const [comparisonModalTab, setComparisonModalTab] = useState("InvComp");
  const [clientSheetModalOpen, setClientSheetModalOpen] = useState(false);
  const [clientSheetModalTab, setClientSheetModalTab] = useState("Confirmed");
  const [reconModalOpen, setReconModalOpen] = useState(false);
  const [timeCompModalOpen, setTimeCompModalOpen] = useState(false);

  const showToast = useCallback((toast) => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToastMsg(toast);
    toastTimerRef.current = setTimeout(() => {
      setToastMsg(null);
    }, 6500);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const loadStage2Status = useCallback(
    async (targetClient, { silent = false } = {}) => {
      const clientToLoad = targetClient || selectedClient || "APPTEST";
      setStage2Loading(true);
      try {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "status", clientName: clientToLoad, automationCommanderSheetId }),
        });
        const data = await res.json();
        if (data.success) {
          setStage2Data(data);
        } else if (!silent) {
          setFeedbackMsg({ type: "error", text: data.error || "Could not load Supabase engine status." });
        }
      } catch (err) {
        if (!silent) {
          setFeedbackMsg({ type: "error", text: err.message });
        }
      } finally {
        setStage2Loading(false);
      }
    },
    [automationCommanderSheetId, selectedClient]
  );

  const handleSelectClient = useCallback(
    (clientName) => {
      const clean = String(clientName || "APPTEST").trim();
      setSelectedClient(clean);
      try {
        if (typeof window !== "undefined") {
          window.localStorage.setItem("pma_stage2_selected_client", clean);
        }
      } catch (_) { }
      onSelectClient?.(clean);
      loadStage2Status(clean);
    },
    [loadStage2Status, onSelectClient]
  );

  // Initial load on mount
  useEffect(() => {
    if (!effectiveIsAdmin) return;
    let initial = managedClient?.clientName || initialClientName || "";
    if (!initial) {
      try {
        if (typeof window !== "undefined") {
          initial = window.localStorage.getItem("pma_stage2_selected_client") || "";
        }
      } catch (_) { }
    }
    const clean = (initial || "APPTEST").trim();
    setSelectedClient(clean);
    loadStage2Status(clean);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveIsAdmin]);

  // Keep synced only when managedClient prop changes, without snapping back on local switcher changes
  const lastManagedClientRef = useRef("");
  useEffect(() => {
    if (!effectiveIsAdmin) return;
    const ext = String(managedClient?.clientName || "").trim();
    if (!ext) {
      lastManagedClientRef.current = "";
      return;
    }
    if (ext.toUpperCase() !== lastManagedClientRef.current.toUpperCase()) {
      lastManagedClientRef.current = ext;
      setSelectedClient(ext);
      loadStage2Status(ext);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveIsAdmin, managedClient?.clientName]);

  const runTrackedOperation = async (key, label, fn) => {
    const startedAt = Date.now();
    setActiveOp({ key, label, startedAt });
    setFeedbackMsg(null);
    try {
      const result = await fn();
      if (key !== "refresh") {
        invalidateComparisonModalCache(selectedClient);
        invalidateClientSheetModalCache(selectedClient);
        invalidateReconSheetModalCache(selectedClient);
        invalidateTimeCompModalCache(selectedClient);
      }
      const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
      if (result && result.text) {
        const msg = {
          type: result.type || "success",
          text: result.text,
          uiAlerts: Array.isArray(result.uiAlerts) ? result.uiAlerts : [],
          durationSec: secs,
        };
        setFeedbackMsg(msg);
        showToast({ type: msg.type, text: `${msg.text} (${secs}s)` });
      }
      return result;
    } catch (err) {
      const secs = ((Date.now() - startedAt) / 1000).toFixed(1);
      const errMsg = {
        type: "error",
        text: err.message || "Operation failed.",
        durationSec: secs,
      };
      setFeedbackMsg(errMsg);
      showToast({ type: "error", text: errMsg.text });
      return null;
    } finally {
      setActiveOp(null);
    }
  };

  const handleRefresh = () => {
    runTrackedOperation("refresh", `Refreshing Supabase engine status for ${selectedClient}...`, async () => {
      await loadStage2Status(selectedClient, { silent: false });
      return {
        type: "success",
        text: `Refreshed engine status for ${selectedClient}.`,
      };
    });
  };

  const handleSeedClientSheet = (clientOverride, confirmOverwrite = false) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : selectedClient;
    if (
      confirmOverwrite &&
      typeof window !== "undefined" &&
      !window.confirm(
        `Push Google Sheet data to Supabase for ${targetClient}?\n\nThis will overwrite ${targetClient}'s Client data in Supabase with what is currently in the Google Sheet.`
      )
    ) {
      return;
    }
    runTrackedOperation("seed_client", `Pushing ${targetClient} Google Sheet data to Supabase...`, async () => {
      const res = await fetch("/api/pma/master-engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "seed_client_sheet",
          clientName: targetClient,
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Push from Google Sheet to Supabase failed.");
      if (data.status) setStage2Data(data.status);
      const s = data.summary || {};
      return {
        type: "success",
        text: `Pushed ${targetClient} Google Sheet data to Supabase (${s.clientTabsSynced || 0} client tabs, ${s.outgoingsNotesCount || 0} outgoings cell notes).`,
      };
    });
  };

  const handlePushSupabaseToSheet = (clientOverride) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : selectedClient;
    if (
      typeof window !== "undefined" &&
      !window.confirm(
        `Push Supabase data to Google Sheet for ${targetClient}?\n\nThis will overwrite editable cells and notes on ${targetClient}'s Google Client Sheet to match Supabase (all Google Sheet formulas remain protected).`
      )
    ) {
      return;
    }
    runTrackedOperation("push_supabase_to_sheet", `Pushing ${targetClient} Supabase data to Google Sheet...`, async () => {
      const res = await fetch("/api/pma/master-engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "push_supabase_to_client_sheet",
          clientName: targetClient,
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Push from Supabase to Google Sheet failed.");
      if (data.status) setStage2Data(data.status);
      const s = data.summary || {};
      return {
        type: "success",
        text: s.summary || `Pushed ${targetClient} Supabase data to Google Sheet (${s.updatedCellsCount || 0} cell(s)).`,
      };
    });
  };

  const handleSetSheetBridgeMode = (targetMode, clientOverride) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : selectedClient;
    const modeLabel = targetMode === "live" ? "Live sync" : targetMode === "dry_run" ? "Dry run" : "Off";
    runTrackedOperation(`bridge_mode_${targetMode}`, `Switching ${targetClient} Google Sheet bridge to ${modeLabel}...`, async () => {
      const res = await fetch("/api/pma/master-engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_sheet_bridge_mode",
          clientName: targetClient,
          bridgeMode: targetMode,
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Could not update Google Sheet bridge mode.");
      if (data.status) setStage2Data(data.status);
      return {
        type: "success",
        text: `Switched ${targetClient} Google Sheet bridge mode to ${modeLabel}.`,
      };
    });
  };

  const handleSheetBridgeSync = (direction, applyInDryRun = false, clientOverride) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : selectedClient;
    const action = direction === "inbound" ? "sync_sheet_bridge_inbound" : "sync_sheet_bridge_outbound";
    const opLabel =
      direction === "inbound"
        ? `Checking Google Sheet edits for ${targetClient}...`
        : `Checking outbound diff to Google Sheet for ${targetClient}...`;
    runTrackedOperation(`bridge_${direction}`, opLabel, async () => {
      const res = await fetch("/api/pma/master-engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          clientName: targetClient,
          applyInDryRun,
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Sheet bridge sync failed.");
      if (data.status) setStage2Data(data.status);
      const s = data.syncSummary || {};
      return {
        type: "success",
        text: s.summary || s.reason || `Completed ${direction} bridge check for ${targetClient}.`,
      };
    });
  };

  const handleVerifySheetParity = (allBridged = true) => {
    runTrackedOperation(
      "verify_bridge_parity",
      "Checking Dashboard & Cash parity across bridged clients...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_sheet_bridge_parity",
            allBridged,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Parity verification failed.");
        const r = data.parityReport || {};
        setParityReport(r);
        return {
          type: (r.errorClientsCount || 0) > 0 || (r.mismatchClientsCount || 0) > 0 ? "info" : "success",
          text: `Checked ${r.clientsChecked || 0} bridged client(s): ${r.matchedClientsCount || 0} matched 100%, ${r.mismatchClientsCount || 0} with variance(s)${r.errorClientsCount ? `, ${r.errorClientsCount} error(s)` : ""}.`,
        };
      }
    );
  };

  const handleNativeSync = (syncType, label, clientOverride) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : selectedClient;
    runTrackedOperation(`sync_${syncType}`, `Running "${label}" on ${targetClient}...`, async () => {
      const res = await fetch("/api/pma/master-engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "run_native_sync",
          clientName: targetClient,
          syncType,
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || `${label} failed.`);
      if (data.status) setStage2Data(data.status);
      const comp = data.syncResult?.comparisons || {};
      const alerts = data.syncResult?.uiAlerts || [];
      return {
        type: "success",
        text: `Completed "${label}" on ${targetClient}: ${comp.invDiscrepancyCount ?? 0} invoice flags, ${comp.dirDiscrepancyCount ?? 0} direct cost flags, ${comp.crmDiscrepancyCount ?? 0} CRM flags.`,
        uiAlerts: alerts,
      };
    });
  };

  const handleAmdAction = (amdAction, label, clientOverride) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : selectedClient;
    runTrackedOperation(`amd_${amdAction}`, `Running "${label}" on ${targetClient}...`, async () => {
      const res = await fetch("/api/pma/master-engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "run_amd_action",
          clientName: targetClient,
          amdAction,
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || `${label} failed.`);
      if (data.status) setStage2Data(data.status);
      const r = data.amdResult || {};
      const comp = r.comparisons || {};
      const compNote =
        comp && (comp.invDiscrepancyCount !== undefined || comp.dirDiscrepancyCount !== undefined)
          ? ` — Flags: ${comp.invDiscrepancyCount ?? 0} inv, ${comp.dirDiscrepancyCount ?? 0} dir, ${comp.crmDiscrepancyCount ?? 0} CRM`
          : "";
      return {
        type: "success",
        text: `Completed "${label}" on ${targetClient}${compNote}.`,
        uiAlerts: Array.isArray(r.uiAlerts) ? r.uiAlerts : [],
      };
    });
  };

  const handleSetClockEnabled = (enabled) => {
    const schedLabel = formatCronScheduleLabel(stage2Data?.clockStatus?.schedule).adjective;
    runTrackedOperation(
      enabled ? "clock_enable" : "clock_pause",
      enabled ? `Enabling Supabase ${schedLabel} cron scheduler...` : `Pausing Supabase ${schedLabel} cron scheduler...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_clock_enabled",
            enabled,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update clock status.");
        if (data.status) setStage2Data(data.status);
        const updatedLabel = formatCronScheduleLabel(data?.status?.clockStatus?.schedule || stage2Data?.clockStatus?.schedule).adjective;
        return {
          type: "success",
          text: enabled
            ? `Supabase ${updatedLabel} cron scheduler enabled.`
            : `Supabase ${updatedLabel} cron scheduler paused.`,
        };
      }
    );
  };

  const handleSetClockSchedule = (newSchedule) => {
    const cleanSched = String(newSchedule || "").trim();
    if (!cleanSched) return;
    const schedLabel = formatCronScheduleLabel(cleanSched).adjective;
    runTrackedOperation("clock_schedule", `Updating Supabase cron scheduler to ${schedLabel}...`, async () => {
      const res = await fetch("/api/pma/master-engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_clock_schedule",
          schedule: cleanSched,
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Could not update cron schedule.");
      if (data.status) setStage2Data(data.status);
      const updatedLabel = formatCronScheduleLabel(data?.status?.clockStatus?.schedule || cleanSched).interval;
      return {
        type: "success",
        text: `Supabase cron scheduler updated to ${updatedLabel}.`,
      };
    });
  };

  const handleTriggerClockNow = () => {
    const schedLabel = formatCronScheduleLabel(stage2Data?.clockStatus?.schedule).adjective;
    runTrackedOperation("clock_trigger", `Triggering Supabase ${schedLabel} cron scheduler now...`, async () => {
      const res = await fetch("/api/pma/master-engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "trigger_clock_now",
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Could not trigger scheduler.");
      if (data.status) setStage2Data(data.status);
      const tr = data.triggerResult || {};
      if (tr.success === false) {
        throw new Error(tr.error || "Scheduler trigger returned an error.");
      }
      const updatedLabel = formatCronScheduleLabel(data?.status?.clockStatus?.schedule || stage2Data?.clockStatus?.schedule).adjective;
      return {
        type: "success",
        text: `Triggered Supabase ${updatedLabel} cron scheduler (request #${tr.requestId ?? "ok"} -> ${tr.targetUrl || "/api/cron"}).`,
      };
    });
  };

  const handleSearchAlertMemory = useCallback(
    async (overrideQuery, overrideStatus) => {
      setAmLoading(true);
      try {
        const res = await fetch("/api/pma/control-plane", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "search_alert_memory",
            automationCommanderSheetId,
            query: overrideQuery !== undefined ? overrideQuery : amQuery,
            status: overrideStatus !== undefined ? overrideStatus : amStatusFilter,
            limit: 60,
          }),
        });
        const data = await res.json();
        if (data.success) {
          setAmEntries(data.entries || []);
        } else {
          setFeedbackMsg({ type: "error", text: data.error || "Could not search alert memory." });
        }
      } catch (err) {
        setFeedbackMsg({ type: "error", text: err.message });
      } finally {
        setAmLoading(false);
      }
    },
    [automationCommanderSheetId, amQuery, amStatusFilter]
  );

  const handleDeleteAlertMemory = async (fingerprintHash) => {
    const cleanHash = String(fingerprintHash || "").trim();
    if (!cleanHash) return;
    setAmDeletingHash(cleanHash);
    setFeedbackMsg(null);
    try {
      const res = await fetch("/api/pma/control-plane", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_alert_memory",
          automationCommanderSheetId,
          fingerprintHash: cleanHash,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setAmEntries((prev) => prev.filter((r) => r.fingerprintHash !== cleanHash));
        setAmManualHash("");
        setFeedbackMsg({
          type: "success",
          text: `Deleted alert memory entry "${cleanHash}" from Supabase, Google Sheet (${data.deletedSheetRows || 0} row${data.deletedSheetRows === 1 ? "" : "s"}), and Redis cache.`,
        });
      } else {
        setFeedbackMsg({ type: "error", text: data.error || "Could not delete alert memory entry." });
      }
    } catch (err) {
      setFeedbackMsg({ type: "error", text: err.message });
    } finally {
      setAmDeletingHash("");
    }
  };

  const handleFlushAlertMemoryCache = async () => {
    setAmFlushing(true);
    setFeedbackMsg(null);
    try {
      const res = await fetch("/api/pma/control-plane", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "flush_alert_memory_cache",
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (data.success) {
        setFeedbackMsg({
          type: "success",
          text: "Cleared all Redis and in-memory alert caches. Fresh alert memory will now be read directly from Supabase.",
        });
      }
    } catch (err) {
      setFeedbackMsg({ type: "error", text: err.message });
    } finally {
      setAmFlushing(false);
    }
  };

  if (!effectiveIsAdmin) return null;

  const isInitialLoading = stage2Loading && !stage2Data;
  const s2Ready = Boolean(stage2Data?.schemaReady);
  const allClients = stage2Data?.clients || [];
  const activeClientObj =
    allClients.find(
      (c) =>
        String(c.client_name || "").trim().toUpperCase() ===
        String(selectedClient || "").trim().toUpperCase()
    ) || null;
  const activeClientName = activeClientObj?.client_name || selectedClient || "APPTEST";
  const activeClientPortalMode = activeClientObj?.client_mode || "supabase";
  const activeSheetBridgeMode = activeClientObj?.sheetBridgeMode || "off";
  const activeSheetBridgeState = activeClientObj?.sheetBridgeState || null;
  const hasRealClientSheet = activeClientObj ? activeClientObj.hasRealClientSheet !== false : true;
  const hasRelationalAccess = Boolean(
    activeClientObj?.gridStorageRetired ||
      activeClientObj?.phase9CalcMode === "pure_relational" ||
      activeClientObj?.jobsMode === "relational"
  );
  const hasVirtualTabs =
    hasRelationalAccess ||
    (stage2Data?.availableTabs?.master?.length || 0) +
      (stage2Data?.availableTabs?.recon?.length || 0) +
      (stage2Data?.availableTabs?.client?.length || 0) >
      0;
  const hasMasterVirtualTabs = hasRelationalAccess || (stage2Data?.availableTabs?.master?.length || 0) > 0;
  const hasClientVirtualTabs = hasRelationalAccess || (stage2Data?.availableTabs?.client?.length || 0) > 0;
  const reconMonthTabs = sortReconMonthTabsDescending(stage2Data?.availableTabs?.recon || []);
  const hasReconVirtualTabs = reconMonthTabs.length > 0;

  const bridgedLiveClientsCount = allClients.filter(
    (c) => (c.client_mode || "supabase") === "supabase" && (c.sheetBridgeMode === "live" || c.sheetBridgeMode === "dry_run")
  ).length;
  const bridgeErrorClientsCount = allClients.filter(
    (c) => (c.client_mode || "supabase") === "supabase" && c.sheetBridgeMode && c.sheetBridgeMode !== "off" && c.sheetBridgeState?.lastError
  ).length;

  const getEffectiveClientStatus = (c) =>
    String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
  const isArchivedOrSuspendedClient = (c) =>
    ["archived", "suspended", "inactive"].includes(getEffectiveClientStatus(c));

  const activeOverviewClients = allClients.filter((c) => !isArchivedOrSuspendedClient(c));
  const hiddenArchivedSuspendedCount = allClients.length - activeOverviewClients.length;

  const visibleOverviewClients =
    overviewClientFilter === "all" ? allClients : activeOverviewClients;

  const formatFreqLabel = (val) => {
    const s = String(val || "").trim();
    if (!s || /^not used$/i.test(s)) return "—";
    return s;
  };

  const cs = stage2Data?.clockStatus || null;
  const rpcReady = Boolean(cs?.rpcReady && cs?.jobScheduled);
  const clockEnabled = cs?.enabled !== false;
  const activeAndRunning = Boolean(cs?.activeAndRunning);
  const isBusy = Boolean(activeOp);

  return (
    <div
      className="pma-page-container"
      style={{ padding: "20px 32px 72px", width: "100%", maxWidth: "100%", margin: "0 auto", boxSizing: "border-box" }}
    >
      {/* Top Header + Buttons + Client Selector */}
      <div style={cardStyle}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            gap: "16px",
            flexWrap: "wrap",
            marginBottom: "14px",
          }}
        >
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "4px", flexWrap: "wrap" }}>
              <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700, color: "#0f172a" }}>DB</h1>
              {isInitialLoading ? (
                <span
                  style={{
                    fontSize: "11px",
                    fontWeight: 600,
                    padding: "2px 9px",
                    borderRadius: "999px",
                    background: "#eff6ff",
                    color: "#1e40af",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "5px",
                  }}
                >
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                  Loading engine overview...
                </span>
              ) : s2Ready ? (
                <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                  <span
                    style={{
                      fontSize: "11px",
                      fontWeight: 600,
                      padding: "2px 9px",
                      borderRadius: "999px",
                      background: "#dcfce7",
                      color: "#166534",
                    }}
                  >
                    {`${allClients.length} clients${bridgedLiveClientsCount > 0 ? ` · ${bridgedLiveClientsCount} sheet-bridged` : ""}`}
                  </span>
                  {bridgeErrorClientsCount > 0 && (
                    <span
                      style={{
                        fontSize: "11px",
                        fontWeight: 600,
                        padding: "2px 9px",
                        borderRadius: "999px",
                        background: "#fee2e2",
                        color: "#991b1b",
                        border: "1px solid #fecaca",
                      }}
                    >
                      {`${bridgeErrorClientsCount} bridge error${bridgeErrorClientsCount === 1 ? "" : "s"}`}
                    </span>
                  )}
                </div>
              ) : null}
            </div>
            <p style={{ margin: 0, fontSize: "12.5px", color: "#64748b", lineHeight: 1.5 }}>
              Inspect Supabase relational tables, formatted comparison and client views, native syncs, Google Sheet Bridge controls, scheduler settings, and client backups.
            </p>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={() => {
                const next = !showAlertMemoryTool;
                setShowAlertMemoryTool(next);
                if (next && amEntries.length === 0) {
                  handleSearchAlertMemory();
                }
              }}
              style={{
                padding: "7px 12px",
                fontSize: "12px",
                fontWeight: 600,
                color: showAlertMemoryTool ? "#1e40af" : "#374151",
                background: showAlertMemoryTool ? "#eff6ff" : "#f9fafb",
                border: `1px solid ${showAlertMemoryTool ? "#93c5fd" : "#d1d5db"}`,
                borderRadius: "6px",
                cursor: "pointer",
              }}
            >
              {showAlertMemoryTool ? "Hide alert memory manager" : "Manage alert memory"}
            </button>

            <button
              type="button"
              onClick={handleRefresh}
              disabled={stage2Loading || isBusy}
              style={{
                padding: "7px 12px",
                fontSize: "12px",
                fontWeight: 600,
                color: "#374151",
                background: "#f9fafb",
                border: "1px solid #d1d5db",
                borderRadius: "6px",
                cursor: stage2Loading || isBusy ? "wait" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {(stage2Loading || activeOp?.key === "refresh") && (
                <Spinner size={12} color="#374151" style={{ marginRight: 0 }} />
              )}
              <span>{stage2Loading || activeOp?.key === "refresh" ? "Refreshing..." : "Refresh"}</span>
            </button>
          </div>
        </div>

        {/* Client Selector Bar */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "12px",
            background: "#eff6ff",
            border: "1px solid #bfdbfe",
            borderRadius: "8px",
            padding: "10px 14px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            <label htmlFor="db-client-select" style={{ fontSize: "12.5px", fontWeight: 700, color: "#1e3a8a" }}>
              Selected client:
            </label>
            <select
              id="db-client-select"
              value={activeClientName}
              onChange={(e) => handleSelectClient(e.target.value)}
              disabled={isInitialLoading || isBusy}
              style={{
                padding: "6px 10px",
                fontSize: "12.5px",
                fontWeight: 700,
                borderRadius: "6px",
                border: "1px solid #93c5fd",
                background: "#ffffff",
                color: "#0f172a",
                minWidth: "250px",
                cursor: isInitialLoading || isBusy ? "wait" : "pointer",
              }}
            >
              {allClients.map((c) => {
                const bridgeTag =
                  c.sheetBridgeMode === "live"
                    ? " · sheet-bridged"
                    : c.sheetBridgeMode === "dry_run"
                      ? " · bridge dry run"
                      : "";
                return (
                  <option key={c.id || c.client_name} value={c.client_name}>
                    {`${c.client_name}${bridgeTag}`}
                  </option>
                );
              })}
              {allClients.length === 0 && (
                <option value={activeClientName}>
                  {isInitialLoading ? `Loading ${activeClientName}...` : activeClientName}
                </option>
              )}
            </select>
            {stage2Loading && !isInitialLoading && (
              <span style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "12px", color: "#1d4ed8", fontWeight: 600 }}>
                <Spinner size={12} color="#1d4ed8" style={{ marginRight: 0 }} />
                Loading client state...
              </span>
            )}
          </div>

          {!isInitialLoading && (
            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
              <span
                style={{
                  padding: "3px 9px",
                  borderRadius: "999px",
                  fontSize: "11px",
                  fontWeight: 600,
                  background: "#dcfce7",
                  color: "#166534",
                  border: "1px solid #86efac",
                }}
              >
                Supabase relational
              </span>
              <span
                style={{
                  padding: "3px 9px",
                  borderRadius: "999px",
                  fontSize: "11px",
                  fontWeight: 600,
                  background:
                    activeSheetBridgeMode === "live"
                      ? "#dbeafe"
                      : activeSheetBridgeMode === "dry_run"
                        ? "#fef3c7"
                        : "#f1f5f9",
                  color:
                    activeSheetBridgeMode === "live"
                      ? "#1e40af"
                      : activeSheetBridgeMode === "dry_run"
                        ? "#92400e"
                        : "#475569",
                  border: `1px solid ${
                    activeSheetBridgeMode === "live"
                      ? "#93c5fd"
                      : activeSheetBridgeMode === "dry_run"
                        ? "#fcd34d"
                        : "#cbd5e1"
                  }`,
                }}
              >
                {activeSheetBridgeMode === "live"
                  ? "Sheet Bridge: live"
                  : activeSheetBridgeMode === "dry_run"
                    ? "Sheet Bridge: dry run"
                    : "Sheet Bridge: off"}
              </span>
            </div>
          )}
        </div>

        <AllStagesParitySuite
          activeClientName={activeClientName}
          automationCommanderSheetId={automationCommanderSheetId}
          disabled={!effectiveIsAdmin}
        />

        {/* Live Operation Progress Banner */}
        {activeOp && (
          <div
            style={{
              marginTop: "12px",
              padding: "10px 14px",
              borderRadius: "7px",
              background: "#eff6ff",
              border: "1px solid #93c5fd",
              color: "#1e3a8a",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "12px",
              fontSize: "12.5px",
              fontWeight: 600,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <Spinner size={14} color="#1d4ed8" style={{ marginRight: 0 }} />
              <span>{activeOp.label}</span>
            </div>
            <span style={{ fontFamily: "monospace", fontSize: "12px", color: "#1d4ed8" }}>
              <ElapsedTimer startedAt={activeOp.startedAt} suffix="elapsed" />
            </span>
          </div>
        )}

        {/* Completion / Error Feedback Banner */}
        {feedbackMsg && !activeOp && (
          <div
            style={{
              marginTop: "12px",
              padding: "10px 14px",
              borderRadius: "7px",
              fontSize: "12.5px",
              fontWeight: 500,
              background: feedbackMsg.type === "error" ? "#fef2f2" : "#f0fdf4",
              border: `1px solid ${feedbackMsg.type === "error" ? "#fecaca" : "#bbf7d0"}`,
              color: feedbackMsg.type === "error" ? "#991b1b" : "#166534",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px" }}>
              <div>
                <span>{feedbackMsg.text}</span>
                {feedbackMsg.durationSec && (
                  <span style={{ marginLeft: "8px", fontSize: "11px", opacity: 0.8, fontFamily: "monospace" }}>
                    ({feedbackMsg.durationSec}s)
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => setFeedbackMsg(null)}
                style={{
                  background: "none",
                  border: "none",
                  color: "inherit",
                  fontWeight: 700,
                  fontSize: "14px",
                  lineHeight: 1,
                  cursor: "pointer",
                  padding: "0 2px",
                }}
                title="Dismiss message"
              >
                ×
              </button>
            </div>
            {Array.isArray(feedbackMsg.uiAlerts) && feedbackMsg.uiAlerts.length > 0 && (
              <div
                style={{
                  marginTop: "8px",
                  padding: "8px 10px",
                  borderRadius: "6px",
                  background: "rgba(255, 255, 255, 0.75)",
                  border: "1px solid rgba(22, 101, 52, 0.2)",
                  fontSize: "12px",
                  color: "#1e293b",
                  whiteSpace: "pre-wrap",
                }}
              >
                <div style={{ fontWeight: 700, marginBottom: "3px", fontSize: "11px", color: "#475569" }}>
                  Sync script message:
                </div>
                {feedbackMsg.uiAlerts.join("\n\n")}
              </div>
            )}
          </div>
        )}

        {/* Collapsible Alert Memory Manager */}
        {showAlertMemoryTool && (
          <div
            style={{
              marginTop: "14px",
              padding: "14px",
              background: "#f8fafc",
              border: "1px solid #cbd5e1",
              borderRadius: "8px",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "8px",
                flexWrap: "wrap",
                marginBottom: "10px",
              }}
            >
              <div style={{ fontSize: "12px", color: "#475569", lineHeight: 1.5 }}>
                Deleting an entry here removes it simultaneously from <strong>Supabase</strong> (<code>alert_memory</code> &amp;{" "}
                <code>pma_tasks</code>), the legacy <strong>Automation Commander</strong> sheet (<code>AlertMemory</code>),
                and the <strong>Upstash Redis</strong> cache.
              </div>
              <button
                type="button"
                onClick={handleFlushAlertMemoryCache}
                disabled={amFlushing}
                style={{
                  padding: "5px 10px",
                  fontSize: "11px",
                  fontWeight: 600,
                  color: "#334155",
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  cursor: amFlushing ? "wait" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                }}
              >
                {amFlushing && <Spinner size={11} color="#334155" style={{ marginRight: 0 }} />}
                <span>{amFlushing ? "Flushing cache..." : "Flush alert memory cache"}</span>
              </button>
            </div>

            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", marginBottom: "10px" }}>
              <DeferredSearchInput
                type="text"
                value={amQuery}
                onChange={(e) => setAmQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleSearchAlertMemory(e.target.value);
                }}
                debounceMs={0}
                showClearButton
                placeholder="Search by client, invoice/job ref, summary, or fingerprint hash..."
                style={{
                  flex: "1 1 240px",
                  padding: "7px 10px",
                  fontSize: "12px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#fff",
                }}
              />
              <select
                value={amStatusFilter}
                onChange={(e) => {
                  setAmStatusFilter(e.target.value);
                  handleSearchAlertMemory(amQuery, e.target.value);
                }}
                style={{
                  padding: "7px 10px",
                  fontSize: "12px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#fff",
                }}
              >
                <option value="handled_only">Handled only (ignored / accepted / task)</option>
                <option value="all">All statuses (including cached)</option>
                <option value="ignored">Ignored</option>
                <option value="accepted">Accepted</option>
                <option value="task">Task</option>
                <option value="cached">Cached</option>
              </select>
              <button
                type="button"
                onClick={() => handleSearchAlertMemory()}
                disabled={amLoading}
                style={{
                  padding: "7px 14px",
                  fontSize: "12px",
                  fontWeight: 600,
                  borderRadius: "6px",
                  border: "none",
                  background: "#1a56db",
                  color: "#fff",
                  cursor: amLoading ? "wait" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                }}
              >
                {amLoading && <Spinner size={11} color="#fff" style={{ marginRight: 0 }} />}
                <span>{amLoading ? "Searching..." : "Search"}</span>
              </button>
            </div>

            <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", marginBottom: "12px" }}>
              <input
                type="text"
                value={amManualHash}
                onChange={(e) => setAmManualHash(e.target.value)}
                placeholder="Or paste a fingerprint_hash to delete from sheet & cache..."
                style={{
                  flex: "1 1 220px",
                  padding: "6px 10px",
                  fontSize: "12px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#fff",
                  fontFamily: "monospace",
                }}
              />
              <button
                type="button"
                disabled={!amManualHash.trim() || Boolean(amDeletingHash)}
                onClick={() => handleDeleteAlertMemory(amManualHash)}
                style={{
                  padding: "6px 12px",
                  fontSize: "11px",
                  fontWeight: 600,
                  borderRadius: "6px",
                  border: "1px solid #fecaca",
                  background: !amManualHash.trim() ? "#f1f5f9" : "#fef2f2",
                  color: !amManualHash.trim() ? "#94a3b8" : "#dc2626",
                  cursor: !amManualHash.trim() ? "not-allowed" : "pointer",
                }}
              >
                Delete hash everywhere
              </button>
            </div>

            <div
              style={{
                maxHeight: "260px",
                overflowY: "auto",
                border: "1px solid #e2e8f0",
                borderRadius: "6px",
                background: "#fff",
              }}
            >
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11px" }}>
                <thead>
                  <tr style={{ background: "#f1f5f9", textAlign: "left", borderBottom: "1px solid #e2e8f0" }}>
                    <th style={{ padding: "8px 10px", color: "#475569" }}>Hash</th>
                    <th style={{ padding: "8px 10px", color: "#475569" }}>Client</th>
                    <th style={{ padding: "8px 10px", color: "#475569" }}>Type</th>
                    <th style={{ padding: "8px 10px", color: "#475569" }}>Status</th>
                    <th style={{ padding: "8px 10px", color: "#475569" }}>Summary / reason</th>
                    <th style={{ padding: "8px 10px", color: "#475569", textAlign: "right" }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {amLoading && amEntries.length === 0 && (
                    <tr>
                      <td colSpan={6} style={{ padding: "16px", textAlign: "center", color: "#475569" }}>
                        <Spinner size={13} color="#1a56db" /> Loading alert memory entries...
                      </td>
                    </tr>
                  )}
                  {amEntries.map((entry) => (
                    <tr key={entry.fingerprintHash} style={{ borderBottom: "1px solid #f1f5f9" }}>
                      <td style={{ padding: "7px 10px", fontFamily: "monospace", color: "#334155" }}>
                        {entry.fingerprintHash}
                      </td>
                      <td style={{ padding: "7px 10px", fontWeight: 600, color: "#0f172a" }}>{entry.clientName}</td>
                      <td style={{ padding: "7px 10px", color: "#475569" }}>{entry.alertType}</td>
                      <td style={{ padding: "7px 10px" }}>
                        <span
                          style={{
                            padding: "2px 6px",
                            borderRadius: "4px",
                            fontWeight: 600,
                            background: entry.status === "cached" ? "#f1f5f9" : "#dbeafe",
                            color: entry.status === "cached" ? "#475569" : "#1e40af",
                          }}
                        >
                          {entry.status}
                        </span>
                      </td>
                      <td style={{ padding: "7px 10px", color: "#334155", maxWidth: "280px" }}>
                        <div
                          style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                          title={entry.alertSummary}
                        >
                          {entry.alertSummary || "—"}
                        </div>
                        {entry.ignoreReason && (
                          <div style={{ color: "#64748b", fontSize: "10px" }}>Note: {entry.ignoreReason}</div>
                        )}
                      </td>
                      <td style={{ padding: "7px 10px", textAlign: "right" }}>
                        <button
                          type="button"
                          disabled={amDeletingHash === entry.fingerprintHash}
                          onClick={() => handleDeleteAlertMemory(entry.fingerprintHash)}
                          style={{
                            padding: "4px 8px",
                            fontSize: "11px",
                            fontWeight: 600,
                            borderRadius: "4px",
                            border: "1px solid #fecaca",
                            background: "#fef2f2",
                            color: "#dc2626",
                            cursor: amDeletingHash === entry.fingerprintHash ? "wait" : "pointer",
                          }}
                        >
                          {amDeletingHash === entry.fingerprintHash ? "Deleting..." : "Delete"}
                        </button>
                      </td>
                    </tr>
                  ))}
                  {!amLoading && amEntries.length === 0 && (
                    <tr>
                      <td colSpan={6} style={{ padding: "14px", textAlign: "center", color: "#94a3b8" }}>
                        No matching alert memory entries found.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Initial Full-Screen Loading Skeleton */}
      {isInitialLoading ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
          {[
            "Manage client",
            "Client overview",
            "Google Sheet Bridge",
            `Supabase ${formatCronScheduleLabel(cs?.schedule).adjective} cron scheduler`,
            "Client backups & granular restore",
          ].map((secTitle) => (
            <div key={secTitle} style={cardStyle}>
              <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "12px" }}>
                <Spinner size={14} color="#0047AB" style={{ marginRight: 0 }} />
                <span style={{ fontSize: "14px", fontWeight: 700, color: "#334155" }}>
                  Loading {secTitle.toLowerCase()}...
                </span>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "10px" }}>
                <div style={{ height: "34px", background: "#f1f5f9", borderRadius: "6px", border: "1px solid #e2e8f0" }} />
                <div style={{ height: "34px", background: "#f1f5f9", borderRadius: "6px", border: "1px solid #e2e8f0" }} />
                <div style={{ height: "34px", background: "#f1f5f9", borderRadius: "6px", border: "1px solid #e2e8f0" }} />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <>
          <DbViewCoreSections
            ctx={{
              user,
              activeAndRunning,
              activeClientName,
              activeClientObj,
              activeClientPortalMode,
              activeOp,
              activeOverviewClients,
              activeSheetBridgeMode,
              activeSheetBridgeState,
              allClients,
              bridgedLiveClientsCount,
              clockEnabled,
              cs,
              formatFreqLabel,
              getEffectiveClientStatus,
              handleAmdAction,
              handleNativeSync,
              handlePushSupabaseToSheet,
              handleSeedClientSheet,
              handleSelectClient,
              handleSetClockEnabled,
              handleSetClockSchedule,
              handleSetSheetBridgeMode,
              handleSheetBridgeSync,
              handleTriggerClockNow,
              handleVerifySheetParity,
              hasClientVirtualTabs,
              hasMasterVirtualTabs,
              hasRealClientSheet,
              hasReconVirtualTabs,
              hasVirtualTabs,
              hiddenArchivedSuspendedCount,
              isArchivedOrSuspendedClient,
              isBusy,
              overviewClientFilter,
              parityReport,
              reconMonthTabs,
              rpcReady,
              s2Ready,
              setClientSheetModalOpen,
              setClientSheetModalTab,
              setComparisonModalOpen,
              setComparisonModalTab,
              setInspectorInitialRole,
              setInspectorOpen,
              setOverviewClientFilter,
              setParityReport,
              setReconModalOpen,
              setRelationalInspectorOpen,
              setRelationalInspectorTab,
              setTimeCompModalOpen,
              visibleOverviewClients,
            }}
          />

          {/* Client workbook backups & granular restore */}
          {s2Ready && (
            <div style={cardStyle}>
              <SupabaseBackupManagerPanel
                activeClientName={activeClientName}
                automationCommanderSheetId={automationCommanderSheetId}
                availableTabs={stage2Data?.availableTabs || { master: [], recon: [], client: [] }}
                onFeedback={(msg) => {
                  setFeedbackMsg(msg);
                  if (msg?.text) showToast({ type: msg.type, text: msg.text });
                }}
                onAfterRestore={(newStatus) => {
                  if (newStatus) setStage2Data(newStatus);
                }}
              />
            </div>
          )}
        </>
      )}

      {/* Floating Bottom-Right Live Feedback Toast */}
      {(activeOp || toastMsg) && (
        <div
          style={{
            position: "fixed",
            bottom: "20px",
            right: "24px",
            zIndex: 9000,
            maxWidth: "420px",
            padding: "11px 14px",
            borderRadius: "9px",
            boxShadow: "0 12px 28px rgba(15, 23, 42, 0.22)",
            background: activeOp
              ? "#0f172a"
              : toastMsg?.type === "error"
                ? "#7f1d1d"
                : "#065f46",
            color: "#ffffff",
            fontSize: "12.5px",
            fontWeight: 500,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            {activeOp && <Spinner size={13} color="#93c5fd" style={{ marginRight: 0 }} />}
            <span>
              {activeOp
                ? <>{activeOp.label} <ElapsedTimer startedAt={activeOp.startedAt} wrapParens /></>
                : toastMsg?.text}
            </span>
          </div>
          {!activeOp && toastMsg && (
            <button
              type="button"
              onClick={() => setToastMsg(null)}
              style={{
                background: "none",
                border: "none",
                color: "#ffffff",
                opacity: 0.85,
                cursor: "pointer",
                fontSize: "14px",
                fontWeight: 700,
                padding: 0,
                lineHeight: 1,
              }}
            >
              ×
            </button>
          )}
        </div>
      )}

      {/* Direct Supabase Database & Bridge Inspector Modal */}
      {relationalInspectorOpen && (
        <AdminRelationalInspectorModal
          isOpen={relationalInspectorOpen}
          onClose={() => setRelationalInspectorOpen(false)}
          clientName={activeClientName}
          initialTab={relationalInspectorTab}
        />
      )}

      {/* Workbook & Logs Inspector Modal */}
      {inspectorOpen && (
        <AdminWorkbookInspectorModal
          isOpen={inspectorOpen}
          onClose={() => setInspectorOpen(false)}
          clientName={activeClientName}
          availableTabs={stage2Data?.availableTabs || { master: [], recon: [], client: [] }}
          initialSheetRole={inspectorInitialRole}
        />
      )}

      {/* Formatted Comparison Sheet Modal (InvComp / DirComp / CRMComp) */}
      {comparisonModalOpen && (
        <MasterComparisonSheetModal
          isOpen={comparisonModalOpen}
          onClose={() => setComparisonModalOpen(false)}
          clientName={activeClientName}
          initialTab={comparisonModalTab}
          onAfterMutate={(resData) => {
            if (resData?.status) setStage2Data(resData.status);
          }}
        />
      )}

      {/* Formatted Client Sheet Modal (Confirmed / Pipeline / Cash / NBtoFind / Outgoings / Salaries / Budget) */}
      {clientSheetModalOpen && (
        <ClientSheetModal
          isOpen={clientSheetModalOpen}
          onClose={() => setClientSheetModalOpen(false)}
          clientName={activeClientName}
          initialTab={clientSheetModalTab}
          onAfterMutate={(resData) => {
            invalidateComparisonModalCache(activeClientName);
            if (resData?.status) setStage2Data(resData.status);
          }}
        />
      )}

      {/* Formatted Recon Sheet Modal (Monthly YYMM tabs, newest on the left) */}
      {reconModalOpen && (
        <ReconSheetModal
          isOpen={reconModalOpen}
          onClose={() => setReconModalOpen(false)}
          clientName={activeClientName}
          reconTabs={reconMonthTabs}
          initialTab={reconMonthTabs[0] || ""}
          onAfterMutate={(resData) => {
            if (resData?.status) setStage2Data(resData.status);
          }}
        />
      )}

      {/* Formatted TimeComp Sheet Modal */}
      {timeCompModalOpen && (
        <TimeCompSheetModal
          isOpen={timeCompModalOpen}
          onClose={() => setTimeCompModalOpen(false)}
          clientName={activeClientName}
          onAfterMutate={(resData) => {
            if (resData?.status) setStage2Data(resData.status);
          }}
        />
      )}
    </div>
  );
}
