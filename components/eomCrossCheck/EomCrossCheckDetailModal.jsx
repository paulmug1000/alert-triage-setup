import React, { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "../Spinner";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { useModalEscape } from "../../hooks/useModalEscape";

export const EOM_SIGNOFF_REASON_TAGS = [
  "FX / rounding",
  "Coded to director loan account",
  "Manual journal timing",
  "Opening balance adjustment",
  "Agreed accounting treatment",
  "Phasing / accrual confirmed",
  "Other",
];

export function fmtCrossCheckMoney(val, symbol = "£") {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  const n = Number(val);
  const abs = Math.abs(n).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${n < -0.004 ? "-" : ""}${symbol}${abs}`;
}

export function fmtCrossCheckSigned(val, symbol = "£") {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  const n = Number(val);
  const abs = Math.abs(n).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${n > 0.004 ? "+" : n < -0.004 ? "-" : ""}${symbol}${abs}`;
}

export function StepStatusBadge({ status, labelOverride = "" }) {
  const map = {
    aligned: { label: "Aligned", bg: "#ecfdf5", color: "#047857", border: "#a7f3d0" },
    signed_off: { label: "Signed off", bg: "#eff6ff", color: "#1d4ed8", border: "#bfdbfe" },
    explained_timing: { label: "Phasing verified", bg: "#f0f9ff", color: "#0369a1", border: "#bae6fd" },
    needs_attention: { label: "Needs review", bg: "#fef2f2", color: "#b91c1c", border: "#fecaca" },
    unexplained_variance: { label: "Needs review", bg: "#fef2f2", color: "#b91c1c", border: "#fecaca" },
    drifted_since_signoff: { label: "Drifted", bg: "#fff7ed", color: "#c2410c", border: "#fed7aa" },
    awaiting_invoice: { label: "Awaiting invoice", bg: "#fffbeb", color: "#b45309", border: "#fde68a" },
    missing: { label: "No P&L data", bg: "#f8fafc", color: "#64748b", border: "#e2e8f0" },
  };
  const cfg = map[status] || { label: status || "Pending", bg: "#f8fafc", color: "#475569", border: "#e2e8f0" };
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        padding: "2px 8px",
        borderRadius: "999px",
        fontSize: "11px",
        fontWeight: 600,
        background: cfg.bg,
        color: cfg.color,
        border: `1px solid ${cfg.border}`,
        whiteSpace: "nowrap",
      }}
    >
      {labelOverride || cfg.label}
    </span>
  );
}

export function QuickLinkChip({ label, title = "", tone = "blue", onClick, icon = "" }) {
  const palette =
    tone === "slate"
      ? { bg: "#f8fafc", border: "#cbd5e1", color: "#334155" }
      : tone === "amber"
        ? { bg: "#fffbeb", border: "#fde68a", color: "#92400e" }
        : tone === "emerald"
          ? { bg: "#ecfdf5", border: "#a7f3d0", color: "#047857" }
          : { bg: "#eff6ff", border: "#bfdbfe", color: "#1d4ed8" };
  return (
    <button
      type="button"
      onClick={onClick}
      title={title || label}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "4px",
        padding: "2px 7px",
        fontSize: "11.5px",
        fontWeight: 600,
        background: palette.bg,
        border: `1px solid ${palette.border}`,
        color: palette.color,
        borderRadius: "5px",
        cursor: "pointer",
        lineHeight: 1.35,
        textAlign: "left",
        maxWidth: "100%",
      }}
    >
      {icon ? <span style={{ fontSize: "10px", opacity: 0.8 }}>{icon}</span> : null}
      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{label}</span>
    </button>
  );
}

export function InlineSignoffForm({
  title = "Sign off variance",
  signoff = null,
  saving = false,
  isReadOnly = false,
  currencySymbol = "£",
  onSave,
  onClear,
}) {
  const [reasonTag, setReasonTag] = useState(signoff?.reason_tag || EOM_SIGNOFF_REASON_TAGS[0]);
  const [noteText, setNoteText] = useState(signoff?.note_text || "");
  const [open, setOpen] = useState(Boolean(signoff));

  useEffect(() => {
    setReasonTag(signoff?.reason_tag || EOM_SIGNOFF_REASON_TAGS[0]);
    setNoteText(signoff?.note_text || "");
    setOpen(Boolean(signoff));
  }, [signoff]);

  if (isReadOnly) {
    if (!signoff) return null;
    return (
      <div style={{ marginTop: "10px", padding: "8px 12px", borderRadius: "6px", background: "#eff6ff", border: "1px solid #bfdbfe", fontSize: "12px", color: "#1e40af" }}>
        Signed off: <strong>{signoff.reason_tag || "Confirmed"}</strong>
        {signoff.note_text ? ` — ${signoff.note_text}` : ""}
      </div>
    );
  }

  return (
    <div style={{ marginTop: "12px", borderTop: "1px solid #e2e8f0", paddingTop: "10px" }}>
      {signoff && (
        <div style={{ marginBottom: "8px", padding: "8px 10px", borderRadius: "6px", background: "#eff6ff", border: "1px solid #bfdbfe", fontSize: "12px", color: "#1e40af", display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <span>
            Signed off by {signoff.signed_off_by || "user"} at {fmtCrossCheckMoney(signoff.signed_off_variance, currencySymbol)} ({signoff.reason_tag || "No reason"}).
            {signoff.note_text ? ` ${signoff.note_text}` : ""}
          </span>
          {onClear && (
            <button
              type="button"
              disabled={saving}
              onClick={onClear}
              style={{
                padding: "3px 8px",
                fontSize: "11px",
                fontWeight: 600,
                background: "#ffffff",
                color: "#b91c1c",
                border: "1px solid #fecaca",
                borderRadius: "5px",
                cursor: "pointer",
              }}
            >
              Remove sign-off
            </button>
          )}
        </div>
      )}
      {!open ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          style={{
            padding: "5px 11px",
            fontSize: "12px",
            fontWeight: 600,
            background: "#ffffff",
            color: "#1e293b",
            border: "1px solid #cbd5e1",
            borderRadius: "6px",
            cursor: "pointer",
          }}
        >
          {title}
        </button>
      ) : (
        <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px 12px", display: "grid", gap: "8px" }}>
          <div style={{ display: "grid", gridTemplateColumns: "minmax(180px, 240px) 1fr", gap: "8px" }}>
            <select
              value={reasonTag}
              onChange={(e) => setReasonTag(e.target.value)}
              style={{ padding: "5px 8px", fontSize: "12px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff" }}
            >
              {EOM_SIGNOFF_REASON_TAGS.map((tag) => (
                <option key={tag} value={tag}>{tag}</option>
              ))}
            </select>
            <input
              type="text"
              value={noteText}
              onChange={(e) => setNoteText(e.target.value)}
              placeholder="Optional explanation for audit trail..."
              style={{ padding: "5px 8px", fontSize: "12px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff" }}
            />
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: "6px" }}>
            {!signoff && (
              <button
                type="button"
                onClick={() => setOpen(false)}
                style={{ padding: "4px 10px", fontSize: "12px", background: "#ffffff", border: "1px solid #cbd5e1", borderRadius: "5px", cursor: "pointer", color: "#475569" }}
              >
                Cancel
              </button>
            )}
            <button
              type="button"
              disabled={saving}
              onClick={() => onSave?.(reasonTag, noteText)}
              style={{
                padding: "4px 12px",
                fontSize: "12px",
                fontWeight: 600,
                background: "#0047AB",
                color: "#ffffff",
                border: "none",
                borderRadius: "5px",
                cursor: saving ? "wait" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
              }}
            >
              {saving && <Spinner size={11} color="#ffffff" />}
              <span>{signoff ? "Update sign-off" : "Save sign-off"}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * In-place pop-up modal for inspecting Overhead categories (with adjacent months
 * and matching supplier bills), Payroll employee breakdowns, and Unmapped accounts.
 */
export default function EomCrossCheckDetailModal({
  detail = null,
  currencySymbol = "£",
  targetMonthLabel = "",
  onClose,
  onOpenExpense,
  onOpenSetup,
}) {
  const mobileViewport = useMobileVisualViewport(Boolean(detail));
  const bodyRef = useRef(null);

  useModalEscape(Boolean(detail), () => onClose?.());

  if (!detail) return null;

  const content = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={detail.title || "Details"}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(15, 23, 42, 0.52)",
        zIndex: 10050,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
    >
      <div
        style={{
          background: "#ffffff",
          borderRadius: "12px",
          width: mobileViewport ? "100%" : "min(94vw, 760px)",
          maxWidth: mobileViewport ? "100%" : "760px",
          maxHeight: mobileViewport ? "100%" : "min(88dvh, 100%)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 20px 50px rgba(15, 23, 42, 0.25)",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", padding: "16px 20px", borderBottom: "1px solid #e2e8f0", flexShrink: 0 }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
              {detail.title}
            </h3>
            {detail.subtitle && (
              <div style={{ marginTop: "3px", fontSize: "12px", color: "#64748b" }}>{detail.subtitle}</div>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            style={{ background: "none", border: "none", fontSize: "22px", lineHeight: 1, cursor: "pointer", color: "#94a3b8" }}
          >
            ×
          </button>
        </div>

        <div ref={bodyRef} onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current || e.currentTarget)} style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "16px 20px", overscrollBehavior: "contain", WebkitOverflowScrolling: "touch" }}>
          {detail.kind === "overhead_category" && detail.category && (() => {
            const cat = detail.category;
            return (
              <div style={{ display: "grid", gap: "14px", fontSize: "12.5px" }}>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: "10px" }}>
                  <div style={{ padding: "10px 12px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#f8fafc" }}>
                    <div style={{ fontSize: "11px", color: "#64748b" }}>Pulse ({targetMonthLabel})</div>
                    <div style={{ fontSize: "16px", fontWeight: 700, color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(cat.pulseAmount, currencySymbol)}</div>
                  </div>
                  <div style={{ padding: "10px 12px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#f8fafc" }}>
                    <div style={{ fontSize: "11px", color: "#64748b" }}>Accounting P&amp;L</div>
                    <div style={{ fontSize: "16px", fontWeight: 700, color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(cat.accountingPlAmount, currencySymbol)}</div>
                  </div>
                  {(Math.abs(cat.reconAdjustmentAmount || 0) > 0.005 || Math.abs(cat.yeJournalAdjustmentAmount || 0) > 0.005) && (
                    <div style={{ padding: "10px 12px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#f8fafc" }}>
                      <div style={{ fontSize: "11px", color: "#64748b" }}>Recon / journal adj.</div>
                      <div style={{ fontSize: "16px", fontWeight: 700, color: "#334155", fontVariantNumeric: "tabular-nums" }}>
                        {fmtCrossCheckSigned((cat.reconAdjustmentAmount || 0) + (cat.yeJournalAdjustmentAmount || 0), currencySymbol)}
                      </div>
                    </div>
                  )}
                  <div style={{ padding: "10px 12px", borderRadius: "8px", border: `1px solid ${cat.isAligned ? "#a7f3d0" : "#fecaca"}`, background: cat.isAligned ? "#ecfdf5" : "#fef2f2" }}>
                    <div style={{ fontSize: "11px", color: cat.isAligned ? "#047857" : "#991b1b" }}>Difference</div>
                    <div style={{ fontSize: "16px", fontWeight: 700, color: cat.isAligned ? "#047857" : "#b91c1c", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckSigned(cat.variance, currencySymbol)}</div>
                  </div>
                </div>

                {(cat.prevMonthPulse !== null || cat.nextMonthPulse !== null) && (
                  <div style={{ padding: "10px 12px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#ffffff" }}>
                    <div style={{ fontSize: "12px", fontWeight: 700, color: "#0f172a", marginBottom: "6px" }}>
                      Pulse figures in surrounding months {cat.deliveryPct > 0 ? `(${100 - cat.deliveryPct}% overhead share)` : ""}
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "8px", textAlign: "center" }}>
                      <div>
                        <div style={{ fontSize: "11px", color: "#64748b" }}>{cat.prevMonthLabel}</div>
                        <div style={{ fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(cat.prevMonthPulse, currencySymbol)}</div>
                      </div>
                      <div style={{ background: "#eff6ff", borderRadius: "6px", padding: "3px 0" }}>
                        <div style={{ fontSize: "11px", color: "#1d4ed8", fontWeight: 600 }}>{targetMonthLabel}</div>
                        <div style={{ fontWeight: 700, color: "#1d4ed8", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(cat.targetMonthPulse, currencySymbol)}</div>
                      </div>
                      <div>
                        <div style={{ fontSize: "11px", color: "#64748b" }}>{cat.nextMonthLabel}</div>
                        <div style={{ fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(cat.nextMonthPulse, currencySymbol)}</div>
                      </div>
                    </div>
                  </div>
                )}

                <div>
                  <div style={{ fontSize: "12px", fontWeight: 700, color: "#0f172a", marginBottom: "6px" }}>
                    Accounting bills dated in {targetMonthLabel}
                  </div>
                  {(cat.matchingBills || []).length === 0 ? (
                    <div style={{ fontSize: "12px", color: "#64748b", fontStyle: "italic" }}>
                      No individual supplier bills matched this account name for {targetMonthLabel} (this balance may come from a manual journal or recurring bank entry).
                    </div>
                  ) : (
                    <div style={{ overflowX: "auto" }}>
                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                        <thead>
                          <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                            <th style={{ padding: "6px 8px", textAlign: "left" }}>Date</th>
                            <th style={{ padding: "6px 8px", textAlign: "left" }}>Supplier</th>
                            <th style={{ padding: "6px 8px", textAlign: "left" }}>Description</th>
                            <th style={{ padding: "6px 8px", textAlign: "right" }}>Amount</th>
                            <th style={{ padding: "6px 8px", textAlign: "right" }}>Details</th>
                          </tr>
                        </thead>
                        <tbody>
                          {cat.matchingBills.map((b, idx) => (
                            <tr key={b.id || b.expenseId || `bill-${idx}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                              <td style={{ padding: "6px 8px", color: "#64748b", whiteSpace: "nowrap" }}>{b.txnDate || "—"}</td>
                              <td style={{ padding: "6px 8px", fontWeight: 600, color: "#0f172a" }}>{b.supplierName}</td>
                              <td style={{ padding: "6px 8px", color: "#475569" }}>{b.description || b.reference || "—"}</td>
                              <td style={{ padding: "6px 8px", textAlign: "right", fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
                                {fmtCrossCheckMoney(b.amountHome, currencySymbol)}
                              </td>
                              <td style={{ padding: "6px 8px", textAlign: "right" }}>
                                <QuickLinkChip label="View bill" onClick={() => onOpenExpense?.(b)} />
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>
            );
          })()}

          {detail.kind === "payroll_employees" && (
            <div style={{ display: "grid", gap: "12px", fontSize: "12px" }}>
              {(detail.employees || []).length === 0 ? (
                <div style={{ color: "#64748b", fontStyle: "italic" }}>
                  No individual employee payroll records found for {targetMonthLabel}.
                </div>
              ) : (
                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse" }}>
                    <thead>
                      <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                        <th style={{ padding: "7px 8px", textAlign: "left" }}>Employee</th>
                        <th style={{ padding: "7px 8px", textAlign: "right" }}>Delivery</th>
                        <th style={{ padding: "7px 8px", textAlign: "right" }}>Gross salary</th>
                        <th style={{ padding: "7px 8px", textAlign: "right" }}>Employer NI</th>
                        <th style={{ padding: "7px 8px", textAlign: "right" }}>Employer pension</th>
                        <th style={{ padding: "7px 8px", textAlign: "right" }}>Total cost</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.employees.map((emp) => (
                        <tr key={emp.employeeUuid || emp.employeeName} style={{ borderBottom: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "7px 8px", fontWeight: 600, color: "#0f172a" }}>{emp.employeeName}</td>
                          <td style={{ padding: "7px 8px", textAlign: "right", color: "#64748b" }}>{emp.deliveryPct}%</td>
                          <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(emp.grossSalary, currencySymbol)}</td>
                          <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(emp.erNic, currencySymbol)}</td>
                          <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(emp.erPension, currencySymbol)}</td>
                          <td style={{ padding: "7px 8px", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(emp.totalCost, currencySymbol)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div style={{ fontSize: "11.5px", color: "#64748b" }}>
                Note: Employer NI shown per employee is gross before any company-wide Employment Allowance claim.
              </div>
            </div>
          )}

          {detail.kind === "unmapped_accounts" && (
            <div style={{ display: "grid", gap: "10px", fontSize: "12.5px" }}>
              <p style={{ margin: 0, color: "#334155", lineHeight: 1.45 }}>
                These nominal accounts have activity in {targetMonthLabel} but are not mapped to a Pulse category yet. Unmapped Cost of sales accounts default into Overheads, which can cause matching opposite differences between Direct costs and Overheads.
              </p>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                <thead>
                  <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                    <th style={{ padding: "6px 8px", textAlign: "left" }}>Account name</th>
                    <th style={{ padding: "6px 8px", textAlign: "left" }}>Section</th>
                    <th style={{ padding: "6px 8px", textAlign: "right" }}>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {(detail.accounts || []).map((acc, idx) => (
                    <tr key={`${acc.section}-${acc.accountName}-${idx}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                      <td style={{ padding: "6px 8px", fontWeight: 600 }}>{acc.accountName}</td>
                      <td style={{ padding: "6px 8px", color: "#64748b" }}>{acc.section}</td>
                      <td style={{ padding: "6px 8px", textAlign: "right", fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>{fmtCrossCheckMoney(acc.amount, currencySymbol)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {onOpenSetup && (
                <div>
                  <button
                    type="button"
                    onClick={() => {
                      onClose?.();
                      onOpenSetup();
                    }}
                    style={{ padding: "6px 12px", fontSize: "12px", fontWeight: 600, background: "#0047AB", color: "#ffffff", border: "none", borderRadius: "6px", cursor: "pointer" }}
                  >
                    Open Setup to map accounts
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        <div style={{ padding: "12px 20px", borderTop: "1px solid #e2e8f0", display: "flex", justifyContent: "flex-end", flexShrink: 0 }}>
          <button
            type="button"
            onClick={onClose}
            style={{ padding: "7px 16px", fontSize: "12.5px", fontWeight: 600, background: "#f1f5f9", color: "#334155", border: "1px solid #cbd5e1", borderRadius: "6px", cursor: "pointer" }}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(content, document.body);
  }
  return content;
}
