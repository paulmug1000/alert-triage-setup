import React, { useState } from "react";
import { broadcastClientDataChanged } from "../../utils/clientDataSync";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";

function fmtGbp(val, currencySymbol = "£") {
  const n = Math.round((Number(val) || 0) * 100) / 100;
  const abs = Math.abs(n).toLocaleString("en-GB", {
    minimumFractionDigits: Math.abs(n % 1) < 0.005 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return n < 0 ? `-${currencySymbol}${abs}` : `${currencySymbol}${abs}`;
}

export default function StaleCarryoverAlertCard({
  alert,
  user,
  clientId = "",
  clientName = "",
  currencySymbol = "£",
  onResolved,
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const isSysAdmin = Boolean(user?.isAdmin || user?.role === "Admin");
  const isReadOnly = Boolean(user?.isReadOnly);

  const m = alert?.metadata || {};
  const itemId = m.carryoverItemId || alert?.carryoverItemId || "";
  const categoryLabel = m.categoryLabel || alert?.categoryLabel || "Cashflow";
  const periodYm = m.periodYm || alert?.periodYm || "";
  const sourcePeriodYm = m.sourcePeriodYm || alert?.sourcePeriodYm || "";
  const currentAmount = Number(m.currentAmount ?? alert?.currentAmount ?? 0);
  const clearedCount = Number(m.clearedCount ?? alert?.clearedCount ?? 0);
  const totalCount = Number(m.totalCount ?? alert?.totalCount ?? 0);
  const allCleared = Boolean(m.allCleared ?? alert?.allCleared ?? clearedCount >= totalCount);
  const recommendedRemaining =
    m.recommendedRemainingAmount !== undefined && m.recommendedRemainingAmount !== null
      ? Number(m.recommendedRemainingAmount)
      : null;

  const handleAction = async (mode) => {
    if (isReadOnly || !itemId || !clientId) return;
    setBusy(true);
    setError("");
    try {
      const payload = {
        action: "retire_recon_carryover",
        clientId,
        clientName,
        itemId,
        ...(mode === "reduce" && recommendedRemaining !== null
          ? { newAmount: recommendedRemaining }
          : {}),
      };
      const resp = await fetch("/api/pma/cash-adjustments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to update carry-over adjustment.");
      }
      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["cash"],
        source: "cash_adjustments",
      });
      if (typeof onResolved === "function") onResolved();
    } catch (err) {
      const msg = err?.message || "Failed to update carry-over adjustment.";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      style={{
        marginTop: "6px",
        padding: "10px 12px",
        borderRadius: "8px",
        border: "1px solid #bfdbfe",
        background: "#eff6ff",
        fontSize: "var(--pma-text-sm, 12px)",
        color: "#1e3a8a",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
      }}
    >
      <div style={{ display: "flex", flexWrap: "wrap", gap: "12px", alignItems: "center" }}>
        <span>
          <strong>Category:</strong> {categoryLabel}
        </span>
        {sourcePeriodYm && (
          <span>
            <strong>From month:</strong> {sourcePeriodYm}
          </span>
        )}
        {periodYm && (
          <span>
            <strong>Carry-over month:</strong> {periodYm}
          </span>
        )}
        <span>
          <strong>Current amount:</strong> {fmtGbp(currentAmount, currencySymbol)}
        </span>
        {totalCount > 0 && (
          <span>
            <strong>Cleared items:</strong> {clearedCount} of {totalCount}
          </span>
        )}
      </div>

      {error && (
        <div style={{ color: "#b91c1c", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 500 }}>{error}</div>
      )}

      {!isReadOnly && itemId && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
          <button
            type="button"
            disabled={busy}
            onClick={() => handleAction("retire")}
            style={{
              padding: "5px 12px",
              borderRadius: "6px",
              border: "1px solid #1d4ed8",
              background: "#1d4ed8",
              color: "#ffffff",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              cursor: busy ? "wait" : "pointer",
            }}
          >
            {busy ? "Updating..." : "Retire carry-over"}
          </button>
          {!allCleared && recommendedRemaining !== null && Math.abs(recommendedRemaining) >= 0.01 && (
            <button
              type="button"
              disabled={busy}
              onClick={() => handleAction("reduce")}
              style={{
                padding: "5px 12px",
                borderRadius: "6px",
                border: "1px solid #93c5fd",
                background: "#ffffff",
                color: "#1d4ed8",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: busy ? "wait" : "pointer",
              }}
            >
              Reduce carry-over to {fmtGbp(recommendedRemaining, currencySymbol)}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
