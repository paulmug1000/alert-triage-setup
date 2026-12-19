import React, { useState, useEffect, useCallback } from "react";
import dynamic from "next/dynamic";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import EditClientSelector from "./EditClientSelector";
import CashflowView from "./portal/CashflowView";
import { MonthViewSkeleton } from "./Skeleton";
import { PulseNotesProvider } from "../contexts/PulseNotesContext";
import { PulseCompareProvider } from "../contexts/PulseCompareContext";
import { subscribeClientDataChanged, doesSyncEventMatchClient } from "../utils/clientDataSync";

const CashEditView = dynamic(() => import("./CashEditView"), {
  ssr: false,
  loading: () => <MonthViewSkeleton />,
});

/**
 * Unified PMA Cash container (`Data -> Cash`).
 * Renders the shared `CashflowView` with full Admin / ClientManager controls
 * (composable adjustments, timing shifts, recurring schedules, actual tax bills,
 * and per-bank closing balances). System Admins retain an explicit
 * "Grid diagnostics" toggle to inspect the raw 76-row grid when needed.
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
  const isSysAdmin = Boolean(
    user && !user.isReadOnly && (user.isAdmin || user.role === "Admin")
  );
  const {
    getCachedClientData,
    setCachedClientData,
    invalidateCachedClientData,
    resolveClientCacheKey,
  } = useAppGlobals();

  const getClientId = useCallback(
    (c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()),
    [resolveClientCacheKey]
  );

  const [selectedClient, setSelectedClient] = useState(() => {
    const target = managedClient || initialClient;
    if (target) {
      return (
        (allOutgoingsClients || []).find(
          (c) => c.clientName?.toLowerCase() === target.clientName?.toLowerCase()
        ) || target
      );
    }
    return null;
  });

  useEffect(() => {
    if (managedClient) {
      const match =
        (allOutgoingsClients || []).find(
          (c) => c.clientName?.toLowerCase() === managedClient.clientName?.toLowerCase()
        ) || managedClient;
      setSelectedClient(match);
    }
  }, [managedClient, allOutgoingsClients]);

  const [showGridDiagnostics, setShowGridDiagnostics] = useState(false);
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
      if (!targetId) return;
      const targetName = client.clientName || "";

      if (!bypassCache) {
        const cachedCash = getCachedClientData?.(targetId, "portal_cash", 45000);
        const cachedKd = getCachedClientData?.(targetId, "portal_key_data", 45000);
        const cachedPl = getCachedClientData?.(targetId, "portal_payload", 45000);
        if (cachedCash?.data) setCashData(cachedCash.data);
        if (cachedKd?.data) setKeyData(cachedKd.data);
        if (cachedPl?.data) setPayloadMeta(cachedPl.data);
        if (cachedCash?.data && !cachedCash.isStale && cachedKd?.data && !cachedKd.isStale) {
          return;
        }
      }

      setLoading(true);
      setError("");
      try {
        const qsBase = `clientId=${encodeURIComponent(targetId)}&clientName=${encodeURIComponent(targetName)}${
          bypassCache ? `&bypassCache=true&_t=${Date.now()}` : ""
        }`;
        const [cashRes, kdRes, plRes] = await Promise.all([
          fetch(`/api/portal/cash?${qsBase}`).then((r) => r.json().catch(() => ({}))),
          fetch(`/api/portal/key-data?${qsBase}`).then((r) => r.json().catch(() => ({}))),
          fetch(`/api/portal/payload?${qsBase}`).then((r) => r.json().catch(() => ({}))),
        ]);
        if (cashRes?.success && cashRes.data) {
          setCashData(cashRes.data);
          setCachedClientData?.(targetId, "portal_cash", cashRes.data);
        } else if (cashRes?.error) {
          setError(cashRes.error);
        }
        if (kdRes?.success && kdRes.data) {
          setKeyData(kdRes.data);
          setCachedClientData?.(targetId, "portal_key_data", kdRes.data);
        }
        if (plRes?.success && plRes.payload) {
          setPayloadMeta(plRes.payload);
          setCachedClientData?.(targetId, "portal_payload", plRes.payload);
        }
      } catch (err) {
        setError(err?.message || "Failed to load cashflow forecast.");
      } finally {
        setLoading(false);
      }
    },
    [getClientId, getCachedClientData, setCachedClientData]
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
        invalidateCachedClientData?.(targetId, ["portal_cash", "portal_key_data", "portal_payload"]);
        loadClientCashBundle(activeClient, true);
      }
    });
  }, [activeClient, getClientId, invalidateCachedClientData, loadClientCashBundle]);

  const handleRefresh = useCallback(() => {
    if (!activeClient) return;
    const targetId = getClientId(activeClient);
    invalidateCachedClientData?.(targetId, ["portal_cash", "portal_key_data", "portal_payload"]);
    loadClientCashBundle(activeClient, true);
  }, [activeClient, getClientId, invalidateCachedClientData, loadClientCashBundle]);

  const handleSelectClient = (client) => {
    setSelectedClient(client);
    setCashData(null);
    setKeyData(null);
    setPayloadMeta(null);
    setError("");
    onSelectClient?.(client);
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
          <span style={{ fontSize: "12.5px", color: "#92400e", fontWeight: 600 }}>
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
              fontSize: "12.5px",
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
    <div style={{ display: "flex", flexDirection: "column", gap: "16px", width: "100%" }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px",
          padding: "12px 16px",
          background: "#fff",
          border: "1px solid #e2e8f0",
          borderRadius: "10px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
          <EditClientSelector
            clients={allOutgoingsClients}
            selectedClient={activeClient}
            onSelectClient={handleSelectClient}
            onClear={onClearManagedClient}
            managedClient={managedClient}
            placeholder="Select a client..."
          />
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          {isSysAdmin && activeClient && (
            <button
              type="button"
              onClick={() => setShowGridDiagnostics(true)}
              style={{
                padding: "6px 11px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#f8fafc",
                color: "#475569",
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              Grid diagnostics
            </button>
          )}
        </div>
      </div>

      {!activeClient ? (
        <div
          style={{
            padding: "48px 24px",
            textAlign: "center",
            background: "#fff",
            border: "1px solid #e2e8f0",
            borderRadius: "10px",
            color: "#64748b",
            fontSize: "14px",
          }}
        >
          Select a client to view and manage their cashflow forecast.
        </div>
      ) : (
        <PulseNotesProvider clientId={cid} clientName={cname} user={user}>
          <PulseCompareProvider clientId={cid} clientName={cname}>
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
              showKpis={false}
              surface="pma"
            />
          </PulseCompareProvider>
        </PulseNotesProvider>
      )}
    </div>
  );
}
