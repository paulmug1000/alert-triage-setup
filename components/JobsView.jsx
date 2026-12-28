import React, { useState, useEffect, useRef, useCallback } from "react";
import EditClientSelector from "./EditClientSelector";
import PortalJobsView from "./portal/PortalJobsView";
import { PulseNotesProvider } from "../contexts/PulseNotesContext";
import { useJobs } from "../hooks/useJobs";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
export {
  HighlightText,
  JobDateInput,
  addMonths,
  buildMatchSnippet,
  formatCurrency,
  getJobExpenseItems,
  getJobFinancialMetrics,
  getJobInvoiceItems,
  getJobNestedMatchSummary,
  getJobNestedMatches,
  getJobSearchScore,
  getStatusPill,
  isJobMatchSearch,
  jobHasActualInvoicesOrExpenses,
  parseLikelihoodValue,
  parseSheetDate,
  projectRetainerRowsForEndDate,
  textMatchesQuery,
  toInputDateFormat,
  toSheetDateFormat,
} from "./jobsViewHelpers";

export default function JobsView({
  allOutgoingsClients,
  managedClient,
  onClearManagedClient,
  initialClient,
  onSelectClient,
  isAdmin: propIsAdmin,
  initialFilter = "",
  initialType = "",
  initialMode = "",
  initialFilterSeq = 0,
  onFilterChange = null,
  onNavigateToInvoice = null,
  onNavigateToDirectCost = null,
}) {
  const auth = useAuth();
  const isAdmin =
    propIsAdmin !== undefined
      ? Boolean(propIsAdmin)
      : Boolean(!auth?.user?.isReadOnly && (auth?.user?.isAdmin || auth?.user?.role === "Admin"));
  const { invalidateCachedClientData } = useAppGlobals();
  const [headerActionsEl, setHeaderActionsEl] = useState(null);

  const {
    jobsClient,
    setJobsClient,
    setJobsData,
    jobsKeyData,
    setJobsKeyData,
    jobsLoading,
    setJobsLoading,
    jobsLoadError,
    commissionsEnabled: clientCommissionsEnabled,
    jobsLastUpdatedAt,
    loadJobsData,
  } = useJobs(managedClient || initialClient);

  const jobsClientRef = useRef(jobsClient);
  jobsClientRef.current = jobsClient;
  const jobsLoadingRef = useRef(jobsLoading);
  jobsLoadingRef.current = jobsLoading;
  const lastVisibilityRefreshAtRef = useRef(jobsLastUpdatedAt ? new Date(jobsLastUpdatedAt).getTime() : 0);
  useEffect(() => {
    if (jobsLastUpdatedAt) {
      const ts = new Date(jobsLastUpdatedAt).getTime();
      if (Number.isFinite(ts) && ts > 0) {
        lastVisibilityRefreshAtRef.current = ts;
      }
    }
  }, [jobsLastUpdatedAt]);

  const invalidateClientJobCaches = useCallback(
    (clientObj = jobsClientRef.current) => {
      if (clientObj?.clientId && typeof invalidateCachedClientData === "function") {
        invalidateCachedClientData(clientObj.clientId);
      }
    },
    [invalidateCachedClientData]
  );

  const prevInitialClientRef = useRef(null);
  const prevManagedClientRef = useRef(null);

  useEffect(() => {
    if (managedClient) {
      const currentName = managedClient.clientName?.toLowerCase();
      const hasFullClient = Boolean(jobsClient?.clientId);
      const clientWithId =
        (allOutgoingsClients || []).find((c) => c.clientName?.toLowerCase() === currentName && c.clientId) ||
        (managedClient.clientId ? managedClient : null);
      if (prevManagedClientRef.current !== currentName || (!hasFullClient && clientWithId)) {
        prevManagedClientRef.current = currentName;
        const clientObj =
          clientWithId ||
          (allOutgoingsClients || []).find((c) => c.clientName?.toLowerCase() === currentName) ||
          managedClient;
        setJobsClient(clientObj);
        setJobsData(null);
        setJobsKeyData(null);
        if (clientObj?.clientId) {
          loadJobsData(clientObj, "All");
        }
      }
    } else if (initialClient) {
      const initName = (typeof initialClient === "string" ? initialClient : initialClient?.clientName)?.trim()?.toLowerCase();
      const matched = initName
        ? (allOutgoingsClients || []).find((c) => c.clientName?.toLowerCase() === initName)
        : null;
      const fallbackObj =
        typeof initialClient === "string"
          ? initName
            ? { clientName: initialClient.trim() }
            : null
          : initialClient;
      const clientObj = matched || fallbackObj;
      const resolvedClientId = clientObj?.clientId || "";
      const needsHydrateOrLoad =
        initialClient !== prevInitialClientRef.current ||
        Boolean(resolvedClientId && jobsClient?.clientId !== resolvedClientId);
      if (needsHydrateOrLoad) {
        prevInitialClientRef.current = initialClient;
        setJobsClient(clientObj);
        setJobsData(null);
        setJobsKeyData(null);
        if (resolvedClientId) {
          loadJobsData(clientObj, "All");
        }
      }
    } else if (prevManagedClientRef.current || prevInitialClientRef.current) {
      prevManagedClientRef.current = null;
      prevInitialClientRef.current = null;
      setJobsClient(null);
      setJobsData(null);
      setJobsKeyData(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [managedClient, initialClient, allOutgoingsClients, jobsClient?.clientId]);

  const jobsClientId = jobsClient?.clientId || "";
  useEffect(() => {
    if (!jobsClientId) return undefined;
    const handleFocusOrVisible = () => {
      if (typeof document !== "undefined" && document.visibilityState && document.visibilityState !== "visible") {
        return;
      }
      const activeClient = jobsClientRef.current;
      if (!activeClient?.clientId) return;
      if (jobsLoadingRef.current) return;
      if (Date.now() - lastVisibilityRefreshAtRef.current < 30_000) return;
      lastVisibilityRefreshAtRef.current = Date.now();
      loadJobsData(activeClient, "All", true, true);
    };
    window.addEventListener("focus", handleFocusOrVisible);
    document.addEventListener("visibilitychange", handleFocusOrVisible);
    return () => {
      window.removeEventListener("focus", handleFocusOrVisible);
      document.removeEventListener("visibilitychange", handleFocusOrVisible);
    };
  }, [jobsClientId, loadJobsData]);

  const handleRefresh = useCallback(() => {
    const activeClient = jobsClientRef.current;
    if (!activeClient?.clientId) return;
    lastVisibilityRefreshAtRef.current = Date.now();
    invalidateClientJobCaches(activeClient);
    return loadJobsData(activeClient, "All", true);
  }, [invalidateClientJobCaches, loadJobsData]);

  const noJobsClient = !jobsClient || (!jobsClient.clientId && !jobsClient.clientName);
  const currencySymbol =
    jobsKeyData?.currencySymbol ||
    jobsKeyData?.clientInfo?.currencySymbol ||
    jobsClient?.currencySymbol ||
    "£";
  const thousandsSeparator =
    jobsKeyData?.thousandsSeparator ||
    jobsKeyData?.clientInfo?.thousandsSeparator ||
    jobsClient?.thousandsSeparator ||
    (currencySymbol === "EUR" || currencySymbol === "€" ? "." : ",");
  const rawMode = jobsKeyData?.mode || jobsKeyData?.clientInfo?.mode || jobsClient?.mode || "Revenue";
  const rawDirectCostsMode =
    jobsKeyData?.directCostsMode ||
    jobsKeyData?.jobs?.directCostsMode ||
    jobsClient?.directCostsMode ||
    "";
  const isPassThroughClient = Boolean(
    rawMode === "Income" ||
    String(rawDirectCostsMode).toLowerCase().includes("pass") ||
    jobsKeyData?.clientInfo?.outgoingsMode === "passthrough" ||
    jobsClient?.outgoingsMode === "passthrough"
  );

  return (
    <div
      className="pma-page-container"
      style={{ width: "100%", maxWidth: "100%", margin: "0 auto", padding: "20px 32px 110px", boxSizing: "border-box" }}
    >
      {/* Top Header Card */}
      <div
        className="pma-jobs-header-card pma-host-header-card"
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
          {jobsClient && !managedClient && (allOutgoingsClients || []).length > 1 && (
            <button
              type="button"
              onClick={() => {
                if (managedClient && onClearManagedClient) {
                  onClearManagedClient();
                } else {
                  setJobsClient(null);
                  setJobsData(null);
                  setJobsKeyData(null);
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
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                transition: "all 0.15s ease",
                boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.backgroundColor = "#f1f5f9";
                e.currentTarget.style.borderColor = "#94a3b8";
                e.currentTarget.style.color = "#0f172a";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = "#ffffff";
                e.currentTarget.style.borderColor = "#cbd5e1";
                e.currentTarget.style.color = "#475569";
              }}
              title="Back to client list"
            >
              ←
            </button>
          )}
          <div>
            <h1 style={{ margin: 0, fontSize: "var(--pma-text-title, 20px)", fontWeight: 700, color: "#1e293b", display: "flex", alignItems: "center", gap: "8px" }}>
              <span>Jobs</span>
            </h1>
            {jobsClient && (
              <div style={{ margin: "3px 0 0", fontSize: "var(--pma-text-md, 14px)", fontWeight: 600, color: "#0047AB" }}>
                {jobsClient.clientName}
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
          {jobsClient && jobsLastUpdatedAt && (
            <span className="pma-desktop-only-header-btn" style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", whiteSpace: "nowrap" }}>
              Updated {new Date(jobsLastUpdatedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}
            </span>
          )}
          <div
            ref={setHeaderActionsEl}
            data-pma-header-actions="true"
            style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}
          />
        </div>
      </div>

      {/* Client Selection Screen (when no client chosen) */}
      {noJobsClient && (
        <EditClientSelector
          clients={allOutgoingsClients || []}
          onSelectClient={(c) => {
            const targetName = String(c?.clientName || c?.name || "").trim().toLowerCase();
            const fullC =
              (allOutgoingsClients || []).find((item) => String(item.clientName || "").trim().toLowerCase() === targetName && item.clientId) ||
              c;
            prevInitialClientRef.current = fullC;
            setJobsClient(fullC);
            setJobsData(null);
            setJobsKeyData(null);
            setJobsLoading(true);
            onSelectClient?.(fullC);
            if (fullC.clientId) {
              loadJobsData(fullC, "All");
            }
          }}
          loading={(allOutgoingsClients || []).length === 0}
          title="Select a client to view and manage jobs:"
        />
      )}

      {/* Unified Jobs View inside PulseNotesProvider */}
      {!noJobsClient && jobsClient?.clientId && (
        <PulseNotesProvider
          clientId={jobsClient.clientId}
          clientName={jobsClient.clientName || ""}
          user={auth?.user}
          isReadOnly={Boolean(auth?.user?.isReadOnly)}
        >
          <PortalJobsView
            key={jobsClient.clientId}
            clientId={jobsClient.clientId}
            clientName={jobsClient.clientName || ""}
            user={auth?.user}
            isAdmin={isAdmin}
            embedded={true}
            syncUrl={false}
            showKpis={false}
            surface="pma"
            isPassThroughMode={isPassThroughClient}
            isReadOnly={Boolean(auth?.user?.isReadOnly)}
            commissionsEnabled={clientCommissionsEnabled}
            data={jobsKeyData}
            currencySymbol={currencySymbol}
            thousandsSeparator={thousandsSeparator}
            isLoading={jobsLoading}
            error={jobsLoadError}
            onRefresh={handleRefresh}
            onAfterCrmSync={handleRefresh}
            initialFilter={initialFilter}
            initialType={initialType}
            initialMode={initialMode}
            initialFilterSeq={initialFilterSeq}
            onFilterChange={onFilterChange}
            onNavigateToInvoice={onNavigateToInvoice}
            onNavigateToDirectCost={onNavigateToDirectCost}
            pmaHeaderActionsEl={headerActionsEl}
          />
        </PulseNotesProvider>
      )}
    </div>
  );
}
