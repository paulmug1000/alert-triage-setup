import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Spinner from "./Spinner";
import EditClientSelector from "./EditClientSelector";
import UnmappedPlCategoriesBanner from "./UnmappedPlCategoriesBanner";
import { useAuth } from "../hooks/useAuth";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../hooks/useModalEscape";
import { useMobileVisualViewport, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { toast, dismissToast } from "../utils/toastManager";

export default function PushOutgoingsTab({
  allOutgoingsClients = [],
  eomMonthKey = "",
  initialClient = "",
  onClearInitialClient,
  onTaskMarkedDone,
  eomAllTasks = [],
  styles = {},
  managedClient,
  onClearManagedClient,
  isAdmin = false
}) {
  const { user } = useAuth();
  const isReadOnly = Boolean(user?.isReadOnly);
  const [selectedClient, setSelectedClient] = useState(initialClient || managedClient?.clientName || "");
  const [plData, setPlData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [showPushHeldWarnModal, setShowPushHeldWarnModal] = useState(false);
  const mobileViewport = useMobileVisualViewport(Boolean(showPushHeldWarnModal));

  // Toggle for including unreconciled items (default: true)
  const [includeUnreconciled, setIncludeUnreconciled] = useState(true);

  // Independent checkbox states for both modes
  // With adds: columns T..Y (including unreconciled)
  // Standard: columns F..K (not including unreconciled)
  const [checkedMonthsWithAdds, setCheckedMonthsWithAdds] = useState({});
  const [checkedMonthsStandard, setCheckedMonthsStandard] = useState({});

  // Action states
  const [pullingPl, setPullingPl] = useState(false);
  const [pushingOutgoings, setPushingOutgoings] = useState(false);
  const setStatusMsg = useCallback((next) => {
    if (!next || !next.text) {
      dismissToast("eom-push-outgoings");
      return;
    }
    const t = next.type === "error" ? "error" : next.type === "warning" ? "warning" : next.type === "info" ? "info" : "success";
    toast[t](next.text, { id: "eom-push-outgoings" });
  }, []);

  // Sync initialClient / managedClient prop if changed externally
  useEffect(() => {
    if (managedClient?.clientName && managedClient.clientName !== selectedClient) {
      setSelectedClient(managedClient.clientName);
    } else if (initialClient && initialClient !== selectedClient) {
      setSelectedClient(initialClient);
      if (onClearInitialClient) onClearInitialClient();
    }
  }, [initialClient, onClearInitialClient, managedClient, selectedClient]);

  const handleBackToClients = () => {
    if (managedClient && onClearManagedClient) {
      onClearManagedClient();
    } else {
      setSelectedClient("");
      setPlData(null);
      if (onClearInitialClient) onClearInitialClient();
    }
  };

  // Load PLComp data when client changes
  const plReqSeqRef = useRef(0);
  const loadPlCompData = useCallback(async (clientNameToLoad, { keepStatus = false } = {}) => {
    const reqSeq = ++plReqSeqRef.current;
    const target = clientNameToLoad || selectedClient;
    if (!target) {
      setPlData(null);
      return;
    }
    setLoading(true);
    setError("");
    if (!keepStatus) setStatusMsg(null);

    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_get_plcomp_data",
          clientName: target,
          workMonthKey: eomMonthKey,
        })
      });
      const data = await resp.json().catch(() => ({}));
      if (plReqSeqRef.current !== reqSeq) return;
      if (!resp.ok || !data?.success) {
        throw new Error(data?.error || (isAdmin ? "Failed to load PLComp data" : "Failed to load P&L data"));
      }
      setPlData(data);

      const getSelKey = (m) => m.monthKey || m.colLetter || String(m.colIndex);

      // Initialize checked months for both modes from sheet
      const initialCheckedAdds = {};
      const addsMonths = data.includingUnreconciled?.months || data.months || [];
      addsMonths.forEach(m => {
        initialCheckedAdds[getSelKey(m)] = !!m.checked;
      });
      setCheckedMonthsWithAdds(initialCheckedAdds);

      const initialCheckedStd = {};
      const stdMonths = data.notIncludingUnreconciled?.months || [];
      stdMonths.forEach(m => {
        initialCheckedStd[getSelKey(m)] = !!m.checked;
      });
      setCheckedMonthsStandard(initialCheckedStd);
    } catch (err) {
      if (plReqSeqRef.current !== reqSeq) return;
      console.error("Error loading PLComp data:", err);
      const rawErr = err?.message || "Failed to load P&L data";
      setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
    } finally {
      if (plReqSeqRef.current === reqSeq) setLoading(false);
    }
  }, [selectedClient, isAdmin, eomMonthKey, setStatusMsg]);

  useEffect(() => {
    setShowPushHeldWarnModal(false);
    if (selectedClient) {
      loadPlCompData(selectedClient);
    } else {
      setPlData(null);
    }
  }, [selectedClient, loadPlCompData]);

  const quarantinedCategories = useMemo(() => {
    return Array.isArray(plData?.quarantinedCategories) ? plData.quarantinedCategories : [];
  }, [plData?.quarantinedCategories]);

  useModalEscape(
    Boolean(showPushHeldWarnModal && quarantinedCategories.length > 0),
    () => setShowPushHeldWarnModal(false),
    {
      priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
      isSaving: Boolean(pushingOutgoings),
    }
  );

  // Client info from allOutgoingsClients
  const currentClientInfo = useMemo(() => {
    return (allOutgoingsClients || []).find(c => c.clientName === selectedClient) || null;
  }, [allOutgoingsClients, selectedClient]);

  // Active dataset based on includeUnreconciled toggle
  const activeData = useMemo(() => {
    if (!plData) return { months: [], sections: [] };
    if (includeUnreconciled) {
      return plData.includingUnreconciled || { months: plData.months || [], sections: plData.sections || [] };
    } else {
      return plData.notIncludingUnreconciled || { months: [], sections: [] };
    }
  }, [plData, includeUnreconciled]);

  const getMonthSelectionKey = (m) => m?.monthKey || m?.colLetter || String(m?.colIndex ?? "");

  // Current checked state based on includeUnreconciled toggle
  const currentChecked = includeUnreconciled ? checkedMonthsWithAdds : checkedMonthsStandard;

  // Toggle checkbox for a specific month
  const toggleMonth = (selKey) => {
    if (includeUnreconciled) {
      setCheckedMonthsWithAdds(prev => ({
        ...prev,
        [selKey]: !prev[selKey]
      }));
    } else {
      setCheckedMonthsStandard(prev => ({
        ...prev,
        [selKey]: !prev[selKey]
      }));
    }
  };

  const selectedColCount = useMemo(() => {
    return Object.values(currentChecked).filter(Boolean).length;
  }, [currentChecked]);

  const handleSelectAll = (select) => {
    const updated = {};
    (activeData.months || []).forEach(m => {
      updated[getMonthSelectionKey(m)] = !!select;
    });
    if (includeUnreconciled) {
      setCheckedMonthsWithAdds(updated);
    } else {
      setCheckedMonthsStandard(updated);
    }
  };

  // Pull fresh P&L handler
  const handlePullFreshPl = async () => {
    if (isReadOnly || !selectedClient) return;
    setPullingPl(true);
    setStatusMsg(null);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_pull_fresh_pl",
          clientName: selectedClient,
        })
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data?.success) {
        throw new Error(data?.error || "Failed to pull fresh P&L data");
      }
      setStatusMsg({
        type: "success",
        text: `✓ ${data.message || "Fresh P&L pulled successfully."}`
      });
      // Refresh table data and C1 timestamp while keeping status banner visible
      await loadPlCompData(selectedClient, { keepStatus: true });
    } catch (err) {
      console.error("Pull P&L error:", err);
      const rawErr = err?.message || "Failed to pull fresh P&L data";
      setStatusMsg({ type: "error", text: isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr) });
    } finally {
      setPullingPl(false);
    }
  };

  const highlightedMonthKeys = useMemo(() => {
    const months = activeData.months || [];
    const checkedKeys = months
      .filter((m) => !!currentChecked[getMonthSelectionKey(m)])
      .map((m) => m.monthKey)
      .filter(Boolean);
    if (checkedKeys.length > 0) return checkedKeys;
    return months.map((m) => m.monthKey).filter(Boolean);
  }, [activeData.months, currentChecked]);

  // Execute push outgoings request
  const executePushOutgoings = async () => {
    if (!selectedClient) return;
    const selectedCols = Object.entries(currentChecked)
      .filter(([, checked]) => checked)
      .map(([col]) => col);

    if (selectedCols.length === 0) {
      setStatusMsg({ type: "warning", text: "Please select at least one month checkbox to push." });
      return;
    }

    setPushingOutgoings(true);
    setStatusMsg(null);

    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_push_outgoings",
          clientName: selectedClient,
          selectedMonths: selectedCols,
          includeUnreconciled,
          workMonthKey: eomMonthKey
        })
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data?.success) {
        throw new Error(data?.error || (isAdmin ? "Failed to push outgoings" : "Failed to push expenses"));
      }

      const entityWord = isAdmin ? "Outgoings" : "Expenses";
      const heldAfterPush = Array.isArray(data?.quarantinedCategories) ? data.quarantinedCategories : quarantinedCategories;
      let statusType = "success";
      let statusText = `${entityWord} pushed (${includeUnreconciled ? "including unreconciled items" : "not including unreconciled items"}) for ${selectedCols.length} month${selectedCols.length !== 1 ? "s" : ""}.`;

      if (heldAfterPush.length > 0) {
        statusType = "warning";
        const catWord = heldAfterPush.length === 1 ? "category is" : "categories are";
        statusText = `${entityWord} pushed for ${selectedCols.length} month${selectedCols.length !== 1 ? "s" : ""}, excluding ${heldAfterPush.length} new accounting ${catWord} held pending mapping below.`;
        if (data.skippedTaskCompleteDueToQuarantine) {
          statusText += " The EoM task was not marked complete because held costs are excluded from the P&L.";
        }
      } else {
        statusText = `✓ ${statusText}`;
        if (data.markedTaskDone) {
          statusText += isAdmin
            ? ` Task "Use PLComp..." automatically marked done for ${data.targetMonthLabel || "the current month"}!`
            : ` Push expenses task automatically marked done for ${data.targetMonthLabel || "the current month"}!`;
          if (onTaskMarkedDone) {
            const clientTask = (eomAllTasks || []).find(t =>
              t.clientName === selectedClient &&
              (t.linkedFunction === "push_outgoings" || String(t.name || "").toLowerCase().includes("plcomp"))
            );
            if (clientTask) {
              onTaskMarkedDone(selectedClient, clientTask.taskId);
            }
          }
        }
      }

      if (data.warnings && data.warnings.length > 0) {
        const joinedWarn = data.warnings.join("; ");
        statusText += ` Warnings: ${isAdmin ? joinedWarn : sanitizeSpreadsheetTerms(joinedWarn)}`;
      }

      setStatusMsg({ type: statusType, text: statusText });

      // Refresh PLComp data while preserving status & warnings banner
      await loadPlCompData(selectedClient, { keepStatus: true });
    } catch (err) {
      console.error("Push outgoings error:", err);
      const rawErr = err?.message || "Failed to push outgoings";
      setStatusMsg({ type: "error", text: isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr) });
    } finally {
      setPushingOutgoings(false);
    }
  };

  // Push outgoings handler (guards when held categories exist)
  const handlePushOutgoings = async () => {
    if (isReadOnly || !selectedClient) return;
    const selectedCols = Object.entries(currentChecked)
      .filter(([, checked]) => checked)
      .map(([col]) => col);

    if (selectedCols.length === 0) {
      setStatusMsg({ type: "warning", text: "Please select at least one month checkbox to push." });
      return;
    }

    if (quarantinedCategories.length > 0) {
      setShowPushHeldWarnModal(true);
      return;
    }

    await executePushOutgoings();
  };

  // Format last updated timestamp defensively (handles Google Sheets serial numbers or formatted strings)
  const formattedLastUpdated = useMemo(() => {
    const raw = plData?.lastUpdated;
    if (raw === null || raw === undefined || raw === "") return "";
    const s = String(raw).trim();
    if (!s) return "";
    if (typeof raw === "number" || /^\d{4,5}(\.\d+)?$/.test(s)) {
      const serial = typeof raw === "number" ? raw : parseFloat(s);
      if (Number.isFinite(serial) && serial > 20000 && serial < 90000) {
        const intDays = Math.floor(serial);
        const frac = serial - intDays;
        const baseDate = new Date(Date.UTC(1899, 11, 30) + intDays * 86400000);
        if (Math.abs(frac) >= 1e-5) {
          const totalMins = Math.round(frac * 1440);
          const dt = new Date(baseDate.getTime() + totalMins * 60000);
          return dt.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
        }
        return baseDate.toLocaleDateString("en-GB", { dateStyle: "medium", timeZone: "UTC" });
      }
    }
    return s;
  }, [plData?.lastUpdated]);

  return (
    <div style={{ width: "100%", maxWidth: "100%", boxSizing: "border-box" }}>
      {/* Top Header Card */}
      {/* Top Header Card */}
      <div style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "8px",
        padding: "16px 20px",
        marginBottom: "20px",
        boxShadow: "0 1px 3px rgba(0,0,0,0.06)"
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
          {selectedClient && !managedClient && (allOutgoingsClients || []).length > 1 && (
            <button
              type="button"
              onClick={handleBackToClients}
              style={{
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                cursor: "pointer",
                padding: "6px 12px",
                fontSize: "16px",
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
            <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700, color: "#1e293b", display: "flex", alignItems: "center", gap: "8px" }}>
              <span>{isAdmin ? "Push outgoings" : "Push expenses"}</span>
            </h1>
            {selectedClient ? (
              <div style={{ margin: "3px 0 0", fontSize: "14px", fontWeight: 600, color: "#0047AB" }}>
                {selectedClient}
              </div>
            ) : (
              <p style={{ margin: "4px 0 0", fontSize: "13px", color: "#64748b" }}>
                Select a client to push {isAdmin ? "outgoings" : "expenses"}
              </p>
            )}
          </div>
        </div>

        {/* Selected Client Status & Actions Toolbar */}
        {selectedClient && (
          <div style={{
            marginTop: "18px",
            paddingTop: "16px",
            borderTop: "1px solid #f1f5f9",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "12px"
          }}>
            {/* Mode Toggle: Including vs Not including unreconciled items */}
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <div style={{
                display: "inline-flex",
                alignItems: "center",
                background: "#f1f5f9",
                borderRadius: "8px",
                padding: "3px",
                border: "1px solid #e2e8f0",
                gap: "2px"
              }}>
                <button
                  type="button"
                  onClick={() => setIncludeUnreconciled(true)}
                  title={isAdmin ? "Pull actuals including unreconciled items from PLComp columns T-Y and run pushOutgoingsWithPLAddsToClientSheet" : "Include unreconciled items when pushing P&L actuals"}
                  style={{
                    padding: "5px 11px",
                    fontSize: "12px",
                    fontWeight: includeUnreconciled ? "700" : "500",
                    color: includeUnreconciled ? "#0369a1" : "#64748b",
                    background: includeUnreconciled ? "#ffffff" : "transparent",
                    border: includeUnreconciled ? "1px solid #bae6fd" : "1px solid transparent",
                    borderRadius: "6px",
                    cursor: "pointer",
                    boxShadow: includeUnreconciled ? "0 1px 2px rgba(0,0,0,0.05)" : "none",
                    transition: "all 0.15s ease"
                  }}
                >
                  Including unreconciled items
                </button>
                <button
                  type="button"
                  onClick={() => setIncludeUnreconciled(false)}
                  title={isAdmin ? "Pull standard actuals from PLComp columns F-K and run pushOutgoingsToClientSheet" : "Push reconciled P&L actuals only"}
                  style={{
                    padding: "5px 11px",
                    fontSize: "12px",
                    fontWeight: !includeUnreconciled ? "700" : "500",
                    color: !includeUnreconciled ? "#0f172a" : "#64748b",
                    background: !includeUnreconciled ? "#ffffff" : "transparent",
                    border: !includeUnreconciled ? "1px solid #cbd5e1" : "1px solid transparent",
                    borderRadius: "6px",
                    cursor: "pointer",
                    boxShadow: !includeUnreconciled ? "0 1px 2px rgba(0,0,0,0.05)" : "none",
                    transition: "all 0.15s ease"
                  }}
                >
                  Not including unreconciled items
                </button>
              </div>
            </div>

            {/* Last Updated Timestamp & Top Action Buttons */}
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <div style={{
                fontSize: "12px",
                color: formattedLastUpdated ? "#0369a1" : "#64748b",
                background: formattedLastUpdated ? "#e0f2fe" : "#f8fafc",
                padding: "6px 10px",
                borderRadius: "6px",
                border: `1px solid ${formattedLastUpdated ? "#bae6fd" : "#e2e8f0"}`,
                display: "inline-flex",
                alignItems: "center",
                gap: "5px"
              }}>
                <svg width="13" height="13" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
                  <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm1-12a1 1 0 10-2 0v4a1 1 0 00.293.707l2.828 2.829a1 1 0 101.415-1.415L11 9.586V6z" clipRule="evenodd" />
                </svg>
                <span>Last updated: <strong>{formattedLastUpdated || "-"}</strong>{isAdmin ? " (cell C1)" : ""}</span>
              </div>

              <button
                onClick={handlePullFreshPl}
                disabled={isReadOnly || pullingPl || pushingOutgoings || loading}
                title={isAdmin ? "Runs the PullPLBasedOn GAS function on the client's master sheet" : "Pull latest P&L figures from the accounting software"}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "7px",
                  padding: "8px 16px",
                  background: "#ffffff",
                  border: "1px solid #0284c7",
                  color: "#0284c7",
                  borderRadius: "7px",
                  fontWeight: "600",
                  fontSize: "13px",
                  cursor: (pullingPl || pushingOutgoings || loading) ? "not-allowed" : "pointer",
                  opacity: (pullingPl || pushingOutgoings || loading) ? 0.6 : 1,
                  transition: "all 0.15s ease"
                }}
              >
                {pullingPl ? <Spinner size={14} color="#0284c7" /> : <span>↻</span>}
                <span>{pullingPl ? "Pulling P&L..." : "Pull fresh P&L"}</span>
              </button>

              <button
                onClick={handlePushOutgoings}
                disabled={isReadOnly || pushingOutgoings || pullingPl || loading || selectedColCount === 0}
                title={isAdmin
                  ? (includeUnreconciled
                    ? "Saves selected checkboxes to PLComp!T87:Y87 and runs pushOutgoingsWithPLAddsToClientSheet"
                    : "Saves selected checkboxes to PLComp!F87:K87 and runs pushOutgoingsToClientSheet")
                  : `Pushes the selected months' P&L figures to ${isAdmin ? "Outgoings" : "Expenses"}`
                }
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "7px",
                  padding: "8px 18px",
                  background: selectedColCount === 0 ? "#94a3b8" : "#0284c7",
                  border: "none",
                  color: "#ffffff",
                  borderRadius: "7px",
                  fontWeight: "600",
                  fontSize: "13px",
                  cursor: (isReadOnly || pushingOutgoings || pullingPl || loading || selectedColCount === 0) ? "not-allowed" : "pointer",
                  boxShadow: selectedColCount > 0 ? "0 2px 4px rgba(2, 132, 199, 0.25)" : "none",
                  transition: "all 0.15s ease"
                }}
              >
                {pushingOutgoings ? <Spinner size={14} color="#ffffff" /> : null}
                <span>{pushingOutgoings ? (isAdmin ? "Pushing outgoings..." : "Pushing expenses...") : `Push selected month(s)${selectedColCount > 0 ? ` (${selectedColCount})` : ""}`}</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {selectedClient && !loading && quarantinedCategories.length > 0 && (
        <UnmappedPlCategoriesBanner
          bannerId="push-outgoings-unmapped-categories-banner"
          categories={quarantinedCategories}
          clientId={currentClientInfo?.clientId || ""}
          clientName={selectedClient}
          highlightedMonthKeys={highlightedMonthKeys}
          isReadOnly={isReadOnly}
          isAdmin={isAdmin}
          onCategoryClassified={async ({ categoryName }) => {
            setStatusMsg({
              type: "success",
              text: `✓ Mapped "${categoryName}" and synced P&L actuals.`,
            });
            await loadPlCompData(selectedClient, { keepStatus: true });
          }}
        />
      )}

      {/* Main Content Area */}
      {!selectedClient ? (
        <EditClientSelector
          clients={allOutgoingsClients || []}
          onSelectClient={(c) => {
            const name = c.clientName || c.name || c;
            setSelectedClient(name);
          }}
          loading={loading}
          title={`Select a client to push ${isAdmin ? "outgoings" : "expenses"}:`}
        />
      ) : loading ? (
        /* Loading Spinner */
        <div style={{
          background: "#ffffff",
          border: "1px solid #e2e8f0",
          borderRadius: "12px",
          padding: "60px 20px",
          textAlign: "center"
        }}>
          <Spinner size={32} color="#0284c7" />
          <div style={{ marginTop: "14px", fontSize: "14px", fontWeight: "600", color: "#475569" }}>
            {isAdmin ? `Loading PLComp data for ${selectedClient}...` : `Loading P&L data for ${selectedClient}...`}
          </div>
          <div style={{ fontSize: "12px", color: "#94a3b8", marginTop: "4px" }}>
            {isAdmin ? "Reading C1, F1:J1, and expense sections from master spreadsheet" : "Retrieving latest P&L expense sections"}
          </div>
        </div>
      ) : error ? (
        /* Error Display */
        <div style={{
          background: "#ffffff",
          border: "1px solid #fecaca",
          borderRadius: "12px",
          padding: "32px 24px",
          textAlign: "center"
        }}>
          <div style={{ fontSize: "22px", fontWeight: 700, color: "#dc2626", marginBottom: "8px" }}>!</div>
          <h4 style={{ margin: "0 0 6px", fontSize: "15px", fontWeight: "700", color: "#991b1b" }}>
            {isAdmin ? "Failed to load PLComp" : "Failed to load P&L data"}
          </h4>
          <p style={{ margin: "0 0 16px", fontSize: "13px", color: "#b91c1c" }}>{error}</p>
          <button
            onClick={() => loadPlCompData(selectedClient)}
            style={{
              padding: "7px 16px",
              background: "#0284c7",
              color: "#ffffff",
              border: "none",
              borderRadius: "6px",
              fontSize: "13px",
              fontWeight: "600",
              cursor: "pointer"
            }}
          >
            Retry
          </button>
        </div>
      ) : !activeData || !activeData.sections || activeData.sections.length === 0 ? (
        /* No sections found */
        <div style={{
          background: "#ffffff",
          border: "1px solid #e2e8f0",
          borderRadius: "12px",
          padding: "40px 20px",
          textAlign: "center"
        }}>
          <div style={{ fontSize: "22px", fontWeight: 700, marginBottom: "8px" }}>i</div>
          <h4 style={{ margin: "0 0 6px", fontSize: "15px", fontWeight: "700", color: "#1e293b" }}>
            {isAdmin ? "No expense sections found in PLComp" : "No expense sections found"}
          </h4>
          <p style={{ margin: 0, fontSize: "13px", color: "#64748b" }}>
            {isAdmin
              ? `No labeled accounts were found under Costs of sale, Overheads, or Non-operating sections on ${selectedClient}'s PLComp sheet.`
              : `No labeled accounts were found under Costs of sale, Overheads, or Non-operating sections for ${selectedClient}.`}
          </p>
        </div>
      ) : (
        /* Data Table */
        <div style={{
          background: "#ffffff",
          border: "1px solid #e2e8f0",
          borderRadius: "12px",
          overflow: "hidden",
          boxShadow: "0 1px 3px rgba(0,0,0,0.03)"
        }}>
          {/* Table Controls Bar */}
          <div style={{
            padding: "10px 18px",
            background: "#f8fafc",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            fontSize: "12px"
          }}>
            <div style={{ color: "#64748b" }}>
              Showing <strong>{activeData.sections.reduce((acc, s) => acc + s.rows.length, 0)}</strong> accounts across <strong>{activeData.sections.length}</strong> sections
              {" • "}<span style={{ color: includeUnreconciled ? "#0369a1" : "#475569", fontWeight: "600" }}>{includeUnreconciled ? `Including unreconciled items${isAdmin ? " (cols T–Y)" : ""}` : `Not including unreconciled items${isAdmin ? " (cols F–K)" : ""}`}</span>
            </div>
            <div style={{ display: "flex", gap: "10px" }}>
              <button
                onClick={() => handleSelectAll(true)}
                disabled={isReadOnly}
                style={{ background: "none", border: "none", color: isReadOnly ? "#94a3b8" : "#0284c7", cursor: isReadOnly ? "not-allowed" : "pointer", fontSize: "12px", fontWeight: "600", padding: 0 }}
              >
                Select all {(activeData.months || []).length} months
              </button>
              <span style={{ color: "#cbd5e1" }}>|</span>
              <button
                type="button"
                disabled={isReadOnly}
                onClick={() => handleSelectAll(false)}
                style={{ background: "none", border: "none", color: isReadOnly ? "#94a3b8" : "#64748b", cursor: isReadOnly ? "not-allowed" : "pointer", fontSize: "12px", fontWeight: "500", padding: 0 }}
              >
                Clear all
              </button>
            </div>
          </div>

          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
              <thead>
                {/* 1. Push checkbox Header Row */}
                <tr style={{ background: "#f1f5f9", borderBottom: "1px solid #e2e8f0" }}>
                  <th style={{
                    padding: "10px 16px",
                    textAlign: "left",
                    color: "#475569",
                    fontWeight: "700",
                    fontSize: "11px",
                    textTransform: "uppercase",
                    letterSpacing: "0.5px",
                    width: "34%"
                  }}>
                    Push checkbox
                  </th>
                  {(activeData.months || []).map(m => {
                    const selKey = getMonthSelectionKey(m);
                    const isChecked = !!currentChecked[selKey];
                    const colWidth = `${66 / Math.max(1, (activeData.months || []).length)}%`;
                    return (
                      <th key={selKey} style={{
                        padding: "8px 12px",
                        textAlign: "right",
                        width: colWidth
                      }}>
                        <label style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          cursor: isReadOnly ? "not-allowed" : "pointer",
                          opacity: isReadOnly ? 0.6 : 1,
                          background: isChecked ? "#e0f2fe" : "#ffffff",
                          padding: "4px 8px",
                          borderRadius: "6px",
                          border: `1px solid ${isChecked ? "#0284c7" : "#cbd5e1"}`,
                          transition: "all 0.15s ease"
                        }}>
                          <input
                            type="checkbox"
                            disabled={isReadOnly}
                            checked={isChecked}
                            onChange={() => toggleMonth(selKey)}
                            style={{ cursor: isReadOnly ? "not-allowed" : "pointer", accentColor: "#0284c7" }}
                          />
                          <span style={{
                            fontSize: "11px",
                            fontWeight: "700",
                            color: isChecked ? "#0369a1" : "#475569"
                          }}>
                            Push
                          </span>
                        </label>
                      </th>
                    );
                  })}
                </tr>

                {/* 2. Month Labels Header Row */}
                <tr style={{ background: "#f8fafc", borderBottom: "2px solid #cbd5e1" }}>
                  <th style={{
                    padding: "10px 16px",
                    textAlign: "left",
                    color: "#1e293b",
                    fontWeight: "700",
                    fontSize: "12px",
                    textTransform: "uppercase",
                    letterSpacing: "0.5px"
                  }}>
                    Account / category
                  </th>
                  {(activeData.months || []).map(m => {
                    const selKey = getMonthSelectionKey(m);
                    const isChecked = !!currentChecked[selKey];
                    return (
                      <th key={selKey} style={{
                        padding: "10px 16px",
                        textAlign: "right",
                        color: isChecked ? "#0369a1" : "#0f172a",
                        fontWeight: "700",
                        fontSize: "13px"
                      }}>
                        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end" }}>
                          <span>{m.header}</span>
                          {isAdmin && m.colLetter && (
                            <span style={{ fontSize: "10px", fontWeight: "500", color: "#94a3b8" }}>
                              Col {m.colLetter}
                            </span>
                          )}
                        </div>
                      </th>
                    );
                  })}
                </tr>
              </thead>

              <tbody>
                {activeData.sections.map((section, sIdx) => (
                  <React.Fragment key={section.title}>
                    {/* Section Header Row */}
                    <tr style={{
                      background: "#f1f5f9",
                      borderTop: sIdx > 0 ? "2px solid #e2e8f0" : "none",
                      borderBottom: "1px solid #cbd5e1"
                    }}>
                      <td colSpan={(activeData.months?.length || 6) + 1} style={{
                        padding: "8px 16px",
                        fontSize: "12px",
                        fontWeight: "700",
                        color: "#0f172a",
                        textTransform: "uppercase",
                        letterSpacing: "0.5px"
                      }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                          <span>{section.title}</span>
                          <span style={{
                            fontSize: "11px",
                            fontWeight: "600",
                            background: "#e2e8f0",
                            color: "#475569",
                            padding: "2px 7px",
                            borderRadius: "10px"
                          }}>
                            {section.rows.length} {section.rows.length === 1 ? "account" : "accounts"}
                          </span>
                        </div>
                      </td>
                    </tr>

                    {/* Section Account Rows */}
                    {section.rows.map((row, rIdx) => (
                      <tr
                        key={`${section.title}-${row.label}-${rIdx}`}
                        style={{
                          borderBottom: "1px solid #f1f5f9",
                          background: rIdx % 2 === 1 ? "#fafbfc" : "#ffffff",
                          transition: "background-color 0.1s"
                        }}
                        onMouseEnter={e => { e.currentTarget.style.backgroundColor = "#f0f9ff"; }}
                        onMouseLeave={e => { e.currentTarget.style.backgroundColor = rIdx % 2 === 1 ? "#fafbfc" : "#ffffff"; }}
                      >
                        <td style={{
                          padding: "8px 16px",
                          color: "#1e293b",
                          fontWeight: "500"
                        }}>
                          {row.label}
                        </td>
                        {row.values.map((val, vIdx) => {
                          const m = (activeData.months || [])[vIdx];
                          const selKey = getMonthSelectionKey(m);
                          const isColChecked = !!currentChecked[selKey];
                          const isZero = val === "0.00" || val === "0" || !val;
                          return (
                            <td
                              key={selKey || vIdx}
                              style={{
                                padding: "8px 16px",
                                textAlign: "right",
                                fontFamily: "monospace",
                                fontSize: "13px",
                                color: isZero ? "#94a3b8" : "#0f172a",
                                background: isColChecked ? (isZero ? "rgba(224, 242, 254, 0.25)" : "rgba(224, 242, 254, 0.45)") : "transparent",
                                fontWeight: !isZero ? "600" : "400"
                              }}
                            >
                              {val || "0.00"}
                            </td>
                          );
                        })}
                      </tr>
                    ))}

                    {/* Section Total Row */}
                    <tr style={{
                      background: "#f8fafc",
                      borderTop: "2px solid #cbd5e1",
                      borderBottom: "1px solid #e2e8f0"
                    }}>
                      <td style={{
                        padding: "10px 16px",
                        fontWeight: "700",
                        color: "#0f172a",
                        fontSize: "13px"
                      }}>
                        {section.totalLabel || (section.sectionKey === "delivery" ? "Total other expenses - delivery" : section.sectionKey === "nonDelivery" ? "Total other expenses - non-del" : `Total ${section.title.toLowerCase()}`)}
                      </td>
                      {(activeData.months || []).map((m, vIdx) => {
                        const selKey = getMonthSelectionKey(m);
                        const isColChecked = !!currentChecked[selKey];
                        const totalVal = section.plTotals?.[vIdx] || "0.00";
                        const isZero = totalVal === "0.00" || totalVal === "0" || !totalVal;
                        return (
                          <td
                            key={`total-${selKey || vIdx}`}
                            style={{
                              padding: "10px 16px",
                              textAlign: "right",
                              fontFamily: "monospace",
                              fontSize: "13px",
                              color: isZero ? "#94a3b8" : "#0f172a",
                              background: isColChecked ? "rgba(224, 242, 254, 0.55)" : "transparent",
                              fontWeight: "700"
                            }}
                          >
                            {totalVal}
                          </td>
                        );
                      })}
                    </tr>

                    {/* Existing Outgoings Tab Total Row */}
                    <tr style={{
                      background: "#ffffff",
                      borderBottom: "1px solid #f1f5f9"
                    }}>
                      <td style={{
                        padding: "6px 16px 6px 28px",
                        fontSize: "11px",
                        fontStyle: "italic",
                        color: "#64748b"
                      }}>
                        {isAdmin ? "Existing Outgoings tab total" : "Existing Expenses total"}
                      </td>
                      {(activeData.months || []).map((m, vIdx) => {
                        const selKey = getMonthSelectionKey(m);
                        const isColChecked = !!currentChecked[selKey];
                        const outVal = section.outgoingsTotals?.[vIdx] || "0.00";
                        return (
                          <td
                            key={`out-${selKey || vIdx}`}
                            style={{
                              padding: "6px 16px",
                              textAlign: "right",
                              fontFamily: "monospace",
                              fontSize: "11px",
                              fontStyle: "italic",
                              color: "#64748b",
                              background: isColChecked ? "rgba(224, 242, 254, 0.2)" : "transparent"
                            }}
                          >
                            {outVal}
                          </td>
                        );
                      })}
                    </tr>

                    {/* Difference Row */}
                    <tr style={{
                      background: "#ffffff",
                      borderBottom: (section.depreciationInfo?.hasDepreciation || section.rechargedRecoveryInfo?.hasRechargedRecovery) ? "1px dashed #cbd5e1" : "2px solid #e2e8f0"
                    }}>
                      <td style={{
                        padding: "6px 16px 8px 28px",
                        fontSize: "11px",
                        fontStyle: "italic",
                        color: "#475569",
                        fontWeight: "500"
                      }}>
                        Difference (P&amp;L − {isAdmin ? "Outgoings" : "Expenses"})
                      </td>
                      {(activeData.months || []).map((m, vIdx) => {
                        const selKey = getMonthSelectionKey(m);
                        const isColChecked = !!currentChecked[selKey];
                        const diffVal = section.differences?.[vIdx] || "0.00";
                        const diffRaw = section.differencesRaw?.[vIdx] ?? 0;
                        const isExactZero = Math.abs(diffRaw) < 0.01;
                        return (
                          <td
                            key={`diff-${selKey || vIdx}`}
                            style={{
                              padding: "6px 16px 8px",
                              textAlign: "right",
                              fontFamily: "monospace",
                              fontSize: "11px",
                              fontStyle: "italic",
                              color: isExactZero ? "#16a34a" : "#b45309",
                              fontWeight: isExactZero ? "500" : "600",
                              background: isColChecked ? "rgba(224, 242, 254, 0.2)" : "transparent"
                            }}
                          >
                            {diffVal}
                          </td>
                        );
                      })}
                    </tr>

                    {/* Depreciation Note Row (for Total other expenses - non-del) */}
                    {section.depreciationInfo?.hasDepreciation && (
                      <tr style={{ background: "#f8fafc", borderBottom: section.rechargedRecoveryInfo?.hasRechargedRecovery ? "1px dashed #cbd5e1" : "2px solid #e2e8f0" }}>
                        <td colSpan={(activeData.months?.length || 6) + 1} style={{ padding: "12px 18px" }}>
                          <div style={{
                            background: "#f0f9ff",
                            border: "1px solid #bae6fd",
                            borderRadius: "8px",
                            padding: "12px 16px",
                            fontSize: "12px",
                            color: "#0369a1",
                            lineHeight: "1.5"
                          }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px", fontWeight: "700", fontSize: "13px", color: "#0c4a6e" }}>
                              <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor">
                                <path fillRule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z" clipRule="evenodd" />
                              </svg>
                              <span>Depreciation note</span>
                            </div>
                            <p style={{ margin: "0 0 8px 0", color: "#0369a1" }}>
                              {isAdmin ? section.depreciationInfo.summaryText : sanitizeSpreadsheetTerms(section.depreciationInfo.summaryText)}
                            </p>

                            {/* Per-month breakdown comparison cards */}
                            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "8px" }}>
                              {(section.depreciationInfo.perMonth || []).map((pm, pmIdx) => (
                                <div
                                  key={getMonthSelectionKey(pm) || pm.monthHeader || pmIdx}
                                  style={{
                                    background: "#ffffff",
                                    border: `1px solid ${pm.matchesIfExcluded ? "#86efac" : "#fcd34d"}`,
                                    borderRadius: "6px",
                                    padding: "6px 10px",
                                    fontSize: "11px",
                                    display: "inline-flex",
                                    flexDirection: "column",
                                    gap: "2px",
                                    minWidth: "180px"
                                  }}
                                >
                                  <div style={{ fontWeight: "700", color: "#1e293b", display: "flex", justifyContent: "space-between", gap: "8px" }}>
                                    <span>{pm.monthHeader}</span>
                                    <span style={{ color: pm.matchesIfExcluded ? "#15803d" : "#b45309", fontSize: "10px" }}>
                                      {pm.matchesIfExcluded ? "✓ Totals match" : "Diff remaining"}
                                    </span>
                                  </div>
                                  <div style={{ color: "#64748b" }}>
                                    {isAdmin ? "Outgoings" : "Expenses"}: <strong>{pm.outgoingsTotalFormatted}</strong> − Dep: <strong>{pm.depreciationFormatted}</strong> = <strong>{pm.outgoingsExclDepFormatted}</strong>
                                  </div>
                                  <div style={{ color: "#475569" }}>
                                    P&amp;L shown: <strong>{pm.plTotalFormatted}</strong>
                                    {pm.matchesIfExcluded ? (
                                      <span style={{ color: "#15803d", fontWeight: "600", marginLeft: "6px" }}>(Matches P&amp;L)</span>
                                    ) : (
                                      <span style={{ color: "#b45309", fontWeight: "600", marginLeft: "6px" }}>(Diff: {pm.remainingDiffFormatted})</span>
                                    )}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}

                    {/* Recharged Expenses Recovery Note Row */}
                    {section.rechargedRecoveryInfo?.hasRechargedRecovery && (
                      <tr style={{ background: "#f8fafc", borderBottom: "2px solid #e2e8f0" }}>
                        <td colSpan={(activeData.months?.length || 6) + 1} style={{ padding: "12px 18px" }}>
                          <div style={{
                            background: "#f0fdf4",
                            border: "1px solid #bbf7d0",
                            borderRadius: "8px",
                            padding: "12px 16px",
                            fontSize: "12px",
                            color: "#166534",
                            lineHeight: "1.5"
                          }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px", fontWeight: "700", fontSize: "13px", color: "#14532d" }}>
                              <svg width="16" height="16" viewBox="0 0 20 20" fill="currentColor">
                                <path fillRule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a1 1 0 000 2v3a1 1 0 001 1h1a1 1 0 100-2v-3a1 1 0 00-1-1H9z" clipRule="evenodd" />
                              </svg>
                              <span>Recharged expenses recovery note</span>
                            </div>
                            <p style={{ margin: "0 0 8px 0", color: "#166534" }}>
                              {isAdmin ? section.rechargedRecoveryInfo.summaryText : sanitizeSpreadsheetTerms(section.rechargedRecoveryInfo.summaryText)}
                            </p>

                            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "8px" }}>
                              {(section.rechargedRecoveryInfo.perMonth || []).map((pm, pmIdx) => (
                                <div
                                  key={getMonthSelectionKey(pm) || pm.monthHeader || pmIdx}
                                  style={{
                                    background: "#ffffff",
                                    border: `1px solid ${pm.matchesIfExcluded ? "#86efac" : "#fcd34d"}`,
                                    borderRadius: "6px",
                                    padding: "6px 10px",
                                    fontSize: "11px",
                                    display: "inline-flex",
                                    flexDirection: "column",
                                    gap: "2px",
                                    minWidth: "180px"
                                  }}
                                >
                                  <div style={{ fontWeight: "700", color: "#1e293b", display: "flex", justifyContent: "space-between", gap: "8px" }}>
                                    <span>{pm.monthHeader}</span>
                                    <span style={{ color: pm.matchesIfExcluded ? "#15803d" : "#b45309", fontSize: "10px" }}>
                                      {pm.matchesIfExcluded ? "✓ Totals match" : "Diff remaining"}
                                    </span>
                                  </div>
                                  <div style={{ color: "#64748b" }}>
                                    {isAdmin ? "Outgoings" : "Expenses"}: <strong>{pm.outgoingsTotalFormatted}</strong> − Recovery: <strong>{pm.recoveryFormatted}</strong> = <strong>{pm.outgoingsExclRecFormatted}</strong>
                                  </div>
                                  <div style={{ color: "#475569" }}>
                                    P&amp;L shown: <strong>{pm.plTotalFormatted}</strong>
                                    {pm.matchesIfExcluded ? (
                                      <span style={{ color: "#15803d", fontWeight: "600", marginLeft: "6px" }}>(Matches P&amp;L)</span>
                                    ) : (
                                      <span style={{ color: "#b45309", fontWeight: "600", marginLeft: "6px" }}>(Diff: {pm.remainingDiffFormatted})</span>
                                    )}
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>

          {/* Bottom Action Footer */}
          <div style={{
            padding: "14px 18px",
            background: "#f8fafc",
            borderTop: "1px solid #e2e8f0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "12px"
          }}>
            <div style={{ fontSize: "12px", color: "#64748b" }}>
              Selected <strong>{selectedColCount} of {(activeData.months || []).length}</strong> months to push to {isAdmin ? "client sheet Outgoings" : "Expenses"} ({includeUnreconciled ? "including unreconciled items" : "not including unreconciled items"}).
            </div>

            <div style={{ display: "flex", gap: "10px" }}>
              <button
                onClick={handlePullFreshPl}
                disabled={isReadOnly || pullingPl || pushingOutgoings || loading}
                title={isAdmin ? "Runs the PullPLBasedOn GAS function on the client's master sheet" : "Pull latest P&L figures from the accounting software"}
                style={{
                  padding: "7px 14px",
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  color: "#334155",
                  fontSize: "12px",
                  fontWeight: "600",
                  cursor: (pullingPl || pushingOutgoings || loading) ? "not-allowed" : "pointer"
                }}
              >
                {pullingPl ? "Pulling..." : "Pull fresh P&L"}
              </button>

              <button
                onClick={handlePushOutgoings}
                disabled={isReadOnly || pushingOutgoings || pullingPl || loading || selectedColCount === 0}
                title={isAdmin
                  ? (includeUnreconciled
                    ? "Saves selected checkboxes to PLComp!T87:Y87 and runs pushOutgoingsWithPLAddsToClientSheet"
                    : "Saves selected checkboxes to PLComp!F87:K87 and runs pushOutgoingsToClientSheet")
                  : `Pushes the selected months' P&L figures to ${isAdmin ? "Outgoings" : "Expenses"}`
                }
                style={{
                  padding: "7px 16px",
                  background: selectedColCount === 0 ? "#94a3b8" : "#0284c7",
                  border: "none",
                  borderRadius: "6px",
                  color: "#ffffff",
                  fontSize: "12px",
                  fontWeight: "600",
                  cursor: (isReadOnly || pushingOutgoings || pullingPl || loading || selectedColCount === 0) ? "not-allowed" : "pointer"
                }}
              >
                {pushingOutgoings ? "Pushing..." : `Push selected month(s)${selectedColCount > 0 ? ` (${selectedColCount})` : ""}`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation modal before pushing outgoings while unmapped accounting categories are held */}
      {showPushHeldWarnModal && quarantinedCategories.length > 0 && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.55)",
            display: "flex",
            alignItems: mobileViewport ? "stretch" : "center",
            justifyContent: "center",
            zIndex: 10000,
            padding: mobileViewport
              ? getSafeAreaOverlayPadding(mobileViewport, 12)
              : "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))",
            boxSizing: "border-box",
            ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
          }}
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              maxWidth: "480px",
              width: "100%",
              padding: "20px 22px",
              boxShadow: "0 20px 45px rgba(15, 23, 42, 0.25)",
              border: "1px solid #f59e0b",
            }}
          >
            <h3 style={{ margin: "0 0 8px 0", fontSize: "16px", fontWeight: "700", color: "#92400e" }}>
              Unmapped accounting {quarantinedCategories.length === 1 ? "category" : "categories"} held pending mapping
            </h3>
            <p style={{ margin: "0 0 12px 0", fontSize: "13px", lineHeight: "1.5", color: "#334155" }}>
              Pushing {isAdmin ? "outgoings" : "expenses"} now will exclude the following held accounting {quarantinedCategories.length === 1 ? "category" : "categories"} from the P&amp;L until mapped:
            </p>
            <ul style={{ margin: "0 0 16px 0", paddingLeft: "18px", fontSize: "12.5px", color: "#1e293b", maxHeight: "180px", overflowY: "auto" }}>
              {quarantinedCategories.map((cat) => (
                <li key={cat.categoryName} style={{ marginBottom: "4px" }}>
                  <strong>{cat.cleanName || cat.categoryName}</strong>
                  {Array.isArray(cat.monthlyAmounts) && cat.monthlyAmounts.length > 0
                    ? ` — ${cat.monthlyAmounts.slice(0, 3).map((m) => `${m.label}: ${activeData?.currencySymbol || "£"}${Math.abs(Number(m.amount) || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`).join(", ")}`
                    : ""}
                </li>
              ))}
            </ul>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", flexWrap: "wrap" }}>
              <button
                type="button"
                onClick={() => {
                  setShowPushHeldWarnModal(false);
                  const el = typeof document !== "undefined" ? document.getElementById("push-outgoings-unmapped-categories-banner") : null;
                  el?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
                }}
                style={{
                  padding: "7px 14px",
                  borderRadius: "6px",
                  border: "1px solid #d97706",
                  background: "#fffbeb",
                  color: "#92400e",
                  fontSize: "12.5px",
                  fontWeight: "600",
                  cursor: "pointer",
                }}
              >
                Cancel and map categories first
              </button>
              <button
                type="button"
                onClick={async () => {
                  setShowPushHeldWarnModal(false);
                  await executePushOutgoings();
                }}
                style={{
                  padding: "7px 14px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#0284c7",
                  color: "#ffffff",
                  fontSize: "12.5px",
                  fontWeight: "600",
                  cursor: "pointer",
                }}
              >
                Push anyway
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
