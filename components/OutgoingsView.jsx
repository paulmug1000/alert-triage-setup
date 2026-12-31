import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import EditClientSelector from "./EditClientSelector";
import PortalOutgoingsView from "./portal/PortalOutgoingsView";
import PortalDirectCostsView from "./portal/PortalDirectCostsView";
import PmaJobModalHost from "./jobs/PmaJobModalHost";
import PmaClientNoteBadge from "./PmaClientNoteBadge";
import { PortalTableSkeleton } from "./Skeleton";
import { PulseNotesProvider } from "../contexts/PulseNotesContext";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useTriage } from "../contexts/TriageContext";
import { useFocusRevalidate } from "../hooks/useFocusRevalidate";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { hydratePortalKeyDataPayload, hydratePortalDirectCostsPayload } from "../utils/portalPayloadCompact";

function unwrapPortalKeyData(payload) {
  const unwrapped =
    payload &&
    typeof payload === "object" &&
    payload.data &&
    typeof payload.data === "object" &&
    !payload.outgoings &&
    !payload.salaries
      ? payload.data
      : payload;
  return hydratePortalKeyDataPayload(unwrapped);
}

function unwrapPortalDirectCosts(payload, fallbackJobs = null) {
  if (!payload || typeof payload !== "object") return null;
  const unwrapped = Array.isArray(payload.items)
    ? payload
    : payload.data && typeof payload.data === "object" && Array.isArray(payload.data.items)
      ? payload.data
      : payload;
  return hydratePortalDirectCostsPayload(unwrapped, { fallbackJobs });
}

/**
 * PMA Contractors & Pass-through Costs container.
 * Hosts the unified PortalOutgoingsView (category="contractors") and PortalDirectCostsView
 * (mode="passthrough") with KPI cards hidden and role-based permissions shared across PMA and Pulse.
 */
export default function OutgoingsView({
  screenMode = "contractors", // "contractors" | "passthrough"
  allOutgoingsClients = [],
  isAdmin: propIsAdmin,
  managedClient,
  onClearManagedClient,
  initialClient,
  onSelectClient,
  isModalOverlay = false,
  initialSubTab = "",
  initialFilter = "",
  initialNavSeq = 0,
  onFilterChange = null,
}) {
  const isPassThroughScreen = screenMode === "passthrough";
  const auth = useAuth();
  const isReadOnly = Boolean(auth?.user?.isReadOnly);
  const isAdmin =
    propIsAdmin !== undefined
      ? Boolean(propIsAdmin)
      : Boolean(!isReadOnly && (auth?.user?.isAdmin || auth?.user?.role === "Admin"));

  const {
    getCachedClientData,
    setCachedClientData,
    invalidateCachedClientData,
    getInFlightPrefetch,
    hasActiveInFlightFetch,
    safeFetchOnce,
    pauseBackgroundPreload,
    resumeBackgroundPreload,
    resolveClientCacheKey,
    getCacheEpoch,
  } = useAppGlobals();
  const { clientsWithFlags } = useTriage();

  const getClientId = useCallback(
    (c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()),
    [resolveClientCacheKey]
  );

  const resolveClient = useCallback(
    (candidate) => {
      if (!candidate) return null;
      const list = allOutgoingsClients || [];
      const flagsList = clientsWithFlags || [];
      if (typeof candidate === "string") {
        const lower = candidate.trim().toLowerCase();
        return (
          (lower
            ? list.find((c) => String(c?.clientName || "").trim().toLowerCase() === lower && c?.clientId) ||
              flagsList.find((c) => String(c?.clientName || "").trim().toLowerCase() === lower && c?.clientId) ||
              list.find((c) => String(c?.clientName || "").trim().toLowerCase() === lower)
            : null) || (lower ? { clientName: candidate.trim() } : null)
        );
      }
      if (candidate.clientId) {
        return list.find((c) => c?.clientId === candidate.clientId) || candidate;
      }
      const lower = String(candidate.clientName || "").trim().toLowerCase();
      return (
        (lower
          ? list.find((c) => String(c?.clientName || "").trim().toLowerCase() === lower && c?.clientId) ||
            flagsList.find((c) => String(c?.clientName || "").trim().toLowerCase() === lower && c?.clientId) ||
            list.find((c) => String(c?.clientName || "").trim().toLowerCase() === lower)
          : null) || candidate
      );
    },
    [allOutgoingsClients, clientsWithFlags]
  );

  const [selectedClient, setSelectedClient] = useState(() => {
    const initial = managedClient || initialClient;
    if (!initial) return null;
    if (!managedClient && typeof initialClient === "string") {
      return resolveClient(initialClient) || { clientName: initialClient.trim() };
    }
    return resolveClient(initial) || (typeof initial === "string" ? { clientName: initial } : initial);
  });

  const userClearedRef = useRef(false);
  const prevManagedRef = useRef(managedClient);
  const prevInitialRef = useRef(initialClient);
  const keyFetchSeqRef = useRef(0);
  const dcFetchSeqRef = useRef(0);
  const lastFetchedKeyRef = useRef("");
  const lastNavSeqRef = useRef(initialNavSeq);

  const [keyDataState, setKeyDataState] = useState({ cid: "", data: null });
  const [keyLoading, setKeyLoading] = useState(false);
  const [keyError, setKeyError] = useState(null);

  const [dcDataState, setDcDataState] = useState({ cid: "", data: null });
  const [dcLoading, setDcLoading] = useState(false);
  const [dcError, setDcError] = useState(null);

  const [selectedJobForDetail, setSelectedJobForDetail] = useState(null);
  const [activeFilter, setActiveFilter] = useState(() => {
    if (initialFilter) return initialFilter;
    if (isModalOverlay && isPassThroughScreen) return "unassigned";
    return "";
  });

  useEffect(() => {
    if (!(initialNavSeq > 0) || lastNavSeqRef.current === initialNavSeq) return;
    lastNavSeqRef.current = initialNavSeq;
    if (initialFilter) setActiveFilter(initialFilter);
  }, [initialFilter, initialNavSeq]);

  // Synchronize selectedClient with managedClient / initialClient / single-client auto-pick
  useEffect(() => {
    if (managedClient) {
      userClearedRef.current = false;
      const baseResolved = resolveClient(managedClient) || managedClient;
      const fallbackCid = baseResolved?.clientId || getClientId(baseResolved);
      const resolved = fallbackCid && !baseResolved?.clientId ? { ...baseResolved, clientId: fallbackCid } : baseResolved;
      if (
        prevManagedRef.current !== managedClient ||
        (resolved?.clientId && selectedClient?.clientId !== resolved.clientId)
      ) {
        prevManagedRef.current = managedClient;
        setSelectedClient(resolved);
      }
      return;
    }

    if (prevManagedRef.current && !managedClient) {
      prevManagedRef.current = null;
      lastFetchedKeyRef.current = "";
      setSelectedClient(null);
      setKeyDataState({ cid: "", data: null });
      setDcDataState({ cid: "", data: null });
      setKeyError(null);
      setDcError(null);
      return;
    }

    if (selectedClient && !selectedClient.clientId) {
      const upgraded = resolveClient(selectedClient);
      const fallbackCid = upgraded?.clientId || getClientId(upgraded || selectedClient);
      if (upgraded?.clientId) {
        setSelectedClient(upgraded);
        return;
      }
      if (fallbackCid) {
        setSelectedClient({ ...(upgraded || selectedClient), clientId: fallbackCid });
        return;
      }
    }

    if (initialClient !== prevInitialRef.current) {
      prevInitialRef.current = initialClient;
      if (initialClient) {
        userClearedRef.current = false;
        const resolved = resolveClient(initialClient);
        if (resolved) setSelectedClient(resolved);
        return;
      }
    }

    if (!selectedClient && !userClearedRef.current && initialClient) {
      const resolved = resolveClient(initialClient);
      if (resolved) {
        setSelectedClient(resolved);
        return;
      }
    }

    if (!selectedClient && !userClearedRef.current && Array.isArray(allOutgoingsClients) && allOutgoingsClients.length === 1) {
      setSelectedClient(allOutgoingsClients[0]);
    }
  }, [managedClient, initialClient, allOutgoingsClients, selectedClient, resolveClient, getClientId]);

  const activeCid = getClientId(selectedClient);

  const fetchKeyData = useCallback(
    async (client, { bypassCache = false, silent = false } = {}) => {
      const cid = getClientId(client);
      if (!cid || isPassThroughScreen) return;
      const seq = ++keyFetchSeqRef.current;
      const reqEpoch = getCacheEpoch ? getCacheEpoch(cid) : 0;

      if (!bypassCache) {
        const cachedFull = getCachedClientData?.(cid, "portal_key_data");
        const unwrappedFull = unwrapPortalKeyData(cachedFull?.data);
        if (unwrappedFull?.outgoings) {
          setKeyDataState({ cid, data: unwrappedFull });
          setKeyError(null);
          if (!cachedFull.isStale) return;
          silent = true;
        } else {
          const cachedSlice = getCachedClientData?.(cid, "portal_key_outgoings");
          const unwrappedSlice = unwrapPortalKeyData(cachedSlice?.data);
          if (unwrappedSlice?.outgoings) {
            setKeyDataState({ cid, data: unwrappedSlice });
            setKeyError(null);
            if (!cachedSlice.isStale) return;
            silent = true;
          }
        }
      }

      if (!silent) {
        setKeyLoading(true);
        setKeyError(null);
      }

      const doNetworkFetch = async () => {
        const q = new URLSearchParams({ clientId: cid, type: "outgoings" });
        if (client?.clientName) q.set("clientName", client.clientName);
        if (bypassCache) q.set("bypassCache", "true");
        const res = await fetch(`/api/portal/key-data?${q.toString()}`);
        const json = await res.json().catch(() => ({}));
        const payload = unwrapPortalKeyData(json);
        if (!res.ok || !payload || json?.success === false) {
          throw new Error(json?.error || "Failed to load contractors data.");
        }
        if ((getCacheEpoch ? getCacheEpoch(cid) : 0) === reqEpoch) {
          setCachedClientData?.(cid, "portal_key_outgoings", payload);
        }
        return payload;
      };

      const shouldPauseManual = !silent && (bypassCache || typeof safeFetchOnce !== "function");
      if (shouldPauseManual) pauseBackgroundPreload?.();
      try {
        const hasFullInFlight =
          !bypassCache && typeof hasActiveInFlightFetch === "function" && Boolean(hasActiveInFlightFetch(`portal_key_${cid}`));
        const rawRes =
          !bypassCache && typeof safeFetchOnce === "function"
            ? hasFullInFlight
              ? await safeFetchOnce(`portal_key_${cid}`, doNetworkFetch, !silent, { clientId: cid, dataType: "portal_key_data" })
              : await safeFetchOnce(`portal_key_outgoings_${cid}`, doNetworkFetch, !silent, { clientId: cid, dataType: "portal_key_outgoings" })
            : await doNetworkFetch();
        if (seq !== keyFetchSeqRef.current) return;
        const payload = unwrapPortalKeyData(
          getCachedClientData?.(cid, "portal_key_data")?.data ||
          getCachedClientData?.(cid, "portal_key_outgoings")?.data ||
          rawRes
        );
        if (!payload) {
          throw new Error("Failed to load contractors data.");
        }
        setKeyDataState({ cid, data: payload });
        setKeyError(null);
      } catch (err) {
        if (seq !== keyFetchSeqRef.current) return;
        if (!silent) {
          const msg = err?.message || "Failed to load contractors data.";
          setKeyError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
        }
      } finally {
        if (shouldPauseManual) resumeBackgroundPreload?.();
        if (seq === keyFetchSeqRef.current) {
          setKeyLoading(false);
        }
      }
    },
    [getClientId, isPassThroughScreen, getCacheEpoch, getCachedClientData, setCachedClientData, hasActiveInFlightFetch, safeFetchOnce, pauseBackgroundPreload, resumeBackgroundPreload, isAdmin]
  );

  const fetchDirectCosts = useCallback(
    async (client, { bypassCache = false, silent = false } = {}) => {
      const cid = getClientId(client);
      if (!cid) return;
      const seq = ++dcFetchSeqRef.current;
      const reqEpoch = getCacheEpoch ? getCacheEpoch(cid) : 0;

      if (!bypassCache) {
        const cached = getCachedClientData?.(cid, "portal_direct_costs");
        const unwrapped = unwrapPortalDirectCosts(cached?.data);
        if (unwrapped) {
          setDcDataState({ cid, data: unwrapped });
          setDcError(null);
          if (!cached.isStale) return;
          silent = true;
        }
      }

      if (!silent) {
        setDcLoading(true);
        setDcError(null);
      }

      const doNetworkFetch = async () => {
        const cachedKd = getCachedClientData?.(cid, "portal_key_data")?.data || getCachedClientData?.(cid, "jobs_All")?.data;
        const fallbackJobs = cachedKd?.jobs
          ? [...(cachedKd.jobs.confirmed || []), ...(cachedKd.jobs.pipeline || [])]
          : null;
        const omitMap = Boolean(fallbackJobs && fallbackJobs.length > 0);
        const q = new URLSearchParams({ clientId: cid });
        if (client?.clientName) q.set("clientName", client.clientName);
        if (omitMap) q.set("omitJobsMap", "1");
        if (bypassCache) q.set("bypassCache", "true");
        const res = await fetch(`/api/portal/direct-costs?${q.toString()}`);
        const json = await res.json().catch(() => ({}));
        const payload = unwrapPortalDirectCosts(json, fallbackJobs);
        if (!res.ok || !payload || json?.success === false) {
          throw new Error(json?.error || "Failed to load direct costs data.");
        }
        if ((getCacheEpoch ? getCacheEpoch(cid) : 0) === reqEpoch) {
          setCachedClientData?.(cid, "portal_direct_costs", payload);
        }
        return payload;
      };

      const shouldPauseManual = !silent && (bypassCache || typeof safeFetchOnce !== "function");
      if (shouldPauseManual) pauseBackgroundPreload?.();
      try {
        const rawRes =
          !bypassCache && typeof safeFetchOnce === "function"
            ? await safeFetchOnce(`portal_direct_costs_${cid}`, doNetworkFetch, !silent, { clientId: cid, dataType: "portal_direct_costs" })
            : await doNetworkFetch();
        if (seq !== dcFetchSeqRef.current) return;
        const payload = unwrapPortalDirectCosts(getCachedClientData?.(cid, "portal_direct_costs")?.data || rawRes);
        if (!payload) {
          throw new Error("Failed to load direct costs data.");
        }
        setDcDataState({ cid, data: payload });
        setDcError(null);
      } catch (err) {
        if (seq !== dcFetchSeqRef.current) return;
        if (!silent) {
          const msg = err?.message || "Failed to load direct costs data.";
          setDcError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
        }
      } finally {
        if (shouldPauseManual) resumeBackgroundPreload?.();
        if (seq === dcFetchSeqRef.current) {
          setDcLoading(false);
        }
      }
    },
    [getClientId, getCacheEpoch, getCachedClientData, setCachedClientData, safeFetchOnce, pauseBackgroundPreload, resumeBackgroundPreload, isAdmin]
  );

  useEffect(() => {
    if (!activeCid) return;
    const fetchKey = `${activeCid}:${screenMode}:${isModalOverlay ? "modal" : "page"}`;
    if (lastFetchedKeyRef.current === fetchKey) return;
    lastFetchedKeyRef.current = fetchKey;

    if (!isPassThroughScreen) {
      fetchKeyData(selectedClient, { bypassCache: false, silent: false });
    }
    fetchDirectCosts(selectedClient, { bypassCache: Boolean(isModalOverlay), silent: false });
  }, [activeCid, selectedClient, screenMode, isPassThroughScreen, isModalOverlay, fetchKeyData, fetchDirectCosts]);

  useFocusRevalidate({
    enabled: Boolean(activeCid && selectedClient),
    client: selectedClient,
    resetKey: activeCid || "",
    canRevalidate: () => !keyLoading && !dcLoading,
    onRevalidate: () => {
      if (!activeCid || !selectedClient) return;
      if (!isPassThroughScreen) {
        fetchKeyData(selectedClient, { bypassCache: false, silent: true });
      }
      fetchDirectCosts(selectedClient, { bypassCache: false, silent: true });
    },
  });

  const handleSelectClient = (c) => {
    if (!c) {
      userClearedRef.current = true;
      lastFetchedKeyRef.current = "";
      if (managedClient && onClearManagedClient) {
        onClearManagedClient();
      } else {
        setSelectedClient(null);
        setKeyDataState({ cid: "", data: null });
        setDcDataState({ cid: "", data: null });
        setKeyError(null);
        setDcError(null);
        onSelectClient?.(null);
      }
      return;
    }
    userClearedRef.current = false;
    lastFetchedKeyRef.current = "";
    const resolved = resolveClient(c) || c;
    setSelectedClient(resolved);
    setKeyError(null);
    setDcError(null);
    onSelectClient?.(resolved);
  };

  // Synchronous cache read supports SSR (and pre-seeded cache tests) cleanly before useEffect runs
  const syncCachedKey = activeCid ? unwrapPortalKeyData(getCachedClientData?.(activeCid, "portal_key_data")?.data) : null;
  const syncCachedDc = activeCid ? unwrapPortalDirectCosts(getCachedClientData?.(activeCid, "portal_direct_costs")?.data) : null;
  const effectiveKeyData = (keyDataState.cid === activeCid ? keyDataState.data : null) || syncCachedKey || null;
  const effectiveDcData = (dcDataState.cid === activeCid ? dcDataState.data : null) || syncCachedDc || null;

  const isPassThroughClient = useMemo(() => {
    if (effectiveDcData && typeof effectiveDcData.isPassThroughMode === "boolean") {
      return effectiveDcData.isPassThroughMode;
    }
    return String(selectedClient?.directCostsMode || effectiveKeyData?.outgoings?.directCostsMode || "")
      .toLowerCase()
      .includes("pass");
  }, [effectiveDcData, selectedClient?.directCostsMode, effectiveKeyData]);

  const mappedInitialSubMode = useMemo(() => {
    if (initialSubTab === "directCosts" || initialSubTab === "jobs") return "jobs";
    if (initialSubTab === "contractors" || initialSubTab === "monthly") return "monthly";
    return "";
  }, [initialSubTab]);

  const noClient = !selectedClient || (!selectedClient.clientId && !selectedClient.clientName);

  const handleOpenJobModal = useCallback(
    (_jobQuery, attJob) => {
      if (!attJob || !selectedClient) return;
      const rawCode = String(attJob.projectCode || "").trim();
      const cleanCode = ["-", "n/a", "none"].includes(rawCode.toLowerCase()) ? "" : rawCode;
      setSelectedJobForDetail({
        client: attJob.client,
        endClientName: attJob.client,
        jobName: attJob.jobName || attJob.displayJobName,
        projectCode: cleanCode,
        jobUuid: attJob.jobUuid || null,
        rowNum: attJob.rowNumber || null,
        tabName: attJob.type === "Pipeline" ? "Pipeline" : "Confirmed",
        clientId: selectedClient.clientId,
        clientName: selectedClient.clientName,
        crmTool: selectedClient.crmTool,
        crmDrives: selectedClient.crmDrives,
      });
    },
    [selectedClient]
  );

  const handleRefreshDirectCosts = useCallback(() => {
    if (!selectedClient) return;
    if (activeCid) {
      invalidateCachedClientData?.(activeCid, ["portal_key_data", "portal_direct_costs"]);
    }
    fetchDirectCosts(selectedClient, { bypassCache: true, silent: false });
  }, [selectedClient, activeCid, invalidateCachedClientData, fetchDirectCosts]);

  const handleRefreshKeyData = useCallback(() => {
    if (!selectedClient) return;
    if (activeCid) {
      invalidateCachedClientData?.(activeCid, "portal_key_data");
    }
    fetchKeyData(selectedClient, { bypassCache: true, silent: false });
  }, [selectedClient, activeCid, invalidateCachedClientData, fetchKeyData]);

  const [headerActionsEl, setHeaderActionsEl] = useState(null);

  const selectorClients = useMemo(() => {
    const list = Array.isArray(allOutgoingsClients) ? allOutgoingsClients : [];
    const hasModeMeta = list.some(
      (c) => c?.wave10DirectCostsActive || c?.isDualDirectCostsV2 || c?.directCostsMode || c?.revenueOrIncomeMode
    );
    if (!hasModeMeta) return list;
    return list.filter((c) => {
      if (c?.wave10DirectCostsActive || c?.isDualDirectCostsV2) {
        return Boolean(isPassThroughScreen ? c.useDirectPassthroughCosts : c.useDirectContractorCosts);
      }
      return isPassThroughScreen
        ? c?.directCostsMode === "Pass-through" || c?.revenueOrIncomeMode === "Income"
        : c?.directCostsMode !== "Pass-through";
    });
  }, [allOutgoingsClients, isPassThroughScreen]);

  const pageTitle = isPassThroughScreen ? "Pass-through costs" : "Contractors";
  const resolvedRenderClientId =
    activeCid || selectedClient?.clientId || effectiveDcData?.clientId || effectiveKeyData?.clientId || "";

  return (
    <>
      {selectedJobForDetail && (
        <PmaJobModalHost
          isOpen={!!selectedJobForDetail}
          target={selectedJobForDetail}
          isAdmin={isAdmin}
          onClose={(saved) => {
            setSelectedJobForDetail(null);
            if (saved && activeCid && selectedClient) {
              invalidateCachedClientData?.(activeCid);
              if (!isPassThroughScreen) {
                fetchKeyData(selectedClient, { bypassCache: true, silent: true });
              }
              fetchDirectCosts(selectedClient, { bypassCache: true, silent: true });
            }
          }}
          onJobSaved={(info) => {
            if (!info?.autoClosed && activeCid && selectedClient) {
              invalidateCachedClientData?.(activeCid);
              if (!isPassThroughScreen) {
                fetchKeyData(selectedClient, { bypassCache: true, silent: true });
              }
              fetchDirectCosts(selectedClient, { bypassCache: true, silent: true });
            }
          }}
        />
      )}

      <div
        className={!isModalOverlay ? "pma-page-container" : undefined}
        style={{
          width: "100%",
          maxWidth: "100%",
          margin: "0 auto",
          padding: isModalOverlay ? "16px 24px 32px" : "20px 32px 110px",
          boxSizing: "border-box",
        }}
      >
        {!isModalOverlay && (
          <div
            className="pma-host-header-card"
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "16px",
              marginBottom: "16px",
              background: "#ffffff",
              padding: "16px 20px",
              borderRadius: "8px",
              boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
              border: "1px solid #e2e8f0",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
              {selectedClient && !managedClient && (allOutgoingsClients || []).length > 1 && (
                <button
                  type="button"
                  onClick={() => handleSelectClient(null)}
                  style={{
                    background: "#ffffff",
                    border: "1px solid #cbd5e1",
                    borderRadius: "6px",
                    cursor: "pointer",
                    padding: "6px 12px",
                    fontSize: "var(--pma-text-lg, 16px)",
                    color: "#475569",
                    lineHeight: 1,
                    boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
                  }}
                  title="Back to client list"
                >
                  ←
                </button>
              )}
              <div>
                <h1 style={{ margin: 0, fontSize: "var(--pma-text-title, 20px)", fontWeight: 700, color: "#1e293b", display: "flex", alignItems: "center", gap: "8px" }}>
                  <span>{pageTitle}</span>
                  {selectedClient && <PmaClientNoteBadge clientName={selectedClient.clientName} entityType="outgoings" user={auth?.user} />}
                </h1>
                {selectedClient && (
                  <div style={{ margin: "3px 0 0", fontSize: "var(--pma-text-md, 14px)", fontWeight: 600, color: "#0047AB" }}>
                    {selectedClient.clientName}
                  </div>
                )}
              </div>
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "10px",
                flexWrap: "wrap",
                marginLeft: "auto",
              }}
            >
              <div
                ref={setHeaderActionsEl}
                data-pma-header-actions="true"
                style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}
              />
            </div>
          </div>
        )}

        {noClient && (
          <EditClientSelector
            clients={selectorClients}
            onSelectClient={handleSelectClient}
            loading={(allOutgoingsClients || []).length === 0}
            title={
              isPassThroughScreen
                ? "Select a client to view and manage pass-through costs:"
                : "Select a client to view and manage contractors:"
            }
            renderExtra={(c) => {
              const hasFlag = clientsWithFlags?.some(
                (f) => f.clientName === c.clientName && f.flags?.expenseDashboardDiscr
              );
              if (!hasFlag) return null;
              return (
                <span style={{ fontSize: "var(--pma-text-xs, 11px)", background: "#f59e0b", color: "#fff", borderRadius: "10px", padding: "1px 7px", fontWeight: 600 }}>
                  {isPassThroughScreen ? "Costs to assign" : "Bills to assign"}
                </span>
              );
            }}
          />
        )}

        {!noClient && (
          resolvedRenderClientId || selectedClient?.clientName ? (
            <PulseNotesProvider
              key={`notes-${resolvedRenderClientId || selectedClient.clientName}`}
              clientName={selectedClient.clientName || ""}
              clientId={resolvedRenderClientId}
              user={auth?.user}
              isReadOnly={isReadOnly}
              deferInitialLoad={Boolean((!isPassThroughScreen && keyLoading && !effectiveKeyData) || (dcLoading && !effectiveDcData))}
              onNavigateToView={null}
            >
              {isPassThroughScreen ? (
                <PortalDirectCostsView
                  key={`pma-pt-${resolvedRenderClientId || selectedClient.clientName}`}
                  mode="passthrough"
                  embedded={true}
                  hideTitleBar={true}
                  showKpis={false}
                  syncUrl={false}
                  useViewportTop={true}
                  isModalOverlay={Boolean(isModalOverlay)}
                  initialFilter={activeFilter}
                  initialFilterSeq={initialNavSeq}
                  onFilterChange={(nextFilter) => {
                    const clean = nextFilter && nextFilter !== "all" ? nextFilter : "";
                    setActiveFilter(clean);
                    onFilterChange?.(clean);
                  }}
                  clientName={selectedClient.clientName || "Client"}
                  clientId={resolvedRenderClientId}
                  data={effectiveDcData}
                  isLoading={dcLoading}
                  error={dcError}
                  onRefresh={handleRefreshDirectCosts}
                  onRefreshKeyData={() => fetchDirectCosts(selectedClient, { bypassCache: true, silent: true })}
                  onNavigateToJob={handleOpenJobModal}
                  viewInJobsLabel="Open job →"
                  isReadOnly={isReadOnly}
                  isAdmin={isAdmin}
                  user={auth?.user}
                  pmaHeaderActionsEl={isModalOverlay ? null : headerActionsEl}
                />
              ) : (
                <PortalOutgoingsView
                  key={`pma-contr-${resolvedRenderClientId || selectedClient.clientName}`}
                  category="contractors"
                  surface="pma"
                  showKpis={false}
                  showQuickSumBar={false}
                  isModalOverlay={Boolean(isModalOverlay)}
                  initialSubMode={mappedInitialSubMode}
                  initialSubModeSeq={initialNavSeq}
                  isPassThroughMode={isPassThroughClient}
                  clientName={selectedClient.clientName || "Client"}
                  clientId={resolvedRenderClientId}
                  data={effectiveKeyData}
                  isLoading={keyLoading}
                  error={keyError}
                  onRefresh={handleRefreshKeyData}
                  directCostsData={effectiveDcData}
                  loadingDirectCosts={dcLoading}
                  directCostsError={dcError}
                  onRefreshDirectCosts={handleRefreshDirectCosts}
                  onNavigateToJob={handleOpenJobModal}
                  isReadOnly={isReadOnly}
                  isAdmin={isAdmin}
                  user={auth?.user}
                  pmaHeaderActionsEl={isModalOverlay ? null : headerActionsEl}
                />
              )}
            </PulseNotesProvider>
          ) : (
            <PortalTableSkeleton title={pageTitle} columns={8} embedded />
          )
        )}
      </div>
    </>
  );
}
