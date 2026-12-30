import React, { useState, useEffect, useCallback } from "react";
import { useModalEscape } from "../../hooks/useModalEscape";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";

function fmtMoney(val, currencySymbol = "£", signed = false) {
  if (val === null || val === undefined || val === "") return "—";
  const n = Math.round((Number(val) || 0) * 100) / 100;
  if (!Number.isFinite(n)) return "—";
  const abs = Math.abs(n).toLocaleString("en-GB", {
    minimumFractionDigits: Math.abs(n % 1) < 0.005 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  if (n < 0) return `-${currencySymbol}${abs}`;
  if (signed && n > 0) return `+${currencySymbol}${abs}`;
  return `${currencySymbol}${abs}`;
}

function fmtDateTime(iso) {
  if (!iso) return "";
  try {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return "";
    return dt.toLocaleString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function sourceLabel(sourceKind) {
  switch (sourceKind) {
    case "recon_override":
      return "Bank reconciled";
    case "recon_carryover":
      return "Recon carry-over";
    case "timing_shift":
      return "Timing shift";
    case "recurring":
      return "Recurring";
    case "commission_auto":
      return "Commission timing";
    case "tax_bill":
      return "Tax bill";
    case "legacy_cell":
    case "legacy_backfill":
      return "Existing adjustment";
    default:
      return "One-off";
  }
}

export default function CashForecastAccuracyDrawer({
  isOpen,
  onClose,
  clientId = "",
  clientName = "",
  periodYm = "",
  periodLabel = "",
  isAdmin = false,
  isReadOnly = false,
}) {
  const [loading, setLoading] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [error, setError] = useState("");
  const [report, setReport] = useState(null);
  const [expandedKey, setExpandedKey] = useState("");
  const reqSeqRef = React.useRef(0);

  useModalEscape(Boolean(isOpen), onClose, { isSaving: Boolean(capturing) });

  useEffect(() => {
    setReport(null);
    setExpandedKey("");
  }, [clientId, periodYm]);

  const loadReport = useCallback(async () => {
    if (!isOpen || !clientId || !periodYm) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams({
        clientId,
        clientName,
        periodYm,
      });
      const resp = await fetch(`/api/pma/cashflow-snapshots?${qs.toString()}`);
      const json = await resp.json().catch(() => ({}));
      if (seq !== reqSeqRef.current) return;
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to load forecast accuracy report.");
      }
      setReport(json);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      const msg = err?.message || "Failed to load forecast accuracy report.";
      setError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [isOpen, clientId, clientName, periodYm, isAdmin]);

  useEffect(() => {
    if (isOpen) {
      loadReport();
    } else {
      setExpandedKey("");
    }
  }, [isOpen, loadReport]);

  const handleCaptureBaseline = async (snapshotKind = "pre_recon") => {
    if (isReadOnly || !clientId || !periodYm) return;
    setCapturing(true);
    setError("");
    try {
      const resp = await fetch("/api/pma/cashflow-snapshots", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "capture_snapshot",
          clientId,
          clientName,
          periodYm,
          snapshotKind,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to capture baseline snapshot.");
      }
      setReport(json);
    } catch (err) {
      const msg = err?.message || "Failed to capture baseline snapshot.";
      setError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setCapturing(false);
    }
  };

  if (!isOpen) return null;

  const sym = report?.currencySymbol || "£";
  const summary = report?.summary || {};
  const snaps = report?.snapshots || {};
  const categories = Array.isArray(report?.categories) ? report.categories : [];
  const hasMonthStart = Boolean(snaps.monthStart);
  const hasPreRecon = Boolean(snaps.preRecon);
  const closingDisplay =
    summary.actualBankClosing !== null && summary.actualBankClosing !== undefined
      ? summary.actualBankClosing
      : summary.currentClosingExcl;

  return (
    <div
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1015,
        background: "rgba(15, 23, 42, 0.45)",
        display: "flex",
        justifyContent: "flex-end",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(760px, 96vw)",
          height: "100%",
          background: "#ffffff",
          boxShadow: "-8px 0 32px rgba(15, 23, 42, 0.16)",
          display: "flex",
          flexDirection: "column",
        }}
      >
        <div
          style={{
            padding: "calc(16px + env(safe-area-inset-top, 0px)) max(20px, env(safe-area-inset-right, 0px)) 16px 20px",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            gap: "12px",
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0f172a" }}>
              Forecast accuracy
            </h3>
            <p style={{ margin: "3px 0 0", fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b" }}>
              {clientName} · {periodLabel || periodYm}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close forecast accuracy drawer"
            style={{
              background: "transparent",
              border: "1px solid #cbd5e1",
              borderRadius: "6px",
              padding: "4px 10px",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              color: "#334155",
              cursor: "pointer",
            }}
          >
            Close
          </button>
        </div>

        <div style={{ flex: 1, overflowY: "auto", padding: "18px max(20px, env(safe-area-inset-right, 0px)) calc(18px + env(safe-area-inset-bottom, 0px)) 20px", display: "flex", flexDirection: "column", gap: "16px" }}>
          {error && (
            <div style={{ padding: "10px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "8px", color: "#b91c1c", fontSize: "var(--pma-text-sm, 12.5px)" }}>
              {error}
            </div>
          )}

          {loading ? (
            <div style={{ padding: "40px 20px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
              Loading forecast comparison...
            </div>
          ) : report ? (
            <>
              {!report.schemaReady && (
                <div style={{ padding: "10px 12px", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "8px", color: "#92400e", fontSize: "var(--pma-text-sm, 12px)" }}>
                  Baseline forecast snapshots are not enabled yet in the database. Showing live category totals and carry-overs only.
                </div>
              )}

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "10px" }}>
                <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px 12px", background: "#f8fafc" }}>
                  <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600 }}>Start-of-month forecast</div>
                  <div style={{ fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0f172a", marginTop: "4px" }}>
                    {fmtMoney(summary.monthStartClosingExcl, sym)}
                  </div>
                  <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", marginTop: "2px" }}>
                    {hasMonthStart ? fmtDateTime(snaps.monthStart.capturedAt) : "No snapshot yet"}
                  </div>
                </div>

                <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px 12px", background: "#f8fafc" }}>
                  <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600 }}>Pre-recon forecast</div>
                  <div style={{ fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0f172a", marginTop: "4px" }}>
                    {fmtMoney(summary.preReconClosingExcl, sym)}
                  </div>
                  <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", marginTop: "2px" }}>
                    {hasPreRecon ? fmtDateTime(snaps.preRecon.capturedAt) : "No snapshot yet"}
                  </div>
                </div>

                <div style={{ border: "1px solid #bfdbfe", borderRadius: "8px", padding: "10px 12px", background: "#eff6ff" }}>
                  <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#1d4ed8", fontWeight: 600 }}>
                    {summary.actualBankClosing !== null && summary.actualBankClosing !== undefined ? "Actual closing bank" : "Current closing"}
                  </div>
                  <div style={{ fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#1e3a8a", marginTop: "4px" }}>
                    {fmtMoney(closingDisplay, sym)}
                  </div>
                  <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#3b82f6", marginTop: "2px" }}>
                    {report.isActualClosed ? "Reconciled / closed" : "Live forecast"}
                  </div>
                </div>

                <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px 12px", background: "#f8fafc" }}>
                  <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600 }}>Carry-over to {report.nextPeriodYm || "next month"}</div>
                  <div style={{ fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0f172a", marginTop: "4px" }}>
                    {fmtMoney(summary.totalCarryoverToNextMonth, sym, true)}
                  </div>
                  <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", marginTop: "2px" }}>
                    Timing shifts carried forward
                  </div>
                </div>
              </div>

              {report.schemaReady && !isReadOnly && (!hasMonthStart || !hasPreRecon) && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
                  {!hasPreRecon && (
                    <button
                      type="button"
                      disabled={capturing}
                      onClick={() => handleCaptureBaseline("pre_recon")}
                      style={{
                        padding: "6px 12px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: "#0f172a",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: capturing ? "wait" : "pointer",
                      }}
                    >
                      {capturing ? "Capturing..." : "Capture baseline snapshot"}
                    </button>
                  )}
                  {!hasMonthStart && (
                    <button
                      type="button"
                      disabled={capturing}
                      onClick={() => handleCaptureBaseline("month_start")}
                      style={{
                        padding: "6px 12px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: "#475569",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: capturing ? "wait" : "pointer",
                      }}
                    >
                      Capture start-of-month baseline
                    </button>
                  )}
                </div>
              )}

              <div style={{ border: "1px solid #e2e8f0", borderRadius: "10px", overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)", textAlign: "right" }}>
                  <thead>
                    <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                      <th style={{ textAlign: "left", padding: "9px 10px", fontWeight: 600 }}>Category</th>
                      <th style={{ padding: "9px 10px", fontWeight: 600 }}>Start of month</th>
                      <th style={{ padding: "9px 10px", fontWeight: 600 }}>Pre-recon</th>
                      <th style={{ padding: "9px 10px", fontWeight: 600 }}>Actual / current</th>
                      <th style={{ padding: "9px 10px", fontWeight: 600 }}>Carry-over</th>
                      <th style={{ padding: "9px 10px", fontWeight: 600 }}>Net variance</th>
                    </tr>
                  </thead>
                  <tbody>
                    {categories.map((cat) => {
                      const isExpanded = expandedKey === cat.targetRowKey;
                      const hasItems = Array.isArray(cat.items) && cat.items.length > 0;
                      return (
                        <React.Fragment key={cat.targetRowKey}>
                          <tr
                            onClick={() => hasItems && setExpandedKey(isExpanded ? "" : cat.targetRowKey)}
                            style={{
                              borderBottom: "1px solid #f1f5f9",
                              cursor: hasItems ? "pointer" : "default",
                              background: isExpanded ? "#f8fafc" : "#ffffff",
                            }}
                          >
                            <td style={{ textAlign: "left", padding: "9px 10px", fontWeight: 600, color: "#0f172a" }}>
                              <span>{cat.label}</span>
                              {cat.hasReconPin && (
                                <span
                                  style={{
                                    marginLeft: "6px",
                                    padding: "1px 6px",
                                    borderRadius: "999px",
                                    background: "#dcfce7",
                                    color: "#166534",
                                    fontSize: "var(--pma-text-2xs, 10px)",
                                    fontWeight: 600,
                                  }}
                                >
                                  Bank reconciled
                                </span>
                              )}
                              {hasItems && (
                                <span style={{ marginLeft: "6px", fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", fontWeight: 500 }}>
                                  ({cat.items.length})
                                </span>
                              )}
                            </td>
                            <td style={{ padding: "9px 10px", color: "#475569" }}>{fmtMoney(cat.monthStartTotal, sym)}</td>
                            <td style={{ padding: "9px 10px", color: "#475569" }}>{fmtMoney(cat.preReconTotal, sym)}</td>
                            <td style={{ padding: "9px 10px", fontWeight: 600, color: "#0f172a" }}>{fmtMoney(cat.currentTotal, sym)}</td>
                            <td style={{ padding: "9px 10px", color: "#475569" }}>
                              {Math.abs(cat.carryoverToNextMonth || 0) >= 0.005 ? fmtMoney(cat.carryoverToNextMonth, sym, true) : "—"}
                            </td>
                            <td
                              style={{
                                padding: "9px 10px",
                                fontWeight: 600,
                                color:
                                  cat.unexplainedVariance === null
                                    ? "#94a3b8"
                                    : Math.abs(cat.unexplainedVariance) < 0.01
                                      ? "#15803d"
                                      : "#b45309",
                              }}
                            >
                              {fmtMoney(cat.unexplainedVariance, sym, true)}
                            </td>
                          </tr>
                          {isExpanded && hasItems && (
                            <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                              <td colSpan={6} style={{ textAlign: "left", padding: "8px 14px 10px" }}>
                                <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
                                  {cat.items.map((it) => (
                                    <div
                                      key={it.id}
                                      style={{
                                        display: "flex",
                                        justifyContent: "space-between",
                                        alignItems: "center",
                                        gap: "10px",
                                        fontSize: "var(--pma-text-xs, 11.5px)",
                                        color: it.supersededByRecon ? "#64748b" : "#334155",
                                      }}
                                    >
                                      <div>
                                        <span style={{ fontWeight: 600 }}>{it.title}</span>
                                        <span
                                          style={{
                                            marginLeft: "6px",
                                            padding: "1px 5px",
                                            borderRadius: "999px",
                                            background: it.sourceKind === "recon_override" ? "#dcfce7" : "#e2e8f0",
                                            color: it.sourceKind === "recon_override" ? "#166534" : "#475569",
                                            fontSize: "var(--pma-text-2xs, 10px)",
                                            fontWeight: 600,
                                          }}
                                        >
                                          {sourceLabel(it.sourceKind)}
                                        </span>
                                        {it.supersededByRecon && (
                                          <span
                                            style={{
                                              marginLeft: "6px",
                                              padding: "1px 5px",
                                              borderRadius: "999px",
                                              background: "#fef3c7",
                                              color: "#92400e",
                                              fontSize: "var(--pma-text-2xs, 10px)",
                                              fontWeight: 600,
                                            }}
                                          >
                                            Superseded by reconciliation
                                          </span>
                                        )}
                                        {it.clientNote && (
                                          <span style={{ marginLeft: "6px", color: "#64748b" }}>— {isAdmin ? it.clientNote : sanitizeSpreadsheetTerms(it.clientNote)}</span>
                                        )}
                                      </div>
                                      <div
                                        style={{
                                          fontWeight: 600,
                                          whiteSpace: "nowrap",
                                          textDecoration: it.supersededByRecon ? "line-through" : "none",
                                        }}
                                      >
                                        {it.effectMode === "recon_pin" || it.effectMode === "pin_total"
                                          ? `Pinned: ${fmtMoney(it.amount, sym)}`
                                          : fmtMoney(it.amount, sym, true)}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
