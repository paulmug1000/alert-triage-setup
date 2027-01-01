import React, { useState, useEffect, useMemo } from "react";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../utils/searchHelpers";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import Skeleton, { PmaHomeSkeleton } from "./Skeleton";
import {
  isUserAuthorizedForClient,
  ADMIN_ONLY_FLAG_KEYS,
  ADMIN_ONLY_PROACTIVE_TYPES,
  getFlagName,
  computeClientVisibleAlertCount,
  formatAccountingToolDisplay,
} from "../utils/helpers";
import { getCrmToolType } from "../utils/integrationsBadge";
import { formatMoney as formatDeepMoney } from "../utils/formatMoney";

function formatHomeMoney(amount, symbol = "£", thousandsSep = ",") {
  return formatDeepMoney(Number(amount) || 0, 2, symbol || "£", thousandsSep || ",");
}

function resolveCrmStatus(crmTool, statusObj = {}) {
  const crmToolKey = getCrmToolType(crmTool, statusObj.integrations);
  const normCrm = String(crmTool || "").trim().toLowerCase();
  const isGoogleSheet = normCrm.includes("sheet") || normCrm.includes("google") || crmToolKey === "googlesheet";
  const isExcel = normCrm.includes("excel") || normCrm.includes("microsoft") || crmToolKey === "excel";

  const toolKey = isGoogleSheet ? "googlesheet" : isExcel ? "excel" : (crmToolKey !== "none" ? crmToolKey : normCrm);
  const specificStatus = statusObj.integrations?.[toolKey] || {};
  const generalStatus = statusObj.crmStatus || {};

  const isConnected = Boolean(specificStatus.connected || generalStatus.connected);
  const reconnectNeeded = Boolean(
    specificStatus.reconnectRequired ||
    generalStatus.reconnectRequired ||
    specificStatus.status === "reconnect_required" ||
    generalStatus.status === "reconnect_required"
  );

  const isHealthy = isConnected && !reconnectNeeded;
  const displayCrm = isGoogleSheet
    ? "Google Sheet"
    : isExcel
      ? "Excel"
      : crmTool && crmTool !== "None"
        ? crmTool
        : toolKey !== "none"
          ? (toolKey.charAt(0).toUpperCase() + toolKey.slice(1))
          : "None";

  const hasCrm = displayCrm !== "None" && displayCrm !== "";

  return {
    hasCrm,
    displayCrm,
    isHealthy,
    toolKey,
  };
}

const ACTIONABLE_FLAG_KEYS = [
  "invoiceDashboardDiscr",
  "contractorsDashboardDiscr",
  "passThroughDashboardDiscr",
  "expenseDashboardDiscr",
  "crmPipeDashDiscr",
  "crmPipeAppDiscr",
  "crmConfDashDiscr",
  "crmConfAppDiscr",
];
const EXPENSE_DISCR_KEYS = new Set([
  "contractorsDashboardDiscr",
  "passThroughDashboardDiscr",
  "expenseDashboardDiscr",
]);

export default function HomeView({
  clients = [],
  clientsWithFlags = [],
  proactiveAlerts = [],
  proactiveCountsByClient = {},
  assignedByClient = {},
  assignedAppIds = new Set(),
  snoozedAlertCount = 0,
  notesCount = 0,
  user,
  isAdmin = false,
  onGoToAlerts = undefined,
  onGoToSnoozedAlerts = undefined,
  onGoToNotes = undefined,
  onGoToSetup = undefined,
  onGoToIntegrations = undefined,
  onSelectClientAlerts = undefined,
  triageComplete = false,
  managedClient = undefined,
  onClearManagedClient = undefined,
  integrationsData: propIntegrationsData = null,
  systemHealth = null,
  checkingSystemHealth = false,
  onRecheckSystemHealth = undefined,
  rerunningHealthChecks = false,
  onRerunHealthChecks = undefined,
  clearingApi500Errors = false,
  onClearApi500Errors = undefined,
  clearingUiClientCrashes = false,
  onClearUiClientCrashes = undefined,
  executionControls = null,
  savingExecutionControl = null,
  executionControlsError = "",
  onToggleExecutionControl = undefined,
  overdueInvoicesSummary = null,
  overdueInvoicesLoading = false,
  overdueInvoicesError = "",
  stalePipelineSummary = null,
  stalePipelineLoading = false,
  stalePipelineError = "",
  onRefreshOperationalSummaries = null,
  onGoToClientOverdueInvoices = null,
  onGoToClientStalePipeline = null,
}) {
  const [searchTerm, setSearchTerm] = useState("");
  const [localIntegrationsData, setLocalIntegrationsData] = useState([]);
  const integrationsData = (Array.isArray(propIntegrationsData) && propIntegrationsData.length > 0)
    ? propIntegrationsData
    : localIntegrationsData;
  const [integrationsLoading, setIntegrationsLoading] = useState(
    !Array.isArray(propIntegrationsData)
  );

  // Clean up legacy alert cache keys to prevent stale flashes
  useEffect(() => {
    try {
      localStorage.removeItem("pulse_cached_total_alerts");
      localStorage.removeItem("pulse_cached_alert_badge");
    } catch { }
  }, []);

  const isTestClientRecord = (c) => /^(?:apptest|ayefour\s+design)$/i.test(String(c?.clientName || "").trim());

  // Filter clients to those the current user has access to
  const effectiveClients = (clients && clients.length > 0) ? clients : integrationsData;
  const authorizedClients = useMemo(() => {
    let list = (effectiveClients || []).filter((c) => isUserAuthorizedForClient(user, c.clientName));
    if (managedClient?.clientName) {
      list = list.filter((c) => c.clientName?.toLowerCase() === managedClient.clientName.toLowerCase());
    }
    return list;
  }, [effectiveClients, user, managedClient]);

  // Production KPI counts exclude APPTEST unless APPTEST is explicitly selected as managedClient
  const productionClientsForKpi = useMemo(() => {
    if (managedClient?.clientName) return authorizedClients;
    return authorizedClients.filter((c) => !isTestClientRecord(c));
  }, [authorizedClients, managedClient]);

  // Fetch integration and setup statuses only if not already provided by parent TriageSystem
  useEffect(() => {
    if (Array.isArray(propIntegrationsData)) {
      setIntegrationsLoading(false);
      return;
    }
    let isMounted = true;
    setIntegrationsLoading(true);
    fetch("/api/integrations/status?all=true")
      .then((res) => res.json())
      .then((data) => {
        if (isMounted && data.success && Array.isArray(data.allClients)) {
          setLocalIntegrationsData(data.allClients);
        }
      })
      .catch((err) => {
        console.warn("HomeView: failed to fetch integration statuses:", err.message);
      })
      .finally(() => {
        if (isMounted) setIntegrationsLoading(false);
      });

    return () => {
      isMounted = false;
    };
  }, [propIntegrationsData]);

  // Map integrations data by client name
  const clientIntegrationsMap = useMemo(() => {
    const map = {};
    for (const item of integrationsData) {
      if (item.clientName) {
        map[item.clientName.toLowerCase()] = item;
      }
    }
    return map;
  }, [integrationsData]);

  const authorizedProactiveAlerts = useMemo(() => {
    return (proactiveAlerts || []).filter(
      (a) =>
        isUserAuthorizedForClient(user, a.clientName) &&
        (isAdmin || !ADMIN_ONLY_PROACTIVE_TYPES.has(a.alertType))
    );
  }, [proactiveAlerts, user, isAdmin]);

  // Calculate alert counts per client
  const clientAlertCounts = useMemo(() => {
    const counts = {};
    for (const c of clientsWithFlags || []) {
      if (!isUserAuthorizedForClient(user, c.clientName)) continue;
      const clientTotal = computeClientVisibleAlertCount(c, {
        assignedByClient,
        assignedAppIds,
        isAdmin,
        adminOnlyFlagKeys: ADMIN_ONLY_FLAG_KEYS,
      });
      counts[c.clientName] = (counts[c.clientName] || 0) + clientTotal;
    }

    // Add proactive alerts
    for (const a of authorizedProactiveAlerts) {
      if (a.clientName) {
        counts[a.clientName] = (counts[a.clientName] || 0) + 1;
      }
    }

    return counts;
  }, [clientsWithFlags, authorizedProactiveAlerts, user, isAdmin, assignedByClient, assignedAppIds]);

  // Total alerts needing processing across production clients (or selected managed client)
  const totalAlertsCount = useMemo(() => {
    if (managedClient?.clientName) {
      const target = managedClient.clientName.toLowerCase();
      const matchKey = Object.keys(clientAlertCounts).find(k => k.toLowerCase() === target);
      return matchKey ? (clientAlertCounts[matchKey] || 0) : (clientAlertCounts[managedClient.clientName] || 0);
    }
    return productionClientsForKpi.reduce((acc, c) => acc + (clientAlertCounts[c.clientName] || 0), 0);
  }, [clientAlertCounts, managedClient, productionClientsForKpi]);


  // Clients that are not yet fully set up (exclude APPTEST from production banner unless selected)
  const clientsPendingSetup = useMemo(() => {
    return productionClientsForKpi.filter((c) => {
      const statusObj = clientIntegrationsMap[c.clientName.toLowerCase()];
      if (!statusObj) return false;
      const isSetupMode = Boolean(statusObj.setupMode || statusObj.isSetupMode);
      const missingRequired = statusObj.allRequiredToolsConnected === false;
      return isSetupMode || missingRequired;
    });
  }, [productionClientsForKpi, clientIntegrationsMap]);

  // Filtered clients for the client summary table
  const filteredClients = useMemo(() => {
    const parsedSearch = compileSearchQuery(searchTerm);
    if (parsedSearch.isEmpty) return authorizedClients;
    return authorizedClients.filter((c) =>
      matchesCompiledSearchQuery(c.clientName || "", parsedSearch)
    );
  }, [authorizedClients, searchTerm]);

  const isSysAdmin = Boolean(!user?.isReadOnly && (isAdmin || user?.isAdmin || user?.role === "Admin"));
  const automationsEnabled = executionControls ? executionControls.automationsEnabled !== false : true;
  const alertSweepsEnabled = executionControls ? executionControls.alertSweepsEnabled !== false : true;

  const adminSystemIssues = useMemo(() => {
    if (!isSysAdmin || !systemHealth || systemHealth.healthy || !Array.isArray(systemHealth.issues)) {
      return [];
    }
    return systemHealth.issues;
  }, [isSysAdmin, systemHealth]);

  const isTestOnlyBanner = useMemo(() => {
    return adminSystemIssues.length > 0 && adminSystemIssues.every((iss) => Boolean(iss?.isTestClient));
  }, [adminSystemIssues]);

  const testBannerClientLabel = useMemo(() => {
    const names = [];
    for (const iss of adminSystemIssues) {
      for (const n of Array.isArray(iss?.testClientNames) ? iss.testClientNames : []) {
        const clean = String(n || "").trim();
        if (clean && !names.includes(clean)) names.push(clean);
      }
    }
    return names.length > 0 ? names.join(", ") : "APPTEST";
  }, [adminSystemIssues]);

  const overdueClientRows = useMemo(() => {
    let list = (Array.isArray(overdueInvoicesSummary?.byClient) ? overdueInvoicesSummary.byClient : []).filter(
      (r) => r?.clientName && isUserAuthorizedForClient(user, r.clientName)
    );
    if (managedClient?.clientName) {
      const targetLower = managedClient.clientName.toLowerCase();
      list = list.filter((r) => String(r.clientName || "").toLowerCase() === targetLower);
    } else {
      list = list.filter((r) => !isTestClientRecord(r));
    }
    return list;
  }, [overdueInvoicesSummary, user, managedClient]);

  const stalePipelineClientRows = useMemo(() => {
    let list = (Array.isArray(stalePipelineSummary?.byClient) ? stalePipelineSummary.byClient : []).filter(
      (r) => r?.clientName && isUserAuthorizedForClient(user, r.clientName)
    );
    if (managedClient?.clientName) {
      const targetLower = managedClient.clientName.toLowerCase();
      list = list.filter((r) => String(r.clientName || "").toLowerCase() === targetLower);
    } else {
      list = list.filter((r) => !isTestClientRecord(r));
    }
    return list;
  }, [stalePipelineSummary, user, managedClient]);

  const overdueTotals = useMemo(() => {
    let count = 0;
    let net = 0;
    let gross = 0;
    const currencies = new Set();
    let sampleMeta = { symbol: "£", sep: "," };
    for (const r of overdueClientRows) {
      count += Number(r.count) || 0;
      net += Number(r.netAmountDue) || 0;
      gross += Number(r.grossAmountDue) || 0;
      currencies.add(r.currencyCode || "GBP");
      sampleMeta = { symbol: r.currencySymbol || "£", sep: r.thousandsSeparator || "," };
    }
    return {
      count,
      net: Math.round(net * 100) / 100,
      gross: Math.round(gross * 100) / 100,
      singleCurrency: currencies.size === 1,
      ...sampleMeta,
    };
  }, [overdueClientRows]);

  const staleTotals = useMemo(() => {
    let count = 0;
    let weighted = 0;
    let unweighted = 0;
    const currencies = new Set();
    let sampleMeta = { symbol: "£", sep: "," };
    for (const r of stalePipelineClientRows) {
      count += Number(r.count) || 0;
      weighted += Number(r.totalWeightedRevenue) || 0;
      unweighted += Number(r.totalRevenue) || 0;
      currencies.add(r.currencyCode || "GBP");
      sampleMeta = { symbol: r.currencySymbol || "£", sep: r.thousandsSeparator || "," };
    }
    return {
      count,
      weighted: Math.round(weighted * 100) / 100,
      unweighted: Math.round(unweighted * 100) / 100,
      singleCurrency: currencies.size === 1,
      ...sampleMeta,
    };
  }, [stalePipelineClientRows]);

  if (effectiveClients.length === 0 && !managedClient && integrationsLoading) {
    return <PmaHomeSkeleton />;
  }

  return (
    <div className="pma-page-container" style={{ width: "100%", maxWidth: "100%", margin: "0 auto", padding: "20px 32px 60px", boxSizing: "border-box", fontFamily: "var(--font-pulse-sans)" }}>
      {/* Admin System Health Fail-Safe Banner */}
      {isSysAdmin && adminSystemIssues.length > 0 && (
        <div
          role="alert"
          style={{
            marginBottom: "18px",
            background: isTestOnlyBanner ? "#EEF2FF" : "#FEF2F2",
            border: `1px solid ${isTestOnlyBanner ? "#C7D2FE" : "#FECACA"}`,
            borderLeft: `4px solid ${isTestOnlyBanner ? "#4F46E5" : "#DC2626"}`,
            borderRadius: "10px",
            padding: "16px 20px",
            boxShadow: isTestOnlyBanner
              ? "0 2px 6px rgba(79, 70, 229, 0.08)"
              : "0 2px 6px rgba(220, 38, 38, 0.08)",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", flexWrap: "wrap", marginBottom: "12px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: "26px",
                  height: "26px",
                  borderRadius: "50%",
                  background: isTestOnlyBanner ? "#4F46E5" : "#DC2626",
                  color: "#FFFFFF",
                  fontSize: "var(--pma-text-md, 14px)",
                  fontWeight: "800",
                  flexShrink: 0,
                }}
              >
                {isTestOnlyBanner ? "T" : "!"}
              </span>
              <div>
                <h2 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15.5px)", fontWeight: "700", color: isTestOnlyBanner ? "#312E81" : "#991B1B" }}>
                  {isTestOnlyBanner
                    ? (adminSystemIssues.length === 1
                        ? (testBannerClientLabel === "APPTEST"
                            ? "Test client health warning (APPTEST)"
                            : `Test client health warning (${testBannerClientLabel})`)
                        : `${adminSystemIssues.length} test client health warnings (${testBannerClientLabel})`)
                    : (adminSystemIssues.length === 1
                        ? "System health issue needs attention"
                        : `${adminSystemIssues.length} system health issues need attention`)}
                </h2>
                <p style={{ margin: "2px 0 0 0", fontSize: "var(--pma-text-sm, 12.5px)", color: isTestOnlyBanner ? "#3730A3" : "#7F1D1D" }}>
                  {isTestOnlyBanner
                    ? "All live production clients are healthy. An automated check flagged a warning on the test client."
                    : "Automated system checks detected a pipeline interruption, overdue task, or server error."}
                </p>
              </div>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              {typeof onRerunHealthChecks === "function" && (
                <button
                  type="button"
                  className="triage-btn"
                  title="Run live parity and data integrity checks across all active clients"
                  disabled={rerunningHealthChecks || checkingSystemHealth}
                  onClick={() => onRerunHealthChecks()}
                  style={{
                    background: isTestOnlyBanner ? "#4F46E5" : "#DC2626",
                    color: "#FFFFFF",
                    border: `1px solid ${isTestOnlyBanner ? "#4338CA" : "#B91C1C"}`,
                    borderRadius: "6px",
                    padding: "7px 12px",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: "600",
                    cursor: rerunningHealthChecks || checkingSystemHealth ? "wait" : "pointer",
                    opacity: rerunningHealthChecks || checkingSystemHealth ? 0.75 : 1,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {rerunningHealthChecks && <Spinner size={12} color="#FFFFFF" />}
                  <span>{rerunningHealthChecks ? "Re-running checks..." : "Re-run health checks"}</span>
                </button>
              )}
              {typeof onRecheckSystemHealth === "function" && (
                <button
                  type="button"
                  className="triage-btn"
                  title="Refresh cached system health status"
                  disabled={checkingSystemHealth || rerunningHealthChecks}
                  onClick={() => onRecheckSystemHealth()}
                  style={{
                    background: "#FFFFFF",
                    color: isTestOnlyBanner ? "#3730A3" : "#991B1B",
                    border: `1px solid ${isTestOnlyBanner ? "#A5B4FC" : "#FCA5A5"}`,
                    borderRadius: "6px",
                    padding: "7px 12px",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: "600",
                    cursor: checkingSystemHealth || rerunningHealthChecks ? "wait" : "pointer",
                    opacity: checkingSystemHealth || rerunningHealthChecks ? 0.75 : 1,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {checkingSystemHealth && <Spinner size={12} color={isTestOnlyBanner ? "#3730A3" : "#991B1B"} />}
                  <span>{checkingSystemHealth ? "Checking..." : "Re-check status"}</span>
                </button>
              )}
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {adminSystemIssues.map((iss) => {
              const isTestIssue = Boolean(iss.isTestClient);
              const isCritical = !isTestIssue && iss.severity === "critical";
              return (
                <div
                  key={iss.id}
                  style={{
                    background: "#FFFFFF",
                    border: `1px solid ${isTestIssue ? "#C7D2FE" : isCritical ? "#FECACA" : "#FDE68A"}`,
                    borderRadius: "8px",
                    padding: "10px 14px",
                    display: "flex",
                    alignItems: "flex-start",
                    gap: "10px",
                  }}
                >
                  <span
                    style={{
                      background: isTestIssue ? "#EEF2FF" : isCritical ? "#FEE2E2" : "#FEF3C7",
                      color: isTestIssue ? "#3730A3" : isCritical ? "#991B1B" : "#92400E",
                      border: `1px solid ${isTestIssue ? "#C7D2FE" : isCritical ? "#FCA5A5" : "#FCD34D"}`,
                      borderRadius: "10px",
                      padding: "2px 8px",
                      fontSize: "var(--pma-text-xs, 11px)",
                      fontWeight: "700",
                      whiteSpace: "nowrap",
                      marginTop: "1px",
                    }}
                  >
                    {isTestIssue ? "Test client" : isCritical ? "Critical" : "Warning"}
                  </span>
                  <div style={{ fontSize: "var(--pma-text-base, 13px)", lineHeight: "1.45", color: "#1E293B", flex: 1, minWidth: 0 }}>
                    <div style={{ fontWeight: "700", color: "#0F172A" }}>{iss.title}</div>
                    <div style={{ color: "#475569", marginTop: "2px" }}>{iss.detail}</div>
                  </div>
                  {iss.id === "ui_client_crashes" && typeof onClearUiClientCrashes === "function" && (
                    <button
                      type="button"
                      className="triage-btn"
                      disabled={clearingUiClientCrashes}
                      onClick={() => onClearUiClientCrashes()}
                      style={{
                        background: "#FFFFFF",
                        color: "#991B1B",
                        border: "1px solid #FCA5A5",
                        borderRadius: "6px",
                        padding: "5px 10px",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: "600",
                        cursor: clearingUiClientCrashes ? "wait" : "pointer",
                        whiteSpace: "nowrap",
                        flexShrink: 0,
                      }}
                    >
                      {clearingUiClientCrashes ? "Clearing..." : "Clear"}
                    </button>
                  )}
                  {iss.id === "api_500_errors" && typeof onClearApi500Errors === "function" && (
                    <button
                      type="button"
                      className="triage-btn"
                      disabled={clearingApi500Errors}
                      onClick={() => onClearApi500Errors()}
                      style={{
                        background: "#FFFFFF",
                        color: "#991B1B",
                        border: "1px solid #FCA5A5",
                        borderRadius: "6px",
                        padding: "5px 10px",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: "600",
                        cursor: clearingApi500Errors ? "wait" : "pointer",
                        whiteSpace: "nowrap",
                        flexShrink: 0,
                      }}
                    >
                      {clearingApi500Errors ? "Clearing..." : "Clear"}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Page Header */}
      <div
        style={{
          marginBottom: "20px",
          background: "#FFFFFF",
          padding: "16px 20px",
          borderRadius: "10px",
          border: "1px solid #E2E8F0",
          boxShadow: "0 1px 3px rgba(15, 23, 42, 0.04)",
          display: "flex",
          flexDirection: "column",
          gap: "12px",
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "14px",
          }}
        >
          <div>
            <h1 style={{ margin: "0 0 4px 0", fontSize: "var(--pma-text-title, 20px)", fontWeight: "700", color: "#0F172A" }}>
              Home{managedClient ? ` — ${managedClient.clientName}` : ""}
            </h1>
            <p style={{ margin: 0, fontSize: "var(--pma-text-base, 13px)", color: "#64748B" }}>
              {managedClient
                ? `Overview of alerts, tasks, and integrations for ${managedClient.clientName}`
                : "Overview of alerts, tasks, setup status and integrations"}
            </p>
          </div>

          {isSysAdmin && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "flex-end",
                gap: "6px",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "10px",
                  flexWrap: "wrap",
                }}
              >
                {[
                  {
                    key: "automations",
                    label: "Automations",
                    ariaLabel: "Toggle global automations",
                    enabled: automationsEnabled,
                  },
                  {
                    key: "alertSweeps",
                    label: "Alert sweeps",
                    ariaLabel: "Toggle global alert sweeps",
                    enabled: alertSweepsEnabled,
                  },
                ].map((ctrl) => {
                  const isSavingThis = savingExecutionControl === ctrl.key;
                  const isDisabled = Boolean(savingExecutionControl) || typeof onToggleExecutionControl !== "function";
                  return (
                    <div
                      key={ctrl.key}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "10px",
                        padding: "7px 12px",
                        borderRadius: "8px",
                        background: ctrl.enabled ? "#F8FAFC" : "#FFFBEB",
                        border: `1px solid ${ctrl.enabled ? "#E2E8F0" : "#FCD34D"}`,
                      }}
                    >
                      <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#0F172A", whiteSpace: "nowrap" }}>
                        {ctrl.label}
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={ctrl.enabled}
                        aria-label={ctrl.ariaLabel}
                        disabled={isDisabled}
                        onClick={() => onToggleExecutionControl?.(ctrl.key, !ctrl.enabled)}
                        style={{
                          width: "44px",
                          height: "24px",
                          borderRadius: "12px",
                          background: ctrl.enabled ? "#16A34A" : "#CBD5E1",
                          border: "none",
                          cursor: isSavingThis ? "wait" : isDisabled ? "not-allowed" : "pointer",
                          position: "relative",
                          transition: "background 0.2s ease",
                          padding: 0,
                          flexShrink: 0,
                          opacity: isDisabled && !isSavingThis ? 0.6 : 1,
                        }}
                      >
                        <span
                          style={{
                            position: "absolute",
                            top: "2px",
                            left: ctrl.enabled ? "22px" : "2px",
                            width: "20px",
                            height: "20px",
                            borderRadius: "10px",
                            background: "#FFFFFF",
                            boxShadow: "0 1px 3px rgba(0,0,0,0.2)",
                            transition: "left 0.2s ease",
                          }}
                        />
                      </button>
                      {isSavingThis ? (
                        <Spinner size={12} color="#475569" />
                      ) : (
                        <span
                          style={{
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            fontWeight: "700",
                            padding: "2px 7px",
                            borderRadius: "10px",
                            background: ctrl.enabled ? "#DCFCE7" : "#FEF3C7",
                            color: ctrl.enabled ? "#15803D" : "#B45309",
                            minWidth: "28px",
                            textAlign: "center",
                          }}
                        >
                          {ctrl.enabled ? "On" : "Off"}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
              {executionControlsError && (
                <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#DC2626", fontWeight: "600" }}>
                  {executionControlsError}
                </div>
              )}
            </div>
          )}
        </div>

        {isSysAdmin && (!automationsEnabled || !alertSweepsEnabled) && (
          <div
            role="status"
            style={{
              background: "#FFFBEB",
              border: "1px solid #FDE68A",
              borderLeft: "4px solid #D97706",
              borderRadius: "8px",
              padding: "10px 14px",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: "500",
              color: "#92400E",
            }}
          >
            {!automationsEnabled && !alertSweepsEnabled
              ? "Automations and alert sweeps are paused globally. Neither sequence will run until switched back on."
              : !automationsEnabled
                ? "Automations are paused globally. Scheduled and manual automation sequences will not run until switched back on."
                : "Alert sweeps are paused globally. Scheduled and manual alert sweeps will not run until switched back on."}
          </div>
        )}
      </div>

      {/* Top Summary Cards Grid */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: "18px", marginBottom: "28px" }}>
        {/* 1. Alert Summary Card */}
        <div
          style={{
            background: "#FFFFFF",
            borderRadius: "12px",
            border: "1px solid #E2E8F0",
            padding: "20px 22px",
            boxShadow: "0 1px 3px rgba(0,0,0,0.04)",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            transition: "box-shadow 0.15s ease",
          }}
        >
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "700", textTransform: "uppercase", letterSpacing: "0.6px", color: "#64748B" }}>
                Alerts needing processing
              </span>
              {!triageComplete ? (
                <Skeleton circle height="28px" />
              ) : (
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    width: "28px",
                    height: "28px",
                    borderRadius: "50%",
                    background: totalAlertsCount > 0 ? "rgba(239, 68, 68, 0.12)" : "rgba(34, 197, 94, 0.12)",
                    color: totalAlertsCount > 0 ? "#DC2626" : "#16A34A",
                    fontSize: "var(--pma-text-md, 14px)",
                    fontWeight: "700",
                  }}
                >
                  {totalAlertsCount > 0 ? "!" : "✓"}
                </span>
              )}
            </div>

            <div style={{ display: "flex", alignItems: "baseline", gap: "10px", marginBottom: "8px" }}>
              {!triageComplete ? (
                <div style={{ display: "flex", alignItems: "baseline", gap: "10px", padding: "2px 0" }}>
                  <Skeleton width="48px" height="34px" borderRadius="6px" />
                  <span style={{ fontSize: "var(--pma-text-md, 14px)", color: "#64748B", fontWeight: "500" }}>
                    total alerts
                  </span>
                </div>
              ) : (
                <>
                  <span style={{ fontSize: "36px", fontWeight: "800", color: totalAlertsCount > 0 ? "#DC2626" : "#0F172A", lineHeight: 1 }}>
                    {totalAlertsCount}
                  </span>
                  <span style={{ fontSize: "var(--pma-text-md, 14px)", color: "#64748B", fontWeight: "500", display: "inline-flex", alignItems: "center", gap: "6px" }}>
                    total {totalAlertsCount === 1 ? "alert" : "alerts"}
                  </span>
                </>
              )}
            </div>

            <p style={{ margin: "0 0 16px 0", fontSize: "var(--pma-text-base, 13px)", color: "#64748B", lineHeight: "1.4" }}>
              {!triageComplete
                ? (managedClient?.clientName
                  ? `Active discrepancies and proactive alerts for ${managedClient.clientName}.`
                  : `Total active discrepancies and proactive alerts across ${productionClientsForKpi.length} active clients.`)
                : totalAlertsCount === 0
                  ? (managedClient?.clientName
                    ? `All alerts for ${managedClient.clientName} are currently clear.`
                    : "There are no active alerts across your active clients.")
                  : (managedClient?.clientName
                    ? `Active discrepancies and proactive alerts for ${managedClient.clientName}.`
                    : `Total active discrepancies and proactive alerts across ${productionClientsForKpi.length} active clients.`)}
            </p>
          </div>

          <a
            href={managedClient?.clientName ? `/pma/alerts?client=${encodeURIComponent(managedClient.clientName)}` : "/pma/alerts"}
            className="triage-btn"
            onClick={(e) => {
              if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
                e.preventDefault();
                onGoToAlerts?.();
              }
            }}
            style={{
              background: "#0047AB",
              color: "#FFFFFF",
              border: "none",
              borderRadius: "8px",
              padding: "10px 16px",
              fontSize: "var(--pma-text-base, 13.5px)",
              fontWeight: "600",
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "8px",
              width: "100%",
              textDecoration: "none",
              boxSizing: "border-box"
            }}
          >
            <span>Go to alerts</span>
            <span style={{ fontSize: "var(--pma-text-md, 14px)" }}>→</span>
          </a>
          {typeof snoozedAlertCount === "number" && snoozedAlertCount > 0 && (
            <div style={{ marginTop: "8px", textAlign: "center" }}>
              <a
                href={managedClient?.clientName ? `/pma/alerts?tab=snoozed&client=${encodeURIComponent(managedClient.clientName)}` : "/pma/alerts?tab=snoozed"}
                onClick={(e) => {
                  if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
                    e.preventDefault();
                    onGoToSnoozedAlerts?.();
                  }
                }}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  padding: "3px 10px",
                  borderRadius: "9999px",
                  background: "#FEF3C7",
                  color: "#92400E",
                  border: "1px solid #FCD34D",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  textDecoration: "none",
                }}
              >
                <span>{snoozedAlertCount} snoozed</span>
                <span>→</span>
              </a>
            </div>
          )}
        </div>

        {/* 3. Client Notes Summary Card */}
        <div
          style={{
            background: "#FFFFFF",
            borderRadius: "12px",
            border: "1px solid #E2E8F0",
            padding: "20px 22px",
            boxShadow: "0 1px 3px rgba(0,0,0,0.04)",
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            transition: "box-shadow 0.15s ease",
          }}
        >
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "700", textTransform: "uppercase", letterSpacing: "0.6px", color: "#64748B" }}>
                Client notes
              </span>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: "28px",
                  height: "28px",
                  borderRadius: "50%",
                  background: notesCount > 0 ? "rgba(0, 71, 171, 0.12)" : "rgba(34, 197, 94, 0.12)",
                  color: notesCount > 0 ? "#0047AB" : "#16A34A",
                  fontSize: "var(--pma-text-md, 14px)",
                  fontWeight: "700",
                }}
              >
                {notesCount > 0 ? (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                  </svg>
                ) : "✓"}
              </span>
            </div>

            <div style={{ display: "flex", alignItems: "baseline", gap: "10px", marginBottom: "8px" }}>
              <span style={{ fontSize: "36px", fontWeight: "800", color: notesCount > 0 ? "#0047AB" : "#0F172A", lineHeight: 1 }}>
                {notesCount}
              </span>
              <span style={{ fontSize: "var(--pma-text-md, 14px)", color: "#64748B", fontWeight: "500" }}>
                open {notesCount === 1 ? "note" : "notes"}
              </span>
            </div>

            <p style={{ margin: "0 0 16px 0", fontSize: "var(--pma-text-base, 13px)", color: "#64748B", lineHeight: "1.4" }}>
              {notesCount === 0
                ? "No client notes awaiting a reply."
                : "Client notes requesting manager review or reply."}
            </p>
          </div>

          <a
            href={managedClient?.clientName ? `/pma?nav=notes&client=${encodeURIComponent(managedClient.clientName)}` : "/pma?nav=notes"}
            className="triage-btn"
            onClick={(e) => {
              if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
                e.preventDefault();
                onGoToNotes?.();
              }
            }}
            style={{
              background: "#F8FAFC",
              color: "#1E293B",
              border: "1px solid #CBD5E1",
              borderRadius: "8px",
              padding: "10px 16px",
              fontSize: "var(--pma-text-base, 13.5px)",
              fontWeight: "600",
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: "8px",
              width: "100%",
              textDecoration: "none",
              boxSizing: "border-box"
            }}
          >
            <span>Go to client notes</span>
            <span style={{ fontSize: "var(--pma-text-md, 14px)" }}>→</span>
          </a>
        </div>
      </div>

      {/* 2. Per-client operational watchlists (Overdue invoices & Stale pipeline) */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 380px), 1fr))", gap: "18px", marginBottom: "28px" }}>
        {/* 2A. Overdue invoices summary */}
        <div
          style={{
            background: "#FFFFFF",
            borderRadius: "12px",
            border: "1px solid #E2E8F0",
            padding: "20px 22px",
            boxShadow: "0 1px 3px rgba(0,0,0,0.04)",
            display: "flex",
            flexDirection: "column",
            gap: "12px",
            minWidth: 0,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px", flexWrap: "wrap" }}>
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <h2 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700", color: "#0F172A" }}>
                  Overdue invoices
                </h2>
                {overdueTotals.count > 0 && (
                  <span style={{ background: "#FEE2E2", color: "#B91C1C", border: "1px solid #FECACA", padding: "1px 8px", borderRadius: "12px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700" }}>
                    {overdueTotals.count} overdue
                  </span>
                )}
              </div>
              <p style={{ margin: "4px 0 0 0", fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748B" }}>
                Unpaid invoices past their due date.
              </p>
            </div>
            {typeof onRefreshOperationalSummaries === "function" && (
              <button
                type="button"
                className="triage-btn"
                onClick={() => onRefreshOperationalSummaries("overdue")}
                disabled={overdueInvoicesLoading}
                style={{
                  background: "#F8FAFC",
                  color: "#475569",
                  border: "1px solid #CBD5E1",
                  borderRadius: "6px",
                  padding: "5px 10px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  cursor: overdueInvoicesLoading ? "wait" : "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                {overdueInvoicesLoading ? "Refreshing..." : "Refresh"}
              </button>
            )}
          </div>

          {overdueInvoicesError ? (
            <div style={{ background: "#FEF2F2", border: "1px solid #FECACA", borderRadius: "8px", padding: "12px 14px", color: "#991B1B", fontSize: "var(--pma-text-base, 13px)" }}>
              {overdueInvoicesError}
            </div>
          ) : overdueInvoicesLoading && !overdueInvoicesSummary ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "8px", padding: "6px 0" }}>
              {[1, 2, 3].map((idx) => (
                <Skeleton key={idx} width="100%" height="28px" borderRadius="6px" />
              ))}
            </div>
          ) : overdueClientRows.length === 0 ? (
            <div style={{ background: "#F0FDF4", border: "1px solid #BBF7D0", borderRadius: "8px", padding: "12px 14px", color: "#166534", fontSize: "var(--pma-text-base, 13px)", display: "flex", alignItems: "center", gap: "8px" }}>
              <span style={{ fontWeight: "700" }}>✓</span>
              <span>
                {managedClient?.clientName
                  ? `No overdue invoices for ${managedClient.clientName}.`
                  : "No overdue invoices across your active clients."}
              </span>
            </div>
          ) : (
            <div style={{ overflowX: "auto", overflowY: "auto", maxHeight: "340px", border: "1px solid #E2E8F0", borderRadius: "8px", WebkitOverflowScrolling: "touch" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)", textAlign: "left" }}>
                <thead>
                  <tr style={{ background: "#F8FAFC", borderBottom: "1px solid #E2E8F0", color: "#475569", fontSize: "var(--pma-text-xs, 11px)", position: "sticky", top: 0, zIndex: 1 }}>
                    {!managedClient && <th style={{ padding: "8px 10px", fontWeight: "700", whiteSpace: "nowrap" }}>Client</th>}
                    <th style={{ padding: "8px 10px", fontWeight: "700", textAlign: "right", whiteSpace: "nowrap" }}>Overdue</th>
                    <th style={{ padding: "8px 10px", fontWeight: "700", textAlign: "right", whiteSpace: "nowrap" }}>Oldest</th>
                    <th style={{ padding: "8px 10px", fontWeight: "700", textAlign: "right", whiteSpace: "nowrap" }}>Net</th>
                    <th style={{ padding: "8px 10px", fontWeight: "700", textAlign: "right", whiteSpace: "nowrap" }}>Gross</th>
                    <th style={{ padding: "8px 10px", fontWeight: "700", textAlign: "right", whiteSpace: "nowrap" }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {overdueClientRows.map((row, idx) => {
                    const severe = (Number(row.maxDaysOverdue) || 0) > 60;
                    const invoicesHref = `/pma?nav=invoices&subtab=byInvoiceNo&filter=overdue&client=${encodeURIComponent(row.clientName)}`;
                    return (
                      <tr key={row.clientId || row.clientName || idx} style={{ borderBottom: "1px solid #F1F5F9", background: idx % 2 === 0 ? "#FFFFFF" : "#FAFAFA" }}>
                        {!managedClient && (
                          <td style={{ padding: "8px 10px", fontWeight: "600", color: "#0F172A", whiteSpace: "nowrap" }}>
                            {row.clientName}
                          </td>
                        )}
                        <td style={{ padding: "8px 10px", textAlign: "right", fontWeight: "700", color: "#1E293B", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                          {row.count}
                        </td>
                        <td style={{ padding: "8px 10px", textAlign: "right", whiteSpace: "nowrap" }}>
                          <span
                            style={{
                              display: "inline-block",
                              padding: "1px 7px",
                              borderRadius: "10px",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: "700",
                              background: severe ? "#FEF2F2" : "#FFFBEB",
                              color: severe ? "#B91C1C" : "#B45309",
                              border: `1px solid ${severe ? "#FECACA" : "#FDE68A"}`,
                            }}
                          >
                            {row.maxDaysOverdue}d
                          </span>
                        </td>
                        <td style={{ padding: "8px 10px", textAlign: "right", color: "#334155", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                          {formatHomeMoney(row.netAmountDue, row.currencySymbol, row.thousandsSeparator)}
                        </td>
                        <td style={{ padding: "8px 10px", textAlign: "right", fontWeight: "700", color: "#0F172A", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                          {formatHomeMoney(row.grossAmountDue, row.currencySymbol, row.thousandsSeparator)}
                        </td>
                        <td style={{ padding: "8px 10px", textAlign: "right", whiteSpace: "nowrap" }}>
                          <a
                            href={invoicesHref}
                            className="triage-btn"
                            onClick={(e) => {
                              if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
                                e.preventDefault();
                                onGoToClientOverdueInvoices?.(row.clientName);
                              }
                            }}
                            style={{
                              background: "#F1F5F9",
                              color: "#0047AB",
                              border: "1px solid #CBD5E1",
                              borderRadius: "4px",
                              padding: "3px 8px",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: "600",
                              textDecoration: "none",
                              display: "inline-block",
                            }}
                          >
                            View →
                          </a>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                {overdueClientRows.length > 1 && (
                  <tfoot>
                    <tr style={{ background: "#F8FAFC", borderTop: "1px solid #CBD5E1", fontWeight: "700", color: "#0F172A" }}>
                      {!managedClient && <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>Total ({overdueClientRows.length} clients)</td>}
                      <td style={{ padding: "8px 10px", textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>{overdueTotals.count}</td>
                      <td style={{ padding: "8px 10px", textAlign: "right", color: "#94A3B8" }}>—</td>
                      {overdueTotals.singleCurrency ? (
                        <>
                          <td style={{ padding: "8px 10px", textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                            {formatHomeMoney(overdueTotals.net, overdueTotals.symbol, overdueTotals.sep)}
                          </td>
                          <td style={{ padding: "8px 10px", textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                            {formatHomeMoney(overdueTotals.gross, overdueTotals.symbol, overdueTotals.sep)}
                          </td>
                        </>
                      ) : (
                        <td colSpan={2} style={{ padding: "8px 10px", textAlign: "right", color: "#64748B", fontWeight: "500", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                          Mixed currencies
                        </td>
                      )}
                      <td style={{ padding: "8px 10px" }} />
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          )}
        </div>

        {/* 2B. Stale pipeline summary */}
        <div
          style={{
            background: "#FFFFFF",
            borderRadius: "12px",
            border: "1px solid #E2E8F0",
            padding: "20px 22px",
            boxShadow: "0 1px 3px rgba(0,0,0,0.04)",
            display: "flex",
            flexDirection: "column",
            gap: "12px",
            minWidth: 0,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px", flexWrap: "wrap" }}>
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <h2 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700", color: "#0F172A" }}>
                  Stale pipeline
                </h2>
                {staleTotals.count > 0 && (
                  <span style={{ background: "#FEF3C7", color: "#B45309", border: "1px solid #FCD34D", padding: "1px 8px", borderRadius: "12px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700" }}>
                    {staleTotals.count} {staleTotals.count === 1 ? "job" : "jobs"}
                  </span>
                )}
              </div>
              <p style={{ margin: "4px 0 0 0", fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748B" }}>
                Active pipeline jobs whose start date has passed.
              </p>
            </div>
            {typeof onRefreshOperationalSummaries === "function" && (
              <button
                type="button"
                className="triage-btn"
                onClick={() => onRefreshOperationalSummaries("stale")}
                disabled={stalePipelineLoading}
                style={{
                  background: "#F8FAFC",
                  color: "#475569",
                  border: "1px solid #CBD5E1",
                  borderRadius: "6px",
                  padding: "5px 10px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: "600",
                  cursor: stalePipelineLoading ? "wait" : "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                {stalePipelineLoading ? "Refreshing..." : "Refresh"}
              </button>
            )}
          </div>

          {stalePipelineError ? (
            <div style={{ background: "#FEF2F2", border: "1px solid #FECACA", borderRadius: "8px", padding: "12px 14px", color: "#991B1B", fontSize: "var(--pma-text-base, 13px)" }}>
              {stalePipelineError}
            </div>
          ) : stalePipelineLoading && !stalePipelineSummary ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "8px", padding: "6px 0" }}>
              {[1, 2, 3].map((idx) => (
                <Skeleton key={idx} width="100%" height="28px" borderRadius="6px" />
              ))}
            </div>
          ) : stalePipelineClientRows.length === 0 ? (
            <div style={{ background: "#F0FDF4", border: "1px solid #BBF7D0", borderRadius: "8px", padding: "12px 14px", color: "#166534", fontSize: "var(--pma-text-base, 13px)", display: "flex", alignItems: "center", gap: "8px" }}>
              <span style={{ fontWeight: "700" }}>✓</span>
              <span>
                {managedClient?.clientName
                  ? `No stale pipeline jobs for ${managedClient.clientName}.`
                  : "No stale pipeline jobs across your active clients."}
              </span>
            </div>
          ) : (
            <div style={{ overflowX: "auto", overflowY: "auto", maxHeight: "340px", border: "1px solid #E2E8F0", borderRadius: "8px", WebkitOverflowScrolling: "touch" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)", textAlign: "left" }}>
                <thead>
                  <tr style={{ background: "#F8FAFC", borderBottom: "1px solid #E2E8F0", color: "#475569", fontSize: "var(--pma-text-xs, 11px)", position: "sticky", top: 0, zIndex: 1 }}>
                    {!managedClient && <th style={{ padding: "8px 10px", fontWeight: "700", whiteSpace: "nowrap" }}>Client</th>}
                    <th style={{ padding: "8px 10px", fontWeight: "700", textAlign: "right", whiteSpace: "nowrap" }}>Stale jobs</th>
                    <th style={{ padding: "8px 10px", fontWeight: "700", textAlign: "right", whiteSpace: "nowrap" }}>Oldest</th>
                    <th style={{ padding: "8px 10px", fontWeight: "700", textAlign: "right", whiteSpace: "nowrap" }}>Weighted</th>
                    <th style={{ padding: "8px 10px", fontWeight: "700", textAlign: "right", whiteSpace: "nowrap" }}>Unweighted</th>
                    <th style={{ padding: "8px 10px", fontWeight: "700", textAlign: "right", whiteSpace: "nowrap" }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {stalePipelineClientRows.map((row, idx) => {
                    const severe = (Number(row.maxDaysPastStart) || 0) > 30;
                    const jobsHref = `/pma?nav=jobs&filter=stale_pipeline&client=${encodeURIComponent(row.clientName)}`;
                    return (
                      <tr key={row.clientId || row.clientName || idx} style={{ borderBottom: "1px solid #F1F5F9", background: idx % 2 === 0 ? "#FFFFFF" : "#FAFAFA" }}>
                        {!managedClient && (
                          <td style={{ padding: "8px 10px", fontWeight: "600", color: "#0F172A", whiteSpace: "nowrap" }}>
                            {row.clientName}
                          </td>
                        )}
                        <td style={{ padding: "8px 10px", textAlign: "right", fontWeight: "700", color: "#1E293B", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                          {row.count}
                        </td>
                        <td style={{ padding: "8px 10px", textAlign: "right", whiteSpace: "nowrap" }}>
                          <span
                            style={{
                              display: "inline-block",
                              padding: "1px 7px",
                              borderRadius: "10px",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: "700",
                              background: severe ? "#FEF2F2" : "#FFFBEB",
                              color: severe ? "#B91C1C" : "#B45309",
                              border: `1px solid ${severe ? "#FECACA" : "#FDE68A"}`,
                            }}
                          >
                            {row.maxDaysPastStart}d
                          </span>
                        </td>
                        <td style={{ padding: "8px 10px", textAlign: "right", fontWeight: "700", color: "#0F172A", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                          {formatHomeMoney(row.totalWeightedRevenue, row.currencySymbol, row.thousandsSeparator)}
                        </td>
                        <td style={{ padding: "8px 10px", textAlign: "right", color: "#64748B", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                          {formatHomeMoney(row.totalRevenue, row.currencySymbol, row.thousandsSeparator)}
                        </td>
                        <td style={{ padding: "8px 10px", textAlign: "right", whiteSpace: "nowrap" }}>
                          <a
                            href={jobsHref}
                            className="triage-btn"
                            onClick={(e) => {
                              if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
                                e.preventDefault();
                                onGoToClientStalePipeline?.(row.clientName);
                              }
                            }}
                            style={{
                              background: "#F1F5F9",
                              color: "#0047AB",
                              border: "1px solid #CBD5E1",
                              borderRadius: "4px",
                              padding: "3px 8px",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: "600",
                              textDecoration: "none",
                              display: "inline-block",
                            }}
                          >
                            View →
                          </a>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                {stalePipelineClientRows.length > 1 && (
                  <tfoot>
                    <tr style={{ background: "#F8FAFC", borderTop: "1px solid #CBD5E1", fontWeight: "700", color: "#0F172A" }}>
                      {!managedClient && <td style={{ padding: "8px 10px", whiteSpace: "nowrap" }}>Total ({stalePipelineClientRows.length} clients)</td>}
                      <td style={{ padding: "8px 10px", textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>{staleTotals.count}</td>
                      <td style={{ padding: "8px 10px", textAlign: "right", color: "#94A3B8" }}>—</td>
                      {staleTotals.singleCurrency ? (
                        <>
                          <td style={{ padding: "8px 10px", textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                            {formatHomeMoney(staleTotals.weighted, staleTotals.symbol, staleTotals.sep)}
                          </td>
                          <td style={{ padding: "8px 10px", textAlign: "right", whiteSpace: "nowrap", color: "#475569", fontVariantNumeric: "tabular-nums" }}>
                            {formatHomeMoney(staleTotals.unweighted, staleTotals.symbol, staleTotals.sep)}
                          </td>
                        </>
                      ) : (
                        <td colSpan={2} style={{ padding: "8px 10px", textAlign: "right", color: "#64748B", fontWeight: "500", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                          Mixed currencies
                        </td>
                      )}
                      <td style={{ padding: "8px 10px" }} />
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          )}
        </div>
      </div>

      {/* 3. Setup Section */}
      <div style={{ background: "#FFFFFF", borderRadius: "12px", border: "1px solid #E2E8F0", padding: "22px", marginBottom: "28px", boxShadow: "0 1px 3px rgba(0,0,0,0.04)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "16px", flexWrap: "wrap", gap: "10px" }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <h2 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700", color: "#0F172A" }}>
                Setup status
              </h2>
              {clientsPendingSetup.length > 0 && (
                <span style={{ background: "#FEF3C7", color: "#B45309", border: "1px solid #FCD34D", padding: "1px 8px", borderRadius: "12px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700" }}>
                  {clientsPendingSetup.length} pending
                </span>
              )}
            </div>
            <p style={{ margin: "4px 0 0 0", fontSize: "var(--pma-text-base, 13px)", color: "#64748B" }}>
              Clients that are in setup mode or have missing tool connections.
            </p>
          </div>


          <a
            href={managedClient?.clientName ? `/pma?nav=setup&client=${encodeURIComponent(managedClient.clientName)}` : "/pma?nav=setup"}
            className="triage-btn"
            onClick={(e) => {
              if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
                e.preventDefault();
                onGoToSetup && onGoToSetup();
              }
            }}
            style={{
              background: "#F1F5F9",
              color: "#334155",
              border: "1px solid #CBD5E1",
              borderRadius: "6px",
              padding: "6px 12px",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: "600",
              cursor: "pointer",
              textDecoration: "none",
              display: "inline-block"
            }}
          >
            Manage client setup →
          </a>
        </div>

        {integrationsLoading ? (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: "12px" }}>
            {[1, 2, 3].map((card) => (
              <div
                key={card}
                style={{
                  background: "#f8fafc",
                  border: "1px solid #f1f5f9",
                  borderRadius: "8px",
                  padding: "16px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "12px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <Skeleton width="110px" height="14px" />
                  <Skeleton width="75px" height="16px" borderRadius="4px" />
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                  <Skeleton width="85%" height="12px" />
                  <Skeleton width="65%" height="12px" />
                </div>
                <Skeleton width="100%" height="32px" borderRadius="6px" style={{ marginTop: "4px" }} />
              </div>
            ))}
          </div>
        ) : clientsPendingSetup.length === 0 ? (
          <div style={{ background: "#F0FDF4", border: "1px solid #BBF7D0", borderRadius: "8px", padding: "14px 16px", color: "#166534", fontSize: "var(--pma-text-base, 13.5px)", display: "flex", alignItems: "center", gap: "10px" }}>
            <span style={{ fontSize: "var(--pma-text-lg, 16px)", fontWeight: "bold" }}>✓</span>
            <span>All clients are fully set up.</span>
          </div>
        ) : (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: "12px" }}>
            {clientsPendingSetup.map((c) => {
              const statusObj = clientIntegrationsMap[c.clientName.toLowerCase()] || {};
              const accTool = statusObj.accountingTool || "None";
              const crmTool = statusObj.crmTool || "None";
              const isSetupMode = Boolean(statusObj.setupMode || statusObj.isSetupMode);
              const crmInfo = resolveCrmStatus(crmTool, statusObj);
              const accHealthy = Boolean(
                statusObj.accountingStatus?.connected &&
                !statusObj.accountingStatus?.reconnectRequired &&
                statusObj.accountingStatus?.status !== "reconnect_required"
              );

              return (
                <div
                  key={c.clientName}
                  style={{
                    background: "#FFFBEB",
                    border: "1px solid #FDE68A",
                    borderRadius: "8px",
                    padding: "14px 16px",
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                    gap: "10px",
                  }}
                >
                  <div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "6px", marginBottom: "6px" }}>
                      <span style={{ fontWeight: "700", fontSize: "var(--pma-text-md, 14px)", color: "#78350F" }}>
                        {c.clientName}
                      </span>
                      {isSetupMode && (
                        <span style={{ background: "#FEF3C7", color: "#B45309", border: "1px solid #FCD34D", padding: "1px 6px", borderRadius: "4px", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: "700" }}>
                          Setup mode
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#92400E", lineHeight: "1.5" }}>
                      <div>Accounting: {formatAccountingToolDisplay(accTool)} {accHealthy ? "● Connected" : accTool !== "None" ? "○ Needs connection" : ""}</div>
                      <div>
                        CRM: {crmInfo.displayCrm !== "None" ? crmInfo.displayCrm : "None"}{" "}
                        {crmInfo.hasCrm
                          ? (crmInfo.isHealthy ? "● Connected" : "○ Needs connection")
                          : ""}
                      </div>
                    </div>
                  </div>

                  <a
                    href={`/pma?nav=setup&client=${encodeURIComponent(c.clientName)}`}
                    className="triage-btn"
                    onClick={(e) => {
                      if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
                        e.preventDefault();
                        onGoToSetup && onGoToSetup(c.clientName);
                      }
                    }}
                    style={{
                      background: "#FFFFFF",
                      color: "#92400E",
                      border: "1px solid #FCD34D",
                      borderRadius: "6px",
                      padding: "6px 12px",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: "600",
                      cursor: "pointer",
                      textAlign: "center",
                      textDecoration: "none",
                      display: "inline-block"
                    }}
                  >
                    Open in setup →
                  </a>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 4. Client Summary Section */}
      <div style={{ background: "#FFFFFF", borderRadius: "12px", border: "1px solid #E2E8F0", padding: "22px", boxShadow: "0 1px 3px rgba(0,0,0,0.04)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "16px", flexWrap: "wrap", gap: "12px" }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <h2 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700", color: "#0F172A" }}>
                Client summary
              </h2>
              <span style={{ background: "#F1F5F9", color: "#475569", border: "1px solid #CBD5E1", padding: "1px 8px", borderRadius: "12px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700" }}>
                {authorizedClients.length} clients
              </span>
            </div>
            <p style={{ margin: "4px 0 0 0", fontSize: "var(--pma-text-base, 13px)", color: "#64748B" }}>
              Overview of all clients, active alerts, and integrations status.
            </p>
          </div>

          {/* Client Search */}
          <div style={{ minWidth: "220px" }}>
            <DeferredSearchInput
              type="text"
              placeholder="Search clients..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              showClearButton
              style={{
                width: "100%",
                padding: "7px 12px",
                fontSize: "var(--pma-text-input, 13px)",
                borderRadius: "6px",
                border: "1px solid #CBD5E1",
                outline: "none",
                boxSizing: "border-box",
                fontFamily: "inherit",
              }}
            />
          </div>
        </div>

        {/* Compact Table */}
        <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-sm, 12.5px)", textAlign: "left" }}>
            <thead>
              <tr style={{ background: "#F8FAFC", borderBottom: "1px solid #E2E8F0", color: "#475569", fontSize: "var(--pma-text-xs, 11.5px)", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                <th style={{ padding: "10px 14px", fontWeight: "700" }}>Client</th>
                <th style={{ padding: "10px 14px", fontWeight: "700" }}>Setup status</th>
                <th style={{ padding: "10px 14px", fontWeight: "700" }}>Active alerts</th>
                <th style={{ padding: "10px 14px", fontWeight: "700" }}>Integrations</th>
                <th style={{ padding: "10px 14px", fontWeight: "700", textAlign: "right" }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filteredClients.length === 0 ? (
                <tr>
                  <td colSpan={5} style={{ padding: "24px", textAlign: "center", color: "#94A3B8" }}>
                    No clients match your filter.
                  </td>
                </tr>
              ) : (
                filteredClients.map((client) => {
                  const statusObj = clientIntegrationsMap[client.clientName.toLowerCase()] || {};
                  const isSetup = Boolean(statusObj.setupMode || statusObj.isSetupMode);
                  const alertCount = clientAlertCounts[client.clientName] || 0;
                  const accTool = statusObj.accountingTool || "None";
                  const crmTool = statusObj.crmTool || "None";
                  const accHealthy = Boolean(
                    statusObj.accountingStatus?.connected &&
                    !statusObj.accountingStatus?.reconnectRequired &&
                    statusObj.accountingStatus?.status !== "reconnect_required"
                  );
                  const crmInfo = resolveCrmStatus(crmTool, statusObj);

                  return (
                    <tr
                      key={client.clientName}
                      style={{
                        borderBottom: "1px solid #F1F5F9",
                        transition: "background 0.1s ease",
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.background = "#F8FAFC"; }}
                      onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
                    >
                      {/* Client Name */}
                      <td style={{ padding: "10px 14px", fontWeight: "600", color: "#0F172A" }}>
                        <span>{client.clientName}</span>
                        {isTestClientRecord(client) && (
                          <span
                            title="Test environment client — excluded from production KPI totals"
                            style={{
                              marginLeft: "7px",
                              padding: "1px 6px",
                              borderRadius: "4px",
                              fontSize: "var(--pma-text-2xs, 10px)",
                              fontWeight: "700",
                              background: "#F1F5F9",
                              color: "#64748B",
                              border: "1px solid #CBD5E1",
                              verticalAlign: "middle",
                            }}
                          >
                            Test
                          </span>
                        )}
                      </td>

                      {/* Setup status */}
                      <td style={{ padding: "10px 14px" }}>
                        {isSetup ? (
                          <span
                            style={{
                              display: "inline-block",
                              padding: "2px 8px",
                              borderRadius: "12px",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: "700",
                              background: "#FEF3C7",
                              color: "#B45309",
                              border: "1px solid #FCD34D",
                            }}
                          >
                            Setup mode
                          </span>
                        ) : (
                          <span
                            style={{
                              display: "inline-block",
                              padding: "2px 8px",
                              borderRadius: "12px",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: "700",
                              background: "#DCFCE7",
                              color: "#15803D",
                              border: "1px solid #86EFAC",
                            }}
                          >
                            ● Live
                          </span>
                        )}
                      </td>

                      {/* Active Alerts */}
                      <td style={{ padding: "10px 14px" }}>
                        {alertCount > 0 ? (
                          <button
                            type="button"
                            className="triage-btn"
                            onClick={() => onSelectClientAlerts && onSelectClientAlerts(client.clientName)}
                            title="Click to view alerts for this client"
                            style={{
                              background: "#FEE2E2",
                              color: "#DC2626",
                              border: "1px solid #FCA5A5",
                              borderRadius: "12px",
                              padding: "2px 9px",
                              fontSize: "var(--pma-text-xs, 11.5px)",
                              fontWeight: "700",
                              cursor: "pointer",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "4px",
                            }}
                          >
                            <span>{alertCount}</span>
                            <span style={{ fontSize: "var(--pma-text-2xs, 10px)" }}>{alertCount === 1 ? "alert" : "alerts"} →</span>
                          </button>
                        ) : (
                          <span style={{ color: "#94A3B8", fontSize: "var(--pma-text-sm, 12px)" }}>0 alerts</span>
                        )}
                      </td>

                      {/* Integrations Status */}
                      <td style={{ padding: "10px 14px" }}>
                        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center" }}>
                          {/* Accounting badge */}
                          {accTool !== "None" ? (
                            <span
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "4px",
                                padding: "2px 7px",
                                borderRadius: "4px",
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: "600",
                                background: accHealthy ? "#ECFDF5" : "#FEF2F2",
                                color: accHealthy ? "#047857" : "#B91C1C",
                                border: `1px solid ${accHealthy ? "#A7F3D0" : "#FECACA"}`,
                              }}
                              title={`Accounting: ${formatAccountingToolDisplay(accTool)} (${accHealthy ? "Connected" : "Disconnected"})`}
                            >
                              <span>{accHealthy ? "●" : "○"}</span>
                              <span>{formatAccountingToolDisplay(accTool)}</span>
                            </span>
                          ) : (
                            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#94A3B8" }}>No accounting</span>
                          )}

                          {/* CRM badge */}
                          {crmInfo.hasCrm ? (
                            <span
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "4px",
                                padding: "2px 7px",
                                borderRadius: "4px",
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: "600",
                                background: crmInfo.isHealthy ? "#ECFDF5" : "#FEF2F2",
                                color: crmInfo.isHealthy ? "#047857" : "#B91C1C",
                                border: `1px solid ${crmInfo.isHealthy ? "#A7F3D0" : "#FECACA"}`,
                              }}
                              title={`CRM: ${crmInfo.displayCrm} (${crmInfo.isHealthy ? "Connected" : "Disconnected"})`}
                            >
                              <span>{crmInfo.isHealthy ? "●" : "○"}</span>
                              <span>{crmInfo.displayCrm}</span>
                            </span>
                          ) : null}
                        </div>
                      </td>

                      {/* Actions */}
                      <td style={{ padding: "10px 14px", textAlign: "right" }}>
                        <div style={{ display: "flex", gap: "6px", justifyContent: "flex-end" }}>
                          {alertCount > 0 && (
                            <a
                              href={`/pma/alerts?client=${encodeURIComponent(client.clientName)}`}
                              className="triage-btn"
                              onClick={(e) => {
                                if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
                                  e.preventDefault();
                                  onSelectClientAlerts && onSelectClientAlerts(client.clientName);
                                }
                              }}
                              style={{
                                background: "#F1F5F9",
                                color: "#0047AB",
                                border: "1px solid #CBD5E1",
                                borderRadius: "4px",
                                padding: "3px 8px",
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: "600",
                                cursor: "pointer",
                                textDecoration: "none",
                                display: "inline-block"
                              }}
                            >
                              Alerts
                            </a>
                          )}
                          <a
                            href={`/pma?nav=setup&client=${encodeURIComponent(client.clientName)}`}
                            className="triage-btn"
                            onClick={(e) => {
                              if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
                                e.preventDefault();
                                onGoToSetup && onGoToSetup(client.clientName);
                              }
                            }}
                            style={{
                              background: "#F8FAFC",
                              color: "#475569",
                              border: "1px solid #CBD5E1",
                              borderRadius: "4px",
                              padding: "3px 8px",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: "600",
                              cursor: "pointer",
                              textDecoration: "none",
                              display: "inline-block"
                            }}
                          >
                            Setup
                          </a>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
