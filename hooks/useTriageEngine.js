import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import {
  ALERT_CATEGORY_FLAGS,
  EXPENSE_SUPPRESSIBLE,
  isUserAuthorizedForClient,
  isPipelineJobSuppressed,
  ADMIN_ONLY_FLAG_KEYS,
  ADMIN_ONLY_PROACTIVE_TYPES,
  isAssignedIdForClient,
  countAssignedActiveIds,
  computeClientVisibleAlertCount,
  sanitizeSpreadsheetTerms,
  ACTIONABLE_ALERT_TYPE_ORDER,
  groupAlertsDeterministically,
  isCreditNoteAlert,
  resolveEffectiveAlertRechargedAmount,
} from "../utils/helpers";
import { toast, dismissToast } from "../utils/toastManager";
import { alertsShareIdentity, getDiscrepancyAlertIdentityKey } from "../utils/alertIdentityKeys";
import { useAlertExitMap, useTriageCardExit } from "./useAlertExitMap";
import { readScopedLocalCache, writeScopedLocalCache } from "../utils/pmaClientCacheStore";

export function useTriageEngine({
  screen,
  setScreen,
  activeNav,
  assignedAppIds,
  assignedByClient,
  addAssignedAppId,
  existingTaskBanner,
  setExistingTaskBanner,
  allClientsMap,
  isLoading,
  setIsLoading,
  error,
  setError,
  setBulkMode,
  setBulkSelected,
  user,
  invalidateCachedClientData,
  onRefreshTasks,
  initialAlertSummary = null,
  initialExecutionControls = null,
}) {
  const isSysAdmin = Boolean(user && !user.isReadOnly && (user.isAdmin || user.role === "Admin"));
  const formatTriageErr = useCallback((rawMsg, fallback = "Something went wrong. Please try again.") => {
    const msg = String(rawMsg || "").trim() || fallback;
    return isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg);
  }, [isSysAdmin]);

  const [sessionId, setSessionId] = useState("");
  const [totalAlerts, setTotalAlerts] = useState(() =>
    initialAlertSummary?.available ? (initialAlertSummary.totalAlerts || 0) : 0
  );
  const [noActionCount, setNoActionCount] = useState(() =>
    initialAlertSummary?.available ? (initialAlertSummary.noActionCount || 0) : 0
  );
  const [acknowledgedNoAction, setAcknowledgedNoAction] = useState(new Set());
  const [triageComplete, setTriageComplete] = useState(false);
  const [alertsCountReady, setAlertsCountReady] = useState(() => Boolean(initialAlertSummary?.available));
  const [claudeAnalysis, setClaudeAnalysis] = useState("");
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [refreshStatus, setRefreshStatus] = useState("");
  const [systemHealth, setSystemHealth] = useState(null);
  const [checkingSystemHealth, setCheckingSystemHealth] = useState(false);
  const [rerunningHealthChecks, setRerunningHealthChecks] = useState(false);
  const [clearingApi500Errors, setClearingApi500Errors] = useState(false);
  const [clearingUiClientCrashes, setClearingUiClientCrashes] = useState(false);
  const latestSystemHealthReqIdRef = useRef(0);
  const startTriageSeqRef = useRef(0);
  const rerunningHealthChecksRef = useRef(false);
  const isAdminUser = Boolean(user && !user.isReadOnly && (user.isAdmin || user.role === "Admin"));
  const {
    exitingAlerts,
    updatedPulseKeys,
    isAlertExiting,
    beginAlertExit,
    clearAlertExit,
    clearAllAlertExits,
    animateAlertExit,
    pulseUpdatedAlerts,
  } = useAlertExitMap();
  const {
    triageCardExit,
    animateTriageCardExit,
    resetTriageCardExit,
  } = useTriageCardExit();

  const scopeClients = useCallback((clients) => {
    // Only Admin is an internal staff role able to see all clients
    if (!user) return [];
    if (!user.isReadOnly && (user.isAdmin || user.role === "Admin")) return clients || [];
    return (clients || []).filter(c => isUserAuthorizedForClient(user, c.clientName));
  }, [user]);

  const dismissedProactiveKeysRef = useRef(new Set());

  const markProactiveAlertDismissed = useCallback((alertOrKey, rowIndex = null) => {
    const set = dismissedProactiveKeysRef.current;
    if (!alertOrKey && rowIndex == null) return;
    if (typeof alertOrKey === "string") {
      if (alertOrKey) set.add(`k:${alertOrKey}`);
      if (rowIndex != null) set.add(`row:${rowIndex}`);
      return;
    }
    const obj = alertOrKey || {};
    const cName = obj.clientName || obj.metadata?.endClientName || obj.metadata?.clientName || "";
    if (obj.id) set.add(`id:${obj.id}`);
    const sk = obj.subjectKey || obj.subject_key;
    if (sk) {
      const typeTag = obj.alertType || obj.flagType || obj.type || "";
      set.add(`sk:${cName ? `${cName}:::` : ""}${typeTag}|${sk}`);
      set.add(`sk:${typeTag}|${sk}`);
    }
    if (obj.alertKey) set.add(`k:${obj.alertKey}`);
    const leg = obj.legacyAlertKey || obj.metadata?.legacyAlertKey;
    if (leg) set.add(`lk:${leg}`);
    if (obj.fingerprintHash) set.add(`fp:${obj.fingerprintHash}`);
    const rIdx = obj.rowIndex ?? rowIndex;
    if (rIdx != null) {
      if (cName) set.add(`row:${cName}:::${rIdx}`);
      else set.add(`row:${rIdx}`);
    }
  }, []);

  const unmarkProactiveAlertDismissed = useCallback((alertOrKey, rowIndex = null) => {
    const set = dismissedProactiveKeysRef.current;
    if (!alertOrKey && rowIndex == null) return;
    if (typeof alertOrKey === "string") {
      if (alertOrKey) set.delete(`k:${alertOrKey}`);
      if (rowIndex != null) set.delete(`row:${rowIndex}`);
      return;
    }
    const obj = alertOrKey || {};
    const cName = obj.clientName || obj.metadata?.endClientName || obj.metadata?.clientName || "";
    if (obj.id) set.delete(`id:${obj.id}`);
    const sk = obj.subjectKey || obj.subject_key;
    if (sk) {
      const typeTag = obj.alertType || obj.flagType || obj.type || "";
      set.delete(`sk:${cName ? `${cName}:::` : ""}${typeTag}|${sk}`);
      set.delete(`sk:${typeTag}|${sk}`);
    }
    if (obj.alertKey) set.delete(`k:${obj.alertKey}`);
    const leg = obj.legacyAlertKey || obj.metadata?.legacyAlertKey;
    if (leg) set.delete(`lk:${leg}`);
    if (obj.fingerprintHash) set.delete(`fp:${obj.fingerprintHash}`);
    const rIdx = obj.rowIndex ?? rowIndex;
    if (rIdx != null) {
      if (cName) set.delete(`row:${cName}:::${rIdx}`);
      set.delete(`row:${rIdx}`);
    }
  }, []);

  const isProactiveAlertDismissed = useCallback((alert) => {
    const set = dismissedProactiveKeysRef.current;
    if (!alert || set.size === 0) return false;
    const cName = alert.clientName || alert.metadata?.endClientName || alert.metadata?.clientName || "";
    if (alert.id && set.has(`id:${alert.id}`)) return true;
    const sk = alert.subjectKey || alert.subject_key;
    if (sk) {
      const typeTag = alert.alertType || alert.flagType || alert.type || "";
      if (cName && set.has(`sk:${cName}:::${typeTag}|${sk}`)) return true;
      if (set.has(`sk:${typeTag}|${sk}`)) return true;
    }
    if (alert.alertKey && (set.has(`k:${alert.alertKey}`) || set.has(`lk:${alert.alertKey}`))) return true;
    const leg = alert.legacyAlertKey || alert.metadata?.legacyAlertKey;
    if (leg && (set.has(`k:${leg}`) || set.has(`lk:${leg}`))) return true;
    if (alert.fingerprintHash && set.has(`fp:${alert.fingerprintHash}`)) return true;
    if (alert.rowIndex != null) {
      if (cName) {
        if (set.has(`row:${cName}:::${alert.rowIndex}`)) return true;
      } else if (set.has(`row:${alert.rowIndex}`)) {
        return true;
      }
    }
    return false;
  }, []);

  const scopeProactive = useCallback((alerts) => {
    const active = (alerts || []).filter(a => !isProactiveAlertDismissed(a));
    // Only Admin is an internal staff role able to see all clients and admin-only proactive types
    if (!user) return [];
    if (!user.isReadOnly && (user.isAdmin || user.role === "Admin")) return active;
    return active.filter(
      a => isUserAuthorizedForClient(user, a.clientName) && !ADMIN_ONLY_PROACTIVE_TYPES.has(a.alertType)
    );
  }, [user, isProactiveAlertDismissed]);

  const [clientsWithFlags, setClientsWithFlags] = useState(() => {
    if (initialAlertSummary?.available && Array.isArray(initialAlertSummary.clientsWithFlags)) {
      return scopeClients(initialAlertSummary.clientsWithFlags);
    }
    if (typeof window !== "undefined") {
      try {
        if (!user) return [];
        const stored = readScopedLocalCache("pulse_cached_clients_with_flags", user);
        return Array.isArray(stored) ? scopeClients(stored) : [];
      } catch { return []; }
    }
    return [];
  });

  const prevUserEmailRef = useRef(user?.email || "");
  useEffect(() => {
    const curEmail = user?.email || "";
    if (prevUserEmailRef.current === curEmail) return;
    prevUserEmailRef.current = curEmail;
    dismissedProactiveKeysRef.current = new Set();
    setSessionId("");
    setClientsWithFlags([]);
    setProactiveAlerts([]);
    setProactiveCountsByClient({});
    setSelectedClient(null);
    setClientAlerts([]);
    setTotalAlerts(0);
    setNoActionCount(0);
    setAlertsCountReady(false);
    setSystemHealth(null);
  }, [user?.email]);
  const [selectedClient, setSelectedClient] = useState(null);
  const [clientAlerts, setClientAlerts] = useState([]);
  const clientAlertsRef = useRef(clientAlerts);
  clientAlertsRef.current = clientAlerts;
  const [currentClientAlertIndex, setCurrentClientAlertIndex] = useState(0);
  const [isAccepting, setIsAccepting] = useState(false);
  const [acceptError, setAcceptError] = useState("");
  const [processedAlerts, setProcessedAlerts] = useState(new Set());

  const [showIgnoreModal, setShowIgnoreModal] = useState(false);
  const [ignoreReason, setIgnoreReason] = useState("");
  const [ignoreReviewAfterDate, setIgnoreReviewAfterDate] = useState("");
  const [isIgnoring, setIsIgnoring] = useState(false);
  const [selectingClient, setSelectingClient] = useState(null);
  const [previousIgnoreReason, setPreviousIgnoreReason] = useState(null);
  const [proactiveAlerts, setProactiveAlerts] = useState(() => {
    if (initialAlertSummary?.available && Array.isArray(initialAlertSummary.proactiveAlerts)) {
      return scopeProactive(initialAlertSummary.proactiveAlerts);
    }
    if (typeof window !== "undefined") {
      try {
        if (!user) return [];
        const stored = readScopedLocalCache("pulse_cached_proactive_alerts", user);
        return Array.isArray(stored) ? scopeProactive(stored) : [];
      } catch { return []; }
    }
    return [];
  });
  const [proactiveCountsByClient, setProactiveCountsByClient] = useState(() => {
    if (initialAlertSummary?.available && Array.isArray(initialAlertSummary.proactiveAlerts)) {
      const counts = {};
      scopeProactive(initialAlertSummary.proactiveAlerts).forEach(a => {
        if (a?.clientName) counts[a.clientName] = (counts[a.clientName] || 0) + 1;
      });
      return counts;
    }
    if (typeof window !== "undefined") {
      try {
        if (!user) return {};
        const stored = readScopedLocalCache("pulse_cached_proactive_alerts", user);
        if (stored) {
          const parsed = scopeProactive(stored);
          if (Array.isArray(parsed)) {
            const counts = {};
            parsed.forEach(a => { if (a?.clientName) counts[a.clientName] = (counts[a.clientName] || 0) + 1; });
            return counts;
          }
        }
      } catch { }
    }
    return {};
  });
  const [proactiveLoading, setProactiveLoading] = useState(false);
  const [proactiveLoadedAt, setProactiveLoadedAt] = useState(() => {
    if (initialAlertSummary?.available) return Date.now();
    if (typeof window !== "undefined") {
      try {
        return user && readScopedLocalCache("pulse_cached_clients_with_flags", user) ? Date.now() : 0;
      } catch { return 0; }
    }
    return 0;
  });

  const [fromCache, setFromCache] = useState(false);
  const [clientNoActionAlerts, setClientNoActionAlerts] = useState([]);
  const [resolvedNoActionFlags, setResolvedNoActionFlags] = useState(new Set());
  const [noActionAnalysis, setNoActionAnalysis] = useState({});
  const [noActionAnalysisLoading, setNoActionAnalysisLoading] = useState({});
  const [precomputedNoActionResults, setPrecomputedNoActionResults] = useState({});

  const isAssigned = useCallback((id, clientName) => {
    return isAssignedIdForClient(id, clientName, assignedByClient, assignedAppIds);
  }, [assignedAppIds, assignedByClient]);

  const checkExistingTask = async (alert) => {
    try {
      setExistingTaskBanner(null);
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "check_existing_task", alert }),
      });
      const data = await res.json();
      if (data.success && data.found) setExistingTaskBanner(data.task);
    } catch (e) { /* silent */ }
  };

  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const applyPrecomputedData = useCallback((preData, { preserveScreen = false } = {}) => {
    if (preData?.systemHealth) {
      setSystemHealth(preData.systemHealth);
    }
    setSessionId(preData.sessionId);
    setTotalAlerts(preData.totalAlerts || 0);
    setNoActionCount(preData.noActionCount || 0);
    const scopedProactiveAlerts = scopeProactive(preData.proactiveAlerts || []);
    setProactiveAlerts(scopedProactiveAlerts);
    const pCounts = {};
    scopedProactiveAlerts.forEach(a => { pCounts[a.clientName] = (pCounts[a.clientName] || 0) + 1; });
    setProactiveCountsByClient(pCounts);
    setProactiveLoadedAt(Date.now());
    const scopedFlags = scopeClients(preData.clientsWithFlags || []);
    setClientsWithFlags(scopedFlags);
    writeScopedLocalCache("pulse_cached_clients_with_flags", user, scopedFlags);
    writeScopedLocalCache("pulse_cached_proactive_alerts", user, scopedProactiveAlerts);
    setAcknowledgedNoAction(new Set());
    setProcessedAlerts(new Set());

    if (preData.noActionAnalysisResults && Object.keys(preData.noActionAnalysisResults).length > 0) {
      const raw = preData.noActionAnalysisResults;
      const flat = {};
      Object.entries(raw).forEach(([keyOrClient, val]) => {
        if (keyOrClient.includes("___")) {
          flat[keyOrClient] = val;
        } else {
          Object.entries(val || {}).forEach(([flagType, results]) => {
            flat[`${keyOrClient}___${flagType}`] = results;
          });
        }
      });
      setPrecomputedNoActionResults(flat);
      console.log(`  ✅ Pre-populated ${Object.keys(flat).length} noAction analysis results`);
    }

    if (!preserveScreen || screen === "initial") {
      setScreen("clientSelection");
    }
    setAlertsCountReady(true);
    setTriageComplete(true);
    onRefreshTasks?.();
  }, [scopeProactive, scopeClients, onRefreshTasks, setScreen, screen, user]);

  // Keep localStorage cache synchronized whenever clientsWithFlags or proactiveAlerts update after initial load
  useEffect(() => {
    if (!triageComplete) return;
    writeScopedLocalCache("pulse_cached_clients_with_flags", user, clientsWithFlags || []);
  }, [triageComplete, clientsWithFlags, user]);

  useEffect(() => {
    if (!triageComplete) return;
    writeScopedLocalCache("pulse_cached_proactive_alerts", user, proactiveAlerts || []);
  }, [triageComplete, proactiveAlerts, user]);

  const pollRefreshStatus = useCallback(async (isBackground = false) => {
    const isBg = isBackground === true;
    const pollStart = Date.now();
    const pollInterval = isBg ? 5000 : 1500;
    let completedCleanly = false;
    // Safety timeout: max 5 minutes (300s) of polling
    while (isMountedRef.current && (Date.now() - pollStart < 300000)) {
      await new Promise(r => setTimeout(r, pollInterval));
      if (!isMountedRef.current) break;

      let statusResp;
      try {
        statusResp = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "get_refresh_status" }),
        });
      } catch (netErr) {
        console.warn("Refresh polling network blip:", netErr.message);
        continue;
      }

      if (!isMountedRef.current) break;
      const statusData = await statusResp.json();
      if (!statusResp.ok || !statusData.success) {
        if (!isBg) throw new Error(statusData.error || "Failed to check refresh status");
        break;
      }

      const st = statusData.status || {};
      if (st.status === "running") {
        if (!isBg) {
          setRefreshStatus(st.progress || "Scanning clients...");
        }
      } else if (st.status === "completed") {
        if (!isBg) setRefreshStatus("Loading updated alerts...");
        const preResp = await fetch("/api/pma/alerts-bootstrap", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ bustCache: true }),
        });
        const preData = await preResp.json();
        if (isMountedRef.current) {
          if (preResp.ok && preData.success && preData.available) {
            applyPrecomputedData(preData, { preserveScreen: isBg });
          } else if (!isBg) {
            throw new Error(preData.error || "Failed to load precomputed alerts");
          }
        }
        completedCleanly = true;
        if (!isBg) setRefreshStatus("");
        break;
      } else if (st.status === "transient_error") {
        console.warn("Refresh status transient error, retrying:", st.error);
        continue;
      } else if (st.status === "error") {
        if (!isBg) throw new Error(st.error || "Background refresh encountered an error");
        break;
      } else if (st.status === "stalled") {
        if (!isBg) {
          throw new Error(st.error || "Background refresh stalled before completing. Check server logs or try again.");
        }
        break;
      } else {
        // idle
        if (!isBg) {
          throw new Error("Alert refresh stopped before completing. Please try again.");
        }
        break;
      }
    }

    if (isMountedRef.current && !isBg && !completedCleanly) {
      throw new Error("Alert refresh timed out before completing. Please try again in a moment.");
    }
  }, [applyPrecomputedData]);

  const refreshTriage = async (forceProactive = false) => {
    const isForced = forceProactive === true;
    dismissedProactiveKeysRef.current = new Set();
    clearAllAlertExits();
    resetTriageCardExit();
    try {
      setIsLoading(true);
      setRefreshStatus("Initializing background refresh...");
      setError("");
      setAcceptError("");

      for (let attempt = 0; attempt < 2; attempt++) {
        const triggerResp = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "trigger_refresh",
            forceProactive: isForced,
          }),
        });
        const triggerData = await triggerResp.json();
        if (!triggerResp.ok || !triggerData.success) {
          throw new Error(triggerData.error || "Failed to start background refresh");
        }

        if (triggerData.alreadyRunning) {
          console.log("Background refresh already in progress - connecting to progress stream...");
          setRefreshStatus(triggerData.status?.progress || "Scanning clients...");
        }

        try {
          await pollRefreshStatus(false);
          break;
        } catch (pollErr) {
          if (attempt === 0 && triggerData.alreadyRunning && String(pollErr?.message || "").includes("Previous refresh timed out")) {
            console.warn("Attached background refresh timed out; starting a fresh refresh run...");
            setRefreshStatus("Previous run timed out — starting fresh refresh...");
            continue;
          }
          throw pollErr;
        }
      }
    } catch (err) {
      if (isMountedRef.current) {
        setError(formatTriageErr(err?.message, "Failed to refresh alerts. Please try again."));
      }
    } finally {
      if (isMountedRef.current) {
        setIsLoading(false);
        setRefreshStatus("");
      }
    }
  };

  const startTriage = async () => {
    const reqSeq = ++startTriageSeqRef.current;
    clearAllAlertExits();
    resetTriageCardExit();
    try {
      setIsLoading(true);
      setError("");

      // Single lightweight request returning precomputed alerts + sessionId + refreshStatus
      const preResult = await fetch("/api/pma/alerts-bootstrap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bustCache: false }),
      }).then(r => r.json()).catch(() => null);

      if (startTriageSeqRef.current !== reqSeq || !isMountedRef.current) return;

      const refreshSt = preResult?.refreshStatus || null;
      if (preResult?.systemHealth && isMountedRef.current) {
        setSystemHealth(preResult.systemHealth);
      }

      let precomputedUsed = false;
      if (preResult && preResult.success && preResult.available) {
        console.log(`✅ Using precomputed data (${preResult.computedMinutesAgo} min old, ${preResult.totalAlerts} alerts)`);
        applyPrecomputedData(preResult);
        precomputedUsed = true;
        setIsLoading(false);
      }

      // If precomputed data is already available and displayed, NEVER block the user!
      if (precomputedUsed) {
        // If a background refresh is actively running on the server, monitor it silently
        // in the background without showing any blocking skeleton or spinner.
        if (refreshSt?.status === "running") {
          console.log("Active background refresh detected - monitoring silently in background...");
          pollRefreshStatus(true);
        }
        return;
      }

      // Precomputed data is NOT available:
      // If a background refresh is already running, wait for it to finish and show progress.
      if (refreshSt?.status === "running") {
        console.log("No precomputed data and background refresh running - attaching to progress...");
        setRefreshStatus(refreshSt.progress || "Scanning clients...");
        await pollRefreshStatus(false);
        return;
      }

      // Neither precomputed data nor a running background refresh exists.
      // Only internal Admin users should ever trigger an ecosystem-wide background refresh.
      // Non-admins (e.g. ClientManager) do not have permissions and must never launch a sweep.
      const isAdminUser = Boolean(user && !user.isReadOnly && (user.isAdmin || user.role === "Admin"));
      if (isAdminUser) {
        const sweepsDisabled =
          preResult?.systemHealth?.globalControls?.alertSweepsEnabled === false ||
          initialExecutionControls?.alertSweepsEnabled === false;
        if (sweepsDisabled) {
          console.log("No precomputed data available, but global Alert sweeps toggle is off — skipping auto-refresh.");
          if (isMountedRef.current) {
            setAlertsCountReady(true);
            setTriageComplete(true);
          }
          return;
        }
        console.log(`No fresh precomputed data available - triggering background refresh pipeline (Admin)`);
        await refreshTriage();
      } else {
        console.log(`No precomputed data available for non-admin user; not triggering background sweep`);
        setError("No precomputed alert data available. Alerts will be updated on the next scheduled sync.");
      }
    } catch (err) {
      if (startTriageSeqRef.current === reqSeq && isMountedRef.current) {
        setError(formatTriageErr(err?.message, "Failed to load alerts. Please try again."));
      }
    } finally {
      if (startTriageSeqRef.current === reqSeq && isMountedRef.current) {
        setIsLoading(false);
      }
    }
  };

  const reloadFromCache = async (isBackground = false) => {
    const isBg = isBackground === true;
    try {
      if (!isBg) {
        if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
        setIsLoading(true);
        setError("");
        setRefreshStatus("");
      }

      const preResponse = await fetch("/api/pma/alerts-bootstrap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bustCache: !isBg }),
      });
      const preData = await preResponse.json();
      if (preData?.systemHealth && isMountedRef.current) {
        setSystemHealth(preData.systemHealth);
      }

      if (preData.success && preData.available) {
        setSessionId(preData.sessionId);
        setTotalAlerts(preData.totalAlerts || 0);
        setNoActionCount(preData.noActionCount || 0);
        const scopedProactiveAlerts = scopeProactive(preData.proactiveAlerts || []);
        setProactiveAlerts(scopedProactiveAlerts);
        const pCounts = {};
        scopedProactiveAlerts.forEach(a => { pCounts[a.clientName] = (pCounts[a.clientName] || 0) + 1; });
        setProactiveCountsByClient(pCounts);
        setProactiveLoadedAt(Date.now());
        const scopedFlags = scopeClients(preData.clientsWithFlags || []);
        setClientsWithFlags(scopedFlags);
        writeScopedLocalCache("pulse_cached_clients_with_flags", user, scopedFlags);
        writeScopedLocalCache("pulse_cached_proactive_alerts", user, scopedProactiveAlerts);

        if (preData.noActionAnalysisResults && Object.keys(preData.noActionAnalysisResults).length > 0) {
          const raw = preData.noActionAnalysisResults;
          const flat = {};
          Object.entries(raw).forEach(([keyOrClient, val]) => {
            if (keyOrClient.includes("___")) {
              flat[keyOrClient] = val;
            } else {
              Object.entries(val || {}).forEach(([flagType, results]) => {
                flat[`${keyOrClient}___${flagType}`] = results;
              });
            }
          });
          setPrecomputedNoActionResults(flat);
        }

        if (!isBg) {
          setAcknowledgedNoAction(new Set());
          setProcessedAlerts(new Set());
          setScreen("clientSelection");
          setAlertsCountReady(true);
          setTriageComplete(true);
        }
        onRefreshTasks?.();
      } else if (!isBg) {
        const isAdminUser = Boolean(user && !user.isReadOnly && (user.isAdmin || user.role === "Admin"));
        setError(isAdminUser ? "Cache is empty or stale. Please use '↻ Refresh' to run a full sweep." : "Alert data is currently updating. Please try reloading in a moment.");
      }
    } catch (err) {
      if (!isBg) {
        setError(`Failed to load from cache: ${formatTriageErr(err?.message, "Please try again.")}`);
      } else {
        console.warn("Background cache reload error:", err.message);
      }
    } finally {
      if (!isBg) {
        setIsLoading(false);
        setRefreshStatus("");
      }
    }
  };

  const selectClientSeqRef = useRef(0);
  const selectAlertSeqRef = useRef(0);

  const selectClient = async (client) => {
    const seq = ++selectClientSeqRef.current;
    selectAlertSeqRef.current++;
    clearAllAlertExits();
    resetTriageCardExit();
    try {
      console.log(`\n📍 selectClient called: ${client.clientName}`);
      setSelectingClient(client.clientName);
      const targetName = String(client.clientName || "").trim().toLowerCase();
      const mapMatch = (allClientsMap && (
        allClientsMap[client.clientName] ||
        Object.values(allClientsMap).find(c => c?.clientName && c.clientName.toLowerCase() === targetName)
      )) || {};
      const flagsMatch = (clientsWithFlags || []).find(
        c => c?.clientName && (c.clientName === client.clientName || c.clientName.toLowerCase() === targetName)
      ) || {};
      const enrichedClient = {
        ...mapMatch,
        ...flagsMatch,
        ...client,
        clientId: client.clientId || flagsMatch.clientId || mapMatch.clientId || "",
      };
      setSelectedClient(enrichedClient);
      setClientAlerts([]);
      setClientNoActionAlerts([]);
      setNoActionAnalysis({});
      setResolvedNoActionFlags(new Set());
      setCurrentClientAlertIndex(0);
      setAcceptError("");

      console.log(`Selected client: ${enrichedClient.clientName} (${enrichedClient.clientId || "no-uuid"})`);

      console.log(`  Fetching alerts from Redis (sessionId: ${sessionId})`);
      const response = await fetch(`/api/triage?action=get_alerts&sessionId=${sessionId}`);
      const data = await response.json();
      if (selectClientSeqRef.current !== seq || !isMountedRef.current) return;

      if (!data.success || !data.alerts) {
        console.error(`❌ Failed to load alerts from Redis`);
        setAcceptError("Failed to load alerts");
        return;
      }

      console.log(`  ✅ Loaded ${data.alerts.length} total alerts from Redis`);

      const filteredAlerts = data.alerts.filter(alert => {
        if (alert.clientName !== client.clientName) return false;
        const hash = getDiscrepancyAlertIdentityKey(alert);
        if (processedAlerts.has(hash)) return false;
        const isExpenseAlert =
          alert.type === "expense" ||
          alert.flagType === "contractorsDashboardDiscr" ||
          alert.flagType === "passThroughDashboardDiscr" ||
          alert.flagType === "expenseDashboardDiscr";
        const isMissing = String(alert.data?.flags?.[0] ?? "").trim() === "1";
        if (isExpenseAlert) {
          const txId = alert.summary?.transactionId || alert.summary?.appId || alert.data?.accounting?.[6] || alert.data?.accounting?.[11] || alert.summary?.reference || alert.summary?.id;
          // Only optimistically suppress missing expenses; active discrepancy alerts (VAT/amount/date mismatch) must never be hidden
          if (txId && isAssigned(txId, client.clientName) && isMissing) return false;
        } else {
          const invNo = alert.summary?.invoiceNo || alert.summary?.reference || alert.summary?.id || alert.data?.accounting?.[5];
          if (invNo && isAssigned(invNo, client.clientName)) {
            // Only optimistically suppress missing invoices; active discrepancy alerts (VAT/amount/date mismatch) must never be hidden
            if (isMissing || alert.flagType !== "invoiceDashboardDiscr") return false;
          }
        }
        return true;
      });

      const filteredNoAction = (data.noActionAlerts || []).filter(
        na =>
          (na.clientName && na.clientName === client.clientName) ||
          (client.clientId && na.pulseClientId === client.clientId)
      );

      const scopedProactive = data.proactiveAlerts ? scopeProactive(data.proactiveAlerts) : null;
      if (scopedProactive) {
        setProactiveAlerts(scopedProactive);
        const pCounts = {};
        scopedProactive.forEach(a => {
          const cName = a.clientName || a.metadata?.endClientName || a.metadata?.clientName;
          if (cName) pCounts[cName] = (pCounts[cName] || 0) + 1;
        });
        setProactiveCountsByClient(pCounts);
        setProactiveLoadedAt(Date.now());
      }

      console.log(`  📊 Found ${filteredAlerts.length} unprocessed alerts for ${client.clientName}`);
      console.log(`  📋 Found ${filteredNoAction.length} non-actionable flags for ${client.clientName}`);

      setClientAlerts(filteredAlerts);
      setClientNoActionAlerts(filteredNoAction);
      setNoActionAnalysisLoading({});

      const sessionResolved = (data.resolvedNoActionFlags || []);
      const restoredResolved = new Set(
        sessionResolved
          .filter(key => key.startsWith(client.clientName + "___"))
          .map(key => key.slice(client.clientName.length + 3))
      );
      if (selectedClient?.clientName === client.clientName && resolvedNoActionFlags?.size > 0) {
        resolvedNoActionFlags.forEach(k => restoredResolved.add(k));
      }
      setResolvedNoActionFlags(restoredResolved);

      const precomputedForClient = {};
      console.log(`  Unpacking noActionAnalysis keys for ${client.clientName}:`, Object.keys(precomputedNoActionResults));
      Object.entries(precomputedNoActionResults).forEach(([key, result]) => {
        const sep = "___";
        const sepIdx = key.indexOf(sep);
        if (sepIdx !== -1) {
          const keyClient = key.slice(0, sepIdx);
          const keyFlag = key.slice(sepIdx + sep.length);
          if (keyClient === client.clientName) {
            const normalised = Array.isArray(result)
              ? { success: true, results: result, overallOk: result.every(r => r.status === "ok" || r.status === "info") }
              : result;
            precomputedForClient[keyFlag] = normalised;
            console.log(`    ✓ Matched precomputed result: ${keyFlag}`);
          }
        }
      });
      console.log(`  precomputedForClient keys:`, Object.keys(precomputedForClient));
      setNoActionAnalysis(precomputedForClient);

      if (filteredAlerts.length === 0) {
        const proactiveSource = scopedProactive || scopeProactive(proactiveAlerts || []);
        const clientProactive = proactiveSource.filter(a => a.clientName === client.clientName);
        const noActionAllDone = filteredNoAction.length === 0 ||
          filteredNoAction.every(na =>
            (na.fingerprintHash && restoredResolved.has(na.fingerprintHash))
            || restoredResolved.has(`${na.flagType}-${na.flagDetail || ""}`)
            || restoredResolved.has(na.flagType)
          );
        if (noActionAllDone && clientProactive.length === 0) {
          console.log(`  → No unprocessed alerts, all no-action flags resolved, and no proactive alerts, auto-clearing`);
          handlePostClear([], restoredResolved, client);
        } else {
          console.log(`  → No actionable alerts but ${filteredNoAction.length} non-actionable flag(s) or ${clientProactive.length} proactive alert(s) need resolving`);
          setScreen("alertSelection");
        }
      } else {
        console.log(`  → ${filteredAlerts.length} alerts ready, going to alertSelection screen`);
        setScreen("alertSelection");
      }
    } catch (err) {
      if (selectClientSeqRef.current !== seq) return;
      console.error(`❌ selectClient error: ${err.message}`);
      setAcceptError(`Failed to select client: ${formatTriageErr(err?.message, "Please try again.")}`);
      console.error(err);
    } finally {
      if (selectClientSeqRef.current === seq) {
        setSelectingClient(null);
      }
    }
  };

  const selectAlert = async (alert, explicitIndex = null, opts = {}) => {
    if (!alert) return;
    const seq = ++selectAlertSeqRef.current;
    resetTriageCardExit();
    setBulkMode(false);
    setBulkSelected(new Set());
    try {
      console.log(`\n📍 selectAlert called for: ${getDiscrepancyAlertIdentityKey(alert)}`);

      const sourceList = Array.isArray(opts.alertsSnapshot) ? opts.alertsSnapshot : clientAlerts;
      const alertIndex = typeof explicitIndex === "number" && explicitIndex >= 0
        ? explicitIndex
        : sourceList.findIndex(a => alertsShareIdentity(a, alert));
      if (alertIndex !== -1) {
        setCurrentClientAlertIndex(alertIndex);
      }
      setAcceptError("");
      setIsAnalyzing(true);
      setClaudeAnalysis(""); setPreviousIgnoreReason("");
      setFromCache(false);
      setShowIgnoreModal(false);
      setIgnoreReason("");

      setScreen("triageAnalysis");

      // Validate that cached options are complete and do not contain deprecated fallback cards
      const isInvoiceAlert = alert.type === "invoice" || alert.flagType === "invoiceDashboardDiscr" || alert.alertType === "invoiceDashboardDiscr" || alert.sheetName === "InvComp";
      const isInvMissing = String(alert.data?.flags?.[0] || "").trim() === "1";
      const isDataMismatch = isInvoiceAlert && !isInvMissing;
      const isDupInvoice = Boolean(alert.isDuplicateInvoice || String(alert.data?.flags?.[4] || "").trim() === "1" || (alert.spreadsheetItems && alert.spreadsheetItems.length > 1));
      const isCrmAlert = alert.type === "crm" || alert.sheetName === "CRMComp" || Boolean(alert.alertType?.startsWith("crm")) || Boolean(alert.flagType?.startsWith("crm"));
      const isCrmMismatch = isCrmAlert && alert.subType === "field_mismatch";
      const isExpAlert = alert.type === "expense" || alert.sheetName === "DirComp" || alert.flagType === "expenseDashboardDiscr" || alert.flagType === "contractorsDashboardDiscr" || alert.flagType === "passThroughDashboardDiscr" || alert.alertType === "expenseDashboardDiscr" || alert.alertType === "contractorsDashboardDiscr" || alert.alertType === "passThroughDashboardDiscr";
      const isExpMismatch = isExpAlert && String(alert.data?.flags?.[0] || "").trim() !== "1";

      const hasStaleOrIncompleteCache = alert.options && alert.options.length > 0 && alert.options.some(opt => {
        const cachedStartDate = String(opt?.matchingDetails?.unmatchedJobSummary?.startDate ?? "").trim();
        if (/^\d{5}(?:\.\d+)?$/.test(cachedStartDate)) return true;
        // If it's a candidate job option but jobRowsData or jobDetails is missing revenue, dates, and type
        if (opt.jobRowsData && opt.jobRowsData.length > 0) {
          const row0 = opt.jobRowsData[0] || {};
          const hasRev = row0.revenue && String(row0.revenue).trim() !== "" && String(row0.revenue).trim() !== "0";
          const hasDates = Boolean(row0.startDate || row0.endDate);
          const hasType = Boolean(row0.projectRetainer);
          if (!hasRev && !hasDates && !hasType) return true;
        }
        const title = String(opt.title || "").toLowerCase();
        if (title.includes("manual investigation") || title.includes("no confident automatic match")) return true;
        if (isInvoiceAlert && opt.title && opt.title.includes("CREATE NEW")) return true;
        if (opt.title && (title.includes("321 - subcontractors") || (title.includes("outgoings vendor") && (/"\s*\d+\s*-/.test(title) || /outgoings vendor "[^"]*[\(\[]/i.test(opt.title))))) return true;
        if (isDataMismatch && (!opt.actionButtonText || String(opt.actionButtonText).includes("Mark as reviewed") || String(opt.actionButtonText).includes("Mark as resolved") || opt.matchType === "info")) return true;
        if (isDataMismatch && !isDupInvoice && (alert.options.length !== 2 || !alert.options.some(o => o.matchType === "ignore"))) return true;
        if (
          isDataMismatch &&
          !isDupInvoice &&
          alert.options.some(
            (o) =>
              o?.matchType === "existing_job" &&
              Array.isArray(o.recommendedActions) &&
              o.recommendedActions.some((a) => /\bwrite\s+[\d.,]+\s+to\s+(?:AP|AW|BD)\d+\b/i.test(String(a)))
          ) &&
          !alert.options.some((o) => o?.revenueMatchChecked === true)
        ) {
          return true;
        }
        if (isDupInvoice && (!alert.options.some(o => o.matchType === "delete" || o.matchType === "delete_and_update" || o.rechargedFix === true || String(o.title || "").includes("Clear invoice") || String(o.title || "").includes("Clear credit note")) || !alert.options.some(o => o.matchType === "ignore"))) return true;
        if (isInvoiceAlert && isCreditNoteAlert(alert)) {
          const cnTxt = `${opt.title || ""} ${opt.explanation || ""} ${opt.actionButtonText || ""}`;
          if (/£-\d/.test(cnTxt) || (isInvMissing && /\binvoice\b/i.test(cnTxt) && !/\bcredit note\b/i.test(cnTxt))) return true;
        }
        if (
          isInvoiceAlert &&
          isInvMissing &&
          alert.options.some((o) => o?.matchType === "existing_job") &&
          !alert.options.some((o) => o?.rechargedMatchChecked === true) &&
          (Math.abs(resolveEffectiveAlertRechargedAmount(alert, { isCreditNote: isCreditNoteAlert(alert) })) > 0.005 ||
            Boolean(alert.missingInvoiceAutoMatchExcluded) ||
            alert.options.some((o) => {
              const ic = String(alert.summary?.client || "").trim().toLowerCase();
              const jc = String(o?.jobDetails?.clientName || "").trim().toLowerCase();
              return Boolean(ic && jc && ic !== jc);
            }))
        ) {
          return true;
        }
        if (isCrmMismatch && (!opt.actionButtonText || alert.options.length !== 2 || String(opt.actionButtonText).includes("Mark as reviewed") || opt.matchType === "info")) return true;
        if (isExpMismatch && (!opt.actionButtonText || alert.options.length > 2 || String(opt.actionButtonText).includes("Mark as reviewed") || opt.matchType === "info")) return true;
        return false;
      });

      const isMissingInvOrExp = (isInvoiceAlert && isInvMissing) || (isExpAlert && !isExpMismatch);
      const needsLiveRecheckForUnconfirmed =
        isMissingInvOrExp &&
        Array.isArray(alert.options) &&
        !alert._liveRecheckedInSession &&
        (alert.options.length === 0 || alert.options.some(opt => opt && (opt.matchType === "pipeline_info" || opt.isPipelineInfo)));
      const needsPipelineFallbackCheck =
        Array.isArray(alert.options) &&
        alert.options.length === 0 &&
        isMissingInvOrExp &&
        !alert._pipelineChecked;
      const needsDuplicateExpenseBreakdown =
        isExpMismatch &&
        (Boolean(alert.isDuplicateExpense) || String(alert.data?.flags?.[1] || "").trim() === "1" || String(alert.data?.flags?.[3] || "").trim() === "1") &&
        !Array.isArray(alert.expenseSpreadsheetItems);

      if (Array.isArray(alert.options) && !opts.forceFresh && !alert._staleForceFresh && !hasStaleOrIncompleteCache && !needsPipelineFallbackCheck && !needsLiveRecheckForUnconfirmed && !needsDuplicateExpenseBreakdown) {
        console.log(`✅ Using cached options instantly`);
        setFromCache(true);
        setClaudeAnalysis(JSON.stringify(alert.options, null, 2));
        const pir = alert.previousIgnoreReason;
        const formattedPir = pir && typeof pir === "object" ? pir : pir ? { ignoreReason: pir, changeReason: null } : null;
        setPreviousIgnoreReason(formattedPir);
        setIsAnalyzing(false);
        return;
      }

      const response = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "analyze_alert",
          alert,
          forceFresh: Boolean(opts.forceFresh || alert._staleForceFresh || needsLiveRecheckForUnconfirmed || hasStaleOrIncompleteCache),
        }),
      });

      const data = await response.json();
      if (selectAlertSeqRef.current !== seq || !isMountedRef.current) return;

      if (!data.success) {
        const rawErr = data.error || "Unknown error";
        const safeErr = isAdminUser ? rawErr : sanitizeSpreadsheetTerms(rawErr);
        console.error(`❌ Analysis failed: ${safeErr}`);
        setClaudeAnalysis("Error generating options: " + safeErr);
        setIsAnalyzing(false);
        return;
      }

      console.log(`✅ Generated ${data.options?.length || 0} options${data.fromCache ? " (from cache)" : ""}`);
      setFromCache(!!data.fromCache);
      const pir = data.previousIgnoreReason;
      const formattedPir = pir && typeof pir === "object" ? pir : pir ? { ignoreReason: pir, changeReason: null } : null;
      setPreviousIgnoreReason(formattedPir);

      setClientAlerts(prev => {
        const newAlerts = [...prev];
        const idx = newAlerts.findIndex(a => alertsShareIdentity(a, alert));
        if (idx !== -1) {
          const patch = data.updatedAlertPatch || null;
          newAlerts[idx] = {
            ...newAlerts[idx],
            options: data.options,
            previousIgnoreReason: formattedPir,
            _staleForceFresh: false,
            _liveRecheckedInSession: true,
            ...(data.pipelineChecked ? { _pipelineChecked: true } : {}),
            ...(data.accountingTool ? { accountingTool: data.accountingTool } : {}),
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

      setClaudeAnalysis(JSON.stringify(data.options || [], null, 2));
      setIsAnalyzing(false);
    } catch (err) {
      if (selectAlertSeqRef.current !== seq) return;
      const safeErrMsg = isAdminUser ? err.message : sanitizeSpreadsheetTerms(err.message);
      console.error(`❌ selectAlert error: ${safeErrMsg}`);
      setAcceptError(`Failed to analyze alert: ${safeErrMsg}`);
      setIsAnalyzing(false);
    }
  };

  const acceptOption = async (option, mode = null, extraOptions = {}) => {
    const alert = clientAlerts[currentClientAlertIndex];
    const invalidateClientBrowserCaches_ = () => {
      if (option.matchType === "ignore" || typeof invalidateCachedClientData !== "function") return;
      const targetName = String(alert?.clientName || selectedClient?.clientName || "").trim();
      let mapClient = targetName && allClientsMap ? allClientsMap[targetName] : null;
      if (!mapClient && targetName && allClientsMap) {
        const lowerTarget = targetName.toLowerCase();
        mapClient =
          Object.values(allClientsMap).find(
            (c) => String(c?.clientName || "").trim().toLowerCase() === lowerTarget
          ) || null;
      }
      const candidateClientIds = new Set(
        [
          selectedClient?.clientId,
          alert?.pulseClientId,
          mapClient?.clientId,
        ]
          .map((s) => String(s || "").trim())
          .filter(Boolean)
      );
      for (const cid of candidateClientIds) {
        invalidateCachedClientData(cid);
      }
    };
    try {
      setIsAccepting(true);
      setAcceptError("");
      console.log(`Accepting option: ${option.title}${mode ? ` (mode: ${mode})` : ""}`);

      const action = option.matchType === "delete" ? "delete_job" : "accept_option";

      const response = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action,
          alert,
          option,
          mode: mode || option.outgoingsData?.mode || undefined,
          ...(extraOptions?.updateJobRevenue ? { updateJobRevenue: true } : {}),
          ...(extraOptions?.keepJobRevenue ? { keepJobRevenue: true } : {}),
          ...(option?.rememberMapping ? { rememberMapping: true } : {}),
        }),
      });

      const data = await response.json();

      if (!data.success) {
        const isStale = response.status === 409;
        if (isStale) {
          setClientAlerts((prev) =>
            prev.map((a) =>
              alertsShareIdentity(a, alert)
                ? { ...a, options: null, _staleForceFresh: true }
                : a
            )
          );
        }
        const errText = isAdminUser ? (data.error || "Unknown error") : sanitizeSpreadsheetTerms(data.error || "Unknown error");
        setAcceptError(isStale
          ? errText
          : `Failed to apply update: ${errText}`);
        return;
      }

      console.log(`✅ Option accepted! ${data.cellsWritten} cells written`);
      invalidateClientBrowserCaches_();

      if (data.partialSplit) {
        {
          try {
            const refreshResp = await fetch("/api/triage", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "analyze_alert",
                alert: { ...alert, options: null },
                forceFresh: true,
              }),
            });
            const refreshData = await refreshResp.json();
            if (refreshData?.success && Array.isArray(refreshData.options)) {
              setClientAlerts((prev) =>
                prev.map((a) =>
                  alertsShareIdentity(a, alert)
                    ? { ...a, options: refreshData.options }
                    : a
                )
              );
              if (refreshData.options.length > 0) {
                setClaudeAnalysis(JSON.stringify(refreshData.options));
              }
            }
          } catch (_) { }
        }
        return { success: true, partialSplit: true, message: data.message };
      }

      if (addAssignedAppId && option.matchType === "split_invoice" && alert.summary?.invoiceNo) {
        addAssignedAppId(alert.summary.invoiceNo, selectedClient?.clientName);
      }

      const seqAtAcceptStart = selectClientSeqRef.current;
      const hasSheetRow = Boolean(alert?.sheetName && alert?.rowNumber != null);
      const alertId = hasSheetRow
        ? `${alert.sheetName}-${alert.rowNumber}`
        : getDiscrepancyAlertIdentityKey(alert);
      const uniqueId = alert.fingerprintHash || getDiscrepancyAlertIdentityKey(alert);
      setProcessedAlerts((prev) => new Set([...prev, uniqueId]));

      if (sessionId && alertId) {
        fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "remove_alert", sessionId, alertId }),
        }).catch(() => { });
      }

      await animateTriageCardExit({
        kind: option.matchType === "ignore" ? "ignored" : "actioned",
        label: option.matchType === "ignore" ? "Ignored" : "Actioned",
        toastMessage: option.matchType === "ignore" ? "Alert ignored" : "Alert actioned",
      });

      if (selectClientSeqRef.current !== seqAtAcceptStart || !isMountedRef.current) return;

      const getAlertCategory = (a) => {
        if (!a) return "";
        if (a.type === "invoice" || a.sheetName === "InvComp" || a.flagType === "invoiceDashboardDiscr" || a.alertType === "invoiceDashboardDiscr") return "invoice";
        if (a.type === "expense" || a.sheetName === "DirComp" || (String(a.flagType || "").includes("Discr") && !String(a.flagType || "").startsWith("crm"))) return "expense";
        return a.type || a.sheetName || "";
      };
      const resolvedCategory = option.matchType !== "ignore" ? getAlertCategory(alert) : "";

      const targetFingerprint = alert.fingerprintHash;
      const targetSheetRow = hasSheetRow ? `${alert.sheetName}-${alert.rowNumber}` : "";
      const targetTxn = alert.summary?.transactionId || alert.summary?.appId || option.outgoingsData?.transactionId || option.outgoingsData?.appId;
      if (addAssignedAppId && targetTxn) {
        addAssignedAppId(targetTxn, selectedClient?.clientName);
      }

      const resolvedJobName = String(
        option.jobName || option.jobDetails?.jobName || alert.summary?.jobName || alert.summary?.crmDealName || ""
      ).trim().toLowerCase();
      const resolvedVendor = String(
        alert.summary?.vendor || alert.summary?.contactName || alert.summary?.supplier || ""
      ).trim().toLowerCase();
      const resolvedRow = option.rowNumber ?? option.jobRow ?? alert.rowNumber ?? null;
      const resolvedSlot = option.slotNum ?? null;

      // Lazy sibling invalidation: mark affected siblings so they refresh on demand without an O(N^2) HTTP storm.
      const updatedAlerts = (clientAlertsRef.current || clientAlerts)
        .filter(a => {
          if (alertsShareIdentity(a, alert)) return false;
          if (targetFingerprint && a.fingerprintHash === targetFingerprint) return false;
          if (targetSheetRow && a?.sheetName && a?.rowNumber != null && `${a.sheetName}-${a.rowNumber}` === targetSheetRow) return false;
          const aTxn = a.summary?.transactionId || a.summary?.appId;
          if (targetTxn && aTxn && String(aTxn) === String(targetTxn)) return false;
          return true;
        })
        .map(a => {
          if (!resolvedCategory || getAlertCategory(a) !== resolvedCategory) return a;
          const sibJob = String(a.summary?.jobName || a.summary?.crmDealName || "").trim().toLowerCase();
          const sibVendor = String(a.summary?.vendor || a.summary?.contactName || a.summary?.supplier || "").trim().toLowerCase();
          const sibSharesEntity =
            (resolvedJobName && sibJob && resolvedJobName === sibJob) ||
            (resolvedVendor && sibVendor && resolvedVendor === sibVendor) ||
            (resolvedRow != null && a.rowNumber === resolvedRow) ||
            (resolvedSlot != null && Array.isArray(a.options) && a.options.some(o => o?.slotNum === resolvedSlot)) ||
            (!resolvedJobName && !resolvedVendor);
          return sibSharesEntity ? { ...a, options: null, _staleForceFresh: true } : a;
        });
      setClientAlerts(updatedAlerts);

      let acceptedFlagType = alert.flagType || alert.alertType || alert.type || "";
      if (acceptedFlagType === "invoice") acceptedFlagType = "invoiceDashboardDiscr";
      if (acceptedFlagType === "expense" || acceptedFlagType === "expenseDashboardDiscr") {
        acceptedFlagType = alert.expenseCategoryType === "passthrough" ? "passThroughDashboardDiscr" : "contractorsDashboardDiscr";
      }
      if (acceptedFlagType === "crm") acceptedFlagType = "crmPipeAppDiscr";

      setClientsWithFlags(prev => prev.map(c => {
        if (c.clientName !== selectedClient?.clientName) return c;
        const updatedCounts = { ...c.alertCounts };
        const updatedFlags = { ...c.flags };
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
    } catch (err) {
      const safeErr = isAdminUser ? err.message : sanitizeSpreadsheetTerms(err.message);
      setAcceptError(`Error: ${safeErr}`);
      console.error(err);
    } finally {
      setIsAccepting(false);
    }
  };

  const allNoActionResolved = () => {
    const infoDone = clientNoActionAlerts.every(na => {
      const alertId = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
      return (
        resolvedNoActionFlags.has(alertId) ||
        (na.fingerprintHash && resolvedNoActionFlags.has(na.fingerprintHash)) ||
        (na.id && resolvedNoActionFlags.has(na.id)) ||
        (na.flagDetail && resolvedNoActionFlags.has(`${na.flagType}-${na.flagDetail}`)) ||
        resolvedNoActionFlags.has(na.flagType)
      );
    });
    const proactiveDone = proactiveAlerts.filter(a => a.clientName === selectedClient?.clientName).length === 0;
    return infoDone && proactiveDone;
  };

  const autoClearFlags = async (remainingAlerts, resolvedNoActionFlagsOverride, clientOverride) => {
    const client = clientOverride || selectedClient;
    if (!client) return new Set();
    const resolvedSet = resolvedNoActionFlagsOverride || resolvedNoActionFlags;
    const activeNoActionAlerts = clientOverride ? [] : clientNoActionAlerts;

    const groups = computeFlagGroups(client, remainingAlerts);

    const invoiceBlockingFlags = ["invoiceStaleUnsentChanges"];
    const crmBlockingFlags = ["crmCopiedConfChecked", "crmCopiedConfUnchecked", "crmCopiedConfDelete"];

    const invoiceNoActionDone = invoiceBlockingFlags
      .filter(f => activeNoActionAlerts.some(na => na.flagType === f))
      .every(f => activeNoActionAlerts.filter(na => na.flagType === f).every(na => resolvedSet.has(na.fingerprintHash || na.flagType)));
    const crmNoActionDone = crmBlockingFlags
      .filter(f => activeNoActionAlerts.some(na => na.flagType === f))
      .every(f => activeNoActionAlerts.filter(na => na.flagType === f).every(na => resolvedSet.has(na.fingerprintHash || na.flagType)));

    const toZeroVisually = {
      invoice: groups.invoice,
      crm: groups.crm,
      expense: groups.expense,
    };
    const visualGroups = Object.entries(toZeroVisually).filter(([, v]) => v).map(([k]) => k);

    const toClear = {
      invoice: groups.invoice && invoiceNoActionDone,
      crm: groups.crm && crmNoActionDone,
      expense: groups.expense,
    };
    const selected = Object.entries(toClear).filter(([, v]) => v).map(([k]) => k);

    const ACTIONABLE_FLAG_TYPE_MAP = {
      invoice: ["invoiceDashboardDiscr", "retainerInvoicesCreated", "retainerInvoicesDeleted", "invoiceStaleUnsentChanges"],
      crm: ["crmPipeDashDiscr", "crmPipeAppDiscr", "crmConfDashDiscr", "crmConfAppDiscr"],
      expense: ["contractorsDashboardDiscr", "passThroughDashboardDiscr", "expenseDashboardDiscr", "expenseAdded", "expenseUnreconGaps"],
    };
    const FULL_FLAG_TYPE_MAP = {
      invoice: [...ACTIONABLE_FLAG_TYPE_MAP.invoice],
      crm: [...ACTIONABLE_FLAG_TYPE_MAP.crm, "crmCopiedConfChecked", "crmCopiedConfUnchecked", "crmCopiedConfDelete"],
      expense: [...ACTIONABLE_FLAG_TYPE_MAP.expense],
    };

    if (visualGroups.length > 0) {
      setClientsWithFlags(prev => prev.map(c => {
        if (c.clientName !== client.clientName) return c;
        const updatedFlags = { ...c.flags };
        const updatedCounts = { ...c.alertCounts };
        for (const group of visualGroups) {
          const flagList = selected.includes(group)
            ? FULL_FLAG_TYPE_MAP[group]
            : ACTIONABLE_FLAG_TYPE_MAP[group];
          for (const ft of (flagList || [])) {
            updatedFlags[ft] = false;
            updatedCounts[ft] = 0;
          }
        }
        return { ...c, flags: updatedFlags, alertCounts: updatedCounts };
      }));
    }

    return new Set(selected);
  };

  const handlePostClear = async (remainingAlerts, resolvedNoActionFlagsOverride, clientOverride) => {
    await autoClearFlags(remainingAlerts, resolvedNoActionFlagsOverride, clientOverride);
    setScreen("clientSelection");
  };

  const groupedAlerts = useMemo(() => {
    const filteredAlerts = (clientAlerts || []).filter(alert => {
      const isExpenseAlert =
        alert.type === "expense" ||
        alert.flagType === "contractorsDashboardDiscr" ||
        alert.flagType === "passThroughDashboardDiscr" ||
        alert.flagType === "expenseDashboardDiscr";
      const isMissing = String(alert.data?.flags?.[0] ?? "").trim() === "1";
      if (isExpenseAlert) {
        const txId = alert.summary?.transactionId || alert.summary?.appId || alert.data?.accounting?.[6] || alert.data?.accounting?.[11] || alert.summary?.reference || alert.summary?.id;
        // Only optimistically suppress missing expenses; active discrepancy alerts (VAT/amount/date mismatch) must never be hidden
        if (txId && isAssigned(txId, selectedClient?.clientName) && isMissing) return false;
      } else {
        const invNo = alert.summary?.invoiceNo || alert.summary?.reference || alert.summary?.id || alert.data?.accounting?.[5];
        if (invNo && isAssigned(invNo, selectedClient?.clientName)) {
          // Only optimistically suppress missing invoices; active discrepancy alerts (VAT/amount/date mismatch) must never be hidden
          if (isMissing || alert.flagType !== "invoiceDashboardDiscr") return false;
        }
      }
      const isPipeAlert = (alert.mode === "Pipeline" || alert.alertType === "crmPipeAppDiscr" || alert.alertType === "crmPipeDashDiscr" || alert.flagType === "crmPipeAppDiscr" || alert.flagType === "crmPipeDashDiscr");
      if (isPipeAlert) {
        const sd = alert.data?.sheetData || [];
        const shtLikely = sd[7];
        const shtCopied = sd[8] || sd[10];
        if (isPipelineJobSuppressed(shtLikely, shtCopied)) return false;
      }
      return true;
    });
    return groupAlertsDeterministically(
      filteredAlerts,
      (alert) => alert.flagType || alert.alertType || alert.type || "unknown",
      ACTIONABLE_ALERT_TYPE_ORDER
    );
  }, [clientAlerts, isAssigned, selectedClient]);

  const liveAlertCount = useMemo(() => {
    const isAdmin = Boolean(user?.isAdmin || user?.role === "Admin");

    return (clientsWithFlags || []).reduce((total, c) => {
      if (!isUserAuthorizedForClient(user, c.clientName)) return total;
      return (
        total +
        computeClientVisibleAlertCount(c, {
          assignedByClient,
          assignedAppIds,
          isAdmin,
          adminOnlyFlagKeys: ADMIN_ONLY_FLAG_KEYS,
        })
      );
    }, 0);
  }, [clientsWithFlags, assignedByClient, assignedAppIds, user]);

  const computeAlertCheckCount = (clientName, categoriesStr) => {
    const client = (clientsWithFlags || []).find(c => c.clientName === clientName);
    if (!client) return 0;

    const hasScopedExpenses =
      Array.isArray(client.activeContractorExpenseIds) || Array.isArray(client.activePassThroughExpenseIds);
    const validContrExp = countAssignedActiveIds(
      client.activeContractorExpenseIds || [],
      clientName,
      assignedByClient,
      assignedAppIds
    );
    const validPtExp = countAssignedActiveIds(
      client.activePassThroughExpenseIds || [],
      clientName,
      assignedByClient,
      assignedAppIds
    );
    let remLegacyExp = countAssignedActiveIds(
      client.activeExpenseIds || [],
      clientName,
      assignedByClient,
      assignedAppIds
    );
    const validAssignedInv = countAssignedActiveIds(
      client.activeInvoiceIds || [],
      clientName,
      assignedByClient,
      assignedAppIds
    );

    const categories = (categoriesStr || "").split(",").filter(Boolean);
    let total = 0;
    categories.forEach(cat => {
      (ALERT_CATEGORY_FLAGS[cat] || []).forEach(flagKey => {
        let count = client.alertCounts?.[flagKey] || 0;
        if (EXPENSE_SUPPRESSIBLE.has(flagKey)) {
          if (flagKey === "contractorsDashboardDiscr" && hasScopedExpenses) {
            count -= Math.min(count, validContrExp);
          } else if (flagKey === "passThroughDashboardDiscr" && hasScopedExpenses) {
            count -= Math.min(count, validPtExp);
          } else {
            const deduct = Math.min(count, remLegacyExp);
            count -= deduct;
            remLegacyExp -= deduct;
          }
        }
        if (flagKey === "invoiceDashboardDiscr") count = Math.max(0, count - validAssignedInv);
        total += count;
      });
    });
    return total;
  };

  const computeFlagGroups = (client, remainingAlerts) => {
    if (!client) return { invoice: false, crm: false, expense: false };
    const f = client.flags || {};

    const invoiceAlertTypes = new Set(["invoiceDashboardDiscr", "invoiceStaleUnsentChanges", "retainerInvoicesCreated", "retainerInvoicesDeleted"]);
    const crmAlertTypes = new Set(["crmPipeDashDiscr", "crmPipeAppDiscr", "crmConfDashDiscr", "crmConfAppDiscr",
      "crmCopiedConfChecked", "crmCopiedConfUnchecked", "crmCopiedConfDelete"]);
    const expenseAlertTypes = new Set(["contractorsDashboardDiscr", "passThroughDashboardDiscr", "expenseDashboardDiscr", "expenseAdded", "expenseUnreconGaps"]);

    const remaining = remainingAlerts || [];
    const hasInvoiceFlag = !!(f.invoiceDashboardDiscr || f.invoiceStaleUnsentChanges || f.retainerInvoicesCreated || f.retainerInvoicesDeleted);
    const hasCRMFlag = !!(f.crmPipeDashDiscr || f.crmPipeAppDiscr || f.crmConfDashDiscr || f.crmConfAppDiscr ||
      f.crmCopiedConfChecked || f.crmCopiedConfUnchecked || f.crmCopiedConfDelete);
    const hasExpenseFlag = !!(f.contractorsDashboardDiscr || f.passThroughDashboardDiscr || f.expenseDashboardDiscr || f.expenseAdded || f.expenseUnreconGaps);

    const remainingInvoice = remaining.some(a => invoiceAlertTypes.has(a.flagType || a.type));
    const remainingCRM = remaining.some(a => crmAlertTypes.has(a.flagType || a.type));
    const remainingExpense = remaining.some(a => expenseAlertTypes.has(a.flagType || a.type));

    return {
      invoice: hasInvoiceFlag && !remainingInvoice,
      crm: hasCRMFlag && !remainingCRM,
      expense: hasExpenseFlag && !remainingExpense,
    };
  };

  const analyzeNoActionFlag = async (na) => {
    const key = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
    if ((!selectedClient && !na.clientName) || noActionAnalysisLoading[key]) return;
    setNoActionAnalysisLoading(prev => ({ ...prev, [key]: true }));

    const clientName = selectedClient?.clientName || na.clientName;
    const clientInfo =
      (allClientsMap && clientName && allClientsMap[clientName]) ||
      (clientsWithFlags || []).find(c => c.clientName === clientName) ||
      selectedClient || {};

    const targetClientId = clientInfo.clientId || selectedClient?.clientId || na.pulseClientId || undefined;
    const targetLine = na.flagDetail || na.detail || na.alertSummary;

    const seqAtStart = selectClientSeqRef.current;
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "analyze_noaction_flag",
          flagType: na.flagType || na.alertType,
          ...(targetClientId ? { clientId: targetClientId } : {}),
          clientName,
          targetLine,
        }),
      });
      const data = await resp.json();
      if (selectClientSeqRef.current !== seqAtStart || !isMountedRef.current) return;
      setNoActionAnalysis(prev => ({ ...prev, [key]: data }));
    } catch (e) {
      if (selectClientSeqRef.current !== seqAtStart || !isMountedRef.current) return;
      setNoActionAnalysis(prev => ({ ...prev, [key]: { success: false, error: e.message } }));
    } finally {
      if (selectClientSeqRef.current === seqAtStart && isMountedRef.current) {
        setNoActionAnalysisLoading(prev => ({ ...prev, [key]: false }));
      }
    }
  };

  const ignoreAlert = async ({ alsoIgnoreInInbox = false, rememberIgnoreRule = false } = {}) => {
    const seqAtIgnoreStart = selectClientSeqRef.current;
    const alert = clientAlerts[currentClientAlertIndex];
    try {
      setIsIgnoring(true);
      setAcceptError("");

      const response = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "ignore_alert",
          alert,
          ignoreReason,
          ...(alsoIgnoreInInbox ? { alsoIgnoreInInbox: true } : {}),
          ...(rememberIgnoreRule ? { rememberIgnoreRule: true } : {}),
          ...(ignoreReviewAfterDate ? { reviewAfterDate: ignoreReviewAfterDate } : {}),
          sessionId,
        }),
      });

      const data = await response.json();
      if (!data.success) {
        const safeErr = isAdminUser ? (data.error || "Unknown error") : sanitizeSpreadsheetTerms(data.error || "Unknown error");
        setAcceptError(`Failed to ignore alert: ${safeErr}`);
        return;
      }

      console.log(`✅ Alert ignored`);
      setShowIgnoreModal(false);
      setIgnoreReason("");
      setIgnoreReviewAfterDate("");

      const hasSheetRow = Boolean(alert?.sheetName && alert?.rowNumber != null);
      const alertId = hasSheetRow
        ? `${alert.sheetName}-${alert.rowNumber}`
        : getDiscrepancyAlertIdentityKey(alert);
      const uniqueId = alert.fingerprintHash || getDiscrepancyAlertIdentityKey(alert);
      setProcessedAlerts((prev) => new Set([...prev, uniqueId]));

      if (sessionId) {
        fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "remove_alert",
            sessionId,
            alertIds: [alertId, uniqueId, alert.fingerprintHash].filter(Boolean),
          }),
        }).catch(() => { });
      }

      await animateTriageCardExit({
        kind: "ignored",
        label: "Ignored",
        toastMessage: "Alert ignored",
      });

      if (selectClientSeqRef.current !== seqAtIgnoreStart || !isMountedRef.current) return;

      const updatedAlerts = (clientAlertsRef.current || clientAlerts).filter((a) => !alertsShareIdentity(a, alert));
      setClientAlerts(updatedAlerts);
      setCurrentClientAlertIndex(0);

      let ignoredFlagType = alert.flagType || alert.alertType || alert.type || "";
      if (ignoredFlagType === "invoice") ignoredFlagType = "invoiceDashboardDiscr";
      if (ignoredFlagType === "expense" || ignoredFlagType === "expenseDashboardDiscr") {
        ignoredFlagType = alert.expenseCategoryType === "passthrough" ? "passThroughDashboardDiscr" : "contractorsDashboardDiscr";
      }
      if (ignoredFlagType === "crm") ignoredFlagType = "crmPipeAppDiscr";

      setClientsWithFlags(prev => prev.map(c => {
        if (c.clientName !== selectedClient?.clientName) return c;
        const updatedCounts = { ...c.alertCounts };
        const updatedFlags = { ...c.flags };
        if (updatedCounts[ignoredFlagType] > 0) updatedCounts[ignoredFlagType]--;
        if ((updatedCounts[ignoredFlagType] || 0) === 0) updatedFlags[ignoredFlagType] = false;
        return { ...c, alertCounts: updatedCounts, flags: updatedFlags };
      }));

      if (updatedAlerts.length === 0) {
        if (allNoActionResolved()) {
          handlePostClear([], resolvedNoActionFlags);
        } else {
          setScreen("alertSelection");
        }
      } else {
        setScreen("alertSelection");
      }
    } catch (err) {
      const safeErr = isAdminUser ? err.message : sanitizeSpreadsheetTerms(err.message);
      setAcceptError(`Error: ${safeErr}`);
    } finally {
      setIsIgnoring(false);
    }
  };

  const navigateAlertByDelta = (delta) => {
    if (!Array.isArray(clientAlerts) || clientAlerts.length <= 1) return;
    const nextIdx = Math.max(0, Math.min(clientAlerts.length - 1, currentClientAlertIndex + delta));
    if (nextIdx === currentClientAlertIndex) return;
    const target = clientAlerts[nextIdx];
    if (target) {
      selectAlert(target, nextIdx, {
        forceFresh: Boolean(target._staleForceFresh),
        alertsSnapshot: clientAlerts,
      });
    }
  };

  const proactiveReqSeqRef = useRef(0);
  const loadProactiveAlerts = async () => {
    const reqSeq = ++proactiveReqSeqRef.current;
    try {
      setProactiveLoading(true);
      const response = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_proactive_alerts" }),
      });
      const data = await response.json();
      if (proactiveReqSeqRef.current !== reqSeq || !isMountedRef.current) return;
      if (data.success) {
        const scopedProactive = scopeProactive(data.alerts || []);
        const pCounts = {};
        scopedProactive.forEach(a => {
          const cName = a.clientName || a.metadata?.endClientName || a.metadata?.clientName;
          if (cName) pCounts[cName] = (pCounts[cName] || 0) + 1;
        });
        setProactiveAlerts(scopedProactive);
        setProactiveCountsByClient(pCounts);
        writeScopedLocalCache("pulse_cached_proactive_alerts", user, scopedProactive);
      }
      setProactiveLoadedAt(Date.now());
    } catch (err) {
      if (proactiveReqSeqRef.current !== reqSeq || !isMountedRef.current) return;
      console.error("Failed to load proactive alerts:", err);
    } finally {
      if (proactiveReqSeqRef.current === reqSeq && isMountedRef.current) setProactiveLoading(false);
    }
  };

  const refreshSystemHealth = useCallback(async (bustCache = true) => {
    if (!isAdminUser) return null;
    const reqId = ++latestSystemHealthReqIdRef.current;
    try {
      setCheckingSystemHealth(true);
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "get_system_health", bustCache }),
      });
      const data = await res.json();
      if (latestSystemHealthReqIdRef.current !== reqId) return null;
      if (res.ok && data?.success && data.systemHealth && isMountedRef.current) {
        setSystemHealth(data.systemHealth);
        if (bustCache) dismissToast("system-health-recheck");
        return data.systemHealth;
      }
    } catch (err) {
      if (latestSystemHealthReqIdRef.current !== reqId) return null;
      console.warn("Failed to check system health:", err.message);
    } finally {
      if (isMountedRef.current && latestSystemHealthReqIdRef.current === reqId) setCheckingSystemHealth(false);
    }
    return null;
  }, [isAdminUser]);

  const rerunHealthChecks = useCallback(async () => {
    if (!isAdminUser || rerunningHealthChecksRef.current) return null;
    const reqId = ++latestSystemHealthReqIdRef.current;
    rerunningHealthChecksRef.current = true;
    setRerunningHealthChecks(true);
    dismissToast("system-health-recheck");
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "rerun_health_checks" }),
      });
      const data = await res.json().catch(() => ({}));
      if (latestSystemHealthReqIdRef.current !== reqId) return null;
      if (res.ok && data?.success && data.systemHealth && isMountedRef.current) {
        setSystemHealth(data.systemHealth);
        if (data.message) {
          toast.success(data.message, { id: "system-health-recheck" });
        }
        return data.systemHealth;
      }
      if (isMountedRef.current) {
        toast.error(data?.error || "Failed to re-run health checks. Please try again.", {
          id: "system-health-recheck",
        });
      }
    } catch (err) {
      if (latestSystemHealthReqIdRef.current !== reqId) return null;
      console.warn("Failed to re-run system health checks:", err?.message || err);
      if (isMountedRef.current) {
        toast.error("Failed to re-run health checks. Please try again.", {
          id: "system-health-recheck",
        });
      }
    } finally {
      rerunningHealthChecksRef.current = false;
      if (isMountedRef.current) setRerunningHealthChecks(false);
    }
    return null;
  }, [isAdminUser]);

  const clearUiClientCrashes = useCallback(async () => {
    if (!isAdminUser) return null;
    try {
      setClearingUiClientCrashes(true);
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "clear_ui_client_crashes" }),
      });
      const data = await res.json();
      if (res.ok && data?.success && data.systemHealth && isMountedRef.current) {
        setSystemHealth(data.systemHealth);
        return data.systemHealth;
      }
    } catch (err) {
      console.warn("Failed to clear browser interface errors:", err.message);
    } finally {
      if (isMountedRef.current) setClearingUiClientCrashes(false);
    }
    return null;
  }, [isAdminUser]);

  const clearApi500Errors = useCallback(async () => {
    if (!isAdminUser) return null;
    try {
      setClearingApi500Errors(true);
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "clear_api_500_errors" }),
      });
      const data = await res.json();
      if (res.ok && data?.success && data.systemHealth && isMountedRef.current) {
        setSystemHealth(data.systemHealth);
        return data.systemHealth;
      }
    } catch (err) {
      console.warn("Failed to clear API 500 alerts:", err.message);
    } finally {
      if (isMountedRef.current) setClearingApi500Errors(false);
    }
    return null;
  }, [isAdminUser]);

  useEffect(() => {
    if (!isAdminUser) return undefined;
    // Load Admin system health independently so it never blocks alert counts on initial render
    refreshSystemHealth(false);
    const timer = setInterval(() => {
      if (
        (typeof document === "undefined" || document.visibilityState === "visible") &&
        !rerunningHealthChecksRef.current
      ) {
        refreshSystemHealth(false);
      }
    }, 60000);
    return () => clearInterval(timer);
  }, [isAdminUser, refreshSystemHealth]);

  useEffect(() => {
    if (triageComplete && totalAlerts === 0 && noActionCount === 0
      && proactiveLoadedAt > 0 && proactiveAlerts.length > 0
      && activeNav !== "tasks" && activeNav !== "overview"
      && screen === "initial") {
      console.log(`📋 Proactive alerts loaded (${proactiveAlerts.length}), redirecting to clientSelection`);
      setScreen("clientSelection");
    }
  }, [proactiveAlerts, proactiveLoadedAt, triageComplete, totalAlerts, noActionCount, activeNav, screen, setScreen]);

  return {
    sessionId, setSessionId, totalAlerts, setTotalAlerts, noActionCount, setNoActionCount,
    systemHealth, setSystemHealth, checkingSystemHealth, refreshSystemHealth,
    rerunningHealthChecks, rerunHealthChecks,
    clearingApi500Errors, clearApi500Errors,
    clearingUiClientCrashes, clearUiClientCrashes,
    acknowledgedNoAction, setAcknowledgedNoAction, triageComplete, setTriageComplete, alertsCountReady,
    claudeAnalysis, setClaudeAnalysis, isAnalyzing, setIsAnalyzing, refreshStatus, setRefreshStatus,
    clientsWithFlags, setClientsWithFlags, selectedClient, setSelectedClient, clientAlerts, setClientAlerts,
    currentClientAlertIndex, setCurrentClientAlertIndex, isAccepting, setIsAccepting, acceptError, setAcceptError,
    processedAlerts, setProcessedAlerts, showIgnoreModal, setShowIgnoreModal, ignoreReason, setIgnoreReason,
    ignoreReviewAfterDate, setIgnoreReviewAfterDate,
    isIgnoring, setIsIgnoring, selectingClient, setSelectingClient, previousIgnoreReason, setPreviousIgnoreReason,
    proactiveAlerts, setProactiveAlerts, proactiveCountsByClient, setProactiveCountsByClient,
    proactiveLoading, setProactiveLoading, proactiveLoadedAt, setProactiveLoadedAt, fromCache, setFromCache,
    clientNoActionAlerts, setClientNoActionAlerts, resolvedNoActionFlags, setResolvedNoActionFlags,
    navigateAlertByDelta,
    noActionAnalysis, setNoActionAnalysis, noActionAnalysisLoading, setNoActionAnalysisLoading,
    precomputedNoActionResults, setPrecomputedNoActionResults,
    refreshTriage, startTriage, reloadFromCache, selectClient, selectAlert, acceptOption,
    allNoActionResolved, autoClearFlags, handlePostClear, groupedAlerts, liveAlertCount,
    computeAlertCheckCount, analyzeNoActionFlag, ignoreAlert, loadProactiveAlerts, checkExistingTask,
    markProactiveAlertDismissed,
    unmarkProactiveAlertDismissed,
    exitingAlerts,
    updatedPulseKeys,
    isAlertExiting,
    beginAlertExit,
    clearAlertExit,
    clearAllAlertExits,
    animateAlertExit,
    pulseUpdatedAlerts,
    triageCardExit,
    animateTriageCardExit,
    resetTriageCardExit,
    setScreen, isLoading, existingTaskBanner, setExistingTaskBanner
  };
}