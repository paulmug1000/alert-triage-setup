import React, { useState } from "react";
import { broadcastClientDataChanged } from "../../utils/clientDataSync";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { formatMoney } from "../../utils/formatMoney";

function fmtGbp(val, currencySymbol = "£", thousandsSeparator = undefined) {
  return formatMoney(val, 2, currencySymbol, thousandsSeparator);
}

export default function FixedDepreciationActualsAlertCard({
  alert,
  user,
  clientId = "",
  clientName = "",
  currencySymbol = "£",
  thousandsSeparator = undefined,
  onOpenDepreciationSettings,
  onResolved,
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const isSysAdmin = Boolean(user?.isAdmin || user?.role === "Admin");
  const isReadOnly = Boolean(user?.isReadOnly);

  const m = alert?.metadata || {};
  const fyStartYm = m.fyStartYm || "";
  const fyRangeLabel = m.fyRangeLabel || "";
  const fixedMonthlyAmount = Number(m.fixedMonthlyAmount ?? 0);
  const averageActualMonthly = Number(m.averageActualMonthly ?? 0);
  const consecutiveMonths = Number(m.consecutiveMonths ?? 0);

  const handleSwitchToAsIs = async () => {
    if (isReadOnly || (!clientId && !clientName)) return;
    setBusy(true);
    setError("");
    try {
      const resp = await fetch("/api/pma/ye-journals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "switch_fy_depreciation_to_as_is",
          ...(clientId ? { clientId } : {}),
          clientName,
          fyStartYm,
          includeFutureFys: true,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to switch depreciation treatment to actual P&L.");
      }
      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["expenses"],
        source: "ye_journals",
      });
      if (typeof onResolved === "function") onResolved();
    } catch (err) {
      const msg = err?.message || "Failed to switch depreciation treatment to actual P&L.";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#334155", display: "flex", flexDirection: "column", gap: "8px", marginTop: "4px" }}>
      <div>{sanitizeSpreadsheetTerms(String(alert?.detail || ""))}</div>

      <div
        style={{
          padding: "10px 12px",
          borderRadius: "8px",
          border: "1px solid #bfdbfe",
          background: "#eff6ff",
          color: "#1e3a8a",
          display: "flex",
          flexWrap: "wrap",
          gap: "12px",
          alignItems: "center",
        }}
      >
        <span>
          <strong>Active fixed setting:</strong> {fmtGbp(fixedMonthlyAmount, currencySymbol, thousandsSeparator)}/mo ({fyRangeLabel || "Client default"})
        </span>
        <span>
          <strong>Accounting average:</strong> {fmtGbp(averageActualMonthly, currencySymbol, thousandsSeparator)}/mo across {consecutiveMonths} month{consecutiveMonths === 1 ? "" : "s"}
        </span>
      </div>

      {error && (
        <div style={{ color: "#b91c1c", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 500 }}>{error}</div>
      )}

      {!isReadOnly && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
          <button
            type="button"
            disabled={busy}
            onClick={handleSwitchToAsIs}
            style={{
              padding: "6px 12px",
              borderRadius: "6px",
              border: "none",
              background: "#023f98",
              color: "#ffffff",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              cursor: busy ? "wait" : "pointer",
            }}
          >
            {busy
              ? "Updating..."
              : `Switch ${fyRangeLabel || "depreciation"} to actual P&L (as-is)`}
          </button>

          {typeof onOpenDepreciationSettings === "function" && (
            <button
              type="button"
              disabled={busy}
              onClick={onOpenDepreciationSettings}
              style={{
                padding: "6px 12px",
                borderRadius: "6px",
                border: "1px solid #93c5fd",
                background: "#ffffff",
                color: "#023f98",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: busy ? "not-allowed" : "pointer",
              }}
            >
              Review depreciation settings
            </button>
          )}
        </div>
      )}
    </div>
  );
}
