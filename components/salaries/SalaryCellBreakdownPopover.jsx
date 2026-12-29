import React, { useState, useEffect } from "react";
import { useModalEscape } from "../../hooks/useModalEscape";
import { parseSalaryNum, formatSignedCurrency } from "../../utils/salariesPeriodUtils";

function parseDeliveryFraction(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return Number.isFinite(val) ? Math.max(0, Math.min(1, val > 1 ? val / 100 : val)) : 0;
  const s = String(val).trim();
  if (!s) return 0;
  const num = parseSalaryNum(s.replace(/%/g, ""));
  if (s.includes("%") || num > 1) return Math.max(0, Math.min(1, num / 100));
  return Math.max(0, Math.min(1, num));
}

function getNum(ea, key) {
  const raw = ea?.numeric?.[key];
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  return parseSalaryNum(ea?.[key]);
}

/**
 * Click-to-inspect monthly payroll cell popover.
 * Visible to all non-Senior users; payroll edit triggers are gated to Admin & ClientManager.
 */
export default function SalaryCellBreakdownPopover({
  isOpen = false,
  employeeAmount = null,
  employeeMeta = null,
  month = null,
  currencySymbol = "£",
  canManagePayroll = false,
  onClose,
  onEditActuals,
  onEditForecast,
  onResetForecastOverride,
}) {
  const [showPayrollHmrc, setShowPayrollHmrc] = useState(false);

  useEffect(() => {
    setShowPayrollHmrc(false);
  }, [isOpen, employeeAmount?.name, month?.isoMonth, month?.label]);

  useModalEscape(Boolean(isOpen && employeeAmount), () => onClose?.());

  if (!isOpen || !employeeAmount || !month) return null;

  const grossSalary = getNum(employeeAmount, "salary");
  const eeNic = getNum(employeeAmount, "eeNic");
  const erNic = getNum(employeeAmount, "erNic");
  const studentLoan = getNum(employeeAmount, "studentLoan");
  const eePension = getNum(employeeAmount, "eePension");
  const erPension = getNum(employeeAmount, "erPension");
  const paye = getNum(employeeAmount, "paye");

  const netPay =
    typeof employeeAmount?.numeric?.netPayment === "number" && Number.isFinite(employeeAmount.numeric.netPayment)
      ? employeeAmount.numeric.netPayment
      : grossSalary - eeNic - studentLoan - eePension - paye;
  const totalEmployerCost = grossSalary + erNic + erPension;
  const totalDueHmrc = eeNic + erNic + studentLoan + paye;
  const totalPension = eePension + erPension;

  const delFrac = parseDeliveryFraction(employeeMeta?.deliveryPct ?? employeeAmount?.deliveryPct ?? "0%");
  const delCost = totalEmployerCost * delFrac;
  const nonDelCost = totalEmployerCost * (1 - delFrac);

  const isActual = Boolean(employeeAmount.isActual);
  const isOverride = Boolean(!isActual && employeeAmount.isForecastOverride);
  const statusLabel = isActual ? "Actual" : isOverride ? "Edited forecast" : "Forecast";
  const statusStyle = isActual
    ? { bg: "#dcfce7", color: "#166534", border: "1px solid #86efac" }
    : isOverride
      ? { bg: "#e0e7ff", color: "#3730a3", border: "1px solid #c7d2fe" }
      : { bg: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe" };

  const fmt = (n) => formatSignedCurrency(n, currencySymbol);
  const roleLabel = String(employeeMeta?.role || employeeAmount?.role || "").trim();
  const delLabel = String(employeeMeta?.deliveryPct || employeeAmount?.deliveryPct || "0%").trim();

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Monthly salary breakdown"
      onClick={() => onClose?.()}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.48)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 9998,
        padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#ffffff",
          borderRadius: "12px",
          boxShadow: "0 20px 44px rgba(15, 23, 42, 0.24)",
          border: "1px solid #cbd5e1",
          width: "100%",
          maxWidth: "460px",
          overflow: "hidden",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: "14px 18px",
            background: "#f8fafc",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            gap: "12px",
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15.5px)", fontWeight: 700, color: "#0f172a" }}>
                {employeeAmount.name}
              </h3>
              <span
                style={{
                  fontSize: "var(--pma-text-2xs, 10.5px)",
                  fontWeight: 700,
                  padding: "2px 8px",
                  borderRadius: "999px",
                  background: statusStyle.bg,
                  color: statusStyle.color,
                  border: statusStyle.border,
                }}
              >
                {statusLabel}
              </span>
            </div>
            <div style={{ marginTop: 3, fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
              {month.label}
              {roleLabel ? ` · ${roleLabel}` : ""}
              {` · Delivery ${delLabel}`}
            </div>
          </div>
          <button
            type="button"
            onClick={() => onClose?.()}
            aria-label="Close"
            style={{
              background: "none",
              border: "none",
              color: "#64748b",
              fontSize: "var(--pma-text-xl, 18px)",
              cursor: "pointer",
              lineHeight: 1,
              padding: "2px 4px",
            }}
          >
            ×
          </button>
        </div>

        {/* Body */}
        <div style={{ padding: "16px 18px", display: "flex", flexDirection: "column", gap: "12px" }}>
          {(employeeAmount.hasOneOffBonus || employeeAmount.hasTemporaryAdjustment || employeeAmount.hasCommission) && (
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              {employeeAmount.hasOneOffBonus && (
                <div style={{ padding: "7px 10px", borderRadius: "6px", background: "#ecfdf5", border: "1px solid #a7f3d0", fontSize: "var(--pma-text-sm, 12px)", color: "#065f46" }}>
                  Includes one-off bonus: <strong>{employeeAmount.bonusFormatted || "Included"}</strong>
                </div>
              )}
              {employeeAmount.hasCommission && (
                <div style={{ padding: "7px 10px", borderRadius: "6px", background: "#eef2ff", border: "1px solid #c7d2fe", fontSize: "var(--pma-text-sm, 12px)", color: "#3730a3" }}>
                  Includes commission{employeeAmount.commissionAmount ? `: ${fmt(parseSalaryNum(employeeAmount.commissionAmount))}` : ""}
                </div>
              )}
              {employeeAmount.hasTemporaryAdjustment && (
                <div style={{ padding: "7px 10px", borderRadius: "6px", background: "#fffbeb", border: "1px solid #fde68a", fontSize: "var(--pma-text-sm, 12px)", color: "#92400e" }}>
                  Temporary adjustment: <strong>{employeeAmount.temporaryAdjustmentSummary || "Active"}</strong>
                </div>
              )}
            </div>
          )}

          {/* Employer P&L cost breakdown */}
          <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 14px" }}>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: "#475569", textTransform: "uppercase", letterSpacing: "0.04em", marginBottom: "8px" }}>
              Employer cost breakdown
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: "6px", fontSize: "var(--pma-text-base, 13px)" }}>
              <div style={{ display: "flex", justifyContent: "space-between", color: "#334155" }}>
                <span>Gross salary</span>
                <span style={{ fontWeight: 600 }}>{fmt(grossSalary)}</span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", color: "#334155" }}>
                <span>Employer NIC</span>
                <span style={{ fontWeight: 600 }}>{fmt(erNic)}</span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", color: "#334155" }}>
                <span>Employer pension</span>
                <span style={{ fontWeight: 600 }}>{fmt(erPension)}</span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", paddingTop: "8px", borderTop: "1px solid #cbd5e1", color: "#0047AB", fontWeight: 700, fontSize: "var(--pma-text-base, 13.5px)" }}>
                <span>Total employer cost</span>
                <span>{fmt(totalEmployerCost)}</span>
              </div>
              {delFrac > 0 && delFrac < 1 ? (
                <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", display: "flex", justifyContent: "space-between" }}>
                  <span>Split ({delLabel} delivery / {Math.round((1 - delFrac) * 100)}% overhead)</span>
                  <span>{fmt(delCost)} / {fmt(nonDelCost)}</span>
                </div>
              ) : (
                <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                  Allocated to {delFrac > 0 ? "Delivery (Cost of sales)" : "Non-delivery (Overheads)"}
                </div>
              )}
            </div>
          </div>

          {/* Collapsible Payroll & HMRC breakdown */}
          <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", overflow: "hidden" }}>
            <button
              type="button"
              onClick={() => setShowPayrollHmrc((prev) => !prev)}
              aria-expanded={showPayrollHmrc}
              style={{
                width: "100%",
                padding: "9px 12px",
                background: "#ffffff",
                border: "none",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 700,
                color: "#1e293b",
                cursor: "pointer",
              }}
            >
              <span>Payroll &amp; HMRC breakdown</span>
              <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                {showPayrollHmrc ? "Hide ▲" : "Show ▼"}
              </span>
            </button>
            {showPayrollHmrc && (
              <div
                style={{
                  padding: "10px 12px 12px",
                  borderTop: "1px solid #e2e8f0",
                  background: "#ffffff",
                  display: "flex",
                  flexDirection: "column",
                  gap: "6px",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", color: "#475569" }}>
                  <span>PAYE income tax</span>
                  <span style={{ fontWeight: 600 }}>{fmt(paye)}</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", color: "#475569" }}>
                  <span>Employee NIC</span>
                  <span style={{ fontWeight: 600 }}>{fmt(eeNic)}</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", color: "#475569" }}>
                  <span>Employee pension</span>
                  <span style={{ fontWeight: 600 }}>{fmt(eePension)}</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", color: "#475569" }}>
                  <span>Student loan</span>
                  <span style={{ fontWeight: 600 }}>{fmt(studentLoan)}</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", paddingTop: "6px", borderTop: "1px solid #e2e8f0", fontWeight: 700, color: "#0f172a" }}>
                  <span>Net pay to employee</span>
                  <span>{fmt(netPay)}</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", color: "#1d4ed8", fontWeight: 600 }}>
                  <span>Total due to HMRC</span>
                  <span>{fmt(totalDueHmrc)}</span>
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", color: "#334155" }}>
                  <span>Total pension contribution</span>
                  <span style={{ fontWeight: 600 }}>{fmt(totalPension)}</span>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Footer actions */}
        <div
          style={{
            padding: "12px 18px",
            borderTop: "1px solid #e2e8f0",
            background: "#f8fafc",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "8px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            {canManagePayroll && (
              <>
                <button
                  type="button"
                  onClick={() => onEditActuals?.(employeeAmount)}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: "1px solid #0047AB",
                    background: "#0047AB",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Edit month actuals
                </button>
                {!isActual && (
                  <button
                    type="button"
                    onClick={() => onEditForecast?.(employeeAmount)}
                    style={{
                      padding: "6px 12px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#1e293b",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Edit salary forecast
                  </button>
                )}
                {isOverride && (
                  <button
                    type="button"
                    onClick={() => onResetForecastOverride?.(employeeAmount)}
                    style={{
                      padding: "6px 10px",
                      borderRadius: "6px",
                      border: "1px solid #c7d2fe",
                      background: "#eef2ff",
                      color: "#3730a3",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Reset override
                  </button>
                )}
              </>
            )}
          </div>
          <button
            type="button"
            onClick={() => onClose?.()}
            style={{
              padding: "6px 12px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#475569",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              cursor: "pointer",
              marginLeft: "auto",
            }}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
