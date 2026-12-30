import React, { useState, useEffect, useCallback, useRef } from "react";
import EditClientSelector from "./EditClientSelector";
import PortalOutgoingsView from "./portal/PortalOutgoingsView";
import { PmaExpensesTableSkeleton } from "./Skeleton";
import { PulseNotesProvider } from "../contexts/PulseNotesContext";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useFocusRevalidate } from "../hooks/useFocusRevalidate";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { hydratePortalKeyDataPayload } from "../utils/portalPayloadCompact";
import YeJournalReviewModal from "./expenses/YeJournalReviewModal";

export {
  getExpRowKey,
  normalizeExpensesPayload,
  parseNum,
  detectCurrencySymbol,
  detectThousandsSeparator,
  normalizeTxnCategoryName,
  formatCurrency,
  formatMoneyRounded,
  formatCompactMonthHeader,
  normalizeExpenseCategoryName,
  allocateRechargedDeductionLocal_,
  allocateMonthlyRechargedDeductionsLocal_,
  extractSourceRechargedRecovery,
  computeBulkCopyPlan,
  adaptPortalOutgoingsToExpensesData,
} from "./expenses/expensesCopyHelpers";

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

/**
 * PMA Expenses container.
 * Hosts the unified PortalOutgoingsView (category="expenses") with KPI cards hidden
 * and pure role-based permissions shared across PMA and Pulse.
 */
export default function ExpensesView({
  allOutgoingsClients = [],
  managedClient,
  onClearManagedClient,
  initialClient,
  onSelectClient,
}) {
  const { user } = useAuth();
  const isReadOnly = Boolean(user?.isReadOnly);
  const isSysAdmin = Boolean(!isReadOnly && (user?.isAdmin || user?.role === "Admin"));
  const { getCachedClientData, setCachedClientData, invalidateCachedClientData, hasActiveInFlightFetch, safeFetchOnce, pauseBackgroundPreload, resumeBackgroundPreload, resolveClientCacheKey, getCacheEpoch } = useAppGlobals();
  const getClientId = useCallback(
    (c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()),
    [resolveClientCacheKey]
  );

  const resolveExpenseClient = useCallback(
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
    if (managedClient) return resolveExpenseClient(managedClient) || managedClient;
    if (initialClient) return resolveExpenseClient(initialClient);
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
      if (unwrapped?.outgoings) return unwrapped;
    }
    return null;
  });
  const [loading, setLoading] = useState(() => Boolean((managedClient || initialClient) && !keyData));
  const [error, setError] = useState(null);

  const keyDataReqSeqRef = useRef(0);
  const activeClientIdRef = useRef("");
  activeClientIdRef.current = getClientId(selectedClient);

  useEffect(() => {
    if (managedClient) {
      userClearedClientRef.current = false;
      setSelectedClient(resolveExpenseClient(managedClient) || managedClient);
      return;
    }
    if (selectedClient && !selectedClient.clientId) {
      const upgraded = resolveExpenseClient(selectedClient);
      if (upgraded?.clientId) {
        setSelectedClient(upgraded);
        return;
      }
    }
    if (initialClient !== prevInitialClientRef.current) {
      prevInitialClientRef.current = initialClient;
      if (initialClient) {
        userClearedClientRef.current = false;
        const resolved = resolveExpenseClient(initialClient);
        if (resolved) setSelectedClient(resolved);
        return;
      }
    }
    if (!selectedClient && !userClearedClientRef.current && initialClient) {
      const resolved = resolveExpenseClient(initialClient);
      if (resolved) {
        setSelectedClient(resolved);
        return;
      }
    }
    if (!selectedClient && !userClearedClientRef.current && Array.isArray(allOutgoingsClients) && allOutgoingsClients.length === 1) {
      setSelectedClient(allOutgoingsClients[0]);
    }
  }, [managedClient, initialClient, allOutgoingsClients, selectedClient, resolveExpenseClient]);

  const fetchKeyData = useCallback(
    async (client, silent = false, bypass = false) => {
      if (!client) return;
      const cid = getClientId(client);
      if (!cid) return;

      if (!bypass) {
        const cachedFull = getCachedClientData(cid, "portal_key_data");
        const cachedFullPayload = unwrapPortalKeyData(cachedFull?.data);
        if (cachedFullPayload?.outgoings && !cachedFull?.isStale) {
          if (activeClientIdRef.current === cid) {
            setKeyData(cachedFullPayload);
            setLoading(false);
            setError(null);
          }
          return;
        }
        const cachedSlice = getCachedClientData(cid, "portal_key_outgoings");
        const cachedSlicePayload = unwrapPortalKeyData(cachedSlice?.data);
        if (cachedSlicePayload?.outgoings && !cachedSlice?.isStale) {
          if (activeClientIdRef.current === cid) {
            setKeyData(cachedSlicePayload);
            setLoading(false);
            setError(null);
          }
          return;
        }
      }

      if (!silent) setLoading(true);
      setError(null);
      const reqSeq = ++keyDataReqSeqRef.current;
      const fetchEpoch = typeof getCacheEpoch === "function" ? getCacheEpoch() : null;

      const doNetworkFetch = async () => {
        const params = new URLSearchParams();
        params.set("clientId", cid);
        params.set("type", "outgoings");
        if (client.clientName) params.set("clientName", client.clientName);
        if (bypass) params.set("bypassCache", "true");
        const res = await fetch(`/api/portal/key-data?${params.toString()}`);
        const json = await res.json().catch(() => ({}));
        const kdPayload = unwrapPortalKeyData(json);
        if (!res.ok || json?.success === false || !kdPayload?.outgoings) {
          throw new Error(json?.error || "Failed to fetch expenses data.");
        }
        setCachedClientData(cid, "portal_key_outgoings", kdPayload, fetchEpoch);
        return kdPayload;
      };

      const shouldPauseManual = !silent && (bypass || typeof safeFetchOnce !== "function");
      if (shouldPauseManual) pauseBackgroundPreload?.();
      try {
        const hasFullInFlight =
          !bypass && typeof hasActiveInFlightFetch === "function" && Boolean(hasActiveInFlightFetch(`portal_key_${cid}`));
        const rawRes =
          !bypass && typeof safeFetchOnce === "function"
            ? hasFullInFlight
              ? await safeFetchOnce(`portal_key_${cid}`, doNetworkFetch, !silent, { clientId: cid, dataType: "portal_key_data" })
              : await safeFetchOnce(`portal_key_outgoings_${cid}`, doNetworkFetch, !silent, { clientId: cid, dataType: "portal_key_outgoings" })
            : await doNetworkFetch();
        const kdPayload = unwrapPortalKeyData(
          getCachedClientData(cid, "portal_key_data")?.data ||
          getCachedClientData(cid, "portal_key_outgoings")?.data ||
          rawRes
        );
        if (!kdPayload?.outgoings) {
          throw new Error("Failed to fetch expenses data.");
        }
        if (activeClientIdRef.current === cid && reqSeq === keyDataReqSeqRef.current) {
          setKeyData(kdPayload);
        }
      } catch (err) {
        console.error("PMA Expenses fetch error:", err);
        if (activeClientIdRef.current === cid && reqSeq === keyDataReqSeqRef.current) {
          const msg = err?.message || "Failed to fetch expenses data.";
          setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
        }
      } finally {
        if (shouldPauseManual) resumeBackgroundPreload?.();
        if (activeClientIdRef.current === cid && reqSeq === keyDataReqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [getClientId, getCachedClientData, setCachedClientData, getCacheEpoch, hasActiveInFlightFetch, safeFetchOnce, pauseBackgroundPreload, resumeBackgroundPreload, isSysAdmin]
  );

  useEffect(() => {
    const cid = getClientId(selectedClient);
    if (!selectedClient) {
      setKeyData(null);
      setError(null);
      return;
    }
    if (!cid) return;
    const cached = getCachedClientData(cid, "portal_key_data");
    const cachedPayload = unwrapPortalKeyData(cached?.data);
    if (cachedPayload?.outgoings) {
      setKeyData(cachedPayload);
      setLoading(false);
      setError(null);
      if (cached.isStale) fetchKeyData(selectedClient, true, false);
    } else {
      const cachedSlice = getCachedClientData(cid, "portal_key_outgoings");
      const cachedSlicePayload = unwrapPortalKeyData(cachedSlice?.data);
      if (cachedSlicePayload?.outgoings) {
        setKeyData(cachedSlicePayload);
        setLoading(false);
        setError(null);
        if (cachedSlice.isStale) fetchKeyData(selectedClient, true, false);
      } else {
        setKeyData(null);
        fetchKeyData(selectedClient, false, false);
      }
    }
  }, [selectedClient, getClientId, getCachedClientData, fetchKeyData]);

  useFocusRevalidate({
    enabled: Boolean(selectedClient),
    client: selectedClient,
    resetKey: getClientId(selectedClient) || "",
    canRevalidate: () => !loading,
    onRevalidate: () => {
      if (selectedClient) {
        fetchKeyData(selectedClient, true, false);
      }
    },
  });

  const handleRefresh = useCallback(() => {
    if (!selectedClient) return;
    const cid = getClientId(selectedClient);
    if (cid) {
      invalidateCachedClientData?.(cid, "portal_key_data");
      invalidateCachedClientData?.(cid, "portal_key_outgoings");
      invalidateCachedClientData?.(cid, "expenses");
    }
    fetchKeyData(selectedClient, false, true);
  }, [selectedClient, getClientId, invalidateCachedClientData, fetchKeyData]);

  const handleSelectClient = (c) => {
    if (!c) {
      userClearedClientRef.current = true;
      setSelectedClient(null);
      setKeyData(null);
      setError(null);
      if (managedClient && onClearManagedClient) {
        onClearManagedClient();
      } else {
        onSelectClient?.(null);
      }
      return;
    }
    userClearedClientRef.current = false;
    const resolved = resolveExpenseClient(c) || c;
    setSelectedClient(resolved);
    onSelectClient?.(resolved);
  };

  const activeClientId = getClientId(selectedClient);
  const [headerActionsEl, setHeaderActionsEl] = useState(null);
  const [yeJournalSummary, setYeJournalSummary] = useState({ pendingCount: 0, unreviewedCount: 0 });
  const [yeModalOpen, setYeModalOpen] = useState(false);
  const [yeModalInitialTab, setYeModalInitialTab] = useState("journals");

  const yeSummarySeqRef = useRef(0);
  const loadYeJournalSummary = useCallback(async () => {
    const reqSeq = ++yeSummarySeqRef.current;
    const cid = activeClientId;
    const cName = selectedClient?.clientName || "";
    if (!cid && !cName) {
      setYeJournalSummary({ pendingCount: 0, unreviewedCount: 0 });
      return;
    }
    try {
      const qs = new URLSearchParams();
      if (cid) qs.set("clientId", cid);
      if (cName) qs.set("clientName", cName);
      const res = await fetch(`/api/pma/ye-journals?${qs.toString()}`);
      const data = await res.json().catch(() => ({}));
      if (yeSummarySeqRef.current !== reqSeq) return;
      if (res.ok && data?.success) {
        setYeJournalSummary({
          pendingCount: Number(data.pendingLineCount) || 0,
          unreviewedCount: Number(data.unreviewedLineCount) || 0,
        });
      }
    } catch {
      // Non-fatal badge fetch
    }
  }, [activeClientId, selectedClient?.clientName]);

  useEffect(() => {
    setYeModalOpen(false);
    setYeJournalSummary({ pendingCount: 0, unreviewedCount: 0 });
    loadYeJournalSummary();
  }, [loadYeJournalSummary]);

  return (
    <div className="pma-expenses-page-container" style={{ maxWidth: "1400px", margin: "0 auto", padding: "20px 16px 110px" }}>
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
              <span>Expenses</span>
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
          {selectedClient && !isReadOnly && (
            <>
              <button
                type="button"
                className="pma-desktop-only-header-btn"
                onClick={() => {
                  setYeModalInitialTab("journals");
                  setYeModalOpen(true);
                }}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  padding: "6px 12px",
                  borderRadius: "6px",
                  border: yeJournalSummary.pendingCount > 0 ? "1px solid #F59E0B" : "1px solid #cbd5e1",
                  background: yeJournalSummary.pendingCount > 0 ? "#FFFBEB" : "#ffffff",
                  color: yeJournalSummary.pendingCount > 0 ? "#92400E" : "#334155",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                <span>Year-end journals</span>
                {(yeJournalSummary.pendingCount > 0 || yeJournalSummary.unreviewedCount > 0) && (
                  <span
                    style={{
                      padding: "1px 6px",
                      borderRadius: "999px",
                      fontSize: "var(--pma-text-2xs, 10px)",
                      fontWeight: 700,
                      background: yeJournalSummary.pendingCount > 0 ? "#F59E0B" : "#E2E8F0",
                      color: yeJournalSummary.pendingCount > 0 ? "#FFFFFF" : "#334155",
                    }}
                  >
                    {yeJournalSummary.pendingCount > 0
                      ? `${yeJournalSummary.pendingCount} held`
                      : `${yeJournalSummary.unreviewedCount} unreviewed`}
                  </span>
                )}
              </button>
              <button
                type="button"
                className="pma-desktop-only-header-btn"
                onClick={() => {
                  setYeModalInitialTab("depreciation");
                  setYeModalOpen(true);
                }}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  padding: "6px 12px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                Depreciation
              </button>
            </>
          )}
          <div
            ref={setHeaderActionsEl}
            data-pma-header-actions="true"
            style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}
          />
        </div>
      </div>

      {selectedClient && !isReadOnly && yeJournalSummary.pendingCount > 0 && (
        <div
          style={{
            marginBottom: "14px",
            padding: "11px 14px",
            borderRadius: "8px",
            background: "#FFFBEB",
            border: "1px solid #FCD34D",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
            flexWrap: "wrap",
          }}
        >
          <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#92400E" }}>
            <strong>{yeJournalSummary.pendingCount} year-end or opening manual journal line{yeJournalSummary.pendingCount === 1 ? "" : "s"}</strong>{" "}
            {yeJournalSummary.pendingCount === 1 ? "is" : "are"} currently held out of expenses pending review.
          </div>
          <button
            type="button"
            onClick={() => {
              setYeModalInitialTab("journals");
              setYeModalOpen(true);
            }}
            style={{
              padding: "6px 12px",
              borderRadius: "6px",
              border: "1px solid #D97706",
              background: "#D97706",
              color: "#FFFFFF",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            Review journal lines
          </button>
        </div>
      )}

      {!selectedClient && (
        <EditClientSelector
          clients={allOutgoingsClients || []}
          onSelectClient={handleSelectClient}
          loading={(allOutgoingsClients || []).length === 0}
          title="Select a client to view and manage expenses:"
        />
      )}

      {selectedClient && (!keyData && loading ? (
        <PmaExpensesTableSkeleton />
      ) : (
        <PulseNotesProvider
          clientId={activeClientId}
          clientName={selectedClient?.clientName || ""}
          user={user}
          isReadOnly={isReadOnly}
          deferInitialLoad={Boolean(loading && !keyData)}
        >
          <PortalOutgoingsView
            key={`${activeClientId || selectedClient.clientName}_expenses`}
            category="expenses"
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
            pmaHeaderActionsEl={headerActionsEl}
            extraMobileManageItems={
              !isReadOnly
                ? [
                    {
                      key: "ye-journals",
                      label: "Year-end journals",
                      badge:
                        yeJournalSummary.pendingCount > 0
                          ? `${yeJournalSummary.pendingCount} held`
                          : yeJournalSummary.unreviewedCount > 0
                            ? `${yeJournalSummary.unreviewedCount} unreviewed`
                            : null,
                      badgeBg: yeJournalSummary.pendingCount > 0 ? "#F59E0B" : "#E2E8F0",
                      badgeColor: yeJournalSummary.pendingCount > 0 ? "#FFFFFF" : "#334155",
                      onClick: () => {
                        setYeModalInitialTab("journals");
                        setYeModalOpen(true);
                      },
                    },
                    {
                      key: "depreciation",
                      label: "Depreciation",
                      onClick: () => {
                        setYeModalInitialTab("depreciation");
                        setYeModalOpen(true);
                      },
                    },
                  ]
                : []
            }
          />
        </PulseNotesProvider>
      ))}

      {selectedClient && (
        <YeJournalReviewModal
          isOpen={yeModalOpen}
          onClose={() => setYeModalOpen(false)}
          clientId={activeClientId}
          clientName={selectedClient.clientName || ""}
          currencySymbol={keyData?.currencySymbol || selectedClient?.currencySymbol || "£"}
          initialTab={yeModalInitialTab}
          isReadOnly={isReadOnly}
          isSysAdmin={isSysAdmin}
          onSaved={() => {
            loadYeJournalSummary();
            handleRefresh?.();
          }}
        />
      )}
    </div>
  );
}
