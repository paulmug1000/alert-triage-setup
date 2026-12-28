import React, { useState, useEffect, useCallback, useRef } from "react";
import EditClientSelector from "./EditClientSelector";
import PortalSalariesView from "./portal/PortalSalariesView";
import { PmaSalariesSkeleton } from "./Skeleton";
import { PulseNotesProvider } from "../contexts/PulseNotesContext";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useFocusRevalidate } from "../hooks/useFocusRevalidate";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { hydratePortalKeyDataPayload } from "../utils/portalPayloadCompact";

export const parseSheetDate = (dStr) => {
  if (!dStr) return null;
  if (dStr instanceof Date) return isNaN(dStr.getTime()) ? null : dStr;
  const s = String(dStr).trim();
  const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

  if (/^\d{5}$/.test(s)) {
    const serial = parseInt(s, 10);
    return new Date((serial - 25569) * 86400 * 1000);
  }

  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (isoMatch) {
    const yr = parseInt(isoMatch[1], 10);
    const mIdx = parseInt(isoMatch[2], 10) - 1;
    const day = parseInt(isoMatch[3], 10);
    return new Date(yr, mIdx, day);
  }

  const m = s.match(/^(\d{1,2})[-/\s]([A-Za-z]+)[-/\s](\d{2,4})$/);
  if (m) {
    const mIdx = months[m[2].toLowerCase().slice(0, 3)];
    if (mIdx !== undefined) {
      let yr = parseInt(m[3], 10);
      if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
      return new Date(yr, mIdx, parseInt(m[1], 10));
    }
  }

  const myMatch = s.match(/^([A-Za-z]+)[-/\s](\d{2,4})$/);
  if (myMatch) {
    const mIdx = months[myMatch[1].toLowerCase().slice(0, 3)];
    if (mIdx !== undefined) {
      let yr = parseInt(myMatch[2], 10);
      if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
      return new Date(yr, mIdx, 1);
    }
  }

  const slashMatch = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (slashMatch) {
    let yr = parseInt(slashMatch[3], 10);
    if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
    return new Date(yr, parseInt(slashMatch[2], 10) - 1, parseInt(slashMatch[1], 10));
  }

  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
};

function unwrapPortalKeyData(payload) {
  const unwrapped =
    payload &&
    typeof payload === "object" &&
    payload.data &&
    typeof payload.data === "object" &&
    !payload.salaries &&
    !payload.outgoings
      ? payload.data
      : payload;
  return hydratePortalKeyDataPayload(unwrapped);
}

/**
 * PMA Salaries & Dividends container.
 * Hosts the unified PortalSalariesView (Monthly costs + Team roster + Dividends)
 * with KPI cards hidden and pure role-based permissions shared across PMA and Pulse.
 */
export default function SalariesView({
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

  const resolveSalaryClient = useCallback(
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
    if (managedClient) return resolveSalaryClient(managedClient) || managedClient;
    if (initialClient) return resolveSalaryClient(initialClient);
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
      if (unwrapped?.salaries) return unwrapped;
    }
    return null;
  });
  const [salariesData, setSalariesData] = useState(() => {
    const target = managedClient || (typeof initialClient === "object" ? initialClient : null);
    const cid = resolveClientCacheKey ? resolveClientCacheKey(target) : String(target?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, "salaries");
      if (cached?.data?.months) return cached.data;
    }
    return null;
  });
  const [loading, setLoading] = useState(() => Boolean((managedClient || initialClient) && !keyData));
  const [error, setError] = useState(null);

  const fetchSalariesSeqRef = useRef(0);
  const activeClientIdRef = useRef("");
  activeClientIdRef.current = getClientId(selectedClient);

  useEffect(() => {
    if (managedClient) {
      userClearedClientRef.current = false;
      setSelectedClient(resolveSalaryClient(managedClient) || managedClient);
      return;
    }
    if (selectedClient && !selectedClient.clientId) {
      const upgraded = resolveSalaryClient(selectedClient);
      if (upgraded?.clientId) {
        setSelectedClient(upgraded);
        return;
      }
    }
    if (initialClient !== prevInitialClientRef.current) {
      prevInitialClientRef.current = initialClient;
      if (initialClient) {
        userClearedClientRef.current = false;
        const resolved = resolveSalaryClient(initialClient);
        if (resolved) setSelectedClient(resolved);
        return;
      }
    }
    if (!selectedClient && !userClearedClientRef.current && initialClient) {
      const resolved = resolveSalaryClient(initialClient);
      if (resolved) {
        setSelectedClient(resolved);
        return;
      }
    }
    if (!selectedClient && !userClearedClientRef.current && Array.isArray(allOutgoingsClients) && allOutgoingsClients.length === 1) {
      setSelectedClient(allOutgoingsClients[0]);
    }
  }, [managedClient, initialClient, allOutgoingsClients, selectedClient, resolveSalaryClient]);

  const fetchSalaries = useCallback(
    async (client, silent = false, bypass = false) => {
      if (!client) return;
      const cid = getClientId(client);
      if (!cid) return;

      const cachedKey = !bypass ? getCachedClientData(cid, "portal_key_data") : null;
      const cachedKeyPayload = unwrapPortalKeyData(cachedKey?.data);
      const cachedSal = !bypass ? getCachedClientData(cid, "salaries") : null;
      if (
        cachedKeyPayload?.salaries &&
        !cachedKey?.isStale &&
        cachedSal?.data?.months &&
        !cachedSal?.isStale
      ) {
        if (activeClientIdRef.current === cid) {
          setKeyData(cachedKeyPayload);
          setSalariesData(cachedSal.data);
          setLoading(false);
          setError(null);
        }
        return;
      }

      if (!silent) setLoading(true);
      setError(null);
      const reqSeq = ++fetchSalariesSeqRef.current;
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

        const inFlightSal =
          !bypass && typeof getInFlightPrefetch === "function" ? getInFlightPrefetch(`salaries_${cid}`) : null;
        if (inFlightSal) {
          await inFlightSal.catch(() => null);
        }
        const postPrefetchSal = !bypass ? getCachedClientData(cid, "salaries")?.data : null;

        const params = new URLSearchParams();
        params.set("clientId", cid);
        if (client.clientName) params.set("clientName", client.clientName);
        if (bypass && !isReadOnly) params.set("bypassCache", "true");
        const qStr = params.toString();

        const fetchKd = () => fetch(`/api/portal/key-data?${qStr}`).then(async (r) => ({ ok: r.ok, json: await r.json().catch(() => ({})) }));
        const [kdWrap, salRes] = await Promise.all([
          postPrefetchKey?.salaries
            ? Promise.resolve({ ok: true, json: { success: true, data: postPrefetchKey } })
            : !bypass && typeof safeFetchOnce === "function"
              ? safeFetchOnce(`portal_key_${cid}`, fetchKd, !silent, { clientId: cid, dataType: "portal_key_data" })
              : fetchKd(),
          postPrefetchSal?.months
            ? Promise.resolve(null)
            : fetch(`/api/portal/salaries?${qStr}`),
        ]);
        const kdJson = kdWrap?.json || kdWrap;
        const salJson = salRes ? await salRes.json().catch(() => ({})) : postPrefetchSal;
        const kdPayload = unwrapPortalKeyData(getCachedClientData(cid, "portal_key_data")?.data || kdJson);
        if ((kdWrap?.ok === false || kdJson?.success === false) || !kdPayload?.salaries) {
          throw new Error(kdJson?.error || "Failed to load salaries data.");
        }
        setCachedClientData(cid, "portal_key_data", kdPayload, fetchEpoch);
        if ((salRes ? salRes.ok : true) && salJson?.success) {
          setCachedClientData(cid, "salaries", salJson, fetchEpoch);
        }
        if (activeClientIdRef.current === cid && reqSeq === fetchSalariesSeqRef.current) {
          setKeyData(kdPayload);
          if ((salRes ? salRes.ok : true) && salJson?.success) {
            setSalariesData(salJson);
          }
        }
      } catch (err) {
        console.error("PMA Salaries fetch error:", err);
        if (activeClientIdRef.current === cid && reqSeq === fetchSalariesSeqRef.current) {
          const msg = err?.message || "Failed to fetch salaries.";
          setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
        }
      } finally {
        if (shouldPauseManual) resumeBackgroundPreload?.();
        if (activeClientIdRef.current === cid && reqSeq === fetchSalariesSeqRef.current) {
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
      setSalariesData(null);
      setError(null);
      return;
    }
    if (!cid) return;
    const cachedKey = getCachedClientData(cid, "portal_key_data");
    const cachedKeyPayload = unwrapPortalKeyData(cachedKey?.data);
    const cachedSal = getCachedClientData(cid, "salaries");
    if (cachedKeyPayload?.salaries) {
      setKeyData(cachedKeyPayload);
      if (cachedSal?.data?.months) setSalariesData(cachedSal.data);
      setLoading(false);
      setError(null);
      if (cachedKey.isStale || cachedSal?.isStale || !cachedSal?.data?.months) {
        fetchSalaries(selectedClient, Boolean(cachedSal?.data?.months), false);
      }
    } else {
      setKeyData(null);
      setSalariesData(null);
      fetchSalaries(selectedClient, false, false);
    }
  }, [selectedClient, getClientId, getCachedClientData, fetchSalaries]);

  useFocusRevalidate({
    enabled: Boolean(selectedClient),
    client: selectedClient,
    resetKey: getClientId(selectedClient) || "",
    canRevalidate: () => !loading,
    onRevalidate: () => {
      if (selectedClient) {
        fetchSalaries(selectedClient, true, false);
      }
    },
  });

  const handleRefresh = useCallback(() => {
    if (!selectedClient) return;
    const cid = getClientId(selectedClient);
    if (cid) {
      invalidateCachedClientData?.(cid, ["portal_key_data", "salaries", "outgoings", "expenses", "nbtofind", "budget", "views", "dashboard", "cash"]);
    }
    fetchSalaries(selectedClient, false, true);
  }, [selectedClient, getClientId, invalidateCachedClientData, fetchSalaries]);

  const handleSelectClient = (c) => {
    if (!c) {
      userClearedClientRef.current = true;
      setSelectedClient(null);
      setKeyData(null);
      setSalariesData(null);
      setError(null);
      if (managedClient && onClearManagedClient) {
        onClearManagedClient();
      } else {
        onSelectClient?.(null);
      }
      return;
    }
    userClearedClientRef.current = false;
    const resolved = resolveSalaryClient(c) || c;
    setSelectedClient(resolved);
    onSelectClient?.(resolved);
  };

  const activeClientId = getClientId(selectedClient);
  const [headerActionsEl, setHeaderActionsEl] = useState(null);

  return (
    <div className="pma-salaries-page-container" style={{ maxWidth: "1400px", margin: "0 auto", padding: "20px 16px 110px" }}>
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
              <span>Salaries &amp; dividends</span>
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
          title="Select a client to view and manage salaries & dividends:"
        />
      )}

      {selectedClient && (!keyData && loading ? (
        <PmaSalariesSkeleton />
      ) : (
        <PulseNotesProvider
          clientId={activeClientId}
          clientName={selectedClient?.clientName || ""}
          user={user}
          isReadOnly={isReadOnly}
          deferInitialLoad={Boolean(loading && !keyData)}
        >
          <PortalSalariesView
            key={`${activeClientId || selectedClient.clientName}_salaries`}
            clientName={selectedClient.clientName || "Client"}
            clientId={activeClientId}
            data={keyData}
            currencySymbol={keyData?.currencySymbol || selectedClient?.currencySymbol || "£"}
            thousandsSeparator={keyData?.thousandsSeparator}
            isLoading={loading}
            error={error}
            onRefresh={handleRefresh}
            isReadOnly={isReadOnly}
            user={user}
            isAdmin={isSysAdmin}
            showKpis={false}
            showQuickSumBar={false}
            surface="pma"
            matrixData={salariesData}
            matrixLoading={loading && !salariesData}
            onRefreshMatrix={handleRefresh}
            pmaHeaderActionsEl={headerActionsEl}
          />
        </PulseNotesProvider>
      ))}
    </div>
  );
}
