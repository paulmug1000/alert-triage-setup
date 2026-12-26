import React, { useState } from "react";
import {
  fmtCrossCheckMoney,
  fmtCrossCheckSigned,
  StepStatusBadge,
  QuickLinkChip,
  InlineSignoffForm,
} from "./EomCrossCheckDetailModal";

export default function EomCrossCheckStep4Overheads({
  targetMonthLabel,
  accountingTool = "accounting",
  currencySymbol = "£",
  overheadsStep,
  savingSignoff,
  isReadOnly = false,
  onSaveSignoff,
  onClearSignoff,
  onOpenCategoryDetail,
  onOpenPushOutgoings,
  onPrevStep,
  onNextStep,
}) {
  const [showAligned, setShowAligned] = useState(false);

  const mismatched = overheadsStep?.mismatchedCategories || [];
  const aligned = overheadsStep?.alignedCategories || [];
  const isAligned = overheadsStep?.status === "aligned" || overheadsStep?.status === "signed_off";
  const isMissing = overheadsStep?.status === "missing";

  const renderCategoryTable = (rows) => (
    <div style={{ overflowX: "auto" }}>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12.5px" }}>
        <thead>
          <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
            <th style={{ padding: "7px 10px", textAlign: "left" }}>Category</th>
            <th style={{ padding: "7px 10px", textAlign: "right" }}>Pulse</th>
            <th style={{ padding: "7px 10px", textAlign: "right" }}>{accountingTool} P&amp;L</th>
            <th style={{ padding: "7px 10px", textAlign: "right" }}>Recon / journal</th>
            <th style={{ padding: "7px 10px", textAlign: "right" }}>Difference</th>
            <th style={{ padding: "7px 10px", textAlign: "right" }}>Inspect</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((cat) => {
            const adj = (cat.reconAdjustmentAmount || 0) + (cat.yeJournalAdjustmentAmount || 0);
            return (
              <tr key={cat.categoryKey || cat.category} style={{ borderBottom: "1px solid #f1f5f9" }}>
                <td style={{ padding: "7px 10px" }}>
                  <div style={{ fontWeight: 600, color: "#0f172a" }}>{cat.category}</div>
                  {cat.deliveryPct > 0 && (
                    <div style={{ fontSize: "11px", color: "#64748b" }}>{100 - cat.deliveryPct}% overhead share</div>
                  )}
                </td>
                <td style={{ padding: "7px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(cat.pulseAmount, currencySymbol)}</td>
                <td style={{ padding: "7px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(cat.accountingPlAmount, currencySymbol)}</td>
                <td style={{ padding: "7px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#64748b" }}>
                  {Math.abs(adj) > 0.005 ? fmtCrossCheckSigned(adj, currencySymbol) : "—"}
                </td>
                <td style={{ padding: "7px 10px", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums", color: cat.isAligned ? "#047857" : "#b91c1c" }}>
                  {fmtCrossCheckSigned(cat.variance, currencySymbol)}
                </td>
                <td style={{ padding: "7px 10px", textAlign: "right" }}>
                  <QuickLinkChip label="Details & bills" onClick={() => onOpenCategoryDetail?.(cat)} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  return (
    <div style={{ display: "grid", gap: "16px" }}>
      {/* Verdict card */}
      <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "16px 18px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px" }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                4. Overheads &amp; expenses
              </h2>
              <StepStatusBadge status={overheadsStep?.status} />
            </div>
            <p style={{ margin: "4px 0 0", fontSize: "12.5px", color: "#475569", lineHeight: 1.45 }}>
              {isMissing
                ? `No P&L data is synced yet for ${targetMonthLabel}.`
                : isAligned && mismatched.length === 0
                  ? `All Pulse overhead categories match ${accountingTool} (plus Cashflow recon P&L adjustments) within ${currencySymbol}1.00. Scheduled depreciation is bridged separately in Step 5.`
                  : `Showing only categories with a difference greater than ${currencySymbol}1.00. Click any category to inspect surrounding months and supplier bills, or run Push outgoings to pull updated actuals from ${accountingTool}.`}
            </p>
          </div>
          {onOpenPushOutgoings && (
            <button
              type="button"
              onClick={onOpenPushOutgoings}
              style={{ padding: "5px 11px", fontSize: "12px", fontWeight: 600, background: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe", borderRadius: "6px", cursor: "pointer" }}
            >
              Open Push outgoings
            </button>
          )}
        </div>

        <div style={{ marginTop: "12px", display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: "8px" }}>
          <div style={{ padding: "9px 12px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
            <div style={{ fontSize: "11px", color: "#64748b" }}>Pulse overheads</div>
            <div style={{ fontSize: "15px", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(overheadsStep?.pulseAmount, currencySymbol)}</div>
          </div>
          <div style={{ padding: "9px 12px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
            <div style={{ fontSize: "11px", color: "#64748b" }}>{accountingTool} + recon adj.</div>
            <div style={{ fontSize: "15px", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(overheadsStep?.accountingAmount, currencySymbol)}</div>
          </div>
          <div style={{ padding: "9px 12px", borderRadius: "6px", background: isAligned ? "#ecfdf5" : "#fef2f2", border: `1px solid ${isAligned ? "#a7f3d0" : "#fecaca"}` }}>
            <div style={{ fontSize: "11px", color: isAligned ? "#047857" : "#991b1b" }}>Difference</div>
            <div style={{ fontSize: "15px", fontWeight: 700, color: isAligned ? "#047857" : "#b91c1c", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckSigned(overheadsStep?.variance, currencySymbol)}</div>
          </div>
        </div>
      </div>

      {/* Category breakdown */}
      {!isMissing && (
        <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "16px 18px", display: "grid", gap: "12px" }}>
          {mismatched.length > 0 ? (
            <div>
              <h3 style={{ margin: "0 0 8px", fontSize: "14px", fontWeight: 700, color: "#991b1b" }}>
                Categories needing attention ({mismatched.length})
              </h3>
              {renderCategoryTable(mismatched)}
            </div>
          ) : (
            <div style={{ padding: "12px 14px", borderRadius: "8px", background: "#ecfdf5", border: "1px solid #a7f3d0", color: "#047857", fontSize: "13px", fontWeight: 600 }}>
              Every overhead category matches {accountingTool} within {currencySymbol}1.00.
            </div>
          )}

          {aligned.length > 0 && (
            <div style={{ borderTop: "1px solid #e2e8f0", paddingTop: "10px" }}>
              <button
                type="button"
                onClick={() => setShowAligned((v) => !v)}
                style={{ padding: "5px 10px", fontSize: "12px", fontWeight: 600, background: "#f8fafc", color: "#334155", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer" }}
              >
                {showAligned ? `Hide aligned categories (${aligned.length})` : `Show all aligned categories (${aligned.length})`}
              </button>
              {showAligned && <div style={{ marginTop: "10px" }}>{renderCategoryTable(aligned)}</div>}
            </div>
          )}

          {Math.abs(overheadsStep?.variance || 0) > 1 && (
            <InlineSignoffForm
              title="Sign off overheads variance"
              signoff={overheadsStep?.signoff}
              saving={savingSignoff}
              isReadOnly={isReadOnly}
              currencySymbol={currencySymbol}
              onSave={(tag, note) =>
                onSaveSignoff?.({
                  checkDomain: "pnl_line",
                  itemKey: "overheads_expenses",
                  pulseAmount: overheadsStep.pulseAmount,
                  accountingAmount: overheadsStep.accountingAmount,
                  reasonTag: tag,
                  noteText: note,
                })
              }
              onClear={() => onClearSignoff?.({ checkDomain: "pnl_line", itemKey: "overheads_expenses" })}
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
          ← Back: Payroll
        </button>
        <button
          type="button"
          onClick={onNextStep}
          style={{ padding: "8px 16px", fontSize: "13px", fontWeight: 600, background: "#0047AB", color: "#ffffff", border: "none", borderRadius: "7px", cursor: "pointer" }}
        >
          Continue to Step 5: Operating profit →
        </button>
      </div>
    </div>
  );
}
