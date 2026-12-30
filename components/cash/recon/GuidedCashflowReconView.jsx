import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Spinner from "../../Spinner";
import EditClientSelector from "../../EditClientSelector";
import CashRoleExtensions from "../CashRoleExtensions";
import CashForecastAccuracyDrawer from "../CashForecastAccuracyDrawer";
import BankReconDetailModal, { BankReconStatusBadge } from "../../BankReconDetailModal";
import ReconStep1BalancesAndFeed from "./ReconStep1BalancesAndFeed";
import ReconStep2TransactionsTable from "./ReconStep2TransactionsTable";
import ReconStep3CategoryReconciliation from "./ReconStep3CategoryReconciliation";
import ReconStep4CloseAndPush from "./ReconStep4CloseAndPush";
import ReconTimingShiftDrawer from "./ReconTimingShiftDrawer";
import ReconManageRulesDrawer from "./ReconManageRulesDrawer";
import { useAuth } from "../../../hooks/useAuth";
import { eomWorkMonthToTargetMonth, sanitizeSpreadsheetTerms } from "../../../utils/helpers";
import { buildCombinedTaxBreakdown, summarizeSettlementVariances, buildAlignedComparison } from "../../../utils/cashflowComparisonHelpers";
import { toast } from "../../../utils/toastManager";
import {
  computeLiveSignedCategoryActuals,
  buildGuidedCategoryRows,
  getUnassignedOutgoingsCount,
  normalizeLoadedUnreconItems,
} from "./reconWorkflowUtils";

function shiftYm(ym, delta) {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(ym || "").trim());
  if (!m) return "";
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + delta, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

export default function GuidedCashflowReconView({
  allOutgoingsClients = [],
  eomMonthKey = "",
  initialClient = "",
  onClearInitialClient,
  onSelectedClientChange,
  onTaskMarkedDone,
  eomAllTasks = [],
  eomStatusOverrides = [],
  managedClient,
  onClearManagedClient,
}) {
  const { user } = useAuth();
  const isReadOnly = Boolean(user?.isReadOnly);
  const isAdmin = !isReadOnly && Boolean(user?.isAdmin || user?.role === "Admin");
  const isSeniorRestricted = user?.role === "Senior (Restricted)" || Boolean(user?.isSenior);
  const canViewSalaries = Boolean(
    !isSeniorRestricted && user?.canViewSalariesAndDividends !== false
  );

  const [selectedClient, setSelectedClient] = useState(initialClient || managedClient?.clientName || "");
  const [monthDelta, setMonthDelta] = useState(0);
  const [step, setStep] = useState(1);
  const [reconData, setReconData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [bankTxns, setBankTxns] = useState([]);
  const [unreconItems, setUnreconItems] = useState([]);
  const [cashMeta, setCashMeta] = useState({ items: [], bankBreakdownsByMonth: {}, actualClosingByMonth: {}, configuredBankAccounts: [] });
  const [bankReconStatus, setBankReconStatus] = useState(null);
  const [bankReconLoading, setBankReconLoading] = useState(false);
  const [bankReconModalOpen, setBankReconModalOpen] = useState(false);
  const [forecastAccuracyOpen, setForecastAccuracyOpen] = useState(false);
  const [timingDrawerEl, setTimingDrawerEl] = useState(null);
  const [rulesDrawerOpen, setRulesDrawerOpen] = useState(false);
  const [prefillRule, setPrefillRule] = useState(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [resettingMonth, setResettingMonth] = useState(false);

  const cashExtRef = useRef(null);
  const reqSeqRef = useRef(0);
  const moreMenuRef = useRef(null);

  useEffect(() => {
    if (!moreMenuOpen) return undefined;
    const handleOutside = (e) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target)) {
        setMoreMenuOpen(false);
      }
    };
    const handleEsc = (e) => {
      if (e.key === "Escape") setMoreMenuOpen(false);
    };
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [moreMenuOpen]);

  useEffect(() => {
    if (initialClient && initialClient !== selectedClient) {
      setSelectedClient(initialClient);
      onClearInitialClient?.();
    }
  }, [initialClient, selectedClient, onClearInitialClient]);

  useEffect(() => {
    if (managedClient?.clientName && managedClient.clientName !== selectedClient) {
      setSelectedClient(managedClient.clientName);
    }
  }, [managedClient?.clientName, selectedClient]);

  useEffect(() => {
    onSelectedClientChange?.(selectedClient);
  }, [selectedClient, onSelectedClientChange]);

  const currentClientInfo = useMemo(
    () =>
      (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === String(selectedClient || "").toLowerCase()
      ) || null,
    [allOutgoingsClients, selectedClient]
  );

  const baseTargetMonthKey = useMemo(() => {
    if (eomMonthKey) return eomWorkMonthToTargetMonth(eomMonthKey) || eomMonthKey;
    const now = new Date();
    const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    return `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, "0")}`;
  }, [eomMonthKey]);

  const effectiveMonthKey = useMemo(
    () => (monthDelta === 0 ? baseTargetMonthKey : shiftYm(baseTargetMonthKey, monthDelta)),
    [baseTargetMonthKey, monthDelta]
  );

  const fmtErr = useCallback(
    (msg, fallback) => (isAdmin ? msg || fallback : sanitizeSpreadsheetTerms(msg || fallback)),
    [isAdmin]
  );

  const loadRecon = useCallback(async (clientNameToLoad, { silent = false } = {}) => {
    if (!clientNameToLoad) {
      setReconData(null);
      setBankTxns([]);
      setUnreconItems([]);
      return;
    }
    const info = (allOutgoingsClients || []).find(
      (c) => c.clientName?.toLowerCase() === clientNameToLoad.toLowerCase()
    );
    const seq = ++reqSeqRef.current;
    if (!silent) {
      setLoading(true);
      setReconData(null);
      setBankTxns([]);
      setUnreconItems([]);
      setTimingDrawerEl(null);
    }
    setError("");
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "get_cashflow_recon_data",
          clientName: clientNameToLoad,
          ...(info?.clientId ? { clientId: info.clientId } : {}),
          ...(eomMonthKey ? { eomMonthKey } : {}),
          ...(effectiveMonthKey ? { targetMonthKey: effectiveMonthKey } : {}),
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (seq !== reqSeqRef.current) return;
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to load reconciliation data.");
      }
      setReconData(json);
      setBankTxns(Array.isArray(json.bankTransactions) ? json.bankTransactions : []);
      const defaultCashAcc = json.trackedBankAccounts?.[0];
      const defaultAccName =
        typeof defaultCashAcc === "string" ? defaultCashAcc : defaultCashAcc?.name || "";
      setUnreconItems(
        normalizeLoadedUnreconItems(json.unreconciledItems, {
          nonCashAccounts: json.trackedNonCashBankAccounts || [],
          defaultAccount: defaultAccName,
        })
      );
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setError(fmtErr(err?.message, "Failed to load reconciliation data."));
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [allOutgoingsClients, eomMonthKey, effectiveMonthKey, fmtErr]);

  const bankReconReqSeqRef = useRef(0);

  const loadBankReconStatus = useCallback(async ({ forceRefresh = false } = {}) => {
    if (!selectedClient || !effectiveMonthKey) return;
    const seq = ++bankReconReqSeqRef.current;
    setBankReconLoading(true);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_get_bank_recon_status",
          monthKey: effectiveMonthKey,
          forceRefresh: Boolean(forceRefresh),
          clients: [{ ...(currentClientInfo?.clientId ? { clientId: currentClientInfo.clientId } : {}), clientName: selectedClient }],
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (seq !== bankReconReqSeqRef.current) return;
      if (resp.ok && json.success) {
        const match = (json.results || []).find(
          (r) => r?.clientName?.toLowerCase() === selectedClient.toLowerCase()
        ) || json.results?.[0] || null;
        setBankReconStatus(match);
      }
    } catch {
      // Non-fatal
    } finally {
      if (seq === bankReconReqSeqRef.current) setBankReconLoading(false);
    }
  }, [selectedClient, effectiveMonthKey, currentClientInfo?.clientId]);

  useEffect(() => {
    if (selectedClient) {
      loadRecon(selectedClient);
      loadBankReconStatus();
    } else {
      setReconData(null);
      setBankReconStatus(null);
    }
  }, [selectedClient, effectiveMonthKey, loadRecon, loadBankReconStatus]);

  const targetCol = useMemo(
    () => (reconData?.selectedCols || []).find((c) => c.type === "target") || reconData?.selectedCols?.[1] || null,
    [reconData]
  );
  const nextCol = useMemo(
    () => (reconData?.selectedCols || []).find((c) => c.type === "next") || reconData?.selectedCols?.[2] || null,
    [reconData]
  );

  const combinedCashTxns = useMemo(
    () => [...(bankTxns || []), ...(unreconItems || []).filter((u) => !u?.isNonCash)],
    [bankTxns, unreconItems]
  );
  const nonCashUnrecon = useMemo(
    () => (unreconItems || []).filter((u) => Boolean(u?.isNonCash)),
    [unreconItems]
  );
  const unassignedOutgoingsCount = useMemo(
    () => getUnassignedOutgoingsCount(unreconItems, nonCashUnrecon),
    [unreconItems, nonCashUnrecon]
  );

  const liveActuals = useMemo(
    () => computeLiveSignedCategoryActuals(combinedCashTxns),
    [combinedCashTxns]
  );
  const combinedTransferActual = useMemo(
    () => (liveActuals.transfer || 0) + (liveActuals.corpTax || 0) + (liveActuals.vat || 0),
    [liveActuals]
  );
  const isTransfersMode = Boolean(reconData?.isTransfersMode);

  const liveSettlementVariances = useMemo(() => {
    if (!reconData) return {};
    const revAligned = buildAlignedComparison(
      reconData?.revenueBreakdown?.bankItems || [],
      reconData?.revenueBreakdown?.pulseInvoices || [],
      { type: "revenue" }
    );
    const contrAligned = buildAlignedComparison(
      reconData?.contractorsBreakdown?.bankItems || [],
      reconData?.contractorsBreakdown?.pulseContractors || [],
      { type: "contractors" }
    );
    const dcAligned = buildAlignedComparison(
      reconData?.directCostsBreakdown?.bankItems || [],
      reconData?.directCostsBreakdown?.pulseDirectCosts || [],
      { type: "direct_costs" }
    );
    return {
      confirmed_cash: summarizeSettlementVariances(revAligned, "revenue"),
      contractors: summarizeSettlementVariances(contrAligned, "contractors"),
      direct_costs: summarizeSettlementVariances(dcAligned, "direct_costs"),
    };
  }, [reconData]);

  const taxBreakdown = useMemo(
    () => buildCombinedTaxBreakdown({ bankTxns: combinedCashTxns, reconActuals: liveActuals }),
    [combinedCashTxns, liveActuals]
  );

  const categories = useMemo(
    () =>
      buildGuidedCategoryRows({
        reconData,
        targetCol,
        nextCol,
        liveActuals,
        combinedTransferActual,
        isTransfersMode,
        liveSettlementVariances,
      }),
    [reconData, targetCol, nextCol, liveActuals, combinedTransferActual, isTransfersMode, liveSettlementVariances]
  );

  const isCurrentEoMMonth = effectiveMonthKey === baseTargetMonthKey;

  const linkedTask = useMemo(() => {
    if (!selectedClient || !isCurrentEoMMonth || !Array.isArray(eomAllTasks)) return null;
    return (
      eomAllTasks.find(
        (t) =>
          t.active !== false &&
          t.clientName?.toLowerCase() === selectedClient.toLowerCase() &&
          t.linkedFunction === "cashflow_recon"
      ) || null
    );
  }, [selectedClient, isCurrentEoMMonth, eomAllTasks]);

  const payrollTask = useMemo(() => {
    if (!selectedClient || !isCurrentEoMMonth || !Array.isArray(eomAllTasks)) return null;
    return (
      eomAllTasks.find(
        (t) =>
          t.active !== false &&
          t.clientName?.toLowerCase() === selectedClient.toLowerCase() &&
          /payroll/i.test(String(t.linkedFunction || t.taskName || ""))
      ) || null
    );
  }, [selectedClient, isCurrentEoMMonth, eomAllTasks]);

  const isTaskDone = (task) => {
    if (!task) return false;
    const taskClientLower = String(task.clientName || selectedClient || "").toLowerCase();
    const ov = (eomStatusOverrides || []).find(
      (o) =>
        o.taskId === task.taskId &&
        (!o.clientName || o.clientName.toLowerCase() === taskClientLower)
    );
    const st = ov ? ov.status : task.status;
    return String(st || "").toLowerCase() === "done";
  };

  const reconClosingCell = useMemo(() => {
    if (!reconData?.rows || !targetCol) return null;
    const tIdx = (reconData.selectedCols || []).findIndex((c) => c.colIdx === targetCol.colIdx);
    if (tIdx === -1) return null;
    const actualRow = reconData.rows.find((r) =>
      String(r?.label || "").toLowerCase().includes("actual closing balance")
    );
    return actualRow?.cells?.[tIdx] || null;
  }, [reconData, targetCol]);

  const hasReconClosingVal = Boolean(
    reconClosingCell &&
      ((reconClosingCell.numVal !== null &&
        reconClosingCell.numVal !== undefined &&
        Number.isFinite(Number(reconClosingCell.numVal))) ||
        String(reconClosingCell.v ?? "").trim() !== "")
  );

  const closingMonthKey = reconData?.targetMonthKey || effectiveMonthKey;
  const hasSavedClosingBalance = Boolean(
    hasReconClosingVal ||
      (closingMonthKey &&
        (cashMeta?.actualClosingByMonth?.[closingMonthKey]?.hasActualValue ||
          (cashMeta?.bankBreakdownsByMonth?.[closingMonthKey]?.accounts || []).length > 0)) ||
      (effectiveMonthKey &&
        (cashMeta?.actualClosingByMonth?.[effectiveMonthKey]?.hasActualValue ||
          (cashMeta?.bankBreakdownsByMonth?.[effectiveMonthKey]?.accounts || []).length > 0))
  );

  const handleResetMonth = async () => {
    if (isReadOnly || !currentClientInfo?.clientId || !reconData?.reconTabName) return;
    if (
      typeof window !== "undefined" &&
      !window.confirm(
        `Clear all imported and unreconciled transactions for ${reconData?.targetMonthLabel || effectiveMonthKey}?`
      )
    ) {
      return;
    }
    setMoreMenuOpen(false);
    setResettingMonth(true);
    try {
      const resp1 = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "sync_recon_bank_transactions",
          clientId: currentClientInfo.clientId,
          clientName: selectedClient,
          tabName: reconData.reconTabName,
          transactions: [],
          allowEmpty: true,
        }),
      });
      const json1 = await resp1.json().catch(() => ({}));
      const resp2 = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "sync_recon_unreconciled_items",
          clientId: currentClientInfo.clientId,
          clientName: selectedClient,
          tabName: reconData.reconTabName,
          unreconciledItems: [],
        }),
      });
      const json2 = await resp2.json().catch(() => ({}));
      if (!resp1.ok || !json1?.success || !resp2.ok || !json2?.success) {
        if (resp1.ok && json1?.success && (!resp2.ok || !json2?.success)) {
          await loadRecon(selectedClient, { silent: true });
        }
        throw new Error(json1?.error || json2?.error || "Could not reset month transactions.");
      }
      setBankTxns([]);
      setUnreconItems([]);
      setStep(1);
      toast.info("Cleared month transactions. Ready to re-sync.");
      await loadRecon(selectedClient, { silent: true });
    } catch (err) {
      toast.error(fmtErr(err?.message, "Could not reset month."));
    } finally {
      setResettingMonth(false);
    }
  };

  const activeAdjustmentsCount = (cashMeta.items || []).filter((i) => i?.isActive !== false).length;
  const varianceCount = categories.filter((c) => !c.isZeroActivity && !c.isMatched).length;

  const steps = [
    { id: 1, label: "1. Bank & closing balances" },
    { id: 2, label: "2. Categorise transactions" },
    { id: 3, label: `3. Reconcile categories${varianceCount > 0 ? ` (${varianceCount})` : ""}` },
    { id: 4, label: "4. Finalise & close" },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
      {/* Client picker & top toolbar */}
      <div style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "12px",
        padding: "14px 18px",
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        gap: "12px",
        flexWrap: "wrap",
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
          {!selectedClient ? (
            <div>
              <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700, color: "#1e293b" }}>
                Cashflow recon
              </h1>
              <p style={{ margin: "4px 0 0", fontSize: "13px", color: "#64748b" }}>
                Select a client to reconcile cashflow
              </p>
            </div>
          ) : !managedClient && (allOutgoingsClients || []).length > 1 ? (
            <>
              <button
                type="button"
                onClick={() => {
                  setSelectedClient("");
                  setMonthDelta(0);
                  setStep(1);
                }}
                title="Back to client list"
                style={{
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  cursor: "pointer",
                  padding: "6px 12px",
                  fontSize: "16px",
                  color: "#475569",
                  lineHeight: 1,
                }}
              >
                ←
              </button>
              <select
                value={selectedClient}
                onChange={(e) => {
                  setSelectedClient(e.target.value);
                  setMonthDelta(0);
                  setStep(1);
                }}
                style={{
                  minWidth: "220px",
                  padding: "7px 10px",
                  borderRadius: "7px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#0f172a",
                  fontSize: "13px",
                  fontWeight: 600,
                }}
              >
                {[...(allOutgoingsClients || [])]
                  .sort((a, b) => (a.clientName || "").localeCompare(b.clientName || ""))
                  .map((c) => {
                    const nm = c?.clientName || c?.name || "";
                    return (
                      <option key={nm} value={nm}>
                        {nm}
                      </option>
                    );
                  })}
              </select>
            </>
          ) : (
            <div style={{ fontSize: "15px", fontWeight: 700, color: "#0047AB" }}>
              {selectedClient}
            </div>
          )}
          {managedClient && onClearManagedClient && (
            <button
              type="button"
              onClick={onClearManagedClient}
              style={{ padding: "5px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#f8fafc", fontSize: "12px", color: "#475569", cursor: "pointer" }}
            >
              Clear client
            </button>
          )}
          {selectedClient && (
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <button
                type="button"
                onClick={() => setMonthDelta((d) => d - 1)}
                style={{ padding: "4px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", fontSize: "12px", cursor: "pointer" }}
              >
                ←
              </button>
              <span style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a", minWidth: "120px", textAlign: "center" }}>
                {reconData?.targetMonthLabel || effectiveMonthKey}
              </span>
              <button
                type="button"
                onClick={() => setMonthDelta((d) => d + 1)}
                style={{ padding: "4px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", fontSize: "12px", cursor: "pointer" }}
              >
                →
              </button>
            </div>
          )}
        </div>

        {selectedClient && (
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", position: "relative" }}>
            <button
              type="button"
              onClick={() => cashExtRef.current?.openDrawer({ periodFilter: "all", categoryFilter: "all" })}
              style={{
                padding: "6px 11px",
                borderRadius: "7px",
                border: "1px solid #cbd5e1",
                background: "#f8fafc",
                color: "#334155",
                fontSize: "12px",
                fontWeight: "600",
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
              }}
            >
              <span>Adjustments</span>
              {activeAdjustmentsCount > 0 && (
                <span style={{ padding: "0 5px", borderRadius: "999px", background: "#e2e8f0", fontSize: "10.5px" }}>
                  {activeAdjustmentsCount}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => {
                setPrefillRule(null);
                setRulesDrawerOpen(true);
              }}
              style={{
                padding: "6px 11px",
                borderRadius: "7px",
                border: "1px solid #cbd5e1",
                background: "#f8fafc",
                color: "#334155",
                fontSize: "12px",
                fontWeight: "600",
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
              }}
            >
              <span>Rules</span>
              {Number(reconData?.bankReconRulesCount || 0) > 0 && (
                <span style={{ padding: "0 5px", borderRadius: "999px", background: "#e2e8f0", fontSize: "10.5px" }}>
                  {reconData.bankReconRulesCount}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => setForecastAccuracyOpen(true)}
              style={{
                padding: "6px 11px",
                borderRadius: "7px",
                border: "1px solid #bfdbfe",
                background: "#eff6ff",
                color: "#1d4ed8",
                fontSize: "12px",
                fontWeight: "600",
                cursor: "pointer",
              }}
            >
              Forecast accuracy
            </button>
            <button
              type="button"
              onClick={() => loadRecon(selectedClient, { silent: Boolean(reconData) })}
              style={{
                padding: "6px 11px",
                borderRadius: "7px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#334155",
                fontSize: "12px",
                fontWeight: "600",
                cursor: "pointer",
              }}
            >
              Refresh
            </button>
            {!isReadOnly && (
              <div ref={moreMenuRef} style={{ position: "relative" }}>
                <button
                  type="button"
                  onClick={() => setMoreMenuOpen((p) => !p)}
                  title="More actions"
                  style={{
                    padding: "6px 10px",
                    borderRadius: "7px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#334155",
                    fontSize: "12px",
                    fontWeight: "700",
                    cursor: "pointer",
                  }}
                >
                  ⋯
                </button>
                {moreMenuOpen && (
                  <div style={{
                    position: "absolute",
                    right: 0,
                    top: "calc(100% + 4px)",
                    minWidth: "200px",
                    background: "#ffffff",
                    border: "1px solid #cbd5e1",
                    borderRadius: "8px",
                    boxShadow: "0 10px 25px rgba(15, 23, 42, 0.14)",
                    padding: "6px",
                    zIndex: 40,
                  }}>
                    <button
                      type="button"
                      disabled={resettingMonth}
                      onClick={handleResetMonth}
                      style={{
                        width: "100%",
                        padding: "7px 10px",
                        borderRadius: "6px",
                        border: "none",
                        background: "transparent",
                        color: "#b91c1c",
                        fontSize: "12px",
                        fontWeight: "600",
                        textAlign: "left",
                        cursor: "pointer",
                      }}
                    >
                      Reset month transactions
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {!selectedClient ? (
        <EditClientSelector
          clients={allOutgoingsClients || []}
          loading={loading}
          title="Select a client to reconcile cashflow:"
          onSelectClient={(c) => {
            const nm = typeof c === "string" ? c : (c?.clientName || c?.name || "");
            setSelectedClient(nm);
            setMonthDelta(0);
            setStep(1);
          }}
        />
      ) : (
        <>
          {/* Pre-flight readiness strip */}
          <div style={{
            display: "flex",
            alignItems: "center",
            gap: "10px",
            flexWrap: "wrap",
            padding: "10px 14px",
            background: "#f8fafc",
            border: "1px solid #e2e8f0",
            borderRadius: "10px",
            fontSize: "12px",
          }}>
            <span style={{ fontWeight: "700", color: "#334155" }}>Pre-flight checks:</span>
            <BankReconStatusBadge
              result={bankReconStatus}
              loading={bankReconLoading}
              onClick={() => setBankReconModalOpen(true)}
            />
            <span style={{
              padding: "3px 9px",
              borderRadius: "999px",
              fontWeight: "600",
              background: hasSavedClosingBalance ? "#dcfce7" : "#fffbeb",
              color: hasSavedClosingBalance ? "#166534" : "#92400e",
              border: hasSavedClosingBalance ? "1px solid #86efac" : "1px solid #fde68a",
            }}>
              Closing balance: {hasSavedClosingBalance ? "Saved" : "Pending"}
            </span>
            {payrollTask && (
              <span style={{
                padding: "3px 9px",
                borderRadius: "999px",
                fontWeight: "600",
                background: isTaskDone(payrollTask) ? "#dcfce7" : "#f1f5f9",
                color: isTaskDone(payrollTask) ? "#166534" : "#475569",
                border: isTaskDone(payrollTask) ? "1px solid #86efac" : "1px solid #cbd5e1",
              }}>
                Payroll task: {isTaskDone(payrollTask) ? "Complete" : "Pending"}
              </span>
            )}
            {reconData?.isReconciledComplete && (
              <span style={{
                padding: "3px 9px",
                borderRadius: "999px",
                fontWeight: "600",
                background: "#dcfce7",
                color: "#166534",
                border: "1px solid #86efac",
              }}>
                Month finalised
              </span>
            )}
          </div>

          {/* 4-step workflow stepper */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: "8px" }}>
            {steps.map((s) => {
              const active = step === s.id;
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setStep(s.id)}
                  style={{
                    padding: "10px 12px",
                    borderRadius: "9px",
                    border: active ? "1.5px solid #0047AB" : "1px solid #cbd5e1",
                    background: active ? "#eff6ff" : "#ffffff",
                    color: active ? "#0047AB" : "#475569",
                    fontSize: "12.5px",
                    fontWeight: active ? "700" : "600",
                    textAlign: "left",
                    cursor: "pointer",
                  }}
                >
                  {s.label}
                </button>
              );
            })}
          </div>

          {error && (
            <div style={{ padding: "12px 14px", borderRadius: "8px", background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", fontSize: "13px" }}>
              {error}
            </div>
          )}

          {loading && !reconData ? (
            <div style={{ padding: "40px", display: "flex", justifyContent: "center", alignItems: "center", gap: "10px", color: "#64748b", fontSize: "13px" }}>
              <Spinner size={18} />
              <span>Loading reconciliation data...</span>
            </div>
          ) : reconData ? (
            <>
              {step === 1 && (
                <ReconStep1BalancesAndFeed
                  clientId={currentClientInfo?.clientId || ""}
                  clientName={selectedClient}
                  reconData={reconData}
                  targetCol={targetCol}
                  bankReconStatus={bankReconStatus}
                  cashMeta={cashMeta}
                  bankTxns={bankTxns}
                  unreconItems={unreconItems}
                  isAdmin={isAdmin}
                  isReadOnly={isReadOnly}
                  canViewSalaries={canViewSalaries}
                  onTxnsUpdated={(nextBank, nextUnrec) => {
                    setBankTxns(nextBank);
                    setUnreconItems(nextUnrec);
                  }}
                  onReconRefresh={() => loadRecon(selectedClient, { silent: true })}
                  onCashMetaReload={() => cashExtRef.current?.reload?.()}
                  onJumpToTransactions={() => setStep(2)}
                  onContinue={() => setStep(2)}
                />
              )}
              {step === 2 && (
                <ReconStep2TransactionsTable
                  clientId={currentClientInfo?.clientId || ""}
                  clientName={selectedClient}
                  reconData={reconData}
                  bankTxns={bankTxns}
                  unreconItems={unreconItems}
                  isAdmin={isAdmin}
                  isReadOnly={isReadOnly}
                  canViewSalaries={canViewSalaries}
                  onReconRefresh={() => loadRecon(selectedClient, { silent: true })}
                  onOpenRulesDrawer={(draftRule) => {
                    setPrefillRule(draftRule || null);
                    setRulesDrawerOpen(true);
                  }}
                  onTxnsUpdated={(nextBank, nextUnrec) => {
                    setBankTxns(nextBank);
                    setUnreconItems(nextUnrec);
                  }}
                  onBack={() => setStep(1)}
                  onContinue={() => setStep(3)}
                />
              )}
              {step === 3 && (
                <ReconStep3CategoryReconciliation
                  clientId={currentClientInfo?.clientId || ""}
                  clientName={selectedClient}
                  reconData={reconData}
                  categories={categories}
                  targetCol={targetCol}
                  nextCol={nextCol}
                  bankTxns={combinedCashTxns}
                  taxBreakdown={taxBreakdown}
                  canViewSalaries={canViewSalaries}
                  isAdmin={isAdmin}
                  isReadOnly={isReadOnly}
                  onOpenTimingDrawer={(el) => setTimingDrawerEl(el)}
                  onOpenAdjustmentsDrawer={(trk) =>
                    cashExtRef.current?.openDrawer({ periodFilter: "all", categoryFilter: trk || "all" })
                  }
                  onReconRefresh={() => loadRecon(selectedClient, { silent: true })}
                  onBack={() => setStep(2)}
                  onContinue={() => setStep(4)}
                />
              )}
              {step === 4 && (
                <ReconStep4CloseAndPush
                  clientId={currentClientInfo?.clientId || ""}
                  clientName={selectedClient}
                  eomMonthKey={eomMonthKey}
                  reconData={reconData}
                  targetCol={targetCol}
                  unassignedOutgoingsCount={unassignedOutgoingsCount}
                  linkedTask={linkedTask}
                  isLinkedTaskDone={isTaskDone(linkedTask)}
                  isAdmin={isAdmin}
                  isReadOnly={isReadOnly}
                  onTaskMarkedDone={onTaskMarkedDone}
                  onReconRefresh={() => loadRecon(selectedClient, { silent: true })}
                  onJumpToStep={(s) => setStep(s)}
                />
              )}
            </>
          ) : null}
        </>
      )}

      <ReconTimingShiftDrawer
        isOpen={Boolean(timingDrawerEl)}
        element={timingDrawerEl}
        targetCol={targetCol}
        nextCol={nextCol}
        clientId={currentClientInfo?.clientId || ""}
        clientName={selectedClient}
        cashTabSheetId={reconData?.cashTabSheetId}
        unreconItems={unreconItems}
        isAdmin={isAdmin}
        isReadOnly={isReadOnly}
        onClose={() => setTimingDrawerEl(null)}
        onSaved={() => loadRecon(selectedClient, { silent: true })}
      />

      <BankReconDetailModal
        isOpen={bankReconModalOpen}
        onClose={() => setBankReconModalOpen(false)}
        clientName={selectedClient}
        monthKey={effectiveMonthKey}
        result={bankReconStatus}
        loading={bankReconLoading}
        onRefresh={() => loadBankReconStatus({ forceRefresh: true })}
      />

      <ReconManageRulesDrawer
        isOpen={rulesDrawerOpen}
        clientId={currentClientInfo?.clientId || ""}
        clientName={selectedClient}
        monthKey={reconData?.reconTabName || effectiveMonthKey || ""}
        trackedBankAccounts={reconData?.trackedBankAccounts || []}
        plOptions={reconData?.plAccountOptions || []}
        prefillRule={prefillRule}
        canViewSalaries={canViewSalaries}
        isAdmin={isAdmin}
        isReadOnly={isReadOnly}
        onClose={() => {
          setRulesDrawerOpen(false);
          setPrefillRule(null);
        }}
        onRulesChanged={async (didApply) => {
          if (didApply || rulesDrawerOpen) {
            await loadRecon(selectedClient, { silent: true });
          }
        }}
      />

      <CashForecastAccuracyDrawer
        isOpen={forecastAccuracyOpen}
        onClose={() => setForecastAccuracyOpen(false)}
        clientId={currentClientInfo?.clientId || ""}
        clientName={selectedClient}
        periodYm={reconData?.targetMonthKey || effectiveMonthKey || ""}
        periodLabel={reconData?.targetMonthLabel || ""}
        isAdmin={isAdmin}
        isReadOnly={isReadOnly}
      />

      <CashRoleExtensions
        ref={cashExtRef}
        user={user}
        clientId={currentClientInfo?.clientId || ""}
        clientName={selectedClient}
        onMetaLoaded={setCashMeta}
        onRefresh={() => loadRecon(selectedClient, { silent: true })}
      />
    </div>
  );
}
