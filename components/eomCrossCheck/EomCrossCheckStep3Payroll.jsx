import React, { useState, useEffect } from "react";
import Spinner from "../Spinner";
import {
  fmtCrossCheckMoney,
  fmtCrossCheckSigned,
  StepStatusBadge,
  InlineSignoffForm,
} from "./EomCrossCheckDetailModal";

export default function EomCrossCheckStep3Payroll({
  targetMonthLabel,
  accountingTool = "accounting",
  currencySymbol = "£",
  payrollStep,
  savingSignoff,
  savingReclass,
  applyingEaSync,
  isReadOnly = false,
  onSaveSignoff,
  onClearSignoff,
  onApplyEaActual,
  onSaveReclassification,
  onClearReclassification,
  onOpenEmployeeBreakdown,
  onOpenPayrollImport,
  onPrevStep,
  onNextStep,
}) {
  const existingReclass = payrollStep?.staffNonOpReclassification || null;
  const [showComponents, setShowComponents] = useState(false);
  const [showReclassForm, setShowReclassForm] = useState(Boolean(existingReclass));
  const [reclassAmount, setReclassAmount] = useState(existingReclass ? String(existingReclass.amount) : "");
  const [reclassLabel, setReclassLabel] = useState(existingReclass?.label || "Director lump-sum pension (non-operating)");
  const [reclassNote, setReclassNote] = useState(existingReclass?.note || "");

  useEffect(() => {
    setShowComponents(false);
    setShowReclassForm(Boolean(existingReclass));
  }, [targetMonthLabel, existingReclass]);

  useEffect(() => {
    setReclassAmount(existingReclass ? String(existingReclass.amount) : "");
    setReclassLabel(existingReclass?.label || "Director lump-sum pension (non-operating)");
    setReclassNote(existingReclass?.note || "");
  }, [existingReclass]);

  const isAligned = payrollStep?.status === "aligned" || payrollStep?.status === "signed_off";
  const isMissing = payrollStep?.status === "missing";
  const pcc = payrollStep?.payrollComponentComparison || null;
  const acctAccounts = payrollStep?.accountingStaffAccounts || [];

  return (
    <div style={{ display: "grid", gap: "16px" }}>
      {/* Verdict card */}
      <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "16px 18px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px" }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                3. Payroll (PAYE staff costs)
              </h2>
              <StepStatusBadge status={payrollStep?.status} />
            </div>
            <p style={{ margin: "4px 0 0", fontSize: "12.5px", color: "#475569", lineHeight: 1.45 }}>
              {isMissing
                ? `No P&L data is synced yet for ${targetMonthLabel}.`
                : isAligned
                  ? `Pulse PAYE payroll matches ${accountingTool} within ${currencySymbol}1.00. (Contractors are checked in Step 2; dividends-in-lieu-of-salary are bridged in Step 5.)`
                  : `Pulse PAYE payroll differs from ${accountingTool} by ${fmtCrossCheckSigned(payrollStep?.variance, currencySymbol)}. Review the component breakdown below to import updated payroll figures, apply actual Employment Allowance, or reclassify a one-off director pension.`}
            </p>
          </div>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={onOpenEmployeeBreakdown}
              style={{ padding: "5px 11px", fontSize: "12px", fontWeight: 600, background: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe", borderRadius: "6px", cursor: "pointer" }}
            >
              View employee breakdown
            </button>
            {onOpenPayrollImport && (
              <button
                type="button"
                onClick={onOpenPayrollImport}
                style={{ padding: "5px 11px", fontSize: "12px", fontWeight: 600, background: "#f8fafc", color: "#334155", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer" }}
              >
                Open payroll import
              </button>
            )}
          </div>
        </div>

        <div style={{ marginTop: "12px", display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: "8px" }}>
          <div style={{ padding: "9px 12px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
            <div style={{ fontSize: "11px", color: "#64748b" }}>Pulse PAYE payroll</div>
            <div style={{ fontSize: "15px", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(payrollStep?.pulseAmount, currencySymbol)}</div>
          </div>
          <div style={{ padding: "9px 12px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
            <div style={{ fontSize: "11px", color: "#64748b" }}>{accountingTool} PAYE payroll</div>
            <div style={{ fontSize: "15px", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(payrollStep?.accountingAmount, currencySymbol)}</div>
          </div>
          <div style={{ padding: "9px 12px", borderRadius: "6px", background: isAligned ? "#ecfdf5" : "#fef2f2", border: `1px solid ${isAligned ? "#a7f3d0" : "#fecaca"}` }}>
            <div style={{ fontSize: "11px", color: isAligned ? "#047857" : "#991b1b" }}>Difference</div>
            <div style={{ fontSize: "15px", fontWeight: 700, color: isAligned ? "#047857" : "#b91c1c", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckSigned(payrollStep?.variance, currencySymbol)}</div>
          </div>
        </div>

        {(payrollStep?.pulseDivsInPl > 0.01 || payrollStep?.pulseContractorsTotal > 0.01) && (
          <div style={{ marginTop: "8px", fontSize: "11.5px", color: "#64748b" }}>
            Excluded from this like-for-like check: {fmtCrossCheckMoney(payrollStep?.pulseContractorsTotal || 0, currencySymbol)} contractors (Step 2) · {fmtCrossCheckMoney(payrollStep?.pulseDivsInPl || 0, currencySymbol)} dividends-in-lieu-of-salary (Step 5).
          </div>
        )}
      </div>

      {/* Component comparison (auto-expanded when variance exists) */}
      {!isMissing && (
        <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "16px 18px", display: "grid", gap: "12px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
            <h3 style={{ margin: 0, fontSize: "14px", fontWeight: 700, color: "#0f172a" }}>Payroll component comparison</h3>
            {isAligned && (
              <button
                type="button"
                onClick={() => setShowComponents((v) => !v)}
                style={{ padding: "4px 10px", fontSize: "12px", fontWeight: 600, background: "#f8fafc", color: "#334155", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer" }}
              >
                {showComponents ? "Hide details" : "Show details"}
              </button>
            )}
          </div>

          {(!isAligned || showComponents) && (
            <>
              {pcc?.hasPulseBreakdown && (pcc.rows || []).length > 0 ? (
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12.5px" }}>
                    <thead>
                      <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                        <th style={{ padding: "7px 10px", textAlign: "left" }}>Component</th>
                        <th style={{ padding: "7px 10px", textAlign: "right" }}>Pulse</th>
                        <th style={{ padding: "7px 10px", textAlign: "right" }}>{accountingTool}</th>
                        <th style={{ padding: "7px 10px", textAlign: "right" }}>Difference</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pcc.rows.map((pr) => (
                        <tr key={pr.key} style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "7px 10px" }}>
                            <div style={{ fontWeight: 600, color: "#0f172a" }}>{pr.label}</div>
                            {pr.note && <div style={{ fontSize: "11px", color: "#1d4ed8", marginTop: "2px" }}>{pr.note}</div>}
                          </td>
                          <td style={{ padding: "7px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(pr.pulseAmount, currencySymbol)}</td>
                          <td style={{ padding: "7px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(pr.accountingAmount, currencySymbol)}</td>
                          <td style={{ padding: "7px 10px", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums", color: Math.abs(pr.variance) > 1 ? "#b91c1c" : "#047857" }}>
                            {fmtCrossCheckSigned(pr.variance, currencySymbol)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div style={{ fontSize: "12.5px", color: "#64748b" }}>Detailed component breakdown is not available for this month.</div>
              )}

              {/* Employment Allowance one-click fix */}
              {(pcc?.eaSuggestion || pcc?.eaClaimedIsActual) && !isReadOnly && (
                <div style={{ padding: "10px 12px", borderRadius: "8px", background: pcc.eaSuggestion ? "#eff6ff" : "#ecfdf5", border: `1px solid ${pcc.eaSuggestion ? "#bfdbfe" : "#a7f3d0"}`, fontSize: "12.5px" }}>
                  {pcc.eaSuggestion && (
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap", marginBottom: pcc.eaClaimedIsActual ? "6px" : 0 }}>
                      <span style={{ color: "#1e3a8a" }}>
                        Employer NI difference suggests actual Employment Allowance claimed is <strong>{fmtCrossCheckMoney(pcc.eaSuggestion.impliedEaAmount, currencySymbol)}</strong> (currently {fmtCrossCheckMoney(pcc.eaSuggestion.currentPulseEaClaimed, currencySymbol)} in Pulse).
                      </span>
                      <button
                        type="button"
                        disabled={applyingEaSync}
                        onClick={() => onApplyEaActual?.(pcc.eaSuggestion.impliedEaAmount, { clear: false })}
                        style={{ padding: "5px 11px", fontSize: "12px", fontWeight: 600, background: "#0047AB", color: "#ffffff", border: "none", borderRadius: "6px", cursor: applyingEaSync ? "wait" : "pointer", display: "inline-flex", alignItems: "center", gap: "5px" }}
                      >
                        {applyingEaSync && <Spinner size={11} color="#fff" />}
                        <span>Apply {fmtCrossCheckMoney(pcc.eaSuggestion.impliedEaAmount, currencySymbol)} actual EA</span>
                      </button>
                    </div>
                  )}
                  {pcc.eaClaimedIsActual && (
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <span style={{ color: "#047857", fontWeight: 600 }}>Actual Employment Allowance override active ({fmtCrossCheckMoney(pcc.eaClaimed, currencySymbol)})</span>
                      <button
                        type="button"
                        disabled={applyingEaSync}
                        onClick={() => onApplyEaActual?.(0, { clear: true })}
                        style={{ padding: "4px 9px", fontSize: "11.5px", fontWeight: 600, background: "#ffffff", color: "#475569", border: "1px solid #cbd5e1", borderRadius: "5px", cursor: "pointer" }}
                      >
                        Revert to modelled
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Accounting payroll nominal accounts */}
              {acctAccounts.length > 0 && (
                <div>
                  <div style={{ fontSize: "12px", fontWeight: 700, color: "#0f172a", marginBottom: "5px" }}>{accountingTool} payroll accounts</div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                    {acctAccounts.map((sa, idx) => (
                      <span
                        key={`${sa.kind}-${sa.accountName}-${idx}`}
                        style={{ padding: "3px 8px", borderRadius: "5px", fontSize: "11.5px", background: "#f8fafc", border: "1px solid #e2e8f0", color: "#334155" }}
                      >
                        {sa.accountName}: <strong>{fmtCrossCheckMoney(sa.amount, currencySymbol)}</strong>
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* Optional one-off director pension reclassification */}
              {!isReadOnly && (
                <div style={{ borderTop: "1px solid #e2e8f0", paddingTop: "10px" }}>
                  {!showReclassForm ? (
                    <button
                      type="button"
                      onClick={() => setShowReclassForm(true)}
                      style={{ padding: "5px 10px", fontSize: "12px", fontWeight: 600, background: "#ffffff", color: "#334155", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer" }}
                    >
                      Move one-off director pension to non-operating
                    </button>
                  ) : (
                    <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px 12px", display: "grid", gap: "8px" }}>
                      <div style={{ fontSize: "12px", fontWeight: 700, color: "#0f172a" }}>Reclassify one-off director pension / non-operating item</div>
                      <div style={{ display: "grid", gridTemplateColumns: "minmax(120px, 150px) 1fr", gap: "8px" }}>
                        <input
                          type="number"
                          step="0.01"
                          min="0.01"
                          value={reclassAmount}
                          onChange={(e) => setReclassAmount(e.target.value)}
                          placeholder="Amount"
                          style={{ padding: "5px 8px", fontSize: "12px", borderRadius: "5px", border: "1px solid #cbd5e1" }}
                        />
                        <input
                          type="text"
                          value={reclassLabel}
                          onChange={(e) => setReclassLabel(e.target.value)}
                          placeholder="Description"
                          style={{ padding: "5px 8px", fontSize: "12px", borderRadius: "5px", border: "1px solid #cbd5e1" }}
                        />
                      </div>
                      <input
                        type="text"
                        value={reclassNote}
                        onChange={(e) => setReclassNote(e.target.value)}
                        placeholder="Optional note..."
                        style={{ padding: "5px 8px", fontSize: "12px", borderRadius: "5px", border: "1px solid #cbd5e1" }}
                      />
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                        {existingReclass ? (
                          <button
                            type="button"
                            disabled={savingReclass}
                            onClick={onClearReclassification}
                            style={{ padding: "4px 10px", fontSize: "11.5px", fontWeight: 600, background: "#ffffff", color: "#b91c1c", border: "1px solid #fecaca", borderRadius: "5px", cursor: "pointer" }}
                          >
                            Remove reclassification
                          </button>
                        ) : <span />}
                        <button
                          type="button"
                          disabled={savingReclass || !(parseFloat(String(reclassAmount || "")) > 0)}
                          onClick={() => {
                            const parsed = parseFloat(String(reclassAmount || ""));
                            if (!Number.isFinite(parsed) || parsed <= 0) return;
                            onSaveReclassification?.(parsed, reclassLabel, reclassNote);
                          }}
                          style={{ padding: "5px 12px", fontSize: "12px", fontWeight: 600, background: "#0047AB", color: "#ffffff", border: "none", borderRadius: "5px", cursor: savingReclass ? "wait" : "pointer" }}
                        >
                          {savingReclass ? "Saving..." : "Move to non-operating"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {Math.abs(payrollStep?.variance || 0) > 1 && (
            <InlineSignoffForm
              title="Sign off payroll variance"
              signoff={payrollStep?.signoff}
              saving={savingSignoff}
              isReadOnly={isReadOnly}
              currencySymbol={currencySymbol}
              onSave={(tag, note) =>
                onSaveSignoff?.({
                  checkDomain: "pnl_line",
                  itemKey: "staff_costs",
                  pulseAmount: payrollStep.pulseAmount,
                  accountingAmount: payrollStep.accountingAmount,
                  reasonTag: tag,
                  noteText: note,
                })
              }
              onClear={() => onClearSignoff?.({ checkDomain: "pnl_line", itemKey: "staff_costs" })}
            />
          )}
        </div>
      )}

      {/* Footer nav */}
      <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
        <button
          type="button"
          onClick={onPrevStep}
          style={{ padding: "8px 14px", fontSize: "13px", fontWeight: 600, background: "#ffffff", color: "#334155", border: "1px solid #cbd5e1", borderRadius: "7px", cursor: "pointer" }}
        >
          ← Back: Direct costs
        </button>
        <button
          type="button"
          onClick={onNextStep}
          style={{ padding: "8px 16px", fontSize: "13px", fontWeight: 600, background: "#0047AB", color: "#ffffff", border: "none", borderRadius: "7px", cursor: "pointer" }}
        >
          Continue to Step 4: Overheads →
        </button>
      </div>
    </div>
  );
}
