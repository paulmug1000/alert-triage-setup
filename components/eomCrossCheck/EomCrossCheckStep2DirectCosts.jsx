import React, { useState } from "react";
import {
  fmtCrossCheckMoney,
  fmtCrossCheckSigned,
  StepStatusBadge,
  QuickLinkChip,
  InlineSignoffForm,
} from "./EomCrossCheckDetailModal";
import { formatClientNameDisplay } from "../../utils/noClientNameHelpers";

export default function EomCrossCheckStep2DirectCosts({
  selectedClient,
  targetMonthLabel,
  accountingTool = "accounting",
  currencySymbol = "£",
  directCostsStep,
  savingSignoff,
  isReadOnly = false,
  onSaveSignoff,
  onClearSignoff,
  onOpenExpense,
  onOpenContractorCell,
  onOpenJob,
  onOpenSetup,
  onOpenPushOutgoings,
  onPrevStep,
  onNextStep,
}) {
  const [showPhasing, setShowPhasing] = useState(false);

  const discrepancies = directCostsStep?.discrepancies || {};
  const explainedPhasing = directCostsStep?.explainedPhasing || {};
  const unmappedCos = discrepancies.unmappedCosAccounts || [];
  const unassignedBills = discrepancies.unassignedAccountingBills || [];
  const unbackedPlaceholders = discrepancies.unbackedPulsePlaceholders || [];
  const unexplainedCosPlVariance = Number(discrepancies.unexplainedCosPlVariance || 0);

  const phasedOut = explainedPhasing.billsDatedThisMonthPhasedElsewhere || [];
  const phasedIn = explainedPhasing.billsDatedOtherMonthsRecognisedHere || [];
  const ignoredBills = explainedPhasing.ignoredBills || [];
  const totalPhasedCount = phasedOut.length + phasedIn.length + ignoredBills.length;
  const hasOpenDiscrepancies =
    unmappedCos.length > 0 ||
    unassignedBills.length > 0 ||
    unbackedPlaceholders.length > 0 ||
    Math.abs(unexplainedCosPlVariance) > 1;

  return (
    <div style={{ display: "grid", gap: "16px" }}>
      {/* Verdict card */}
      <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "16px 18px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px" }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <h2 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>
                2. Direct costs &amp; contractors
              </h2>
              <StepStatusBadge status={directCostsStep?.status} />
            </div>
            <p style={{ margin: "4px 0 0", fontSize: "12.5px", color: "#475569", lineHeight: 1.45 }}>
              Accounting records supplier and contractor bills by bill date, while Pulse places them in the delivery month. Only verified real bills allocated across months count as phasing — unassigned bills and unbacked forecast placeholders are kept open below for review.
            </p>
          </div>
          {onOpenPushOutgoings && (
            <button
              type="button"
              onClick={onOpenPushOutgoings}
              style={{ padding: "5px 11px", fontSize: "12px", fontWeight: 600, background: "#f8fafc", color: "#334155", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer" }}
            >
              Open Push outgoings
            </button>
          )}
        </div>

        <div style={{ marginTop: "12px", display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: "8px" }}>
          <div style={{ padding: "9px 12px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
            <div style={{ fontSize: "11px", color: "#64748b" }}>Pulse direct costs</div>
            <div style={{ fontSize: "15px", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(directCostsStep?.pulseAmount, currencySymbol)}</div>
          </div>
          <div style={{ padding: "9px 12px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
            <div style={{ fontSize: "11px", color: "#64748b" }}>{accountingTool} cost of sales</div>
            <div style={{ fontSize: "15px", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(directCostsStep?.accountingAmount, currencySymbol)}</div>
          </div>
          <div style={{ padding: "9px 12px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
            <div style={{ fontSize: "11px", color: "#64748b" }}>Net difference</div>
            <div style={{ fontSize: "15px", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckSigned(directCostsStep?.variance, currencySymbol)}</div>
          </div>
        </div>
      </div>

      {/* Discrepancies to review */}
      <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "16px 18px", display: "grid", gap: "14px" }}>
        {!hasOpenDiscrepancies ? (
          <div style={{ padding: "12px 14px", borderRadius: "8px", background: "#ecfdf5", border: "1px solid #a7f3d0", color: "#047857", fontSize: "13px", fontWeight: 600 }}>
            No unassigned direct cost bills, unmapped cost accounts, or unbacked placeholders for {targetMonthLabel}.
          </div>
        ) : (
          <>
            {unmappedCos.length > 0 && (
              <div style={{ padding: "10px 12px", borderRadius: "8px", background: "#fffbeb", border: "1px solid #fde68a", fontSize: "12.5px", color: "#92400e" }}>
                <div style={{ fontWeight: 700, marginBottom: "4px" }}>
                  Unmapped cost of sales accounts ({unmappedCos.length})
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginBottom: "8px" }}>
                  {unmappedCos.map((u, idx) => (
                    <span key={`${u.accountName}-${idx}`} style={{ padding: "2px 8px", borderRadius: "5px", background: "#ffffff", border: "1px solid #fcd34d", fontSize: "11.5px", fontWeight: 600 }}>
                      {u.accountName} ({fmtCrossCheckMoney(u.amount, currencySymbol)})
                    </span>
                  ))}
                </div>
                {onOpenSetup && (
                  <button
                    type="button"
                    onClick={onOpenSetup}
                    style={{ padding: "4px 10px", fontSize: "11.5px", fontWeight: 600, background: "#ffffff", color: "#92400e", border: "1px solid #f59e0b", borderRadius: "5px", cursor: "pointer" }}
                  >
                    Map accounts in Setup
                  </button>
                )}
              </div>
            )}

            {unassignedBills.length > 0 && (
              <div>
                <h3 style={{ margin: "0 0 4px", fontSize: "13.5px", fontWeight: 700, color: "#991b1b" }}>
                  Unassigned {accountingTool} bills dated {targetMonthLabel} ({unassignedBills.length})
                </h3>
                <p style={{ margin: "0 0 8px", fontSize: "12px", color: "#475569" }}>
                  These bills are not linked to any Contractor entry or Confirmed job in Pulse yet. Assign them in Alerts, Contractors, or Jobs — or ignore them if non-applicable.
                </p>
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                    <thead>
                      <tr style={{ background: "#fef2f2", borderBottom: "1px solid #fecaca" }}>
                        <th style={{ padding: "6px 8px", textAlign: "left" }}>Date</th>
                        <th style={{ padding: "6px 8px", textAlign: "left" }}>Supplier</th>
                        <th style={{ padding: "6px 8px", textAlign: "left" }}>Account</th>
                        <th style={{ padding: "6px 8px", textAlign: "right" }}>Amount</th>
                        <th style={{ padding: "6px 8px", textAlign: "right" }}>Inspect</th>
                      </tr>
                    </thead>
                    <tbody>
                      {unassignedBills.map((b, idx) => (
                        <tr key={b.id || b.expenseId || `unassigned-${idx}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "6px 8px", whiteSpace: "nowrap", color: "#64748b" }}>{b.txnDate || "—"}</td>
                          <td style={{ padding: "6px 8px", fontWeight: 600 }}>{b.supplierName}</td>
                          <td style={{ padding: "6px 8px", color: "#475569" }}>{b.accountName || "—"}</td>
                          <td style={{ padding: "6px 8px", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(b.amountHome, currencySymbol)}</td>
                          <td style={{ padding: "6px 8px", textAlign: "right" }}>
                            <QuickLinkChip label="View bill" onClick={() => onOpenExpense?.(b)} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {Math.abs(unexplainedCosPlVariance) > 1 && (
              <div style={{ padding: "10px 12px", borderRadius: "8px", background: "#fef2f2", border: "1px solid #fecaca", fontSize: "12.5px", color: "#991b1b" }}>
                <div style={{ fontWeight: 700, marginBottom: "4px" }}>
                  Unexplained {accountingTool} cost of sales P&amp;L difference ({fmtCrossCheckSigned(unexplainedCosPlVariance, currencySymbol)})
                </div>
                <div style={{ color: "#475569", marginBottom: onOpenPushOutgoings ? "8px" : 0 }}>
                  {accountingTool} cost of sales differs from synced bills and Pulse direct costs without matching phased bills (for example an un-pushed recurring direct cost category or a manual cost of sales journal). Run push outgoings to update actuals, or sign off the difference below.
                </div>
                {onOpenPushOutgoings && (
                  <button
                    type="button"
                    onClick={onOpenPushOutgoings}
                    style={{ padding: "4px 10px", fontSize: "11.5px", fontWeight: 600, background: "#ffffff", color: "#991b1b", border: "1px solid #fca5a5", borderRadius: "5px", cursor: "pointer" }}
                  >
                    Open push outgoings
                  </button>
                )}
              </div>
            )}

            {unbackedPlaceholders.length > 0 && (
              <div>
                <h3 style={{ margin: "0 0 4px", fontSize: "13.5px", fontWeight: 700, color: "#991b1b" }}>
                  Pulse forecast / placeholder costs with no {accountingTool} bill ({unbackedPlaceholders.length})
                </h3>
                <p style={{ margin: "0 0 8px", fontSize: "12px", color: "#475569" }}>
                  These entries sit in Pulse for {targetMonthLabel} without a linked real supplier bill. Confirm whether the bill is still expected (accrual) or remove/move the placeholder.
                </p>
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                    <thead>
                      <tr style={{ background: "#fffbeb", borderBottom: "1px solid #fde68a" }}>
                        <th style={{ padding: "6px 8px", textAlign: "left" }}>Contractor / job</th>
                        <th style={{ padding: "6px 8px", textAlign: "left" }}>Description</th>
                        <th style={{ padding: "6px 8px", textAlign: "right" }}>Amount</th>
                        <th style={{ padding: "6px 8px", textAlign: "right" }}>Inspect</th>
                      </tr>
                    </thead>
                    <tbody>
                      {unbackedPlaceholders.map((ph) => (
                        <tr key={ph.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "6px 8px", fontWeight: 600 }}>
                            {ph.kind === "contractor" ? ph.contractorName : `${formatClientNameDisplay(ph.job?.customerName)} — ${ph.job?.jobName || ""}`}
                          </td>
                          <td style={{ padding: "6px 8px", color: "#475569" }}>{ph.description}</td>
                          <td style={{ padding: "6px 8px", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(ph.amount, currencySymbol)}</td>
                          <td style={{ padding: "6px 8px", textAlign: "right" }}>
                            {ph.kind === "contractor" ? (
                              <QuickLinkChip
                                label="Open contractor"
                                tone="slate"
                                onClick={() =>
                                  onOpenContractorCell?.({
                                    clientName: selectedClient,
                                    outgoingItemUuid: ph.outgoingItemUuid,
                                    contractor: ph.contractorName,
                                    month: ph.periodYm || ph.monthLabel,
                                    appId: ph.appId,
                                    description: ph.description,
                                    amount: String(ph.amount),
                                    recDate: ph.recDate,
                                  })
                                }
                              />
                            ) : (
                              <QuickLinkChip
                                label="Open job"
                                tone="slate"
                                onClick={() =>
                                  onOpenJob?.({
                                    ...ph.job,
                                    clientName: selectedClient,
                                    endClientName: ph.job?.customerName,
                                  })
                                }
                              />
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </>
        )}

        <InlineSignoffForm
          title="Sign off direct costs variance"
          signoff={directCostsStep?.subcontractorsCell?.signoff || directCostsStep?.directCostsCell?.signoff}
          saving={savingSignoff}
          isReadOnly={isReadOnly}
          currencySymbol={currencySymbol}
          onSave={(tag, note) =>
            onSaveSignoff?.({
              checkDomain: "pnl_line",
              itemKey: "subcontractors_phasing",
              pulseAmount: directCostsStep?.subcontractorsCell?.pulseAmount ?? directCostsStep?.pulseAmount ?? 0,
              accountingAmount: directCostsStep?.subcontractorsCell?.accountingAmount ?? directCostsStep?.accountingAmount ?? 0,
              reasonTag: tag,
              noteText: note,
            })
          }
          onClear={() => onClearSignoff?.({ checkDomain: "pnl_line", itemKey: "subcontractors_phasing" })}
        />
      </div>

      {/* Explained by cost phasing & ignored bills (collapsed by default) */}
      {totalPhasedCount > 0 && (
        <div style={{ background: "#ffffff", border: "1px solid #bae6fd", borderRadius: "10px", overflow: "hidden" }}>
          <button
            type="button"
            onClick={() => setShowPhasing((v) => !v)}
            style={{ width: "100%", textAlign: "left", padding: "12px 18px", background: "#f0f9ff", border: "none", fontSize: "13px", fontWeight: 700, color: "#0369a1", cursor: "pointer", display: "flex", justifyContent: "space-between", alignItems: "center" }}
          >
            <span>
              Explained by cost phasing &amp; ignored bills ({totalPhasedCount}) — {phasedOut.length} phased out · {phasedIn.length} phased in · {ignoredBills.length} ignored
            </span>
            <span>{showPhasing ? "Hide" : "Show"}</span>
          </button>
          {showPhasing && (
            <div style={{ padding: "14px 18px", display: "grid", gap: "12px", fontSize: "12px" }}>
              {[
                { title: `Dated ${targetMonthLabel}, assigned to another delivery month`, list: phasedOut },
                { title: `Dated another month, recognised in ${targetMonthLabel}`, list: phasedIn },
              ].map((grp) => grp.list.length > 0 && (
                <div key={grp.title}>
                  <div style={{ fontWeight: 700, color: "#0f172a", marginBottom: "6px" }}>{grp.title}</div>
                  <div style={{ display: "grid", gap: "6px" }}>
                    {grp.list.map((it, idx) => (
                      <div key={`${it.id || it.expenseId}-${idx}`} style={{ padding: "8px 10px", borderRadius: "6px", border: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "space-between", gap: "10px", flexWrap: "wrap", alignItems: "center" }}>
                        <span style={{ color: "#334155", flex: "1 1 300px" }}>{it.explanation}</span>
                        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                          <QuickLinkChip label="View bill" onClick={() => onOpenExpense?.(it)} />
                          {it.phaseKind === "contractor" && (
                            <QuickLinkChip
                              label={it.contractorName || "Contractor"}
                              tone="slate"
                              onClick={() =>
                                onOpenContractorCell?.({
                                  clientName: selectedClient,
                                  outgoingItemUuid: it.outgoingItemUuid,
                                  contractor: it.contractorName,
                                  month: it.targetDeliveryYm || it.monthLabel,
                                  appId: it.externalId,
                                })
                              }
                            />
                          )}
                          {it.phaseKind === "job" && it.job?.jobUuid && (
                            <QuickLinkChip
                              label={it.job.jobName || "Job"}
                              tone="slate"
                              onClick={() => onOpenJob?.({ ...it.job, clientName: selectedClient, endClientName: it.job.customerName })}
                            />
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}

              {ignoredBills.length > 0 && (
                <div>
                  <div style={{ fontWeight: 700, color: "#334155", marginBottom: "6px" }}>Permanently ignored bills dated {targetMonthLabel}</div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                    {ignoredBills.map((ib, idx) => (
                      <QuickLinkChip
                        key={ib.id || `ign-${idx}`}
                        tone="slate"
                        label={`${ib.supplierName} (${fmtCrossCheckMoney(ib.amountHome, currencySymbol)})${ib.ignoreReason ? ` — ${ib.ignoreReason}` : ""}`}
                        onClick={() => onOpenExpense?.(ib)}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>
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
          ← Back: Revenue
        </button>
        <button
          type="button"
          onClick={onNextStep}
          style={{ padding: "8px 16px", fontSize: "13px", fontWeight: 600, background: "#0047AB", color: "#ffffff", border: "none", borderRadius: "7px", cursor: "pointer" }}
        >
          Continue to Step 3: Payroll →
        </button>
      </div>
    </div>
  );
}
