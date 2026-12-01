import React, { useState, useEffect, useCallback, useRef } from "react";
import dynamic from "next/dynamic";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import {
  prefetchComparisonTab,
  invalidateComparisonModalCache,
  prefetchClientSheetTab,
  invalidateClientSheetModalCache,
  prefetchReconSheetTab,
  invalidateReconSheetModalCache,
  prefetchTimeCompTab,
  invalidateTimeCompModalCache,
} from "../utils/sheetModalCache";
import { CLIENT_SHEET_TABS, CLIENT_SHEET_SPECS } from "../utils/clientSheetSpecs";
import { sortReconMonthTabsDescending } from "../utils/reconSheetSpecs";
import SupabaseBackupManagerPanel from "./SupabaseBackupManagerPanel";
import AllStagesParitySuite from "./AllStagesParitySuite";

const AdminWorkbookInspectorModal = dynamic(() => import("./AdminWorkbookInspectorModal"), { ssr: false });
const MasterComparisonSheetModal = dynamic(() => import("./MasterComparisonSheetModal"), { ssr: false });
const ClientSheetModal = dynamic(() => import("./ClientSheetModal"), { ssr: false });
const ReconSheetModal = dynamic(() => import("./ReconSheetModal"), { ssr: false });
const TimeCompSheetModal = dynamic(() => import("./TimeCompSheetModal"), { ssr: false });

const SYNC_BUTTONS = [
  { type: "recompute", label: "Recompute comparisons" },
  { type: "invoice", label: "Run invoice sync" },
  { type: "expense", label: "Run expense sync" },
  { type: "crm", label: "Run CRM sync" },
  { type: "all", label: "Run full sync" },
];

const AMD_BUTTONS = [
  { amdAction: "pull_invoices", label: "Pull invoices" },
  { amdAction: "pull_expenses", label: "Pull expenses" },
  { amdAction: "pull_crm", label: "Pull CRM" },
  { amdAction: "pull_pl", label: "Pull P&L" },
  { amdAction: "expenses_gap_check", label: "Run expenses gap check" },
  { amdAction: "invoices_gap_check", label: "Run invoices gap check" },
  { amdAction: "retainer_fix", label: "Run retainer fix" },
  { amdAction: "pull_outgoings_notes", label: "Pull outgoings notes" },
];

const CLOCK_SCHEDULE_OPTIONS = [
  { value: "* * * * *", label: "Every 1 min" },
  { value: "*/2 * * * *", label: "Every 2 mins" },
  { value: "*/5 * * * *", label: "Every 5 mins" },
  { value: "*/10 * * * *", label: "Every 10 mins" },
  { value: "*/15 * * * *", label: "Every 15 mins" },
  { value: "*/30 * * * *", label: "Every 30 mins" },
];

function formatCronScheduleLabel(schedule) {
  const s = String(schedule || "").trim();
  if (s === "* * * * *" || s === "*/1 * * * *") {
    return { adjective: "1-minute", interval: "every 1 min" };
  }
  const everyMins = s.match(/^\*\/(\d+)\s+\*\s+\*\s+\*\s+\*$/);
  if (everyMins) {
    const n = Number(everyMins[1]);
    return { adjective: `${n}-minute`, interval: `every ${n} min${n === 1 ? "" : "s"}` };
  }
  const everyHours = s.match(/^0\s+\*\/(\d+)\s+\*\s+\*\s+\*$/);
  if (everyHours) {
    const n = Number(everyHours[1]);
    return { adjective: `${n}-hour`, interval: `every ${n} hour${n === 1 ? "" : "s"}` };
  }
  if (s) {
    return { adjective: "scheduled", interval: s };
  }
  return { adjective: "10-minute", interval: "every 10 mins" };
}

function formatTimestamp(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function formatParityValue(val) {
  if (val === "" || val === null || val === undefined) return "blank";
  if (typeof val === "number" && Number.isFinite(val)) {
    const sign = val < 0 ? "-" : "";
    const abs = Math.abs(val);
    return `${sign}£${abs.toLocaleString("en-GB", {
      minimumFractionDigits: Number.isInteger(abs) ? 0 : 2,
      maximumFractionDigits: 2,
    })}`;
  }
  return String(val);
}

const cardStyle = {
  background: "#ffffff",
  borderRadius: "10px",
  padding: "18px 20px",
  marginBottom: "16px",
  boxShadow: "0 1px 4px rgba(15, 23, 42, 0.05)",
  border: "1px solid #e2e8f0",
};

const actionBtnBase = {
  padding: "7px 12px",
  fontSize: "12px",
  fontWeight: 600,
  borderRadius: "6px",
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  color: "#1e293b",
  display: "inline-flex",
  alignItems: "center",
  gap: "6px",
  transition: "all 0.12s ease",
};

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
  const [overviewClientFilter, setOverviewClientFilter] = useState("active_migrated");
  const [stage2Data, setStage2Data] = useState(null);
  const [stage2Loading, setStage2Loading] = useState(true);
  const [parityReport, setParityReport] = useState(null);
  const [relationalParityReport, setRelationalParityReport] = useState(null);
  const [relationalInputsParityReport, setRelationalInputsParityReport] = useState(null);
  const [relationalInputsReadParityReport, setRelationalInputsReadParityReport] = useState(null);
  const [relationalMasterParityReport, setRelationalMasterParityReport] = useState(null);
  const [relationalMasterReadParityReport, setRelationalMasterReadParityReport] = useState(null);
  const [relationalReconParityReport, setRelationalReconParityReport] = useState(null);
  const [relationalReconReadParityReport, setRelationalReconReadParityReport] = useState(null);
  const [relationalFinancialsParityReport, setRelationalFinancialsParityReport] = useState(null);
  const [relationalFinancialsReadParityReport, setRelationalFinancialsReadParityReport] = useState(null);
  const [nativeClientCalcParityReport, setNativeClientCalcParityReport] = useState(null);
  const [nativeMasterCompParityReport, setNativeMasterCompParityReport] = useState(null);
  const [nativeConnectorsParityReport, setNativeConnectorsParityReport] = useState(null);
  const [nativeConnectorsMockReport, setNativeConnectorsMockReport] = useState(null);
  const [nativeSyncParityReport, setNativeSyncParityReport] = useState(null);
  const [nativeSyncReplayReport, setNativeSyncReplayReport] = useState(null);
  const [gridReadinessReport, setGridReadinessReport] = useState(null);
  const [gridRetirementResult, setGridRetirementResult] = useState(null);
  const [accountingInvariantsReport, setAccountingInvariantsReport] = useState(null);
  const [phase7aParityReport, setPhase7aParityReport] = useState(null);
  const [phase7bParityReport, setPhase7bParityReport] = useState(null);
  const [phase7cParityReport, setPhase7cParityReport] = useState(null);
  const [phase7dParityReport, setPhase7dParityReport] = useState(null);
  const [phase7dCompactResult, setPhase7dCompactResult] = useState(null);
  const [phase7eParityReport, setPhase7eParityReport] = useState(null);
  const [phase8aBackfillResult, setPhase8aBackfillResult] = useState(null);
  const [phase8aParityReport, setPhase8aParityReport] = useState(null);
  const [phase8dParityReport, setPhase8dParityReport] = useState(null);
  const [phase8eParityReport, setPhase8eParityReport] = useState(null);
  const [phase8fParityReport, setPhase8fParityReport] = useState(null);
  const [phase8PromoteResult, setPhase8PromoteResult] = useState(null);
  const [phase7PruneResult, setPhase7PruneResult] = useState(null);
  const [copied0012Sql, setCopied0012Sql] = useState(false);
  const [copied0013Sql, setCopied0013Sql] = useState(false);
  const [copied0014Sql, setCopied0014Sql] = useState(false);
  const [copied0015Sql, setCopied0015Sql] = useState(false);
  const [copied0016Sql, setCopied0016Sql] = useState(false);
  const [copied0017Sql, setCopied0017Sql] = useState(false);
  const [copied0018Sql, setCopied0018Sql] = useState(false);
  const [copied0019Sql, setCopied0019Sql] = useState(false);
  const [copied0020Sql, setCopied0020Sql] = useState(false);
  const [copied0023Sql, setCopied0023Sql] = useState(false);
  const [copied0024Sql, setCopied0024Sql] = useState(false);
  const [copied0025Sql, setCopied0025Sql] = useState(false);
  const [copied0026Sql, setCopied0026Sql] = useState(false);
  const [copied0027Sql, setCopied0027Sql] = useState(false);
  const [copied0028Sql, setCopied0028Sql] = useState(false);
  const [copied0029Sql, setCopied0029Sql] = useState(false);

  // Live operation progress & feedback state
  const [activeOp, setActiveOp] = useState(null); // { key, label, startedAt }
  const [elapsedMs, setElapsedMs] = useState(0);
  const [feedbackMsg, setFeedbackMsg] = useState(null);
  const [toastMsg, setToastMsg] = useState(null);
  const toastTimerRef = useRef(null);

  // Alert memory & tools panel state
  const [showAlertMemoryTool, setShowAlertMemoryTool] = useState(false);
  const [showToolsMenu, setShowToolsMenu] = useState(false);
  const [amQuery, setAmQuery] = useState("");
  const [amStatusFilter, setAmStatusFilter] = useState("handled_only");
  const [amEntries, setAmEntries] = useState([]);
  const [amLoading, setAmLoading] = useState(false);
  const [amDeletingHash, setAmDeletingHash] = useState("");
  const [amManualHash, setAmManualHash] = useState("");
  const [amFlushing, setAmFlushing] = useState(false);

  // Inspector & Formatted Comparison / Client Sheet modals
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorInitialRole, setInspectorInitialRole] = useState("master");
  const [comparisonModalOpen, setComparisonModalOpen] = useState(false);
  const [comparisonModalTab, setComparisonModalTab] = useState("InvComp");
  const [clientSheetModalOpen, setClientSheetModalOpen] = useState(false);
  const [clientSheetModalTab, setClientSheetModalTab] = useState("Confirmed");
  const [reconModalOpen, setReconModalOpen] = useState(false);
  const [timeCompModalOpen, setTimeCompModalOpen] = useState(false);

  // Elapsed timer tick while an async operation is running
  useEffect(() => {
    if (!activeOp?.startedAt) {
      setElapsedMs(0);
      return;
    }
    setElapsedMs(Date.now() - activeOp.startedAt);
    const id = setInterval(() => {
      setElapsedMs(Date.now() - activeOp.startedAt);
    }, 200);
    return () => clearInterval(id);
  }, [activeOp]);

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

  const handleMigrateClient = (clientOverride) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : selectedClient;
    runTrackedOperation("migrate", `Syncing ${targetClient} Master & Recon to Supabase...`, async () => {
      const res = await fetch("/api/pma/master-engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "migrate_client",
          clientName: targetClient,
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Client migration failed.");
      if (data.status) setStage2Data(data.status);
      const s = data.summary || {};
      return {
        type: "success",
        text: `Synced ${targetClient} Master (${s.masterTabsSynced || 0} master tabs, ${s.invoicesCount || 0} invoices, ${s.directCostsCount || 0} direct costs) & Recon (${s.reconTabsSynced || 0} recon tabs, ${s.reconItemsCount || 0} items) to Supabase.`,
      };
    });
  };

  const handleMaterialize = (restore = false, clientOverride) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : selectedClient;
    const opLabel = restore
      ? `Restoring IMPORTRANGE formulas on ${targetClient} Client Sheet...`
      : `Removing Master IMPORTRANGE links on ${targetClient} Client Sheet...`;
    runTrackedOperation(restore ? "restore_ir" : "materialize", opLabel, async () => {
      const res = await fetch("/api/pma/master-engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: restore ? "restore_client_importranges" : "materialize_client_sheet",
          clientName: targetClient,
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Operation failed.");
      if (data.status) setStage2Data(data.status);
      return {
        type: "success",
        text: restore
          ? `Restored ${data.restoredRangesCount || 0} original IMPORTRANGE formulas on ${targetClient} Client Sheet.`
          : `Removed ${data.materializedRangesCount || 0} Master IMPORTRANGE links on ${targetClient} Client Sheet (original formulas backed up in Supabase).`,
      };
    });
  };

  const handleSetMasterMode = (targetMode, clientOverride) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : selectedClient;
    const modeLabel = targetMode === "supabase" ? "Supabase engine" : "Google Sheets";
    runTrackedOperation(`master_mode_${targetMode}`, `Switching ${targetClient} Master & Recon engine to ${modeLabel}...`, async () => {
      const res = await fetch("/api/pma/master-engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_master_mode",
          clientName: targetClient,
          masterMode: targetMode,
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Could not switch master mode.");
      if (data.status) setStage2Data(data.status);
      return {
        type: "success",
        text: `Switched ${targetClient} Master & Recon engine to ${targetMode === "supabase" ? "Supabase engine" : "Google Sheets (legacy)"}.`,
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

  const handleSetClientMode = (targetMode, clientOverride) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : selectedClient;
    const modeLabel = targetMode === "supabase" ? "Supabase engine" : "Google Sheets";
    runTrackedOperation(`client_mode_${targetMode}`, `Switching ${targetClient} Client Portal engine to ${modeLabel}...`, async () => {
      const res = await fetch("/api/pma/master-engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_client_mode",
          clientName: targetClient,
          clientMode: targetMode,
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Could not switch client portal mode.");
      if (data.status) setStage2Data(data.status);
      return {
        type: "success",
        text: `Switched ${targetClient} Client Portal engine to ${targetMode === "supabase" ? "Supabase engine" : "Google Sheets (legacy)"}.`,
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

  const handleBackfillRelationalJobs = (allClients = false, clientOverride) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : selectedClient;
    runTrackedOperation(
      allClients ? "rel_jobs_backfill_all" : "rel_jobs_backfill_one",
      allClients
        ? "Backfilling relational jobs, invoices & retainers across all clients..."
        : `Backfilling relational jobs for ${targetClient}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "backfill_relational_jobs",
            allClients,
            clientName: targetClient,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Relational backfill failed.");
        if (data.status) setStage2Data(data.status);
        const s = data.summary || {};
        if (allClients) {
          return {
            type: s.errorCount > 0 ? "info" : "success",
            text: `Backfilled ${s.succeededCount || 0} of ${s.totalClients || 0} client(s) into relational jobs tables${s.errorCount ? ` (${s.errorCount} error(s))` : ""}.`,
          };
        }
        return {
          type: "success",
          text: `Backfilled ${targetClient}: ${s.confirmedJobsCount || 0} confirmed, ${s.pipelineJobsCount || 0} pipeline jobs (${s.invoicesCount || 0} invoices, ${s.expensesCount || 0} expenses).`,
        };
      }
    );
  };

  const handleVerifyRelationalParity = (allClients = true) => {
    runTrackedOperation(
      "rel_jobs_parity",
      "Verifying relational jobs round-trip & DB parity across clients...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_relational_jobs_parity",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Relational parity check failed.");
        const r = data.parityReport || {};
        setRelationalParityReport(r);
        return {
          type: (r.errorClientsCount || 0) > 0 || (r.mismatchClientsCount || 0) > 0 ? "info" : "success",
          text: `Checked ${r.clientsChecked || 0} client(s): ${r.matchedClientsCount || 0} matched 100%, ${r.mismatchClientsCount || 0} mismatch(es).`,
        };
      }
    );
  };

  const handleSetClientJobsMode = (nextMode, clientOverride) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : selectedClient;
    runTrackedOperation(
      `set_jobs_mode_${nextMode}`,
      `Switching ${targetClient} jobs engine to ${nextMode === "relational" ? "relational SQL" : "virtual grid"}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_jobs_mode",
            clientName: targetClient,
            jobsMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update client jobs mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} jobs engine mode to ${nextMode}.`,
        };
      }
    );
  };

  const handleSetClientJobsReadMode = (nextMode, clientOverride) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : selectedClient;
    runTrackedOperation(
      `set_jobs_read_mode_${nextMode}`,
      `Switching ${targetClient} jobs reads to ${nextMode === "relational" ? "direct relational SQL" : "grid parser"}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_jobs_read_mode",
            clientName: targetClient,
            jobsReadMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update client jobs read mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} jobs read source to ${nextMode}.`,
        };
      }
    );
  };

  const handleVerifyRelationalReadParity = (allClients = true) => {
    runTrackedOperation(
      "rel_jobs_read_parity",
      "Verifying direct relational read payload parity across PMA & Portal...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_relational_jobs_read_parity",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Read payload parity check failed.");
        const r = data.parityReport || {};
        return {
          type: (r.errorClientsCount || 0) > 0 || (r.mismatchClientsCount || 0) > 0 ? "info" : "success",
          text: `Read parity verified across ${r.clientsChecked || 0} client(s): ${r.matchedClientsCount || 0} matched 100%, ${r.mismatchClientsCount || 0} mismatch(es).`,
        };
      }
    );
  };

  const handleBackfillRelationalInputs = (allClients = false, clientOverride) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : selectedClient;
    runTrackedOperation(
      allClients ? "rel_inputs_backfill_all" : "rel_inputs_backfill_one",
      allClients
        ? "Backfilling relational operating inputs across all clients..."
        : `Backfilling relational operating inputs for ${targetClient}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "backfill_relational_inputs",
            allClients,
            clientName: targetClient,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Relational operating inputs backfill failed.");
        if (data.status) setStage2Data(data.status);
        const s = data.summary || {};
        if (allClients) {
          return {
            type: s.errorCount > 0 ? "info" : "success",
            text: `Backfilled ${s.succeededCount || 0} of ${s.totalClients || 0} client(s) into Phase 3 operating input tables${s.errorCount ? ` (${s.errorCount} error(s))` : ""}.`,
          };
        }
        return {
          type: "success",
          text: `Backfilled ${targetClient}: ${s.employeesCount || 0} employees, ${s.outgoingItemsCount || 0} outgoing items, ${s.contractorEntriesCount || 0} contractor entries, ${s.budgetItemsCount || 0} budget lines, ${s.cashAdjustmentsCount || 0} cash adjustments.`,
        };
      }
    );
  };

  const handleVerifyRelationalInputsParity = (allClients = true) => {
    runTrackedOperation(
      "rel_inputs_parity",
      "Verifying relational operating inputs round-trip & DB parity across clients...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_relational_inputs_parity",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Relational operating inputs parity check failed.");
        const r = data.parityReport || {};
        setRelationalInputsParityReport(r);
        return {
          type: (r.errorClientsCount || 0) > 0 || (r.mismatchClientsCount || 0) > 0 ? "info" : "success",
          text: `Checked ${r.clientsChecked || 0} client(s): ${r.matchedClientsCount || 0} matched 100%, ${r.mismatchClientsCount || 0} mismatch(es).`,
        };
      }
    );
  };

  const handleSetClientInputsMode = (nextMode, clientOverride) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : selectedClient;
    runTrackedOperation(
      `set_inputs_mode_${nextMode}`,
      `Switching ${targetClient} operating inputs engine to ${nextMode === "relational" ? "relational SQL" : "virtual grid"}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_inputs_mode",
            clientName: targetClient,
            inputsMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update client inputs mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} operating inputs mode to ${nextMode}.`,
        };
      }
    );
  };

  const handleVerifyRelationalInputsReadParity = (allClients = true) => {
    runTrackedOperation(
      "rel_inputs_read_parity",
      "Verifying pure-relational operating inputs read payload parity across PMA & Portal...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_relational_inputs_read_parity",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Read payload parity check failed.");
        const r = data.parityReport || {};
        setRelationalInputsReadParityReport(r);
        return {
          type: (r.errorClientsCount || 0) > 0 || (r.mismatchClientsCount || 0) > 0 ? "info" : "success",
          text: `Operating inputs read parity verified across ${r.clientsChecked || 0} client(s): ${r.matchedClientsCount || 0} matched 100%, ${r.mismatchClientsCount || 0} mismatch(es).`,
        };
      }
    );
  };

  const handleSetClientInputsReadMode = (nextMode, clientOverride) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : selectedClient;
    runTrackedOperation(
      `set_inputs_read_mode_${nextMode}`,
      `Switching ${targetClient} operating inputs read source to ${nextMode === "relational" ? "pure relational SQL" : "virtual grid"}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_inputs_read_mode",
            clientName: targetClient,
            inputsReadMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update client inputs read mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} operating inputs read source to ${nextMode}.`,
        };
      }
    );
  };

  const handleBackfillRelationalMaster = (allClients = false, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      allClients ? "backfill_master_all" : `backfill_master_${targetClient}`,
      allClients
        ? "Backfilling relational Master ingestion & comparison tables across all clients..."
        : `Backfilling relational Master ingestion & comparison tables for ${targetClient}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "backfill_relational_master",
            allClients,
            clientName: targetClient,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 4 relational master backfill failed.");
        if (data.status) setStage2Data(data.status);
        const s = data.summary || {};
        return {
          type: "success",
          text: allClients
            ? `Backfilled Phase 4 master tables across ${s.clientsProcessed || 0} client(s) (${s.invoicesCount || 0} invoices, ${s.directCostsCount || 0} direct costs, ${s.plLinesCount || 0} P&L lines, ${s.crmDealsCount || 0} CRM deals, ${s.timeEntriesCount || 0} time entries).`
            : `Backfilled ${targetClient}: ${s.counts?.invoices ?? 0} invoices, ${s.counts?.directCosts ?? 0} direct costs, ${s.counts?.plLines ?? 0} P&L lines, ${s.counts?.crmDeals ?? 0} CRM deals, ${s.counts?.timeEntries ?? 0} time entries.`,
        };
      }
    );
  };

  const handleVerifyRelationalMasterParity = (allClients = true) => {
    runTrackedOperation(
      "rel_master_parity",
      "Checking 100% parity across all 8 Phase 4 Master ingestion tabs...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_relational_master_parity",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 4 master parity check failed.");
        const r = data.parityReport || {};
        setRelationalMasterParityReport(r);
        return {
          type: (r.errorClientsCount || 0) > 0 || (r.mismatchClientsCount || 0) > 0 ? "info" : "success",
          text: `Checked ${r.clientsChecked || 0} client(s): ${r.matchedClientsCount || 0} matched 100%, ${r.mismatchClientsCount || 0} mismatch(es).`,
        };
      }
    );
  };

  const handleSetClientMasterIngestionMode = (nextMode, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      `set_master_ingestion_mode_${nextMode}`,
      `Switching ${targetClient} Master ingestion engine to ${nextMode === "relational" ? "relational SQL" : "virtual grid"}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_master_ingestion_mode",
            clientName: targetClient,
            masterIngestionMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update Master ingestion mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} Master ingestion mode to ${nextMode}.`,
        };
      }
    );
  };

  const handleVerifyRelationalMasterReadParity = (allClients = true) => {
    runTrackedOperation(
      "rel_master_read_parity",
      "Verifying SQL comparison & config tab reconstruction parity (InvComp, DirComp, PLComp, CRMList, CRMComp, TimeComp)...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_relational_master_read_parity",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 4 comparison read parity check failed.");
        const r = data.parityReport || {};
        setRelationalMasterReadParityReport(r);
        return {
          type: (r.errorClientsCount || 0) > 0 || (r.mismatchClientsCount || 0) > 0 ? "info" : "success",
          text: `Comparison SQL read parity verified across ${r.clientsChecked || 0} client(s): ${r.matchedClientsCount || 0} matched 100%, ${r.mismatchClientsCount || 0} mismatch(es).`,
        };
      }
    );
  };

  const handleSetClientMasterReadMode = (nextMode, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      `set_master_read_mode_${nextMode}`,
      `Switching ${targetClient} Master comparison & ingestion read source to ${nextMode === "relational" ? "relational SQL" : "virtual grid"}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_master_read_mode",
            clientName: targetClient,
            masterReadMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update Master read mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} Master read source to ${nextMode}.`,
        };
      }
    );
  };

  const handleBackfillRelationalRecon = (allClients = false, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      allClients ? "backfill_recon_all" : `backfill_recon_${targetClient}`,
      allClients
        ? "Backfilling relational bank reconciliation tables across all clients..."
        : `Backfilling relational bank reconciliation tables for ${targetClient}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "backfill_relational_recon",
            allClients,
            clientName: targetClient,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 4C relational recon backfill failed.");
        if (data.status) setStage2Data(data.status);
        const s = data.summary || {};
        return {
          type: "success",
          text: allClients
            ? `Backfilled Phase 4C bank recon across ${s.clientsProcessed || 0} client(s) (${s.periodsCount || 0} periods, ${(s.reconciledItemsCount || 0) + (s.unreconciledItemsCount || 0)} items, ${s.learningRulesCount || 0} learning entries).`
            : `Backfilled ${targetClient}: ${s.periodsCount ?? 0} periods, ${(s.reconciledItemsCount ?? 0) + (s.unreconciledItemsCount ?? 0)} items, ${s.learningRulesCount ?? 0} learning entries.`,
        };
      }
    );
  };

  const handleVerifyRelationalReconParity = (allClients = true) => {
    runTrackedOperation(
      "rel_recon_parity",
      "Checking 100% parity across all bank reconciliation period tabs, items, learning maps, and config tabs...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_relational_recon_parity",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 4C relational recon parity check failed.");
        const r = data.parityReport || {};
        setRelationalReconParityReport(r);
        return {
          type: (r.errorClientsCount || 0) > 0 || (r.mismatchClientsCount || 0) > 0 ? "info" : "success",
          text: `Checked ${r.clientsChecked || 0} client(s): ${r.matchedClientsCount || 0} matched 100%, ${r.mismatchClientsCount || 0} mismatch(es).`,
        };
      }
    );
  };

  const handleSetClientReconMode = (nextMode, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      `set_recon_mode_${nextMode}`,
      `Switching ${targetClient} bank recon write engine to ${nextMode === "relational" ? "relational SQL" : "virtual grid"}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_recon_mode",
            clientName: targetClient,
            reconMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update bank recon write mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} bank recon write mode to ${nextMode}.`,
        };
      }
    );
  };

  const handleVerifyRelationalReconReadParity = (allClients = true) => {
    runTrackedOperation(
      "rel_recon_read_parity",
      "Verifying SQL bank recon period & learning map read parity...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_relational_recon_read_parity",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 4C bank recon SQL read parity check failed.");
        const r = data.parityReport || {};
        setRelationalReconReadParityReport(r);
        return {
          type: (r.errorClientsCount || 0) > 0 || (r.mismatchClientsCount || 0) > 0 ? "info" : "success",
          text: `Bank recon SQL read parity verified across ${r.clientsChecked || 0} client(s): ${r.matchedClientsCount || 0} matched 100%, ${r.mismatchClientsCount || 0} mismatch(es).`,
        };
      }
    );
  };

  const handleSetClientReconReadMode = (nextMode, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      `set_recon_read_mode_${nextMode}`,
      `Switching ${targetClient} bank recon read source to ${nextMode === "relational" ? "relational SQL" : "virtual grid"}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_recon_read_mode",
            clientName: targetClient,
            reconReadMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update bank recon read mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} bank recon read source to ${nextMode}.`,
        };
      }
    );
  };

  const handleBackfillRelationalFinancials = (allClients = false, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      allClients ? "backfill_financials_all" : `backfill_financials_${targetClient}`,
      allClients
        ? "Backfilling relational financial calculation tables across all clients..."
        : `Backfilling relational financial calculation tables for ${targetClient}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "backfill_relational_financials",
            allClients,
            clientName: targetClient,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 5 relational financials backfill failed.");
        if (data.status) setStage2Data(data.status);
        const s = data.summary || {};
        return {
          type: "success",
          text: allClients
            ? `Backfilled Phase 5 financials across ${s.clientsProcessed || 0} client(s) (${s.rollupMonthsCount || 0} rollups, ${s.year0LinesCount || 0} Year 0 lines, ${s.statementLinesCount || 0} statement lines, ${s.vatRowsCount || 0} VAT rows, ${s.cashflowLinesCount || 0} cash flow lines).`
            : `Backfilled ${targetClient}: ${s.rollupMonthsCount ?? 0} rollups, ${s.statementLinesCount ?? 0} statement lines, ${s.cashflowLinesCount ?? 0} cash flow lines.`,
        };
      }
    );
  };

  const handleVerifyRelationalFinancialsParity = (allClients = true) => {
    runTrackedOperation(
      "rel_financials_parity",
      "Checking 100% parity across Calcs, Year0Data, Performance, Dashboard, GPbyPL, VAT, Cash, ErrorCheck, and KeyInfo...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_relational_financials_parity",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 5 financials parity check failed.");
        const r = data.parityReport || {};
        setRelationalFinancialsParityReport(r);
        return {
          type: (r.errorClientsCount || 0) > 0 || (r.mismatchClientsCount || 0) > 0 ? "info" : "success",
          text: `Checked ${r.clientsChecked || 0} client(s): ${r.matchedClientsCount || 0} matched 100%, ${r.mismatchClientsCount || 0} mismatch(es).`,
        };
      }
    );
  };

  const handleSetClientFinancialsMode = (nextMode, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      `set_financials_mode_${nextMode}`,
      `Switching ${targetClient} financial calculation write engine to ${nextMode === "relational" ? "relational SQL" : "virtual grid"}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_financials_mode",
            clientName: targetClient,
            financialsMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update financial calculation write mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} financial calculation write mode to ${nextMode}.`,
        };
      }
    );
  };

  const handleVerifyRelationalFinancialsReadParity = (allClients = true) => {
    runTrackedOperation(
      "rel_financials_read_parity",
      "Verifying SQL financial slice and Portal Home / Performance payload parity...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_relational_financials_read_parity",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 5 financials SQL read parity check failed.");
        const r = data.parityReport || {};
        setRelationalFinancialsReadParityReport(r);
        return {
          type: (r.errorClientsCount || 0) > 0 || (r.mismatchClientsCount || 0) > 0 ? "info" : "success",
          text: `Financials SQL read parity verified across ${r.clientsChecked || 0} client(s): ${r.matchedClientsCount || 0} matched 100%, ${r.mismatchClientsCount || 0} mismatch(es).`,
        };
      }
    );
  };

  const handleSetClientFinancialsReadMode = (nextMode, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      `set_financials_read_mode_${nextMode}`,
      `Switching ${targetClient} financial calculation read source to ${nextMode === "relational" ? "relational SQL" : "virtual grid"}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_financials_read_mode",
            clientName: targetClient,
            financialsReadMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update financial calculation read mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} financial calculation read source to ${nextMode}.`,
        };
      }
    );
  };

  const handleBackfillNativeClientCalc = (allClients = false, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      allClients ? "backfill_native_client_all" : `backfill_native_client_${targetClient}`,
      allClients
        ? "Backfilling Phase 6A client tab blueprints across all clients..."
        : `Backfilling Phase 6A client tab blueprints for ${targetClient}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "backfill_native_client_calc",
            allClients,
            clientName: targetClient,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 6A blueprint backfill failed.");
        if (data.status) setStage2Data(data.status);
        const r = data.result || {};
        return {
          type: "success",
          text: allClients
            ? `Backfilled Phase 6A client blueprints for ${r.clientsProcessed || 0} client(s).`
            : `Backfilled ${r.tabsSaved || 0} client tab blueprint(s) for ${targetClient}.`,
        };
      }
    );
  };

  const handleVerifyNativeClientCalcParity = (allClients = true) => {
    runTrackedOperation(
      "native_client_calc_parity",
      "Verifying Phase 6A native client calculation parity against virtual grids...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_native_client_calc_parity",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 6A client calc parity check failed.");
        const r = data.parityReport || {};
        setNativeClientCalcParityReport(r);
        return {
          type: (r.errorClientsCount || 0) > 0 || (r.mismatchClientsCount || 0) > 0 ? "info" : "success",
          text: `Native client calculation parity verified across ${r.clientsChecked || 0} client(s): ${r.matchedClientsCount || 0} matched 100%, ${r.mismatchClientsCount || 0} mismatch(es).`,
        };
      }
    );
  };

  const handleSetClientComputeMode = (nextMode, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      `set_client_compute_mode_${nextMode}`,
      `Switching ${targetClient} client calculation engine mode to ${nextMode}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_compute_mode",
            clientName: targetClient,
            clientComputeMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update client calculation mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} client calculation engine mode to ${nextMode}.`,
        };
      }
    );
  };

  const handleBackfillNativeMasterComparisons = (allClients = false, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      allClients ? "backfill_native_master_all" : `backfill_native_master_${targetClient}`,
      allClients
        ? "Backfilling Phase 6B native master comparisons and context grids across all clients..."
        : `Backfilling Phase 6B native master comparisons for ${targetClient}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "backfill_native_master_comparisons",
            allClients,
            clientName: targetClient,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 6B comparison backfill failed.");
        if (data.status) setStage2Data(data.status);
        const r = data.result || {};
        return {
          type: "success",
          text: allClients
            ? `Backfilled Phase 6B master comparisons for ${r.clientsProcessed || 0} client(s).`
            : `Backfilled ${r.comparisonRowsSaved || 0} comparison row(s) for ${targetClient}.`,
        };
      }
    );
  };

  const handleVerifyNativeMasterCompParity = (allClients = true) => {
    runTrackedOperation(
      "native_master_comp_parity",
      "Verifying Phase 6B native master comparison parity against legacy master formulas...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_native_master_comparisons_parity",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 6B master comparison parity check failed.");
        const r = data.parityReport || {};
        setNativeMasterCompParityReport(r);
        return {
          type: (r.errorClientsCount || 0) > 0 || (r.mismatchClientsCount || 0) > 0 ? "info" : "success",
          text: `Native master comparison parity verified across ${r.clientsChecked || 0} client(s): ${r.matchedClientsCount || 0} matched 100%, ${r.mismatchClientsCount || 0} mismatch(es).`,
        };
      }
    );
  };

  const handleSetClientMasterComputeMode = (nextMode, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      `set_master_compute_mode_${nextMode}`,
      `Switching ${targetClient} master comparison engine mode to ${nextMode}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_master_compute_mode",
            clientName: targetClient,
            masterComputeMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update master comparison mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} master comparison engine mode to ${nextMode}.`,
        };
      }
    );
  };

  const handleVerifyAccountingInvariants = (allClients = true) => {
    runTrackedOperation(
      "accounting_invariants",
      "Running independent SQL accounting invariant checks (Gate 4) across clients...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_relational_accounting_invariants",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Accounting invariants verification failed.");
        const r = data.parityReport || {};
        setAccountingInvariantsReport(r);
        return {
          type: (r.errorClientsCount || 0) > 0 || (r.mismatchClientsCount || 0) > 0 ? "info" : "success",
          text: `Accounting invariants (Gate 4) checked across ${r.clientsChecked || 0} client(s): ${r.matchedClientsCount || 0} passed 100%, ${r.mismatchClientsCount || 0} issue(s).`,
        };
      }
    );
  };

  const handleBackfillNativeConnectors = (allClients = false, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      allClients ? "backfill_native_connectors_all" : `backfill_native_connectors_${targetClient}`,
      allClients
        ? "Backfilling Phase 6C connector state across all clients..."
        : `Backfilling Phase 6C connector state for ${targetClient}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "backfill_native_connectors",
            allClients,
            clientName: targetClient,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 6C connector backfill failed.");
        if (data.status) setStage2Data(data.status);
        const r = data.result || {};
        return {
          type: "success",
          text: allClients
            ? `Backfilled Phase 6C connector state for ${r.clientsProcessed || 0} client(s).`
            : `Backfilled connector state for ${targetClient}.`,
        };
      }
    );
  };

  const handleVerifyNativeConnectorsParity = (allClients = true) => {
    runTrackedOperation(
      "native_connectors_parity",
      "Verifying Phase 6C native connector parity and 12-suite mock replay...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_native_connectors_parity",
            allClients,
            clientName: activeClientName,
            includeMockReplay: true,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 6C native connector parity check failed.");
        const r = data.parityReport || {};
        const mr = data.mockReplayReport || null;
        setNativeConnectorsParityReport(r);
        setNativeConnectorsMockReport(mr);
        const replayFailed = mr ? (mr.suitesFailed || 0) : 0;
        return {
          type: (r.errorClientsCount || 0) > 0 || (r.mismatchClientsCount || 0) > 0 || replayFailed > 0 ? "info" : "success",
          text: `Native connectors verified: ${r.matchedClientsCount || 0} of ${r.clientsChecked || 0} client(s) matched${mr ? `, ${mr.suitesPassed || 0}/${mr.suitesTotal || 0} replay suite(s) passed` : ""}.`,
        };
      }
    );
  };

  const handleSetClientConnectorPullMode = (nextMode, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      `set_connector_pull_mode_${nextMode}`,
      `Switching ${targetClient} connector pull engine mode to ${nextMode}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_connector_pull_mode",
            clientName: targetClient,
            connectorPullMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update connector pull mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} connector pull mode to ${nextMode}.`,
        };
      }
    );
  };

  const handleBackfillNativeSync = (allClients = false, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      allClients ? "backfill_native_sync_all" : `backfill_native_sync_${targetClient}`,
      allClients
        ? "Backfilling Phase 6D sync logs and auxiliary state across all clients..."
        : `Backfilling Phase 6D sync logs and auxiliary state for ${targetClient}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "backfill_native_sync",
            allClients,
            clientName: targetClient,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 6D sync backfill failed.");
        if (data.status) setStage2Data(data.status);
        const r = data.result || {};
        return {
          type: "success",
          text: allClients
            ? `Backfilled Phase 6D sync logs and auxiliary tabs for ${r.clientsProcessed || 0} client(s).`
            : `Backfilled Phase 6D sync logs and auxiliary tabs for ${targetClient}.`,
        };
      }
    );
  };

  const handleVerifyNativeSyncParity = (allClients = true) => {
    runTrackedOperation(
      "native_sync_parity",
      "Verifying Phase 6D native sync state parity and 6-suite replay...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_native_sync_parity",
            allClients,
            clientName: activeClientName,
            includeReplay: true,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 6D native sync parity check failed.");
        const r = data.parityReport || {};
        const rr = data.replayReport || null;
        setNativeSyncParityReport(r);
        setNativeSyncReplayReport(rr);
        const replayFailed = rr ? (rr.suitesFailed || 0) : 0;
        return {
          type: (r.errorClientsCount || 0) > 0 || (r.mismatchClientsCount || 0) > 0 || replayFailed > 0 ? "info" : "success",
          text: `Native sync verified: ${r.matchedClientsCount || 0} of ${r.clientsChecked || 0} client(s) matched${rr ? `, ${rr.suitesPassed || 0}/${rr.suitesTotal || 0} replay suite(s) passed` : ""}.`,
        };
      }
    );
  };

  const handleSetClientSyncOrchestratorMode = (nextMode, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      `set_sync_orchestrator_mode_${nextMode}`,
      `Switching ${targetClient} sync orchestrator mode to ${nextMode}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_sync_orchestrator_mode",
            clientName: targetClient,
            syncOrchestratorMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update sync orchestrator mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} sync orchestrator mode to ${nextMode}.`,
        };
      }
    );
  };

  const handleMigrateBridgeBaselines = (dryRun = false) => {
    runTrackedOperation(
      "migrate_bridge_baselines",
      dryRun
        ? "Previewing Google Sheet bridge baseline migration..."
        : "Migrating Google Sheet bridge baselines into pulse_master_sync_configs...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "migrate_bridge_baselines",
            allClients: true,
            dryRun,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Bridge baseline migration failed.");
        if (data.status) setStage2Data(data.status);
        const r = data.result || {};
        return {
          type: "success",
          text: dryRun
            ? `Found ${r.baselinesFound || 0} bridge baseline(s) eligible for migration.`
            : `Migrated ${r.migratedCount || 0} of ${r.baselinesFound || 0} bridge baseline(s) to relational config storage.`,
        };
      }
    );
  };

  const handleVerifyGridReadiness = () => {
    runTrackedOperation(
      "verify_grid_readiness",
      "Auditing Phase 6E zero-grid readiness across all clients...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_grid_retirement_readiness",
            allClients: true,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Zero-grid readiness check failed.");
        const rr = data.readinessReport || {};
        setGridReadinessReport(rr);
        return {
          type: (rr.notReadyClientsCount || 0) > 0 ? "info" : "success",
          text: `Zero-grid readiness: ${rr.readyClientsCount || 0} of ${rr.clientsChecked || 0} client(s) ready (${rr.totalRemainingGridRows || 0} legacy grid row(s) remaining).`,
        };
      }
    );
  };

  const handleRetireGridStorage = ({ dryRun = true, allClients = false, clientOverride = null } = {}) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    if (!dryRun) {
      const msg = allClients
        ? "Create Format v2 safety snapshots and purge obsolete legacy grid rows across all ready clients?"
        : `Create a Format v2 safety snapshot and purge obsolete legacy grid rows for ${targetClient}?`;
      if (typeof window !== "undefined" && !window.confirm(msg)) return;
    }
    runTrackedOperation(
      dryRun ? "retire_grid_dry_run" : `retire_grid_${allClients ? "all" : targetClient}`,
      dryRun
        ? "Previewing Phase 6E legacy grid retirement..."
        : allClients
          ? "Retiring legacy grid storage across all ready clients..."
          : `Retiring legacy grid storage for ${targetClient}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "retire_client_grid_storage",
            clientName: targetClient,
            allClients,
            dryRun,
            createSafetyBackup: true,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Grid retirement operation failed.");
        if (data.status) setStage2Data(data.status);
        const r = data.result || {};
        setGridRetirementResult(r);
        if (dryRun) {
          const rows = allClients ? r.totalPurgedOrEligibleRows || 0 : r.wouldPurgeGridRows || 0;
          return {
            type: "success",
            text: `Dry run complete: ${rows} legacy grid row(s) eligible for retirement.`,
          };
        }
        return {
          type: "success",
          text: allClients
            ? `Retired legacy grid storage across ${r.retiredCount || 0} client(s) (${r.totalPurgedOrEligibleRows || 0} rows purged).`
            : `Retired legacy grid storage for ${targetClient} (${r.purgedGridRows || 0} rows purged).`,
        };
      }
    );
  };

  const handleBackfillRelationalDiscrepancies = (allClients = false, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      allClients ? "backfill_phase7a_all" : `backfill_phase7a_${targetClient}`,
      allClients
        ? "Backfilling Phase 7A relational discrepancies across all clients..."
        : `Backfilling Phase 7A relational discrepancies for ${targetClient}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "backfill_relational_discrepancies",
            allClients,
            clientName: targetClient,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 7A discrepancy backfill failed.");
        if (data.status) setStage2Data(data.status);
        const r = data.result || {};
        const errorCount = Number(r.errorCount || 0);
        const succeededCount = Number(r.succeededCount || 0);
        const firstErr = (r.results || []).find((entry) => entry?.error)?.error || "";
        if (errorCount > 0) {
          return {
            type: succeededCount > 0 ? "info" : "error",
            text: allClients
              ? `Backfilled Phase 7A discrepancies for ${succeededCount} of ${r.clientsProcessed || 0} client(s) (${errorCount} error(s)${firstErr ? `: ${firstErr}` : ""}).`
              : `Phase 7A discrepancy backfill failed for ${targetClient}${firstErr ? `: ${firstErr}` : "."}`,
          };
        }
        return {
          type: "success",
          text: allClients
            ? `Backfilled Phase 7A discrepancies for ${succeededCount} of ${r.clientsProcessed || 0} client(s).`
            : `Backfilled Phase 7A discrepancies for ${targetClient}.`,
        };
      }
    );
  };

  const handleVerifyRelationalDiscrepanciesParity = (allClients = true) => {
    runTrackedOperation(
      "verify_phase7a_parity",
      "Verifying Phase 7A relational discrepancy parity against master formula grids...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_relational_discrepancies_parity",
            allClients,
            onlyActive: Boolean(allClients),
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 7A parity check failed.");
        const r = data.parityReport || {};
        setPhase7aParityReport(r);
        return {
          type: (r.errorClientsCount || 0) > 0 || (r.mismatchClientsCount || 0) > 0 ? "info" : "success",
          text: `Phase 7A parity checked across ${r.clientsChecked || 0} client(s): ${r.matchedClientsCount || 0} matched 100%, ${r.mismatchClientsCount || 0} mismatch(es).`,
        };
      }
    );
  };

  const handleSetClientComparisonExecMode = (nextMode, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      `set_comparison_exec_mode_${nextMode}`,
      `Switching ${targetClient} comparison execution mode to ${nextMode}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_comparison_exec_mode",
            clientName: targetClient,
            comparisonExecMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update comparison execution mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} comparison execution mode to ${nextMode}.`,
        };
      }
    );
  };

  const handlePruneLegacyComparisonGrids = (allClients = false, dryRun = true) => {
    if (!dryRun) {
      const msg = allClients
        ? "Prune the 8 legacy comparison JSONB grid rows for all clients running in relational mode?"
        : `Prune the 8 legacy comparison JSONB grid rows for ${activeClientName}?`;
      if (typeof window !== "undefined" && !window.confirm(msg)) return;
    }
    runTrackedOperation(
      dryRun ? "prune_7a_dry_run" : "prune_7a_apply",
      dryRun ? "Previewing legacy comparison grid pruning..." : "Pruning legacy comparison JSONB grids...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "prune_legacy_comparison_grids",
            allClients,
            clientName: activeClientName,
            dryRun,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Comparison grid pruning failed.");
        if (data.status) setStage2Data(data.status);
        const r = data.result || {};
        setPhase7PruneResult(r);
        return {
          type: "success",
          text: dryRun
            ? `Dry run: ${r.eligibleCount || 0} legacy comparison row(s) eligible for pruning.`
            : `Pruned ${r.prunedCount || 0} legacy comparison row(s).`,
        };
      }
    );
  };

  const handleVerifyDirectWritesParity = (allClients = true) => {
    runTrackedOperation(
      "verify_phase7b_parity",
      "Verifying Phase 7B direct write parity and coordinate uniqueness...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_direct_writes_parity",
            allClients,
            onlyActive: Boolean(allClients),
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 7B parity check failed.");
        const r = data.parityReport || {};
        setPhase7bParityReport(r);
        return {
          type: (r.failedClients || 0) > 0 ? "info" : "success",
          text: `Phase 7B direct write readiness checked across ${r.checkedClients || 0} client(s): ${r.passedClients || 0} passed, ${r.failedClients || 0} failed.`,
        };
      }
    );
  };

  const handleSetClientJobsWriteMode = (nextMode, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      `set_jobs_write_mode_${nextMode}`,
      `Switching ${targetClient} direct write mode to ${nextMode}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_jobs_write_mode",
            clientName: targetClient,
            jobsWriteMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update Phase 7B direct write mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} direct write mode to ${nextMode}.`,
        };
      }
    );
  };

  const handleVerifyRelationalProactiveParity = (allClients = true) => {
    runTrackedOperation(
      "verify_phase7c_parity",
      "Verifying Phase 7C relational proactive check parity across sweeps and inputs...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_relational_proactive_parity",
            allClients,
            onlyActive: Boolean(allClients),
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 7C proactive parity check failed.");
        const r = data.parityReport || {};
        setPhase7cParityReport(r);
        return {
          type: (r.mismatchClientsCount || 0) > 0 || (r.errorClientsCount || 0) > 0 ? "info" : "success",
          text: `Phase 7C proactive parity verified across ${r.clientsChecked || 0} client(s): ${r.matchedClientsCount || 0} matched 100%, ${r.mismatchClientsCount || 0} mismatch(es).`,
        };
      }
    );
  };

  const handleSetClientProactiveExecMode = (nextMode, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      `set_proactive_exec_mode_${nextMode}`,
      `Switching ${targetClient} Phase 7C proactive mode to ${nextMode}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_proactive_exec_mode",
            clientName: targetClient,
            proactiveExecMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update Phase 7C proactive mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} proactive execution mode to ${nextMode}.`,
        };
      }
    );
  };

  const handleVerifyRelationalCalcParity = (allClients = true) => {
    runTrackedOperation(
      "rel_calc_parity_7d",
      allClients
        ? "Verifying Phase 7D incremental financial engine parity across all clients..."
        : `Verifying Phase 7D incremental financial engine parity for ${activeClientName}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_relational_calc_parity",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 7D parity verification failed.");
        const r = data.parityReport || {};
        setPhase7dParityReport(r);
        return {
          type: (r.mismatchClientsCount || 0) > 0 || (r.errorClientsCount || 0) > 0 ? "info" : "success",
          text: `Phase 7D parity verified across ${r.clientsChecked || 0} client(s): ${r.matchedClientsCount || 0} matched (${r.totalBaselineMs || 0}ms -> ${r.totalIncrementalMs || 0}ms · blueprints -${r.fleetSavedPct || 0}%).`,
        };
      }
    );
  };

  const handleSetClientCalcExecMode = (nextMode, clientOverride = null) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : activeClientName;
    runTrackedOperation(
      `set_calc_exec_mode_${nextMode}`,
      `Switching ${targetClient} Phase 7D calc mode to ${nextMode}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_calc_exec_mode",
            clientName: targetClient,
            calcExecMode: nextMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Could not update Phase 7D calc mode.");
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: `Switched ${targetClient} incremental calculation mode to ${nextMode}.`,
        };
      }
    );
  };

  const handleVerifyPhase7eParity = (allClients = true) => {
    runTrackedOperation(
      "verify_phase7e_parity",
      allClients
        ? "Verifying Phase 7E native automator and outgoings parity across all clients..."
        : `Verifying Phase 7E native automator and outgoings parity for ${activeClientName}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_phase7e_parity",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 7E parity check failed.");
        const r = data.parityReport || {};
        setPhase7eParityReport(r);
        return {
          type: (r.mismatchClientsCount || 0) > 0 || (r.errorClientsCount || 0) > 0 ? "info" : "success",
          text: `Phase 7E parity verified across ${r.clientsChecked || 0} client(s): ${r.matchedClientsCount || 0} matched, ${r.mismatchClientsCount || 0} mismatch(es).`,
        };
      }
    );
  };

  const handleBackfillPhase8Foundation = (allClients = true, dryRun = true) => {
    if (
      !dryRun &&
      typeof window !== "undefined" &&
      !window.confirm(
        allClients
          ? "Backfill Phase 8A Bridge layout map, typed retainer periods, semantic field formulas, and YYYY-MM operating input maps across all clients?"
          : `Backfill Phase 8A pure relational foundation for ${activeClientName}?`
      )
    ) {
      return;
    }
    runTrackedOperation(
      dryRun ? "backfill_phase8_dry" : "backfill_phase8_apply",
      dryRun
        ? "Previewing Phase 8A foundation backfill..."
        : `Applying Phase 8A foundation backfill${allClients ? " across all clients" : ` for ${activeClientName}`}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "backfill_phase8_foundation",
            allClients,
            clientName: activeClientName,
            dryRun,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 8A backfill failed.");
        const r = data.result || {};
        setPhase8aBackfillResult(r);
        if (data.status) setStage2Data(data.status);
        return {
          type: (r.errorCount || 0) > 0 ? "info" : "success",
          text: `Phase 8A backfill (${r.dryRun ? "dry run" : "applied"}): ${r.totals?.layoutMapRows || 0} layout rows, ${r.totals?.retainerPeriodRows || 0} retainer periods across ${r.succeededCount || 0}/${r.clientsProcessed || 0} client(s).`,
        };
      }
    );
  };

  const handleVerifyPhase8aParity = (allClients = true) => {
    runTrackedOperation(
      "verify_phase8a_parity",
      allClients
        ? "Verifying Phase 8A foundation and Bridge layout parity across all clients..."
        : `Verifying Phase 8A foundation parity for ${activeClientName}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_phase8a_parity",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 8A parity check failed.");
        const r = data.parityReport || {};
        setPhase8aParityReport(r);
        return {
          type: (r.mismatchClientsCount || 0) > 0 || (r.errorClientsCount || 0) > 0 || (r.suitesFailed || 0) > 0 ? "info" : "success",
          text: `Phase 8A parity verified: ${r.matchedClientsCount || 0}/${r.clientsChecked || 0} client(s) matched${r.suitesTotal ? `, ${r.suitesPassed || 0}/${r.suitesTotal} suites passed` : ""}.`,
        };
      }
    );
  };

  const handleVerifyPhase8dParity = (allClients = true) => {
    runTrackedOperation(
      "verify_phase8d_parity",
      allClients
        ? "Verifying Phase 8D direct-SQL automators across all clients..."
        : `Verifying Phase 8D direct-SQL automators for ${activeClientName}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_phase8d_parity",
            allClients,
            onlyActive: allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 8D parity check failed.");
        const r = data.parityReport || {};
        setPhase8dParityReport(r);
        const rep = r.mockReplayReport || {};
        return {
          type: (r.mismatchClientsCount || 0) > 0 || (r.errorClientsCount || 0) > 0 || (rep.suitesFailed || 0) > 0 ? "info" : "success",
          text: `Phase 8D parity verified: ${r.matchedClientsCount || 0}/${r.clientsChecked || 0} client(s) matched, ${rep.suitesPassed || 0}/${rep.suitesTotal || 0} suites passed.`,
        };
      }
    );
  };

  const handleVerifyPhase8eParity = (allClients = true) => {
    runTrackedOperation(
      "verify_phase8e_parity",
      allClients
        ? "Verifying Phase 8E semantic YYYY-MM inputs and Master keys across all clients..."
        : `Verifying Phase 8E semantic parity for ${activeClientName}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_phase8e_parity",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 8E parity check failed.");
        const r = data.parityReport || {};
        setPhase8eParityReport(r);
        return {
          type: (r.mismatchClientsCount || 0) > 0 || (r.errorClientsCount || 0) > 0 ? "info" : "success",
          text: `Phase 8E semantic parity verified: ${r.matchedClientsCount || 0}/${r.clientsChecked || 0} client(s) matched.`,
        };
      }
    );
  };

  const handleVerifyPhase8fParity = (allClients = true) => {
    runTrackedOperation(
      "verify_phase8f_parity",
      allClients
        ? "Verifying Phase 8F pure relational cutover readiness across all clients..."
        : `Verifying Phase 8F cutover readiness for ${activeClientName}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "verify_phase8f_parity",
            allClients,
            clientName: activeClientName,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 8F readiness check failed.");
        const r = data.parityReport || {};
        setPhase8fParityReport(r);
        return {
          type: (r.mismatchClientsCount || 0) > 0 || (r.errorClientsCount || 0) > 0 || !r.schema0029Ready ? "info" : "success",
          text: `Phase 8F readiness verified: ${r.matchedClientsCount || 0}/${r.clientsChecked || 0} client(s) ready · Migration 0029 ${r.schema0029Ready ? "applied" : "pending"} · ${r.legacyComparisonBlobsTotal || 0} retired blob(s).`,
        };
      }
    );
  };

  const handlePromotePhase8PureRelational = (allClients = true, dryRun = true) => {
    if (
      !dryRun &&
      typeof window !== "undefined" &&
      !window.confirm(
        allClients
          ? "Promote all verified clients to pure_relational Phase 8 mode?"
          : `Promote ${activeClientName} to pure_relational Phase 8 mode?`
      )
    ) {
      return;
    }
    runTrackedOperation(
      dryRun ? "promote_phase8_dry" : "promote_phase8_apply",
      dryRun
        ? "Previewing Phase 8 pure relational cutover..."
        : `Promoting ${allClients ? "all clients" : activeClientName} to pure_relational...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "promote_phase8_pure_relational",
            allClients,
            clientName: activeClientName,
            dryRun,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Phase 8 promotion failed.");
        const r = data.result || {};
        setPhase8PromoteResult(r);
        if (data.status) setStage2Data(data.status);
        return {
          type: "success",
          text: dryRun
            ? `Pure relational preview: ${r.eligibleCount || 0} client(s) eligible, ${r.alreadyPureRelationalCount || 0} already promoted.`
            : `Promoted ${r.promotedCount || 0} client(s) to pure relational (${r.pureRelationalClientsCount || 0} total).`,
        };
      }
    );
  };

  const handleSetClientPhase8Mode = (targetMode) => {
    runTrackedOperation(
      "set_client_phase8_mode",
      `Switching ${activeClientName} Phase 8 mode to ${targetMode}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_client_phase8_mode",
            clientName: activeClientName,
            phase8Mode: targetMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Failed updating Phase 8 mode.");
        if (data.status) {
          setStage2Data(data.status);
        } else {
          await loadStage2Status(activeClientName, { silent: true });
        }
        return {
          type: "success",
          text: `Updated ${activeClientName} Phase 8 mode to ${targetMode}.`,
        };
      }
    );
  };

  const handleCompactClientTabBlueprints = (allClients = true, dryRun = true) => {
    if (
      !dryRun &&
      typeof window !== "undefined" &&
      !window.confirm(
        allClients
          ? "Compact all client tab blueprints to V2 format and strip redundant calculated value blobs across all clients?"
          : `Compact tab blueprints to V2 format and strip redundant calculated value blobs for ${activeClientName}?`
      )
    ) {
      return;
    }
    runTrackedOperation(
      dryRun ? "compact_blueprints_dry" : "compact_blueprints_apply",
      dryRun
        ? "Previewing V2 blueprint compaction and storage savings..."
        : "Compacting client tab blueprints to V2 format...",
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "compact_client_tab_blueprints",
            allClients,
            clientName: activeClientName,
            dryRun,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Blueprint compaction failed.");
        if (data.status) setStage2Data(data.status);
        const r = data.result || {};
        setPhase7dCompactResult(r);
        return {
          type: (r.roundTripErrors || 0) > 0 ? "error" : "success",
          text: dryRun
            ? `Compaction preview: ${r.tabsProcessed || 0} blueprint(s) would shrink ${r.origMB || 0} MB -> ${r.compactedMB || 0} MB (-${r.savedPct || 0}%), ${r.roundTripErrors || 0} round-trip error(s).`
            : `Compacted ${r.tabsUpdated || 0} blueprint(s) to V2: ${r.origMB || 0} MB -> ${r.compactedMB || 0} MB (-${r.savedPct || 0}%).`,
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

  const handleBackfillMirrors = (clientOverride) => {
    const targetClient = typeof clientOverride === "string" && clientOverride ? clientOverride : selectedClient;
    runTrackedOperation("backfill_mirrors", `Backfilling SQL mirror tables for ${targetClient}...`, async () => {
      const res = await fetch("/api/pma/master-engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "backfill_normalized_mirrors",
          clientName: targetClient,
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Mirror backfill failed.");
      if (data.status) setStage2Data(data.status);
      const s = data.summary || {};
      return {
        type: "success",
        text: `Backfilled SQL mirror tables for ${targetClient} (${s.invoicesCount || 0} invoices, ${s.directCostsCount || 0} direct costs, ${s.reconPeriodsCount || 0} recon periods, ${s.clientTabsBackfilled || 0} client tab models).`,
      };
    });
  };

  const handleClearPausedMirrors = () => {
    if (
      typeof window !== "undefined" &&
      !window.confirm(
        "Clear stale historical rows from the 14 paused write-only SQL mirror tables across Supabase? Live workbook grids, client data, and alert memory are unaffected."
      )
    ) {
      return;
    }
    runTrackedOperation("clear_paused_mirrors", "Clearing paused SQL mirror tables...", async () => {
      const res = await fetch("/api/pma/master-engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "clear_paused_mirrors",
          clientName: activeClientName,
          automationCommanderSheetId,
        }),
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || "Could not clear paused SQL mirror tables.");
      if (data.status) setStage2Data(data.status);
      const s = data.summary || {};
      return {
        type: "success",
        text: `Cleared ${Number(s.totalDeleted || 0).toLocaleString()} historical row(s) across the 14 paused SQL mirror tables.`,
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
  const activeClientMode = activeClientObj?.master_mode || "sheet";
  const activeClientPortalMode = activeClientObj?.client_mode || "sheet";
  const activeSheetBridgeMode = activeClientObj?.sheetBridgeMode || "off";
  const activeSheetBridgeState = activeClientObj?.sheetBridgeState || null;
  const hasRealMasterSheet = activeClientObj ? activeClientObj.hasRealMasterSheet !== false : true;
  const hasRealClientSheet = activeClientObj ? activeClientObj.hasRealClientSheet !== false : true;
  const isMaterialized = Boolean(
    stage2Data?.keyInfoMeta?.client_materialized_at || activeClientObj?.materializedAt
  );
  const hasVirtualTabs =
    (stage2Data?.availableTabs?.master?.length || 0) +
    (stage2Data?.availableTabs?.recon?.length || 0) +
    (stage2Data?.availableTabs?.client?.length || 0) >
    0;
  const hasMasterVirtualTabs = (stage2Data?.availableTabs?.master?.length || 0) > 0;
  const hasClientVirtualTabs = (stage2Data?.availableTabs?.client?.length || 0) > 0;
  const reconMonthTabs = sortReconMonthTabsDescending(stage2Data?.availableTabs?.recon || []);
  const hasReconVirtualTabs = reconMonthTabs.length > 0;

  const supabaseEngineClientsCount = allClients.filter((c) => c.master_mode === "supabase").length;
  const supabasePortalClientsCount = allClients.filter((c) => c.client_mode === "supabase").length;
  const migratedClientsCount = allClients.filter(
    (c) => (c.masterTabCount || 0) + (c.reconTabCount || 0) + (c.clientTabCount || 0) > 0
  ).length;
  const bridgedLiveClientsCount = allClients.filter(
    (c) => c.client_mode === "supabase" && (c.sheetBridgeMode === "live" || c.sheetBridgeMode === "dry_run")
  ).length;
  const bridgeErrorClientsCount = allClients.filter(
    (c) => c.client_mode === "supabase" && c.sheetBridgeMode && c.sheetBridgeMode !== "off" && c.sheetBridgeState?.lastError
  ).length;

  const getEffectiveClientStatus = (c) =>
    String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
  const isArchivedOrSuspendedClient = (c) =>
    ["archived", "suspended", "inactive"].includes(getEffectiveClientStatus(c));

  const activeOverviewClients = allClients.filter((c) => !isArchivedOrSuspendedClient(c));
  const hiddenArchivedSuspendedCount = allClients.length - activeOverviewClients.length;
  const activeMigratedOverviewClients = activeOverviewClients.filter(
    (c) =>
      c.master_mode === "supabase" ||
      c.client_mode === "supabase" ||
      (c.masterTabCount || 0) + (c.reconTabCount || 0) + (c.clientTabCount || 0) > 0 ||
      String(c.client_name || "").trim().toUpperCase() ===
      String(activeClientName || "").trim().toUpperCase()
  );

  const visibleOverviewClients =
    overviewClientFilter === "all"
      ? allClients
      : overviewClientFilter === "active_all"
        ? activeOverviewClients
        : activeMigratedOverviewClients;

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
      {/* Top Engine Overview Header + Buttons + Client Selector */}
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
                    {`${supabaseEngineClientsCount} master live · ${supabasePortalClientsCount} portal live · ${migratedClientsCount} synced${bridgedLiveClientsCount > 0 ? ` · ${bridgedLiveClientsCount} sheet-bridged` : ""}`}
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
              Manage Supabase virtual workbooks, formatted comparison sheets, Master engine actions, migrations, scheduler controls, and client backups.
            </p>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={() => {
                const next = !showToolsMenu;
                setShowToolsMenu(next);
                if (next) setShowAlertMemoryTool(false);
              }}
              style={{
                padding: "7px 12px",
                fontSize: "12px",
                fontWeight: 600,
                color: showToolsMenu ? "#1e40af" : "#374151",
                background: showToolsMenu ? "#eff6ff" : "#f9fafb",
                border: `1px solid ${showToolsMenu ? "#93c5fd" : "#d1d5db"}`,
                borderRadius: "6px",
                cursor: "pointer",
              }}
            >
              {showToolsMenu ? "Hide tools" : "Tools"}
            </button>

            <button
              type="button"
              onClick={() => {
                const next = !showAlertMemoryTool;
                setShowAlertMemoryTool(next);
                if (next) {
                  setShowToolsMenu(false);
                  if (amEntries.length === 0) {
                    handleSearchAlertMemory();
                  }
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

        {/* Client Selector Bar (directly beneath Engine Overview buttons) */}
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
                const modeTag = c.master_mode === "supabase" ? "Supabase engine" : "Google Sheets";
                const tabsCount = (c.masterTabCount || 0) + (c.reconTabCount || 0);
                const migTag = tabsCount > 0 ? ` · ${tabsCount} tabs` : "";
                return (
                  <option key={c.id || c.client_name} value={c.client_name}>
                    {`${c.client_name} (${modeTag}${migTag})`}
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
                  background: activeClientMode === "supabase" ? "#dcfce7" : "#f1f5f9",
                  color: activeClientMode === "supabase" ? "#166534" : "#475569",
                  border: `1px solid ${activeClientMode === "supabase" ? "#86efac" : "#cbd5e1"}`,
                }}
              >
                {activeClientMode === "supabase" ? "Master: Supabase engine" : "Master: Google Sheets"}
              </span>
              <span
                style={{
                  padding: "3px 9px",
                  borderRadius: "999px",
                  fontSize: "11px",
                  fontWeight: 600,
                  background: activeClientPortalMode === "supabase" ? "#dbeafe" : "#f1f5f9",
                  color: activeClientPortalMode === "supabase" ? "#1e40af" : "#475569",
                  border: `1px solid ${activeClientPortalMode === "supabase" ? "#93c5fd" : "#cbd5e1"}`,
                }}
              >
                {activeClientPortalMode === "supabase" ? "Portal: Supabase engine" : "Portal: Google Sheets"}
              </span>
              {activeClientObj && (
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: "#ffffff",
                    color: "#334155",
                    border: "1px solid #cbd5e1",
                  }}
                >
                  {`${activeClientObj.masterTabCount || 0}M / ${activeClientObj.reconTabCount || 0}R / ${activeClientObj.clientTabCount || 0}C tabs`}
                </span>
              )}
            </div>
          )}
        </div>

        <AllStagesParitySuite
          activeClientName={activeClientName}
          clients={allClients}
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
              {(elapsedMs / 1000).toFixed(1)}s elapsed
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
                  GAS script message:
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
                Deleting an entry here removes it simultaneously from <strong>Supabase</strong> (<code>alert_memory</code> &{" "}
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

        {/* Collapsible Database Maintenance Tools */}
        {showToolsMenu && (
          <div
            style={{
              marginTop: "14px",
              padding: "14px",
              background: "#f8fafc",
              border: "1px solid #cbd5e1",
              borderRadius: "8px",
            }}
          >
            <div style={{ marginBottom: "10px" }}>
              <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#0f172a", marginBottom: "3px" }}>
                SQL mirror table maintenance
              </div>
              <div style={{ fontSize: "12px", color: "#475569", lineHeight: 1.5 }}>
                Automatic per-edit writes to the 14 relational SQL mirror tables are paused by default because Pulse and PMA read directly from{" "}
                <code>master_sheet_grids</code>. Use these tools only when populating those tables for external SQL reporting or clearing them afterwards.
              </div>
            </div>
            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
              <button
                type="button"
                disabled={!s2Ready || !hasVirtualTabs || isBusy}
                onClick={() => handleBackfillMirrors(activeClientName)}
                style={{
                  ...actionBtnBase,
                  background:
                    activeOp?.key === "backfill_mirrors"
                      ? "#eff6ff"
                      : !s2Ready || !hasVirtualTabs
                        ? "#f3f4f6"
                        : "#ffffff",
                  borderColor: activeOp?.key === "backfill_mirrors" ? "#60a5fa" : "#cbd5e1",
                  color: !s2Ready || !hasVirtualTabs ? "#9ca3af" : activeOp?.key === "backfill_mirrors" ? "#1e40af" : "#334155",
                  cursor: !s2Ready || !hasVirtualTabs ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "backfill_mirrors" && <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />}
                <span>
                  {activeOp?.key === "backfill_mirrors"
                    ? `Backfilling (${activeClientName})...`
                    : `Backfill SQL mirror tables (${activeClientName})`}
                </span>
              </button>
              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={handleClearPausedMirrors}
                style={{
                  ...actionBtnBase,
                  background:
                    activeOp?.key === "clear_paused_mirrors"
                      ? "#fef2f2"
                      : !s2Ready
                        ? "#f3f4f6"
                        : "#fff5f5",
                  borderColor: activeOp?.key === "clear_paused_mirrors" ? "#f87171" : "#fecaca",
                  color: !s2Ready ? "#9ca3af" : "#b91c1c",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "clear_paused_mirrors" && <Spinner size={11} color="#b91c1c" style={{ marginRight: 0 }} />}
                <span>{activeOp?.key === "clear_paused_mirrors" ? "Clearing..." : "Clear paused SQL mirror tables"}</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Initial Full-Screen Loading Skeleton (never flashes "No data available") */}
      {isInitialLoading ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
          {["Manage client", "Client engine overview", "Migration", `Supabase ${formatCronScheduleLabel(cs?.schedule).adjective} cron scheduler`, "Client workbook backups & granular restore"].map((secTitle) => (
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
          {/* SECTION 1: Manage client (First main section) */}
          <div style={cardStyle}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "12px",
                flexWrap: "wrap",
                marginBottom: "12px",
                paddingBottom: "10px",
                borderBottom: "1px solid #e2e8f0",
              }}
            >
              <div>
                <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                  Manage client — {activeClientName}
                </h2>
                <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                  Inspect virtual tabs, open formatted Google Sheets-style comparison views, run native Supabase syncs, and execute AMD menu actions.
                </p>
              </div>
            </div>

            {(!s2Ready || !hasVirtualTabs) && (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "9px 12px",
                  borderRadius: "6px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  fontSize: "12px",
                  color: "#92400e",
                }}
              >
                {activeClientName} does not have virtual workbook tabs synced in Supabase yet. Run step{" "}
                <strong>1. Sync {activeClientName} Master & Recon</strong> in the Migration section below to enable inspection, comparison views, syncs, and AMD actions.
              </div>
            )}

            {/* Sub-group A: Inspectors & Formatted Comparison Sheets */}
            <div style={{ marginBottom: "14px" }}>
              <div style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569", marginBottom: "7px" }}>
                Workbook inspection & formatted comparison tabs
              </div>
              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  onClick={() => {
                    setInspectorInitialRole("master");
                    setInspectorOpen(true);
                  }}
                  disabled={!s2Ready || !hasVirtualTabs}
                  style={{
                    ...actionBtnBase,
                    color: !s2Ready || !hasVirtualTabs ? "#9ca3af" : "#1e40af",
                    background: !s2Ready || !hasVirtualTabs ? "#f3f4f6" : "#eff6ff",
                    borderColor: !s2Ready || !hasVirtualTabs ? "#e5e7eb" : "#93c5fd",
                    cursor: !s2Ready || !hasVirtualTabs ? "not-allowed" : "pointer",
                  }}
                >
                  Open workbook inspector
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setInspectorInitialRole("executions");
                    setInspectorOpen(true);
                  }}
                  disabled={!s2Ready || !hasVirtualTabs}
                  style={{
                    ...actionBtnBase,
                    color: !s2Ready || !hasVirtualTabs ? "#9ca3af" : "#0f172a",
                    background: !s2Ready || !hasVirtualTabs ? "#f3f4f6" : "#ffffff",
                    cursor: !s2Ready || !hasVirtualTabs ? "not-allowed" : "pointer",
                  }}
                >
                  View GAS execution logs
                </button>

                {[
                  { tab: "InvComp", label: "View InvComp" },
                  { tab: "DirComp", label: "View DirComp" },
                  { tab: "CRMComp", label: "View CRMComp" },
                ].map((item) => {
                  const disabled = !s2Ready || !hasMasterVirtualTabs;
                  return (
                    <button
                      key={item.tab}
                      type="button"
                      disabled={disabled}
                      onMouseEnter={() => {
                        if (!disabled) prefetchComparisonTab(activeClientName, item.tab);
                      }}
                      onClick={() => {
                        setComparisonModalTab(item.tab);
                        setComparisonModalOpen(true);
                      }}
                      style={{
                        ...actionBtnBase,
                        color: disabled ? "#9ca3af" : "#1e3a8a",
                        background: disabled ? "#f3f4f6" : "#ffffff",
                        borderColor: disabled ? "#e5e7eb" : "#93c5fd",
                        cursor: disabled ? "not-allowed" : "pointer",
                      }}
                    >
                      <span
                        style={{
                          display: "inline-block",
                          width: "7px",
                          height: "7px",
                          borderRadius: "2px",
                          background: disabled ? "#cbd5e1" : "#0000ff",
                        }}
                      />
                      <span>{item.label}</span>
                    </button>
                  );
                })}

                {(() => {
                  const timeCompDisabled = !s2Ready || !hasMasterVirtualTabs;
                  return (
                    <button
                      type="button"
                      disabled={timeCompDisabled}
                      onMouseEnter={() => {
                        if (!timeCompDisabled) prefetchTimeCompTab(activeClientName);
                      }}
                      onClick={() => setTimeCompModalOpen(true)}
                      style={{
                        ...actionBtnBase,
                        color: timeCompDisabled ? "#9ca3af" : "#1e3a8a",
                        background: timeCompDisabled ? "#f3f4f6" : "#ffffff",
                        borderColor: timeCompDisabled ? "#e5e7eb" : "#93c5fd",
                        cursor: timeCompDisabled ? "not-allowed" : "pointer",
                      }}
                    >
                      <span
                        style={{
                          display: "inline-block",
                          width: "7px",
                          height: "7px",
                          borderRadius: "2px",
                          background: timeCompDisabled ? "#cbd5e1" : "#0000ff",
                        }}
                      />
                      <span>View TimeComp</span>
                    </button>
                  );
                })()}

                {(() => {
                  const reconDisabled = !s2Ready || !hasReconVirtualTabs;
                  return (
                    <button
                      type="button"
                      disabled={reconDisabled}
                      onMouseEnter={() => {
                        if (!reconDisabled) prefetchReconSheetTab(activeClientName, reconMonthTabs[0]);
                      }}
                      onClick={() => setReconModalOpen(true)}
                      style={{
                        ...actionBtnBase,
                        color: reconDisabled ? "#9ca3af" : "#115e59",
                        background: reconDisabled ? "#f3f4f6" : "#ffffff",
                        borderColor: reconDisabled ? "#e5e7eb" : "#5eead4",
                        cursor: reconDisabled ? "not-allowed" : "pointer",
                      }}
                    >
                      <span
                        style={{
                          display: "inline-block",
                          width: "7px",
                          height: "7px",
                          borderRadius: "2px",
                          background: reconDisabled ? "#cbd5e1" : "#0f766e",
                        }}
                      />
                      <span>View recon</span>
                    </button>
                  );
                })()}
              </div>

              {(hasClientVirtualTabs || activeClientPortalMode === "supabase") && (
                <div style={{ marginTop: "10px" }}>
                  <div style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569", marginBottom: "7px" }}>
                    Formatted client sheet tabs (Supabase)
                  </div>
                  <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                    {CLIENT_SHEET_TABS.map((tab) => {
                      const disabled = !s2Ready || !hasClientVirtualTabs;
                      const accent = CLIENT_SHEET_SPECS[tab]?.tabColor || "#2563eb";
                      return (
                        <button
                          key={tab}
                          type="button"
                          disabled={disabled}
                          onMouseEnter={() => {
                            if (!disabled) prefetchClientSheetTab(activeClientName, tab);
                          }}
                          onClick={() => {
                            setClientSheetModalTab(tab);
                            setClientSheetModalOpen(true);
                          }}
                          style={{
                            ...actionBtnBase,
                            color: disabled ? "#9ca3af" : "#0f172a",
                            background: disabled ? "#f3f4f6" : "#ffffff",
                            borderColor: disabled ? "#e5e7eb" : "#cbd5e1",
                            cursor: disabled ? "not-allowed" : "pointer",
                          }}
                        >
                          <span
                            style={{
                              display: "inline-block",
                              width: "7px",
                              height: "7px",
                              borderRadius: "2px",
                              background: disabled ? "#cbd5e1" : accent,
                            }}
                          />
                          <span>{`View ${tab}`}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Sub-group B: Comparisons & Sync Sequences */}
            <div style={{ marginBottom: "14px" }}>
              <div style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569", marginBottom: "7px" }}>
                Comparisons & native syncs
              </div>
              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                {SYNC_BUTTONS.map((btn) => {
                  const isRunningThis = activeOp?.key === `sync_${btn.type}`;
                  const disabled = !s2Ready || !hasVirtualTabs || isBusy;
                  return (
                    <button
                      key={btn.type}
                      type="button"
                      disabled={disabled}
                      onClick={() => handleNativeSync(btn.type, btn.label, activeClientName)}
                      style={{
                        ...actionBtnBase,
                        background: isRunningThis
                          ? "#eff6ff"
                          : btn.type === "recompute" && !disabled
                            ? "#fffbeb"
                            : !s2Ready || !hasVirtualTabs
                              ? "#f3f4f6"
                              : "#ffffff",
                        borderColor: isRunningThis
                          ? "#60a5fa"
                          : btn.type === "recompute" && !disabled
                            ? "#fcd34d"
                            : "#cbd5e1",
                        color: !s2Ready || !hasVirtualTabs ? "#9ca3af" : isRunningThis ? "#1e40af" : "#1e293b",
                        cursor: !s2Ready || !hasVirtualTabs ? "not-allowed" : isBusy ? "wait" : "pointer",
                      }}
                    >
                      {isRunningThis && <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />}
                      <span>{isRunningThis ? "Running..." : btn.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Sub-group C: AMD Menu Actions */}
            <div>
              <div style={{ fontSize: "11.5px", fontWeight: 700, color: "#475569", marginBottom: "7px" }}>
                AMD master sheet menu actions
              </div>
              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                {AMD_BUTTONS.map((btn) => {
                  const isRunningThis = activeOp?.key === `amd_${btn.amdAction}`;
                  const disabled = !s2Ready || !hasVirtualTabs || isBusy;
                  return (
                    <button
                      key={btn.amdAction}
                      type="button"
                      disabled={disabled}
                      onClick={() => handleAmdAction(btn.amdAction, btn.label, activeClientName)}
                      style={{
                        ...actionBtnBase,
                        background: isRunningThis
                          ? "#eff6ff"
                          : !s2Ready || !hasVirtualTabs
                            ? "#f3f4f6"
                            : "#f8fafc",
                        borderColor: isRunningThis ? "#60a5fa" : "#cbd5e1",
                        color: !s2Ready || !hasVirtualTabs ? "#9ca3af" : isRunningThis ? "#1e40af" : "#1e293b",
                        cursor: !s2Ready || !hasVirtualTabs ? "not-allowed" : isBusy ? "wait" : "pointer",
                      }}
                    >
                      {isRunningThis && <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />}
                      <span>{isRunningThis ? "Running..." : btn.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* SECTION 2: Client engine overview */}
          <div style={cardStyle}>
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
              <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                {overviewClientFilter === "all"
                  ? `Client engine overview (${visibleOverviewClients.length} of ${allClients.length} clients shown)`
                  : `Client engine overview (${visibleOverviewClients.length} of ${activeOverviewClients.length} active clients shown${hiddenArchivedSuspendedCount > 0 ? ` · ${hiddenArchivedSuspendedCount} archived/suspended hidden` : ""})`}
              </h2>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  disabled={!s2Ready || bridgedLiveClientsCount === 0 || isBusy}
                  onClick={() => handleVerifySheetParity(true)}
                  title={
                    bridgedLiveClientsCount === 0
                      ? "No clients currently have Google Sheet live or dry-run bridge enabled."
                      : "Compare live Google Sheet Dashboard & Cash figures against Supabase for all bridged clients."
                  }
                  style={{
                    padding: "5px 10px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #93c5fd",
                    background: !s2Ready || bridgedLiveClientsCount === 0 ? "#f3f4f6" : "#eff6ff",
                    color: !s2Ready || bridgedLiveClientsCount === 0 ? "#9ca3af" : "#1e40af",
                    cursor: !s2Ready || bridgedLiveClientsCount === 0 ? "not-allowed" : isBusy ? "wait" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "5px",
                  }}
                >
                  {activeOp?.key === "verify_bridge_parity" && <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />}
                  <span>
                    {activeOp?.key === "verify_bridge_parity"
                      ? "Checking parity..."
                      : `Verify sheet parity (${bridgedLiveClientsCount})`}
                  </span>
                </button>

                <select
                  aria-label="Filter clients in overview"
                  value={overviewClientFilter}
                  onChange={(e) => setOverviewClientFilter(e.target.value)}
                  style={{
                    padding: "5px 10px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#334155",
                    cursor: "pointer",
                  }}
                >
                  <option value="active_migrated">
                    {`Active migrated & selected (${activeMigratedOverviewClients.length})`}
                  </option>
                  <option value="active_all">
                    {`All active clients (${activeOverviewClients.length})`}
                  </option>
                  <option value="all">
                    {`Show all clients (${allClients.length})`}
                  </option>
                </select>
              </div>
            </div>

            {parityReport && (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "12px 14px",
                  borderRadius: "8px",
                  background: "#f8fafc",
                  border: `1px solid ${parityReport.errorClientsCount > 0 ? "#fecaca" : parityReport.mismatchClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "10px",
                    flexWrap: "wrap",
                    marginBottom: "8px",
                  }}
                >
                  <div style={{ fontSize: "12px", fontWeight: 700, color: "#0f172a" }}>
                    {`Sheet parity check (${formatTimestamp(parityReport.checkedAt)}) — ${parityReport.matchedClientsCount || 0} of ${parityReport.clientsChecked || 0} bridged clients match 100% on Dashboard & Cash`}
                  </div>
                  <button
                    type="button"
                    onClick={() => setParityReport(null)}
                    style={{
                      padding: "3px 8px",
                      fontSize: "11px",
                      fontWeight: 600,
                      borderRadius: "5px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#475569",
                      cursor: "pointer",
                    }}
                  >
                    Hide report
                  </button>
                </div>

                {Array.isArray(parityReport.results) && parityReport.results.length > 0 ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                    {parityReport.results.map((r) => {
                      const hasErr = Boolean(r.error || r.lastError);
                      const hasDiff = r.totalMismatchCount > 0;
                      const badgeBg = hasErr ? "#fee2e2" : hasDiff ? "#fef3c7" : "#dcfce7";
                      const badgeFg = hasErr ? "#991b1b" : hasDiff ? "#92400e" : "#166534";
                      const badgeText = hasErr
                        ? "Error"
                        : hasDiff
                          ? `Dashboard ${r.dashboardMismatchCount} · Cash ${r.cashMismatchCount} diff(s)`
                          : "Dashboard & Cash match";
                      return (
                        <div
                          key={r.clientName}
                          style={{
                            background: "#ffffff",
                            border: "1px solid #e2e8f0",
                            borderRadius: "6px",
                            padding: "8px 10px",
                            fontSize: "11.5px",
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "7px", flexWrap: "wrap" }}>
                              <strong style={{ color: "#0f172a" }}>{r.clientName}</strong>
                              <span
                                style={{
                                  padding: "1px 7px",
                                  borderRadius: "999px",
                                  fontSize: "10.5px",
                                  fontWeight: 600,
                                  background: badgeBg,
                                  color: badgeFg,
                                }}
                              >
                                {badgeText}
                              </span>
                              <span style={{ fontSize: "10.5px", color: r.driveInSync ? "#64748b" : "#b45309", fontWeight: r.driveInSync ? 500 : 600 }}>
                                {r.driveInSync
                                  ? `Drive v${r.driveVersion || "?"}`
                                  : `Pending sheet edit (live v${r.driveVersion || "?"} vs synced v${r.lastSyncedDriveVersion || "?"})`}
                              </span>
                            </div>
                            <button
                              type="button"
                              onClick={() => handleSelectClient(r.clientName)}
                              style={{
                                padding: "2px 8px",
                                fontSize: "10.5px",
                                fontWeight: 600,
                                borderRadius: "4px",
                                border: "1px solid #cbd5e1",
                                background: "#f8fafc",
                                color: "#334155",
                                cursor: "pointer",
                              }}
                            >
                              Select
                            </button>
                          </div>
                          {(r.error || r.lastError) && (
                            <div style={{ marginTop: "4px", color: "#b91c1c", fontSize: "11px" }}>
                              {r.error || r.lastError}
                            </div>
                          )}
                          {Array.isArray(r.sampleMismatches) && r.sampleMismatches.length > 0 && (
                            <div style={{ marginTop: "5px", display: "flex", flexDirection: "column", gap: "2px", fontSize: "11px", color: "#475569" }}>
                              {r.sampleMismatches.slice(0, 5).map((m, mIdx) => (
                                <div key={mIdx}>
                                  <strong>{`${m.tab}!${m.cell}`}</strong>
                                  {` (${m.rowLabel} · ${m.colLabel}): Sheet ${formatParityValue(m.sheetValue)} vs Supabase ${formatParityValue(m.supabaseValue)}`}
                                </div>
                              ))}
                              {r.totalMismatchCount > 5 && (
                                <div style={{ color: "#64748b", fontSize: "10.5px" }}>
                                  {`+${r.totalMismatchCount - 5} more difference(s)`}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div style={{ fontSize: "11.5px", color: "#64748b" }}>
                    No bridged clients found to check.
                  </div>
                )}
              </div>
            )}

            {allClients.length === 0 ? (
              <div
                style={{
                  padding: "16px",
                  borderRadius: "6px",
                  background: "#f8fafc",
                  border: "1px solid #e2e8f0",
                  fontSize: "12px",
                  color: "#64748b",
                  textAlign: "center",
                }}
              >
                No Supabase client records returned yet. Click Refresh above or check Supabase connectivity.
              </div>
            ) : (
              <div
                style={{
                  maxHeight: "280px",
                  overflowY: "auto",
                  border: "1px solid #e2e8f0",
                  borderRadius: "8px",
                }}
              >
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11.5px" }}>
                  <thead>
                    <tr style={{ background: "#f1f5f9", textAlign: "left", borderBottom: "1px solid #e2e8f0" }}>
                      <th style={{ padding: "8px 10px", color: "#475569" }}>Client</th>
                      <th style={{ padding: "8px 10px", color: "#475569" }}>Engine mode</th>
                      <th style={{ padding: "8px 10px", color: "#475569" }}>Virtual workbook</th>
                      <th style={{ padding: "8px 10px", color: "#475569" }}>Client sheet links</th>
                      <th style={{ padding: "8px 10px", color: "#475569" }}>Integrations</th>
                      <th style={{ padding: "8px 10px", color: "#475569" }}>Auto sync (Inv / CRM / Exp)</th>
                      <th style={{ padding: "8px 10px", color: "#475569", textAlign: "right" }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleOverviewClients.length === 0 && (
                      <tr>
                        <td colSpan={7} style={{ padding: "16px", textAlign: "center", color: "#64748b", fontSize: "12px" }}>
                          No matching clients for this filter. Choose &quot;Show all clients&quot; above to view archived or suspended clients.
                        </td>
                      </tr>
                    )}
                    {visibleOverviewClients.map((c) => {
                      const isSelected =
                        String(c.client_name || "").trim().toUpperCase() ===
                        String(activeClientName || "").trim().toUpperCase();
                      const effectiveStatus = getEffectiveClientStatus(c);
                      const isArchivedOrSuspended = isArchivedOrSuspendedClient(c);
                      const isSupabase = c.master_mode === "supabase";
                      const isClientSupabase = c.client_mode === "supabase";
                      const mTabs = c.masterTabCount || 0;
                      const rTabs = c.reconTabCount || 0;
                      const cTabs = c.clientTabCount || 0;
                      const hasTabs = mTabs + rTabs + cTabs > 0;
                      const mat = Boolean(c.materializedAt);
                      const tools = [c.accountingTool, c.crmTool].filter(Boolean).join(" · ") || "—";

                      return (
                        <tr
                          key={c.id || c.client_name}
                          style={{
                            borderBottom: "1px solid #f1f5f9",
                            background: isSelected ? "#eff6ff" : "#ffffff",
                          }}
                        >
                          <td style={{ padding: "8px 10px", fontWeight: 700, color: "#0f172a" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                              <span>{c.client_name}</span>
                              {isSelected && (
                                <span
                                  style={{
                                    fontSize: "10px",
                                    fontWeight: 600,
                                    padding: "1px 6px",
                                    borderRadius: "4px",
                                    background: "#dbeafe",
                                    color: "#1e40af",
                                  }}
                                >
                                  Selected
                                </span>
                              )}
                              {isArchivedOrSuspended && (
                                <span
                                  style={{
                                    fontSize: "10px",
                                    fontWeight: 600,
                                    padding: "1px 6px",
                                    borderRadius: "4px",
                                    background: effectiveStatus === "suspended" ? "#f3e8ff" : "#f1f5f9",
                                    color: effectiveStatus === "suspended" ? "#6b21a8" : "#475569",
                                  }}
                                >
                                  {effectiveStatus === "suspended"
                                    ? "Suspended"
                                    : effectiveStatus === "archived"
                                      ? "Archived"
                                      : "Inactive"}
                                </span>
                              )}
                            </div>
                          </td>
                          <td style={{ padding: "8px 10px" }}>
                            <div style={{ display: "inline-flex", gap: "4px", flexWrap: "wrap" }}>
                              <span
                                style={{
                                  padding: "2px 7px",
                                  borderRadius: "999px",
                                  fontWeight: 600,
                                  fontSize: "10px",
                                  background: isSupabase ? "#dcfce7" : "#f1f5f9",
                                  color: isSupabase ? "#166534" : "#475569",
                                }}
                              >
                                {isSupabase ? "Master: Supabase" : "Master: Sheets"}
                              </span>
                              <span
                                style={{
                                  padding: "2px 7px",
                                  borderRadius: "999px",
                                  fontWeight: 600,
                                  fontSize: "10px",
                                  background: isClientSupabase ? "#dbeafe" : "#f1f5f9",
                                  color: isClientSupabase ? "#1e40af" : "#475569",
                                }}
                              >
                                {isClientSupabase
                                  ? c.sheetBridgeMode === "live"
                                    ? "Portal: Supabase + Sheet"
                                    : c.sheetBridgeMode === "dry_run"
                                      ? "Portal: Supabase (dry run)"
                                      : "Portal: Supabase"
                                  : "Portal: Sheets"}
                              </span>
                              {isClientSupabase && (c.sheetBridgeMode === "live" || c.sheetBridgeMode === "dry_run") && (() => {
                                const bState = c.sheetBridgeState || {};
                                const hasErr = Boolean(bState.lastError);
                                const hasConflict = Number(bState.recentLogs?.[0]?.conflictCount || 0) > 0;
                                if (hasErr) {
                                  return (
                                    <span
                                      title={bState.lastError}
                                      style={{
                                        padding: "2px 7px",
                                        borderRadius: "999px",
                                        fontWeight: 600,
                                        fontSize: "10px",
                                        background: "#fee2e2",
                                        color: "#991b1b",
                                        border: "1px solid #fecaca",
                                      }}
                                    >
                                      Bridge error
                                    </span>
                                  );
                                }
                                if (hasConflict) {
                                  return (
                                    <span
                                      title={bState.lastSummary || "Same-cell conflict recorded"}
                                      style={{
                                        padding: "2px 7px",
                                        borderRadius: "999px",
                                        fontWeight: 600,
                                        fontSize: "10px",
                                        background: "#fef3c7",
                                        color: "#92400e",
                                        border: "1px solid #fde68a",
                                      }}
                                    >
                                      Conflict
                                    </span>
                                  );
                                }
                                if (c.sheetBridgeMode === "live") {
                                  return (
                                    <span
                                      title={bState.lastSummary || "Sheet bridge active"}
                                      style={{
                                        padding: "2px 7px",
                                        borderRadius: "999px",
                                        fontWeight: 600,
                                        fontSize: "10px",
                                        background: "#dcfce7",
                                        color: "#166534",
                                      }}
                                    >
                                      In sync
                                    </span>
                                  );
                                }
                                return null;
                              })()}
                              {c.jobsMode === "relational" && (
                                <span
                                  title={
                                    c.relationalJobsState?.lastBackfilledAt
                                      ? `Backfilled ${c.relationalJobsState.confirmedJobsCount || 0} confirmed / ${c.relationalJobsState.pipelineJobsCount || 0} pipeline jobs`
                                      : "Phase 2 relational jobs enabled"
                                  }
                                  style={{
                                    padding: "2px 7px",
                                    borderRadius: "999px",
                                    fontWeight: 600,
                                    fontSize: "10px",
                                    background: "#e0e7ff",
                                    color: "#3730a3",
                                  }}
                                >
                                  Jobs: relational
                                </span>
                              )}
                            </div>
                          </td>
                          <td style={{ padding: "8px 10px", color: hasTabs ? "#1e293b" : "#94a3b8" }}>
                            {hasTabs ? `${mTabs} master / ${rTabs} recon / ${cTabs} client` : "Not synced"}
                          </td>
                          <td style={{ padding: "8px 10px" }}>
                            <span
                              style={{
                                padding: "2px 6px",
                                borderRadius: "4px",
                                fontWeight: 600,
                                fontSize: "10px",
                                background: mat ? "#dcfce7" : "#f8fafc",
                                color: mat ? "#166534" : "#64748b",
                                border: mat ? "none" : "1px solid #e2e8f0",
                              }}
                            >
                              {mat ? "IMPORTRANGEs removed" : "Legacy IMPORTRANGE"}
                            </span>
                          </td>
                          <td style={{ padding: "8px 10px", color: "#334155" }}>{tools}</td>
                          <td style={{ padding: "8px 10px", color: "#334155", fontFamily: "monospace", fontSize: "10.5px" }}>
                            {`${formatFreqLabel(c.invFreq)} / ${formatFreqLabel(c.crmFreq)} / ${formatFreqLabel(c.expFreq)}`}
                          </td>
                          <td style={{ padding: "8px 10px", textAlign: "right" }}>
                            <div style={{ display: "inline-flex", gap: "5px", alignItems: "center" }}>
                              <button
                                type="button"
                                onClick={() => handleSelectClient(c.client_name)}
                                style={{
                                  padding: "3px 8px",
                                  fontSize: "10.5px",
                                  fontWeight: 600,
                                  borderRadius: "4px",
                                  border: `1px solid ${isSelected ? "#93c5fd" : "#cbd5e1"}`,
                                  background: isSelected ? "#dbeafe" : "#ffffff",
                                  color: isSelected ? "#1e40af" : "#334155",
                                  cursor: "pointer",
                                }}
                              >
                                {isSelected ? "Active" : "Select"}
                              </button>
                              {hasTabs && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (!isSelected) handleSelectClient(c.client_name);
                                      setInspectorInitialRole("master");
                                      setInspectorOpen(true);
                                    }}
                                    style={{
                                      padding: "3px 7px",
                                      fontSize: "10.5px",
                                      fontWeight: 600,
                                      borderRadius: "4px",
                                      border: "1px solid #cbd5e1",
                                      background: "#f8fafc",
                                      color: "#1e40af",
                                      cursor: "pointer",
                                    }}
                                  >
                                    Tabs
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (!isSelected) handleSelectClient(c.client_name);
                                      setInspectorInitialRole("executions");
                                      setInspectorOpen(true);
                                    }}
                                    style={{
                                      padding: "3px 7px",
                                      fontSize: "10.5px",
                                      fontWeight: 600,
                                      borderRadius: "4px",
                                      border: "1px solid #cbd5e1",
                                      background: "#f8fafc",
                                      color: "#0f172a",
                                      cursor: "pointer",
                                    }}
                                  >
                                    Logs
                                  </button>
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* SECTION 3: Migration (Steps/Buttons 1-5) */}
          <div style={cardStyle}>
            <div style={{ marginBottom: "12px" }}>
              <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                Migration — {activeClientName}
              </h2>
              <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                Step-by-step migration controls for moving {activeClientName} Master, Recon, and Client Portal workbooks from Google Sheets to Supabase.
              </p>
            </div>

            {/* Step 1 Banner */}
            <div
              style={{
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "12px 14px",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "12px",
                flexWrap: "wrap",
                marginBottom: "12px",
              }}
            >
              <div>
                <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#1e293b" }}>
                  1. {activeClientName} Master & Recon workbook sync ({activeClientObj?.masterTabCount || 0} master / {activeClientObj?.reconTabCount || 0} recon tabs)
                </div>
                <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                  {hasRealMasterSheet
                    ? "Copies all Master & Recon tabs, values, formulas, invoices, and direct costs from Google Sheets into Supabase."
                    : "Provisioned directly in Supabase — no Google Master or Recon sheet exists to sync from."}
                </div>
              </div>
              <button
                type="button"
                onClick={() => handleMigrateClient(activeClientName)}
                disabled={!s2Ready || !hasRealMasterSheet || isBusy}
                style={{
                  padding: "7px 14px",
                  fontSize: "12px",
                  fontWeight: 600,
                  color: "#ffffff",
                  background: !s2Ready || !hasRealMasterSheet || isBusy ? "#94a3b8" : "#1a56db",
                  border: "none",
                  borderRadius: "6px",
                  cursor: !s2Ready || !hasRealMasterSheet ? "not-allowed" : isBusy ? "wait" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                {activeOp?.key === "migrate" && <Spinner size={12} color="#ffffff" style={{ marginRight: 0 }} />}
                <span>
                  {activeOp?.key === "migrate"
                    ? `Syncing ${activeClientName}...`
                    : `1. Sync ${activeClientName} Master & Recon`}
                </span>
              </button>
            </div>

            {/* Step 2 & Step 3 */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
                gap: "12px",
                marginBottom: "12px",
              }}
            >
              {/* Step 2 */}
              <div
                style={{
                  background: "#f8fafc",
                  border: "1px solid #e2e8f0",
                  borderRadius: "8px",
                  padding: "12px 14px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "12px",
                  flexWrap: "wrap",
                }}
              >
                <div style={{ flex: "1 1 200px" }}>
                  <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#1e293b" }}>
                    2. {activeClientName} Client Sheet IMPORTRANGE links
                  </div>
                  <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                    {!hasRealClientSheet
                      ? `Provisioned directly in Supabase — no Google Client Sheet exists.`
                      : !hasRealMasterSheet
                        ? `Client Sheet is already materialized (Master runs natively in Supabase).`
                        : isMaterialized
                          ? `IMPORTRANGEs removed: ${activeClientName} Client Sheet uses direct values (original formulas backed up).`
                          : `Replaces Master Sheet IMPORTRANGE formulas on ${activeClientName} Client Sheet (with 1-click rollback).`}
                  </div>
                </div>

                <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    disabled={!s2Ready || !hasRealClientSheet || !hasRealMasterSheet || isBusy}
                    onClick={() => handleMaterialize(false, activeClientName)}
                    style={{
                      padding: "6px 11px",
                      fontSize: "11.5px",
                      fontWeight: 600,
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: isMaterialized ? "#dcfce7" : "#ffffff",
                      color: !hasRealClientSheet || !hasRealMasterSheet ? "#94a3b8" : isMaterialized ? "#166534" : "#1e293b",
                      cursor: !s2Ready || !hasRealClientSheet || !hasRealMasterSheet ? "not-allowed" : isBusy ? "wait" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {activeOp?.key === "materialize" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                    <span>
                      {activeOp?.key === "materialize"
                        ? "Working..."
                        : isMaterialized
                          ? "Re-sync Client Sheet values"
                          : "2. Remove Master IMPORTRANGEs"}
                    </span>
                  </button>
                  {isMaterialized && hasRealClientSheet && hasRealMasterSheet && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleMaterialize(true, activeClientName)}
                      style={{
                        padding: "6px 10px",
                        fontSize: "11.5px",
                        fontWeight: 600,
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: "#475569",
                        cursor: isBusy ? "wait" : "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                      }}
                    >
                      {activeOp?.key === "restore_ir" && <Spinner size={11} color="#475569" style={{ marginRight: 0 }} />}
                      <span>{activeOp?.key === "restore_ir" ? "Restoring..." : "Restore IMPORTRANGEs"}</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Step 3 */}
              <div
                style={{
                  background: "#f8fafc",
                  border: "1px solid #e2e8f0",
                  borderRadius: "8px",
                  padding: "12px 14px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "12px",
                  flexWrap: "wrap",
                }}
              >
                <div style={{ flex: "1 1 200px" }}>
                  <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#1e293b" }}>
                    3. {activeClientName} Master & Recon engine mode
                  </div>
                  <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                    {activeClientMode === "supabase"
                      ? hasRealMasterSheet
                        ? `Active: all ${activeClientName} Master & Recon reads, writes, comparisons, and syncs run on Supabase.`
                        : `Active (Supabase-native): ${activeClientName} Master & Recon run on Supabase (no Google Master Sheet).`
                      : `Legacy: ${activeClientName} is currently reading from its Google Master & Recon sheets.`}
                  </div>
                </div>

                <div style={{ display: "inline-flex", background: "#e2e8f0", borderRadius: "6px", padding: "3px", gap: "3px" }}>
                  <button
                    type="button"
                    disabled={!hasRealMasterSheet || isBusy}
                    title={!hasRealMasterSheet ? "No Google Master Sheet was provisioned for this client." : undefined}
                    onClick={() => handleSetMasterMode("sheet", activeClientName)}
                    style={{
                      padding: "5px 10px",
                      fontSize: "12px",
                      fontWeight: 600,
                      borderRadius: "5px",
                      border: "none",
                      cursor: !hasRealMasterSheet ? "not-allowed" : isBusy ? "wait" : "pointer",
                      background: activeClientMode === "sheet" ? "#ffffff" : "transparent",
                      color: !hasRealMasterSheet ? "#94a3b8" : activeClientMode === "sheet" ? "#0f172a" : "#475569",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {activeOp?.key === "master_mode_sheet" && <Spinner size={11} color="#0f172a" style={{ marginRight: 0 }} />}
                    <span>{activeOp?.key === "master_mode_sheet" ? "Switching..." : "Google Sheets"}</span>
                  </button>
                  <button
                    type="button"
                    disabled={!s2Ready || !hasVirtualTabs || isBusy}
                    onClick={() => handleSetMasterMode("supabase", activeClientName)}
                    style={{
                      padding: "5px 10px",
                      fontSize: "12px",
                      fontWeight: 600,
                      borderRadius: "5px",
                      border: "none",
                      cursor: !s2Ready || !hasVirtualTabs ? "not-allowed" : isBusy ? "wait" : "pointer",
                      background: activeClientMode === "supabase" ? "#166534" : "transparent",
                      color: activeClientMode === "supabase" ? "#ffffff" : "#475569",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {activeOp?.key === "master_mode_supabase" && (
                      <Spinner size={11} color={activeClientMode === "supabase" ? "#ffffff" : "#166534"} style={{ marginRight: 0 }} />
                    )}
                    <span>{activeOp?.key === "master_mode_supabase" ? "Switching..." : "Supabase engine"}</span>
                  </button>
                </div>
              </div>
            </div>

            {/* Step 4 & Step 5 */}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
                gap: "12px",
              }}
            >
              {/* Step 4 */}
              <div
                style={{
                  background: "#f8fafc",
                  border: "1px solid #e2e8f0",
                  borderRadius: "8px",
                  padding: "12px 14px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "12px",
                  flexWrap: "wrap",
                }}
              >
                <div style={{ flex: "1 1 200px" }}>
                  <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#1e293b" }}>
                    4. {activeClientName} Client Sheet & Supabase data sync ({activeClientObj?.clientTabCount || 0} tabs)
                  </div>
                  <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                    {!hasRealClientSheet
                      ? `Provisioned directly in Supabase (${activeClientObj?.clientTabCount || 31} virtual Client tabs seeded — no Google Client Sheet exists).`
                      : hasClientVirtualTabs
                        ? `Seeded: ${activeClientObj?.clientTabCount || 31} Client Sheet tabs & cell notes stored in Supabase.`
                        : `Copy ${activeClientName} Client Sheet tabs (values, formulas & cell notes) between Google Sheets and Supabase.`}
                  </div>
                </div>

                <div style={{ display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" }}>
                  {hasClientVirtualTabs && (
                    <button
                      type="button"
                      onClick={() => {
                        setInspectorInitialRole("client");
                        setInspectorOpen(true);
                      }}
                      style={{
                        padding: "6px 10px",
                        fontSize: "11.5px",
                        fontWeight: 600,
                        borderRadius: "6px",
                        border: "1px solid #93c5fd",
                        background: "#eff6ff",
                        color: "#1e40af",
                        cursor: "pointer",
                      }}
                    >
                      Inspect client tabs
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={!s2Ready || !hasRealClientSheet || isBusy}
                    onClick={() => handleSeedClientSheet(activeClientName, hasClientVirtualTabs)}
                    style={{
                      padding: "6px 11px",
                      fontSize: "11.5px",
                      fontWeight: 600,
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: hasClientVirtualTabs ? "#dcfce7" : "#ffffff",
                      color: !hasRealClientSheet ? "#94a3b8" : hasClientVirtualTabs ? "#166534" : "#1e293b",
                      cursor: !s2Ready || !hasRealClientSheet ? "not-allowed" : isBusy ? "wait" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {activeOp?.key === "seed_client" && <Spinner size={11} color="#166534" style={{ marginRight: 0 }} />}
                    <span>
                      {activeOp?.key === "seed_client"
                        ? "Pushing to Supabase..."
                        : "Push sheet data to Supabase"}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={!s2Ready || !hasRealClientSheet || !hasClientVirtualTabs || isBusy}
                    title={
                      !hasRealClientSheet
                        ? "No Google Client Sheet is linked for this client."
                        : !hasClientVirtualTabs
                          ? "Run Push sheet data to Supabase first so Supabase has Client data to push."
                          : "Overwrite editable cells and notes on the Google Client Sheet to match Supabase (formulas stay intact)."
                    }
                    onClick={() => handlePushSupabaseToSheet(activeClientName)}
                    style={{
                      padding: "6px 11px",
                      fontSize: "11.5px",
                      fontWeight: 600,
                      borderRadius: "6px",
                      border: "1px solid #93c5fd",
                      background: !s2Ready || !hasRealClientSheet || !hasClientVirtualTabs ? "#f1f5f9" : "#ffffff",
                      color: !s2Ready || !hasRealClientSheet || !hasClientVirtualTabs ? "#94a3b8" : "#1e40af",
                      cursor:
                        !s2Ready || !hasRealClientSheet || !hasClientVirtualTabs
                          ? "not-allowed"
                          : isBusy
                            ? "wait"
                            : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {activeOp?.key === "push_supabase_to_sheet" && (
                      <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                    )}
                    <span>
                      {activeOp?.key === "push_supabase_to_sheet"
                        ? "Pushing to sheet..."
                        : "Push Supabase data to sheet"}
                    </span>
                  </button>
                </div>
              </div>

              {/* Step 5 */}
              <div
                style={{
                  background: "#f8fafc",
                  border: "1px solid #e2e8f0",
                  borderRadius: "8px",
                  padding: "12px 14px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "12px",
                  flexWrap: "wrap",
                }}
              >
                <div style={{ flex: "1 1 200px" }}>
                  <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#1e293b" }}>
                    5. {activeClientName} Client Portal engine mode
                  </div>
                  <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                    {activeClientPortalMode === "supabase"
                      ? hasRealClientSheet
                        ? `Active: all ${activeClientName} Pulse Portal views, edits, and formula calculations run 100% on Supabase.`
                        : `Active (Supabase-native): ${activeClientName} Pulse Portal runs on Supabase (no Google Client Sheet).`
                      : `Legacy: ${activeClientName} Pulse Portal is currently reading and writing to its Google Client Sheet.`}
                  </div>
                </div>

                <div style={{ display: "inline-flex", background: "#e2e8f0", borderRadius: "6px", padding: "3px", gap: "3px" }}>
                  <button
                    type="button"
                    disabled={!hasRealClientSheet || isBusy}
                    title={!hasRealClientSheet ? "No Google Client Sheet was provisioned for this client." : undefined}
                    onClick={() => handleSetClientMode("sheet", activeClientName)}
                    style={{
                      padding: "5px 10px",
                      fontSize: "12px",
                      fontWeight: 600,
                      borderRadius: "5px",
                      border: "none",
                      cursor: !hasRealClientSheet ? "not-allowed" : isBusy ? "wait" : "pointer",
                      background: activeClientPortalMode === "sheet" ? "#ffffff" : "transparent",
                      color: !hasRealClientSheet ? "#94a3b8" : activeClientPortalMode === "sheet" ? "#0f172a" : "#475569",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {activeOp?.key === "client_mode_sheet" && <Spinner size={11} color="#0f172a" style={{ marginRight: 0 }} />}
                    <span>{activeOp?.key === "client_mode_sheet" ? "Switching..." : "Google Sheets"}</span>
                  </button>
                  <button
                    type="button"
                    disabled={!s2Ready || !hasClientVirtualTabs || isBusy}
                    onClick={() => handleSetClientMode("supabase", activeClientName)}
                    style={{
                      padding: "5px 10px",
                      fontSize: "12px",
                      fontWeight: 600,
                      borderRadius: "5px",
                      border: "none",
                      cursor: !s2Ready || !hasClientVirtualTabs ? "not-allowed" : isBusy ? "wait" : "pointer",
                      background: activeClientPortalMode === "supabase" ? "#1e40af" : "transparent",
                      color: activeClientPortalMode === "supabase" ? "#ffffff" : "#475569",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {activeOp?.key === "client_mode_supabase" && (
                      <Spinner size={11} color={activeClientPortalMode === "supabase" ? "#ffffff" : "#1e40af"} style={{ marginRight: 0 }} />
                    )}
                    <span>{activeOp?.key === "client_mode_supabase" ? "Switching..." : "Supabase engine"}</span>
                  </button>
                </div>
              </div>
            </div>

            {/* Step 6: Bidirectional Google Sheet bridge */}
            <div
              style={{
                marginTop: "12px",
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "12px 14px",
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "12px",
                  flexWrap: "wrap",
                }}
              >
                <div style={{ flex: "1 1 260px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    <span style={{ fontSize: "12.5px", fontWeight: 700, color: "#1e293b" }}>
                      6. {activeClientName} Google Sheet bidirectional bridge
                    </span>
                    <span
                      style={{
                        padding: "2px 7px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background:
                          activeSheetBridgeMode === "live"
                            ? "#dcfce7"
                            : activeSheetBridgeMode === "dry_run"
                              ? "#fef3c7"
                              : "#e2e8f0",
                        color:
                          activeSheetBridgeMode === "live"
                            ? "#166534"
                            : activeSheetBridgeMode === "dry_run"
                              ? "#92400e"
                              : "#475569",
                      }}
                    >
                      {activeSheetBridgeMode === "live"
                        ? "Live sync"
                        : activeSheetBridgeMode === "dry_run"
                          ? "Dry run"
                          : "Off"}
                    </span>
                  </div>
                  <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "3px", lineHeight: 1.45 }}>
                    {!hasRealClientSheet
                      ? "No Google Client Sheet is linked for this tenant."
                      : activeClientPortalMode !== "supabase" || !hasClientVirtualTabs
                        ? "Requires Step 4 (Push sheet data to Supabase) and Step 5 (Supabase engine) to be active before enabling."
                        : activeSheetBridgeMode === "live"
                          ? `Supabase-primary with automatic 3-way cell sync to and from ${activeClientName}'s editable Google Client Sheet (Drive v${activeSheetBridgeState?.lastSyncedDriveVersion || "?"}).`
                          : activeSheetBridgeMode === "dry_run"
                            ? `Logs exact outbound cell diffs without writing to ${activeClientName}'s Google Sheet (Drive v${activeSheetBridgeState?.lastSyncedDriveVersion || "?"}).`
                            : "Turn on Dry run first to preview diffs safely, then Live sync when verified."}
                  </div>
                  {activeSheetBridgeState?.lastSummary && (
                    <div style={{ fontSize: "11px", color: "#334155", marginTop: "4px" }}>
                      <strong>Latest status:</strong> {activeSheetBridgeState.lastSummary}
                      {activeSheetBridgeState.lastInboundAt && (
                        <span> · Inbound {formatTimestamp(activeSheetBridgeState.lastInboundAt)}</span>
                      )}
                      {activeSheetBridgeState.lastOutboundAt && (
                        <span> · Outbound {formatTimestamp(activeSheetBridgeState.lastOutboundAt)}</span>
                      )}
                    </div>
                  )}
                  {activeSheetBridgeState?.lastError && (
                    <div style={{ fontSize: "11px", color: "#dc2626", marginTop: "3px" }}>
                      <strong>Last error:</strong> {activeSheetBridgeState.lastError}
                    </div>
                  )}
                </div>

                <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                  <div style={{ display: "inline-flex", background: "#e2e8f0", borderRadius: "6px", padding: "3px", gap: "3px" }}>
                    {[
                      { id: "off", label: "Off" },
                      { id: "dry_run", label: "Dry run" },
                      { id: "live", label: "Live sync" },
                    ].map((opt) => {
                      const canEnable = s2Ready && hasRealClientSheet && hasClientVirtualTabs && activeClientPortalMode === "supabase";
                      const disabledOpt = (opt.id !== "off" && !canEnable) || isBusy;
                      const isActive = activeSheetBridgeMode === opt.id;
                      const activeBg =
                        opt.id === "live" ? "#166534" : opt.id === "dry_run" ? "#b45309" : "#ffffff";
                      const activeFg = opt.id === "off" ? "#0f172a" : "#ffffff";
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          disabled={disabledOpt}
                          title={
                            opt.id !== "off" && !canEnable
                              ? "Requires Step 4 (Push sheet data to Supabase), Step 5 (Supabase engine), and a linked Google Client Sheet."
                              : undefined
                          }
                          onClick={() => handleSetSheetBridgeMode(opt.id, activeClientName)}
                          style={{
                            padding: "5px 10px",
                            fontSize: "12px",
                            fontWeight: 600,
                            borderRadius: "5px",
                            border: "none",
                            cursor: disabledOpt && !isBusy ? "not-allowed" : isBusy ? "wait" : "pointer",
                            background: isActive ? activeBg : "transparent",
                            color: disabledOpt && opt.id !== "off" && !isActive ? "#94a3b8" : isActive ? activeFg : "#475569",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "5px",
                          }}
                        >
                          {activeOp?.key === `bridge_mode_${opt.id}` && (
                            <Spinner size={11} color={isActive ? activeFg : "#475569"} style={{ marginRight: 0 }} />
                          )}
                          <span>{opt.label}</span>
                        </button>
                      );
                    })}
                  </div>

                  {activeSheetBridgeMode !== "off" && (
                    <>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleSheetBridgeSync("inbound", false, activeClientName)}
                        style={{
                          padding: "6px 10px",
                          fontSize: "11.5px",
                          fontWeight: 600,
                          borderRadius: "6px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: "#1e293b",
                          cursor: isBusy ? "wait" : "pointer",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "5px",
                        }}
                      >
                        {activeOp?.key === "bridge_inbound" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                        <span>
                          {activeSheetBridgeMode === "dry_run" ? "Preview inbound diff" : "Pull from sheet now"}
                        </span>
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleSheetBridgeSync("outbound", false, activeClientName)}
                        style={{
                          padding: "6px 10px",
                          fontSize: "11.5px",
                          fontWeight: 600,
                          borderRadius: "6px",
                          border: "1px solid #93c5fd",
                          background: "#eff6ff",
                          color: "#1e40af",
                          cursor: isBusy ? "wait" : "pointer",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "5px",
                        }}
                      >
                        {activeOp?.key === "bridge_outbound" && <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />}
                        <span>
                          {activeSheetBridgeMode === "dry_run" ? "Preview outbound diff" : "Push diff to sheet now"}
                        </span>
                      </button>
                    </>
                  )}
                </div>
              </div>

              {Array.isArray(activeSheetBridgeState?.recentLogs) && activeSheetBridgeState.recentLogs.length > 0 && (
                <div
                  style={{
                    marginTop: "10px",
                    borderTop: "1px solid #e2e8f0",
                    paddingTop: "8px",
                    maxHeight: "190px",
                    overflowY: "auto",
                  }}
                >
                  <div style={{ fontSize: "11px", fontWeight: 700, color: "#475569", marginBottom: "5px" }}>
                    Recent bridge activity
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                    {activeSheetBridgeState.recentLogs.slice(0, 8).map((log, idx) => (
                      <div
                        key={`${log.timestamp || idx}-${idx}`}
                        style={{
                          fontSize: "11px",
                          background: "#ffffff",
                          border: `1px solid ${log.error ? "#fecaca" : "#e2e8f0"}`,
                          borderRadius: "5px",
                          padding: "5px 8px",
                          color: log.error ? "#b91c1c" : "#334155",
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                          <span>
                            <strong style={{ textTransform: "uppercase", fontSize: "10px", marginRight: "6px" }}>
                              [{log.mode === "dry_run" ? "Dry run" : log.mode || "Bridge"}]
                            </strong>
                            {log.summary}
                          </span>
                          <span style={{ color: "#64748b", fontSize: "10px" }}>
                            {formatTimestamp(log.timestamp)}
                          </span>
                        </div>
                        {Array.isArray(log.readableRows) && log.readableRows.length > 0 ? (
                          <div style={{ marginTop: "4px", display: "flex", flexDirection: "column", gap: "3px", fontSize: "11px", color: "#334155" }}>
                            {log.readableRows.slice(0, 8).map((rowItem, rIdx) => (
                              <div key={rIdx} style={{ lineHeight: 1.4 }}>
                                <strong style={{ color: "#0f172a" }}>
                                  {rowItem.directionLabel} · {rowItem.tab} · {rowItem.rowLabel}:
                                </strong>{" "}
                                <span>{rowItem.changesText}</span>
                                {rowItem.moreCount > 0 && (
                                  <span style={{ color: "#64748b" }}> (+{rowItem.moreCount} more)</span>
                                )}
                              </div>
                            ))}
                          </div>
                        ) : Array.isArray(log.sampleDiffs) && log.sampleDiffs.length > 0 ? (
                          <div style={{ marginTop: "3px", fontFamily: "monospace", fontSize: "10px", color: "#475569" }}>
                            {log.sampleDiffs.slice(0, 5).map((d, dIdx) => (
                              <span key={dIdx} style={{ marginRight: "10px" }}>
                                {d.direction === "in" ? "Sheet→SB" : "SB→Sheet"} {d.tab}!{d.cell}: {JSON.stringify(d.from ?? "")} → {JSON.stringify(d.to ?? "")}
                              </span>
                            ))}
                            {log.sampleDiffs.length > 5 && <span>+{log.sampleDiffs.length - 5} more</span>}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* SECTION 4: Supabase 30-minute cron scheduler */}
          <div style={cardStyle}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "12px",
                flexWrap: "wrap",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                  Supabase {formatCronScheduleLabel(cs?.schedule).adjective} cron scheduler
                </h2>
                <span
                  style={{
                    fontSize: "11px",
                    fontWeight: 600,
                    padding: "2px 8px",
                    borderRadius: "999px",
                    background: activeAndRunning ? "#dcfce7" : "#fef3c7",
                    color: activeAndRunning ? "#166534" : "#92400e",
                  }}
                >
                  {activeAndRunning ? `Active (${formatCronScheduleLabel(cs?.schedule).interval})` : "Paused"}
                </span>
                {cs?.lastWebhookReceivedAt && (
                  <span style={{ fontSize: "11.5px", color: "#64748b" }}>
                    Last run: <b>{new Date(cs.lastWebhookReceivedAt).toLocaleString("en-GB")}</b>
                  </span>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                {(() => {
                  const rawSched = String(cs?.schedule || "*/10 * * * *").trim();
                  const normSched = rawSched === "*/1 * * * *" ? "* * * * *" : rawSched;
                  const hasKnownOption = CLOCK_SCHEDULE_OPTIONS.some((o) => o.value === normSched);
                  return (
                    <select
                      aria-label="Wake-clock interval"
                      disabled={!rpcReady || isBusy}
                      value={normSched}
                      onChange={(e) => handleSetClockSchedule(e.target.value)}
                      style={{
                        padding: "6px 10px",
                        fontSize: "12px",
                        fontWeight: 600,
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: !rpcReady ? "#9ca3af" : "#1e293b",
                        cursor: !rpcReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                      }}
                    >
                      {!hasKnownOption && normSched && (
                        <option value={normSched}>{normSched}</option>
                      )}
                      {CLOCK_SCHEDULE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  );
                })()}

                <button
                  type="button"
                  disabled={!rpcReady || isBusy}
                  onClick={handleTriggerClockNow}
                  style={{
                    padding: "6px 12px",
                    fontSize: "12px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: !rpcReady ? "#9ca3af" : "#1e293b",
                    cursor: !rpcReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "5px",
                  }}
                >
                  {activeOp?.key === "clock_trigger" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                  <span>{activeOp?.key === "clock_trigger" ? "Triggering..." : "Run scheduler now"}</span>
                </button>

                <div style={{ display: "inline-flex", background: "#e2e8f0", borderRadius: "6px", padding: "3px", gap: "3px" }}>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => handleSetClockEnabled(false)}
                    style={{
                      padding: "5px 10px",
                      fontSize: "12px",
                      fontWeight: 600,
                      borderRadius: "5px",
                      border: "none",
                      cursor: isBusy ? "wait" : "pointer",
                      background: !clockEnabled ? "#ffffff" : "transparent",
                      color: !clockEnabled ? "#0f172a" : "#475569",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {activeOp?.key === "clock_pause" && <Spinner size={11} color="#0f172a" style={{ marginRight: 0 }} />}
                    <span>Paused</span>
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => handleSetClockEnabled(true)}
                    style={{
                      padding: "5px 10px",
                      fontSize: "12px",
                      fontWeight: 600,
                      borderRadius: "5px",
                      border: "none",
                      cursor: isBusy ? "wait" : "pointer",
                      background: clockEnabled ? "#166534" : "transparent",
                      color: clockEnabled ? "#ffffff" : "#475569",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {activeOp?.key === "clock_enable" && (
                      <Spinner size={11} color={clockEnabled ? "#ffffff" : "#166534"} style={{ marginRight: 0 }} />
                    )}
                    <span>Enabled</span>
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* SECTION 4.5: Phase 2 Relational Jobs Engine */}
          <div style={cardStyle}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "flex-start",
                gap: "12px",
                flexWrap: "wrap",
                marginBottom: "10px",
              }}
            >
              <div>
                <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                  Relational jobs engine (Phase 2)
                </h2>
                <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                  UUID-backed storage for jobs, retainer series, unlimited invoices, and direct expenses with lossless projection back into virtual grids.
                </p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase2Jobs?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase2Jobs?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase2Jobs?.schemaReady ? "Schema ready (0012)" : "Migration 0012 required"}
                </span>
                {stage2Data?.phase2Jobs?.schemaReady && (
                  <span
                    style={{
                      padding: "3px 9px",
                      borderRadius: "999px",
                      fontSize: "11px",
                      fontWeight: 600,
                      background: "#eff6ff",
                      color: "#1e40af",
                    }}
                  >
                    {`${stage2Data.phase2Jobs.relationalModeClientsCount || 0} relational · ${stage2Data.phase2Jobs.backfilledClientsCount || 0}/${allClients.length} backfilled`}
                  </span>
                )}
              </div>
            </div>

            {!stage2Data?.phase2Jobs?.schemaReady && stage2Data?.phase2Jobs?.migrationSql && (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  flexWrap: "wrap",
                  fontSize: "12px",
                  color: "#92400e",
                }}
              >
                <span>
                  Run migration 0012 in the Supabase SQL editor to create pulse_retainer_series, pulse_jobs, pulse_job_invoices, and pulse_job_expenses.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase2Jobs.migrationSql);
                      setCopied0012Sql(true);
                      setTimeout(() => setCopied0012Sql(false), 2500);
                    }
                  }}
                  style={{
                    padding: "5px 10px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #f59e0b",
                    background: "#ffffff",
                    color: "#92400e",
                    cursor: "pointer",
                  }}
                >
                  {copied0012Sql ? "Copied migration 0012 SQL" : "Copy migration 0012 SQL"}
                </button>
              </div>
            )}

            {stage2Data?.phase2Jobs?.schemaReady && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
                  gap: "8px",
                  marginBottom: "12px",
                }}
              >
                {[
                  { label: "Relational jobs", value: stage2Data.phase2Jobs.totalJobs || 0 },
                  { label: "Retainer series", value: stage2Data.phase2Jobs.totalSeries || 0 },
                  { label: "Job invoices", value: stage2Data.phase2Jobs.totalInvoices || 0 },
                  { label: "Direct expenses", value: stage2Data.phase2Jobs.totalExpenses || 0 },
                ].map((stat) => (
                  <div
                    key={stat.label}
                    style={{
                      padding: "8px 10px",
                      borderRadius: "6px",
                      background: "#f8fafc",
                      border: "1px solid #e2e8f0",
                    }}
                  >
                    <div style={{ fontSize: "11px", color: "#64748b" }}>{stat.label}</div>
                    <div style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                      {Number(stat.value).toLocaleString()}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
              <button
                type="button"
                disabled={!stage2Data?.phase2Jobs?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalJobs(false, activeClientName)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase2Jobs?.schemaReady ? "#f3f4f6" : "#ffffff",
                  color: !stage2Data?.phase2Jobs?.schemaReady ? "#9ca3af" : "#1e293b",
                  cursor: !stage2Data?.phase2Jobs?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_jobs_backfill_one" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                <span>{`Backfill ${activeClientName}`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase2Jobs?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalJobs(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase2Jobs?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase2Jobs?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase2Jobs?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase2Jobs?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_jobs_backfill_all" && <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />}
                <span>{`Backfill all clients (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_jobs_parity" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                <span>{`Verify relational parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase2Jobs?.schemaReady || isBusy}
                onClick={() =>
                  handleSetClientJobsMode(
                    activeClientObj?.jobsMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase2Jobs?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.jobsMode === "relational"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase2Jobs?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.jobsMode === "relational"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase2Jobs?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.jobsMode === "relational"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase2Jobs?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.jobsMode === "relational"
                    ? `Revert ${activeClientName} to grid jobs`
                    : `Switch ${activeClientName} to relational jobs`}
                </span>
              </button>

              {activeClientObj?.jobsMode === "relational" && (
                <button
                  type="button"
                  disabled={!stage2Data?.phase2Jobs?.schemaReady || isBusy}
                  onClick={() =>
                    handleSetClientJobsReadMode(
                      activeClientObj?.jobsReadMode === "relational" ? "grid" : "relational",
                      activeClientName
                    )
                  }
                  style={{
                    ...actionBtnBase,
                    background: activeClientObj?.jobsReadMode === "relational" ? "#fff7ed" : "#ecfeff",
                    borderColor: activeClientObj?.jobsReadMode === "relational" ? "#fed7aa" : "#67e8f9",
                    color: activeClientObj?.jobsReadMode === "relational" ? "#9a3412" : "#155e75",
                    cursor: isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>
                    {activeClientObj?.jobsReadMode === "relational"
                      ? `Revert ${activeClientName} to grid reads`
                      : `Switch ${activeClientName} to direct relational reads`}
                  </span>
                </button>
              )}

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalReadParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_jobs_read_parity" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                <span>{`Verify read payload parity (${allClients.length})`}</span>
              </button>
            </div>

            {relationalParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalParityReport.mismatchClientsCount > 0 || relationalParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational jobs parity (${formatTimestamp(relationalParityReport.checkedAt)}) — ${relationalParityReport.matchedClientsCount || 0} of ${relationalParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || `Confirmed: ${r.confirmedJobsCount}, Pipeline: ${r.pipelineJobsCount} (${r.source})`}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `${r.confirmedJobsCount || 0}c/${r.pipelineJobsCount || 0}p (${r.source})` : r.error || `${r.totalMismatchCount} diffs`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* SECTION 4.6: Phase 3 Relational Operating Inputs Engine */}
          <div style={cardStyle}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "flex-start",
                gap: "12px",
                flexWrap: "wrap",
                marginBottom: "10px",
              }}
            >
              <div>
                <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                  Relational operating inputs engine (Phase 3)
                </h2>
                <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                  Zero-cap UUID tables for salaries, outgoings, contractor OutgNotes blocks, NB to find, budgets, cash overrides, and per-bank balances.
                </p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase3Inputs?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase3Inputs?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase3Inputs?.schemaReady ? "Schema ready (0013)" : "Migration 0013 required"}
                </span>
                {stage2Data?.phase3Inputs?.schemaReady && (
                  <span
                    style={{
                      padding: "3px 9px",
                      borderRadius: "999px",
                      fontSize: "11px",
                      fontWeight: 600,
                      background: "#eff6ff",
                      color: "#1e40af",
                    }}
                  >
                    {`${stage2Data.phase3Inputs.inputsModeClientsCount || 0} relational · ${stage2Data.phase3Inputs.inputsReadModeClientsCount || 0} direct reads · ${stage2Data.phase3Inputs.backfilledClientsCount || 0}/${allClients.length} backfilled`}
                  </span>
                )}
              </div>
            </div>

            {!stage2Data?.phase3Inputs?.schemaReady && stage2Data?.phase3Inputs?.migrationSql && (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  flexWrap: "wrap",
                  fontSize: "12px",
                  color: "#92400e",
                }}
              >
                <span>
                  Run migration 0013 in the Supabase SQL editor to create the 7 Phase 3 operating input tables and notes foreign keys.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase3Inputs.migrationSql);
                      setCopied0013Sql(true);
                      setTimeout(() => setCopied0013Sql(false), 2500);
                    }
                  }}
                  style={{
                    padding: "5px 10px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #f59e0b",
                    background: "#ffffff",
                    color: "#92400e",
                    cursor: "pointer",
                  }}
                >
                  {copied0013Sql ? "Copied migration 0013 SQL" : "Copy migration 0013 SQL"}
                </button>
              </div>
            )}

            {stage2Data?.phase3Inputs?.schemaReady && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
                  gap: "8px",
                  marginBottom: "12px",
                }}
              >
                {[
                  { label: "Employees", value: stage2Data.phase3Inputs.totalEmployees || 0 },
                  { label: "Outgoing items", value: stage2Data.phase3Inputs.totalOutgoingItems || 0 },
                  { label: "Contractor entries", value: stage2Data.phase3Inputs.totalContractorEntries || 0 },
                  { label: "Budget lines", value: stage2Data.phase3Inputs.totalBudgetItems || 0 },
                  { label: "Cash adjustments", value: stage2Data.phase3Inputs.totalCashAdjustments || 0 },
                  { label: "Bank balances", value: stage2Data.phase3Inputs.totalCashBankBalances || 0 },
                ].map((stat) => (
                  <div
                    key={stat.label}
                    style={{
                      padding: "8px 10px",
                      borderRadius: "6px",
                      background: "#f8fafc",
                      border: "1px solid #e2e8f0",
                    }}
                  >
                    <div style={{ fontSize: "11px", color: "#64748b" }}>{stat.label}</div>
                    <div style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                      {Number(stat.value).toLocaleString()}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
              <button
                type="button"
                disabled={!stage2Data?.phase3Inputs?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalInputs(false, activeClientName)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase3Inputs?.schemaReady ? "#f3f4f6" : "#ffffff",
                  color: !stage2Data?.phase3Inputs?.schemaReady ? "#9ca3af" : "#1e293b",
                  cursor: !stage2Data?.phase3Inputs?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_inputs_backfill_one" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                <span>{`Backfill ${activeClientName}`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase3Inputs?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalInputs(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase3Inputs?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase3Inputs?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase3Inputs?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase3Inputs?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_inputs_backfill_all" && <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />}
                <span>{`Backfill all clients (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalInputsParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_inputs_parity" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                <span>{`Verify inputs parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase3Inputs?.schemaReady || isBusy}
                onClick={() =>
                  handleSetClientInputsMode(
                    activeClientObj?.inputsMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase3Inputs?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.inputsMode === "relational"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase3Inputs?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.inputsMode === "relational"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase3Inputs?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.inputsMode === "relational"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase3Inputs?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.inputsMode === "relational"
                    ? `Revert ${activeClientName} to grid inputs`
                    : `Switch ${activeClientName} to relational inputs`}
                </span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase3Inputs?.schemaReady || isBusy}
                onClick={() => handleVerifyRelationalInputsReadParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !stage2Data?.phase3Inputs?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_inputs_read_parity" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                <span>{`Verify read payload parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase3Inputs?.schemaReady || activeClientObj?.inputsMode !== "relational" || isBusy}
                onClick={() =>
                  handleSetClientInputsReadMode(
                    activeClientObj?.inputsReadMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background:
                    !stage2Data?.phase3Inputs?.schemaReady || activeClientObj?.inputsMode !== "relational"
                      ? "#f3f4f6"
                      : activeClientObj?.inputsReadMode === "relational"
                        ? "#fef2f2"
                        : "#eff6ff",
                  borderColor:
                    !stage2Data?.phase3Inputs?.schemaReady || activeClientObj?.inputsMode !== "relational"
                      ? "#cbd5e1"
                      : activeClientObj?.inputsReadMode === "relational"
                        ? "#fecaca"
                        : "#93c5fd",
                  color:
                    !stage2Data?.phase3Inputs?.schemaReady || activeClientObj?.inputsMode !== "relational"
                      ? "#9ca3af"
                      : activeClientObj?.inputsReadMode === "relational"
                        ? "#b91c1c"
                        : "#1e40af",
                  cursor:
                    !stage2Data?.phase3Inputs?.schemaReady || activeClientObj?.inputsMode !== "relational"
                      ? "not-allowed"
                      : isBusy
                        ? "wait"
                        : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.inputsReadMode === "relational"
                    ? `Revert ${activeClientName} to grid reads`
                    : `Switch ${activeClientName} to direct relational reads`}
                </span>
              </button>
            </div>

            {relationalInputsReadParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalInputsReadParityReport.mismatchClientsCount > 0 || relationalInputsReadParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational operating inputs read parity (${formatTimestamp(relationalInputsReadParityReport.checkedAt)}) — ${relationalInputsReadParityReport.matchedClientsCount || 0} of ${relationalInputsReadParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalInputsReadParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalInputsReadParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || (r.matched ? "100% match across all 11 PMA & Portal operating-input endpoints" : JSON.stringify(r.sampleMismatches || []))}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? "100% match" : r.error || `${r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {relationalInputsParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalInputsParityReport.mismatchClientsCount > 0 || relationalInputsParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational operating inputs parity (${formatTimestamp(relationalInputsParityReport.checkedAt)}) — ${relationalInputsParityReport.matchedClientsCount || 0} of ${relationalInputsParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalInputsParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalInputsParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || `Employees: ${r.employeesCount}, Outgoings: ${r.outgoingItemsCount}, Entries: ${r.contractorEntriesCount}, Budget: ${r.budgetItemsCount}, Cash: ${r.cashAdjustmentsCount} (${r.source})`}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `${r.employeesCount || 0}e/${r.outgoingItemsCount || 0}o/${r.contractorEntriesCount || 0}n (${r.source})` : r.error || `${r.totalMismatchCount} diffs`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* SECTION 4b: Relational Master Ingestion & Comparison Engine (Phase 4A + 4B) */}
          <div style={cardStyle}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "flex-start",
                gap: "12px",
                flexWrap: "wrap",
                marginBottom: "10px",
              }}
            >
              <div>
                <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                  Relational master ingestion & comparison engine (Phase 4A + 4B)
                </h2>
                <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                  UUID-keyed relational tables for accounting invoices, direct costs, P&L lines, CRM deals, time tracking, and SQL-backed master comparison views.
                </p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase4Master?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase4Master?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase4Master?.schemaReady ? "Schema ready (0014)" : "Migration 0014 required"}
                </span>
                {stage2Data?.phase4Master?.schemaReady && (
                  <span
                    style={{
                      padding: "3px 9px",
                      borderRadius: "999px",
                      fontSize: "11px",
                      fontWeight: 600,
                      background: "#eff6ff",
                      color: "#1e40af",
                    }}
                  >
                    {`${stage2Data.phase4Master.masterIngestionModeClientsCount || 0} relational · ${stage2Data.phase4Master.masterReadModeClientsCount || 0} SQL reads · ${stage2Data.phase4Master.backfilledClientsCount || 0}/${allClients.length} backfilled`}
                  </span>
                )}
              </div>
            </div>

            {!stage2Data?.phase4Master?.schemaReady && stage2Data?.phase4Master?.migrationSql && (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  flexWrap: "wrap",
                  fontSize: "12px",
                  color: "#92400e",
                }}
              >
                <span>
                  Run migration 0014 in the Supabase SQL editor to upgrade the 5 Phase 4 ingestion tables, foreign keys, and master sync config table.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase4Master.migrationSql);
                      setCopied0014Sql(true);
                      setTimeout(() => setCopied0014Sql(false), 2500);
                    }
                  }}
                  style={{
                    padding: "5px 10px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #f59e0b",
                    background: "#ffffff",
                    color: "#92400e",
                    cursor: "pointer",
                  }}
                >
                  {copied0014Sql ? "Copied migration 0014 SQL" : "Copy migration 0014 SQL"}
                </button>
              </div>
            )}

            {stage2Data?.phase4Master?.schemaReady && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
                  gap: "8px",
                  marginBottom: "12px",
                }}
              >
                {[
                  { label: "Accounting invoices", value: stage2Data.phase4Master.totalInvoices || 0 },
                  { label: "Direct costs", value: stage2Data.phase4Master.totalDirectCosts || 0 },
                  { label: "P&L lines", value: stage2Data.phase4Master.totalPlLines || 0 },
                  { label: "CRM deals", value: stage2Data.phase4Master.totalCrmDeals || 0 },
                  { label: "Time entries", value: stage2Data.phase4Master.totalTimeEntries || 0 },
                  { label: "Sync configs", value: stage2Data.phase4Master.totalConfigTabs || 0 },
                ].map((stat) => (
                  <div
                    key={stat.label}
                    style={{
                      padding: "8px 10px",
                      borderRadius: "6px",
                      background: "#f8fafc",
                      border: "1px solid #e2e8f0",
                    }}
                  >
                    <div style={{ fontSize: "11px", color: "#64748b" }}>{stat.label}</div>
                    <div style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                      {Number(stat.value).toLocaleString()}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
              <button
                type="button"
                disabled={!stage2Data?.phase4Master?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalMaster(false, activeClientName)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase4Master?.schemaReady ? "#f3f4f6" : "#ffffff",
                  color: !stage2Data?.phase4Master?.schemaReady ? "#9ca3af" : "#1e293b",
                  cursor: !stage2Data?.phase4Master?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === `backfill_master_${activeClientName}` && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill ${activeClientName}`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase4Master?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalMaster(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase4Master?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase4Master?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase4Master?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase4Master?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "backfill_master_all" && (
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill all clients (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalMasterParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_master_parity" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                <span>{`Verify master parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase4Master?.schemaReady || isBusy}
                onClick={() =>
                  handleSetClientMasterIngestionMode(
                    activeClientObj?.masterIngestionMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase4Master?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.masterIngestionMode === "relational"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase4Master?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.masterIngestionMode === "relational"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase4Master?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.masterIngestionMode === "relational"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase4Master?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.masterIngestionMode === "relational"
                    ? `Revert ${activeClientName} to grid master`
                    : `Switch ${activeClientName} to relational master`}
                </span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalMasterReadParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_master_read_parity" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Verify comparison SQL parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={
                  !stage2Data?.phase4Master?.schemaReady ||
                  activeClientObj?.masterIngestionMode !== "relational" ||
                  isBusy
                }
                onClick={() =>
                  handleSetClientMasterReadMode(
                    activeClientObj?.masterReadMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background:
                    !stage2Data?.phase4Master?.schemaReady || activeClientObj?.masterIngestionMode !== "relational"
                      ? "#f3f4f6"
                      : activeClientObj?.masterReadMode === "relational"
                        ? "#fef2f2"
                        : "#eff6ff",
                  borderColor:
                    !stage2Data?.phase4Master?.schemaReady || activeClientObj?.masterIngestionMode !== "relational"
                      ? "#cbd5e1"
                      : activeClientObj?.masterReadMode === "relational"
                        ? "#fecaca"
                        : "#93c5fd",
                  color:
                    !stage2Data?.phase4Master?.schemaReady || activeClientObj?.masterIngestionMode !== "relational"
                      ? "#9ca3af"
                      : activeClientObj?.masterReadMode === "relational"
                        ? "#b91c1c"
                        : "#1e40af",
                  cursor:
                    !stage2Data?.phase4Master?.schemaReady || activeClientObj?.masterIngestionMode !== "relational"
                      ? "not-allowed"
                      : isBusy
                        ? "wait"
                        : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.masterReadMode === "relational"
                    ? `Revert ${activeClientName} to grid reads`
                    : `Switch ${activeClientName} to SQL comparison reads`}
                </span>
              </button>
            </div>

            {relationalMasterReadParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalMasterReadParityReport.mismatchClientsCount > 0 || relationalMasterReadParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational comparison SQL read parity (${formatTimestamp(relationalMasterReadParityReport.checkedAt)}) — ${relationalMasterReadParityReport.matchedClientsCount || 0} of ${relationalMasterReadParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalMasterReadParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalMasterReadParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || (r.matched ? `100% match across InvComp, DirComp, PLComp, CRMList, CRMComp, TimeComp (${r.source})` : JSON.stringify(r.sampleMismatches || []))}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `100% match (${r.source})` : r.error || `${r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {relationalMasterParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalMasterParityReport.mismatchClientsCount > 0 || relationalMasterParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational master ingestion parity (${formatTimestamp(relationalMasterParityReport.checkedAt)}) — ${relationalMasterParityReport.matchedClientsCount || 0} of ${relationalMasterParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalMasterParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalMasterParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || `Invoices: ${r.invoicesCount}, Costs: ${r.directCostsCount}, P&L: ${r.plLinesCount}, CRM: ${r.crmDealsCount}, Time: ${r.timeEntriesCount} (${r.source})`}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `${r.invoicesCount || 0}i/${r.directCostsCount || 0}d/${r.plLinesCount || 0}p/${r.crmDealsCount || 0}c/${r.timeEntriesCount || 0}t (${r.source})` : r.error || `${r.totalMismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* SECTION 4c: Relational bank reconciliation engine (Phase 4C) */}
          <div style={cardStyle}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "flex-start",
                gap: "12px",
                flexWrap: "wrap",
                marginBottom: "10px",
              }}
            >
              <div>
                <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                  Relational bank reconciliation engine (Phase 4C)
                </h2>
                <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                  SQL-native monthly reconciliation periods, bank transaction items, unreconciled items, auto-categorization learning maps, and recon configuration tables.
                </p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase4Recon?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase4Recon?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase4Recon?.schemaReady ? "Schema ready (0015)" : "Migration 0015 required"}
                </span>
                {stage2Data?.phase4Recon?.schemaReady && (
                  <span
                    style={{
                      padding: "3px 9px",
                      borderRadius: "999px",
                      fontSize: "11px",
                      fontWeight: 600,
                      background: "#eff6ff",
                      color: "#1e40af",
                    }}
                  >
                    {`${stage2Data.phase4Recon.reconModeClientsCount || 0} relational · ${stage2Data.phase4Recon.reconReadModeClientsCount || 0} SQL reads · ${stage2Data.phase4Recon.backfilledClientsCount || 0}/${allClients.length} backfilled`}
                  </span>
                )}
              </div>
            </div>

            {!stage2Data?.phase4Recon?.schemaReady && stage2Data?.phase4Recon?.migrationSql && (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  flexWrap: "wrap",
                  fontSize: "12px",
                  color: "#92400e",
                }}
              >
                <span>
                  Run migration 0015 in the Supabase SQL editor to upgrade bank_recon_periods, bank_recon_items, and bank_recon_learning_map and create pulse_recon_configs.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase4Recon.migrationSql);
                      setCopied0015Sql(true);
                      setTimeout(() => setCopied0015Sql(false), 2500);
                    }
                  }}
                  style={{
                    padding: "5px 10px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #f59e0b",
                    background: "#ffffff",
                    color: "#92400e",
                    cursor: "pointer",
                  }}
                >
                  {copied0015Sql ? "Copied migration 0015 SQL" : "Copy migration 0015 SQL"}
                </button>
              </div>
            )}

            {stage2Data?.phase4Recon?.schemaReady && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
                  gap: "8px",
                  marginBottom: "12px",
                }}
              >
                {[
                  { label: "Recon periods", value: stage2Data.phase4Recon.totalPeriods || 0 },
                  { label: "Completed periods", value: stage2Data.phase4Recon.completedPeriods || 0 },
                  { label: "Bank transactions", value: stage2Data.phase4Recon.totalReconciledItems || 0 },
                  { label: "Unreconciled items", value: stage2Data.phase4Recon.totalUnreconciledItems || 0 },
                  { label: "Learning rules", value: stage2Data.phase4Recon.totalLearningRules || 0 },
                  { label: "Recon configs", value: stage2Data.phase4Recon.totalReconConfigs || 0 },
                ].map((stat) => (
                  <div
                    key={stat.label}
                    style={{
                      padding: "8px 10px",
                      borderRadius: "6px",
                      background: "#f8fafc",
                      border: "1px solid #e2e8f0",
                    }}
                  >
                    <div style={{ fontSize: "11px", color: "#64748b" }}>{stat.label}</div>
                    <div style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                      {Number(stat.value).toLocaleString()}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
              <button
                type="button"
                disabled={!stage2Data?.phase4Recon?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalRecon(false, activeClientName)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase4Recon?.schemaReady ? "#f3f4f6" : "#ffffff",
                  color: !stage2Data?.phase4Recon?.schemaReady ? "#9ca3af" : "#1e293b",
                  cursor: !stage2Data?.phase4Recon?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === `backfill_recon_${activeClientName}` && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill ${activeClientName}`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase4Recon?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalRecon(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase4Recon?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase4Recon?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase4Recon?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase4Recon?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "backfill_recon_all" && (
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill all clients (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalReconParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_recon_parity" && <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />}
                <span>{`Verify recon parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase4Recon?.schemaReady || isBusy}
                onClick={() =>
                  handleSetClientReconMode(
                    activeClientObj?.reconMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase4Recon?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.reconMode === "relational"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase4Recon?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.reconMode === "relational"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase4Recon?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.reconMode === "relational"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase4Recon?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.reconMode === "relational"
                    ? `Revert ${activeClientName} to grid recon`
                    : `Switch ${activeClientName} to relational recon`}
                </span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalReconReadParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_recon_read_parity" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Verify recon SQL read parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={
                  !stage2Data?.phase4Recon?.schemaReady ||
                  activeClientObj?.reconMode !== "relational" ||
                  isBusy
                }
                onClick={() =>
                  handleSetClientReconReadMode(
                    activeClientObj?.reconReadMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background:
                    !stage2Data?.phase4Recon?.schemaReady || activeClientObj?.reconMode !== "relational"
                      ? "#f3f4f6"
                      : activeClientObj?.reconReadMode === "relational"
                        ? "#fef2f2"
                        : "#eff6ff",
                  borderColor:
                    !stage2Data?.phase4Recon?.schemaReady || activeClientObj?.reconMode !== "relational"
                      ? "#cbd5e1"
                      : activeClientObj?.reconReadMode === "relational"
                        ? "#fecaca"
                        : "#93c5fd",
                  color:
                    !stage2Data?.phase4Recon?.schemaReady || activeClientObj?.reconMode !== "relational"
                      ? "#9ca3af"
                      : activeClientObj?.reconReadMode === "relational"
                        ? "#b91c1c"
                        : "#1e40af",
                  cursor:
                    !stage2Data?.phase4Recon?.schemaReady || activeClientObj?.reconMode !== "relational"
                      ? "not-allowed"
                      : isBusy
                        ? "wait"
                        : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.reconReadMode === "relational"
                    ? `Revert ${activeClientName} to grid reads`
                    : `Switch ${activeClientName} to SQL recon reads`}
                </span>
              </button>
            </div>

            {relationalReconReadParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalReconReadParityReport.mismatchClientsCount > 0 || relationalReconReadParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational bank recon SQL read parity (${formatTimestamp(relationalReconReadParityReport.checkedAt)}) — ${relationalReconReadParityReport.matchedClientsCount || 0} of ${relationalReconReadParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalReconReadParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalReconReadParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || (r.matched ? `100% match across ${r.periodsCount || 0} period tabs, learning map (${r.learningRulesCount || 0}), and config tabs (${r.source})` : JSON.stringify(r.sampleMismatches || []))}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `${r.periodsCount || 0}m / ${r.learningRulesCount || 0}l (${r.source})` : r.error || `${r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {relationalReconParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalReconParityReport.mismatchClientsCount > 0 || relationalReconParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational bank recon parity (${formatTimestamp(relationalReconParityReport.checkedAt)}) — ${relationalReconParityReport.matchedClientsCount || 0} of ${relationalReconParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalReconParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalReconParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || `Periods: ${r.periodsCount}, Items: ${(r.reconciledItemsCount || 0) + (r.unreconciledItemsCount || 0)}, Learning: ${r.learningRulesCount} (${r.source})`}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `${r.periodsCount || 0}m/${(r.reconciledItemsCount || 0) + (r.unreconciledItemsCount || 0)}it/${r.learningRulesCount || 0}l (${r.source})` : r.error || `${r.totalMismatchCount || r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* SECTION 4d: Native financial calculation engine (Phase 5A + 5B + 5C) */}
          <div style={cardStyle}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "flex-start",
                gap: "12px",
                flexWrap: "wrap",
                marginBottom: "10px",
              }}
            >
              <div>
                <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                  Native financial calculation engine (Phase 5A + 5B + 5C)
                </h2>
                <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                  SQL-native monthly job rollups, Year 0 baselines, 3-year P&L and KPI statements, 36-month VAT schedules, and 36-month cash flow forecasts.
                </p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase5Financials?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase5Financials?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase5Financials?.schemaReady ? "Schema ready (0016)" : "Migration 0016 required"}
                </span>
                {stage2Data?.phase5Financials?.schemaReady && (
                  <span
                    style={{
                      padding: "3px 9px",
                      borderRadius: "999px",
                      fontSize: "11px",
                      fontWeight: 600,
                      background: "#eff6ff",
                      color: "#1e40af",
                    }}
                  >
                    {`${stage2Data.phase5Financials.financialsModeClientsCount || 0} relational · ${stage2Data.phase5Financials.financialsReadModeClientsCount || 0} SQL reads · ${stage2Data.phase5Financials.backfilledClientsCount || 0}/${allClients.length} backfilled`}
                  </span>
                )}
              </div>
            </div>

            {!stage2Data?.phase5Financials?.schemaReady && stage2Data?.phase5Financials?.migrationSql && (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  flexWrap: "wrap",
                  fontSize: "12px",
                  color: "#92400e",
                }}
              >
                <span>
                  Run migration 0016 in the Supabase SQL editor to create pulse_job_monthly_rollups, pulse_year0_lines, pulse_financial_statements, pulse_vat_schedules, pulse_cashflow_lines, and pulse_financial_configs.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase5Financials.migrationSql);
                      setCopied0016Sql(true);
                      setTimeout(() => setCopied0016Sql(false), 2500);
                    }
                  }}
                  style={{
                    padding: "5px 10px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #f59e0b",
                    background: "#ffffff",
                    color: "#92400e",
                    cursor: "pointer",
                  }}
                >
                  {copied0016Sql ? "Copied migration 0016 SQL" : "Copy migration 0016 SQL"}
                </button>
              </div>
            )}

            {stage2Data?.phase5Financials?.schemaReady && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))",
                  gap: "8px",
                  marginBottom: "12px",
                }}
              >
                {[
                  { label: "Job rollups (5A)", value: stage2Data.phase5Financials.totalRollupMonths || 0 },
                  { label: "Year 0 lines (5A)", value: stage2Data.phase5Financials.totalYear0Lines || 0 },
                  { label: "Statements (5B)", value: stage2Data.phase5Financials.totalStatementLines || 0 },
                  { label: "VAT rows (5C)", value: stage2Data.phase5Financials.totalVatRows || 0 },
                  { label: "Cash flow rows (5C)", value: stage2Data.phase5Financials.totalCashflowLines || 0 },
                  { label: "Financial configs", value: stage2Data.phase5Financials.totalFinancialConfigs || 0 },
                ].map((stat) => (
                  <div
                    key={stat.label}
                    style={{
                      padding: "8px 10px",
                      borderRadius: "6px",
                      background: "#f8fafc",
                      border: "1px solid #e2e8f0",
                    }}
                  >
                    <div style={{ fontSize: "11px", color: "#64748b" }}>{stat.label}</div>
                    <div style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                      {Number(stat.value).toLocaleString()}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
              <button
                type="button"
                disabled={!stage2Data?.phase5Financials?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalFinancials(false, activeClientName)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase5Financials?.schemaReady ? "#f3f4f6" : "#ffffff",
                  color: !stage2Data?.phase5Financials?.schemaReady ? "#9ca3af" : "#1e293b",
                  cursor: !stage2Data?.phase5Financials?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === `backfill_financials_${activeClientName}` && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill ${activeClientName}`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase5Financials?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalFinancials(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase5Financials?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase5Financials?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase5Financials?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase5Financials?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "backfill_financials_all" && (
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill all clients (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalFinancialsParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_financials_parity" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Verify financials parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase5Financials?.schemaReady || isBusy}
                onClick={() =>
                  handleSetClientFinancialsMode(
                    activeClientObj?.financialsMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase5Financials?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.financialsMode === "relational"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase5Financials?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.financialsMode === "relational"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase5Financials?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.financialsMode === "relational"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase5Financials?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.financialsMode === "relational"
                    ? `Revert ${activeClientName} to grid financials`
                    : `Switch ${activeClientName} to relational financials`}
                </span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalFinancialsReadParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "rel_financials_read_parity" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Verify financials SQL read parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={
                  !stage2Data?.phase5Financials?.schemaReady ||
                  activeClientObj?.financialsMode !== "relational" ||
                  isBusy
                }
                onClick={() =>
                  handleSetClientFinancialsReadMode(
                    activeClientObj?.financialsReadMode === "relational" ? "grid" : "relational",
                    activeClientName
                  )
                }
                style={{
                  ...actionBtnBase,
                  background:
                    !stage2Data?.phase5Financials?.schemaReady || activeClientObj?.financialsMode !== "relational"
                      ? "#f3f4f6"
                      : activeClientObj?.financialsReadMode === "relational"
                        ? "#fef2f2"
                        : "#eff6ff",
                  borderColor:
                    !stage2Data?.phase5Financials?.schemaReady || activeClientObj?.financialsMode !== "relational"
                      ? "#cbd5e1"
                      : activeClientObj?.financialsReadMode === "relational"
                        ? "#fecaca"
                        : "#93c5fd",
                  color:
                    !stage2Data?.phase5Financials?.schemaReady || activeClientObj?.financialsMode !== "relational"
                      ? "#9ca3af"
                      : activeClientObj?.financialsReadMode === "relational"
                        ? "#b91c1c"
                        : "#1e40af",
                  cursor:
                    !stage2Data?.phase5Financials?.schemaReady || activeClientObj?.financialsMode !== "relational"
                      ? "not-allowed"
                      : isBusy
                        ? "wait"
                        : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.financialsReadMode === "relational"
                    ? `Revert ${activeClientName} to grid reads`
                    : `Switch ${activeClientName} to SQL financial reads`}
                </span>
              </button>
            </div>

            {relationalFinancialsReadParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalFinancialsReadParityReport.mismatchClientsCount > 0 || relationalFinancialsReadParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational financials SQL & Portal read parity (${formatTimestamp(relationalFinancialsReadParityReport.checkedAt)}) — ${relationalFinancialsReadParityReport.matchedClientsCount || 0} of ${relationalFinancialsReadParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalFinancialsReadParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalFinancialsReadParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || (r.matched ? `100% match across ${r.tabsChecked || 0} tabs, ${r.statementLinesCount || 0} statement lines, ${r.cashflowLinesCount || 0} cash flow lines & Portal payloads (${r.source})` : JSON.stringify(r.sampleMismatches || []))}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `${r.statementLinesCount || 0}s/${r.cashflowLinesCount || 0}cf (${r.source})` : r.error || `${r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {relationalFinancialsParityReport && (
              <div
                style={{
                  marginTop: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${relationalFinancialsParityReport.mismatchClientsCount > 0 || relationalFinancialsParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Relational financial calculation parity (${formatTimestamp(relationalFinancialsParityReport.checkedAt)}) — ${relationalFinancialsParityReport.matchedClientsCount || 0} of ${relationalFinancialsParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setRelationalFinancialsParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(relationalFinancialsParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || `Rollups: ${r.rollupMonthsCount}, Year0: ${r.year0LinesCount}, Statements: ${r.statementLinesCount}, VAT: ${r.vatRowsCount}, Cash: ${r.cashflowLinesCount} (${r.source})`}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `${r.rollupMonthsCount || 0}r/${r.statementLinesCount || 0}s/${r.cashflowLinesCount || 0}cf (${r.source})` : r.error || `${r.totalMismatchCount || r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* SECTION 4e: Native calculation and master comparison engine (Phase 6A + 6B + Gate 4) */}
          <div style={cardStyle}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "flex-start",
                gap: "12px",
                flexWrap: "wrap",
                marginBottom: "10px",
              }}
            >
              <div>
                <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                  Native calculation, comparison, connector, sync, and grid retirement engine (Phase 6A–6E)
                </h2>
                <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                  Decouples client recalculation, master comparisons, connector pulls, and automation sync logs from legacy grid blobs and manages grid storage retirement.
                </p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase6NativeCompute?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase6NativeCompute?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase6NativeCompute?.schemaReady ? "Schema ready (0017)" : "Migration 0017 required"}
                </span>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase6NativeConnectors?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase6NativeConnectors?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase6NativeConnectors?.schemaReady ? "Schema ready (0018)" : "Migration 0018 required"}
                </span>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase6NativeSync?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase6NativeSync?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase6NativeSync?.schemaReady ? "Schema ready (0019)" : "Migration 0019 required"}
                </span>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase6GridRetirement?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase6GridRetirement?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase6GridRetirement?.schemaReady ? "Schema ready (0020)" : "Migration 0020 required"}
                </span>
                {stage2Data?.phase6NativeCompute?.schemaReady && (
                  <span
                    style={{
                      padding: "3px 9px",
                      borderRadius: "999px",
                      fontSize: "11px",
                      fontWeight: 600,
                      background: "#eff6ff",
                      color: "#1e40af",
                    }}
                  >
                    {`${stage2Data.phase6NativeCompute.clientComputeNativeCount || 0} native calc · ${stage2Data.phase6NativeCompute.masterComputeNativeCount || 0} native master · ${stage2Data?.phase6NativeConnectors?.connectorNativeCount || 0} native pulls · ${stage2Data?.phase6NativeSync?.syncOrchestratorNativeCount || 0} native sync · ${stage2Data?.phase6GridRetirement?.retiredClientsCount || 0} grid retired`}
                  </span>
                )}
              </div>
            </div>

            {!stage2Data?.phase6NativeCompute?.schemaReady && stage2Data?.phase6NativeCompute?.migrationSql && (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  flexWrap: "wrap",
                  fontSize: "12px",
                  color: "#92400e",
                }}
              >
                <span>
                  Run migration 0017 in the Supabase SQL editor to add client compute mode columns, pulse_client_tab_blueprints, master context columns, and pulse_master_comparisons.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase6NativeCompute.migrationSql);
                      setCopied0017Sql(true);
                      setTimeout(() => setCopied0017Sql(false), 2500);
                    }
                  }}
                  style={{
                    padding: "5px 10px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #f59e0b",
                    background: "#ffffff",
                    color: "#92400e",
                    cursor: "pointer",
                  }}
                >
                  {copied0017Sql ? "Copied migration 0017 SQL" : "Copy migration 0017 SQL"}
                </button>
              </div>
            )}

            {!stage2Data?.phase6NativeConnectors?.schemaReady && stage2Data?.phase6NativeConnectors?.migrationSql && (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  flexWrap: "wrap",
                  fontSize: "12px",
                  color: "#92400e",
                }}
              >
                <span>
                  Run migration 0018 in the Supabase SQL editor to add connector pull mode and bridge state columns for phase 6C native connectors.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase6NativeConnectors.migrationSql);
                      setCopied0018Sql(true);
                      setTimeout(() => setCopied0018Sql(false), 2500);
                    }
                  }}
                  style={{
                    padding: "5px 10px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #f59e0b",
                    background: "#ffffff",
                    color: "#92400e",
                    cursor: "pointer",
                  }}
                >
                  {copied0018Sql ? "Copied migration 0018 SQL" : "Copy migration 0018 SQL"}
                </button>
              </div>
            )}

            {!stage2Data?.phase6NativeSync?.schemaReady && stage2Data?.phase6NativeSync?.migrationSql && (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  flexWrap: "wrap",
                  fontSize: "12px",
                  color: "#92400e",
                }}
              >
                <span>
                  Run migration 0019 in the Supabase SQL editor to add sync orchestrator mode, pulse_automation_logs, pulse_execution_logs, and master auxiliary config columns.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase6NativeSync.migrationSql);
                      setCopied0019Sql(true);
                      setTimeout(() => setCopied0019Sql(false), 2500);
                    }
                  }}
                  style={{
                    padding: "5px 10px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #f59e0b",
                    background: "#ffffff",
                    color: "#92400e",
                    cursor: "pointer",
                  }}
                >
                  {copied0019Sql ? "Copied migration 0019 SQL" : "Copy migration 0019 SQL"}
                </button>
              </div>
            )}

            {!stage2Data?.phase6GridRetirement?.schemaReady && stage2Data?.phase6GridRetirement?.migrationSql && (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  flexWrap: "wrap",
                  fontSize: "12px",
                  color: "#92400e",
                }}
              >
                <span>
                  Run migration 0020 in the Supabase SQL editor to add sheet_bridge_baseline and grid storage retirement tracking for phase 6E.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase6GridRetirement.migrationSql);
                      setCopied0020Sql(true);
                      setTimeout(() => setCopied0020Sql(false), 2500);
                    }
                  }}
                  style={{
                    padding: "5px 10px",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #f59e0b",
                    background: "#ffffff",
                    color: "#92400e",
                    cursor: "pointer",
                  }}
                >
                  {copied0020Sql ? "Copied migration 0020 SQL" : "Copy migration 0020 SQL"}
                </button>
              </div>
            )}

            {stage2Data?.phase6NativeCompute?.schemaReady && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
                  gap: "8px",
                  marginBottom: "12px",
                }}
              >
                {[
                  { label: "Blueprint tabs (6A)", value: stage2Data.phase6NativeCompute.totalClientBlueprintTabs || 0 },
                  { label: "Master comparisons (6B)", value: stage2Data.phase6NativeCompute.totalMasterComparisons || 0 },
                  { label: "Native client calc", value: stage2Data.phase6NativeCompute.clientComputeNativeCount || 0 },
                  { label: "Native master comp", value: stage2Data.phase6NativeCompute.masterComputeNativeCount || 0 },
                  { label: "6A backfilled clients", value: stage2Data.phase6NativeCompute.clientBackfilledCount || 0 },
                  { label: "6B backfilled clients", value: stage2Data.phase6NativeCompute.masterBackfilledCount || 0 },
                  { label: "Native connectors (6C)", value: stage2Data?.phase6NativeConnectors?.connectorNativeCount || 0 },
                  { label: "6C backfilled clients", value: stage2Data?.phase6NativeConnectors?.backfilledCount || 0 },
                  ...(stage2Data?.phase6NativeSync?.schemaReady
                    ? [
                        { label: "Native sync (6D)", value: stage2Data?.phase6NativeSync?.syncOrchestratorNativeCount || 0 },
                        { label: "6D backfilled clients", value: stage2Data?.phase6NativeSync?.totalBackfilledConfigs || 0 },
                        { label: "Automation log rows", value: stage2Data?.phase6NativeSync?.totalAutoLogs || 0 },
                        { label: "Execution log rows", value: stage2Data?.phase6NativeSync?.totalExecLogs || 0 },
                      ]
                    : []),
                  ...(stage2Data?.phase6GridRetirement?.schemaReady
                    ? [
                        { label: "Grid retired (6E)", value: stage2Data?.phase6GridRetirement?.retiredClientsCount || 0 },
                        { label: "Remaining grid rows", value: stage2Data?.phase6GridRetirement?.remainingGridRows || 0 },
                        { label: "Migrated baselines", value: stage2Data?.phase6GridRetirement?.migratedBaselinesCount || 0 },
                      ]
                    : []),
                ].map((stat) => (
                  <div
                    key={stat.label}
                    style={{
                      padding: "8px 10px",
                      borderRadius: "6px",
                      background: "#f8fafc",
                      border: "1px solid #e2e8f0",
                    }}
                  >
                    <div style={{ fontSize: "11px", color: "#64748b" }}>{stat.label}</div>
                    <div style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                      {Number(stat.value).toLocaleString()}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center", marginBottom: "8px" }}>
              <button
                type="button"
                disabled={!stage2Data?.phase6NativeCompute?.schemaReady || isBusy}
                onClick={() => handleBackfillNativeClientCalc(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6NativeCompute?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase6NativeCompute?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase6NativeCompute?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase6NativeCompute?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "backfill_native_client_all" && (
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill 6A blueprints (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyNativeClientCalcParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "native_client_calc_parity" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Verify 6A client parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6NativeCompute?.schemaReady || isBusy}
                onClick={() => {
                  const cur = activeClientObj?.clientComputeMode || "grid_gas";
                  const next = cur === "grid_gas" ? "shadow" : cur === "shadow" ? "native" : "grid_gas";
                  handleSetClientComputeMode(next, activeClientName);
                }}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6NativeCompute?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.clientComputeMode === "native"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase6NativeCompute?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.clientComputeMode === "native"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase6NativeCompute?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.clientComputeMode === "native"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase6NativeCompute?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.clientComputeMode === "native"
                    ? `Revert ${activeClientName} 6A to grid_gas`
                    : activeClientObj?.clientComputeMode === "shadow"
                      ? `Switch ${activeClientName} 6A to native`
                      : `Switch ${activeClientName} 6A to shadow`}
                </span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6NativeCompute?.schemaReady || isBusy}
                onClick={() => handleBackfillNativeMasterComparisons(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6NativeCompute?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase6NativeCompute?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase6NativeCompute?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase6NativeCompute?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "backfill_native_master_all" && (
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill 6B master comparisons (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyNativeMasterCompParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "native_master_comp_parity" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Verify 6B master parity (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6NativeCompute?.schemaReady || isBusy}
                onClick={() => {
                  const cur = activeClientObj?.masterComputeMode || "grid_gas";
                  const next = cur === "grid_gas" ? "shadow" : cur === "shadow" ? "native" : "grid_gas";
                  handleSetClientMasterComputeMode(next, activeClientName);
                }}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6NativeCompute?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.masterComputeMode === "native"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase6NativeCompute?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.masterComputeMode === "native"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase6NativeCompute?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.masterComputeMode === "native"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase6NativeCompute?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.masterComputeMode === "native"
                    ? `Revert ${activeClientName} 6B to grid_gas`
                    : activeClientObj?.masterComputeMode === "shadow"
                      ? `Switch ${activeClientName} 6B to native`
                      : `Switch ${activeClientName} 6B to shadow`}
                </span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyAccountingInvariants(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "accounting_invariants" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Run accounting invariants (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6NativeConnectors?.schemaReady || isBusy}
                onClick={() => handleBackfillNativeConnectors(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6NativeConnectors?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase6NativeConnectors?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase6NativeConnectors?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase6NativeConnectors?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "backfill_native_connectors_all" && (
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill 6C connectors (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyNativeConnectorsParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "native_connectors_parity" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>{`Verify 6C connectors and replay`}</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6NativeConnectors?.schemaReady || isBusy}
                onClick={() => {
                  const cur = activeClientObj?.connectorPullMode || "grid_gas";
                  const next = cur === "grid_gas" ? "shadow" : cur === "shadow" ? "native" : "grid_gas";
                  handleSetClientConnectorPullMode(next, activeClientName);
                }}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6NativeConnectors?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.connectorPullMode === "native"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase6NativeConnectors?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.connectorPullMode === "native"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase6NativeConnectors?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.connectorPullMode === "native"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase6NativeConnectors?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.connectorPullMode === "native"
                    ? `Revert ${activeClientName} 6C to grid_gas`
                    : activeClientObj?.connectorPullMode === "shadow"
                      ? `Switch ${activeClientName} 6C to native`
                      : `Switch ${activeClientName} 6C to shadow`}
                </span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6NativeSync?.schemaReady || isBusy}
                onClick={() => handleBackfillNativeSync(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6NativeSync?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase6NativeSync?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase6NativeSync?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase6NativeSync?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "backfill_native_sync_all" && (
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                )}
                <span>{`Backfill 6D sync (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyNativeSyncParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "native_sync_parity" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>Verify 6D sync and replay</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6NativeSync?.schemaReady || isBusy}
                onClick={() => {
                  const cur = activeClientObj?.syncOrchestratorMode || "grid_gas";
                  const next = cur === "grid_gas" ? "shadow" : cur === "shadow" ? "native" : "grid_gas";
                  handleSetClientSyncOrchestratorMode(next, activeClientName);
                }}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6NativeSync?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.syncOrchestratorMode === "native"
                      ? "#fef2f2"
                      : "#f0fdf4",
                  borderColor: !stage2Data?.phase6NativeSync?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.syncOrchestratorMode === "native"
                      ? "#fecaca"
                      : "#86efac",
                  color: !stage2Data?.phase6NativeSync?.schemaReady
                    ? "#9ca3af"
                    : activeClientObj?.syncOrchestratorMode === "native"
                      ? "#b91c1c"
                      : "#166534",
                  cursor: !stage2Data?.phase6NativeSync?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.syncOrchestratorMode === "native"
                    ? `Revert ${activeClientName} 6D to grid_gas`
                    : activeClientObj?.syncOrchestratorMode === "shadow"
                      ? `Switch ${activeClientName} 6D to native`
                      : `Switch ${activeClientName} 6D to shadow`}
                </span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={handleVerifyGridReadiness}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "verify_grid_readiness" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>Verify 6E zero-grid readiness</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6GridRetirement?.schemaReady || isBusy}
                onClick={() => handleMigrateBridgeBaselines(false)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase6GridRetirement?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase6GridRetirement?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase6GridRetirement?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase6GridRetirement?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "migrate_bridge_baselines" && (
                  <Spinner size={11} color="#1e40af" style={{ marginRight: 0 }} />
                )}
                <span>Migrate bridge baselines</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleRetireGridStorage({ dryRun: true, allClients: true })}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                {activeOp?.key === "retire_grid_dry_run" && (
                  <Spinner size={11} color="#1e293b" style={{ marginRight: 0 }} />
                )}
                <span>Preview 6E retirement (dry run)</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase6GridRetirement?.schemaReady || isBusy || activeClientObj?.gridStorageRetired}
                onClick={() => handleRetireGridStorage({ dryRun: false, allClients: false, clientOverride: activeClientName })}
                style={{
                  ...actionBtnBase,
                  background:
                    !stage2Data?.phase6GridRetirement?.schemaReady || activeClientObj?.gridStorageRetired
                      ? "#f3f4f6"
                      : "#fef2f2",
                  borderColor:
                    !stage2Data?.phase6GridRetirement?.schemaReady || activeClientObj?.gridStorageRetired
                      ? "#cbd5e1"
                      : "#fecaca",
                  color:
                    !stage2Data?.phase6GridRetirement?.schemaReady || activeClientObj?.gridStorageRetired
                      ? "#9ca3af"
                      : "#b91c1c",
                  cursor:
                    !stage2Data?.phase6GridRetirement?.schemaReady || activeClientObj?.gridStorageRetired
                      ? "not-allowed"
                      : isBusy
                        ? "wait"
                        : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.gridStorageRetired
                    ? `${activeClientName} grid retired`
                    : `Retire ${activeClientName} grid storage`}
                </span>
              </button>
            </div>

            {nativeClientCalcParityReport && (
              <div
                style={{
                  marginTop: "10px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${nativeClientCalcParityReport.mismatchClientsCount > 0 || nativeClientCalcParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Native client calc parity (${formatTimestamp(nativeClientCalcParityReport.checkedAt)}) — ${nativeClientCalcParityReport.matchedClientsCount || 0} of ${nativeClientCalcParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setNativeClientCalcParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(nativeClientCalcParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || JSON.stringify(r.sampleMismatches || [])}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `100% (${r.source})` : r.error || `${r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {nativeMasterCompParityReport && (
              <div
                style={{
                  marginTop: "10px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${nativeMasterCompParityReport.mismatchClientsCount > 0 || nativeMasterCompParityReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Native master comparison parity (${formatTimestamp(nativeMasterCompParityReport.checkedAt)}) — ${nativeMasterCompParityReport.matchedClientsCount || 0} of ${nativeMasterCompParityReport.clientsChecked || 0} clients match 100%`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setNativeMasterCompParityReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(nativeMasterCompParityReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || JSON.stringify(r.sampleMismatches || [])}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `100% (${r.source})` : r.error || `${r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {accountingInvariantsReport && (
              <div
                style={{
                  marginTop: "10px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${accountingInvariantsReport.mismatchClientsCount > 0 || accountingInvariantsReport.errorClientsCount > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Gate 4 SQL accounting invariants (${formatTimestamp(accountingInvariantsReport.checkedAt)}) — ${accountingInvariantsReport.matchedClientsCount || 0} of ${accountingInvariantsReport.clientsChecked || 0} clients passed`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => setAccountingInvariantsReport(null)}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(accountingInvariantsReport.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || JSON.stringify(r.sampleMismatches || [])}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dcfce7",
                        color: r.error || !r.matched ? "#991b1b" : "#166534",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? `Passed (${r.checksPassed || 0}/${r.checksTotal || 0})` : r.error || `${r.mismatchCount} issue(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {(nativeConnectorsParityReport || nativeConnectorsMockReport) && (
              <div
                style={{
                  marginTop: "10px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${(nativeConnectorsParityReport?.mismatchClientsCount || 0) > 0 || (nativeConnectorsMockReport?.suitesFailed || 0) > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Phase 6C native connectors parity — ${nativeConnectorsParityReport?.matchedClientsCount || 0} of ${nativeConnectorsParityReport?.clientsChecked || 0} client(s) · ${nativeConnectorsMockReport?.suitesPassed || 0}/${nativeConnectorsMockReport?.suitesTotal || 0} replay suite(s)`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => {
                      setNativeConnectorsParityReport(null);
                      setNativeConnectorsMockReport(null);
                    }}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(nativeConnectorsMockReport?.suites || []).map((s) => (
                    <span
                      key={s.id}
                      title={JSON.stringify(s.diffs || [])}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: s.matched ? "#dcfce7" : "#fee2e2",
                        color: s.matched ? "#166534" : "#991b1b",
                      }}
                    >
                      {`Suite ${s.id} (${s.name}): ${s.matched ? "Matched" : `${s.diffs?.length || 0} diff(s)`}`}
                    </span>
                  ))}
                  {(nativeConnectorsParityReport?.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || JSON.stringify(r.sampleMismatches || [])}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dbeafe",
                        color: r.error || !r.matched ? "#991b1b" : "#1e40af",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? "State matched" : r.error || `${r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {(nativeSyncParityReport || nativeSyncReplayReport) && (
              <div
                style={{
                  marginTop: "10px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${(nativeSyncParityReport?.mismatchClientsCount || 0) > 0 || (nativeSyncReplayReport?.suitesFailed || 0) > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {`Phase 6D native sync parity — ${nativeSyncParityReport?.matchedClientsCount || 0} of ${nativeSyncParityReport?.clientsChecked || 0} client(s) · ${nativeSyncReplayReport?.suitesPassed || 0}/${nativeSyncReplayReport?.suitesTotal || 0} replay suite(s)`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => {
                      setNativeSyncParityReport(null);
                      setNativeSyncReplayReport(null);
                    }}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {(nativeSyncReplayReport?.suites || []).map((s) => (
                    <span
                      key={s.id}
                      title={JSON.stringify(s.diffs || [])}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: s.matched ? "#dcfce7" : "#fee2e2",
                        color: s.matched ? "#166534" : "#991b1b",
                      }}
                    >
                      {`Suite ${s.id} (${s.name}): ${s.matched ? "Matched" : `${s.diffs?.length || 0} diff(s)`}`}
                    </span>
                  ))}
                  {(nativeSyncParityReport?.results || []).map((r) => (
                    <span
                      key={r.clientName}
                      title={r.error || JSON.stringify(r.sampleMismatches || [])}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "10.5px",
                        fontWeight: 600,
                        background: r.error || !r.matched ? "#fee2e2" : "#dbeafe",
                        color: r.error || !r.matched ? "#991b1b" : "#1e40af",
                      }}
                    >
                      {`${r.clientName}: ${r.matched ? "State matched" : r.error || `${r.mismatchCount} diff(s)`}`}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {(gridReadinessReport || gridRetirementResult) && (
              <div
                style={{
                  marginTop: "10px",
                  padding: "10px 12px",
                  borderRadius: "7px",
                  background: "#f8fafc",
                  border: `1px solid ${(gridReadinessReport?.notReadyClientsCount || 0) > 0 ? "#fde68a" : "#bbf7d0"}`,
                  fontSize: "11.5px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
                  <strong style={{ color: "#0f172a" }}>
                    {gridReadinessReport
                      ? `Phase 6E zero-grid readiness — ${gridReadinessReport.readyClientsCount || 0} of ${gridReadinessReport.clientsChecked || 0} ready · ${gridReadinessReport.totalRemainingGridRows || 0} legacy grid row(s) remaining`
                      : `Phase 6E retirement ${gridRetirementResult?.dryRun ? "preview" : "complete"}`}
                  </strong>
                  <button
                    type="button"
                    onClick={() => {
                      setGridReadinessReport(null);
                      setGridRetirementResult(null);
                    }}
                    style={{ padding: "2px 7px", fontSize: "11px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", cursor: "pointer" }}
                  >
                    Hide
                  </button>
                </div>
                {Array.isArray(gridReadinessReport?.results) && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                    {gridReadinessReport.results.map((r) => (
                      <span
                        key={r.clientName}
                        title={r.blockers?.length ? r.blockers.join("; ") : `${r.blueprintTabsCount} blueprints, ${r.remainingGridRows} grid rows`}
                        style={{
                          padding: "2px 8px",
                          borderRadius: "999px",
                          fontSize: "10.5px",
                          fontWeight: 600,
                          background: r.gridStorageRetired ? "#dbeafe" : r.ready ? "#dcfce7" : "#fee2e2",
                          color: r.gridStorageRetired ? "#1e40af" : r.ready ? "#166534" : "#991b1b",
                        }}
                      >
                        {`${r.clientName}: ${r.gridStorageRetired ? "Retired" : r.ready ? `Ready (${r.remainingGridRows} grid rows)` : `${r.blockers?.length || 1} blocker(s)`}`}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* SECTION 4f: Phase 7 relational discrepancies & direct writes */}
          <div style={cardStyle}>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "flex-start",
                gap: "12px",
                flexWrap: "wrap",
                marginBottom: "10px",
              }}
            >
              <div>
                <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                  Phase 7 relational discrepancies and direct writes
                </h2>
                <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                  Runs InvComp, DirComp, and CRMComp discrepancy detection in Postgres and executes interactive PMA and Portal mutations directly in relational tables.
                </p>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase7aDiscrepancies?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase7aDiscrepancies?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase7aDiscrepancies?.schemaReady ? "Schema ready (0023)" : "Migration 0023 required"}
                </span>
                <span
                  style={{
                    padding: "3px 9px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase7bDirectWrites?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase7bDirectWrites?.schemaReady ? "#166534" : "#92400e",
                  }}
                >
                  {stage2Data?.phase7bDirectWrites?.schemaReady ? "Schema ready (0024)" : "Migration 0024 required"}
                </span>
              </div>
            </div>

            {!stage2Data?.phase7aDiscrepancies?.schemaReady && stage2Data?.phase7aDiscrepancies?.migrationSql && (
              <div
                style={{
                  padding: "8px 10px",
                  borderRadius: "6px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  marginBottom: "10px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "10px",
                  flexWrap: "wrap",
                }}
              >
                <span style={{ fontSize: "12px", color: "#92400e" }}>
                  Run migration 0023 in the Supabase SQL editor to create pulse_discrepancies and comparison_exec_mode.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase7aDiscrepancies.migrationSql);
                      setCopied0023Sql(true);
                      setTimeout(() => setCopied0023Sql(false), 3000);
                    }
                  }}
                  style={{ ...actionBtnBase, background: "#ffffff", borderColor: "#f59e0b", color: "#92400e" }}
                >
                  {copied0023Sql ? "Copied 0023 SQL" : "Copy 0023 SQL"}
                </button>
              </div>
            )}

            {!stage2Data?.phase7bDirectWrites?.schemaReady && stage2Data?.phase7bDirectWrites?.migrationSql && (
              <div
                style={{
                  padding: "8px 10px",
                  borderRadius: "6px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  marginBottom: "10px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "10px",
                  flexWrap: "wrap",
                }}
              >
                <span style={{ fontSize: "12px", color: "#92400e" }}>
                  Run migration 0024 in the Supabase SQL editor to add jobs_write_mode and pulse_allocate_sheet_rows.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase7bDirectWrites.migrationSql);
                      setCopied0024Sql(true);
                      setTimeout(() => setCopied0024Sql(false), 3000);
                    }
                  }}
                  style={{ ...actionBtnBase, background: "#ffffff", borderColor: "#f59e0b", color: "#92400e" }}
                >
                  {copied0024Sql ? "Copied 0024 SQL" : "Copy 0024 SQL"}
                </button>
              </div>
            )}

            {stage2Data?.phase7cProactive && !stage2Data.phase7cProactive.schemaReady && (
              <div
                style={{
                  padding: "8px 10px",
                  borderRadius: "6px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  marginBottom: "10px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "10px",
                  flexWrap: "wrap",
                }}
              >
                <span style={{ fontSize: "12px", color: "#92400e" }}>
                  Run migration 0025 in the Supabase SQL editor to add proactive_exec_mode and Phase 7C indexes.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard) {
                      navigator.clipboard.writeText(stage2Data.phase7cProactive.migrationSql);
                      setCopied0025Sql(true);
                      setTimeout(() => setCopied0025Sql(false), 3000);
                    }
                  }}
                  style={{ ...actionBtnBase, background: "#ffffff", borderColor: "#f59e0b", color: "#92400e" }}
                >
                  {copied0025Sql ? "Copied 0025 SQL" : "Copy 0025 SQL"}
                </button>
              </div>
            )}

            {(() => {
              const active7aMode = activeClientObj?.comparisonExecMode || "grid_virtual";
              const active7bMode = activeClientObj?.jobsWriteMode || "grid_virtual";
              const active7cMode = activeClientObj?.proactiveExecMode || "grid_virtual";
              const label7a =
                active7aMode === "relational"
                  ? "Relational"
                  : active7aMode === "shadow"
                    ? "Shadow"
                    : "Grid virtual";
              const style7a =
                active7aMode === "relational"
                  ? { background: "#dcfce7", color: "#166534", border: "1px solid #86efac" }
                  : active7aMode === "shadow"
                    ? { background: "#fef3c7", color: "#92400e", border: "1px solid #fcd34d" }
                    : { background: "#f1f5f9", color: "#475569", border: "1px solid #cbd5e1" };
              const label7b = active7bMode === "relational_direct" ? "Direct writes" : "Grid virtual";
              const style7b =
                active7bMode === "relational_direct"
                  ? { background: "#dcfce7", color: "#166534", border: "1px solid #86efac" }
                  : { background: "#f1f5f9", color: "#475569", border: "1px solid #cbd5e1" };
              const label7c =
                active7cMode === "relational"
                  ? "Relational"
                  : active7cMode === "shadow"
                    ? "Shadow"
                    : "Grid virtual";
              const style7c =
                active7cMode === "relational"
                  ? { background: "#dcfce7", color: "#166534", border: "1px solid #86efac" }
                  : active7cMode === "shadow"
                    ? { background: "#fef3c7", color: "#92400e", border: "1px solid #fcd34d" }
                    : { background: "#f1f5f9", color: "#475569", border: "1px solid #cbd5e1" };
              const rel7aCount = allClients.filter((c) => c?.comparisonExecMode === "relational").length;
              const shadow7aCount = allClients.filter((c) => c?.comparisonExecMode === "shadow").length;
              const direct7bCount = allClients.filter((c) => c?.jobsWriteMode === "relational_direct").length;
              const rel7cCount = allClients.filter((c) => c?.proactiveExecMode === "relational").length;
              const shadow7cCount = allClients.filter((c) => c?.proactiveExecMode === "shadow").length;
              return (
                <div
                  style={{
                    padding: "8px 10px",
                    borderRadius: "6px",
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    marginBottom: "10px",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "8px",
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    <span style={{ fontSize: "12px", fontWeight: 600, color: "#0f172a" }}>
                      {`Selected client: ${activeClientName || "None"}`}
                    </span>
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "11px",
                        fontWeight: 600,
                        ...style7a,
                      }}
                    >
                      {`Phase 7A: ${label7a}`}
                    </span>
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "11px",
                        fontWeight: 600,
                        ...style7b,
                      }}
                    >
                      {`Phase 7B: ${label7b}`}
                    </span>
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "11px",
                        fontWeight: 600,
                        ...style7c,
                      }}
                    >
                      {`Phase 7C: ${label7c}`}
                    </span>
                  </div>
                  <span style={{ fontSize: "11.5px", color: "#64748b" }}>
                    {`All clients: ${rel7aCount}/${allClients.length} on 7A relational${shadow7aCount > 0 ? ` (${shadow7aCount} shadow)` : ""} · ${direct7bCount}/${allClients.length} on 7B direct · ${rel7cCount}/${allClients.length} on 7C relational${shadow7cCount > 0 ? ` (${shadow7cCount} shadow)` : ""}`}
                  </span>
                </div>
              );
            })()}

            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginBottom: "8px" }}>
              <button
                type="button"
                disabled={!stage2Data?.phase7aDiscrepancies?.schemaReady || isBusy}
                onClick={() => handleBackfillRelationalDiscrepancies(true)}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase7aDiscrepancies?.schemaReady ? "#f3f4f6" : "#eff6ff",
                  borderColor: !stage2Data?.phase7aDiscrepancies?.schemaReady ? "#cbd5e1" : "#93c5fd",
                  color: !stage2Data?.phase7aDiscrepancies?.schemaReady ? "#9ca3af" : "#1e40af",
                  cursor: !stage2Data?.phase7aDiscrepancies?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>{`Backfill 7A discrepancies (${allClients.length})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalDiscrepanciesParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>Verify 7A discrepancy parity</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase7aDiscrepancies?.schemaReady || isBusy}
                onClick={() => {
                  const cur = activeClientObj?.comparisonExecMode || "grid_virtual";
                  const next = cur === "grid_virtual" ? "shadow" : cur === "shadow" ? "relational" : "grid_virtual";
                  handleSetClientComparisonExecMode(next, activeClientName);
                }}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase7aDiscrepancies?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.comparisonExecMode === "relational"
                      ? "#dcfce7"
                      : activeClientObj?.comparisonExecMode === "shadow"
                        ? "#fef3c7"
                        : "#ffffff",
                  borderColor: !stage2Data?.phase7aDiscrepancies?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.comparisonExecMode === "relational"
                      ? "#86efac"
                      : activeClientObj?.comparisonExecMode === "shadow"
                        ? "#fcd34d"
                        : "#cbd5e1",
                  color: !stage2Data?.phase7aDiscrepancies?.schemaReady ? "#9ca3af" : "#1e293b",
                  cursor: !stage2Data?.phase7aDiscrepancies?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.comparisonExecMode === "relational"
                    ? `Switch ${activeClientName} 7A to grid virtual`
                    : activeClientObj?.comparisonExecMode === "shadow"
                      ? `Cut over ${activeClientName} 7A to relational`
                      : `Switch ${activeClientName} 7A to shadow`}
                </span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase7aDiscrepancies?.schemaReady || isBusy}
                onClick={() => handlePruneLegacyComparisonGrids(false, false)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !stage2Data?.phase7aDiscrepancies?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>{`Prune legacy comparison blobs (${activeClientName})`}</span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyDirectWritesParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>Verify 7B direct write readiness</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase7bDirectWrites?.schemaReady || isBusy}
                onClick={() => {
                  const cur = activeClientObj?.jobsWriteMode || "grid_virtual";
                  const next = cur === "grid_virtual" ? "relational_direct" : "grid_virtual";
                  handleSetClientJobsWriteMode(next, activeClientName);
                }}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase7bDirectWrites?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.jobsWriteMode === "relational_direct"
                      ? "#dcfce7"
                      : "#ffffff",
                  borderColor: !stage2Data?.phase7bDirectWrites?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.jobsWriteMode === "relational_direct"
                      ? "#86efac"
                      : "#cbd5e1",
                  color: !stage2Data?.phase7bDirectWrites?.schemaReady ? "#9ca3af" : "#1e293b",
                  cursor: !stage2Data?.phase7bDirectWrites?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.jobsWriteMode === "relational_direct"
                    ? `Revert ${activeClientName} 7B to grid virtual`
                    : `Enable ${activeClientName} 7B direct writes`}
                </span>
              </button>

              <button
                type="button"
                disabled={!s2Ready || isBusy}
                onClick={() => handleVerifyRelationalProactiveParity(true)}
                style={{
                  ...actionBtnBase,
                  background: "#ffffff",
                  borderColor: "#cbd5e1",
                  color: "#1e293b",
                  cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>Verify 7C proactive parity</span>
              </button>

              <button
                type="button"
                disabled={!stage2Data?.phase7cProactive?.schemaReady || isBusy}
                onClick={() => {
                  const cur = activeClientObj?.proactiveExecMode || "grid_virtual";
                  const next = cur === "grid_virtual" ? "shadow" : cur === "shadow" ? "relational" : "grid_virtual";
                  handleSetClientProactiveExecMode(next, activeClientName);
                }}
                style={{
                  ...actionBtnBase,
                  background: !stage2Data?.phase7cProactive?.schemaReady
                    ? "#f3f4f6"
                    : activeClientObj?.proactiveExecMode === "relational"
                      ? "#dcfce7"
                      : activeClientObj?.proactiveExecMode === "shadow"
                        ? "#fef3c7"
                        : "#ffffff",
                  borderColor: !stage2Data?.phase7cProactive?.schemaReady
                    ? "#cbd5e1"
                    : activeClientObj?.proactiveExecMode === "relational"
                      ? "#86efac"
                      : activeClientObj?.proactiveExecMode === "shadow"
                        ? "#fcd34d"
                        : "#cbd5e1",
                  color: !stage2Data?.phase7cProactive?.schemaReady ? "#9ca3af" : "#1e293b",
                  cursor: !stage2Data?.phase7cProactive?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                }}
              >
                <span>
                  {activeClientObj?.proactiveExecMode === "relational"
                    ? `Switch ${activeClientName} 7C to grid virtual`
                    : activeClientObj?.proactiveExecMode === "shadow"
                      ? `Cut over ${activeClientName} 7C to relational`
                      : `Switch ${activeClientName} 7C to shadow`}
                </span>
              </button>
            </div>

            {phase7aParityReport && (
              <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                <strong>{`Phase 7A discrepancy parity — ${phase7aParityReport.matchedClientsCount || 0} of ${phase7aParityReport.clientsChecked || 0} matched (${phase7aParityReport.mismatchClientsCount || 0} mismatch)`}</strong>
              </div>
            )}

            {phase7PruneResult && (
              <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                <span>{`Legacy comparison grid pruning (${phase7PruneResult.dryRun ? "dry run" : "applied"}): ${phase7PruneResult.prunedCount || phase7PruneResult.eligibleCount || 0} row(s).`}</span>
              </div>
            )}

            {phase7bParityReport && (
              <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                <strong>{`Phase 7B direct write readiness — ${phase7bParityReport.passedClients || 0} of ${phase7bParityReport.checkedClients || 0} passed (${phase7bParityReport.failedClients || 0} failed)`}</strong>
              </div>
            )}

            {phase7cParityReport && (
              <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                <strong>{`Phase 7C proactive parity — ${phase7cParityReport.matchedClientsCount || 0} of ${phase7cParityReport.clientsChecked || 0} matched (${phase7cParityReport.mismatchClientsCount || 0} mismatch)`}</strong>
              </div>
            )}

            {/* Phase 7D: Incremental relational calc & V2 blueprint compaction */}
            <div style={{ borderTop: "1px solid #e2e8f0", marginTop: "12px", paddingTop: "12px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "8px" }}>
                <div>
                  <strong style={{ fontSize: "12.5px", color: "#0f172a" }}>
                    Phase 7D: Incremental financial calc and blueprint compaction
                  </strong>
                  <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                    Evaluates only the Financial Core tabs cleanly, hydrates derived sheet tabs lazily, and compacts blueprints to V2 format.
                  </p>
                </div>
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background:
                      activeClientObj?.calcExecMode === "relational"
                        ? "#dcfce7"
                        : activeClientObj?.calcExecMode === "shadow"
                          ? "#fef3c7"
                          : "#f1f5f9",
                    color:
                      activeClientObj?.calcExecMode === "relational"
                        ? "#166534"
                        : activeClientObj?.calcExecMode === "shadow"
                          ? "#92400e"
                          : "#475569",
                    border: "1px solid #cbd5e1",
                  }}
                >
                  {`Phase 7D: ${activeClientObj?.calcExecMode || "grid_virtual"} · ${stage2Data?.phase7dCalc?.clientsOnRelational || 0}/${allClients.length} relational · ${stage2Data?.phase7dCalc?.v2Blueprints || 0}/${stage2Data?.phase7dCalc?.totalBlueprints || 0} V2 blueprints`}
                </span>
              </div>

              {stage2Data?.phase7dCalc && !stage2Data.phase7dCalc.schemaReady && (
                <div
                  style={{
                    padding: "8px 10px",
                    borderRadius: "6px",
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    marginBottom: "10px",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "10px",
                    flexWrap: "wrap",
                  }}
                >
                  <span style={{ fontSize: "12px", color: "#92400e" }}>
                    Run migration 0026 in the Supabase SQL editor to add calc_exec_mode, V2 blueprint tracking columns, and Phase 7D indexes.
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (typeof navigator !== "undefined" && navigator.clipboard) {
                        navigator.clipboard.writeText(stage2Data.phase7dCalc.migrationSql);
                        setCopied0026Sql(true);
                        setTimeout(() => setCopied0026Sql(false), 3000);
                      }
                    }}
                    style={{ ...actionBtnBase, background: "#ffffff", borderColor: "#f59e0b", color: "#92400e" }}
                  >
                    {copied0026Sql ? "Copied 0026 SQL" : "Copy 0026 SQL"}
                  </button>
                </div>
              )}

              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyRelationalCalcParity(true)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Verify 7D parity (all clients)</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyRelationalCalcParity(false)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>{`Verify 7D (${activeClientName})`}</span>
                </button>

                <button
                  type="button"
                  disabled={!stage2Data?.phase7dCalc?.schemaReady || isBusy}
                  onClick={() => {
                    const cur = activeClientObj?.calcExecMode || "grid_virtual";
                    const next = cur === "grid_virtual" ? "shadow" : cur === "shadow" ? "relational" : "grid_virtual";
                    handleSetClientCalcExecMode(next, activeClientName);
                  }}
                  style={{
                    ...actionBtnBase,
                    background: !stage2Data?.phase7dCalc?.schemaReady
                      ? "#f3f4f6"
                      : activeClientObj?.calcExecMode === "relational"
                        ? "#dcfce7"
                        : activeClientObj?.calcExecMode === "shadow"
                          ? "#fef3c7"
                          : "#ffffff",
                    borderColor: !stage2Data?.phase7dCalc?.schemaReady
                      ? "#cbd5e1"
                      : activeClientObj?.calcExecMode === "relational"
                        ? "#86efac"
                        : activeClientObj?.calcExecMode === "shadow"
                          ? "#fcd34d"
                          : "#cbd5e1",
                    color: !stage2Data?.phase7dCalc?.schemaReady ? "#9ca3af" : "#1e293b",
                    cursor: !stage2Data?.phase7dCalc?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>
                    {activeClientObj?.calcExecMode === "relational"
                      ? `Switch ${activeClientName} 7D to grid virtual`
                      : activeClientObj?.calcExecMode === "shadow"
                        ? `Cut over ${activeClientName} 7D to relational`
                        : `Switch ${activeClientName} 7D to shadow`}
                  </span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleCompactClientTabBlueprints(true, true)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Preview V2 compaction (dry run)</span>
                </button>

                <button
                  type="button"
                  disabled={!stage2Data?.phase7dCalc?.schemaReady || isBusy}
                  onClick={() => handleCompactClientTabBlueprints(true, false)}
                  style={{
                    ...actionBtnBase,
                    background: !stage2Data?.phase7dCalc?.schemaReady ? "#f3f4f6" : "#eff6ff",
                    borderColor: !stage2Data?.phase7dCalc?.schemaReady ? "#cbd5e1" : "#93c5fd",
                    color: !stage2Data?.phase7dCalc?.schemaReady ? "#9ca3af" : "#1e40af",
                    cursor: !stage2Data?.phase7dCalc?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Apply V2 blueprint compaction (all clients)</span>
                </button>
              </div>

              {phase7dParityReport && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "8px", fontSize: "12px" }}>
                  <strong>{`Phase 7D parity — ${phase7dParityReport.matchedClientsCount || 0} of ${phase7dParityReport.clientsChecked || 0} matched (${phase7dParityReport.totalBaselineMs || 0}ms -> ${phase7dParityReport.totalIncrementalMs || 0}ms · blueprints ${phase7dParityReport.fleetOrigBlueprintMB || 0} MB -> ${phase7dParityReport.fleetCompactedBlueprintMB || 0} MB, -${phase7dParityReport.fleetSavedPct || 0}%)`}</strong>
                </div>
              )}

              {phase7dCompactResult && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                  <span>{`V2 blueprint compaction (${phase7dCompactResult.dryRun ? "dry run" : "applied"}): ${phase7dCompactResult.origMB || 0} MB -> ${phase7dCompactResult.compactedMB || 0} MB (-${phase7dCompactResult.savedPct || 0}% across ${phase7dCompactResult.tabsProcessed || 0} tabs, ${phase7dCompactResult.roundTripErrors || 0} round-trip error(s)).`}</span>
                </div>
              )}
            </div>

            {/* Phase 7E: Native automator and GAS VM retirement */}
            <div style={{ borderTop: "1px solid #e2e8f0", marginTop: "12px", paddingTop: "12px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "8px" }}>
                <div>
                  <strong style={{ fontSize: "12.5px", color: "#0f172a" }}>
                    Phase 7E: Native automator and GAS VM retirement
                  </strong>
                  <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                    Executes full native Invoice, CRM, and Expense sequences (Outgoings pushes, notes pull, expense breakdown, retainer audits, CRM workflow and instant confirmed deals, invoice and expense matching, gap/stale/overdue/part-paid sweeps), all 8 manual actions, and connector pulls without booting the legacy GAS runtime.
                  </p>
                </div>
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: "#dcfce7",
                    color: "#166534",
                    border: "1px solid #86efac",
                  }}
                >
                  {`Phase 7E: ${activeClientObj?.automatorExecMode || "native"} · GAS VM retired · ${stage2Data?.phase7eAutomator?.clientsOnNative || 0}/${allClients.length} native`}
                </span>
              </div>

              {stage2Data?.phase7eAutomator && !stage2Data.phase7eAutomator.schemaReady && (
                <div
                  style={{
                    padding: "8px 10px",
                    borderRadius: "6px",
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    marginBottom: "10px",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "10px",
                    flexWrap: "wrap",
                  }}
                >
                  <span style={{ fontSize: "12px", color: "#92400e" }}>
                    Run migration 0027 in the Supabase SQL editor to add automator_exec_mode for Phase 7E native cutover.
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (typeof navigator !== "undefined" && navigator.clipboard) {
                        navigator.clipboard.writeText(stage2Data.phase7eAutomator.migrationSql);
                        setCopied0027Sql(true);
                        setTimeout(() => setCopied0027Sql(false), 3000);
                      }
                    }}
                    style={{ ...actionBtnBase, background: "#ffffff", borderColor: "#f59e0b", color: "#92400e" }}
                  >
                    {copied0027Sql ? "Copied 0027 SQL" : "Copy 0027 SQL"}
                  </button>
                </div>
              )}

              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyPhase7eParity(true)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Verify 7E parity (all clients)</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyPhase7eParity(false)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>{`Verify 7E (${activeClientName})`}</span>
                </button>
              </div>

              {phase7eParityReport && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "8px", fontSize: "12px" }}>
                  <strong>{`Phase 7E parity — ${phase7eParityReport.matchedClientsCount || 0} of ${phase7eParityReport.clientsChecked || 0} matched (${phase7eParityReport.mismatchClientsCount || 0} mismatch)`}</strong>
                </div>
              )}
            </div>

            {/* Phase 8: Pure relational core and Sheet Bridge */}
            <div style={{ borderTop: "1px solid #e2e8f0", marginTop: "12px", paddingTop: "12px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "8px" }}>
                <div>
                  <strong style={{ fontSize: "12.5px", color: "#0f172a" }}>
                    Phase 8: Pure relational core and Sheet Bridge
                  </strong>
                  <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                    Separates unlimited domain entities, typed fixed-retainer periods, arithmetic formulas, and YYYY-MM operating inputs from two-way Google Sheet row/slot coordinates and quiet-window auto-repack metadata.
                  </p>
                </div>
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: "999px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: stage2Data?.phase8Foundation?.schemaReady ? "#dcfce7" : "#fef3c7",
                    color: stage2Data?.phase8Foundation?.schemaReady ? "#166534" : "#92400e",
                    border: `1px solid ${stage2Data?.phase8Foundation?.schemaReady ? "#86efac" : "#fcd34d"}`,
                  }}
                >
                  {stage2Data?.phase8Foundation?.schemaReady
                    ? `${stage2Data.phase8Foundation.pureRelationalClientsCount || 0}/${stage2Data.phase8Foundation.totalClientsCount || 0} pure relational · ${stage2Data.phase8Foundation.bridgeLayoutRowsCount || 0} layout rows · ${stage2Data.phase8Foundation.retainerPeriodsCount || 0} retainer periods${(stage2Data.phase8Foundation.legacyComparisonBlobsCount || 0) > 0 ? ` · ${stage2Data.phase8Foundation.legacyComparisonBlobsCount} retired blobs` : ""}`
                    : "Migration 0028 pending"}
                </span>
              </div>

              {stage2Data?.phase8Foundation && !stage2Data.phase8Foundation.schemaReady && (
                <div
                  style={{
                    padding: "8px 10px",
                    borderRadius: "6px",
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    marginBottom: "10px",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "10px",
                    flexWrap: "wrap",
                  }}
                >
                  <span style={{ fontSize: "12px", color: "#92400e" }}>
                    Run migration 0028 in the Supabase SQL editor to create the Bridge layout map, typed retainer periods, and Phase 8 semantic columns.
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (typeof navigator !== "undefined" && navigator.clipboard) {
                        navigator.clipboard.writeText(stage2Data.phase8Foundation.migrationSql || "");
                        setCopied0028Sql(true);
                        setTimeout(() => setCopied0028Sql(false), 3000);
                      }
                    }}
                    style={{ ...actionBtnBase, background: "#ffffff", borderColor: "#f59e0b", color: "#92400e" }}
                  >
                    {copied0028Sql ? "Copied 0028 SQL" : "Copy 0028 SQL"}
                  </button>
                </div>
              )}

              {stage2Data?.phase8Foundation?.schemaReady && !stage2Data.phase8Foundation.phase8efSchemaReady && (
                <div
                  style={{
                    padding: "8px 10px",
                    borderRadius: "6px",
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    marginBottom: "10px",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "10px",
                    flexWrap: "wrap",
                  }}
                >
                  <span style={{ fontSize: "12px", color: "#92400e" }}>
                    Run migration 0029 in the Supabase SQL editor to enable semantic keys on Cash adjustments and Master ingestion tables.
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      if (typeof navigator !== "undefined" && navigator.clipboard) {
                        navigator.clipboard.writeText(stage2Data.phase8Foundation.migration0029Sql || "");
                        setCopied0029Sql(true);
                        setTimeout(() => setCopied0029Sql(false), 3000);
                      }
                    }}
                    style={{ ...actionBtnBase, background: "#ffffff", borderColor: "#f59e0b", color: "#92400e" }}
                  >
                    {copied0029Sql ? "Copied migration 0029 SQL" : "Copy migration 0029 SQL"}
                  </button>
                </div>
              )}

              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleBackfillPhase8Foundation(true, true)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Preview backfill (dry run)</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy || !stage2Data?.phase8Foundation?.schemaReady}
                  onClick={() => handleBackfillPhase8Foundation(true, false)}
                  style={{
                    ...actionBtnBase,
                    background: "#2563eb",
                    borderColor: "#2563eb",
                    color: "#ffffff",
                    cursor: !s2Ready || !stage2Data?.phase8Foundation?.schemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                    opacity: !s2Ready || !stage2Data?.phase8Foundation?.schemaReady ? 0.55 : 1,
                  }}
                >
                  <span>Apply Phase 8A backfill</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyPhase8aParity(true)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Verify Phase 8A parity (all clients)</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyPhase8aParity(false)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>{`Verify 8A (${activeClientName})`}</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyPhase8dParity(true)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Verify Phase 8D parity (all clients)</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyPhase8dParity(false)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>{`Verify 8D (${activeClientName})`}</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyPhase8eParity(true)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Verify Phase 8E parity (all clients)</span>
                </button>

                <button
                  type="button"
                  disabled={!s2Ready || isBusy}
                  onClick={() => handleVerifyPhase8fParity(true)}
                  style={{
                    ...actionBtnBase,
                    background: "#ffffff",
                    borderColor: "#cbd5e1",
                    color: "#1e293b",
                    cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                  }}
                >
                  <span>Verify Phase 8F readiness (all clients)</span>
                </button>

                {(stage2Data?.phase8Foundation?.legacyComparisonBlobsCount || 0) > 0 && (
                  <>
                    <button
                      type="button"
                      disabled={!s2Ready || isBusy}
                      onClick={() => handlePruneLegacyComparisonGrids(true, true)}
                      style={{
                        ...actionBtnBase,
                        background: "#ffffff",
                        borderColor: "#cbd5e1",
                        color: "#1e293b",
                        cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                      }}
                    >
                      <span>Prune retired comparison blobs (dry run)</span>
                    </button>

                    <button
                      type="button"
                      disabled={!s2Ready || isBusy}
                      onClick={() => handlePruneLegacyComparisonGrids(true, false)}
                      style={{
                        ...actionBtnBase,
                        background: "#ffffff",
                        borderColor: "#f59e0b",
                        color: "#92400e",
                        cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                      }}
                    >
                      <span>Prune retired comparison blobs</span>
                    </button>
                  </>
                )}

                {stage2Data?.phase8Foundation?.schemaReady && (
                  <>
                    <button
                      type="button"
                      disabled={!s2Ready || isBusy}
                      onClick={() => handlePromotePhase8PureRelational(true, true)}
                      style={{
                        ...actionBtnBase,
                        background: "#ffffff",
                        borderColor: "#cbd5e1",
                        color: "#1e293b",
                        cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                      }}
                    >
                      <span>Preview pure relational cutover</span>
                    </button>

                    <button
                      type="button"
                      disabled={!s2Ready || isBusy || !stage2Data?.phase8Foundation?.phase8efSchemaReady}
                      onClick={() => handlePromotePhase8PureRelational(true, false)}
                      style={{
                        ...actionBtnBase,
                        background: "#16a34a",
                        borderColor: "#16a34a",
                        color: "#ffffff",
                        cursor: !s2Ready || !stage2Data?.phase8Foundation?.phase8efSchemaReady ? "not-allowed" : isBusy ? "wait" : "pointer",
                        opacity: !s2Ready || !stage2Data?.phase8Foundation?.phase8efSchemaReady ? 0.55 : 1,
                      }}
                    >
                      <span>Promote all clients to pure relational</span>
                    </button>

                    <button
                      type="button"
                      disabled={!s2Ready || isBusy}
                      onClick={() => {
                        const cur = activeClientObj?.phase8Mode || "legacy_hybrid";
                        const next = cur === "legacy_hybrid" ? "shadow" : cur === "shadow" ? "pure_relational" : "legacy_hybrid";
                        handleSetClientPhase8Mode(next);
                      }}
                      style={{
                        ...actionBtnBase,
                        background: "#f8fafc",
                        borderColor: "#94a3b8",
                        color: "#0f172a",
                        cursor: !s2Ready ? "not-allowed" : isBusy ? "wait" : "pointer",
                      }}
                    >
                      <span>{`Phase 8 mode (${activeClientName}): ${activeClientObj?.phase8Mode || "legacy_hybrid"}`}</span>
                    </button>
                  </>
                )}
              </div>

              {phase8aBackfillResult && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "8px", fontSize: "12px" }}>
                  <span>{`Phase 8A backfill (${phase8aBackfillResult.dryRun ? "dry run" : "applied"}): ${phase8aBackfillResult.totals?.layoutMapRows || 0} Bridge layout rows, ${phase8aBackfillResult.totals?.retainerPeriodRows || 0} retainer periods across ${phase8aBackfillResult.succeededCount || 0}/${phase8aBackfillResult.clientsProcessed || 0} client(s).`}</span>
                </div>
              )}

              {phase8aParityReport && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                  <strong>{`Phase 8A parity — ${phase8aParityReport.matchedClientsCount || 0} of ${phase8aParityReport.clientsChecked || 0} matched (${phase8aParityReport.mismatchClientsCount || 0} mismatch)${phase8aParityReport.suitesTotal ? ` · ${phase8aParityReport.suitesPassed || 0}/${phase8aParityReport.suitesTotal} suites` : ""}`}</strong>
                </div>
              )}

              {phase8dParityReport && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                  <strong>{`Phase 8D parity — ${phase8dParityReport.matchedClientsCount || 0} of ${phase8dParityReport.clientsChecked || 0} matched (${phase8dParityReport.mismatchClientsCount || 0} mismatch)${phase8dParityReport.mockReplayReport?.suitesTotal ? ` · ${phase8dParityReport.mockReplayReport.suitesPassed || 0}/${phase8dParityReport.mockReplayReport.suitesTotal} suites` : ""}`}</strong>
                </div>
              )}

              {phase8eParityReport && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                  <strong>{`Phase 8E parity — ${phase8eParityReport.matchedClientsCount || 0} of ${phase8eParityReport.clientsChecked || 0} matched (${phase8eParityReport.mismatchClientsCount || 0} mismatch)`}</strong>
                </div>
              )}

              {phase8fParityReport && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                  <strong>{`Phase 8F readiness — ${phase8fParityReport.matchedClientsCount || 0} of ${phase8fParityReport.clientsChecked || 0} ready · Migration 0029 ${phase8fParityReport.schema0029Ready ? "applied" : "pending"} · ${phase8fParityReport.legacyComparisonBlobsTotal || 0} retired blob(s)`}</strong>
                </div>
              )}

              {phase8PromoteResult && (
                <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", marginTop: "6px", fontSize: "12px" }}>
                  <span>{`Phase 8 cutover (${phase8PromoteResult.dryRun ? "dry run" : "applied"}): ${phase8PromoteResult.dryRun ? `${phase8PromoteResult.eligibleCount || 0} eligible, ${phase8PromoteResult.alreadyPureRelationalCount || 0} already pure relational` : `promoted ${phase8PromoteResult.promotedCount || 0} client(s) (${phase8PromoteResult.pureRelationalClientsCount || 0} total pure relational)`}.`}</span>
                </div>
              )}
            </div>
          </div>

          {/* SECTION 5: Client workbook backups & granular restore (permanently visible) */}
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
                ? `${activeOp.label} (${(elapsedMs / 1000).toFixed(1)}s)`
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
