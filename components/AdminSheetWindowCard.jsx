import React, { useState, useEffect, useCallback } from "react";

/**
 * Admin-only card for inspecting the continuous Pulse FY horizon alongside the
 * sliding 3-FY Google Sheet Bridge window (`KeyInfo!B2`) and previewing or
 * executing a window rollover.
 *
 * Strictly hidden for non-admin sessions (`AGENTS.md` Rule 13) and uses
 * sentence case only (`AGENTS.md` Rule 11).
 */
export default function AdminSheetWindowCard({ user, clientName, clientId = "", clientSheetId = "" }) {
  const isSysAdmin = Boolean(!user?.isReadOnly && (user?.isAdmin || user?.role === "Admin"));
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");

  const fetchSummary = useCallback(async () => {
    if (!isSysAdmin || !clientName) return;
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams({ clientName: String(clientName) });
      if (clientId) qs.set("clientId", String(clientId));
      if (clientSheetId) qs.set("clientSheetId", String(clientSheetId));
      const res = await fetch(`/api/pma/horizon?${qs.toString()}`);
      const json = await res.json();
      if (!res.ok || !json?.success) {
        setError(json?.error || "Unable to load horizon window details");
        setSummary(null);
      } else {
        setSummary(json);
      }
    } catch (err) {
      setError(err?.message || "Unable to load horizon window details");
    } finally {
      setLoading(false);
    }
  }, [isSysAdmin, clientName, clientId, clientSheetId]);

  useEffect(() => {
    setPreview(null);
    setStatusMessage("");
    fetchSummary();
  }, [fetchSummary]);

  if (!isSysAdmin || !clientName) return null;

  const handlePreview = async (deltaYears) => {
    if (actionBusy) return;
    setActionBusy(true);
    setError("");
    setStatusMessage("");
    try {
      const res = await fetch("/api/pma/horizon", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientName,
          ...(clientId ? { clientId } : {}),
          ...(clientSheetId ? { clientSheetId } : {}),
          action: "preview_rollover",
          deltaYears,
          dryRun: true,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        setError(json?.error || "Preview request failed");
        setPreview(null);
      } else {
        setPreview({ deltaYears, ...json });
      }
    } catch (err) {
      setError(err?.message || "Preview request failed");
    } finally {
      setActionBusy(false);
    }
  };

  const handleExecute = async () => {
    if (actionBusy || !preview) return;
    setActionBusy(true);
    setError("");
    setStatusMessage("");
    try {
      const res = await fetch("/api/pma/horizon", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientName,
          ...(clientId ? { clientId } : {}),
          ...(clientSheetId ? { clientSheetId } : {}),
          action: "execute_rollover",
          deltaYears: preview.deltaYears,
          dryRun: false,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        setError(json?.error || "Window rollover failed");
      } else {
        setStatusMessage(
          `Window updated to ${json.targetSheetFyStartDate || "new start date"}. Refreshed linked Google Sheet tabs.`
        );
        setPreview(null);
        await fetchSummary();
      }
    } catch (err) {
      setError(err?.message || "Window rollover failed");
    } finally {
      setActionBusy(false);
    }
  };

  const formatFyRange = (labels) => {
    if (!Array.isArray(labels) || labels.length === 0) return "Not configured";
    const first = labels[0];
    const last = labels[labels.length - 1];
    return `${first.label}–${last.label} (${first.rangeLabel?.split(" - ")?.[0] || ""} – ${last.rangeLabel?.split(" - ")?.[1] || ""})`;
  };

  return (
    <div
      style={{
        marginTop: "18px",
        padding: "16px 18px",
        borderRadius: "10px",
        border: "1px solid #cbd5e1",
        background: "#f8fafc",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <h4 style={{ margin: 0, fontSize: "14px", fontWeight: 700, color: "#0f172a" }}>
              Horizon and Google Sheet 3-year window
            </h4>
            <span
              style={{
                fontSize: "11px",
                fontWeight: 600,
                padding: "2px 8px",
                borderRadius: "999px",
                background: "#e0e7ff",
                color: "#3730a3",
              }}
            >
              Admin only
            </span>
          </div>
          <p style={{ margin: "4px 0 0", fontSize: "12px", color: "#475569" }}>
            Pulse calculates a continuous multi-year forecast from the tenant origin while keeping the paired Google Sheet on a fast 3-year window.
          </p>
        </div>
        <button
          type="button"
          onClick={fetchSummary}
          disabled={loading || actionBusy}
          style={{
            padding: "6px 12px",
            borderRadius: "6px",
            border: "1px solid #cbd5e1",
            background: "#ffffff",
            color: "#334155",
            fontSize: "12px",
            fontWeight: 600,
            cursor: loading || actionBusy ? "default" : "pointer",
          }}
        >
          {loading ? "Refreshing..." : "Refresh window status"}
        </button>
      </div>

      {error && (
        <div
          style={{
            marginTop: "10px",
            padding: "8px 12px",
            borderRadius: "6px",
            background: "#fef2f2",
            border: "1px solid #fecaca",
            color: "#b91c1c",
            fontSize: "12px",
          }}
        >
          {error}
        </div>
      )}

      {statusMessage && (
        <div
          style={{
            marginTop: "10px",
            padding: "8px 12px",
            borderRadius: "6px",
            background: "#ecfdf5",
            border: "1px solid #a7f3d0",
            color: "#047857",
            fontSize: "12px",
          }}
        >
          {statusMessage}
        </div>
      )}

      {summary && (
        <div
          style={{
            marginTop: "12px",
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
            gap: "12px",
          }}
        >
          <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px 12px" }}>
            <div style={{ fontSize: "11px", fontWeight: 600, color: "#64748b" }}>Pulse start date</div>
            <div style={{ marginTop: "2px", fontSize: "14px", fontWeight: 700, color: "#0f172a" }}>
              {summary.pulseFyStartDate || "Not set"} ({summary.fyCount || 0} financial years)
            </div>
            <div style={{ marginTop: "3px", fontSize: "11.5px", color: "#475569" }}>
              {formatFyRange(summary.pulseFyLabels)}
            </div>
          </div>

          <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px 12px" }}>
            <div style={{ fontSize: "11px", fontWeight: 600, color: "#64748b" }}>Google Sheet 3-year window</div>
            <div style={{ marginTop: "2px", fontSize: "14px", fontWeight: 700, color: "#0f172a" }}>
              {summary.sheetFyStartDate || "Aligned to origin"}{" "}
              <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#475569" }}>
                ({Number(summary.bridgeOffsetYears) > 0 ? `+${summary.bridgeOffsetYears}y offset` : "at origin"})
              </span>
            </div>
            <div style={{ marginTop: "3px", fontSize: "11.5px", color: "#475569" }}>
              {formatFyRange(summary.bridgeFyLabels)}
            </div>
          </div>
        </div>
      )}

      {summary?.hasClientSheet && (
        <div style={{ marginTop: "12px", display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
          <button
            type="button"
            disabled={actionBusy}
            onClick={() => handlePreview(1)}
            style={{
              padding: "7px 12px",
              borderRadius: "6px",
              border: "1px solid #0047AB",
              background: "#0047AB",
              color: "#ffffff",
              fontSize: "12px",
              fontWeight: 600,
              cursor: actionBusy ? "default" : "pointer",
            }}
          >
            Preview roll forward (+1 year)
          </button>
          {Number(summary.bridgeOffsetYears) > 0 && (
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => handlePreview(-1)}
              style={{
                padding: "7px 12px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#334155",
                fontSize: "12px",
                fontWeight: 600,
                cursor: actionBusy ? "default" : "pointer",
              }}
            >
              Preview roll back (-1 year)
            </button>
          )}
        </div>
      )}

      {preview && (
        <div
          style={{
            marginTop: "12px",
            padding: "12px",
            borderRadius: "8px",
            background: "#fffbeb",
            border: "1px solid #fde68a",
            fontSize: "12px",
            color: "#78350f",
          }}
        >
          <div style={{ fontWeight: 700, marginBottom: "6px" }}>
            Dry-run preview: {preview.currentSheetFyStartDate} to {preview.targetSheetFyStartDate}
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "12px", marginBottom: "8px" }}>
            <span>
              Closing cash carryover into opening bank balance: <strong>{preview.closingCashCarryover ?? "—"}</strong>
            </span>
            {typeof preview.shiftedCashAdjCount === "number" && (
              <span>Shifted cash adjustments: <strong>{preview.shiftedCashAdjCount}</strong></span>
            )}
            {typeof preview.shiftedFormulaCount === "number" && (
              <span>Re-indexed formulas: <strong>{preview.shiftedFormulaCount}</strong></span>
            )}
          </div>
          {Array.isArray(preview.warnings) && preview.warnings.length > 0 && (
            <ul style={{ margin: "4px 0 8px", paddingLeft: "18px", color: "#92400e" }}>
              {preview.warnings.slice(0, 5).map((w, i) => (
                <li key={i}>{String(w)}</li>
              ))}
            </ul>
          )}
          <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
            <button
              type="button"
              disabled={actionBusy}
              onClick={handleExecute}
              style={{
                padding: "6px 12px",
                borderRadius: "6px",
                border: "none",
                background: "#b45309",
                color: "#ffffff",
                fontSize: "12px",
                fontWeight: 600,
                cursor: actionBusy ? "default" : "pointer",
              }}
            >
              {actionBusy ? "Applying..." : "Confirm window rollover"}
            </button>
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => setPreview(null)}
              style={{
                padding: "6px 12px",
                borderRadius: "6px",
                border: "1px solid #d97706",
                background: "#ffffff",
                color: "#92400e",
                fontSize: "12px",
                fontWeight: 600,
                cursor: actionBusy ? "default" : "pointer",
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
