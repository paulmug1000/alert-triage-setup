import React, { useMemo, useState } from "react";
import Spinner from "./Spinner";
import {
  buildSalariesElementBreakdown,
  matchStaffPayrollToBankTxns,
  buildSalariesVarianceNote,
} from "../utils/salariesReconHelpers";
import { formatMoney } from "../utils/formatMoney";
import { useOptionalAppGlobals } from "../hooks/useAppGlobals";

function formatAmount(num, currencySymbol = "£", thousandsSeparator = ",") {
  if (num == null || Number.isNaN(Number(num))) {
    return formatMoney(0, 2, currencySymbol, thousandsSeparator);
  }
  return formatMoney(Number(num), 2, currencySymbol, thousandsSeparator);
}

export default function SalariesBreakdownDrawer({
  cashflowComparisons = [],
  liveCategoryTotals = null,
  salariesProfitShare = null,
  salariesStatutoryRecovery = null,
  salariesBaseVal = null,
  salariesAdjVal = null,
  salariesPulseTotalVal = null,
  staffPayrollBreakdown = [],
  bankTxns = null,
  generatedSalariesNote = "",
  isLoading = false,
  isReadOnly = false,
  staffBreakdownOpen = false,
  onToggleStaffBreakdown,
  onClose,
  onApplySalariesNote,
  applyingSalariesNote = false,
  compact = false,
  showSumAttrs = false,
  clientName = "",
  currencySymbol = undefined,
  thousandsSeparator = undefined,
}) {
  const appGlobals = useOptionalAppGlobals();
  const clientMeta = useMemo(() => {
    const map = appGlobals?.allClientsMap;
    if (!clientName || !map) return null;
    if (map[clientName]) return map[clientName];
    const targetLower = String(clientName).trim().toLowerCase();
    return Object.values(map).find((c) => String(c?.clientName || "").trim().toLowerCase() === targetLower) || null;
  }, [appGlobals?.allClientsMap, clientName]);
  const resolvedCurrencySymbol =
    currencySymbol || clientMeta?.currencySymbol || (!clientName ? appGlobals?.managedClient?.currencySymbol : null) || "£";
  const resolvedThousandsSeparator =
    thousandsSeparator || clientMeta?.thousandsSeparator || (!clientName ? appGlobals?.managedClient?.thousandsSeparator : null) || (resolvedCurrencySymbol === "€" ? "." : ",");
  const fmtAmt = (num) => formatAmount(num, resolvedCurrencySymbol, resolvedThousandsSeparator);

  const [copiedNote, setCopiedNote] = useState(false);

  const elementData = useMemo(
    () =>
      buildSalariesElementBreakdown({
        cashflowComparisons,
        liveCategoryTotals,
        salariesProfitShare,
        salariesStatutoryRecovery,
        salariesBaseVal,
        salariesAdjVal,
        salariesPulseTotalVal,
      }),
    [
      cashflowComparisons,
      liveCategoryTotals,
      salariesProfitShare,
      salariesStatutoryRecovery,
      salariesBaseVal,
      salariesAdjVal,
      salariesPulseTotalVal,
    ]
  );

  const liveMatchResult = useMemo(() => {
    if (!Array.isArray(bankTxns)) return null;
    return matchStaffPayrollToBankTxns(staffPayrollBreakdown || [], bankTxns);
  }, [staffPayrollBreakdown, bankTxns]);

  const liveStaff = liveMatchResult ? liveMatchResult.staff : Array.isArray(staffPayrollBreakdown) ? staffPayrollBreakdown : [];

  const liveNote = useMemo(() => {
    if (liveMatchResult && liveStaff.length > 0) {
      return buildSalariesVarianceNote({
        staff: liveMatchResult.staff,
        unmatchedBank: liveMatchResult.unmatchedBank,
        cashflowComparisons,
        salariesProfitShare,
      });
    }
    return generatedSalariesNote || "";
  }, [liveMatchResult, liveStaff.length, cashflowComparisons, salariesProfitShare, generatedSalariesNote]);

  const hasComparisons = Array.isArray(cashflowComparisons) && cashflowComparisons.length > 0;
  const psForecastAmt = Number(salariesProfitShare?.forecastAmount) || 0;
  const psReleasedAmt = Number(salariesProfitShare?.releasedAmount) || 0;
  const srcFyLabel = String(salariesProfitShare?.sourceFyLabel || "").trim();

  const renderElementRow = (item, { isTieOut = false } = {}) => {
    const hasTx = item.tx !== null && item.tx !== undefined;
    const hasDiff = item.diff !== null && item.diff !== undefined;
    const diffVal = hasDiff ? Number(item.diff) : 0;
    const isMatch = hasDiff && Math.abs(diffVal) < 0.05;
    const isZeroBoth = hasDiff && item.pulse === 0 && item.tx === 0;
    const isSummaryRow = Boolean(item.isTotal || item.isPulseTotal);

    return (
      <tr
        key={item.key}
        style={{
          borderBottom: isSummaryRow ? "none" : "1px solid #f1f5f9",
          borderTop: isTieOut ? "1px solid #e2e8f0" : undefined,
          background: item.isPulseTotal ? "#f1f5f9" : item.isTotal ? "#f8fafc" : item.isAdjustment ? "#fafbfc" : "#ffffff",
          fontWeight: isSummaryRow ? "700" : "400",
          fontStyle: item.isAdjustment ? "italic" : "normal",
        }}
      >
        <td style={{ padding: compact ? "6px 10px" : "7px 12px", color: item.isAdjustment ? "#64748b" : "#0f172a" }}>
          <div>{item.isAdjustment ? `↳ ${item.label}` : item.label}</div>
          {item.subLabel && (
            <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#94a3b8", fontStyle: "normal" }}>
              {item.subLabel}
            </div>
          )}
        </td>
        <td
          {...(showSumAttrs ? { "data-sum-key": `recon_sal:${item.key}:pulse`, "data-sum-value": item.pulse } : {})}
          style={{
            padding: compact ? "6px 10px" : "7px 12px",
            textAlign: "right",
            fontVariantNumeric: "tabular-nums",
            color: item.isAdjustment ? "#64748b" : "#1e293b",
          }}
        >
          {fmtAmt(item.pulse)}
        </td>
        <td
          {...(showSumAttrs && hasTx ? { "data-sum-key": `recon_sal:${item.key}:tx`, "data-sum-value": item.tx } : {})}
          style={{
            padding: compact ? "6px 10px" : "7px 12px",
            textAlign: "right",
            fontVariantNumeric: "tabular-nums",
            color: hasTx ? "#1e293b" : "#94a3b8",
          }}
        >
          {hasTx ? fmtAmt(item.tx) : "—"}
        </td>
        <td
          {...(showSumAttrs && hasDiff ? { "data-sum-key": `recon_sal:${item.key}:diff`, "data-sum-value": diffVal } : {})}
          style={{
            padding: compact ? "6px 10px" : "7px 12px",
            textAlign: "right",
            fontVariantNumeric: "tabular-nums",
            fontWeight: hasDiff ? "600" : "400",
            color: !hasDiff
              ? "#94a3b8"
              : isMatch || isZeroBoth
              ? "#16a34a"
              : diffVal < 0
              ? "#dc2626"
              : "#2563eb",
          }}
        >
          {hasDiff ? fmtAmt(diffVal) : "—"}
        </td>
        <td style={{ padding: compact ? "6px 10px" : "7px 12px", textAlign: "center" }}>
          {item.isProfitShare ? (
            <span
              style={{
                padding: compact ? "2px 7px" : "2px 8px",
                borderRadius: "10px",
                fontSize: "var(--pma-text-2xs, 10px)",
                fontWeight: "600",
                background: "#eef2ff",
                color: "#3730a3",
                border: "1px solid #c7d2fe",
                whiteSpace: "nowrap",
              }}
            >
              {item.badgeText || "Included in payroll"}
            </span>
          ) : item.isAdjustment ? (
            <span
              style={{
                padding: compact ? "2px 7px" : "2px 8px",
                borderRadius: "10px",
                fontSize: "var(--pma-text-2xs, 10px)",
                fontWeight: "600",
                fontStyle: "normal",
                background: "#f1f5f9",
                color: "#475569",
                border: "1px solid #cbd5e1",
                whiteSpace: "nowrap",
              }}
            >
              {item.badgeText || "Adjustment"}
            </span>
          ) : isSummaryRow ? (
            <span
              style={{
                padding: compact ? "2px 7px" : "2px 8px",
                borderRadius: "10px",
                fontSize: "var(--pma-text-2xs, 10px)",
                fontWeight: "700",
                background: isMatch ? "#dcfce7" : "#fee2e2",
                color: isMatch ? "#166534" : "#991b1b",
              }}
            >
              {isMatch ? "Matched" : "Variance"}
            </span>
          ) : (
            <span
              style={{
                padding: compact ? "2px 7px" : "2px 8px",
                borderRadius: "10px",
                fontSize: "var(--pma-text-2xs, 10px)",
                fontWeight: "600",
                background: isMatch ? "#dcfce7" : item.tx === 0 && item.pulse > 0 ? "#fef3c7" : "#fee2e2",
                color: isMatch ? "#166534" : item.tx === 0 && item.pulse > 0 ? "#92400e" : "#991b1b",
              }}
            >
              {isMatch ? "Matched" : item.tx === 0 && item.pulse > 0 ? "Pending / unpaid" : "Mismatch"}
            </span>
          )}
        </td>
      </tr>
    );
  };

  return (
    <div
      style={{
        gridColumn: "1 / -1",
        gridRow: "3",
        borderTop: "1px solid #e2e8f0",
        background: "#f8fafc",
        padding: compact ? "10px 14px" : "12px 18px",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px", gap: "8px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
          <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "700", color: "#0f172a" }}>
            Salaries element breakdown
          </span>
          <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
            {elementData.hasProfitShare
              ? "(Wages, PAYE/HMRC, Pension, Profit share)"
              : "(Wages, PAYE/HMRC, Pension)"}
          </span>
          {isLoading && hasComparisons && (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                fontSize: "var(--pma-text-2xs, 10px)",
                fontWeight: "600",
                color: "#2563eb",
                background: "#eff6ff",
                border: "1px solid #bfdbfe",
                borderRadius: "10px",
                padding: "1px 7px",
              }}
            >
              <Spinner size={9} color="#2563eb" />
              Updating...
            </span>
          )}
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            style={{
              border: "none",
              background: "none",
              fontSize: "var(--pma-text-xs, 11px)",
              color: "#64748b",
              cursor: "pointer",
              fontWeight: "600",
            }}
          >
            Close ✕
          </button>
        )}
      </div>

      {/* Element Breakdown Table (or Loading State) */}
      {isLoading && !hasComparisons ? (
        <div
          style={{
            background: "#ffffff",
            borderRadius: compact ? "6px" : "8px",
            border: "1px solid #e2e8f0",
            padding: "18px 14px",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: "8px",
            fontSize: "var(--pma-text-xs, 11.5px)",
            color: "#475569",
          }}
        >
          <Spinner size={14} color="#2563eb" />
          <span>Loading salaries breakdown...</span>
        </div>
      ) : (
        <div
          style={{
            background: "#ffffff",
            borderRadius: compact ? "6px" : "8px",
            border: "1px solid #e2e8f0",
            overflowX: "auto",
            overflowY: "hidden",
          }}
        >
          <table
            {...(showSumAttrs ? { "data-sum-currency": resolvedCurrencySymbol, "data-sum-thousands": resolvedThousandsSeparator, "data-sum-decimals": "2" } : {})}
            style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 11px)" }}
          >
            <thead>
              <tr style={{ background: "#f1f5f9", borderBottom: "1px solid #e2e8f0" }}>
                <th style={{ textAlign: "left", padding: compact ? "5px 10px" : "6px 12px", fontWeight: "600", color: "#475569" }}>Element</th>
                <th style={{ textAlign: "right", padding: compact ? "5px 10px" : "6px 12px", fontWeight: "600", color: "#475569" }}>Pulse forecast</th>
                <th style={{ textAlign: "right", padding: compact ? "5px 10px" : "6px 12px", fontWeight: "600", color: "#475569" }}>Bank transaction</th>
                <th style={{ textAlign: "right", padding: compact ? "5px 10px" : "6px 12px", fontWeight: "600", color: "#475569" }}>Difference</th>
                <th style={{ textAlign: "center", padding: compact ? "5px 10px" : "6px 12px", fontWeight: "600", color: "#475569" }}>Status</th>
              </tr>
            </thead>
            <tbody>
              {elementData.rows.map((item) => renderElementRow(item))}
              {renderElementRow(elementData.totalRow)}
              {elementData.adjustmentRow && renderElementRow(elementData.adjustmentRow, { isTieOut: true })}
              {elementData.pulseTotalRow && renderElementRow(elementData.pulseTotalRow)}
            </tbody>
          </table>
        </div>
      )}

      {/* Person-by-Person Staff Payroll Breakdown */}
      <div style={{ marginTop: "12px", borderTop: "1px solid #e2e8f0", paddingTop: "10px" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px", gap: "8px" }}>
          <button
            type="button"
            onClick={onToggleStaffBreakdown}
            style={{
              border: "none",
              background: "none",
              color: "#2563eb",
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: "600",
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "5px",
              padding: "0",
            }}
          >
            {isLoading && liveStaff.length === 0 ? (
              <>
                <Spinner size={11} color="#2563eb" />
                <span>Loading staff payroll breakdown...</span>
              </>
            ) : (
              <span>
                {staffBreakdownOpen
                  ? "▴ Hide staff payroll breakdown"
                  : `▾ View staff payroll breakdown (${liveStaff.length} staff)`}
              </span>
            )}
          </button>
          {staffBreakdownOpen && isLoading && liveStaff.length > 0 && (
            <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "var(--pma-text-2xs, 10px)", color: "#2563eb", fontWeight: "600" }}>
              <Spinner size={10} color="#2563eb" />
              Refreshing figures...
            </span>
          )}
        </div>

        {staffBreakdownOpen && (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "12px" }}>
            {Math.abs(psForecastAmt) >= 0.01 && (
              <div
                style={{
                  background: "#eff6ff",
                  border: "1px solid #bfdbfe",
                  borderRadius: "6px",
                  padding: "7px 10px",
                  fontSize: "var(--pma-text-2xs, 10.5px)",
                  color: "#1e3a8a",
                  lineHeight: "1.45",
                }}
              >
                This month includes <strong>{fmtAmt(psForecastAmt)}</strong> of forecast{srcFyLabel ? ` ${srcFyLabel}` : ""} profit share payment in addition to regular payroll. Individual employee take-home figures below reflect payroll entries only; actual bonus disbursements appear in bank salary payments.
              </div>
            )}
            {Math.abs(psForecastAmt) < 0.01 && psReleasedAmt > 0 && (
              <div
                style={{
                  background: "#f0fdf4",
                  border: "1px solid #bbf7d0",
                  borderRadius: "6px",
                  padding: "7px 10px",
                  fontSize: "var(--pma-text-2xs, 10.5px)",
                  color: "#166534",
                  lineHeight: "1.45",
                }}
              >
                {srcFyLabel ? `${srcFyLabel} profit share` : "Profit share"} (<strong>{fmtAmt(psReleasedAmt)}</strong>) is settled via actual payroll this month. A {fmtAmt(psReleasedAmt)} profit share accrual release offsets P&amp;L staff costs so profit is not double-counted.
              </div>
            )}

            <div style={{ background: "#ffffff", borderRadius: "6px", border: "1px solid #e2e8f0", overflowX: "auto", overflowY: "hidden" }}>
              {isLoading && liveStaff.length === 0 ? (
                <div
                  style={{
                    padding: "20px 14px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: "8px",
                    fontSize: "var(--pma-text-xs, 11px)",
                    color: "#475569",
                  }}
                >
                  <Spinner size={15} color="#2563eb" />
                  <span>Loading staff payroll breakdown...</span>
                </div>
              ) : liveStaff.length === 0 ? (
                <div
                  style={{
                    padding: "16px 14px",
                    textAlign: "center",
                    fontSize: "var(--pma-text-xs, 11px)",
                    color: "#64748b",
                  }}
                >
                  No active staff payroll records for this month.
                </div>
              ) : (
                <table
                  {...(showSumAttrs ? { "data-sum-currency": resolvedCurrencySymbol, "data-sum-thousands": resolvedThousandsSeparator, "data-sum-decimals": "2" } : {})}
                  style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 11px)" }}
                >
                  <thead>
                    <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                      <th style={{ textAlign: "left", padding: compact ? "5px 8px" : "6px 10px", fontWeight: "600", color: "#475569" }}>Staff member</th>
                      <th style={{ textAlign: "right", padding: compact ? "5px 8px" : "6px 10px", fontWeight: "600", color: "#475569" }}>Expected net pay</th>
                      <th style={{ textAlign: "right", padding: compact ? "5px 8px" : "6px 10px", fontWeight: "600", color: "#475569" }}>Bank paid</th>
                      <th style={{ textAlign: "right", padding: compact ? "5px 8px" : "6px 10px", fontWeight: "600", color: "#475569" }}>Difference</th>
                      <th style={{ textAlign: "center", padding: compact ? "5px 8px" : "6px 10px", fontWeight: "600", color: "#475569" }}>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {liveStaff.map((s, idx) => {
                      const isMatch = s.status === "matched" || Math.abs(s.diff) < 0.05;
                      return (
                        <tr key={s.name || idx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: compact ? "5px 8px" : "6px 10px", color: "#0f172a" }}>
                            <div style={{ fontWeight: "500" }}>{s.name}</div>
                            {s.bankDesc && s.bankDesc !== "No bank payment detected" && (
                              <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b" }}>Bank: {s.bankDesc}</div>
                            )}
                          </td>
                          <td
                            {...(showSumAttrs ? { "data-sum-key": `recon_staff:${idx}:exp`, "data-sum-value": s.expectedNet } : {})}
                            style={{
                              padding: compact ? "5px 8px" : "6px 10px",
                              textAlign: "right",
                              fontVariantNumeric: "tabular-nums",
                              color: "#334155",
                            }}
                            title={`Gross: ${fmtAmt(s.gross || 0)} - PAYE: ${fmtAmt(s.paye || 0)} - Ee NICs: ${fmtAmt(s.eeNics || 0)} - Pension: ${fmtAmt(s.eePension || 0)} - Student loan: ${fmtAmt(s.studLoan || 0)}`}
                          >
                            {fmtAmt(s.expectedNet)}
                          </td>
                          <td
                            {...(showSumAttrs ? { "data-sum-key": `recon_staff:${idx}:bank`, "data-sum-value": s.bankPaid } : {})}
                            style={{
                              padding: compact ? "5px 8px" : "6px 10px",
                              textAlign: "right",
                              fontVariantNumeric: "tabular-nums",
                              color: "#334155",
                            }}
                          >
                            {fmtAmt(s.bankPaid)}
                          </td>
                          <td
                            {...(showSumAttrs ? { "data-sum-key": `recon_staff:${idx}:diff`, "data-sum-value": s.diff } : {})}
                            style={{
                              padding: compact ? "5px 8px" : "6px 10px",
                              textAlign: "right",
                              fontVariantNumeric: "tabular-nums",
                              fontWeight: "600",
                              color: isMatch ? "#16a34a" : s.diff < 0 ? "#dc2626" : "#2563eb",
                            }}
                          >
                            {fmtAmt(s.diff)}
                          </td>
                          <td style={{ padding: compact ? "5px 8px" : "6px 10px", textAlign: "center" }}>
                            <span
                              style={{
                                padding: compact ? "2px 6px" : "2px 7px",
                                borderRadius: "10px",
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: "600",
                                background: isMatch
                                  ? "#f0fdf4"
                                  : s.status === "eor"
                                  ? "#fdf4ff"
                                  : s.status === "unpaid"
                                  ? "#f1f5f9"
                                  : "#fff7ed",
                                color: isMatch
                                  ? "#16a34a"
                                  : s.status === "eor"
                                  ? "#9333ea"
                                  : s.status === "unpaid"
                                  ? "#64748b"
                                  : "#c2410c",
                                border: `1px solid ${
                                  isMatch
                                    ? "#bbf7d0"
                                    : s.status === "eor"
                                    ? "#f5d0fe"
                                    : s.status === "unpaid"
                                    ? "#e2e8f0"
                                    : "#fed7aa"
                                }`,
                              }}
                            >
                              {s.status === "matched"
                                ? "Matched"
                                : s.status === "eor"
                                ? "EoR partner"
                                : s.status === "unpaid"
                                ? "Unpaid"
                                : `Variance (${s.diff > 0 ? "+" : ""}${Number(s.diff || 0).toFixed(2)})`}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Auto-Generated Salaries Explanation Card */}
      {liveNote && (
        <div
          style={{
            marginTop: "10px",
            padding: compact ? "8px 10px" : "10px 12px",
            background: "#f8fafc",
            border: "1px solid #e2e8f0",
            borderRadius: "6px",
            fontSize: "var(--pma-text-xs, 11px)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: compact ? "5px" : "6px", gap: "8px" }}>
            <div style={{ fontWeight: "600", color: "#334155" }}>Salaries variance explanation note</div>
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard.writeText(liveNote);
                  setCopiedNote(true);
                  setTimeout(() => setCopiedNote(false), 2000);
                }}
                style={{
                  padding: compact ? "2px 7px" : "3px 8px",
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "4px",
                  fontSize: "var(--pma-text-2xs, 10px)",
                  fontWeight: "500",
                  color: "#475569",
                  cursor: "pointer",
                }}
              >
                {copiedNote ? "Copied" : "Copy note"}
              </button>
              {!isReadOnly && onApplySalariesNote && (
                <button
                  type="button"
                  onClick={() => onApplySalariesNote(liveNote)}
                  disabled={applyingSalariesNote}
                  style={{
                    padding: compact ? "2px 7px" : "3px 8px",
                    background: "#2563eb",
                    border: "1px solid #1d4ed8",
                    borderRadius: "4px",
                    fontSize: "var(--pma-text-2xs, 10px)",
                    fontWeight: "500",
                    color: "#ffffff",
                    cursor: applyingSalariesNote ? "not-allowed" : "pointer",
                  }}
                >
                  {applyingSalariesNote ? "Applying…" : "Apply to adjustment note"}
                </button>
              )}
            </div>
          </div>
          <div style={{ color: "#475569", lineHeight: "1.45" }}>{liveNote}</div>
        </div>
      )}
    </div>
  );
}
