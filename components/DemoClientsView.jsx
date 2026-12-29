import React, { useCallback, useEffect, useMemo, useState } from "react";
import { toast, dismissToast } from "../utils/toastManager";
import AdminSandboxPanel from "./onboarding/AdminSandboxPanel";

function formatGbp(val) {
  if (val === null || val === undefined || val === "") return "—";
  const n = Number(val);
  if (!Number.isFinite(n)) return "—";
  const abs = Math.abs(Math.round(n));
  const formatted = `£${abs.toLocaleString("en-GB")}`;
  return n < 0 ? `-${formatted}` : formatted;
}

function formatPct(num, den) {
  const n = Number(num);
  const d = Number(den);
  if (!Number.isFinite(n) || !Number.isFinite(d) || Math.abs(d) < 1) return "—";
  return `${((n / d) * 100).toFixed(1)}%`;
}

function formatDateTimeUk(iso) {
  if (!iso) return "—";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return String(iso);
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(dt);
}

const VALIDATION_CHECK_LABELS = {
  revUpward: "Revenue trajectory upward",
  gpUpward: "Gross profit trajectory upward",
  opUpward: "Operating profit trajectory upward",
  linesVaried: "Realistic monthly variation",
  noPastPipeline: "Zero pipeline in past months",
  allPastMonthsActual: "All past months set to actual",
  cashInclUpward: "Cashflow including pipeline upward",
  cashExclDownwardPositive: "Cashflow excluding pipeline gently downward & positive",
  makingUpCosOk: "Making up CoS active only in future months",
  transactionsReconciled: "Expense category transactions reconciled",
  bookingsMetadataComplete: "Confirmed dates & lead sources complete",
  budgetsAndNbReady: "Budgets & NB to find linked",
};

function MiniMultiSeriesChart({ title, labels = [], seriesList = [] }) {
  const width = 420;
  const height = 112;
  const padX = 10;
  const padY = 12;

  const allVals = useMemo(() => {
    const out = [];
    for (const s of seriesList) {
      for (const v of s.data || []) {
        const n = Number(v);
        if (Number.isFinite(n)) out.push(n);
      }
    }
    return out;
  }, [seriesList]);

  if (allVals.length === 0) {
    return (
      <div style={{ padding: "12px", background: "#f8fafc", borderRadius: "8px", fontSize: "12px", color: "#64748b" }}>
        {title}: no chart data available.
      </div>
    );
  }

  let minV = Math.min(...allVals);
  let maxV = Math.max(...allVals);
  if (Math.abs(maxV - minV) < 1) {
    minV -= 1000;
    maxV += 1000;
  }
  const span = maxV - minV;

  const buildPath = (data) => {
    if (!Array.isArray(data) || data.length === 0) return "";
    const len = data.length;
    return data
      .map((val, idx) => {
        const x = len === 1 ? width / 2 : padX + (idx / (len - 1)) * (width - padX * 2);
        const y = padY + (1 - (Number(val || 0) - minV) / span) * (height - padY * 2);
        return `${idx === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
  };

  const zeroInRange = minV < 0 && maxV > 0;
  const zeroY = padY + (1 - (0 - minV) / span) * (height - padY * 2);

  return (
    <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 12px" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "6px", flexWrap: "wrap" }}>
        <span style={{ fontSize: "12px", fontWeight: 600, color: "#1e293b" }}>{title}</span>
        <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
          {seriesList.map((s) => (
            <span key={s.label} style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11px", color: "#475569" }}>
              <span style={{ width: "8px", height: "8px", borderRadius: "2px", background: s.color, display: "inline-block" }} />
              {s.label}
            </span>
          ))}
        </div>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} style={{ width: "100%", height: "100px", display: "block" }} aria-label={title}>
        {zeroInRange && (
          <line x1={padX} y1={zeroY} x2={width - padX} y2={zeroY} stroke="#cbd5e1" strokeDasharray="3 3" strokeWidth="1" />
        )}
        {seriesList.map((s) => (
          <path
            key={s.label}
            d={buildPath(s.data)}
            fill="none"
            stroke={s.color}
            strokeWidth={s.dashed ? "1.8" : "2.1"}
            strokeDasharray={s.dashed ? "5 4" : undefined}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}
      </svg>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: "10px", color: "#64748b", marginTop: "2px" }}>
        <span>{labels[0] || ""}</span>
        <span>Min {formatGbp(minV)} / Max {formatGbp(maxV)}</span>
        <span>{labels[labels.length - 1] || ""}</span>
      </div>
    </div>
  );
}

const cardStyle = {
  background: "#ffffff",
  border: "1px solid #e2e8f0",
  borderRadius: "12px",
  padding: "18px 20px",
  boxShadow: "0 1px 2px rgba(15, 23, 42, 0.04)",
};

const btnSecondary = {
  padding: "7px 12px",
  fontSize: "12px",
  fontWeight: 600,
  color: "#1e293b",
  background: "#ffffff",
  border: "1px solid #cbd5e1",
  borderRadius: "8px",
  cursor: "pointer",
};

const btnPrimary = {
  padding: "7px 13px",
  fontSize: "12px",
  fontWeight: 600,
  color: "#ffffff",
  background: "#1d4ed8",
  border: "1px solid #1d4ed8",
  borderRadius: "8px",
  cursor: "pointer",
};

const btnDangerOutline = {
  padding: "7px 12px",
  fontSize: "12px",
  fontWeight: 600,
  color: "#b91c1c",
  background: "#fef2f2",
  border: "1px solid #fecaca",
  borderRadius: "8px",
  cursor: "pointer",
};

export default function DemoClientsView({ isAdmin = false }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const setNotice = useCallback((msg) => {
    if (!msg) {
      dismissToast("demo-clients");
      return;
    }
    toast.success(msg, { id: "demo-clients" });
  }, []);
  const [overview, setOverview] = useState(null);
  const [busyAction, setBusyAction] = useState("");
  const [showScheduleEditor, setShowScheduleEditor] = useState(false);
  const [configDraft, setConfigDraft] = useState(null);
  const [previewModal, setPreviewModal] = useState(null);
  const [confirmResetClient, setConfirmResetClient] = useState("");

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/pma/demo-clients", { method: "GET", credentials: "same-origin" });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || `HTTP ${res.status} while loading demo clients`);
      }
      setOverview(data);
      setConfigDraft(data.config || null);
    } catch (err) {
      setError(err?.message || "Failed loading demo clients overview.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isAdmin) {
      loadOverview();
    }
  }, [isAdmin, loadOverview]);

  const callAction = async (payload, label) => {
    setBusyAction(label);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/pma/demo-clients", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || `HTTP ${res.status} while running action`);
      }
      return data;
    } catch (err) {
      setError(err?.message || "Action failed.");
      return null;
    } finally {
      setBusyAction("");
    }
  };

  const handlePreview = async (clientName, mode = "monthly_rollforward") => {
    const res = await callAction(
      { action: "preview", clientName, mode, dryRun: true },
      `preview:${clientName}`
    );
    if (res) {
      setPreviewModal({ ...res, requestedMode: mode });
    }
  };

  const handleClosingBalance = async (clientName) => {
    const res = await callAction(
      { action: "update_closing_balance", clientName, dryRun: false },
      `closing:${clientName}`
    );
    if (res) {
      setNotice(
        `Recorded ${res.periodYm} closing bank balance (${formatGbp(res.closingBalanceValue)}) for ${clientName}.`
      );
      await loadOverview();
    }
  };

  const handleRollforward = async (clientName) => {
    const res = await callAction(
      { action: "run_rollforward", clientName, dryRun: false },
      `rollforward:${clientName}`
    );
    if (res) {
      setPreviewModal(null);
      setNotice(`Completed monthly roll-forward for ${clientName} (${res.currentYm}).`);
      await loadOverview();
    }
  };

  const handleRebuildBaseline = async (clientName) => {
    const res = await callAction(
      { action: "rebuild_and_save_baseline", clientName, dryRun: false },
      `rebuild:${clientName}`
    );
    if (res) {
      setPreviewModal(null);
      setNotice(`Rebuilt dataset and saved clean demo baseline snapshot for ${clientName}.`);
      await loadOverview();
    }
  };

  const handleResetToBaseline = async (clientName, snapshotId = "") => {
    setConfirmResetClient("");
    const res = await callAction(
      { action: "reset_to_baseline", clientName, snapshotId },
      `reset:${clientName}`
    );
    if (res) {
      setNotice(`Reset ${clientName} to saved clean demo baseline.`);
      await loadOverview();
    }
  };

  const handleSyncCrmSheet = async () => {
    const res = await callAction(
      { action: "sync_crm_sheet", clientName: "APPTEST", dryRun: false },
      "crm:APPTEST"
    );
    if (res) {
      setNotice(
        `Synced ${res.writtenRows || 0} open pipeline deals to APPTEST Google Sheet CRM and pulled ${res.pullIncomingCount || 0} rows back into Supabase.`
      );
      await loadOverview();
    }
  };

  const handleSaveConfig = async () => {
    if (!configDraft) return;
    const res = await callAction(
      { action: "save_config", config: configDraft },
      "save_config"
    );
    if (res) {
      setNotice("Saved demo clients automation schedule and client preferences.");
      setShowScheduleEditor(false);
      await loadOverview();
    }
  };

  if (!isAdmin) return null;

  const clients = overview?.clients || [];
  const rolloverAlerts = clients.filter((c) => c?.fyRollover?.requiresManualRollover);
  const scheduleStatus = overview?.scheduleStatus || {};
  const state = overview?.state || {};
  const config = overview?.config || {};

  return (
    <div className="pma-page-container" style={{ maxWidth: "1360px", margin: "0 auto", paddingBottom: "36px" }}>
      {/* Header */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "16px", flexWrap: "wrap", marginBottom: "18px" }}>
        <div>
          <h1 style={{ margin: "0 0 6px 0", fontSize: "22px", fontWeight: 700, color: "#0f172a" }}>
            Demo clients
          </h1>
          <p style={{ margin: 0, fontSize: "13.5px", color: "#475569", maxWidth: "780px", lineHeight: 1.5 }}>
            Automated monthly maintenance and instant baseline recovery for APPTEST and Ayefour Design. Updates closing bank balances on the 1st, finalises actuals and rolls demo horizons on the 4th, and highlights manual financial year rollovers without altering FY automatically.
          </p>
        </div>
        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
          <button
            type="button"
            style={btnSecondary}
            disabled={loading || Boolean(busyAction)}
            onClick={() => setShowScheduleEditor((v) => !v)}
          >
            {showScheduleEditor ? "Close schedule settings" : "Schedule settings"}
          </button>
          <button
            type="button"
            style={btnSecondary}
            disabled={loading || Boolean(busyAction)}
            onClick={loadOverview}
          >
            {loading ? "Loading..." : "Refresh status"}
          </button>
        </div>
      </div>

      {/* Feedback banners */}
      {error && (
        <div style={{ marginBottom: "14px", padding: "12px 14px", borderRadius: "10px", background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", fontSize: "13px" }}>
          {error}
        </div>
      )}

      {/* Manual FY rollover alert banner */}
      {rolloverAlerts.map((c) => {
        const isCritical = c.fyRollover.status === "action_required";
        return (
          <div
            key={`fy-warn-${c.clientName}`}
            style={{
              marginBottom: "14px",
              padding: "13px 16px",
              borderRadius: "10px",
              background: isCritical ? "#fef2f2" : "#fffbeb",
              border: `1px solid ${isCritical ? "#fca5a5" : "#fcd34d"}`,
              color: isCritical ? "#991b1b" : "#92400e",
              fontSize: "13px",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: "12px",
              flexWrap: "wrap",
            }}
          >
            <div>
              <strong>{c.clientName} — manual financial year rollover needed:</strong> {c.fyRollover.message}
            </div>
            <span style={{ fontSize: "12px", fontWeight: 600 }}>
              Window: {c.fyRollover.windowStartYm} to {c.fyRollover.windowEndYm}
            </span>
          </div>
        );
      })}

      {/* Loading skeleton when initial fetch is in flight */}
      {loading && !overview && (
        <div style={{ ...cardStyle, fontSize: "13px", color: "#475569" }}>
          Loading demo client status...
        </div>
      )}

      {/* Schedule summary card */}
      {overview && (
      <>
      <div style={{ ...cardStyle, marginBottom: "18px" }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "14px" }}>
          <div>
            <div style={{ fontSize: "11px", fontWeight: 600, color: "#64748b", textTransform: "uppercase" }}>
              Automation status
            </div>
            <div style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a", marginTop: "4px" }}>
              {config.enabled ? "Active (UK cron schedule)" : "Paused"}
            </div>
            <div style={{ fontSize: "12px", color: "#475569", marginTop: "2px" }}>
              Runs at {String(config.runHourUk ?? 2).padStart(2, "0")}:{String(config.runMinuteUk ?? 30).padStart(2, "0")} Europe/London with automatic catch-up
            </div>
          </div>
          <div>
            <div style={{ fontSize: "11px", fontWeight: 600, color: "#64748b", textTransform: "uppercase" }}>
              1st of month: closing bank balance
            </div>
            <div style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a", marginTop: "4px" }}>
              Day {config.closingBalanceDay ?? 1} · {scheduleStatus.closingBalanceDue ? "Due now" : "Up to date"}
            </div>
            <div style={{ fontSize: "12px", color: "#475569", marginTop: "2px" }}>
              Last run: {state.lastClosingBalanceYm || "Never"} {state.lastClosingBalanceAt ? `(${formatDateTimeUk(state.lastClosingBalanceAt)})` : ""}
            </div>
          </div>
          <div>
            <div style={{ fontSize: "11px", fontWeight: 600, color: "#64748b", textTransform: "uppercase" }}>
              4th of month: roll-forward & actuals
            </div>
            <div style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a", marginTop: "4px" }}>
              Day {config.rollforwardDay ?? 4} · {scheduleStatus.rollforwardDue ? "Due now" : "Up to date"}
            </div>
            <div style={{ fontSize: "12px", color: "#475569", marginTop: "2px" }}>
              Last run: {state.lastRollforwardYm || "Never"} {state.lastRollforwardAt ? `(${formatDateTimeUk(state.lastRollforwardAt)})` : ""}
            </div>
          </div>
        </div>

        {/* Expandable schedule & feature toggles */}
        {showScheduleEditor && configDraft && (
          <div style={{ marginTop: "16px", paddingTop: "16px", borderTop: "1px solid #e2e8f0" }}>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "12px", alignItems: "end" }}>
              <label style={{ fontSize: "12px", color: "#334155", display: "flex", flexDirection: "column", gap: "4px" }}>
                <span>Scheduled automation enabled</span>
                <select
                  value={configDraft.enabled ? "yes" : "no"}
                  onChange={(e) => setConfigDraft((d) => ({ ...d, enabled: e.target.value === "yes" }))}
                  style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1" }}
                >
                  <option value="yes">Enabled</option>
                  <option value="no">Paused</option>
                </select>
              </label>
              <label style={{ fontSize: "12px", color: "#334155", display: "flex", flexDirection: "column", gap: "4px" }}>
                <span>Closing balance day of month</span>
                <input
                  type="number"
                  min={1}
                  max={15}
                  value={configDraft.closingBalanceDay}
                  onChange={(e) => setConfigDraft((d) => ({ ...d, closingBalanceDay: Number(e.target.value) || 1 }))}
                  style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1" }}
                />
              </label>
              <label style={{ fontSize: "12px", color: "#334155", display: "flex", flexDirection: "column", gap: "4px" }}>
                <span>Monthly roll-forward day</span>
                <input
                  type="number"
                  min={1}
                  max={20}
                  value={configDraft.rollforwardDay}
                  onChange={(e) => setConfigDraft((d) => ({ ...d, rollforwardDay: Number(e.target.value) || 4 }))}
                  style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1" }}
                />
              </label>
              <label style={{ fontSize: "12px", color: "#334155", display: "flex", flexDirection: "column", gap: "4px" }}>
                <span>APPTEST external CRM sheet sync</span>
                <select
                  value={configDraft.clients?.APPTEST?.syncExternalCrmSheet ? "yes" : "no"}
                  onChange={(e) =>
                    setConfigDraft((d) => ({
                      ...d,
                      clients: {
                        ...d.clients,
                        APPTEST: { ...d.clients?.APPTEST, syncExternalCrmSheet: e.target.value === "yes" },
                      },
                    }))
                  }
                  style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1" }}
                >
                  <option value="yes">Enabled</option>
                  <option value="no">Disabled</option>
                </select>
              </label>
              <label style={{ fontSize: "12px", color: "#334155", display: "flex", flexDirection: "column", gap: "4px" }}>
                <span>Ayefour Making up CoS in future months</span>
                <select
                  value={configDraft.clients?.["Ayefour Design"]?.useMakingUpCosFuture ? "yes" : "no"}
                  onChange={(e) =>
                    setConfigDraft((d) => ({
                      ...d,
                      clients: {
                        ...d.clients,
                        "Ayefour Design": { ...d.clients?.["Ayefour Design"], useMakingUpCosFuture: e.target.value === "yes" },
                      },
                    }))
                  }
                  style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1" }}
                >
                  <option value="yes">Enabled</option>
                  <option value="no">Disabled</option>
                </select>
              </label>
              <div>
                <button
                  type="button"
                  style={btnPrimary}
                  disabled={busyAction === "save_config"}
                  onClick={handleSaveConfig}
                >
                  {busyAction === "save_config" ? "Saving..." : "Save schedule settings"}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Client cards */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(560px, 1fr))", gap: "18px", marginBottom: "22px" }}>
        {clients.map((c) => {
          if (!c.found) {
            return (
              <div key={c.clientName} style={cardStyle}>
                <h2 style={{ margin: "0 0 8px 0", fontSize: "17px", color: "#0f172a" }}>{c.clientName}</h2>
                <p style={{ margin: 0, fontSize: "13px", color: "#64748b" }}>Client record not found in registry.</p>
              </div>
            );
          }

          const kpis = c.kpis || {};
          const mode = c.modeSummary || {};
          const charts = c.charts || {};
          const isBusy = busyAction.endsWith(`:${c.clientName}`);
          const revLabel = mode.revenueMode === "Income" ? "Income" : "Revenue";

          return (
            <div key={c.clientName} style={cardStyle}>
              {/* Client header */}
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px", flexWrap: "wrap", marginBottom: "12px" }}>
                <div>
                  <h2 style={{ margin: "0 0 4px 0", fontSize: "18px", fontWeight: 700, color: "#0f172a" }}>
                    {c.clientName}
                  </h2>
                  <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                    <span style={{ fontSize: "11px", padding: "2px 8px", borderRadius: "999px", background: "#eff6ff", color: "#1d4ed8", fontWeight: 600 }}>
                      {mode.revenueMode} & {mode.directCostsMode}
                    </span>
                    <span style={{ fontSize: "11px", padding: "2px 8px", borderRadius: "999px", background: "#f1f5f9", color: "#334155", fontWeight: 600 }}>
                      {mode.cashflowContractorsMethod}
                    </span>
                    {mode.externalCrmConfigured && (
                      <span style={{ fontSize: "11px", padding: "2px 8px", borderRadius: "999px", background: "#ecfdf5", color: "#047857", fontWeight: 600 }}>
                        Linked Google Sheet CRM
                      </span>
                    )}
                    {mode.makingUpCosActiveInFuture && (
                      <span style={{ fontSize: "11px", padding: "2px 8px", borderRadius: "999px", background: "#fef3c7", color: "#92400e", fontWeight: 600 }}>
                        Making up CoS ({Math.round((mode.makingUpCosPct || 0.5) * 100)}%)
                      </span>
                    )}
                  </div>
                </div>
                <div style={{ textAlign: "right", fontSize: "12px", color: "#475569" }}>
                  <div>Actuals through: <strong>{kpis.actualThroughYm || "—"}</strong></div>
                  <div>{kpis.prevYm || "Prior"} closing bank: <strong>{formatGbp(kpis.prevClosingBankBalance)}</strong></div>
                </div>
              </div>

              {/* FY KPI Grid */}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: "10px", marginBottom: "12px" }}>
                <div style={{ background: "#f8fafc", padding: "10px 12px", borderRadius: "8px", border: "1px solid #e2e8f0" }}>
                  <div style={{ fontSize: "11px", fontWeight: 600, color: "#64748b" }}>
                    Current FY ({kpis.currentFyLabel})
                  </div>
                  <div style={{ fontSize: "13px", color: "#0f172a", marginTop: "4px" }}>
                    {revLabel}: <strong>{formatGbp(kpis.currentFy?.revenueOrIncome)}</strong>
                  </div>
                  <div style={{ fontSize: "12.5px", color: "#334155", marginTop: "2px" }}>
                    GP: <strong>{formatGbp(kpis.currentFy?.grossProfit)}</strong> ({formatPct(kpis.currentFy?.grossProfit, kpis.currentFy?.revenueOrIncome)}) · OP:{" "}
                    <strong>{formatGbp(kpis.currentFy?.operatingProfit)}</strong> ({formatPct(kpis.currentFy?.operatingProfit, kpis.currentFy?.revenueOrIncome)})
                  </div>
                </div>

                <div style={{ background: "#f8fafc", padding: "10px 12px", borderRadius: "8px", border: "1px solid #e2e8f0" }}>
                  <div style={{ fontSize: "11px", fontWeight: 600, color: "#64748b" }}>
                    Next FY ({kpis.nextFyLabel})
                  </div>
                  <div style={{ fontSize: "13px", color: "#0f172a", marginTop: "4px" }}>
                    {revLabel}: <strong>{formatGbp(kpis.nextFy?.revenueOrIncome)}</strong>
                  </div>
                  <div style={{ fontSize: "12.5px", color: "#334155", marginTop: "2px" }}>
                    GP: <strong>{formatGbp(kpis.nextFy?.grossProfit)}</strong> ({formatPct(kpis.nextFy?.grossProfit, kpis.nextFy?.revenueOrIncome)}) · OP:{" "}
                    <strong>{formatGbp(kpis.nextFy?.operatingProfit)}</strong> ({formatPct(kpis.nextFy?.operatingProfit, kpis.nextFy?.revenueOrIncome)})
                  </div>
                </div>
              </div>

              {/* Health metadata strip */}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(125px, 1fr))", gap: "8px", fontSize: "12px", color: "#334155", marginBottom: "12px" }}>
                <div>Confirmed jobs: <strong>{kpis.confirmedCount ?? 0}</strong></div>
                <div>Open pipeline: <strong>{kpis.openPipelineCount ?? 0}</strong> ({formatGbp(kpis.openPipelineWeightedGbp)})</div>
                <div>Expense txns: <strong>{kpis.expenseTransactionCount ?? 0}</strong></div>
                <div>Snapshots: <strong>{kpis.pipelineSnapshotWeeks ?? 0}w</strong></div>
                <div>NB targets: <strong>{kpis.nbTargetsLinked ? "Budget-linked" : "Not linked"}</strong></div>
                <div>Missing metadata: <strong>{kpis.jobsMissingBookingsMeta ?? 0}</strong></div>
              </div>

              {/* Mini trajectory charts */}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: "10px", marginBottom: "14px" }}>
                <MiniMultiSeriesChart
                  title="P&L trajectory (current & next FY)"
                  labels={charts.pnlLabels}
                  seriesList={[
                    { label: revLabel, data: charts.revenueSeries, color: "#1d4ed8" },
                    { label: "GP", data: charts.gpSeries, color: "#059669" },
                    { label: "OP", data: charts.opSeries, color: "#7c3aed" },
                  ]}
                />
                <MiniMultiSeriesChart
                  title="Cashflow trajectory (through next FY)"
                  labels={charts.cashLabels}
                  seriesList={[
                    { label: "Including pipeline", data: charts.cashInclSeries, color: "#059669" },
                    { label: "Excluding pipeline", data: charts.cashExclSeries, color: "#dc2626", dashed: true },
                  ]}
                />
              </div>

              {/* Baseline info */}
              <div style={{ fontSize: "12px", color: "#475569", marginBottom: "10px" }}>
                Clean baseline snapshot:{" "}
                {c.baseline ? (
                  <span>
                    <strong>{c.baseline.label}</strong> ({c.baseline.createdAt ? formatDateTimeUk(c.baseline.createdAt) : c.baseline.snapshotId})
                  </span>
                ) : (
                  <span>Not saved yet — run &ldquo;Rebuild &amp; save baseline&rdquo; to capture one.</span>
                )}
              </div>

              {/* Action buttons */}
              <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                <button
                  type="button"
                  style={btnSecondary}
                  disabled={Boolean(busyAction)}
                  onClick={() => handlePreview(c.clientName, "monthly_rollforward")}
                >
                  {busyAction === `preview:${c.clientName}` ? "Simulating..." : "Preview refresh (dry run)"}
                </button>
                <button
                  type="button"
                  style={btnSecondary}
                  disabled={Boolean(busyAction)}
                  onClick={() => handleClosingBalance(c.clientName)}
                >
                  {busyAction === `closing:${c.clientName}` ? "Updating..." : "Update closing balance (1st)"}
                </button>
                <button
                  type="button"
                  style={btnPrimary}
                  disabled={Boolean(busyAction)}
                  onClick={() => handleRollforward(c.clientName)}
                >
                  {busyAction === `rollforward:${c.clientName}` ? "Running..." : "Run monthly roll-forward (4th)"}
                </button>
                {c.clientName === "APPTEST" && (
                  <button
                    type="button"
                    style={btnSecondary}
                    disabled={Boolean(busyAction)}
                    onClick={handleSyncCrmSheet}
                  >
                    {busyAction === "crm:APPTEST" ? "Syncing CRM..." : "Sync CRM sheet"}
                  </button>
                )}
                <button
                  type="button"
                  style={btnSecondary}
                  disabled={Boolean(busyAction)}
                  onClick={() => handleRebuildBaseline(c.clientName)}
                >
                  {isBusy && busyAction.startsWith("rebuild:") ? "Rebuilding..." : "Rebuild & save baseline"}
                </button>
                {confirmResetClient === c.clientName ? (
                  <span style={{ display: "inline-flex", gap: "6px", alignItems: "center" }}>
                    <button
                      type="button"
                      style={{ ...btnDangerOutline, background: "#b91c1c", color: "#ffffff", borderColor: "#b91c1c" }}
                      disabled={Boolean(busyAction) || !c.baseline}
                      onClick={() => handleResetToBaseline(c.clientName, c.baseline?.snapshotId || "")}
                    >
                      Confirm reset
                    </button>
                    <button type="button" style={btnSecondary} onClick={() => setConfirmResetClient("")}>
                      Cancel
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    style={btnDangerOutline}
                    disabled={Boolean(busyAction) || !c.baseline}
                    onClick={() => setConfirmResetClient(c.clientName)}
                    title={c.baseline ? "Restore clean demo baseline snapshot" : "Save a clean baseline snapshot first"}
                  >
                    Reset to clean demo state
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Admin-only self-serve onboarding sandbox */}
      <AdminSandboxPanel isAdmin={isAdmin} />

      {/* Run history table */}
      <div style={cardStyle}>
        <h2 style={{ margin: "0 0 10px 0", fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
          Recent maintenance runs
        </h2>
        {Array.isArray(state.history) && state.history.length > 0 ? (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12.5px" }}>
              <thead>
                <tr style={{ textAlign: "left", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                  <th style={{ padding: "8px 10px" }}>Time (UK)</th>
                  <th style={{ padding: "8px 10px" }}>Client</th>
                  <th style={{ padding: "8px 10px" }}>Action</th>
                  <th style={{ padding: "8px 10px" }}>Period</th>
                  <th style={{ padding: "8px 10px" }}>Actor</th>
                  <th style={{ padding: "8px 10px" }}>Summary</th>
                </tr>
              </thead>
              <tbody>
                {state.history.map((h, idx) => (
                  <tr key={`${h.timestamp}-${idx}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                    <td style={{ padding: "8px 10px", color: "#334155" }}>{formatDateTimeUk(h.timestamp)}</td>
                    <td style={{ padding: "8px 10px", fontWeight: 600, color: "#0f172a" }}>{h.clientName}</td>
                    <td style={{ padding: "8px 10px", color: "#334155" }}>{h.action}</td>
                    <td style={{ padding: "8px 10px", color: "#334155" }}>{h.periodYm || "—"}</td>
                    <td style={{ padding: "8px 10px", color: "#334155" }}>{h.actor || "—"}</td>
                    <td style={{ padding: "8px 10px", color: h.ok === false ? "#b91c1c" : "#475569" }}>
                      {h.ok === false
                        ? `Failed: ${h.error || "Unknown error"}`
                        : `${
                            h.closingBalanceValue !== undefined
                              ? `Closing balance: ${formatGbp(h.closingBalanceValue)}`
                              : h.crmRowsWritten
                                ? `CRM rows synced: ${h.crmRowsWritten}`
                                : h.baselineSnapshotId
                                  ? `Baseline: ${h.baselineSnapshotId}`
                                  : "Completed"
                          }${h.bridgeSynced === false && h.bridgeError ? " · sheet sync skipped" : ""}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p style={{ margin: 0, fontSize: "13px", color: "#64748b" }}>
            No automated or manual demo maintenance runs recorded yet. Use &ldquo;Preview refresh (dry run)&rdquo; on either client to inspect the simulation before applying changes.
          </p>
        )}
      </div>
      </>
      )}

      {/* Dry-run simulation preview modal */}
      {previewModal && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.55)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "calc(20px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
            zIndex: 1050,
          }}
        >
          <div style={{ background: "#ffffff", borderRadius: "12px", maxWidth: "820px", width: "100%", maxHeight: "min(88vh, 100%)", overflowY: "auto", padding: "22px 24px", boxShadow: "0 20px 50px rgba(15, 23, 42, 0.25)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "14px" }}>
              <h2 style={{ margin: 0, fontSize: "18px", fontWeight: 700, color: "#0f172a" }}>
                Dry-run preview: {previewModal.clientName} ({previewModal.mode})
              </h2>
              <button type="button" style={btnSecondary} onClick={() => setPreviewModal(null)}>
                Close
              </button>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "8px", marginBottom: "14px" }}>
              {Object.entries(previewModal.validation?.checks || {}).map(([k, passed]) => (
                <div
                  key={k}
                  style={{
                    padding: "7px 10px",
                    borderRadius: "8px",
                    fontSize: "12px",
                    fontWeight: 600,
                    background: passed ? "#ecfdf5" : "#fef2f2",
                    color: passed ? "#065f46" : "#991b1b",
                    border: `1px solid ${passed ? "#a7f3d0" : "#fecaca"}`,
                  }}
                >
                  {passed ? "Pass" : "Fail"} · {VALIDATION_CHECK_LABELS[k] || k}
                </div>
              ))}
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: "10px", fontSize: "12.5px", background: "#f8fafc", padding: "12px", borderRadius: "8px", marginBottom: "14px" }}>
              <div>
                <div style={{ color: "#64748b" }}>Cash Excl. slope / mo</div>
                <strong>{formatGbp(previewModal.validation?.metrics?.cashExclSlopeMonthly)}</strong>
              </div>
              <div>
                <div style={{ color: "#64748b" }}>Cash Incl. slope / mo</div>
                <strong>{formatGbp(previewModal.validation?.metrics?.cashInclSlopeMonthly)}</strong>
              </div>
              <div>
                <div style={{ color: "#64748b" }}>Min forecast Cash Excl.</div>
                <strong>{formatGbp(previewModal.validation?.metrics?.minCashExcl)}</strong>
              </div>
              <div>
                <div style={{ color: "#64748b" }}>Making up CoS active cells</div>
                <strong>{previewModal.validation?.metrics?.makingUpCosFutureMonthsActive ?? 0}</strong>
              </div>
              <div>
                <div style={{ color: "#64748b" }}>Expense transactions</div>
                <strong>{previewModal.counts?.periodTransactions ?? 0}</strong>
              </div>
              <div>
                <div style={{ color: "#64748b" }}>CRM sheet rows</div>
                <strong>{previewModal.counts?.crmSheetRows ?? 0}</strong>
              </div>
            </div>

            {Array.isArray(previewModal.crmPreviewRows) && previewModal.crmPreviewRows.length > 0 && (
              <div style={{ marginBottom: "14px" }}>
                <div style={{ fontSize: "12.5px", fontWeight: 600, color: "#1e293b", marginBottom: "6px" }}>
                  APPTEST Google Sheet CRM preview (first {previewModal.crmPreviewRows.length} deals)
                </div>
                <div style={{ overflowX: "auto", border: "1px solid #e2e8f0", borderRadius: "8px" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11.5px" }}>
                    <thead>
                      <tr style={{ background: "#f8fafc", textAlign: "left", borderBottom: "1px solid #e2e8f0" }}>
                        <th style={{ padding: "6px 8px" }}>Client</th>
                        <th style={{ padding: "6px 8px" }}>Job</th>
                        <th style={{ padding: "6px 8px" }}>Type</th>
                        <th style={{ padding: "6px 8px" }}>Revenue</th>
                        <th style={{ padding: "6px 8px" }}>Likelihood</th>
                        <th style={{ padding: "6px 8px" }}>Stage</th>
                      </tr>
                    </thead>
                    <tbody>
                      {previewModal.crmPreviewRows.map((row, idx) => (
                        <tr key={idx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "6px 8px" }}>{row[0]}</td>
                          <td style={{ padding: "6px 8px" }}>{row[1]}</td>
                          <td style={{ padding: "6px 8px" }}>{row[2]}</td>
                          <td style={{ padding: "6px 8px" }}>{formatGbp(row[3])}</td>
                          <td style={{ padding: "6px 8px" }}>{row[7]}</td>
                          <td style={{ padding: "6px 8px" }}>{row[8]}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button type="button" style={btnSecondary} onClick={() => setPreviewModal(null)}>
                Cancel
              </button>
              <button
                type="button"
                style={btnPrimary}
                disabled={Boolean(busyAction) || !previewModal.validation?.allPassed}
                onClick={() =>
                  previewModal.requestedMode === "full_rebuild"
                    ? handleRebuildBaseline(previewModal.clientName)
                    : handleRollforward(previewModal.clientName)
                }
              >
                {busyAction ? "Applying..." : "Apply changes"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
