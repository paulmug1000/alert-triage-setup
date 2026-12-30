import React, { useState, useEffect, useCallback, useRef } from "react";
import EditClientSelector from "./EditClientSelector";
import PortalNBToFindView from "./portal/PortalNBToFindView";
import { PmaNBToFindSkeleton } from "./Skeleton";
import { PulseNotesProvider } from "../contexts/PulseNotesContext";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useFocusRevalidate } from "../hooks/useFocusRevalidate";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { hydratePortalKeyDataPayload } from "../utils/portalPayloadCompact";

function unwrapPortalKeyData(payload) {
  const unwrapped =
    payload &&
    typeof payload === "object" &&
    payload.data &&
    typeof payload.data === "object" &&
    !payload.nbtofind &&
    !payload.outgoings &&
    !payload.salaries
      ? payload.data
      : payload;
  return hydratePortalKeyDataPayload(unwrapped);
}

/**
 * PMA New business to find container.
 * Hosts the unified PortalNBToFindView with KPI cards hidden
 * and pure role-based permissions shared across PMA and Pulse.
 */
export default function NBToFindView({
  allOutgoingsClients = [],
  managedClient,
  onClearManagedClient,
  initialClient,
  onSelectClient,
}) {
  const { user } = useAuth();
  const isReadOnly = Boolean(user?.isReadOnly);
  const isSysAdmin = Boolean(!isReadOnly && (user?.isAdmin || user?.role === "Admin"));
  const {
    getCachedClientData,
    setCachedClientData,
    invalidateCachedClientData,
    resolveClientCacheKey,
    getCacheEpoch,
    getInFlightPrefetch,
    safeFetchOnce,
    pauseBackgroundPreload,
    resumeBackgroundPreload,
  } = useAppGlobals();

  const getClientId = useCallback(
    (c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()),
    [resolveClientCacheKey]
  );

  const resolveNbClient = useCallback(
    (candidate) => {
      if (!candidate) return null;
      const list = allOutgoingsClients || [];
      if (typeof candidate === "string") {
        const lower = candidate.trim().toLowerCase();
        return lower ? list.find((c) => String(c?.clientName || "").trim().toLowerCase() === lower) || null : null;
      }
      if (candidate.clientId) {
        return list.find((c) => c?.clientId === candidate.clientId) || candidate;
      }
      const lower = String(candidate.clientName || "").trim().toLowerCase();
      return lower ? list.find((c) => String(c?.clientName || "").trim().toLowerCase() === lower) || candidate : null;
    },
    [allOutgoingsClients]
  );

  const [selectedClient, setSelectedClient] = useState(() => {
    if (managedClient) return resolveNbClient(managedClient) || managedClient;
    if (initialClient) return resolveNbClient(initialClient);
    if (Array.isArray(allOutgoingsClients) && allOutgoingsClients.length === 1) return allOutgoingsClients[0];
    return null;
  });
  const prevInitialClientRef = useRef(initialClient);
  const userClearedClientRef = useRef(false);

  const [keyData, setKeyData] = useState(() => {
    const target = managedClient || (typeof initialClient === "object" ? initialClient : null);
    const cid = resolveClientCacheKey ? resolveClientCacheKey(target) : String(target?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, "portal_key_data");
      const unwrapped = unwrapPortalKeyData(cached?.data);
      if (unwrapped?.nbtofind) return unwrapped;
    }
    return null;
  });

  const [nbData, setNbData] = useState(() => {
    const target = managedClient || (typeof initialClient === "object" ? initialClient : null);
    const cid = resolveClientCacheKey ? resolveClientCacheKey(target) : String(target?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, "nbtofind");
      if (cached?.data?.sections?.confirmedAndPipeline) return cached.data;
    }
    return null;
  });

  const [loading, setLoading] = useState(() => Boolean((managedClient || initialClient) && !nbData));
  const [error, setError] = useState(null);

  const fetchReqSeqRef = useRef(0);
  const activeClientIdRef = useRef("");
  activeClientIdRef.current = getClientId(selectedClient);

  useEffect(() => {
    if (managedClient) {
      userClearedClientRef.current = false;
      setSelectedClient(resolveNbClient(managedClient) || managedClient);
      return;
    }
    if (selectedClient && !selectedClient.clientId) {
      const upgraded = resolveNbClient(selectedClient);
      if (upgraded?.clientId) {
        setSelectedClient(upgraded);
        return;
      }
    }
    if (initialClient !== prevInitialClientRef.current) {
      prevInitialClientRef.current = initialClient;
      if (initialClient) {
        userClearedClientRef.current = false;
        const resolved = resolveNbClient(initialClient);
        if (resolved) setSelectedClient(resolved);
        return;
      }
    }
    if (!selectedClient && !userClearedClientRef.current && initialClient) {
      const resolved = resolveNbClient(initialClient);
      if (resolved) {
        setSelectedClient(resolved);
        return;
      }
    }
    if (!selectedClient && !userClearedClientRef.current && Array.isArray(allOutgoingsClients) && allOutgoingsClients.length === 1) {
      setSelectedClient(allOutgoingsClients[0]);
    }
  }, [managedClient, initialClient, allOutgoingsClients, selectedClient, resolveNbClient]);

  const fetchNBData = useCallback(
    async (client, silent = false, bypass = false) => {
      if (!client) return;
      const cid = getClientId(client);
      if (!cid) return;

      const cachedKey = !bypass ? getCachedClientData(cid, "portal_key_data") : null;
      const cachedKeyPayload = unwrapPortalKeyData(cachedKey?.data);
      const cachedNb = !bypass ? getCachedClientData(cid, "nbtofind") : null;
      if (
        cachedKeyPayload?.nbtofind &&
        !cachedKey?.isStale &&
        cachedNb?.data?.sections?.confirmedAndPipeline &&
        !cachedNb?.isStale
      ) {
        if (activeClientIdRef.current === cid) {
          setKeyData(cachedKeyPayload);
          setNbData(cachedNb.data);
          setLoading(false);
          setError(null);
        }
        return;
      }

      if (!silent) setLoading(true);
      setError(null);
      const reqSeq = ++fetchReqSeqRef.current;
      const fetchEpoch = typeof getCacheEpoch === "function" ? getCacheEpoch() : null;

      const shouldPauseManual = !silent;
      if (shouldPauseManual) pauseBackgroundPreload?.();
      try {
        const inFlightKd =
          !bypass && typeof getInFlightPrefetch === "function" ? getInFlightPrefetch(`portal_key_${cid}`) : null;
        if (inFlightKd) {
          await inFlightKd.catch(() => null);
        }
        const postPrefetchKey = !bypass ? unwrapPortalKeyData(getCachedClientData(cid, "portal_key_data")?.data) : null;

        const inFlightNb =
          !bypass && typeof getInFlightPrefetch === "function" ? getInFlightPrefetch(`nbtofind_${cid}`) : null;
        if (inFlightNb) {
          await inFlightNb.catch(() => null);
        }
        const postPrefetchNb = !bypass ? getCachedClientData(cid, "nbtofind")?.data : null;

        const params = new URLSearchParams();
        params.set("clientId", cid);
        if (client.clientName) params.set("clientName", client.clientName);
        if (bypass && !isReadOnly) params.set("bypassCache", "true");
        const qStr = params.toString();

        const sliceParams = new URLSearchParams(params);
        sliceParams.set("type", "nbtofind");
        const sliceQStr = sliceParams.toString();

        const cachedSliceNb = !bypass ? unwrapPortalKeyData(getCachedClientData(cid, "portal_key_nbtofind")?.data) : null;
        const fetchKd = () => fetch(`/api/portal/key-data?${sliceQStr}`).then(async (r) => ({ ok: r.ok, json: await r.json().catch(() => ({})) }));
        const [kdWrap, nbRes] = await Promise.all([
          postPrefetchKey?.nbtofind
            ? Promise.resolve({ ok: true, json: { success: true, data: postPrefetchKey } })
            : cachedSliceNb?.nbtofind
              ? Promise.resolve({ ok: true, json: { success: true, data: cachedSliceNb } })
              : !bypass && typeof safeFetchOnce === "function"
                ? safeFetchOnce(`portal_key_nbtofind_${cid}`, fetchKd, !silent, { clientId: cid, dataType: "portal_key_nbtofind" })
                : fetchKd(),
          postPrefetchNb?.sections?.confirmedAndPipeline
            ? Promise.resolve(null)
            : fetch(`/api/portal/nbtofind?${qStr}`),
        ]);
        const kdJson = kdWrap?.json || kdWrap;
        const nbJson = nbRes ? await nbRes.json().catch(() => ({})) : postPrefetchNb;
        const kdPayload = unwrapPortalKeyData(
          getCachedClientData(cid, "portal_key_data")?.data ||
          getCachedClientData(cid, "portal_key_nbtofind")?.data ||
          kdJson
        );
        if (kdWrap?.ok === false || kdJson?.success === false) {
          throw new Error(kdJson?.error || "Failed to fetch new business key data.");
        }
        if ((nbRes && !nbRes.ok) || nbJson?.success === false) {
          throw new Error(nbJson?.error || "Failed to fetch new business to find data.");
        }
        if (kdPayload?.nbtofind) {
          setCachedClientData(cid, "portal_key_nbtofind", kdPayload, fetchEpoch);
        }
        setCachedClientData(cid, "nbtofind", nbJson, fetchEpoch);
        if (activeClientIdRef.current === cid && reqSeq === fetchReqSeqRef.current) {
          if (kdPayload) setKeyData(kdPayload);
          setNbData(nbJson);
        }
      } catch (err) {
        console.error("PMA NB to find fetch error:", err);
        if (activeClientIdRef.current === cid && reqSeq === fetchReqSeqRef.current) {
          const msg = err?.message || "Failed to fetch new business to find data.";
          setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
        }
      } finally {
        if (shouldPauseManual) resumeBackgroundPreload?.();
        if (activeClientIdRef.current === cid && reqSeq === fetchReqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [getClientId, getCachedClientData, setCachedClientData, getCacheEpoch, getInFlightPrefetch, safeFetchOnce, pauseBackgroundPreload, resumeBackgroundPreload, isReadOnly, isSysAdmin]
  );

  useEffect(() => {
    const cid = getClientId(selectedClient);
    if (!selectedClient) {
      setKeyData(null);
      setNbData(null);
      setError(null);
      return;
    }
    if (!cid) return;
    const cachedKdFull = getCachedClientData(cid, "portal_key_data");
    const cachedKdFullPayload = unwrapPortalKeyData(cachedKdFull?.data);
    const cachedKdSlice = !cachedKdFullPayload?.nbtofind ? getCachedClientData(cid, "portal_key_nbtofind") : null;
    const cachedKd = cachedKdFullPayload?.nbtofind ? cachedKdFull : cachedKdSlice;
    const cachedKdPayload = cachedKdFullPayload?.nbtofind ? cachedKdFullPayload : unwrapPortalKeyData(cachedKdSlice?.data);
    const cachedNb = getCachedClientData(cid, "nbtofind");
    const hasNb = Boolean(cachedNb?.data?.sections?.confirmedAndPipeline);
    if (cachedKdPayload?.nbtofind) setKeyData(cachedKdPayload);
    if (hasNb) setNbData(cachedNb.data);
    if (cachedKdPayload?.nbtofind && hasNb) {
      setLoading(false);
      setError(null);
      if (cachedKd?.isStale || cachedNb?.isStale) fetchNBData(selectedClient, true, false);
    } else {
      if (!cachedKdPayload?.nbtofind) setKeyData(null);
      if (!hasNb) setNbData(null);
      fetchNBData(selectedClient, false, false);
    }
  }, [selectedClient, getClientId, getCachedClientData, fetchNBData]);

  useFocusRevalidate({
    enabled: Boolean(selectedClient),
    client: selectedClient,
    resetKey: getClientId(selectedClient) || "",
    canRevalidate: () => !loading,
    onRevalidate: () => {
      if (selectedClient) {
        fetchNBData(selectedClient, true, false);
      }
    },
  });

  const handleRefresh = useCallback(() => {
    if (!selectedClient) return;
    const cid = getClientId(selectedClient);
    if (cid) {
      invalidateCachedClientData?.(cid, [
        "portal_key_data",
        "portal_key_nbtofind",
        "nbtofind",
        "budget",
        "views",
        "dashboard",
        "performance",
        "cash",
        "jobs",
      ]);
    }
    return fetchNBData(selectedClient, false, true);
  }, [selectedClient, getClientId, invalidateCachedClientData, fetchNBData]);

  const handleSelectClient = (c) => {
    if (!c) {
      userClearedClientRef.current = true;
      setSelectedClient(null);
      setKeyData(null);
      setNbData(null);
      setError(null);
      if (managedClient && onClearManagedClient) {
        onClearManagedClient();
      } else {
        onSelectClient?.(null);
      }
      return;
    }
    userClearedClientRef.current = false;
    const resolved = resolveNbClient(c) || c;
    setSelectedClient(resolved);
    onSelectClient?.(resolved);
  };

  const activeClientId = getClientId(selectedClient);
  const [headerActionsEl, setHeaderActionsEl] = useState(null);

  return (
    <div className="pma-nbtofind-page-container" style={{ maxWidth: "1400px", margin: "0 auto", padding: "20px 16px 110px" }}>
      <div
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
              <span>New business to find</span>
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

      {!selectedClient && (
        <EditClientSelector
          clients={allOutgoingsClients || []}
          onSelectClient={handleSelectClient}
          loading={(allOutgoingsClients || []).length === 0}
          title="Select a client to view and manage new business to find:"
        />
      )}

      {selectedClient && (!nbData && !keyData && loading ? (
        <PmaNBToFindSkeleton />
      ) : (
        <PulseNotesProvider
          clientId={activeClientId}
          clientName={selectedClient.clientName || ""}
          user={user}
          isReadOnly={isReadOnly}
          deferInitialLoad={Boolean(loading && !nbData && !keyData)}
          onNavigateToView={null}
        >
          <PortalNBToFindView
            key={`${activeClientId || selectedClient.clientName}_nbtofind`}
            clientName={selectedClient.clientName || "Client"}
            clientId={activeClientId}
            data={keyData}
            detailData={nbData}
            detailLoading={loading && !nbData}
            onRefreshDetail={handleRefresh}
            currencySymbol={nbData?.currencySymbol || keyData?.currencySymbol || selectedClient?.currencySymbol || "£"}
            thousandsSeparator={nbData?.thousandsSeparator || keyData?.thousandsSeparator}
            isLoading={loading}
            error={error}
            onRefresh={handleRefresh}
            isReadOnly={isReadOnly}
            user={user}
            isAdmin={isSysAdmin}
            showKpis={false}
            showQuickSumBar={false}
            syncUrl={false}
            surface="pma"
            pmaHeaderActionsEl={headerActionsEl}
          />
        </PulseNotesProvider>
      ))}
    </div>
  );
}
