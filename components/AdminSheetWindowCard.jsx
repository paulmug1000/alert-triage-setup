import React, { useState, useEffect, useCallback, useRef } from "react";
import { toSheetDateFormat } from "../utils/helpers";
import { toast, dismissToast } from "../utils/toastManager";

/**
 * Admin-only card for inspecting the continuous Pulse FY horizon alongside the
 * sliding 3-FY Google Sheet Bridge window (`KeyInfo!B2`) and previewing or
 * executing either a whole-year (±1 year) Sheet window rollover or a full
 * (including non-12-month) financial year re-anchor.
 *
 * Strictly hidden for non-admin sessions (`AGENTS.md` Rule 13) and uses
 * sentence case only (`AGENTS.md` Rule 11).
 */
export default function AdminSheetWindowCard({
  user,
  clientName,
  clientId = "",
  clientSheetId = "",
  openReanchorSignal = 0,
  onHorizonChanged = null,
}) {
  const isSysAdmin = Boolean(!user?.isReadOnly && (user?.isAdmin || user?.role === "Admin"));
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(null);
  const [reanchorOpen, setReanchorOpen] = useState(false);
  const [targetFyMonth, setTargetFyMonth] = useState("");
  const [targetSheetMonth, setTargetSheetMonth] = useState("");
  const [reanchorPreview, setReanchorPreview] = useState(null);
  const [actionBusy, setActionBusy] = useState(false);
  const setStatusMessage = useCallback((msg) => {
    if (!msg) {
      dismissToast("admin-sheet-window");
      return;
    }
    toast.success(msg, { id: "admin-sheet-window" });
  }, []);

  const fetchSeqRef = useRef(0);
  const fetchSummary = useCallback(async () => {
    const reqSeq = ++fetchSeqRef.current;
    if (!isSysAdmin || !clientName) return;
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams({ clientName: String(clientName) });
      if (clientId) qs.set("clientId", String(clientId));
      if (clientSheetId) qs.set("clientSheetId", String(clientSheetId));
      const res = await fetch(`/api/pma/horizon?${qs.toString()}`);
      const json = await res.json();
      if (fetchSeqRef.current !== reqSeq) return;
      if (!res.ok || !json?.success) {
        setError(json?.error || "Unable to load horizon window details");
        setSummary(null);
      } else {
        setSummary(json);
        if (json.pulseFyStartDate) {
          setTargetFyMonth(String(json.pulseFyStartDate).slice(0, 7));
        }
        if (json.sheetFyStartDate) {
          setTargetSheetMonth(String(json.sheetFyStartDate).slice(0, 7));
        }
      }
    } catch (err) {
      if (fetchSeqRef.current !== reqSeq) return;
      setError(err?.message || "Unable to load horizon window details");
    } finally {
      if (fetchSeqRef.current === reqSeq) setLoading(false);
    }
  }, [isSysAdmin, clientName, clientId, clientSheetId]);

  useEffect(() => {
    setPreview(null);
    setReanchorPreview(null);
    setStatusMessage("");
    fetchSummary();
  }, [fetchSummary, setStatusMessage]);

  useEffect(() => {
    if (openReanchorSignal > 0) {
      setReanchorOpen(true);
    }
  }, [openReanchorSignal]);

  if (!isSysAdmin || !clientName) return null;

  const formatMoneyDisplay = (val) => {
    if (val === null || val === undefined || val === "" || !Number.isFinite(Number(val))) return "—";
    return Number(val).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };

  const formatPulseDate = (val, fallback = "") => {
    if (!val) return fallback;
    const trimmed = String(val).trim();
    if (!trimmed) return fallback;
    if (/^\d{4}-\d{2}$/.test(trimmed)) {
      return toSheetDateFormat(`${trimmed}-01`) || trimmed;
    }
    return toSheetDateFormat(trimmed) || trimmed;
  };

  const formatYmEndPulseDate = (ym, fallback = "") => {
    if (!ym) return fallback;
    const m = String(ym).trim().match(/^(\d{4})-(\d{2})$/);
    if (!m) return formatPulseDate(ym, fallback);
    const lastDay = new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate();
    return toSheetDateFormat(`${m[1]}-${m[2]}-${String(lastDay).padStart(2, "0")}`) || String(ym);
  };

  const handlePreview = async (deltaYears) => {
    if (actionBusy) return;
    setActionBusy(true);
    setError("");
    setStatusMessage("");
    setReanchorPreview(null);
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
    if (actionBusy || !preview || preview.canRoll === false) return;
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
        const nextSheetDate = json.sheetFyStartDate || preview.targetSheetFyStartDate;
        setStatusMessage(
          `Window updated to ${formatPulseDate(nextSheetDate, "new start date")}. Refreshed linked Google Sheet tabs.`
        );
        onHorizonChanged?.({ sheetFyStartDate: nextSheetDate });
        setPreview(null);
        await fetchSummary();
      }
    } catch (err) {
      setError(err?.message || "Window rollover failed");
    } finally {
      setActionBusy(false);
    }
  };

  const handleReanchorPreview = async () => {
    if (actionBusy || !/^\d{4}-\d{2}$/.test(targetFyMonth)) {
      setError("Please select a valid target financial year start month");
      return;
    }
    setActionBusy(true);
    setError("");
    setStatusMessage("");
    setPreview(null);
    try {
      const payload = {
        clientName,
        ...(clientId ? { clientId } : {}),
        ...(clientSheetId ? { clientSheetId } : {}),
        action: "preview_reanchor_fy",
        targetFyStartDate: `${targetFyMonth}-01`,
        ...(targetSheetMonth && /^\d{4}-\d{2}$/.test(targetSheetMonth)
          ? { targetSheetFyStartDate: `${targetSheetMonth}-01` }
          : {}),
        dryRun: true,
      };
      const res = await fetch("/api/pma/horizon", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        setError(json?.error || "Financial year preview failed");
        setReanchorPreview(null);
      } else {
        setReanchorPreview(json);
      }
    } catch (err) {
      setError(err?.message || "Financial year preview failed");
    } finally {
      setActionBusy(false);
    }
  };

  const handleReanchorExecute = async () => {
    if (actionBusy || !reanchorPreview || reanchorPreview.canReanchor === false) return;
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
          action: "execute_reanchor_fy",
          targetFyStartDate: reanchorPreview.targetPulseFyStartDate,
          targetSheetFyStartDate: reanchorPreview.targetSheetFyStartDate,
          dryRun: false,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        setError(json?.error || "Financial year change failed");
      } else {
        setStatusMessage(
          `Financial year updated to ${formatPulseDate(json.pulseFyStartDate)} (Google Sheet window ${formatPulseDate(json.sheetFyStartDate)}). Refreshed linked Google Sheet tabs.`
        );
        onHorizonChanged?.({
          pulseFyStartDate: json.pulseFyStartDate,
          sheetFyStartDate: json.sheetFyStartDate,
        });
        setReanchorPreview(null);
        await fetchSummary();
      }
    } catch (err) {
      setError(err?.message || "Financial year change failed");
    } finally {
      setActionBusy(false);
    }
  };

  const formatFyRange = (labels) => {
    if (!Array.isArray(labels) || labels.length === 0) return "Not configured";
    const first = labels[0];
    const last = labels[labels.length - 1];
    const startText = first.startYm
      ? formatPulseDate(first.startYm)
      : formatPulseDate(first.rangeLabel?.split(" - ")?.[0] || "");
    const endText = last.endYm
      ? formatYmEndPulseDate(last.endYm)
      : formatPulseDate(last.rangeLabel?.split(" - ")?.[1] || "");
    return `${first.label}–${last.label} (${startText} – ${endText})`;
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
              {summary.pulseFyStartDate ? formatPulseDate(summary.pulseFyStartDate) : "Not set"} ({summary.fyCount || 0} financial years)
            </div>
            <div style={{ marginTop: "3px", fontSize: "11.5px", color: "#475569" }}>
              {formatFyRange(summary.pulseFyLabels)}
            </div>
          </div>

          <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px 12px" }}>
            <div style={{ fontSize: "11px", fontWeight: 600, color: "#64748b" }}>Google Sheet 3-year window</div>
            <div style={{ marginTop: "2px", fontSize: "14px", fontWeight: 700, color: "#0f172a" }}>
              {summary.sheetFyStartDate ? formatPulseDate(summary.sheetFyStartDate) : "Aligned to origin"}{" "}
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
            Preview Google Sheet bridge roll forward (+1yr)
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
              Preview Google Sheet bridge roll back (-1yr)
            </button>
          )}
          <button
            type="button"
            disabled={actionBusy}
            onClick={() => setReanchorOpen((prevOpen) => !prevOpen)}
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
            {reanchorOpen ? "Hide financial year change" : "Change financial year"}
          </button>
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
          {preview.canRoll === false ? (
            <div>
              <div style={{ fontWeight: 700, marginBottom: "4px" }}>Rollover not available</div>
              <div>{preview.blockedReason}</div>
            </div>
          ) : (
            <>
              <div style={{ fontWeight: 700, marginBottom: "6px" }}>
                Dry-run preview: {formatPulseDate(preview.currentSheetFyStartDate)} to {formatPulseDate(preview.targetSheetFyStartDate)}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "12px", marginBottom: "8px" }}>
                <span>
                  Opening cash carryover ({preview.openingCashCarry?.sourceClosingYm ? formatYmEndPulseDate(preview.openingCashCarry.sourceClosingYm) : "origin"}):{" "}
                  <strong>{formatMoneyDisplay(preview.openingCashCarry?.value)}</strong>
                </span>
                {typeof preview.counts?.cashAdjustmentsStaying === "number" && (
                  <span>Staying cash entries: <strong>{preview.counts.cashAdjustmentsStaying}</strong></span>
                )}
                {typeof preview.counts?.cashAdjustmentsLeaving === "number" && (
                  <span>Archived leaving cash entries: <strong>{preview.counts.cashAdjustmentsLeaving}</strong></span>
                )}
                {typeof preview.counts?.outgNotesLeaving === "number" && (
                  <span>Archived leaving contractor notes: <strong>{preview.counts.outgNotesLeaving}</strong></span>
                )}
              </div>
              {Array.isArray(preview.formulaWarnings) && preview.formulaWarnings.length > 0 && (
                <ul style={{ margin: "4px 0 8px", paddingLeft: "18px", color: "#92400e" }}>
                  {preview.formulaWarnings.slice(0, 5).map((w, i) => (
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
            </>
          )}
        </div>
      )}

      {reanchorOpen && (
        <div
          style={{
            marginTop: "12px",
            padding: "12px",
            borderRadius: "8px",
            background: "#ffffff",
            border: "1px solid #cbd5e1",
            fontSize: "12px",
            color: "#1e293b",
          }}
        >
          <div style={{ fontWeight: 700, marginBottom: "4px" }}>
            Change financial year
          </div>
          <p style={{ margin: "0 0 10px", fontSize: "11.5px", color: "#475569" }}>
            Use this when a client changes their statutory financial year start month (any non-12-month offset). Both Pulse and the paired Google Sheet window re-anchor cleanly while preserving calendar-pinned values, cell notes, and formulas.
          </p>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "12px", alignItems: "flex-end" }}>
            <div>
              <label style={{ display: "block", fontSize: "11px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                New Pulse financial year start month
              </label>
              <input
                type="month"
                value={targetFyMonth}
                onChange={(e) => {
                  const val = e.target.value;
                  setTargetFyMonth(val);
                  if (val && /^\d{4}-\d{2}$/.test(val)) {
                    const offsetY = Number(summary?.bridgeOffsetYears || 0);
                    const y = Number(val.slice(0, 4)) + offsetY;
                    setTargetSheetMonth(`${String(y).padStart(4, "0")}-${val.slice(5, 7)}`);
                  }
                }}
                style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px" }}
              />
              {targetFyMonth && (
                <div style={{ marginTop: "3px", fontSize: "11px", color: "#64748b" }}>
                  Start date: {formatPulseDate(targetFyMonth)}
                </div>
              )}
            </div>
            <div>
              <label style={{ display: "block", fontSize: "11px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                New Google Sheet 3-year window start
              </label>
              <input
                type="month"
                value={targetSheetMonth}
                onChange={(e) => setTargetSheetMonth(e.target.value)}
                style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px" }}
              />
              {targetSheetMonth && (
                <div style={{ marginTop: "3px", fontSize: "11px", color: "#64748b" }}>
                  Start date: {formatPulseDate(targetSheetMonth)}
                </div>
              )}
            </div>
            <button
              type="button"
              disabled={actionBusy}
              onClick={handleReanchorPreview}
              style={{
                padding: "7px 12px",
                borderRadius: "6px",
                border: "1px solid #0f172a",
                background: "#0f172a",
                color: "#ffffff",
                fontSize: "12px",
                fontWeight: 600,
                cursor: actionBusy ? "default" : "pointer",
              }}
            >
              Preview financial year change
            </button>
          </div>

          {reanchorPreview && (
            <div
              style={{
                marginTop: "10px",
                padding: "10px 12px",
                borderRadius: "6px",
                background: "#fffbeb",
                border: "1px solid #fde68a",
                color: "#78350f",
              }}
            >
              {reanchorPreview.canReanchor === false ? (
                <div>{reanchorPreview.blockedReason}</div>
              ) : (
                <>
                  <div style={{ fontWeight: 700, marginBottom: "6px" }}>
                    Dry-run preview ({reanchorPreview.deltaMonths >= 0 ? `+${reanchorPreview.deltaMonths}` : reanchorPreview.deltaMonths} months):{" "}
                    Pulse {formatPulseDate(reanchorPreview.currentPulseFyStartDate)} to {formatPulseDate(reanchorPreview.targetPulseFyStartDate)} · Sheet{" "}
                    {formatPulseDate(reanchorPreview.currentSheetFyStartDate)} to {formatPulseDate(reanchorPreview.targetSheetFyStartDate)}
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: "12px", marginBottom: "8px" }}>
                    <span>
                      Opening cash carryover
                      {reanchorPreview.openingCashCarry?.sourceClosingYm
                        ? ` (${formatYmEndPulseDate(reanchorPreview.openingCashCarry.sourceClosingYm)})`
                        : ""}
                      : <strong>{formatMoneyDisplay(reanchorPreview.openingCashCarry?.value)}</strong>
                    </span>
                    {Array.isArray(reanchorPreview.perFyBudgetMapping) && reanchorPreview.perFyBudgetMapping.length > 0 && (
                      <span>
                        Per-year budget remaps: <strong>{reanchorPreview.perFyBudgetMapping.length}</strong> FY lists
                      </span>
                    )}
                    <span>
                      Staying cash entries: <strong>{reanchorPreview.counts?.cashAdjustmentsStaying ?? 0}</strong>
                    </span>
                  </div>
                  {Array.isArray(reanchorPreview.formulaWarnings) && reanchorPreview.formulaWarnings.length > 0 && (
                    <ul style={{ margin: "4px 0 8px", paddingLeft: "18px", color: "#92400e" }}>
                      {reanchorPreview.formulaWarnings.slice(0, 5).map((w, i) => (
                        <li key={i}>{String(w)}</li>
                      ))}
                    </ul>
                  )}
                  <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={handleReanchorExecute}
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
                      {actionBusy ? "Applying..." : "Confirm financial year change"}
                    </button>
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => setReanchorPreview(null)}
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
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
