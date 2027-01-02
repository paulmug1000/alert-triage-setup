import React, { useState } from "react";
import { formatMoney as universalFormatMoney } from "../../services/deepDiveHelper";
import { formatPulseDateDmy } from "../../utils/cashflowHorizonAndBasisHelper";
import { formatClientNameDisplay } from "../../utils/noClientNameHelpers";

const SHIFT_OPTIONS = [
  { value: -15, label: "-15d" },
  { value: 0, label: "On time" },
  { value: 15, label: "+15d" },
  { value: 30, label: "+30d" },
  { value: 60, label: "+60d" },
];

export default function CashWhatIfSandboxBar({
  candidateInvoices = [],
  invoiceShiftsById = {},
  onShiftInvoice,
  habitOverlayActive = false,
  habitMatchCount = 0,
  habitDelayedCount = 0,
  habitAcceleratedCount = 0,
  habitStatsLoading = false,
  onTogglePaymentHabits,
  customPeriodOptions = [],
  customPeriodKey = "",
  customAmountInput = "",
  onChangeCustomPeriod,
  onChangeCustomAmount,
  onReset,
  onExit,
  canManageCash = false,
  onApplyAsAdjustment,
  currencySymbol = "£",
  thousandsSeparator = ",",
  lowestBalanceDelta = null,
}) {
  const [invoicesExpanded, setInvoicesExpanded] = useState(false);
  const fmt = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);
  const shiftedCount = Object.values(invoiceShiftsById || {}).filter((d) => Number(d) !== 0).length;
  const customAmtNum = Number(customAmountInput);
  const hasCustomAmt = Number.isFinite(customAmtNum) && Math.abs(customAmtNum) >= 0.01;
  const hasAny = shiftedCount > 0 || hasCustomAmt;

  return (
    <div
      style={{
        width: "100%",
        boxSizing: "border-box",
        background: "#f8fafc",
        border: "1px solid #cbd5e1",
        borderRadius: "10px",
        padding: "12px 14px",
        display: "flex",
        flexDirection: "column",
        gap: "10px",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "8px",
          minHeight: "30px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>
            What-if timing planner
          </span>
          <span
            style={{
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: 600,
              color: "#475569",
              background: "#e2e8f0",
              padding: "2px 8px",
              borderRadius: "9999px",
            }}
          >
            Preview only — nothing saved
          </span>
          {lowestBalanceDelta !== null && Math.abs(lowestBalanceDelta) >= 1 && (
            <span
              style={{
                fontSize: "var(--pma-text-xs, 11.5px)",
                fontWeight: 700,
                color: lowestBalanceDelta < 0 ? "#b91c1c" : "#15803d",
              }}
            >
              Lowest balance impact: {lowestBalanceDelta > 0 ? "+" : ""}
              {fmt(lowestBalanceDelta)}
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
          {hasAny && (
            <button
              type="button"
              onClick={onReset}
              style={{
                padding: "4px 10px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#334155",
                cursor: "pointer",
              }}
            >
              Reset
            </button>
          )}
          {canManageCash && hasAny && onApplyAsAdjustment && (
            <button
              type="button"
              onClick={onApplyAsAdjustment}
              style={{
                padding: "4px 10px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                borderRadius: "6px",
                border: "none",
                background: "#0047AB",
                color: "#ffffff",
                cursor: "pointer",
              }}
            >
              Create adjustment
            </button>
          )}
          <button
            type="button"
            onClick={onExit}
            style={{
              padding: "4px 10px",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#475569",
              cursor: "pointer",
            }}
          >
            Exit planner
          </button>
        </div>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
          gap: "12px",
          alignItems: "start",
        }}
      >
        <div>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "6px", flexWrap: "wrap" }}>
            <button
              type="button"
              aria-expanded={invoicesExpanded}
              onClick={() => setInvoicesExpanded((prev) => !prev)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                background: "none",
                border: "none",
                padding: 0,
                fontSize: "var(--pma-text-xs, 11.5px)",
                fontWeight: 700,
                color: "#334155",
                cursor: "pointer",
                textAlign: "left",
              }}
            >
              <span aria-hidden="true" style={{ display: "inline-block", width: "10px", fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b" }}>
                {invoicesExpanded ? "▾" : "▸"}
              </span>
              <span>Test delaying upcoming invoices</span>
              <span style={{ fontWeight: 500, color: "#64748b" }}>({candidateInvoices.length})</span>
            </button>
            {typeof onTogglePaymentHabits === "function" && (
              <button
                type="button"
                disabled={habitStatsLoading || habitMatchCount === 0}
                title={
                  habitMatchCount > 0
                    ? "Shift upcoming customer invoices to each customer's median historical payment days (trailing 18 months)"
                    : "No matching paid invoice history found for upcoming customer invoices"
                }
                onClick={onTogglePaymentHabits}
                style={{
                  padding: "3px 9px",
                  fontSize: "var(--pma-text-xs, 11px)",
                  fontWeight: 600,
                  borderRadius: "9999px",
                  border: habitOverlayActive ? "1px solid #0047AB" : "1px solid #cbd5e1",
                  background: habitOverlayActive ? "#0047AB" : "#ffffff",
                  color: habitOverlayActive ? "#ffffff" : habitMatchCount > 0 ? "#0047AB" : "#94a3b8",
                  cursor: habitStatsLoading || habitMatchCount === 0 ? "not-allowed" : "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                {habitStatsLoading
                  ? "Loading payment history..."
                  : habitOverlayActive
                    ? `Actual payment habits active (${habitMatchCount})`
                    : "Simulate actual payment habits"}
              </button>
            )}
          </div>
          <div
            style={{
              height: "18px",
              lineHeight: "18px",
              fontSize: "var(--pma-text-xs, 11px)",
              color: "#475569",
              marginBottom: invoicesExpanded ? "6px" : "0px",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {habitOverlayActive && (habitAcceleratedCount > 0 || habitDelayedCount > 0)
              ? `${habitAcceleratedCount} earlier · ${habitDelayedCount} later (unpaid invoices clamped to today / open forecast)`
              : !habitOverlayActive && shiftedCount > 0
                ? `${shiftedCount} invoice shift(s) active`
                : "\u00A0"}
          </div>
          {invoicesExpanded && (
            candidateInvoices.length === 0 ? (
              <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                No upcoming unpaid invoices in the active forecast window.
              </div>
            ) : (
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "5px",
                  maxHeight: "168px",
                  overflowY: "auto",
                  paddingRight: "4px",
                }}
              >
                {candidateInvoices.slice(0, 40).map((inv) => {
                  const curShift = Number(invoiceShiftsById?.[inv.id]) || 0;
                  const isCustomShift = !SHIFT_OPTIONS.some((o) => o.value === curShift);
                  const hs = inv.habitStat || null;
                  return (
                    <div
                      key={inv.id}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: "8px",
                        background: "#ffffff",
                        border: `1px solid ${curShift !== 0 ? "#93c5fd" : "#e2e8f0"}`,
                        borderRadius: "6px",
                        padding: "5px 8px",
                        fontSize: "var(--pma-text-xs, 11.5px)",
                      }}
                    >
                      <div style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        <strong style={{ color: "#0f172a" }}>{formatClientNameDisplay(inv.customerName)}</strong>{" "}
                        <span style={{ color: "#64748b" }}>
                          ({fmt(inv.grossAmount)}{inv.expectedDateYmd ? ` · ${formatPulseDateDmy(inv.expectedDateYmd)}` : ""})
                        </span>
                        {hs && (
                          <span
                            title={`Based on ${hs.sampleCount} paid invoice(s) in the last 18 months`}
                            style={{
                              marginLeft: "6px",
                              fontSize: "var(--pma-text-2xs, 10px)",
                              fontWeight: 600,
                              color: hs.recommendedShiftDays > 0 ? "#b45309" : hs.recommendedShiftDays < 0 ? "#15803d" : "#64748b",
                              background: hs.recommendedShiftDays > 0 ? "#fef3c7" : hs.recommendedShiftDays < 0 ? "#dcfce7" : "#f1f5f9",
                              padding: "1px 5px",
                              borderRadius: "4px",
                            }}
                          >
                            Median {hs.medianDaysToPay}d vs {hs.assumedDaysToPay}d
                          </span>
                        )}
                      </div>
                      <select
                        aria-label={`Timing shift for ${formatClientNameDisplay(inv.customerName)}`}
                        value={curShift}
                        onChange={(e) => onShiftInvoice?.(inv.id, parseInt(e.target.value, 10) || 0)}
                        style={{
                          padding: "2px 6px",
                          fontSize: "var(--pma-text-sm, 11.5px)",
                          borderRadius: "4px",
                          border: "1px solid #cbd5e1",
                          background: curShift !== 0 ? "#eff6ff" : "#f8fafc",
                          color: curShift !== 0 ? "#1d4ed8" : "#334155",
                          fontWeight: 600,
                        }}
                      >
                        {isCustomShift && (
                          <option value={curShift}>
                            {curShift > 0 ? `+${curShift}d` : `${curShift}d`} (habit)
                          </option>
                        )}
                        {SHIFT_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                })}
              </div>
            )
          )}
        </div>

        <div>
          <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, color: "#334155", marginBottom: "6px" }}>
            Test provisional one-off cash change
          </div>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
            <select
              aria-label="Target period"
              value={customPeriodKey}
              onChange={(e) => onChangeCustomPeriod?.(e.target.value)}
              style={{
                flex: "1 1 130px",
                padding: "6px 8px",
                fontSize: "var(--pma-text-sm, 12px)",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
              }}
            >
              {customPeriodOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            <input
              type="number"
              step="100"
              placeholder={`e.g. -10000`}
              value={customAmountInput}
              onChange={(e) => onChangeCustomAmount?.(e.target.value)}
              style={{
                flex: "1 1 110px",
                padding: "6px 8px",
                fontSize: "var(--pma-text-sm, 12px)",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
              }}
            />
          </div>
          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "4px" }}>
            Use negative amounts for extra outflows or positive for extra inflows.
          </div>
        </div>
      </div>
    </div>
  );
}
