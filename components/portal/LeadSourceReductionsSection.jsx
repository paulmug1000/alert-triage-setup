import React, { useState } from "react";
import { createPortal } from "react-dom";
import { useModalEscape } from "../../hooks/useModalEscape";
import { formatMoney as universalFormatMoney } from "../../services/deepDiveHelper";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { formatClientNameDisplay } from "../../utils/noClientNameHelpers";

/**
 * KPI card strip for the separate Reductions view inside Bookings & pipeline.
 */
export function ReductionsKpiStrip({
  viewData,
  periodMonths = 12,
  currencySymbol = "£",
  thousandsSeparator = ",",
}) {
  if (!viewData) return null;
  const fmtMoney = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);
  const netVal = Number(viewData.netBookings) || 0;
  const redVal = Number(viewData.grandTotal) || 0;

  return (
    <div
      className="portal-kpi-grid"
      style={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))",
        gap: "12px",
      }}
    >
      <div
        className="portal-kpi-card"
        style={{
          background: "#ffffff",
          border: "1px solid #e2e8f0",
          borderRadius: "10px",
          padding: "10px 14px",
          display: "flex",
          flexDirection: "column",
          gap: "2px",
          minWidth: 0,
        }}
      >
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          Total reductions
        </div>
        <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#dc2626", lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          {redVal > 0 ? `-${fmtMoney(redVal)}` : fmtMoney(0)}
        </div>
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          {viewData.totalJobCount} {viewData.totalJobCount === 1 ? "reduction" : "reductions"}
        </div>
      </div>

      <div
        className="portal-kpi-card"
        style={{
          background: "#ffffff",
          border: "1px solid #e2e8f0",
          borderRadius: "10px",
          padding: "10px 14px",
          display: "flex",
          flexDirection: "column",
          gap: "2px",
          minWidth: 0,
        }}
      >
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          Monthly average
        </div>
        <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          {viewData.monthlyAverage > 0 ? `-${fmtMoney(viewData.monthlyAverage)}` : fmtMoney(0)}
        </div>
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          Across {periodMonths} {periodMonths === 1 ? "month" : "months"}
        </div>
      </div>

      <div
        className="portal-kpi-card"
        style={{
          background: "#ffffff",
          border: "1px solid #e2e8f0",
          borderRadius: "10px",
          padding: "10px 14px",
          display: "flex",
          flexDirection: "column",
          gap: "2px",
          minWidth: 0,
        }}
      >
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          Top reduction type
        </div>
        <div
          className="portal-kpi-value"
          style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
          title={viewData.topSource?.displayLabel || ""}
        >
          {viewData.topSource ? viewData.topSource.displayLabel : "—"}
        </div>
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          {viewData.topSource
            ? `-${fmtMoney(viewData.topSource.total)} (${viewData.topSource.sharePct.toFixed(1)}%)`
            : "No reductions in period"}
        </div>
      </div>

      <div
        className="portal-kpi-card"
        style={{
          background: "#ffffff",
          border: "1px solid #e2e8f0",
          borderRadius: "10px",
          padding: "10px 14px",
          display: "flex",
          flexDirection: "column",
          gap: "2px",
          minWidth: 0,
        }}
      >
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          Net bookings
        </div>
        <div
          className="portal-kpi-value"
          style={{ fontSize: "1.3rem", fontWeight: 800, color: netVal < 0 ? "#dc2626" : "#0047AB", lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
        >
          {fmtMoney(netVal)}
        </div>
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          Gross bookings {fmtMoney(viewData.grossBookingsTotal)} minus reductions
        </div>
      </div>
    </div>
  );
}

/**
 * Admin / Client Manager modal listing excluded jobs and ignored adjustments
 * for the active Bookings & pipeline metric, with one-click restore.
 */
export function ExcludedBookingsModal({
  isOpen,
  title = "Excluded items",
  items = [],
  currencySymbol = "£",
  thousandsSeparator = ",",
  isReductions = false,
  onRestoreItem,
  onClose,
}) {
  const [busyId, setBusyId] = useState(null);
  const [errorMsg, setErrorMsg] = useState("");
  useModalEscape(Boolean(isOpen), onClose);

  if (!isOpen || typeof document === "undefined") return null;
  const fmtMoney = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);

  const handleRestore = async (it) => {
    if (typeof onRestoreItem !== "function" || busyId) return;
    const key = it.id || it.adjustmentId || it.jobId;
    setBusyId(key);
    setErrorMsg("");
    try {
      await onRestoreItem(it);
    } catch (err) {
      setErrorMsg(sanitizeSpreadsheetTerms(err?.message || "Could not restore item."));
    } finally {
      setBusyId(null);
    }
  };

  return createPortal(
    <div
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.45)",
        backdropFilter: "blur(2px)",
        zIndex: 10040,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
        fontFamily: "var(--font-pulse-sans)",
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "100%",
          maxWidth: "780px",
          maxHeight: "min(82vh, 100%)",
          background: "#ffffff",
          border: "1px solid #cbd5e1",
          borderRadius: "10px",
          boxShadow: "0 20px 45px rgba(15, 23, 42, 0.25)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            padding: "14px 18px",
            borderBottom: "1px solid #e2e8f0",
            background: "#f8fafc",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, color: "#0f172a" }}>
              {title}
            </h3>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "2px" }}>
              These items are hidden from charts and totals. Click restore to include them again.
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close excluded items"
            style={{
              width: "28px",
              height: "28px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#475569",
              cursor: "pointer",
              fontWeight: 700,
            }}
          >
            ✕
          </button>
        </div>

        {errorMsg && (
          <div style={{ padding: "8px 18px", background: "#fef2f2", color: "#b91c1c", fontSize: "var(--pma-text-sm, 12.5px)", borderBottom: "1px solid #fecaca" }}>
            {errorMsg}
          </div>
        )}

        <div style={{ overflow: "auto", flex: 1 }}>
          {items.length === 0 ? (
            <div style={{ padding: "28px 18px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
              No excluded items in this period.
            </div>
          ) : (
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-sm, 12.5px)" }}>
              <thead>
                <tr style={{ background: "#f8fafc", borderBottom: "1px solid #cbd5e1", position: "sticky", top: 0 }}>
                  <th style={{ padding: "9px 12px", textAlign: "left", fontWeight: 700, color: "#334155" }}>Date</th>
                  <th style={{ padding: "9px 12px", textAlign: "left", fontWeight: 700, color: "#334155" }}>Client</th>
                  <th style={{ padding: "9px 12px", textAlign: "left", fontWeight: 700, color: "#334155" }}>Job</th>
                  <th style={{ padding: "9px 12px", textAlign: "left", fontWeight: 700, color: "#334155" }}>Type</th>
                  <th style={{ padding: "9px 12px", textAlign: "right", fontWeight: 700, color: "#334155" }}>Amount</th>
                  <th style={{ padding: "9px 12px", textAlign: "right", fontWeight: 700, color: "#334155" }}>Action</th>
                </tr>
              </thead>
              <tbody>
                {items.map((it) => {
                  const rowKey = it.id || it.adjustmentId || it.jobId;
                  const canRestore = Boolean(it.adjustmentId || it.jobId);
                  return (
                    <tr key={rowKey} style={{ borderBottom: "1px solid #f1f5f9" }}>
                      <td style={{ padding: "8px 12px", color: "#334155", whiteSpace: "nowrap" }}>
                        {it.dateDisplay || it.dateIso || "—"}
                      </td>
                      <td style={{ padding: "8px 12px", color: "#0f172a", fontWeight: 600 }}>
                        {formatClientNameDisplay(it.customerName)}
                      </td>
                      <td style={{ padding: "8px 12px", color: "#334155" }}>
                        <div>{it.jobName || "—"}</div>
                        {it.excludeReason && (
                          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "1px" }}>
                            {it.excludeReason}
                          </div>
                        )}
                      </td>
                      <td style={{ padding: "8px 12px", color: "#475569", whiteSpace: "nowrap" }}>
                        {it.isAdjustment ? (it.reasonLabel || "Adjustment") : "Whole job"}
                      </td>
                      <td style={{ padding: "8px 12px", textAlign: "right", fontWeight: 700, color: isReductions ? "#dc2626" : "#0f172a", whiteSpace: "nowrap" }}>
                        {isReductions ? `-${fmtMoney(Math.abs(it.amount || 0))}` : fmtMoney(it.amount || 0)}
                      </td>
                      <td style={{ padding: "8px 12px", textAlign: "right", whiteSpace: "nowrap" }}>
                        {canRestore && (
                          <button
                            type="button"
                            disabled={busyId === rowKey}
                            onClick={() => handleRestore(it)}
                            style={{
                              padding: "4px 10px",
                              fontSize: "var(--pma-text-xs, 11.5px)",
                              fontWeight: 600,
                              color: "#0047AB",
                              background: "#eff6ff",
                              border: "1px solid #bfdbfe",
                              borderRadius: "5px",
                              cursor: busyId === rowKey ? "wait" : "pointer",
                            }}
                          >
                            {busyId === rowKey ? "Restoring..." : "Restore"}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
