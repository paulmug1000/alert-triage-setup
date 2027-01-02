import React, { useState, useEffect, useCallback, useRef } from "react";
import {
  DEFAULT_STRETCH_LEAD_SOURCE,
  resolveDefaultStretchLeadSource,
  getLondonTodayYmd,
} from "../../../utils/bookingAdjustmentsEngine";
import { formatMoney as universalFormatMoney } from "../../../services/deepDiveHelper";
import { sanitizeSpreadsheetTerms } from "../../../utils/helpers";

/**
 * Compact Admin / Client Manager checkbox placed next to Date confirmed / Lead source
 * in the job edit modal.
 */
export function JobExcludeBookingsCheckbox({
  isPipeline = false,
  checked = false,
  onChange,
  disabled = false,
  compact = false,
}) {
  const label = "Ignore";
  const tooltip = isPipeline
    ? "Ignore in pipeline additions: excludes this job from Pipeline additions charts and totals. It still appears in your forecast, cash flow, and Pipeline over time."
    : "Ignore in bookings: excludes this job (and any future changes to it) from Bookings and Reductions charts and totals. P&L, cash flow, and invoicing are unaffected.";

  return (
    <label
      title={tooltip}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: compact ? "4px" : "6px",
        fontSize: compact ? "var(--pma-text-xs, 11px)" : "var(--pma-text-sm, 12px)",
        fontWeight: 600,
        lineHeight: compact ? 1.2 : undefined,
        color: checked ? "#b45309" : "#475569",
        cursor: disabled ? "not-allowed" : "pointer",
        userSelect: "none",
        whiteSpace: "nowrap",
      }}
    >
      <input
        type="checkbox"
        checked={Boolean(checked)}
        disabled={disabled}
        title={tooltip}
        onChange={(e) => onChange?.(e.target.checked)}
        style={{
          margin: compact ? 0 : undefined,
          width: compact ? "13px" : "14px",
          height: compact ? "13px" : "14px",
          cursor: disabled ? "not-allowed" : "pointer",
          accentColor: "#0047AB",
        }}
      />
      <span>{label}</span>
    </label>
  );
}

/**
 * Admin / Client Manager inline preview strip shown when editing a prior-month
 * Confirmed job that changes its total booked value.
 */
export function JobBookingsDeltaPreviewStrip({
  preview,
  bookingOptions,
  onChangeOptions,
  leadSourceOptions = [],
  currencySymbol = "£",
  thousandsSeparator = ",",
  compact = false,
}) {
  if (!preview || !preview.requiresAdjustment) return null;

  const opts = bookingOptions || {};
  const isAddition = preview.kind === "addition";
  const primaryDelta = Number(preview.primaryDelta) || 0;
  const fmtMoney = (v) => universalFormatMoney(Math.abs(v), 0, currencySymbol, thousandsSeparator);
  const signedLabel = `${primaryDelta >= 0 ? "+" : "-"}${fmtMoney(primaryDelta)}`;
  const effectiveDate = opts.effectiveDate || getLondonTodayYmd();
  const treatAsCorrection = Boolean(opts.treatAsCorrection);
  const ignoreAdjustment = Boolean(opts.ignoreAdjustment);
  const defaultSource = isAddition
    ? resolveDefaultStretchLeadSource(leadSourceOptions) || DEFAULT_STRETCH_LEAD_SOURCE
    : preview.originalLeadSource || "";
  const effectiveLeadSource =
    typeof opts.leadSource === "string" && opts.leadSource !== ""
      ? opts.leadSource
      : defaultSource;

  const update = (patch) => onChangeOptions?.({ ...opts, ...patch });

  return (
    <div
      style={{
        marginTop: compact ? "8px" : "10px",
        padding: compact ? "9px 11px" : "10px 13px",
        borderRadius: "8px",
        border: `1px solid ${isAddition ? "#bfdbfe" : "#fecaca"}`,
        background: isAddition ? "#eff6ff" : "#fef2f2",
        fontSize: "var(--pma-text-sm, 12px)",
        color: "#0f172a",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "6px" }}>
        <div style={{ fontWeight: 700, color: isAddition ? "#1e40af" : "#b91c1c" }}>
          {isAddition ? "Bookings addition" : "Booking reduction"}: {signedLabel}
          {preview.reasonLabel ? ` · ${preview.reasonLabel}` : ""}
        </div>
        {!treatAsCorrection && !ignoreAdjustment && (
          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>
            Original confirmation month stays locked
          </div>
        )}
      </div>

      {!treatAsCorrection && !ignoreAdjustment && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px 12px", alignItems: "center" }}>
          <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155" }}>
            <span style={{ fontWeight: 600 }}>Date</span>
            <input
              type="date"
              value={effectiveDate}
              onChange={(e) => update({ effectiveDate: e.target.value })}
              style={{
                padding: "3px 7px",
                borderRadius: "5px",
                border: "1px solid #cbd5e1",
                fontSize: "var(--pma-text-sm, 11.5px)",
                background: "#ffffff",
                color: "#0f172a",
              }}
            />
          </label>

          {isAddition ? (
            <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155" }}>
              <span style={{ fontWeight: 600 }}>Lead source</span>
              <select
                value={effectiveLeadSource}
                onChange={(e) => update({ leadSource: e.target.value })}
                style={{
                  padding: "3px 7px",
                  borderRadius: "5px",
                  border: "1px solid #cbd5e1",
                  fontSize: "var(--pma-text-sm, 11.5px)",
                  background: "#ffffff",
                  color: "#0f172a",
                  maxWidth: "240px",
                }}
              >
                {Array.from(new Set([defaultSource, ...(leadSourceOptions || [])].filter(Boolean))).map((src) => (
                  <option key={src} value={src}>
                    {src}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
              Original lead source: <strong>{preview.originalLeadSource || "Not set"}</strong>
            </span>
          )}
        </div>
      )}

      <div style={{ display: "flex", flexWrap: "wrap", gap: "14px", alignItems: "center" }}>
        <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={treatAsCorrection}
            onChange={(e) =>
              update({
                treatAsCorrection: e.target.checked,
                ignoreAdjustment: e.target.checked ? false : ignoreAdjustment,
              })
            }
          />
          <span>This is a correction</span>
        </label>
        <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={ignoreAdjustment}
            onChange={(e) =>
              update({
                ignoreAdjustment: e.target.checked,
                treatAsCorrection: e.target.checked ? false : treatAsCorrection,
              })
            }
          />
          <span>Ignore this change</span>
        </label>
      </div>
    </div>
  );
}

/**
 * Collapsible "Bookings history" panel inside the job edit modal (Admin / CM only).
 * Lazily fetches `GET /api/portal/booking-adjustments` when expanded.
 */
export function JobBookingsHistorySection({
  jobId,
  retainerSeriesId = "",
  clientId = "",
  clientName = "",
  leadSourceOptions = [],
  isIncomeMode = false,
  currencySymbol = "£",
  thousandsSeparator = ",",
  onMutated,
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [items, setItems] = useState([]);
  const [errorMsg, setErrorMsg] = useState("");
  const [busyId, setBusyId] = useState("");
  const historySeqRef = useRef(0);
  const historyAbortRef = useRef(null);

  const fmtMoney = (v) => universalFormatMoney(Math.abs(v), 0, currencySymbol, thousandsSeparator);

  const loadHistory = useCallback(async () => {
    if (!jobId && !retainerSeriesId) return;
    if (historyAbortRef.current) historyAbortRef.current.abort();
    const controller = new AbortController();
    historyAbortRef.current = controller;
    const seq = ++historySeqRef.current;
    let aborted = false;
    setLoading(true);
    setErrorMsg("");
    try {
      const qs = new URLSearchParams();
      if (clientId) qs.set("clientId", clientId);
      if (clientName) qs.set("clientName", clientName);
      if (jobId) qs.set("jobId", jobId);
      if (retainerSeriesId) qs.set("retainerSeriesId", retainerSeriesId);
      const res = await fetch(`/api/portal/booking-adjustments?${qs.toString()}`, { signal: controller.signal });
      const json = await res.json();
      if (seq !== historySeqRef.current) return;
      if (!res.ok || !json?.success) throw new Error(json?.error || "Could not load bookings history.");
      setItems(Array.isArray(json.adjustments) ? json.adjustments : []);
    } catch (err) {
      if (err?.name === "AbortError" || seq !== historySeqRef.current) {
        aborted = true;
        return;
      }
      setErrorMsg(sanitizeSpreadsheetTerms(err?.message || "Could not load bookings history."));
    } finally {
      if (!aborted && seq === historySeqRef.current) {
        setLoading(false);
        setHasLoaded(true);
      }
    }
  }, [jobId, retainerSeriesId, clientId, clientName]);

  useEffect(() => {
    setItems([]);
    setErrorMsg("");
    setHasLoaded(false);
    setOpen(false);
    return () => {
      historySeqRef.current += 1;
      if (historyAbortRef.current) historyAbortRef.current.abort();
    };
  }, [jobId, retainerSeriesId, clientId, clientName]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  const postAction = async (adjId, payload) => {
    setBusyId(adjId);
    setErrorMsg("");
    try {
      const res = await fetch("/api/portal/booking-adjustments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          adjustmentId: adjId,
          ...payload,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) throw new Error(json?.error || "Update failed.");
      await loadHistory();
      onMutated?.();
    } catch (err) {
      setErrorMsg(sanitizeSpreadsheetTerms(err?.message || "Update failed."));
    } finally {
      setBusyId("");
    }
  };

  if (!jobId && !retainerSeriesId) return null;
  if (!hasLoaded || (items.length === 0 && !errorMsg)) return null;

  return (
    <div
      style={{
        marginTop: "12px",
        border: "1px solid #e2e8f0",
        borderRadius: "8px",
        background: "#f8fafc",
        overflow: "hidden",
      }}
    >
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        style={{
          width: "100%",
          padding: "9px 12px",
          background: "transparent",
          border: "none",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          cursor: "pointer",
          fontSize: "var(--pma-text-sm, 12.5px)",
          fontWeight: 700,
          color: "#334155",
          textAlign: "left",
        }}
      >
        <span>Bookings history{items.length > 0 ? ` (${items.length})` : ""}</span>
        <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>{open ? "Hide" : "Show"}</span>
      </button>

      {open && (
        <div style={{ padding: "8px 12px 12px 12px", borderTop: "1px solid #e2e8f0", background: "#ffffff" }}>
          {errorMsg && (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#b91c1c", marginBottom: "8px" }}>{errorMsg}</div>
          )}
          {loading ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", padding: "6px 0" }}>Loading history...</div>
          ) : items.length === 0 ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", padding: "6px 0" }}>
              No later-month booking adjustments recorded for this job.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              {items.map((adj) => {
                const isRed = adj.adjustment_kind === "reduction";
                const rawVal = isIncomeMode ? Number(adj.income_delta) : Number(adj.revenue_delta);
                const busy = busyId === adj.id;
                return (
                  <div
                    key={adj.id}
                    style={{
                      border: "1px solid #e2e8f0",
                      borderRadius: "6px",
                      padding: "8px 10px",
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      background: adj.is_ignored ? "#f8fafc" : "#ffffff",
                      opacity: adj.is_ignored ? 0.7 : 1,
                      display: "flex",
                      flexDirection: "column",
                      gap: "5px",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <div>
                        <strong style={{ color: isRed ? "#b91c1c" : "#1e40af" }}>
                          {isRed ? "-" : "+"}{fmtMoney(rawVal)}
                        </strong>{" "}
                        <span style={{ color: "#334155", fontWeight: 600 }}>
                          {adj.reason_label || adj.reason_code}
                        </span>
                        <span style={{ color: "#64748b" }}> · {adj.effective_date || adj.effective_ym}</span>
                        {adj.is_ignored && (
                          <span style={{ marginLeft: "6px", padding: "1px 6px", borderRadius: "999px", background: "#e2e8f0", color: "#475569", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600 }}>
                            Ignored
                          </span>
                        )}
                      </div>
                      <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            postAction(adj.id, {
                              action: "toggle_ignore_adjustment",
                              isIgnored: !adj.is_ignored,
                            })
                          }
                          style={{
                            padding: "2px 8px",
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: 600,
                            borderRadius: "4px",
                            border: "1px solid #cbd5e1",
                            background: "#ffffff",
                            color: "#334155",
                            cursor: busy ? "wait" : "pointer",
                          }}
                        >
                          {adj.is_ignored ? "Restore" : "Ignore"}
                        </button>
                        {!adj.is_ignored && Boolean(adj.job_id || adj.metadata?.tombstoneAdjustmentId) && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => postAction(adj.id, { action: "convert_to_correction" })}
                            style={{
                              padding: "2px 8px",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: 600,
                              borderRadius: "4px",
                              border: "1px solid #bfdbfe",
                              background: "#eff6ff",
                              color: "#1e40af",
                              cursor: busy ? "wait" : "pointer",
                            }}
                          >
                            Move to original booking
                          </button>
                        )}
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap", color: "#64748b" }}>
                      <span>Source:</span>
                      <select
                        disabled={busy}
                        value={adj.lead_source || ""}
                        onChange={(e) =>
                          postAction(adj.id, {
                            action: "update_adjustment",
                            leadSource: e.target.value,
                          })
                        }
                        style={{
                          padding: "2px 6px",
                          fontSize: "var(--pma-text-sm, 11px)",
                          borderRadius: "4px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: "#0f172a",
                          maxWidth: "220px",
                        }}
                      >
                        <option value="">No lead source captured</option>
                        {Array.from(new Set([adj.lead_source, ...(leadSourceOptions || [])].filter(Boolean))).map((src) => (
                          <option key={src} value={src}>
                            {src}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
