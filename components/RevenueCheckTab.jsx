import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import dynamic from "next/dynamic";
import Spinner from "./Spinner";
import EditClientSelector from "./EditClientSelector";
import EomCrossCheckDetailModal, { StepStatusBadge } from "./eomCrossCheck/EomCrossCheckDetailModal";
import EomCrossCheckStep1Revenue from "./eomCrossCheck/EomCrossCheckStep1Revenue";
import EomCrossCheckStep2DirectCosts from "./eomCrossCheck/EomCrossCheckStep2DirectCosts";
import EomCrossCheckStep3Payroll from "./eomCrossCheck/EomCrossCheckStep3Payroll";
import EomCrossCheckStep4Overheads from "./eomCrossCheck/EomCrossCheckStep4Overheads";
import EomCrossCheckStep5ProfitSignoff from "./eomCrossCheck/EomCrossCheckStep5ProfitSignoff";
import { useAuth } from "../hooks/useAuth";
import { eomWorkMonthToTargetMonth, formatAccountingToolDisplay, sanitizeSpreadsheetTerms } from "../utils/helpers";
import { toast, dismissToast } from "../utils/toastManager";

const PmaJobModalHost = dynamic(() => import("./jobs/PmaJobModalHost"), { ssr: false });
const InvoiceDetailsModal = dynamic(() => import("./InvoiceDetailsModal"), { ssr: false });
const ExpenseDetailsModal = dynamic(() => import("./ExpenseDetailsModal"), { ssr: false });
const OutgoingsDetailModal = dynamic(() => import("./OutgoingsDetailModal"), { ssr: false });

function normalizeClientName(val) {
  if (!val) return "";
  if (typeof val === "string") return val.trim();
  return (val.clientName || val.name || "").trim();
}

export default function RevenueCheckTab({
  allOutgoingsClients = [],
  eomMonthKey = "",
  initialClient = "",
  onClearInitialClient,
  onTaskMarkedDone,
  onTaskStatusChange,
  onOpenPayrollImport,
  onOpenPushOutgoings,
  onOpenSetup,
  onMarkMonthActual,
  eomAllTasks = [],
  eomStatusOverrides = [],
  managedClient,
}) {
  const { user } = useAuth();
  const isReadOnly = Boolean(user?.isReadOnly);
  const isSysAdmin = Boolean(!isReadOnly && (user?.role === "Admin" || (user?.isAdmin && user?.role !== "ClientManager")));

  const defaultTargetMonth = useMemo(
    () => eomWorkMonthToTargetMonth(eomMonthKey) || eomMonthKey || "",
    [eomMonthKey]
  );

  const [selectedClient, setSelectedClient] = useState(
    () => normalizeClientName(initialClient) || normalizeClientName(managedClient) || ""
  );
  const [selectedMonthKey, setSelectedMonthKey] = useState(defaultTargetMonth);
  const [activeStep, setActiveStep] = useState(1);
  const [checkData, setCheckData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [runningSync, setRunningSync] = useState(false);
  const [error, setError] = useState("");
  const [markingActual, setMarkingActual] = useState(false);

  // Step 1 customer revenue table state (kept in host so Cat114 client-switch reset holds)
  const [filterMode, setFilterMode] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [notesEdits, setNotesEdits] = useState({});
  const [aiExplaining, setAiExplaining] = useState(false);
  const [aiExplanations, setAiExplanations] = useState(null);
  const [liveRevInspect, setLiveRevInspect] = useState({ loading: false, data: null, error: "" });

  // Mutations state
  const [savingSignoff, setSavingSignoff] = useState(false);
  const [savingReclass, setSavingReclass] = useState(false);
  const [applyingEaSync, setApplyingEaSync] = useState(false);

  // In-place pop-up modal targets
  const [viewingJobTarget, setViewingJobTarget] = useState(null);
  const [viewingInvoiceTarget, setViewingInvoiceTarget] = useState(null);
  const [viewingExpenseTarget, setViewingExpenseTarget] = useState(null);
  const [viewingContractorTarget, setViewingContractorTarget] = useState(null);
  const [detailModal, setDetailModal] = useState(null);

  const reqSeqRef = useRef(0);

  const formatMsg = useCallback(
    (msg, fallback) => (isSysAdmin ? (msg || fallback) : sanitizeSpreadsheetTerms(msg || fallback)),
    [isSysAdmin]
  );

  const setStatusMsg = useCallback((next) => {
    if (!next || !next.text) {
      dismissToast("eom-cross-check");
      return;
    }
    const t = next.type === "error" ? "error" : next.type === "warning" ? "warning" : next.type === "info" ? "info" : "success";
    toast[t](next.text, { id: "eom-cross-check" });
  }, []);

  const selectedClientObj = useMemo(() => {
    const low = selectedClient.toLowerCase();
    return (
      (allOutgoingsClients || []).find(
        (c) => normalizeClientName(c).toLowerCase() === low
      ) || null
    );
  }, [allOutgoingsClients, selectedClient]);

  useEffect(() => {
    const managedName = normalizeClientName(managedClient);
    const initName = normalizeClientName(initialClient);
    if (managedName && managedName !== selectedClient) {
      setSelectedClient(managedName);
    } else if (initName && initName !== selectedClient) {
      setSelectedClient(initName);
      onClearInitialClient?.();
    }
  }, [initialClient, onClearInitialClient, managedClient, selectedClient]);

  // Reset filters, edits, and open modals on client switch (literal resetKey={selectedClient || ""} passed to Step 1 DeferredSearchInput)
  useEffect(() => {
    setFilterMode("all");
    setSearchQuery("");
    setNotesEdits({});
    setAiExplanations(null);
    setLiveRevInspect({ loading: false, data: null, error: "" });
    setActiveStep(1);
    setViewingJobTarget(null);
    setViewingInvoiceTarget(null);
    setViewingExpenseTarget(null);
    setViewingContractorTarget(null);
    setDetailModal(null);
  }, [selectedClient]);

  useEffect(() => {
    if (!selectedMonthKey && eomMonthKey) {
      setSelectedMonthKey(eomWorkMonthToTargetMonth(eomMonthKey) || eomMonthKey);
    }
  }, [eomMonthKey, selectedMonthKey]);

  const linkedTask = useMemo(() => {
    if (!selectedClient) return null;
    return (eomAllTasks || []).find(
      (t) =>
        t.clientName === selectedClient &&
        t.active !== false &&
        (t.linkedFunction === "revenue_check" ||
          (t.name && (t.name.toLowerCase().includes("compare dashboard month") || t.name.toLowerCase().includes("revenue comparison"))))
    );
  }, [eomAllTasks, selectedClient]);

  const isLinkedTaskDone = useMemo(() => {
    if (!linkedTask) return false;
    return (eomStatusOverrides || []).find(
      (s) => s.clientName === selectedClient && s.taskId === linkedTask.taskId
    )?.status === "done";
  }, [eomStatusOverrides, selectedClient, linkedTask]);

  const targetMonthLabel = useMemo(() => {
    if (checkData?.targetMonthLabel) return checkData.targetMonthLabel;
    if (!selectedMonthKey) return "";
    const [y, m] = selectedMonthKey.split("-").map(Number);
    if (isNaN(y) || isNaN(m)) return selectedMonthKey;
    return new Date(y, m - 1, 1).toLocaleDateString("en-GB", { month: "long", year: "numeric" });
  }, [checkData?.targetMonthLabel, selectedMonthKey]);

  const loadCrossCheck = useCallback(async (clientToLoad, monthToLoad, { silent = false } = {}) => {
    const c = normalizeClientName(clientToLoad || selectedClient);
    const m = monthToLoad || selectedMonthKey;
    if (!c || !m) {
      setCheckData(null);
      return;
    }
    const seq = ++reqSeqRef.current;
    if (!silent) {
      setLoading(true);
      setError("");
    }
    try {
      const info = (allOutgoingsClients || []).find(
        (cl) => normalizeClientName(cl).toLowerCase() === c.toLowerCase()
      );
      const params = new URLSearchParams({ monthKey: m });
      if (info?.clientId) params.set("clientId", info.clientId);
      params.set("clientName", c);
      const resp = await fetch(`/api/pma/eom-cross-check?${params.toString()}`);
      const json = await resp.json().catch(() => ({}));
      if (seq !== reqSeqRef.current) return;
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to load cross check.");
      }
      setCheckData(json);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setError(formatMsg(err?.message, "Failed to load cross check."));
      if (!silent) setCheckData(null);
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [selectedClient, selectedMonthKey, allOutgoingsClients, formatMsg]);

  useEffect(() => {
    if (selectedClient && selectedMonthKey) {
      loadCrossCheck(selectedClient, selectedMonthKey);
    } else {
      setCheckData(null);
    }
  }, [selectedClient, selectedMonthKey, loadCrossCheck]);

  const handleSelectClient = (c) => {
    const name = normalizeClientName(c);
    setSelectedClient(name);
    setCheckData(null);
    setError("");
    setStatusMsg(null);
  };

  const shiftMonth = (delta) => {
    if (!selectedMonthKey) return;
    const [y, m] = selectedMonthKey.split("-").map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    const nextKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    setSelectedMonthKey(nextKey);
    setCheckData(null);
    setNotesEdits({});
    setAiExplanations(null);
    setLiveRevInspect({ loading: false, data: null, error: "" });
    setError("");
    setStatusMsg(null);
  };

  const postMutation = useCallback(async (payload) => {
    const resp = await fetch("/api/pma/eom-cross-check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(selectedClientObj?.clientId ? { clientId: selectedClientObj.clientId } : {}),
        clientName: selectedClient,
        monthKey: selectedMonthKey,
        ...payload,
      }),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok || !json.success) {
      throw new Error(json.error || "Cross check update failed.");
    }
    return json;
  }, [selectedClientObj?.clientId, selectedClient, selectedMonthKey]);

  const handleSyncAndRun = async () => {
    if (!selectedClient || !selectedMonthKey || runningSync || isReadOnly) return;
    setRunningSync(true);
    setError("");
    setStatusMsg({ type: "info", text: `Syncing invoices, direct costs, and P&L for ${selectedClient} (${targetMonthLabel})...` });
    try {
      const json = await postMutation({ action: "sync_and_evaluate" });
      setCheckData(json);
      const warns = Array.isArray(json.warnings) ? json.warnings : [];
      const cleanWarns = warns.map((w) => (isSysAdmin ? w : sanitizeSpreadsheetTerms(w)));
      setStatusMsg({
        type: warns.length > 0 ? "warning" : "success",
        text: warns.length > 0
          ? `Synced with warnings: ${cleanWarns.join("; ")}`
          : `Cross check updated for ${selectedClient} (${targetMonthLabel}).`,
      });
    } catch (err) {
      setStatusMsg({ type: "error", text: formatMsg(err?.message, "Failed to sync and run cross check.") });
    } finally {
      setRunningSync(false);
    }
  };

  const handleSaveSignoff = async ({ checkDomain, itemKey, pulseAmount, accountingAmount, reasonTag, noteText, periodYm }) => {
    if (isReadOnly) return;
    setSavingSignoff(true);
    setError("");
    try {
      const json = await postMutation({
        action: "save_signoff",
        periodYm: periodYm || selectedMonthKey,
        checkDomain,
        itemKey,
        pulseAmount,
        accountingAmount,
        reasonTag,
        noteText,
      });
      setCheckData(json);
      setStatusMsg({ type: "success", text: "Variance sign-off saved." });
    } catch (err) {
      setError(formatMsg(err?.message, "Failed to save sign-off."));
    } finally {
      setSavingSignoff(false);
    }
  };

  const handleClearSignoff = async ({ checkDomain, itemKey, periodYm }) => {
    if (isReadOnly) return;
    setSavingSignoff(true);
    setError("");
    try {
      const json = await postMutation({
        action: "clear_signoff",
        periodYm: periodYm || selectedMonthKey,
        checkDomain,
        itemKey,
      });
      setCheckData(json);
      setStatusMsg({ type: "success", text: "Sign-off removed." });
    } catch (err) {
      setError(formatMsg(err?.message, "Failed to remove sign-off."));
    } finally {
      setSavingSignoff(false);
    }
  };

  const handleSaveReclassification = async (amount, label, noteText) => {
    if (isReadOnly || !Number.isFinite(amount) || amount <= 0) {
      setError("Please enter a positive amount.");
      return;
    }
    setSavingReclass(true);
    setError("");
    try {
      const json = await postMutation({ action: "save_reclassification", amount, label, noteText });
      setCheckData(json);
      setStatusMsg({ type: "success", text: "Moved item to non-operating expenses." });
    } catch (err) {
      setError(formatMsg(err?.message, "Failed to save reclassification."));
    } finally {
      setSavingReclass(false);
    }
  };

  const handleClearReclassification = async () => {
    if (isReadOnly) return;
    setSavingReclass(true);
    setError("");
    try {
      const json = await postMutation({ action: "clear_reclassification" });
      setCheckData(json);
      setStatusMsg({ type: "success", text: "Reclassification removed." });
    } catch (err) {
      setError(formatMsg(err?.message, "Failed to remove reclassification."));
    } finally {
      setSavingReclass(false);
    }
  };

  const handleApplyEaActual = async (amount, { clear = false } = {}) => {
    if (isReadOnly) return;
    setApplyingEaSync(true);
    setError("");
    try {
      const json = await postMutation({ action: "apply_ea_actual", amount, clear });
      setCheckData(json);
      setStatusMsg({
        type: "success",
        text: clear ? "Reverted Employment Allowance to modelled value." : "Applied actual Employment Allowance.",
      });
    } catch (err) {
      setError(formatMsg(err?.message, "Failed to update Employment Allowance."));
    } finally {
      setApplyingEaSync(false);
    }
  };

  const handleInspectLiveEntries = async () => {
    setLiveRevInspect({ loading: true, data: null, error: "" });
    try {
      const json = await postMutation({ action: "inspect_revenue_entries" });
      setLiveRevInspect({ loading: false, data: json, error: "" });
    } catch (err) {
      setLiveRevInspect({
        loading: false,
        data: null,
        error: formatMsg(err?.message, "Failed to inspect live accounting entries."),
      });
    }
  };

  const handleEditNoteField = (itemKey, field, value) => {
    setNotesEdits((prev) => ({
      ...prev,
      [itemKey]: { ...(prev[itemKey] || {}), [field]: value, dirty: true },
    }));
  };

  const handleSaveNote = async (itemKey, reasonTag, noteText) => {
    if (isReadOnly || !selectedClient || !selectedMonthKey) return;
    setError("");
    setNotesEdits((prev) => ({ ...prev, [itemKey]: { ...(prev[itemKey] || {}), saving: true } }));
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_save_revenue_check_notes",
          clientName: selectedClient,
          monthKey: selectedMonthKey,
          notes: { [itemKey]: { reasonTag, noteText } },
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json?.success) {
        throw new Error(json?.error || "Failed to save note.");
      }
      setNotesEdits((prev) => ({ ...prev, [itemKey]: { reasonTag, noteText, dirty: false, saving: false } }));
      await loadCrossCheck(selectedClient, selectedMonthKey, { silent: true });
    } catch (err) {
      setError(err.message || "Failed to save note");
      setNotesEdits((prev) => ({ ...prev, [itemKey]: { ...(prev[itemKey] || {}), saving: false } }));
    }
  };

  const handleExplainVariancesWithAi = async () => {
    if (isReadOnly || !selectedClient || !selectedMonthKey) return;
    setError("");
    setAiExplaining(true);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_explain_revenue_variances",
          clientName: selectedClient,
          monthKey: selectedMonthKey,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json?.success) {
        throw new Error(json?.error || "Failed to explain discrepancies with AI.");
      }
      setAiExplanations({
        summary: json.summary || "",
        explanations: Array.isArray(json.explanations) ? json.explanations : [],
      });
    } catch (err) {
      setError(formatMsg(err?.message, "Failed to explain discrepancies with AI."));
    } finally {
      setAiExplaining(false);
    }
  };

  const handleCompleteTask = (nextStatus = "done") => {
    if (!linkedTask) return;
    if (onTaskStatusChange) {
      onTaskStatusChange(selectedClient, linkedTask.taskId, nextStatus);
    } else if (nextStatus === "done" && onTaskMarkedDone) {
      onTaskMarkedDone(selectedClient, linkedTask.taskId);
    }
    setStatusMsg({
      type: "success",
      text: nextStatus === "done"
        ? `EoM cross check task marked complete for ${selectedClient}.`
        : `EoM cross check task set back to pending for ${selectedClient}.`,
    });
  };

  const handleMarkActualInline = async () => {
    if (!onMarkMonthActual || markingActual || isReadOnly) return;
    setMarkingActual(true);
    try {
      await onMarkMonthActual(selectedClient);
      await loadCrossCheck(selectedClient, selectedMonthKey, { silent: true });
    } catch (err) {
      setError(formatMsg(err?.message, "Failed to mark month as actual."));
    } finally {
      setMarkingActual(false);
    }
  };

  if (!selectedClient) {
    return (
      <div style={{ padding: "16px 0" }}>
        <EditClientSelector
          clients={allOutgoingsClients || []}
          onSelectClient={handleSelectClient}
          loading={loading}
          title="Select a client to run the EoM cross check:"
        />
      </div>
    );
  }

  const currencySymbol = checkData?.currencySymbol || "£";
  const accountingTool = formatAccountingToolDisplay(checkData?.accountingTool, "Accounting");
  const preflight = checkData?.preflight || {};
  const stepChecklist = checkData?.stepChecklist || [
    { step: 1, key: "revenue", label: "Revenue", status: "missing" },
    { step: 2, key: "direct_costs", label: "Direct costs", status: "missing" },
    { step: 3, key: "payroll", label: "Payroll", status: "missing" },
    { step: 4, key: "overheads", label: "Overheads", status: "missing" },
    { step: 5, key: "operating_profit", label: "Operating profit", status: "missing" },
  ];

  return (
    <div style={{ padding: "16px 0", display: "grid", gap: "14px" }}>
      {/* Top Header Card */}
      <div
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          border: "1px solid #e2e8f0",
          padding: "16px 20px",
          boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
            {!managedClient && (allOutgoingsClients || []).length > 1 && (
              <button
                type="button"
                onClick={() => {
                  setSelectedClient("");
                  setCheckData(null);
                  setError("");
                  setStatusMsg(null);
                  onClearInitialClient?.();
                }}
                style={{
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  cursor: "pointer",
                  padding: "6px 11px",
                  fontSize: "14px",
                  color: "#475569",
                  lineHeight: 1,
                }}
                title="Back to client list"
              >
                ←
              </button>
            )}
            <div>
              <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700, color: "#0f172a" }}>Cross check</h1>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", marginTop: "3px", flexWrap: "wrap" }}>
                <span style={{ fontSize: "13.5px", fontWeight: 600, color: "#0047AB" }}>{selectedClient}</span>
                {!managedClient && (allOutgoingsClients || []).length > 1 && (
                  <select
                    value={selectedClient}
                    onChange={(e) => handleSelectClient(e.target.value)}
                    style={{ fontSize: "12px", padding: "2px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#f8fafc", color: "#475569" }}
                  >
                    {allOutgoingsClients.map((c) => {
                      const nm = normalizeClientName(c);
                      return <option key={c.clientId || nm} value={nm}>{nm}</option>;
                    })}
                  </select>
                )}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <div style={{ display: "flex", alignItems: "center", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "8px", padding: "2px 4px", gap: "2px" }}>
              <button type="button" onClick={() => shiftMonth(-1)} style={{ padding: "4px 8px", background: "none", border: "none", cursor: "pointer", fontSize: "12px", color: "#475569" }} title="Previous month">◀</button>
              <span style={{ padding: "4px 8px", fontSize: "13px", fontWeight: 600, color: "#1e293b" }}>{targetMonthLabel || selectedMonthKey}</span>
              <button type="button" onClick={() => shiftMonth(1)} style={{ padding: "4px 8px", background: "none", border: "none", cursor: "pointer", fontSize: "12px", color: "#475569" }} title="Next month">▶</button>
            </div>

            {!isReadOnly && (
              <button
                type="button"
                onClick={handleSyncAndRun}
                disabled={runningSync || loading}
                style={{
                  padding: "7px 14px",
                  fontSize: "12.5px",
                  fontWeight: 600,
                  color: "#ffffff",
                  background: runningSync ? "#94a3b8" : "#0047AB",
                  border: "none",
                  borderRadius: "6px",
                  cursor: runningSync ? "wait" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                {runningSync && <Spinner size={13} color="#fff" />}
                <span>{runningSync ? "Syncing..." : "Sync & run check"}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => loadCrossCheck(selectedClient, selectedMonthKey, { silent: false })}
              disabled={loading || runningSync}
              style={{ padding: "6px 12px", fontSize: "12px", fontWeight: 600, background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: "6px", color: "#334155", cursor: "pointer" }}
            >
              Refresh
            </button>

            {linkedTask && !isReadOnly && (
              <button
                type="button"
                onClick={() => handleCompleteTask(isLinkedTaskDone ? "pending" : "done")}
                style={{
                  padding: "6px 12px",
                  fontSize: "12px",
                  fontWeight: 600,
                  background: isLinkedTaskDone ? "#ecfdf5" : "#f1f5f9",
                  border: isLinkedTaskDone ? "1px solid #86efac" : "1px solid #cbd5e1",
                  color: isLinkedTaskDone ? "#166534" : "#334155",
                  borderRadius: "6px",
                  cursor: "pointer",
                }}
              >
                {isLinkedTaskDone ? "EoM task complete" : "Mark EoM task complete"}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Pre-flight context banners */}
      {checkData && (!preflight.isMonthMarkedActual || (preflight.unmappedAccounts || []).length > 0 || (preflight.priorDriftedMonths || []).length > 0) && (
        <div style={{ display: "grid", gap: "8px" }}>
          {!preflight.isMonthMarkedActual && (
            <div style={{ padding: "10px 14px", borderRadius: "8px", background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", fontSize: "12.5px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <span>
                <strong>{targetMonthLabel} is still marked as {preflight.periodFlag || "Forecast"}.</strong> Pipeline jobs or new business to find may still be included in Pulse totals until this month is marked Actual.
              </span>
              {onMarkMonthActual && !isReadOnly && (
                <button
                  type="button"
                  disabled={markingActual}
                  onClick={handleMarkActualInline}
                  style={{ padding: "5px 11px", fontSize: "12px", fontWeight: 600, background: "#ffffff", color: "#92400e", border: "1px solid #f59e0b", borderRadius: "6px", cursor: markingActual ? "wait" : "pointer" }}
                >
                  {markingActual ? "Updating..." : `Mark ${targetMonthLabel} as actual`}
                </button>
              )}
            </div>
          )}

          {(preflight.unmappedAccounts || []).length > 0 && (
            <div style={{ padding: "10px 14px", borderRadius: "8px", background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", fontSize: "12.5px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <span>
                <strong>{preflight.unmappedAccounts.length} unmapped {accountingTool} account{preflight.unmappedAccounts.length === 1 ? "" : "s"}</strong> have activity in {targetMonthLabel}. Mapping them in Setup keeps Direct costs and Overheads aligned.
              </span>
              <div style={{ display: "flex", gap: "6px" }}>
                <button
                  type="button"
                  onClick={() =>
                    setDetailModal({
                      kind: "unmapped_accounts",
                      title: `Unmapped ${accountingTool} accounts`,
                      subtitle: `${selectedClient} · ${targetMonthLabel}`,
                      accounts: preflight.unmappedAccounts,
                    })
                  }
                  style={{ padding: "4px 10px", fontSize: "12px", fontWeight: 600, background: "#ffffff", color: "#92400e", border: "1px solid #f59e0b", borderRadius: "6px", cursor: "pointer" }}
                >
                  Inspect accounts
                </button>
              </div>
            </div>
          )}

          {(preflight.priorDriftedMonths || []).length > 0 && (
            <div style={{ padding: "9px 14px", borderRadius: "8px", background: "#fff7ed", border: "1px solid #fed7aa", color: "#9a3412", fontSize: "12px" }}>
              Prior closed month{preflight.priorDriftedMonths.length === 1 ? "" : "s"} drifted since sign-off: {preflight.priorDriftedMonths.map((m) => m.label).join(", ")}.
            </div>
          )}
        </div>
      )}

      {/* Hidden/kept reset anchor for Cat114 if loading before Step 1 mounts */}
      {!checkData && !loading && (
        <span data-reset-key={selectedClient || ""} style={{ display: "none" }} />
      )}

      {error && (
        <div style={{ padding: "11px 14px", borderRadius: "8px", background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", fontSize: "13px" }}>
          {formatMsg(error, "Cross check error.")}
        </div>
      )}

      {/* 5-Step Guided Stepper */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "8px" }}>
        {stepChecklist.map((s) => {
          const isActive = activeStep === s.step;
          return (
            <button
              key={s.key}
              type="button"
              onClick={() => setActiveStep(s.step)}
              style={{
                padding: "10px 12px",
                borderRadius: "9px",
                border: isActive ? "1.5px solid #0047AB" : "1px solid #cbd5e1",
                background: isActive ? "#eff6ff" : "#ffffff",
                cursor: "pointer",
                textAlign: "left",
                display: "flex",
                flexDirection: "column",
                gap: "5px",
              }}
            >
              <span style={{ fontSize: "12.5px", fontWeight: 700, color: isActive ? "#0047AB" : "#1e293b" }}>
                {s.step}. {s.label}
              </span>
              <StepStatusBadge status={s.status} labelOverride={s.labelOverride} />
            </button>
          );
        })}
      </div>

      {/* Step Body */}
      {loading && !checkData ? (
        <div style={{ padding: "48px 0", textAlign: "center", background: "#ffffff", borderRadius: "10px", border: "1px solid #e2e8f0" }}>
          <Spinner size={28} color="#0047AB" />
          <p style={{ marginTop: "10px", fontSize: "13px", color: "#64748b" }}>Loading P&amp;L cross check...</p>
        </div>
      ) : checkData ? (
        <>
          {activeStep === 1 && (
            <EomCrossCheckStep1Revenue
              selectedClient={selectedClient}
              resetKey={selectedClient || ""}
              targetMonthLabel={targetMonthLabel}
              accountingTool={accountingTool}
              currencySymbol={currencySymbol}
              revenueStep={checkData.steps?.revenue}
              filterMode={filterMode}
              setFilterMode={setFilterMode}
              searchQuery={searchQuery}
              setSearchQuery={setSearchQuery}
              notesEdits={notesEdits}
              onEditNoteField={handleEditNoteField}
              onSaveNote={handleSaveNote}
              aiExplaining={aiExplaining}
              aiExplanations={aiExplanations}
              onDismissAi={() => setAiExplanations(null)}
              onExplainVariancesWithAi={handleExplainVariancesWithAi}
              onApplyAiSuggestion={(sug) => handleSaveNote(sug.itemKey, sug.reasonTag || "", sug.suggestedNote || "")}
              liveRevInspect={liveRevInspect}
              onInspectLiveEntries={handleInspectLiveEntries}
              savingSignoff={savingSignoff}
              isReadOnly={isReadOnly}
              onSaveSignoff={handleSaveSignoff}
              onClearSignoff={handleClearSignoff}
              onOpenInvoice={(invTarget) => setViewingInvoiceTarget(invTarget)}
              onOpenJob={(jobTarget) => setViewingJobTarget(jobTarget)}
              onNextStep={() => setActiveStep(2)}
            />
          )}

          {activeStep === 2 && (
            <EomCrossCheckStep2DirectCosts
              selectedClient={selectedClient}
              targetMonthLabel={targetMonthLabel}
              accountingTool={accountingTool}
              currencySymbol={currencySymbol}
              directCostsStep={checkData.steps?.directCosts}
              savingSignoff={savingSignoff}
              isReadOnly={isReadOnly}
              onSaveSignoff={handleSaveSignoff}
              onClearSignoff={handleClearSignoff}
              onOpenExpense={(bill) =>
                setViewingExpenseTarget({
                  expenseId: bill.expenseId || bill.externalId || bill.id,
                  reference: bill.reference,
                  description: bill.description,
                  clientId: selectedClientObj?.clientId,
                  clientName: selectedClient,
                  fallbackSummary: {
                    client: selectedClient,
                    supplier: bill.supplierName,
                    description: bill.description,
                    amount: bill.amountHome,
                    date: bill.txnDate,
                    status: bill.status,
                  },
                })
              }
              onOpenContractorCell={(cellTarget) =>
                setViewingContractorTarget({
                  ...cellTarget,
                  clientId: selectedClientObj?.clientId,
                  clientName: selectedClient,
                })
              }
              onOpenJob={(jobTarget) => setViewingJobTarget(jobTarget)}
              onOpenSetup={onOpenSetup ? () => onOpenSetup(selectedClient) : null}
              onOpenPushOutgoings={onOpenPushOutgoings ? () => onOpenPushOutgoings(selectedClient) : null}
              onPrevStep={() => setActiveStep(1)}
              onNextStep={() => setActiveStep(3)}
            />
          )}

          {activeStep === 3 && (
            <EomCrossCheckStep3Payroll
              targetMonthLabel={targetMonthLabel}
              accountingTool={accountingTool}
              currencySymbol={currencySymbol}
              payrollStep={checkData.steps?.payroll}
              savingSignoff={savingSignoff}
              savingReclass={savingReclass}
              applyingEaSync={applyingEaSync}
              isReadOnly={isReadOnly}
              onSaveSignoff={handleSaveSignoff}
              onClearSignoff={handleClearSignoff}
              onApplyEaActual={handleApplyEaActual}
              onSaveReclassification={handleSaveReclassification}
              onClearReclassification={handleClearReclassification}
              onOpenEmployeeBreakdown={() =>
                setDetailModal({
                  kind: "payroll_employees",
                  title: "Payroll employee breakdown",
                  subtitle: `${selectedClient} · ${targetMonthLabel}`,
                  employees: checkData.steps?.payroll?.employeeBreakdownRows || [],
                })
              }
              onOpenPayrollImport={onOpenPayrollImport ? () => onOpenPayrollImport(selectedClient) : null}
              onPrevStep={() => setActiveStep(2)}
              onNextStep={() => setActiveStep(4)}
            />
          )}

          {activeStep === 4 && (
            <EomCrossCheckStep4Overheads
              targetMonthLabel={targetMonthLabel}
              accountingTool={accountingTool}
              currencySymbol={currencySymbol}
              overheadsStep={checkData.steps?.overheads}
              savingSignoff={savingSignoff}
              isReadOnly={isReadOnly}
              onSaveSignoff={handleSaveSignoff}
              onClearSignoff={handleClearSignoff}
              onOpenCategoryDetail={(cat) =>
                setDetailModal({
                  kind: "overhead_category",
                  title: cat.category,
                  subtitle: `${selectedClient} · ${targetMonthLabel}`,
                  category: cat,
                })
              }
              onOpenPushOutgoings={onOpenPushOutgoings ? () => onOpenPushOutgoings(selectedClient) : null}
              onPrevStep={() => setActiveStep(3)}
              onNextStep={() => setActiveStep(5)}
            />
          )}

          {activeStep === 5 && (
            <EomCrossCheckStep5ProfitSignoff
              selectedClient={selectedClient}
              targetMonthLabel={targetMonthLabel}
              accountingTool={accountingTool}
              currencySymbol={currencySymbol}
              operatingProfitStep={checkData.steps?.operatingProfit}
              stepChecklist={checkData.stepChecklist || []}
              stepsNeedingReviewCount={checkData.stepsNeedingReviewCount || 0}
              allStepsReadyForSignoff={Boolean(checkData.allStepsReadyForSignoff)}
              isLinkedTaskDone={isLinkedTaskDone}
              hasLinkedTask={Boolean(linkedTask)}
              savingSignoff={savingSignoff}
              isReadOnly={isReadOnly}
              onSaveSignoff={handleSaveSignoff}
              onClearSignoff={handleClearSignoff}
              onJumpToStep={(s) => setActiveStep(s)}
              onCompleteEomTask={handleCompleteTask}
              onPrevStep={() => setActiveStep(4)}
            />
          )}
        </>
      ) : null}

      {/* In-Place Pop-Up Modals */}
      <PmaJobModalHost
        isOpen={Boolean(viewingJobTarget)}
        target={viewingJobTarget}
        isAdmin={isSysAdmin}
        onClose={() => setViewingJobTarget(null)}
        onJobSaved={() => loadCrossCheck(selectedClient, selectedMonthKey, { silent: true })}
        onJobDeleted={() => loadCrossCheck(selectedClient, selectedMonthKey, { silent: true })}
      />

      <InvoiceDetailsModal
        isOpen={Boolean(viewingInvoiceTarget)}
        target={viewingInvoiceTarget}
        invoicesClient={selectedClientObj}
        surface="pma"
        isAdmin={isSysAdmin}
        onClose={() => setViewingInvoiceTarget(null)}
      />

      <ExpenseDetailsModal
        isOpen={Boolean(viewingExpenseTarget)}
        target={viewingExpenseTarget}
        expensesClient={selectedClientObj}
        surface="pma"
        isAdmin={isSysAdmin}
        onClose={() => setViewingExpenseTarget(null)}
      />

      <OutgoingsDetailModal
        isOpen={Boolean(viewingContractorTarget)}
        target={viewingContractorTarget}
        isAdmin={isSysAdmin}
        onClose={() => setViewingContractorTarget(null)}
        onSaved={() => loadCrossCheck(selectedClient, selectedMonthKey, { silent: true })}
      />

      <EomCrossCheckDetailModal
        detail={detailModal}
        currencySymbol={currencySymbol}
        targetMonthLabel={targetMonthLabel}
        onClose={() => setDetailModal(null)}
        onOpenExpense={(bill) =>
          setViewingExpenseTarget({
            expenseId: bill.expenseId || bill.externalId || bill.id,
            reference: bill.reference,
            description: bill.description,
            clientId: selectedClientObj?.clientId,
            clientName: selectedClient,
            fallbackSummary: {
              client: selectedClient,
              supplier: bill.supplierName,
              description: bill.description,
              amount: bill.amountHome,
              date: bill.txnDate,
              status: bill.status,
            },
          })
        }
        onOpenSetup={onOpenSetup ? () => onOpenSetup(selectedClient) : null}
      />
    </div>
  );
}
