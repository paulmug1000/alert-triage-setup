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
import { actionBtnBase, cardStyle, formatCronScheduleLabel } from "./dbViewHelpers";
import DbViewCoreSections from "./DbViewCoreSections";
import DbViewRelationalSections from "./DbViewRelationalSections";
import DbViewNativeAndPhase8Sections from "./DbViewNativeAndPhase8Sections";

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

  const handleSetBridgeCodecMode = (targetMode) => {
    runTrackedOperation(
      "set_bridge_codec_mode",
      `Switching ${activeClientName} Sheet Bridge codec mode to ${targetMode}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_bridge_codec_mode",
            clientName: activeClientName,
            bridgeCodecMode: targetMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Failed updating Sheet Bridge codec mode.");
        if (data.status) {
          setStage2Data(data.status);
        } else {
          await loadStage2Status(activeClientName, { silent: true });
        }
        return {
          type: "success",
          text: `Updated ${activeClientName} Sheet Bridge codec mode to ${targetMode}.`,
        };
      }
    );
  };

  const handleSetStage1ReadMode = (targetMode) => {
    runTrackedOperation(
      "set_stage1_read_mode",
      `Switching ${activeClientName} direct read mode to ${targetMode}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_stage1_read_mode",
            clientName: activeClientName,
            stage1ReadMode: targetMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Failed updating Stage 1 direct read mode.");
        if (data.status) {
          setStage2Data(data.status);
        } else {
          await loadStage2Status(activeClientName, { silent: true });
        }
        return {
          type: "success",
          text: `Updated ${activeClientName} direct read mode to ${targetMode}.`,
        };
      }
    );
  };

  const handleSetStage2WriteMode = (targetMode) => {
    runTrackedOperation(
      "set_stage2_write_mode",
      `Switching ${activeClientName} direct write mode to ${targetMode}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_stage2_write_mode",
            clientName: activeClientName,
            stage2WriteMode: targetMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Failed updating Stage 2 direct write mode.");
        if (data.status) {
          setStage2Data(data.status);
        } else {
          await loadStage2Status(activeClientName, { silent: true });
        }
        return {
          type: "success",
          text: `Updated ${activeClientName} direct write mode to ${targetMode}.`,
        };
      }
    );
  };

  const handleSetStage3AutomatorMode = (targetMode) => {
    runTrackedOperation(
      "set_stage3_automator_mode",
      `Switching ${activeClientName} automator mode to ${targetMode}...`,
      async () => {
        const res = await fetch("/api/pma/master-engine", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_stage3_automator_mode",
            clientName: activeClientName,
            stage3AutomatorMode: targetMode,
            automationCommanderSheetId,
          }),
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Failed updating Stage 3 automator mode.");
        if (data.status) {
          setStage2Data(data.status);
        } else {
          await loadStage2Status(activeClientName, { silent: true });
        }
        return {
          type: "success",
          text: `Updated ${activeClientName} automator mode to ${targetMode}.`,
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
          <DbViewCoreSections ctx={{ user, activeClientMode, activeClientName, activeClientObj, activeClientPortalMode, activeMigratedOverviewClients, activeOp, activeOverviewClients, activeSheetBridgeMode, activeSheetBridgeState, allClients, bridgedLiveClientsCount, formatFreqLabel, getEffectiveClientStatus, handleAmdAction, handleMaterialize, handleMigrateClient, handleNativeSync, handlePushSupabaseToSheet, handleSeedClientSheet, handleSelectClient, handleSetBridgeCodecMode, handleSetClientMode, handleSetMasterMode, handleSetSheetBridgeMode, handleSetStage1ReadMode, handleSetStage2WriteMode, handleSetStage3AutomatorMode, handleSheetBridgeSync, handleVerifySheetParity, hasClientVirtualTabs, hasMasterVirtualTabs, hasRealClientSheet, hasRealMasterSheet, hasReconVirtualTabs, hasVirtualTabs, hiddenArchivedSuspendedCount, isArchivedOrSuspendedClient, isBusy, isMaterialized, overviewClientFilter, parityReport, reconMonthTabs, s2Ready, setClientSheetModalOpen, setClientSheetModalTab, setComparisonModalOpen, setComparisonModalTab, setInspectorInitialRole, setInspectorOpen, setOverviewClientFilter, setParityReport, setReconModalOpen, setRelationalInspectorOpen, setRelationalInspectorTab, setTimeCompModalOpen, visibleOverviewClients }} />
          <DbViewRelationalSections ctx={{ activeAndRunning, activeClientName, activeClientObj, activeOp, allClients, clockEnabled, copied0012Sql, copied0013Sql, copied0014Sql, copied0015Sql, cs, handleBackfillRelationalInputs, handleBackfillRelationalJobs, handleBackfillRelationalMaster, handleBackfillRelationalRecon, handleSetClientInputsMode, handleSetClientInputsReadMode, handleSetClientJobsMode, handleSetClientJobsReadMode, handleSetClientMasterIngestionMode, handleSetClientMasterReadMode, handleSetClientReconMode, handleSetClientReconReadMode, handleSetClockEnabled, handleSetClockSchedule, handleTriggerClockNow, handleVerifyRelationalInputsParity, handleVerifyRelationalInputsReadParity, handleVerifyRelationalMasterParity, handleVerifyRelationalMasterReadParity, handleVerifyRelationalParity, handleVerifyRelationalReadParity, handleVerifyRelationalReconParity, handleVerifyRelationalReconReadParity, isBusy, relationalInputsParityReport, relationalInputsReadParityReport, relationalMasterParityReport, relationalMasterReadParityReport, relationalParityReport, relationalReconParityReport, relationalReconReadParityReport, rpcReady, s2Ready, setCopied0012Sql, setCopied0013Sql, setCopied0014Sql, setCopied0015Sql, setRelationalInputsParityReport, setRelationalInputsReadParityReport, setRelationalMasterParityReport, setRelationalMasterReadParityReport, setRelationalParityReport, setRelationalReconParityReport, setRelationalReconReadParityReport, stage2Data }} />
          <DbViewNativeAndPhase8Sections ctx={{ accountingInvariantsReport, activeClientName, activeClientObj, activeOp, allClients, copied0016Sql, copied0017Sql, copied0018Sql, copied0019Sql, copied0020Sql, copied0023Sql, copied0024Sql, copied0025Sql, copied0026Sql, copied0027Sql, copied0028Sql, copied0029Sql, gridReadinessReport, gridRetirementResult, handleBackfillNativeClientCalc, handleBackfillNativeConnectors, handleBackfillNativeMasterComparisons, handleBackfillNativeSync, handleBackfillPhase8Foundation, handleBackfillRelationalDiscrepancies, handleBackfillRelationalFinancials, handleCompactClientTabBlueprints, handleMigrateBridgeBaselines, handlePromotePhase8PureRelational, handlePruneLegacyComparisonGrids, handleRetireGridStorage, handleSetClientCalcExecMode, handleSetClientComparisonExecMode, handleSetClientComputeMode, handleSetClientConnectorPullMode, handleSetClientFinancialsMode, handleSetClientFinancialsReadMode, handleSetClientJobsWriteMode, handleSetClientMasterComputeMode, handleSetClientPhase8Mode, handleSetClientProactiveExecMode, handleSetClientSyncOrchestratorMode, handleVerifyAccountingInvariants, handleVerifyDirectWritesParity, handleVerifyGridReadiness, handleVerifyNativeClientCalcParity, handleVerifyNativeConnectorsParity, handleVerifyNativeMasterCompParity, handleVerifyNativeSyncParity, handleVerifyPhase7eParity, handleVerifyPhase8aParity, handleVerifyPhase8dParity, handleVerifyPhase8eParity, handleVerifyPhase8fParity, handleVerifyRelationalCalcParity, handleVerifyRelationalDiscrepanciesParity, handleVerifyRelationalFinancialsParity, handleVerifyRelationalFinancialsReadParity, handleVerifyRelationalProactiveParity, isBusy, nativeClientCalcParityReport, nativeConnectorsMockReport, nativeConnectorsParityReport, nativeMasterCompParityReport, nativeSyncParityReport, nativeSyncReplayReport, phase7PruneResult, phase7aParityReport, phase7bParityReport, phase7cParityReport, phase7dCompactResult, phase7dParityReport, phase7eParityReport, phase8PromoteResult, phase8aBackfillResult, phase8aParityReport, phase8dParityReport, phase8eParityReport, phase8fParityReport, relationalFinancialsParityReport, relationalFinancialsReadParityReport, s2Ready, setAccountingInvariantsReport, setCopied0016Sql, setCopied0017Sql, setCopied0018Sql, setCopied0019Sql, setCopied0020Sql, setCopied0023Sql, setCopied0024Sql, setCopied0025Sql, setCopied0026Sql, setCopied0027Sql, setCopied0028Sql, setCopied0029Sql, setGridReadinessReport, setGridRetirementResult, setNativeClientCalcParityReport, setNativeConnectorsMockReport, setNativeConnectorsParityReport, setNativeMasterCompParityReport, setNativeSyncParityReport, setNativeSyncReplayReport, setRelationalFinancialsParityReport, setRelationalFinancialsReadParityReport, stage2Data }} />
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

      {/* Direct Relational & Sheet Bridge Inspector Modal */}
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
