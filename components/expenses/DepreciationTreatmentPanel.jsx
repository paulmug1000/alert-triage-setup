import React, { useState } from "react";
import { normalizeDepreciationTreatmentConfig } from "../../utils/depreciationTreatmentHelpers";

/**
 * Reusable sentence-case configuration panel for per-client and per-FY
 * depreciation treatment (`As-is (from accounting P&L)` vs `Fixed per month`).
 * Safe for both Admin and non-Admin PMA users (zero spreadsheet terms).
 */
export default function DepreciationTreatmentPanel({
  value = null,
  onChange,
  fyList = [],
  currencySymbol = "£",
  suggestedMonthlyAmount = 0,
  suggestedSourceLabel = "",
  compact = false,
  disabled = false,
  defaultExpandedFyOverrides = false,
}) {
  const cfg = normalizeDepreciationTreatmentConfig(value);
  const hasAnyOverride = Object.keys(cfg.byFyStartYm || {}).length > 0;
  const [showFyOverrides, setShowFyOverrides] = useState(
    Boolean(defaultExpandedFyOverrides || hasAnyOverride)
  );

  const emit = (nextCfg) => {
    if (typeof onChange === "function") {
      onChange(normalizeDepreciationTreatmentConfig(nextCfg));
    }
  };

  const handleDefaultModeChange = (nextMode) => {
    const nextAmt =
      nextMode === "fixed_per_month"
        ? (cfg.defaultMonthlyAmount > 0 ? cfg.defaultMonthlyAmount : (Number(suggestedMonthlyAmount) > 0 ? Math.round(Number(suggestedMonthlyAmount) * 100) / 100 : 0))
        : 0;
    emit({
      ...cfg,
      defaultMode: nextMode,
      defaultMonthlyAmount: nextAmt,
    });
  };

  const handleDefaultAmountChange = (rawVal) => {
    const num = parseFloat(rawVal);
    emit({
      ...cfg,
      defaultMonthlyAmount: Number.isFinite(num) && num >= 0 ? Math.round(num * 100) / 100 : 0,
    });
  };

  const handleFyOverrideModeChange = (fyStartYm, nextMode) => {
    const nextByFy = { ...(cfg.byFyStartYm || {}) };
    if (nextMode === "inherit") {
      delete nextByFy[fyStartYm];
    } else {
      const existingAmt = Number(nextByFy[fyStartYm]?.monthlyAmount) || 0;
      const fallbackAmt =
        existingAmt > 0
          ? existingAmt
          : (cfg.defaultMonthlyAmount > 0
              ? cfg.defaultMonthlyAmount
              : (Number(suggestedMonthlyAmount) > 0 ? Math.round(Number(suggestedMonthlyAmount) * 100) / 100 : 0));
      nextByFy[fyStartYm] = {
        mode: nextMode,
        monthlyAmount: nextMode === "fixed_per_month" ? fallbackAmt : 0,
      };
    }
    emit({ ...cfg, byFyStartYm: nextByFy });
  };

  const handleFyOverrideAmountChange = (fyStartYm, rawVal) => {
    const num = parseFloat(rawVal);
    const nextByFy = { ...(cfg.byFyStartYm || {}) };
    nextByFy[fyStartYm] = {
      mode: "fixed_per_month",
      monthlyAmount: Number.isFinite(num) && num >= 0 ? Math.round(num * 100) / 100 : 0,
    };
    emit({ ...cfg, byFyStartYm: nextByFy });
  };

  const roundedSuggested = Number(suggestedMonthlyAmount) > 0
    ? Math.round(Number(suggestedMonthlyAmount) * 100) / 100
    : 0;

  return (
    <div
      style={{
        background: compact ? "#F8FAFC" : "#FFFFFF",
        border: "1px solid #E2E8F0",
        borderRadius: "10px",
        padding: compact ? "12px 14px" : "16px",
        display: "flex",
        flexDirection: "column",
        gap: "12px",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", flexWrap: "wrap" }}>
        <div>
          <div style={{ fontSize: compact ? "var(--pma-text-base, 13px)" : "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0F172A" }}>
            Depreciation treatment
          </div>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748B", marginTop: "2px" }}>
            Choose whether expenses follow the accounting P&amp;L depreciation figures as posted, or use a fixed monthly estimate.
          </div>
        </div>
        {roundedSuggested > 0 && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              emit({
                ...cfg,
                defaultMode: "fixed_per_month",
                defaultMonthlyAmount: roundedSuggested,
              });
            }}
            style={{
              padding: "5px 10px",
              borderRadius: "6px",
              border: "1px solid #93C5FD",
              background: "#EFF6FF",
              color: "#1D4ED8",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              cursor: disabled ? "not-allowed" : "pointer",
              whiteSpace: "nowrap",
            }}
          >
            Use 1/12 of annual P&amp;L ({currencySymbol}{roundedSuggested.toFixed(2)}/mo)
          </button>
        )}
      </div>

      {/* Default treatment selector */}
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "10px" }}>
        <div
          style={{
            display: "inline-flex",
            borderRadius: "7px",
            border: "1px solid #CBD5E1",
            overflow: "hidden",
            background: "#F8FAFC",
          }}
        >
          {[
            { id: "as_is", label: "As-is (from accounting P&L)" },
            { id: "fixed_per_month", label: "Fixed per month" },
          ].map((opt) => {
            const active = cfg.defaultMode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                disabled={disabled}
                onClick={() => handleDefaultModeChange(opt.id)}
                style={{
                  padding: "6px 12px",
                  border: "none",
                  background: active ? "#023f98" : "transparent",
                  color: active ? "#FFFFFF" : "#334155",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: disabled ? "not-allowed" : "pointer",
                }}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        {cfg.defaultMode === "fixed_per_month" && (
          <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#475569" }}>
              Monthly amount:
            </span>
            <div style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
              <span style={{ position: "absolute", left: "8px", fontSize: "var(--pma-text-sm, 12px)", color: "#64748B", fontWeight: 600 }}>
                {currencySymbol}
              </span>
              <input
                type="number"
                step="0.01"
                min="0"
                disabled={disabled}
                value={cfg.defaultMonthlyAmount === 0 ? "" : cfg.defaultMonthlyAmount}
                onChange={(e) => handleDefaultAmountChange(e.target.value)}
                placeholder="0.00"
                style={{
                  width: "110px",
                  padding: "5px 8px 5px 22px",
                  borderRadius: "6px",
                  border: "1px solid #CBD5E1",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  color: "#0F172A",
                  background: "#FFFFFF",
                }}
              />
            </div>
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748B" }}>/ month</span>
          </div>
        )}
      </div>

      {suggestedSourceLabel && (
        <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B" }}>
          {suggestedSourceLabel}
        </div>
      )}

      {/* Per-financial-year overrides */}
      {Array.isArray(fyList) && fyList.length > 0 && (
        <div style={{ borderTop: "1px solid #F1F5F9", paddingTop: "8px" }}>
          <button
            type="button"
            onClick={() => setShowFyOverrides((v) => !v)}
            style={{
              border: "none",
              background: "transparent",
              padding: 0,
              color: "#023f98",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "5px",
            }}
          >
            <span>{showFyOverrides ? "Hide" : "Show"} per-financial-year overrides</span>
            {hasAnyOverride && (
              <span
                style={{
                  padding: "1px 6px",
                  borderRadius: "999px",
                  background: "#DBEAFE",
                  color: "#1E40AF",
                  fontSize: "var(--pma-text-xs, 11px)",
                  fontWeight: 700,
                }}
              >
                {Object.keys(cfg.byFyStartYm).length} custom
              </span>
            )}
          </button>

          {showFyOverrides && (
            <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginTop: "10px" }}>
              {fyList.map((fy) => {
                const ov = cfg.byFyStartYm?.[fy.fyStartYm] || null;
                const mode = ov ? ov.mode : "inherit";
                return (
                  <div
                    key={fy.fyStartYm}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: "8px",
                      padding: "8px 10px",
                      borderRadius: "7px",
                      background: ov ? "#EFF6FF" : "#F8FAFC",
                      border: `1px solid ${ov ? "#BFDBFE" : "#E2E8F0"}`,
                    }}
                  >
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#1E293B" }}>
                      <strong>{fy.fyLabel}</strong>{" "}
                      <span style={{ color: "#64748B" }}>({fy.rangeLabel})</span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <select
                        disabled={disabled}
                        value={mode}
                        onChange={(e) => handleFyOverrideModeChange(fy.fyStartYm, e.target.value)}
                        style={{
                          padding: "4px 8px",
                          borderRadius: "6px",
                          border: "1px solid #CBD5E1",
                          fontSize: "var(--pma-text-sm, 12px)",
                          background: "#FFFFFF",
                          color: "#0F172A",
                        }}
                      >
                        <option value="inherit">Use default ({cfg.defaultMode === "fixed_per_month" ? "Fixed per month" : "As-is"})</option>
                        <option value="as_is">As-is (from accounting P&amp;L)</option>
                        <option value="fixed_per_month">Fixed per month</option>
                      </select>

                      {mode === "fixed_per_month" && (
                        <div style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
                          <span style={{ position: "absolute", left: "7px", fontSize: "var(--pma-text-sm, 12px)", color: "#64748B", fontWeight: 600 }}>
                            {currencySymbol}
                          </span>
                          <input
                            type="number"
                            step="0.01"
                            min="0"
                            disabled={disabled}
                            value={ov?.monthlyAmount === 0 ? "" : (ov?.monthlyAmount ?? "")}
                            onChange={(e) => handleFyOverrideAmountChange(fy.fyStartYm, e.target.value)}
                            placeholder="0.00"
                            style={{
                              width: "100px",
                              padding: "4px 8px 4px 20px",
                              borderRadius: "6px",
                              border: "1px solid #CBD5E1",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 600,
                              background: "#FFFFFF",
                              color: "#0F172A",
                            }}
                          />
                        </div>
                      )}

                      {mode === "fixed_per_month" && roundedSuggested > 0 && (
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() => handleFyOverrideAmountChange(fy.fyStartYm, roundedSuggested)}
                          style={{
                            padding: "4px 8px",
                            borderRadius: "5px",
                            border: "1px solid #93C5FD",
                            background: "#FFFFFF",
                            color: "#1D4ED8",
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: 600,
                            cursor: disabled ? "not-allowed" : "pointer",
                          }}
                        >
                          {currencySymbol}{roundedSuggested.toFixed(2)}
                        </button>
                      )}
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
