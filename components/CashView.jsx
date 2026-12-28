import React, { useState, useEffect, useCallback, useRef } from "react";
import dynamic from "next/dynamic";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import EditClientSelector from "./EditClientSelector";
import CashflowView from "./portal/CashflowView";
import { PmaCashSkeleton } from "./Skeleton";
import { PulseNotesProvider } from "../contexts/PulseNotesContext";
import { PulseCompareProvider } from "../contexts/PulseCompareContext";
import { PortalJobModalProvider } from "../contexts/PortalJobModalContext";
import PmaJobModalHost from "./jobs/PmaJobModalHost";
import { subscribeClientDataChanged, doesSyncEventMatchClient } from "../utils/clientDataSync";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { hydratePortalKeyDataPayload } from "../utils/portalPayloadCompact";

const CashEditView = dynamic(() => import("./CashEditView"), {
  ssr: false,
  loading: () => <PmaCashSkeleton standalone showKpis={false} containerVariant="standard" title="Cash" />,
});

export function unwrapPortalKeyData(payload) {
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

/**
 * Unified PMA Cash container (`Data -> Cash`).
 * Renders the shared `CashflowView` with full Admin / ClientManager controls
 * (composable adjustments, timing shifts, recurring schedules, actual tax bills,
 * reserve thresholds, 13-week treasury view, and per-bank closing balances).
 * System Admins retain an explicit "Grid diagnostics" toggle to inspect the
 * raw 76-row grid when needed.
 */
export default function CashView({
  allOutgoingsClients = [],
  styles,
  managedClient,
  onClearManagedClient,
  initialClient,
  onSelectClient,
}) {
  const { user } = useAuth();
  const isReadOnly = Boolean(user?.isReadOnly);
  const isSysAdmin = Boolean(
    user && !isReadOnly && (user.isAdmin || user.role === "Admin")
  );
  const {
    getCachedClientData,
    setCachedClientData,
    invalidateCachedClientData,
    pauseBackgroundPreload,
    resumeBackgroundPreload,
    resolveClientCacheKey,
  } = useAppGlobals();

  const getClientId = useCallback(
    (c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()),
    [resolveClientCacheKey]
  );

  const resolveCashClient = useCallback(
    (candidate) => {
      if (!candidate) return null;
      const list = allOutgoingsClients || [];
      if (typeof candidate === "string") {
        const lower = candidate.trim().toLowerCase();
        return lower
          ? list.find((c) => String(c?.clientName || "").trim().toLowerCase() === lower) || null
          : null;
      }
      if (candidate.clientId) {
        return list.find((c) => c?.clientId === candidate.clientId) || candidate;
      }
      const lower = String(candidate.clientName || "").trim().toLowerCase();
      return lower
        ? list.find((c) => String(c?.clientName || "").trim().toLowerCase() === lower) || candidate
        : candidate;
    },
    [allOutgoingsClients]
  );

  const [selectedClient, setSelectedClient] = useState(() => {
    if (managedClient) return resolveCashClient(managedClient) || managedClient;
    if (initialClient) return resolveCashClient(initialClient);
    if (Array.isArray(allOutgoingsClients) && allOutgoingsClients.length === 1) {
      return allOutgoingsClients[0];
    }
    return null;
  });
  const prevInitialClientRef = useRef(initialClient);
  const userClearedClientRef = useRef(false);
  const reqSeqRef = useRef(0);
  const activeClientIdRef = useRef("");
  activeClientIdRef.current = getClientId(selectedClient);

  useEffect(() => {
    if (managedClient) {
      userClearedClientRef.current = false;
      setSelectedClient(resolveCashClient(managedClient) || managedClient);
      return;
    }
    if (selectedClient && !getClientId(selectedClient)) {
      const upgraded = resolveCashClient(selectedClient);
      if (upgraded && getClientId(upgraded)) {
        setSelectedClient(upgraded);
        return;
      }
    }
    if (initialClient !== prevInitialClientRef.current) {
      prevInitialClientRef.current = initialClient;
      if (!userClearedClientRef.current && initialClient) {
        const resolved = resolveCashClient(initialClient);
        if (resolved) {
          setSelectedClient(resolved);
          return;
        }
      }
    }
    if (!selectedClient && !userClearedClientRef.current && initialClient) {
      const resolved = resolveCashClient(initialClient);
      if (resolved) {
        setSelectedClient(resolved);
        return;
      }
    }
    if (
      !selectedClient &&
      !userClearedClientRef.current &&
      Array.isArray(allOutgoingsClients) &&
      allOutgoingsClients.length === 1
    ) {
      setSelectedClient(allOutgoingsClients[0]);
    }
  }, [managedClient, initialClient, allOutgoingsClients, selectedClient, resolveCashClient, getClientId]);

  const [showGridDiagnostics, setShowGridDiagnostics] = useState(false);
  const [pmaHeaderActionsEl, setPmaHeaderActionsEl] = useState(null);
  const [jobModalTarget, setJobModalTarget] = useState(null);
  const [cashData, setCashData] = useState(null);
  const [keyData, setKeyData] = useState(null);
  const [payloadMeta, setPayloadMeta] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const activeClient = selectedClient || null;
  const cid = activeClient ? getClientId(activeClient) : "";
  const cname = activeClient?.clientName || "";

  const loadClientCashBundle = useCallback(
    async (client, bypassCache = false) => {
      if (!client) return;
      const targetId = getClientId(client);
      const targetName = client.clientName || "";
      if (!targetId && !targetName) return;

      if (!bypassCache && targetId) {
        const cachedCash = getCachedClientData?.(targetId, "portal_cash", 45000);
        const cachedKd = getCachedClientData?.(targetId, "portal_key_data", 45000);
        const cachedPl = getCachedClientData?.(targetId, "portal_payload", 45000);
        const unwrappedKd = unwrapPortalKeyData(cachedKd?.data);
        if (cachedCash?.data) setCashData(cachedCash.data);
        if (unwrappedKd?.outgoings) setKeyData(unwrappedKd);
        if (cachedPl?.data) setPayloadMeta(cachedPl.data);
        if (cachedCash?.data && !cachedCash.isStale && unwrappedKd?.outgoings && !cachedKd.isStale) {
          return;
        }
      }

      const seq = ++reqSeqRef.current;
      setLoading(true);
      setError("");
      pauseBackgroundPreload?.();
      try {
        const qs = new URLSearchParams();
        if (targetId) qs.set("clientId", targetId);
        if (targetName) qs.set("clientName", targetName);
        if (bypassCache) {
          qs.set("bypassCache", "true");
          qs.set("_t", String(Date.now()));
        }
        const qsBase = qs.toString();
        const [cashRes, kdRes, plRes] = await Promise.all([
          fetch(`/api/portal/cash?${qsBase}`).then((r) => r.json().catch(() => ({}))),
          fetch(`/api/portal/key-data?${qsBase}`).then((r) => r.json().catch(() => ({}))),
          fetch(`/api/portal/payload?${qsBase}`).then((r) => r.json().catch(() => ({}))),
        ]);
        if (seq !== reqSeqRef.current) return;
        if (cashRes?.success && cashRes.data) {
          setCashData(cashRes.data);
          if (targetId) setCachedClientData?.(targetId, "portal_cash", cashRes.data);
        } else if (cashRes?.error) {
          const msg = cashRes.error || "Failed to load cashflow forecast.";
          setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
        }
        const unwrappedKd = unwrapPortalKeyData(kdRes);
        if (kdRes?.success !== false && unwrappedKd?.outgoings) {
          setKeyData(unwrappedKd);
          if (targetId) setCachedClientData?.(targetId, "portal_key_data", unwrappedKd);
        }
        if (plRes?.success && plRes.payload) {
          setPayloadMeta(plRes.payload);
          if (targetId) setCachedClientData?.(targetId, "portal_payload", plRes.payload);
        }
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        const msg = err?.message || "Failed to load cashflow forecast.";
        setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      } finally {
        resumeBackgroundPreload?.();
        if (seq === reqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [getClientId, getCachedClientData, setCachedClientData, pauseBackgroundPreload, resumeBackgroundPreload, isSysAdmin]
  );

  useEffect(() => {
    if (!activeClient || showGridDiagnostics) return;
    loadClientCashBundle(activeClient, false);
  }, [activeClient, showGridDiagnostics, loadClientCashBundle]);

  useEffect(() => {
    if (!activeClient) return undefined;
    return subscribeClientDataChanged((event) => {
      if (!doesSyncEventMatchClient(event, activeClient)) return;
      const scopes = Array.isArray(event?.scopes) ? event.scopes : [];
      if (scopes.includes("all") || scopes.includes("cash") || scopes.includes("vat")) {
        const targetId = getClientId(activeClient);
        if (targetId) {
          invalidateCachedClientData?.(targetId, ["portal_cash", "portal_cash_weekly", "portal_cash_weekly_senior", "portal_key_data", "portal_payload"]);
        }
        loadClientCashBundle(activeClient, true);
      }
    });
  }, [activeClient, getClientId, invalidateCachedClientData, loadClientCashBundle]);

  const handleRefresh = useCallback(() => {
    if (!activeClient) return;
    const targetId = getClientId(activeClient);
    if (targetId) {
      invalidateCachedClientData?.(targetId, ["portal_cash", "portal_cash_weekly", "portal_cash_weekly_senior", "portal_key_data", "portal_payload"]);
    }
    loadClientCashBundle(activeClient, true);
  }, [activeClient, getClientId, invalidateCachedClientData, loadClientCashBundle]);

  const handleOpenJobModal = useCallback(
    (jobTarget) => {
      if (!jobTarget || !cid) return;
      const stageRaw = String(jobTarget.stage || jobTarget.tabName || jobTarget.type || "Confirmed")
        .trim()
        .toLowerCase();
      const tabName = stageRaw.includes("pipe") ? "Pipeline" : "Confirmed";
      const endClientName = String(jobTarget.customerName || jobTarget.endClientName || jobTarget.client || "").trim();
      setJobModalTarget({
        clientId: cid,
        clientName: cname,
        jobUuid: jobTarget.jobUuid || jobTarget.jobId || null,
        retainerSeriesId: jobTarget.retainerSeriesId || null,
        projectCode: String(jobTarget.projectCode || "").trim(),
        endClientName,
        client: endClientName,
        jobName: String(jobTarget.jobName || jobTarget.rawJobName || "").trim(),
        tabName,
      });
    },
    [cid, cname]
  );

  const handleSelectClient = (client) => {
    if (!client) {
      userClearedClientRef.current = true;
      setSelectedClient(null);
      setCashData(null);
      setKeyData(null);
      setPayloadMeta(null);
      setError("");
      setJobModalTarget(null);
      setShowGridDiagnostics(false);
      if (managedClient && onClearManagedClient) {
        onClearManagedClient();
      } else {
        onSelectClient?.(null);
      }
      return;
    }
    userClearedClientRef.current = false;
    const resolved = resolveCashClient(client) || client;
    setSelectedClient(resolved);
    setCashData(null);
    setKeyData(null);
    setPayloadMeta(null);
    setError("");
    setJobModalTarget(null);
    onSelectClient?.(resolved);
  };

  if (isSysAdmin && showGridDiagnostics) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "12px", width: "100%" }}>
        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            alignItems: "center",
            padding: "8px 16px",
            background: "#fffbeb",
            border: "1px solid #fde68a",
            borderRadius: "8px",
            gap: "12px",
          }}
        >
          <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#92400e", fontWeight: 600 }}>
            Admin grid diagnostics mode (read/inspect raw forecast rows)
          </span>
          <button
            type="button"
            onClick={() => setShowGridDiagnostics(false)}
            style={{
              padding: "6px 12px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#fff",
              color: "#0f172a",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Back to unified cashflow
          </button>
        </div>
        <CashEditView
          allOutgoingsClients={allOutgoingsClients}
          styles={styles}
          managedClient={activeClient || managedClient}
          onClearManagedClient={onClearManagedClient}
          initialClient={activeClient || initialClient}
          onSelectClient={handleSelectClient}
        />
      </div>
    );
  }

  const currencySymbol = payloadMeta?.currencySymbol || keyData?.currencySymbol || "£";
  const thousandsSeparator = payloadMeta?.thousandsSeparator || keyData?.thousandsSeparator || ",";

  return (
    <div
      className="pma-cash-page-container"
      style={{
        maxWidth: "1400px",
        margin: "0 auto",
        padding: "20px 16px 110px",
        boxSizing: "border-box",
      }}
    >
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
          {activeClient && !managedClient && (allOutgoingsClients || []).length > 1 && (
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
            <h1 style={{ margin: 0, fontSize: "var(--pma-text-title, 20px)", fontWeight: 700, color: "#1e293b" }}>
              Cashflow forecast
            </h1>
            {activeClient && (
              <div style={{ margin: "3px 0 0", fontSize: "var(--pma-text-md, 14px)", fontWeight: 600, color: "#0047AB" }}>
                {activeClient.clientName}
              </div>
            )}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          {isSysAdmin && activeClient && (
            <button
              type="button"
              className="pma-desktop-only-header-btn"
              onClick={() => setShowGridDiagnostics(true)}
              style={{
                padding: "6px 11px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#f8fafc",
                color: "#475569",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              Grid diagnostics
            </button>
          )}
          {activeClient && (
            <div
              ref={setPmaHeaderActionsEl}
              style={{ display: "flex", alignItems: "center", gap: "6px" }}
            />
          )}
        </div>
      </div>

      {!activeClient && (
        <EditClientSelector
          clients={allOutgoingsClients || []}
          onSelectClient={handleSelectClient}
          loading={(allOutgoingsClients || []).length === 0}
          title="Select a client to view and manage cashflow forecast:"
        />
      )}

      {activeClient && (
        <PulseNotesProvider
          clientId={cid}
          clientName={cname}
          user={user}
          isReadOnly={isReadOnly}
          deferInitialLoad={Boolean(loading && !cashData)}
        >
          <PulseCompareProvider
            clientId={cid}
            clientName={cname}
            cashflowData={cashData}
            keyData={keyData}
            currencySymbol={currencySymbol}
            thousandsSeparator={thousandsSeparator}
          >
            <PortalJobModalProvider openJobModal={handleOpenJobModal}>
            <CashflowView
              key={cid || cname || "pma-cash"}
              user={user}
              clientId={cid}
              clientName={cname}
              data={cashData}
              keyData={keyData}
              currencySymbol={currencySymbol}
              thousandsSeparator={thousandsSeparator}
              isLoading={loading}
              error={error}
              onRefresh={handleRefresh}
              isSenior={false}
              showExpansionBreakdowns={true}
              showKpis={true}
              surface="pma"
              pmaHeaderActionsEl={pmaHeaderActionsEl}
              extraMobileOverflowItems={
                isSysAdmin
                  ? [
                      {
                        key: "grid-diagnostics",
                        label: "Grid diagnostics",
                        onClick: () => setShowGridDiagnostics(true),
                      },
                    ]
                  : []
              }
            />
            </PortalJobModalProvider>
            {jobModalTarget && (
              <PmaJobModalHost
                isOpen={Boolean(jobModalTarget)}
                target={jobModalTarget}
                isAdmin={isSysAdmin}
                onClose={(saved) => {
                  setJobModalTarget(null);
                  if (saved) handleRefresh();
                }}
                onJobSaved={() => handleRefresh()}
                onJobDeleted={() => handleRefresh()}
              />
            )}
          </PulseCompareProvider>
        </PulseNotesProvider>
      )}
    </div>
  );
}
