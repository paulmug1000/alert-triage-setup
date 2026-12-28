import React, { useState, useEffect, useRef } from "react";
import EditClientSelector from "./EditClientSelector";
import PmaJobModalHost from "./jobs/PmaJobModalHost";
import PortalCommissionsView from "./portal/PortalCommissionsView";
import { COMMISSION_DOWNSTREAM_CACHE_TYPES } from "../hooks/useClientCommissions";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";

function resolveCommissionsClient(candidate, clientsList) {
  if (!candidate) return null;
  const list = Array.isArray(clientsList) ? clientsList : [];
  if (typeof candidate === "string") {
    const lower = candidate.trim().toLowerCase();
    return lower ? list.find((c) => String(c?.clientName || "").trim().toLowerCase() === lower) || null : null;
  }
  if (candidate.clientId) {
    const byId = list.find((c) => c?.clientId === candidate.clientId);
    if (byId) return byId;
    return candidate;
  }
  const lower = String(candidate.clientName || "").trim().toLowerCase();
  if (lower) {
    return list.find((c) => String(c?.clientName || "").trim().toLowerCase() === lower) || null;
  }
  return null;
}

export default function CommissionsView({
  allOutgoingsClients = [],
  styles = {},
  managedClient = null,
  onClearManagedClient = null,
  initialClient = null,
  onSelectClient = null,
  initialTab = "agreements",
}) {
  const { user } = useAuth();
  const { invalidateCachedClientData } = useAppGlobals();
  const isReadOnly = Boolean(user?.isReadOnly);
  const isSysAdmin = Boolean(!isReadOnly && (user?.isAdmin || user?.role === "Admin"));

  const [selectedClient, setSelectedClient] = useState(() => {
    if (managedClient?.clientId) return resolveCommissionsClient(managedClient, allOutgoingsClients) || managedClient;
    const fromInitial = resolveCommissionsClient(initialClient, allOutgoingsClients);
    if (fromInitial?.clientId) return fromInitial;
    if (Array.isArray(allOutgoingsClients) && allOutgoingsClients.length === 1) return allOutgoingsClients[0];
    return null;
  });
  const prevInitialClientRef = useRef(initialClient);
  const userClearedClientRef = useRef(false);
  const [viewingJobTarget, setViewingJobTarget] = useState(null);
  const [externalReloadTick, setExternalReloadTick] = useState(0);
  const [headerActionsEl, setHeaderActionsEl] = useState(null);

  useEffect(() => {
    if (managedClient?.clientId) {
      userClearedClientRef.current = false;
      setSelectedClient(resolveCommissionsClient(managedClient, allOutgoingsClients) || managedClient);
      return;
    }
    if (initialClient !== prevInitialClientRef.current) {
      prevInitialClientRef.current = initialClient;
      if (initialClient) {
        userClearedClientRef.current = false;
        const resolved = resolveCommissionsClient(initialClient, allOutgoingsClients);
        if (resolved?.clientId) {
          setSelectedClient(resolved);
        }
        return;
      }
    }
    if (!selectedClient && !userClearedClientRef.current && initialClient) {
      const resolved = resolveCommissionsClient(initialClient, allOutgoingsClients);
      if (resolved?.clientId) {
        setSelectedClient(resolved);
        return;
      }
    }
    if (!selectedClient && !userClearedClientRef.current && Array.isArray(allOutgoingsClients) && allOutgoingsClients.length === 1) {
      setSelectedClient(allOutgoingsClients[0]);
    }
  }, [managedClient, initialClient, allOutgoingsClients, selectedClient]);

  useEffect(() => {
    setViewingJobTarget(null);
  }, [selectedClient?.clientId, selectedClient?.clientName]);

  const openJobDetailForItem = ({
    jobId = null,
    retainerSeriesId = null,
    projectCode = "",
    jobName = "",
    customerName = "",
    stage = "confirmed",
    tabType = "confirmed",
  } = {}) => {
    if (!selectedClient?.clientId) return;
    const effectiveStage = stage || tabType || "confirmed";
    setViewingJobTarget({
      clientId: selectedClient.clientId,
      clientName: selectedClient.clientName,
      client: selectedClient,
      jobUuid: jobId || null,
      retainerSeriesId: retainerSeriesId || null,
      projectCode: projectCode || "",
      jobName: jobName || "",
      endClientName: customerName || "",
      tabName: effectiveStage === "pipeline" ? "Pipeline" : "Confirmed",
    });
  };

  const currencySymbol = selectedClient?.currencySymbol || "£";
  const thousandsSeparator = selectedClient?.thousandsSeparator || ",";

  return (
    <div className="pma-commissions-page-container" style={{ maxWidth: "1400px", margin: "0 auto", padding: "20px 16px 110px" }}>
      {/* Header Bar */}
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
              onClick={() => {
                if (managedClient && onClearManagedClient) {
                  onClearManagedClient();
                } else {
                  userClearedClientRef.current = true;
                  setSelectedClient(null);
                  setViewingJobTarget(null);
                  onSelectClient?.(null);
                }
              }}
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
              <span>Commissions</span>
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
          onSelectClient={(c) => {
            const targetName = String(c?.clientName || c?.name || "").trim().toLowerCase();
            const fullC =
              (allOutgoingsClients || []).find(
                (item) => String(item.clientName || "").trim().toLowerCase() === targetName && item.clientId
              ) || c;
            setSelectedClient(fullC);
            setViewingJobTarget(null);
            onSelectClient?.(fullC);
          }}
          loading={(allOutgoingsClients || []).length === 0}
          title="Select a client to manage job & retainer commissions:"
        />
      )}

      {selectedClient && (
        <PortalCommissionsView
          key={selectedClient?.clientId || selectedClient?.clientName || "none"}
          clientId={selectedClient.clientId || ""}
          clientName={selectedClient.clientName || ""}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          user={user}
          isReadOnly={isReadOnly}
          isSysAdmin={isSysAdmin}
          hideHeader={false}
          embedded={true}
          showKpis={false}
          surface="pma"
          styles={styles}
          syncUrl={false}
          externalReloadTick={externalReloadTick}
          initialSection={initialTab === "instalments" ? "schedule" : initialTab}
          onNavigateToJob={openJobDetailForItem}
          onCommissionsChanged={({ fullCacheBust = false } = {}) => {
            if (selectedClient?.clientId) {
              invalidateCachedClientData?.(
                selectedClient.clientId,
                fullCacheBust ? null : COMMISSION_DOWNSTREAM_CACHE_TYPES
              );
            }
          }}
          pmaHeaderActionsEl={headerActionsEl}
        />
      )}

      {viewingJobTarget && (
        <PmaJobModalHost
          isOpen={Boolean(viewingJobTarget)}
          target={viewingJobTarget}
          isAdmin={isSysAdmin}
          onClose={(saved) => {
            setViewingJobTarget(null);
            if (saved && selectedClient?.clientId) {
              setExternalReloadTick((t) => t + 1);
              invalidateCachedClientData?.(selectedClient.clientId);
            }
          }}
          onJobSaved={(info) => {
            if (info?.commissionsSaved && selectedClient?.clientId) {
              setExternalReloadTick((t) => t + 1);
              invalidateCachedClientData?.(selectedClient.clientId, COMMISSION_DOWNSTREAM_CACHE_TYPES);
            }
          }}
        />
      )}
    </div>
  );
}
