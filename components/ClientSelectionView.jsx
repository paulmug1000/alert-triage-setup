import React from "react";
import Spinner from "./Spinner";
import Skeleton, { PmaAlertsSkeleton } from "./Skeleton";
import { useTriage } from "../contexts/TriageContext";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useAuth } from "../hooks/useAuth";
import {
  isUserAuthorizedForClient,
  ADMIN_ONLY_FLAG_KEYS,
  ADMIN_ONLY_PROACTIVE_TYPES,
  ACTIONABLE_ALERT_TYPE_ORDER,
  INFO_ALERT_TYPE_ORDER,
  PROACTIVE_ALERT_TYPE_ORDER,
  compareAlertTypesByOrder,
  countAssignedActiveIds,
  computeClientVisibleAlertCount,
  ALERT_PRIORITY_TIERS,
  ALERT_PRIORITY_META,
  getAlertPriorityTier,
} from "../utils/helpers";

export default function ClientSelectionView({
  styles,
  isLoading,
  error,
  getFlagName,
  PROACTIVE_TYPE_LABELS,
  setScreen,
  loadIgnoredAlerts,
  user,
  managedClient,
  onClearManagedClient,
  isSingleClientUser = false,
  topTabsBar = null,
}) {
  const auth = useAuth();
  const currentUser = user || auth.user;
  const isAdmin = !!(currentUser?.isAdmin || currentUser?.role === "Admin");
  const [debugAction, setDebugAction] = React.useState(null);
  const [searchQuery, setSearchQuery] = React.useState("");
  const [priorityFilter, setPriorityFilter] = React.useState("all");

  React.useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 768px) and (orientation: portrait)");
    const resetIfPortrait = (matches) => {
      if (matches) {
        setSearchQuery("");
        setPriorityFilter("all");
      }
    };
    resetIfPortrait(mq.matches);
    const handleChange = (e) => resetIfPortrait(e.matches);
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", handleChange);
      return () => mq.removeEventListener("change", handleChange);
    }
    if (typeof mq.addListener === "function") {
      mq.addListener(handleChange);
      return () => mq.removeListener(handleChange);
    }
  }, []);

  const isFlagVisible = (flagKey) => isAdmin || !ADMIN_ONLY_FLAG_KEYS.has(flagKey);
  const isProactiveVisible = (alertType) => isAdmin || !ADMIN_ONLY_PROACTIVE_TYPES.has(alertType);

  const {
    refreshStatus, acceptError, clientsWithFlags, proactiveAlerts,
    proactiveCountsByClient, proactiveLoadedAt, triageComplete, selectingClient,
    selectClient, reloadFromCache, refreshTriage
  } = useTriage();

  let authorizedClientsWithFlags = (clientsWithFlags || []).filter(c =>
    isUserAuthorizedForClient(currentUser, c.clientName)
  );
  if (managedClient?.clientName) {
    authorizedClientsWithFlags = authorizedClientsWithFlags.filter(c =>
      c.clientName?.toLowerCase() === managedClient.clientName.toLowerCase()
    );
  }

  let authorizedProactiveAlerts = (proactiveAlerts || []).filter(a =>
    isUserAuthorizedForClient(currentUser, a.clientName) && isProactiveVisible(a.alertType)
  );
  if (managedClient?.clientName) {
    authorizedProactiveAlerts = authorizedProactiveAlerts.filter(a =>
      a.clientName?.toLowerCase() === managedClient.clientName.toLowerCase()
    );
  }

  const authorizedProactiveCountsByClient = Object.fromEntries(
    Object.entries(
      (authorizedProactiveAlerts || []).reduce((acc, a) => {
        acc[a.clientName] = (acc[a.clientName] || 0) + 1;
        return acc;
      }, {})
    ).filter(([name]) => isUserAuthorizedForClient(currentUser, name))
  );

  const {
    allClientsMap, assignedByClient, assignedAppIds, showDebugPanel, setShowDebugPanel,
    debugClientName, setDebugClientName, runDebug, debugLoading, setDebugLoading,
    setDebugResult, debugResult
  } = useAppGlobals();
  const EXPENSE_DISCR_KEYS = new Set(["contractorsDashboardDiscr", "passThroughDashboardDiscr", "expenseDashboardDiscr"]);

  const getValidAssignedCounts = (client) => {
    if (!client) {
      return {
        hasScopedExpenses: false,
        validContrExp: 0,
        validPtExp: 0,
        validLegacyExp: 0,
        validAssignedInv: 0,
      };
    }
    const cName = client.clientName || "";
    const hasScopedExpenses =
      Array.isArray(client.activeContractorExpenseIds) || Array.isArray(client.activePassThroughExpenseIds);
    return {
      hasScopedExpenses,
      validContrExp: countAssignedActiveIds(client.activeContractorExpenseIds || [], cName, assignedByClient, assignedAppIds),
      validPtExp: countAssignedActiveIds(client.activePassThroughExpenseIds || [], cName, assignedByClient, assignedAppIds),
      validLegacyExp: countAssignedActiveIds(client.activeExpenseIds || [], cName, assignedByClient, assignedAppIds),
      validAssignedInv: countAssignedActiveIds(client.activeInvoiceIds || [], cName, assignedByClient, assignedAppIds),
    };
  };

  const getClientFlagAdjustedCount = (client, key, assignedState) => {
    let count = client?.alertCounts?.[key] || 0;
    if (key === "contractorsDashboardDiscr") {
      if (assignedState.hasScopedExpenses) {
        return Math.max(0, count - assignedState.validContrExp);
      }
      const deduct = Math.min(count, assignedState.remLegacyExp);
      assignedState.remLegacyExp -= deduct;
      return count - deduct;
    }
    if (key === "passThroughDashboardDiscr") {
      if (assignedState.hasScopedExpenses) {
        return Math.max(0, count - assignedState.validPtExp);
      }
      const deduct = Math.min(count, assignedState.remLegacyExp);
      assignedState.remLegacyExp -= deduct;
      return count - deduct;
    }
    if (key === "expenseDashboardDiscr") {
      const deduct = Math.min(count, assignedState.remLegacyExp);
      assignedState.remLegacyExp -= deduct;
      return count - deduct;
    }
    if (key === "invoiceDashboardDiscr") {
      return Math.max(0, count - assignedState.validAssignedInv);
    }
    return count;
  };

  const totalAlertsCount = authorizedClientsWithFlags.reduce((total, c) => {
    return (
      total +
      computeClientVisibleAlertCount(c, {
        assignedByClient,
        assignedAppIds,
        isAdmin,
        adminOnlyFlagKeys: ADMIN_ONLY_FLAG_KEYS,
      })
    );
  }, 0) + authorizedProactiveAlerts.length;

  const debugPanel = isAdmin && showDebugPanel ? (
    <div style={{ marginTop: "16px", padding: "16px", background: "#1a1a2e", borderRadius: "6px", color: "#e0e0e0" }}>
      <div style={{ fontSize: "13px", fontWeight: "700", marginBottom: "10px", color: "#7dd3fc" }}>🔍 Triage state debugger</div>
      <div style={{ display: "flex", gap: "8px", marginBottom: "10px" }}>
        <input value={debugClientName} onChange={e => setDebugClientName(e.target.value)}
          placeholder="Client name (blank = all)"
          style={{ flex: 1, fontSize: "12px", padding: "6px 8px", borderRadius: "4px", border: "1px solid #444", background: "#2d2d4e", color: "#e0e0e0" }} />
        <button className="triage-btn" onClick={async () => {
          setDebugAction("run");
          try { await runDebug(); } finally { setDebugAction(null); }
        }} disabled={debugLoading}
          style={{ background: "#0066cc", color: "white", border: "none", borderRadius: "4px", padding: "6px 14px", fontSize: "12px", cursor: debugLoading ? "default" : "pointer", display: "inline-flex", alignItems: "center", gap: "5px" }}>
          {(debugLoading && (!debugAction || debugAction === "run")) ? <><Spinner size={11} color="#fff" /> Running...</> : "Run"}
        </button>
        <button className="triage-btn" onClick={async () => {
          setDebugAction("dedupe");
          setDebugLoading(true);
          try {
            const res = await fetch("/api/triage", {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "cleanup_alert_memory" })
            });
            setDebugResult(await res.json());
          } catch (e) { setDebugResult({ error: e.message }); }
          finally { setDebugLoading(false); setDebugAction(null); }
        }} disabled={debugLoading}
          style={{ background: "#dc2626", color: "white", border: "none", borderRadius: "4px", padding: "6px 10px", fontSize: "12px", cursor: debugLoading ? "default" : "pointer", display: "inline-flex", alignItems: "center", gap: "5px" }}>
          {debugAction === "dedupe" ? <><Spinner size={11} color="#fff" /> Deduping...</> : "🧹 Dedupe"}
        </button>
        <button className="triage-btn" onClick={async () => {
          setDebugAction("rehash");
          setDebugLoading(true);
          try {
            const res = await fetch("/api/triage", {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "rehash_alert_memory" })
            });
            setDebugResult(await res.json());
          } catch (e) { setDebugResult({ error: e.message }); }
          finally { setDebugLoading(false); setDebugAction(null); }
        }} disabled={debugLoading}
          style={{ background: "#0369a1", color: "white", border: "none", borderRadius: "4px", padding: "6px 10px", fontSize: "12px", cursor: debugLoading ? "default" : "pointer", display: "inline-flex", alignItems: "center", gap: "5px" }}>
          {debugAction === "rehash" ? <><Spinner size={11} color="#fff" /> Rehashing...</> : "🔄 Rehash"}
        </button>
      </div>
      {debugResult && (
        <pre style={{ fontSize: "11px", color: "#a0e0a0", overflow: "auto", maxHeight: "400px", margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-all" }}>
          {JSON.stringify(debugResult, null, 2)}
        </pre>
      )}
    </div>
  ) : null;

  // State 1: All alerts have been resolved
  if (totalAlertsCount === 0 && proactiveLoadedAt > 0 && !isLoading) {
    return (
      <div className="pma-page-container" style={styles.container}>
        <div style={styles.header}>
          <h1 style={styles.title}>Alerts{managedClient ? ` — ${managedClient.clientName}` : ""}</h1>
          <p style={styles.subtitle}>
            {managedClient ? `All alerts for ${managedClient.clientName} have been resolved` : "All alerts have been resolved"}
          </p>
        </div>
        {topTabsBar}
        <div style={styles.card}>
          {error && <div style={styles.errorBanner}>{error}</div>}
          <div style={styles.successBanner}>
            ✓ {managedClient ? `No outstanding alerts for ${managedClient.clientName}` : "No outstanding alerts"}
          </div>
          <div style={{ display: "flex", gap: "8px", marginTop: "16px" }}>
            <button className="triage-btn" onClick={(e) => { e.currentTarget.blur(); reloadFromCache(false); }} disabled={isLoading} style={{ ...styles.buttonSecondary, opacity: isLoading ? 0.5 : 1, display: "inline-flex", alignItems: "center", gap: "6px" }}>
              {isLoading && !refreshStatus ? <><Spinner size={12} /> Reloading...</> : "⚡ Reload"}
            </button>
            {isAdmin && (
              <button className="triage-btn" onClick={() => refreshTriage(true)} disabled={isLoading} style={{ ...styles.buttonSecondary, opacity: isLoading ? 0.5 : 1, display: "inline-flex", alignItems: "center", gap: "6px" }}>
                {isLoading ? <><Spinner size={12} />{refreshStatus || "Refreshing..."}</> : "↻ Refresh"}
              </button>
            )}
            {isAdmin && (
              <button className="triage-btn" onClick={() => setShowDebugPanel(v => !v)} style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "5px 10px", color: "#888" }}>
                🔍 Debug
              </button>
            )}
            {!isSingleClientUser && managedClient && onClearManagedClient && (
              <button className="triage-btn" onClick={onClearManagedClient} style={{ ...styles.buttonSecondary }}>
                ← View all clients
              </button>
            )}
          </div>
          {debugPanel}
        </div>
      </div>
    );
  }

  // State 2: Checking for alerts (never trap users in an infinite skeleton if load failed or triageComplete finished)
  if (totalAlertsCount === 0 && proactiveLoadedAt === 0 && !isLoading && !error && !triageComplete) {
    return <PmaAlertsSkeleton />;
  }

  if (totalAlertsCount === 0 && !isLoading && (error || triageComplete)) {
    return (
      <div className="pma-page-container" style={styles.container}>
        <div style={styles.header}>
          <h1 style={styles.title}>Alerts{managedClient ? ` — ${managedClient.clientName}` : ""}</h1>
          <p style={styles.subtitle}>
            {error ? "Could not load alerts right now" : (managedClient ? `No outstanding alerts for ${managedClient.clientName}` : "No outstanding alerts")}
          </p>
        </div>
        {topTabsBar}
        <div style={styles.card}>
          {acceptError && <div style={styles.errorBanner}>{acceptError}</div>}
          {error ? (
            <div style={styles.errorBanner}>{error}</div>
          ) : (
            <div style={styles.successBanner}>
              ✓ {managedClient ? `No outstanding alerts for ${managedClient.clientName}` : "No outstanding alerts"}
            </div>
          )}
          <div style={{ display: "flex", gap: "8px", marginTop: "16px", flexWrap: "wrap" }}>
            <button
              className="triage-btn"
              onClick={(e) => { e.currentTarget.blur(); reloadFromCache(false); }}
              disabled={isLoading}
              style={{ ...styles.buttonSecondary, opacity: isLoading ? 0.5 : 1, display: "inline-flex", alignItems: "center", gap: "6px" }}
            >
              {isLoading && !refreshStatus ? <><Spinner size={12} /> Reloading...</> : "Reload alerts"}
            </button>
            {isAdmin && (
              <button
                className="triage-btn"
                onClick={() => refreshTriage(true)}
                disabled={isLoading}
                style={{ ...styles.buttonSecondary, opacity: isLoading ? 0.5 : 1, display: "inline-flex", alignItems: "center", gap: "6px" }}
              >
                {isLoading ? <><Spinner size={12} />{refreshStatus || "Refreshing..."}</> : "↻ Refresh"}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  // State 3: Main Alerts List
  return (
    <div className="pma-page-container" style={styles.container}>
      <div style={styles.header}>
        <h1 style={styles.title}>Alerts{managedClient ? ` — ${managedClient.clientName}` : ""}</h1>
        <p style={styles.subtitle}>
          {managedClient
            ? `${totalAlertsCount} alert${totalAlertsCount !== 1 ? "s" : ""} requiring attention for ${managedClient.clientName}`
            : `Select a client to review alert details (${totalAlertsCount} total)`}
        </p>
      </div>

      {topTabsBar}

      <div style={styles.card}>

        {acceptError && <div style={styles.errorBanner}>{acceptError}</div>}
        {error && <div style={styles.errorBanner}>{error}</div>}

        {isLoading ? (
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "14px", color: "#64748b", fontSize: "13px", fontFamily: "var(--font-pulse-sans)" }}>
              <span
                style={{
                  display: "inline-block",
                  width: "14px",
                  height: "14px",
                  border: "2px solid #cbd5e1",
                  borderTopColor: "#0047AB",
                  borderRadius: "50%",
                  animation: "pulse-spin 0.8s linear infinite",
                }}
              />
              <span>{refreshStatus || "Updating alerts..."}</span>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
              {[
                { nameW: "150px", lines: ["240px", "190px"] },
                { nameW: "180px", lines: ["280px", "210px", "160px"] },
                { nameW: "130px", lines: ["220px"] },
                { nameW: "165px", lines: ["260px", "175px"] },
              ].map((c, idx) => (
                <div
                  key={idx}
                  style={{
                    padding: "16px 18px",
                    border: "1px solid #e2e8f0",
                    borderRadius: "6px",
                    background: "#f8fafc",
                    display: "flex",
                    flexDirection: "column",
                    gap: "8px",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                    <Skeleton width={c.nameW} height="16px" />
                    <Skeleton width="50px" height="15px" borderRadius="10px" />
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: "6px", marginTop: "2px" }}>
                    {c.lines.map((w, l) => (
                      <div key={l} style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                        <span style={{ color: "#94a3b8", fontSize: "14px", lineHeight: "1" }}>•</span>
                        <Skeleton className="pulse-skeleton-blue" width={w} height="13px" borderRadius="3px" />
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            {(() => {
              const proactiveOnlyNames = Object.keys(authorizedProactiveCountsByClient).filter(
                name => (authorizedProactiveCountsByClient[name] || 0) > 0 && !authorizedClientsWithFlags.some(c => c.clientName === name)
              );
              const combinedClientList = [
                ...authorizedClientsWithFlags,
                ...proactiveOnlyNames.map(name => {
                  let info = allClientsMap[name];
                  if (!info?.clientId && !info?.clientName) {
                    info = Object.values(allClientsMap || {}).find(c => c.clientName?.toLowerCase() === name.toLowerCase()) || {};
                  }
                  return { clientName: name, ...(info?.clientId ? { clientId: info.clientId } : {}), flags: {}, alertCounts: {} };
                }),
              ].filter(c => isUserAuthorizedForClient(currentUser, c.clientName));

              const preparedCards = combinedClientList.map((client) => {
                const assignedCounts = getValidAssignedCounts(client);
                const renderState = { ...assignedCounts, remLegacyExp: assignedCounts.validLegacyExp };

                const actionableLines = ACTIONABLE_ALERT_TYPE_ORDER
                  .filter(key => client.flags?.[key] && isFlagVisible(key))
                  .map(key => {
                    const count = getClientFlagAdjustedCount(client, key, renderState);
                    if (count === 0) return null;
                    const label = getFlagName(key, client.crmAlertSubTypes?.[key]);
                    return {
                      typeKey: key,
                      count,
                      tier: getAlertPriorityTier(key),
                      text: `${label} (${count} alert${count !== 1 ? "s" : ""})`,
                      isAdminOnly: ADMIN_ONLY_FLAG_KEYS.has(key),
                    };
                  })
                  .filter(Boolean);

                const infoLines = Object.entries(client.flags || {})
                  .filter(([key, val]) => val && isFlagVisible(key) && !ACTIONABLE_ALERT_TYPE_ORDER.includes(key) && (client.alertCounts?.[key] || 0) > 0)
                  .sort(([a], [b]) => compareAlertTypesByOrder(a, b, INFO_ALERT_TYPE_ORDER))
                  .map(([key]) => {
                    const count = client.alertCounts?.[key] || 0;
                    const label = getFlagName(key, client.crmAlertSubTypes?.[key]);
                    return {
                      typeKey: key,
                      count,
                      tier: getAlertPriorityTier(key),
                      text: `${label} (${count} alert${count !== 1 ? "s" : ""})`,
                      isAdminOnly: ADMIN_ONLY_FLAG_KEYS.has(key),
                    };
                  });

                const proactiveMap = (authorizedProactiveAlerts || []).filter(a => a.clientName === client.clientName).reduce((acc, a) => {
                  const typeKey = a.alertType || "unknown";
                  const label = PROACTIVE_TYPE_LABELS[typeKey] || typeKey || "Alert";
                  if (!acc[typeKey]) acc[typeKey] = { typeKey, label, count: 0, tier: getAlertPriorityTier(typeKey), isAdminOnly: ADMIN_ONLY_PROACTIVE_TYPES.has(a.alertType) };
                  acc[typeKey].count += 1;
                  return acc;
                }, {});

                const proactiveLines = Object.entries(proactiveMap)
                  .sort(([typeA], [typeB]) => compareAlertTypesByOrder(typeA, typeB, PROACTIVE_ALERT_TYPE_ORDER))
                  .map(([, info]) => ({
                    typeKey: info.typeKey,
                    count: info.count,
                    tier: info.tier,
                    text: `${info.label} (${info.count} alert${info.count !== 1 ? "s" : ""})`,
                    isAdminOnly: info.isAdminOnly,
                  }));

                const allLines = [...actionableLines, ...infoLines, ...proactiveLines];
                const priorityCounts = { action_required: 0, financial_check: 0, info: 0 };
                for (const line of allLines) {
                  priorityCounts[line.tier] = (priorityCounts[line.tier] || 0) + (Number(line.count) || 0);
                }
                return { client, allLines, priorityCounts };
              }).filter(entry => entry.allLines.length > 0);

              const tierGlobalCounts = { all: preparedCards.length, action_required: 0, financial_check: 0, info: 0 };
              for (const entry of preparedCards) {
                if (entry.priorityCounts.action_required > 0) tierGlobalCounts.action_required++;
                if (entry.priorityCounts.financial_check > 0) tierGlobalCounts.financial_check++;
                if (entry.priorityCounts.info > 0) tierGlobalCounts.info++;
              }

              const q = searchQuery.trim().toLowerCase();
              const visibleCards = preparedCards.filter((entry) => {
                if (priorityFilter !== "all" && (entry.priorityCounts[priorityFilter] || 0) === 0) return false;
                if (q) {
                  const hay = `${entry.client.clientName || ""} ${entry.allLines.map(l => l.text).join(" ")}`.toLowerCase();
                  if (!hay.includes(q)) return false;
                }
                return true;
              });

              return (
                <>
                  {preparedCards.length > 1 && (
                    <div className="pma-alerts-filter-bar" style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", paddingBottom: "8px", borderBottom: "1px solid #e2e8f0" }}>
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder="Filter by client or alert type..."
                        style={{ flex: "1 1 220px", maxWidth: "340px", fontSize: "13px", padding: "7px 10px", border: "1px solid #cbd5e1", borderRadius: "6px", backgroundColor: "#ffffff" }}
                      />
                      <div className="pma-client-filter-pills" style={{ display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center" }}>
                        {[
                          { key: "all", label: "All", count: tierGlobalCounts.all, bg: "#f1f5f9", color: "#334155", border: "#cbd5e1" },
                          ...ALERT_PRIORITY_TIERS.map((tierKey) => ({
                            key: tierKey,
                            label: ALERT_PRIORITY_META[tierKey].label,
                            count: tierGlobalCounts[tierKey],
                            bg: ALERT_PRIORITY_META[tierKey].bg,
                            color: ALERT_PRIORITY_META[tierKey].color,
                            border: ALERT_PRIORITY_META[tierKey].border,
                          })),
                        ].map((pill) => {
                          const isActive = priorityFilter === pill.key;
                          return (
                            <button
                              key={pill.key}
                              type="button"
                              className="pma-client-filter-pill"
                              onClick={() => setPriorityFilter(pill.key)}
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "5px",
                                fontSize: "12px",
                                fontWeight: isActive ? "700" : "500",
                                padding: "5px 10px",
                                borderRadius: "999px",
                                cursor: "pointer",
                                border: `1px solid ${isActive ? pill.color : "#e2e8f0"}`,
                                backgroundColor: isActive ? pill.bg : "#ffffff",
                                color: isActive ? pill.color : "#475569",
                              }}
                            >
                              {pill.key !== "all" && (
                                <span
                                  aria-hidden="true"
                                  style={{
                                    width: "6px",
                                    height: "6px",
                                    borderRadius: "50%",
                                    backgroundColor: pill.color,
                                    flexShrink: 0,
                                  }}
                                />
                              )}
                              {pill.label} ({pill.count})
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {visibleCards.length === 0 ? (
                    <div style={{ textAlign: "center", padding: "24px", color: "#64748b", fontSize: "13px" }}>
                      No clients match the selected filter.
                    </div>
                  ) : visibleCards.map(({ client, allLines, priorityCounts }, idx) => {
                    const hasManager = client.hasClientManager !== undefined
                      ? !!client.hasClientManager
                      : !!(allClientsMap[client.clientName]?.hasClientManager);

                    return (
                      <button
                        key={client.clientName || idx}
                        onClick={() => selectClient(client)}
                        className="triage-client-card pma-alert-card no-click-spinner"
                        disabled={selectingClient !== null}
                        style={{
                          ...styles.optionButton,
                          display: "block",
                          textAlign: "left",
                          padding: "16px",
                          border: `1px solid ${selectingClient === client.clientName ? "#2196f3" : "#ddd"}`,
                          borderRadius: "6px",
                          cursor: selectingClient !== null ? "wait" : "pointer",
                          backgroundColor: selectingClient === client.clientName ? "#e8f0fe" : "#f9f9f9",
                          width: "100%",
                          opacity: selectingClient !== null && selectingClient !== client.clientName ? 0.5 : 1,
                        }}
                      >
                        <div className="pma-alert-card-title pma-client-alert-header" style={{ width: "100%", fontWeight: "700", fontSize: "15px", marginBottom: "6px", display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px", color: "#0f172a" }}>
                          <span className="pma-client-alert-name" style={{ display: "inline-flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
                            {selectingClient === client.clientName && <Spinner size={13} />}
                            {client.clientName}
                          </span>
                          <span className="pma-client-tier-badges" style={{ display: "inline-flex", alignItems: "center", gap: "5px", flexWrap: "wrap", flexShrink: 0 }}>
                            {ALERT_PRIORITY_TIERS.filter((t) => priorityCounts[t] > 0).map((t) => {
                              const meta = ALERT_PRIORITY_META[t];
                              const fullLabel = `${priorityCounts[t]} ${meta.label.toLowerCase()}`;
                              return (
                                <span
                                  key={t}
                                  className="pma-client-tier-pill"
                                  title={fullLabel}
                                  aria-label={fullLabel}
                                  style={{
                                    fontSize: "10.5px",
                                    fontWeight: "600",
                                    padding: "1px 7px",
                                    borderRadius: "999px",
                                    backgroundColor: meta.bg,
                                    color: meta.color,
                                    border: `1px solid ${meta.border}`,
                                  }}
                                >
                                  {priorityCounts[t]}<span className="pma-client-tier-label"> {meta.label.toLowerCase()}</span>
                                </span>
                              );
                            })}
                          </span>
                        </div>
                        {allLines.map((lineItem, i) => (
                          <div key={i} className="pma-alert-card-line" style={{ fontSize: "12.5px", color: "#1976d2", marginBottom: "2px", display: "flex", alignItems: "center" }}>
                            <span>• {lineItem.text}</span>
                            {isAdmin && lineItem.isAdminOnly && hasManager && (
                              <span
                                title="Visible to Admins only"
                                style={{
                                  display: "inline-block",
                                  marginLeft: "6px",
                                  padding: "1px 5px",
                                  fontSize: "9px",
                                  fontWeight: "700",
                                  textTransform: "uppercase",
                                  letterSpacing: "0.4px",
                                  borderRadius: "10px",
                                  backgroundColor: "#f1f5f9",
                                  color: "#64748b",
                                  border: "1px solid #cbd5e1",
                                  lineHeight: "12px",
                                }}
                              >
                                Admin
                              </span>
                            )}
                          </div>
                        ))}
                      </button>
                    );
                  })}
                </>
              );
            })()}
          </div>
        )}

        <div style={{ marginTop: "20px", paddingTop: "16px", borderTop: "1px solid #eee", display: "flex", justifyContent: isAdmin ? "space-between" : "flex-end", alignItems: "center" }}>
          {isAdmin && (
            <button className="triage-btn"
              onClick={() => { setScreen("ignoredAlerts"); loadIgnoredAlerts(); }}
              style={styles.linkButton}
            >
              View ignored alerts →
            </button>
          )}
          <div style={{ display: "flex", gap: "8px" }}>
            {isAdmin && (
              <button className="triage-btn"
                onClick={() => setShowDebugPanel(v => !v)}
                style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "5px 10px", color: "#888" }}
              >
                🔍 Debug
              </button>
            )}
            <button className="triage-btn"
              onClick={(e) => { e.currentTarget.blur(); reloadFromCache(false); }}
              disabled={isLoading}
              style={{ ...styles.buttonSecondary, fontSize: "13px", padding: "6px 14px", opacity: isLoading ? 0.5 : 1, display: "inline-flex", alignItems: "center", gap: "6px" }}
              title="Pull latest data from cache"
            >
              {isLoading && !refreshStatus ? <><Spinner size={12} /> Reloading...</> : "⚡ Reload"}
            </button>
            {isAdmin && (
              <button className="triage-btn"
                onClick={() => refreshTriage(true)}
                disabled={isLoading}
                style={{ ...styles.buttonSecondary, fontSize: "13px", padding: "6px 14px", opacity: isLoading ? 0.5 : 1, display: "inline-flex", alignItems: "center", gap: "6px" }}
                title="Run full alert sweep"
              >
                {isLoading ? <><Spinner size={12} />{refreshStatus || "Refreshing..."}</> : "↻ Refresh"}
              </button>
            )}
          </div>
        </div>

        {debugPanel}
      </div>

    </div>
  );
}