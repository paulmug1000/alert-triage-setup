import React, { useState } from "react";
import {
  fmtCrossCheckMoney,
  fmtCrossCheckSigned,
  StepStatusBadge,
  InlineSignoffForm,
} from "./EomCrossCheckDetailModal";

export default function EomCrossCheckStep5ProfitSignoff({
  selectedClient,
  targetMonthLabel,
  accountingTool = "accounting",
  currencySymbol = "£",
  operatingProfitStep,
  stepChecklist = [],
  stepsNeedingReviewCount = 0,
  allStepsReadyForSignoff = false,
  isLinkedTaskDone = false,
  hasLinkedTask = false,
  savingSignoff,
  isReadOnly = false,
  onSaveSignoff,
  onClearSignoff,
  onJumpToStep,
  onCompleteEomTask,
  onPrevStep,
}) {
  const [showBridge, setShowBridge] = useState(false);

  const isAligned = operatingProfitStep?.status === "aligned" || operatingProfitStep?.status === "signed_off";
  const isMissing = operatingProfitStep?.status === "missing";
  const drivers = operatingProfitStep?.drivers || [];
  const bridgeRows = operatingProfitStep?.bridgeRows || [];
  const hd = operatingProfitStep?.handledDifferently || null;

  return (
    <div style={{ display: "grid", gap: "16px" }}>
      {/* Headline operating profit card */}
      <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "16px 18px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
            5. Operating profit bridge &amp; sign-off
          </h2>
          <StepStatusBadge status={operatingProfitStep?.status} />
        </div>
        <p style={{ margin: "4px 0 0", fontSize: "12.5px", color: "#475569", lineHeight: 1.45 }}>
          {isMissing
            ? `No P&L data is synced yet for ${targetMonthLabel}.`
            : isAligned
              ? `After bridging multi-month phasing and items handled outside operating profit, Pulse operating profit matches ${accountingTool} within ${currencySymbol}1.00.`
              : `After accounting for phasing and structural items, Pulse operating profit differs by ${fmtCrossCheckSigned(operatingProfitStep?.variance, currencySymbol)} (expected minus actual). Positive means profit in ${accountingTool} is missing from Pulse.`}
        </p>

        <div style={{ marginTop: "12px", display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: "8px" }}>
          <div style={{ padding: "10px 12px", borderRadius: "7px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
            <div style={{ fontSize: "11px", color: "#64748b" }}>{accountingTool} net profit</div>
            <div style={{ fontSize: "16px", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(operatingProfitStep?.acctNetProfit, currencySymbol)}</div>
          </div>
          <div style={{ padding: "10px 12px", borderRadius: "7px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
            <div style={{ fontSize: "11px", color: "#64748b" }}>Expected Pulse op. profit</div>
            <div style={{ fontSize: "16px", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(operatingProfitStep?.expectedPulseOpProfit, currencySymbol)}</div>
          </div>
          <div style={{ padding: "10px 12px", borderRadius: "7px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
            <div style={{ fontSize: "11px", color: "#64748b" }}>Actual Pulse op. profit</div>
            <div style={{ fontSize: "16px", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(operatingProfitStep?.actualPulseOpProfit, currencySymbol)}</div>
          </div>
          <div style={{ padding: "10px 12px", borderRadius: "7px", background: isAligned ? "#ecfdf5" : "#fef2f2", border: `1px solid ${isAligned ? "#a7f3d0" : "#fecaca"}` }}>
            <div style={{ fontSize: "11px", color: isAligned ? "#047857" : "#991b1b" }}>Remaining difference</div>
            <div style={{ fontSize: "16px", fontWeight: 700, color: isAligned ? "#047857" : "#b91c1c", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckSigned(operatingProfitStep?.variance, currencySymbol)}</div>
          </div>
        </div>

        {/* Driver breakdown when variance > 1.00 */}
        {!isMissing && Math.abs(operatingProfitStep?.variance || 0) > 1 && (
          <div style={{ marginTop: "14px" }}>
            <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#0f172a", marginBottom: "6px" }}>What drives this difference</div>
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                <thead>
                  <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                    <th style={{ padding: "6px 8px", textAlign: "left" }}>Area</th>
                    <th style={{ padding: "6px 8px", textAlign: "right" }}>Effect on missing profit</th>
                    <th style={{ padding: "6px 8px", textAlign: "right" }}>Review</th>
                  </tr>
                </thead>
                <tbody>
                  {drivers.map((d) => (
                    <tr key={d.key} style={{ borderBottom: "1px solid #f1f5f9" }}>
                      <td style={{ padding: "6px 8px", fontWeight: 600 }}>{d.label}</td>
                      <td style={{ padding: "6px 8px", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums", color: d.isAligned ? "#047857" : "#b91c1c" }}>
                        {fmtCrossCheckSigned(d.profitImpact, currencySymbol)}
                      </td>
                      <td style={{ padding: "6px 8px", textAlign: "right" }}>
                        <button
                          type="button"
                          onClick={() => onJumpToStep?.(d.step)}
                          style={{ padding: "3px 9px", fontSize: "11.5px", fontWeight: 600, background: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe", borderRadius: "5px", cursor: "pointer" }}
                        >
                          Step {d.step}
                        </button>
                      </td>
                    </tr>
                  ))}
                  {Math.abs(operatingProfitStep?.otherProfitDiff || 0) > 0.05 && (
                    <tr style={{ borderBottom: "1px solid #f1f5f9" }}>
                      <td style={{ padding: "6px 8px", color: "#64748b" }}>Other / profit share / rounding</td>
                      <td style={{ padding: "6px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckSigned(operatingProfitStep.otherProfitDiff, currencySymbol)}</td>
                      <td style={{ padding: "6px 8px", textAlign: "right", color: "#94a3b8" }}>—</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Expandable 10-line profit waterfall */}
        {!isMissing && (
          <div style={{ marginTop: "12px", borderTop: "1px solid #e2e8f0", paddingTop: "10px" }}>
            <button
              type="button"
              onClick={() => setShowBridge((v) => !v)}
              style={{ padding: "5px 10px", fontSize: "12px", fontWeight: 600, background: "#f8fafc", color: "#334155", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer" }}
            >
              {showBridge ? "Hide full profit bridge" : "Show full profit bridge"}
            </button>
            {showBridge && (
              <div style={{ marginTop: "10px", display: "grid", gap: "10px" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                  <tbody>
                    {bridgeRows.map((br) => (
                      <tr key={br.key} style={{ borderBottom: "1px solid #f1f5f9", background: br.highlight ? "#f8fafc" : "#ffffff" }}>
                        <td style={{ padding: "6px 10px", fontWeight: br.highlight ? 700 : 400, color: "#0f172a" }}>{br.label}</td>
                        <td style={{ padding: "6px 10px", textAlign: "right", fontWeight: br.highlight ? 700 : 500, fontVariantNumeric: "tabular-nums" }}>
                          {fmtCrossCheckMoney(br.amount, currencySymbol)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {hd && (
                  <div style={{ padding: "10px 12px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", fontSize: "11.5px", color: "#475569" }}>
                    <strong>Handled outside operating profit:</strong>{" "}
                    Corp tax (Pulse est. {fmtCrossCheckMoney(hd.corpTax?.pulseEstimate, currencySymbol)} / P&amp;L {fmtCrossCheckMoney(hd.corpTax?.accountingPl, currencySymbol)}) ·{" "}
                    Depreciation (Pulse {fmtCrossCheckMoney(hd.depreciation?.pulseAmount, currencySymbol)} / P&amp;L {fmtCrossCheckMoney(hd.depreciation?.accountingPl, currencySymbol)}) ·{" "}
                    Non-op income {fmtCrossCheckMoney(hd.nonOperatingIncome?.accountingPl, currencySymbol)} ·{" "}
                    Non-op expenses {fmtCrossCheckMoney(hd.nonOperatingExpenses?.accountingPl, currencySymbol)}.
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {!isMissing && Math.abs(operatingProfitStep?.variance || 0) > 1 && (
          <InlineSignoffForm
            title="Sign off operating profit difference"
            signoff={operatingProfitStep?.signoff}
            saving={savingSignoff}
            isReadOnly={isReadOnly}
            currencySymbol={currencySymbol}
            onSave={(tag, note) =>
              onSaveSignoff?.({
                checkDomain: "profit_bridge",
                itemKey: "operating_profit_residual",
                pulseAmount: operatingProfitStep.actualPulseOpProfit,
                accountingAmount: operatingProfitStep.expectedPulseOpProfit,
                reasonTag: tag,
                noteText: note,
              })
            }
            onClear={() => onClearSignoff?.({ checkDomain: "profit_bridge", itemKey: "operating_profit_residual" })}
          />
        )}
      </div>

      {/* 5-step checklist summary */}
      <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "16px 18px" }}>
        <h3 style={{ margin: "0 0 10px", fontSize: "14px", fontWeight: 700, color: "#0f172a" }}>P&amp;L check summary</h3>
        <div style={{ display: "grid", gap: "6px" }}>
          {stepChecklist.map((s) => (
            <button
              key={s.key}
              type="button"
              onClick={() => onJumpToStep?.(s.step)}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                padding: "9px 12px",
                borderRadius: "7px",
                border: "1px solid #e2e8f0",
                background: "#f8fafc",
                cursor: "pointer",
                textAlign: "left",
              }}
            >
              <span style={{ fontSize: "13px", fontWeight: 600, color: "#0f172a" }}>{s.step}. {s.label}</span>
              <StepStatusBadge status={s.status} labelOverride={s.labelOverride} />
            </button>
          ))}
        </div>
      </div>

      {/* Explicit final sign-off card */}
      <div
        style={{
          background: allStepsReadyForSignoff ? "#ecfdf5" : "#ffffff",
          border: `1.5px solid ${allStepsReadyForSignoff ? "#86efac" : "#cbd5e1"}`,
          borderRadius: "10px",
          padding: "18px 20px",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "14px",
        }}
      >
        <div style={{ flex: "1 1 300px" }}>
          <h3 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: allStepsReadyForSignoff ? "#166534" : "#0f172a" }}>
            Complete EoM cross check
          </h3>
          <p style={{ margin: "4px 0 0", fontSize: "12.5px", color: allStepsReadyForSignoff ? "#166534" : "#475569", lineHeight: 1.45 }}>
            {isLinkedTaskDone
              ? `The EoM cross check task for ${selectedClient} (${targetMonthLabel}) is marked complete.`
              : allStepsReadyForSignoff
                ? `All 5 P&L checks are aligned or signed off for ${selectedClient} (${targetMonthLabel}). Click below to finish.`
                : `${stepsNeedingReviewCount} step${stepsNeedingReviewCount === 1 ? "" : "s"} still ${stepsNeedingReviewCount === 1 ? "has" : "have"} items to review above. You can resolve or sign them off first, or still mark the EoM task complete manually below.`}
          </p>
        </div>

        <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={onPrevStep}
            style={{ padding: "8px 14px", fontSize: "13px", fontWeight: 600, background: "#ffffff", color: "#334155", border: "1px solid #cbd5e1", borderRadius: "7px", cursor: "pointer" }}
          >
            ← Back: Overheads
          </button>
          {hasLinkedTask && !isReadOnly && (
            <button
              type="button"
              onClick={() => onCompleteEomTask?.(isLinkedTaskDone ? "pending" : "done")}
              style={{
                padding: "9px 18px",
                fontSize: "13px",
                fontWeight: 700,
                background: isLinkedTaskDone ? "#ffffff" : "#047857",
                color: isLinkedTaskDone ? "#166534" : "#ffffff",
                border: isLinkedTaskDone ? "1.5px solid #86efac" : "none",
                borderRadius: "7px",
                cursor: "pointer",
              }}
            >
              {isLinkedTaskDone ? "EoM task marked complete (undo)" : "Sign off and mark EoM task as complete"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
