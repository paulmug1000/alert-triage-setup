import React, { useState, useEffect, useCallback, useRef } from "react";
import EditClientSelector from "./EditClientSelector";
import PortalInvoicesView from "./portal/PortalInvoicesView";
import PmaJobModalHost from "./jobs/PmaJobModalHost";
import { PortalTableSkeleton } from "./Skeleton";
import { PulseNotesProvider } from "../contexts/PulseNotesContext";
import { useInvoices } from "../hooks/useInvoices";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useTriage } from "../contexts/TriageContext";
import { useFocusRevalidate } from "../hooks/useFocusRevalidate";
import { subscribeClientDataChanged, doesSyncEventMatchClient } from "../utils/clientDataSync";

/**
 * PMA Invoices container.
 * Hosts the unified PortalInvoicesView (including Option A unassigned inbox tray & job picker)
 * with KPI cards hidden and pure role-based permissions shared across PMA and Pulse.
 */
export default function InvoicesView({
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
  onSubTabChange = null,
  onFilterChange = null,
}) {
  const auth = useAuth();
  const isReadOnly = Boolean(auth?.user?.isReadOnly);
  const isAdmin =
    propIsAdmin !== undefined
      ? Boolean(propIsAdmin)
      : Boolean(!isReadOnly && (auth?.user?.isAdmin || auth?.user?.role === "Admin"));

  const { assignedAppIds, invalidateCachedClientData } = useAppGlobals();
  const { clientsWithFlags } = useTriage();

  const {
    invoicesClient,
    setInvoicesClient,
    setInvoicesInbox,
    setInvoicesJobs,
    portalInvoicesData,
    setPortalInvoicesData,
    portalInvoicesLoading,
    portalInvoicesError,
    setPortalInvoicesError,
    loadPortalInvoices,
  } = useInvoices(assignedAppIds, managedClient || initialClient);

  const prevInitialClientRef = useRef(initialClient);
  const prevManagedClientRef = useRef(managedClient);
  const userClearedClientRef = useRef(false);
  const lastFetchedKeyRef = useRef("");
  const lastExternalSeqRef = useRef(initialNavSeq);

  const [activePortalFilter, setActivePortalFilter] = useState(() => {
    if (initialFilter) return initialFilter;
    if (isModalOverlay) return "unassigned";
    if (typeof window !== "undefined") {
      const sp = new URLSearchParams(window.location.search);
      return sp.get("filter") || (sp.get("subtab") === "byJob" ? "unassigned" : "");
    }
    return "";
  });
  const [selectedJobForDetail, setSelectedJobForDetail] = useState(null);
  const [headerActionsEl, setHeaderActionsEl] = useState(null);

  useEffect(() => {
    if (!(initialNavSeq > 0) || lastExternalSeqRef.current === initialNavSeq) return;
    lastExternalSeqRef.current = initialNavSeq;
    const nextFilter = initialFilter || (initialSubTab === "byJob" ? "unassigned" : "");
    setActivePortalFilter(nextFilter);
    if (initialSubTab && typeof onSubTabChange === "function") {
      onSubTabChange(initialSubTab);
    }
  }, [initialSubTab, initialFilter, initialNavSeq, onSubTabChange]);

  const resolveInvoiceClient = useCallback(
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

  useEffect(() => {
    if (managedClient) {
      userClearedClientRef.current = false;
      const resolved = resolveInvoiceClient(managedClient) || managedClient;
      if (
        prevManagedClientRef.current !== managedClient ||
        (resolved?.clientId && invoicesClient?.clientId !== resolved.clientId)
      ) {
        prevManagedClientRef.current = managedClient;
        setInvoicesClient(resolved);
      }
      return;
    }

    if (prevManagedClientRef.current && !managedClient) {
      prevManagedClientRef.current = null;
      lastFetchedKeyRef.current = "";
      setInvoicesClient(null);
      setPortalInvoicesData(null);
      setPortalInvoicesError(null);
      return;
    }

    if (invoicesClient && !invoicesClient.clientId) {
      const upgraded = resolveInvoiceClient(invoicesClient);
      if (upgraded?.clientId) {
        setInvoicesClient(upgraded);
        return;
      }
    }

    if (initialClient !== prevInitialClientRef.current) {
      prevInitialClientRef.current = initialClient;
      if (initialClient) {
        userClearedClientRef.current = false;
        const resolved = resolveInvoiceClient(initialClient);
        if (resolved) setInvoicesClient(resolved);
        return;
      }
    }

    if (!invoicesClient && !userClearedClientRef.current && initialClient) {
      if (typeof initialClient === "string") {
        const resolved = resolveInvoiceClient(initialClient) || { clientName: initialClient.trim() };
        setInvoicesClient(resolved);
        return;
      }
      const resolved = resolveInvoiceClient(initialClient);
      if (resolved) {
        setInvoicesClient(resolved);
        return;
      }
    }

    if (!invoicesClient && !userClearedClientRef.current && Array.isArray(allOutgoingsClients) && allOutgoingsClients.length === 1) {
      setInvoicesClient(allOutgoingsClients[0]);
    }
  }, [
    managedClient,
    initialClient,
    allOutgoingsClients,
    invoicesClient,
    resolveInvoiceClient,
    setInvoicesClient,
    setPortalInvoicesData,
    setPortalInvoicesError,
  ]);

  // Clear stale payload when switching clients
  const prevClientKeyRef = useRef(invoicesClient?.clientId || "");
  useEffect(() => {
    const nextCid = invoicesClient?.clientId || "";
    if (prevClientKeyRef.current !== nextCid) {
      prevClientKeyRef.current = nextCid;
      lastFetchedKeyRef.current = "";
      setPortalInvoicesData(null);
      setPortalInvoicesError(null);
    }
  }, [invoicesClient?.clientId, setPortalInvoicesData, setPortalInvoicesError]);

  // Load portal invoices payload whenever active client resolves
  useEffect(() => {
    const cid = invoicesClient?.clientId || "";
    if (!cid) return;
    const fetchKey = `${cid}:${isModalOverlay ? "overlay" : "page"}`;
    if (lastFetchedKeyRef.current === fetchKey) return;
    lastFetchedKeyRef.current = fetchKey;
    loadPortalInvoices(invoicesClient, Boolean(isModalOverlay), false);
  }, [invoicesClient, isModalOverlay, loadPortalInvoices]);

  useFocusRevalidate({
    enabled: Boolean(invoicesClient?.clientId),
    client: invoicesClient,
    resetKey: invoicesClient?.clientId || "",
    canRevalidate: () => !portalInvoicesLoading,
    onRevalidate: () => {
      if (invoicesClient?.clientId) {
        loadPortalInvoices(invoicesClient, false, true);
      }
    },
  });

  useEffect(() => {
    if (!invoicesClient?.clientId) return undefined;
    return subscribeClientDataChanged((event) => {
      if (doesSyncEventMatchClient(event, invoicesClient)) {
        loadPortalInvoices(invoicesClient, true, true);
      }
    });
  }, [invoicesClient, loadPortalInvoices]);

  const handleRefreshPortalInvoices = useCallback(() => {
    if (!invoicesClient?.clientId) return;
    invalidateCachedClientData?.(invoicesClient.clientId, ["portal_invoices", "invoices_inbox", "invoice_jobs_active", "portal_key_data"]);
    return loadPortalInvoices(invoicesClient, true, false);
  }, [invoicesClient, invalidateCachedClientData, loadPortalInvoices]);

  const handleSelectClient = (c) => {
    if (!c) {
      userClearedClientRef.current = true;
      lastFetchedKeyRef.current = "";
      if (managedClient && onClearManagedClient) {
        onClearManagedClient();
      } else {
        setInvoicesClient(null);
        setInvoicesInbox([]);
        setInvoicesJobs(null);
        setPortalInvoicesData(null);
        setPortalInvoicesError(null);
        onSelectClient?.(null);
      }
      return;
    }
    userClearedClientRef.current = false;
    const resolved = resolveInvoiceClient(c) || c;
    setInvoicesClient(resolved);
    setPortalInvoicesData(null);
    setPortalInvoicesError(null);
    onSelectClient?.(resolved);
  };

  const noInvClient = !invoicesClient || (!invoicesClient.clientId && !invoicesClient.clientName);
  const isPassThroughClient = Boolean(
    invoicesClient?.mode === "Income" ||
      String(invoicesClient?.directCostsMode || "").toLowerCase().includes("pass")
  );

  return (
    <>
      {selectedJobForDetail && (
        <PmaJobModalHost
          isOpen={!!selectedJobForDetail}
          target={selectedJobForDetail}
          isAdmin={isAdmin}
          onClose={(saved) => {
            setSelectedJobForDetail(null);
            if (saved && invoicesClient?.clientId) {
              invalidateCachedClientData?.(invoicesClient.clientId);
              loadPortalInvoices(invoicesClient, true, true);
            }
          }}
          onJobSaved={(info) => {
            if (!info?.autoClosed && invoicesClient?.clientId) {
              invalidateCachedClientData?.(invoicesClient.clientId);
              loadPortalInvoices(invoicesClient, true, true);
            }
          }}
        />
      )}

      <div
        className={!isModalOverlay ? "pma-page-container" : undefined}
        data-passthrough-client={isPassThroughClient ? "true" : "false"}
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
              {invoicesClient && !managedClient && (allOutgoingsClients || []).length > 1 && (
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
                  <span>Invoices</span>
                </h1>
                {invoicesClient && (
                  <div style={{ margin: "3px 0 0", fontSize: "var(--pma-text-md, 14px)", fontWeight: 600, color: "#0047AB" }}>
                    {invoicesClient.clientName}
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

        {noInvClient && (
          <EditClientSelector
            clients={allOutgoingsClients || []}
            onSelectClient={handleSelectClient}
            loading={(allOutgoingsClients || []).length === 0}
            title="Select a client to view and manage invoices:"
            renderExtra={(c) => {
              const hasFlag = clientsWithFlags?.some(
                (f) => f.clientName === c.clientName && f.flags?.invoiceDashboardDiscr
              );
              if (!hasFlag) return null;
              return (
                <span style={{ fontSize: "var(--pma-text-xs, 11px)", background: "#f59e0b", color: "#fff", borderRadius: "10px", padding: "1px 7px", fontWeight: 600 }}>
                  Invoices to assign
                </span>
              );
            }}
          />
        )}

        {!noInvClient && (
          invoicesClient?.clientId ? (
            <PulseNotesProvider
              key={`notes-${invoicesClient.clientId}`}
              clientName={invoicesClient.clientName || ""}
              clientId={invoicesClient.clientId}
              user={auth.user}
              isReadOnly={isReadOnly}
              deferInitialLoad={Boolean(portalInvoicesLoading && !portalInvoicesData)}
              onNavigateToView={null}
            >
              <PortalInvoicesView
                key={`pma-inv-${invoicesClient.clientId}`}
                clientName={invoicesClient.clientName || "Client"}
                clientId={invoicesClient.clientId}
                data={portalInvoicesData}
                isLoading={portalInvoicesLoading}
                error={portalInvoicesError}
                onRefresh={handleRefreshPortalInvoices}
                onNavigateToJob={(_jobQuery, attJob) => {
                  if (!attJob) return;
                  const rawCode = String(attJob.projectCode || "").trim();
                  const cleanCode = ["-", "n/a", "none"].includes(rawCode.toLowerCase()) ? "" : rawCode;
                  setSelectedJobForDetail({
                    client: attJob.client,
                    endClientName: attJob.client,
                    jobName: attJob.jobName || attJob.displayJobName,
                    projectCode: cleanCode,
                    jobUuid: attJob.jobUuid || null,
                    retainerSeriesId: attJob.retainerSeriesId || null,
                    rowNum: attJob.rowNumber || null,
                    tabName: attJob.type === "Pipeline" ? "Pipeline" : "Confirmed",
                    clientId: invoicesClient?.clientId,
                    clientName: invoicesClient?.clientName,
                    crmTool: invoicesClient?.crmTool,
                    crmDrives: invoicesClient?.crmDrives,
                  });
                }}
                viewInJobsLabel="Open job →"
                isReadOnly={isReadOnly}
                user={auth.user}
                isAdmin={isAdmin}
                embedded={true}
                isModalOverlay={Boolean(isModalOverlay)}
                syncUrl={false}
                showKpis={false}
                useViewportTop={Boolean(isModalOverlay)}
                initialFilter={activePortalFilter}
                initialFilterSeq={initialNavSeq}
                onFilterChange={(nextFilter) => {
                  const clean = nextFilter && nextFilter !== "all" ? nextFilter : "";
                  setActivePortalFilter(clean);
                  onFilterChange?.(clean);
                }}
                pmaHeaderActionsEl={isModalOverlay ? null : headerActionsEl}
              />
            </PulseNotesProvider>
          ) : (
            <PortalTableSkeleton title="Invoices" columns={8} embedded />
          )
        )}
      </div>
    </>
  );
}
