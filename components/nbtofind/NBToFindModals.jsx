import React, { useState, useEffect } from "react";
import Spinner from "../Spinner";
import FormulaOverrideConfirmModal from "../FormulaOverrideConfirmModal";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";

/**
 * Modal for applying a fixed monthly or split-annual amount across a financial year
 * on the New business to find waterfall table.
 */
export function NBSetForYearModal({
  isOpen,
  fyLabel = "",
  rowLabel = "",
  mode = "monthly",
  amount = "",
  scope = "all",
  plan = null,
  currencySymbol = "£",
  saving = false,
  onChangeMode,
  onChangeAmount,
  onChangeScope,
  onApply,
  onClose,
}) {
  useModalEscape(Boolean(isOpen), () => {
    if (!saving) onClose?.();
  }, { priority: MODAL_ESCAPE_PRIORITY.MODAL, isSaving: Boolean(saving) });

  if (!isOpen) return null;

  const safePlan = plan || {
    valid: false,
    error: "",
    activeCount: 12,
    targetCount: 12,
    totalMonthsCount: 12,
    displayValue: "",
    appliedTotalFormatted: "",
    isRoundedDiff: false,
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Set ${rowLabel.toLowerCase()} for ${fyLabel}`}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.55)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 9999,
        padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
        fontFamily: "var(--font-pulse-sans)",
      }}
      onClick={() => !saving && onClose?.()}
    >
      <div
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.2)",
          width: "100%",
          maxWidth: "480px",
          overflow: "hidden",
          border: "1px solid #cbd5e1",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            padding: "16px 20px",
            background: "#0047AB",
            color: "#ffffff",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700 }}>
            Set {rowLabel.toLowerCase()} for {fyLabel}
          </h3>
          <button
            type="button"
            onClick={() => onClose?.()}
            disabled={saving}
            aria-label="Close modal"
            style={{
              background: "none",
              border: "none",
              color: "#ffffff",
              fontSize: "var(--pma-text-xl, 18px)",
              cursor: saving ? "not-allowed" : "pointer",
            }}
          >
            ✕
          </button>
        </div>

        <div style={{ padding: "20px" }}>
          <p style={{ margin: "0 0 14px 0", fontSize: "var(--pma-text-base, 13px)", color: "#475569" }}>
            Apply a single amount across months in <strong>{fyLabel}</strong>.
          </p>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: "6px",
              background: "#f1f5f9",
              padding: "4px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              marginBottom: "16px",
            }}
          >
            {[
              { id: "monthly", label: "Monthly amount" },
              { id: "annual", label: "Annual total (split evenly)" },
            ].map((opt) => {
              const active = mode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={saving}
                  onClick={() => onChangeMode?.(opt.id)}
                  style={{
                    padding: "7px 10px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 700,
                    borderRadius: "4px",
                    border: "none",
                    cursor: saving ? "not-allowed" : "pointer",
                    background: active ? "#ffffff" : "transparent",
                    color: active ? "#0047AB" : "#475569",
                    boxShadow: active ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          <label
            style={{
              display: "block",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: 600,
              color: "#1e293b",
              marginBottom: "6px",
            }}
          >
            {mode === "monthly" ? `Monthly amount (${currencySymbol})` : `Annual total (${currencySymbol})`}
          </label>
          <input
            type="text"
            autoFocus
            placeholder={mode === "monthly" ? "e.g. 10,000" : "e.g. 120,000"}
            value={amount}
            onChange={(e) => onChangeAmount?.(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && safePlan.valid && !saving) {
                e.preventDefault();
                onApply?.();
              }
            }}
            style={{
              width: "100%",
              padding: "10px 12px",
              fontSize: "var(--pma-text-input, 13px)",
              fontWeight: 600,
              border: "1px solid #cbd5e1",
              borderRadius: "6px",
              outline: "none",
              boxSizing: "border-box",
              marginBottom: "14px",
            }}
          />

          <div style={{ marginBottom: "14px" }}>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", marginBottom: "6px" }}>
              Apply to
            </div>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: "6px",
                background: "#f1f5f9",
                padding: "4px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
              }}
            >
              {[
                { id: "all", label: `All ${safePlan.totalMonthsCount || 12} months` },
                {
                  id: "active_only",
                  label: `Active months only (${safePlan.activeCount} of ${safePlan.totalMonthsCount || 12})`,
                },
              ].map((opt) => {
                const active = scope === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={saving}
                    onClick={() => onChangeScope?.(opt.id)}
                    style={{
                      padding: "6px 8px",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      borderRadius: "4px",
                      border: "none",
                      cursor: saving ? "not-allowed" : "pointer",
                      background: active ? "#ffffff" : "transparent",
                      color: active ? "#0047AB" : "#475569",
                      boxShadow: active ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                    }}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
            {scope === "active_only" && (
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "5px" }}>
                Updates only open months (skips months marked closed).
              </div>
            )}
          </div>

          {safePlan.error && (
            <div
              style={{
                background: "#fef2f2",
                border: "1px solid #fecaca",
                color: "#b91c1c",
                padding: "8px 10px",
                borderRadius: "6px",
                fontSize: "var(--pma-text-sm, 12px)",
                marginBottom: "14px",
              }}
            >
              {safePlan.error}
            </div>
          )}

          {safePlan.valid && (
            <div
              style={{
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: "6px",
                padding: "12px",
                marginBottom: "18px",
              }}
            >
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginBottom: "4px" }}>
                Preview
              </div>
              <div style={{ fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0047AB" }}>
                {safePlan.displayValue} / month ({safePlan.targetCount} {safePlan.targetCount === 1 ? "month" : "months"})
              </div>
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", marginTop: "4px" }}>
                {safePlan.isRoundedDiff ? "Rounded total: " : "Total across applied months: "}
                <strong>{safePlan.appliedTotalFormatted}</strong>
              </div>
            </div>
          )}

          <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
            <button
              type="button"
              onClick={() => onClose?.()}
              disabled={saving}
              style={{
                padding: "8px 16px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#475569",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: 600,
                cursor: saving ? "not-allowed" : "pointer",
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving || !safePlan.valid}
              onClick={() => onApply?.()}
              style={{
                padding: "8px 18px",
                borderRadius: "6px",
                border: "none",
                background: saving || !safePlan.valid ? "#94a3b8" : "#0047AB",
                color: "#ffffff",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: 700,
                cursor: saving || !safePlan.valid ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {saving ? (
                <>
                  <Spinner size={12} color="#ffffff" />
                  <span>Saving...</span>
                </>
              ) : (
                <span>
                  Apply to {safePlan.targetCount} {safePlan.targetCount === 1 ? "month" : "months"}
                </span>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Right-click / detailed single-month editor modal with amount and note.
 */
export function NBEntryEditModal({
  entry = null,
  value = "",
  note = "",
  currencySymbol = "£",
  saving = false,
  onChangeValue,
  onChangeNote,
  onSave,
  onClose,
}) {
  useModalEscape(Boolean(entry), () => {
    if (!saving) onClose?.();
  }, { priority: MODAL_ESCAPE_PRIORITY.MODAL, isSaving: Boolean(saving) });

  if (!entry) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Edit ${entry.title || "amount"}`}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.5)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 9999,
        padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
        fontFamily: "var(--font-pulse-sans)",
      }}
      onClick={() => !saving && onClose?.()}
    >
      <div
        style={{
          background: "#ffffff",
          padding: "20px 24px",
          borderRadius: "10px",
          boxShadow: "0 14px 30px rgba(0,0,0,0.22)",
          width: "100%",
          maxWidth: "380px",
          border: "1px solid #cbd5e1",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 style={{ margin: "0 0 8px", fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#1e293b" }}>
          Edit {entry.title || "monthly amount"}
        </h3>
        <p style={{ margin: "0 0 14px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b" }}>
          Month: <strong style={{ color: "#0f172a" }}>{entry.label}</strong>
        </p>

        <div style={{ marginBottom: "14px" }}>
          <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", marginBottom: "5px" }}>
            {entry.amountLabel || `Amount (${currencySymbol})`}
          </label>
          <input
            type="text"
            value={value}
            onChange={(e) => onChangeValue?.(e.target.value)}
            autoFocus
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !saving) {
                e.preventDefault();
                onSave?.();
              }
            }}
            style={{
              width: "100%",
              padding: "8px 10px",
              fontSize: "var(--pma-text-input, 13px)",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              outline: "none",
              boxSizing: "border-box",
            }}
          />
        </div>

        <div style={{ marginBottom: "16px" }}>
          <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", marginBottom: "5px" }}>
            Note
          </label>
          <textarea
            value={note}
            onChange={(e) => onChangeNote?.(e.target.value)}
            placeholder="Add note..."
            rows={3}
            style={{
              width: "100%",
              padding: "8px 10px",
              fontSize: "var(--pma-text-input, 13px)",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              outline: "none",
              boxSizing: "border-box",
              fontFamily: "inherit",
              resize: "vertical",
            }}
          />
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
          <button
            type="button"
            onClick={() => onClose?.()}
            disabled={saving}
            style={{
              padding: "7px 14px",
              background: "#f1f5f9",
              border: "1px solid #cbd5e1",
              borderRadius: "6px",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 600,
              color: "#475569",
              cursor: saving ? "not-allowed" : "pointer",
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => onSave?.()}
            disabled={saving}
            style={{
              padding: "7px 16px",
              background: "#0047AB",
              color: "#fff",
              border: "none",
              borderRadius: "6px",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 700,
              cursor: saving ? "not-allowed" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {saving ? <><Spinner size={12} color="#fff" /> Saving...</> : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Modal for configuring the estimated direct / pass-through costs percentage on new business.
 */
export function NBDirectCostPctModal({
  isOpen,
  currentPct = "0%",
  currentContractorPct = undefined,
  currentPassthroughPct = undefined,
  useDirectContractorCosts = true,
  useDirectPassthroughCosts = false,
  dcTerm = "direct costs",
  saving = false,
  onSave,
  onClose,
}) {
  const hasBothBuckets = Boolean(useDirectContractorCosts && useDirectPassthroughCosts);
  const isPassThroughOnly = Boolean(!useDirectContractorCosts && useDirectPassthroughCosts);
  const isContractorOnly = Boolean(useDirectContractorCosts && !useDirectPassthroughCosts);

  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const [draft, setDraft] = useState("0");
  const [contrDraft, setContrDraft] = useState("0");
  const [ptDraft, setPtDraft] = useState("0");

  useEffect(() => {
    if (isOpen) {
      const parseNum = (raw) => {
        const n = parseFloat(String(raw ?? "0").replace(/[^0-9.]/g, ""));
        return Number.isFinite(n) ? String(n) : "0";
      };
      if (hasBothBuckets) {
        setContrDraft(parseNum(currentContractorPct));
        setPtDraft(parseNum(currentPassthroughPct));
      } else if (isPassThroughOnly) {
        setDraft(parseNum(currentPassthroughPct ?? currentPct));
      } else if (isContractorOnly) {
        setDraft(parseNum(currentContractorPct ?? currentPct));
      } else {
        setDraft(parseNum(currentPct));
      }
    }
  }, [isOpen, currentPct, currentContractorPct, currentPassthroughPct, hasBothBuckets, isPassThroughOnly, isContractorOnly]);

  useModalEscape(Boolean(isOpen), () => {
    if (!saving) onClose?.();
  }, { priority: MODAL_ESCAPE_PRIORITY.MODAL, isSaving: Boolean(saving) });

  if (!isOpen) return null;

  const clampPct = (raw) => {
    const n = parseFloat(String(raw || "0").replace(/[^0-9.]/g, "")) || 0;
    return Math.round(Math.min(100, Math.max(0, n)) * 100) / 100;
  };
  const normalizedDraftNum = clampPct(draft);
  const normalizedContrNum = clampPct(contrDraft);
  const normalizedPtNum = clampPct(ptDraft);
  const normalizedPctStr = hasBothBuckets
    ? `${Math.round(Math.min(100, normalizedContrNum + normalizedPtNum) * 100) / 100}%`
    : `${normalizedDraftNum}%`;

  const modalTitle = hasBothBuckets
    ? "Estimated direct costs on new business"
    : isPassThroughOnly
      ? "Direct pass-through costs (% of gross revenue)"
      : isContractorOnly
        ? "Direct contractor costs (% of revenue)"
        : `Estimated ${dcTerm} on new business`;

  const basisLabel = isPassThroughOnly ? "% of gross revenue" : "% of revenue";

  const triggerSave = () => {
    if (hasBothBuckets) {
      const cStr = `${normalizedContrNum}%`;
      const pStr = `${normalizedPtNum}%`;
      onSave?.(normalizedPctStr, {
        directContractorCostsPct: cStr,
        directPassthroughCostsPct: pStr,
      });
      return;
    }
    if (isPassThroughOnly) {
      onSave?.(normalizedPctStr, {
        directContractorCostsPct: "0%",
        directPassthroughCostsPct: normalizedPctStr,
      });
      return;
    }
    if (isContractorOnly) {
      onSave?.(normalizedPctStr, {
        directContractorCostsPct: normalizedPctStr,
        directPassthroughCostsPct: "0%",
      });
      return;
    }
    onSave?.(normalizedPctStr);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={modalTitle}
      style={{
        position: "fixed",
        inset: 0,
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
        background: "rgba(15, 23, 42, 0.5)",
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        zIndex: 9999,
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
        fontFamily: "var(--font-pulse-sans)",
      }}
      onClick={() => !saving && onClose?.()}
    >
      <div
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          padding: "20px 22px",
          width: "100%",
          maxWidth: "430px",
          maxHeight: "min(90dvh, 100%)",
          overflowY: "auto",
          WebkitOverflowScrolling: "touch",
          boxShadow: "0 16px 32px rgba(0,0,0,0.22)",
          border: "1px solid #cbd5e1",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 style={{ margin: "0 0 8px", fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#1e293b" }}>
          {modalTitle}
        </h3>
        <p style={{ margin: "0 0 14px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", lineHeight: 1.45 }}>
          {hasBothBuckets ? (
            <>Set percentage assumptions for contractor and pass-through costs on new business, or leave both at <strong>0%</strong> to enter manual monthly amounts directly in the table.</>
          ) : isPassThroughOnly ? (
            <>Choose a percentage of new business gross revenue to estimate pass-through costs automatically, or set to <strong>0%</strong> to enter manual monthly amounts directly in the table.</>
          ) : (
            <>Choose a percentage of new business revenue to estimate {isContractorOnly ? "direct contractor costs" : dcTerm} automatically, or set to <strong>0%</strong> to enter manual monthly amounts directly in the table.</>
          )}
        </p>

        {hasBothBuckets ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "12px", marginBottom: "18px" }}>
            <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
              <span>Contractor costs %</span>
              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="0.1"
                  value={contrDraft}
                  onChange={(e) => setContrDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !saving) {
                      e.preventDefault();
                      triggerSave();
                    }
                  }}
                  style={{
                    width: "110px",
                    padding: "8px 10px",
                    fontSize: "var(--pma-text-input, 13px)",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    outline: "none",
                  }}
                />
                <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, color: "#475569" }}>% of revenue</span>
              </div>
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
              <span>Pass-through costs %</span>
              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="0.1"
                  value={ptDraft}
                  onChange={(e) => setPtDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !saving) {
                      e.preventDefault();
                      triggerSave();
                    }
                  }}
                  style={{
                    width: "110px",
                    padding: "8px 10px",
                    fontSize: "var(--pma-text-input, 13px)",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    outline: "none",
                  }}
                />
                <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, color: "#475569" }}>% of gross revenue</span>
              </div>
            </label>

            <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "8px 10px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155" }}>
              Combined total: <strong>{normalizedPctStr}</strong> ({normalizedContrNum}% contractor + {normalizedPtNum}% pass-through)
            </div>
          </div>
        ) : (
          <>
            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginBottom: "14px" }}>
              {[
                { pct: "0%", label: "0% (manual amounts)" },
                { pct: "10%", label: "10%" },
                { pct: "15%", label: "15%" },
                { pct: "20%", label: "20%" },
                { pct: "25%", label: "25%" },
              ].map((preset) => {
                const active = normalizedPctStr === preset.pct;
                return (
                  <button
                    key={preset.pct}
                    type="button"
                    disabled={saving}
                    onClick={() => setDraft(preset.pct.replace("%", ""))}
                    style={{
                      padding: "6px 10px",
                      borderRadius: "6px",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      border: active ? "1px solid #0047AB" : "1px solid #cbd5e1",
                      background: active ? "#eff6ff" : "#ffffff",
                      color: active ? "#0047AB" : "#334155",
                      cursor: saving ? "not-allowed" : "pointer",
                    }}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>

            <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", marginBottom: "5px" }}>
              Custom percentage (0–100%)
            </label>
            <div style={{ display: "flex", alignItems: "center", gap: "6px", marginBottom: "18px" }}>
              <input
                type="number"
                min="0"
                max="100"
                step="0.1"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !saving) {
                    e.preventDefault();
                    triggerSave();
                  }
                }}
                style={{
                  width: "110px",
                  padding: "8px 10px",
                  fontSize: "var(--pma-text-input, 13px)",
                  fontWeight: 600,
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  outline: "none",
                }}
              />
              <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, color: "#475569" }}>{basisLabel}</span>
            </div>
          </>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
          <button
            type="button"
            onClick={() => onClose?.()}
            disabled={saving}
            style={{
              padding: "7px 14px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#475569",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 600,
              cursor: saving ? "not-allowed" : "pointer",
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={triggerSave}
            style={{
              padding: "7px 16px",
              borderRadius: "6px",
              border: "none",
              background: saving ? "#94a3b8" : "#0047AB",
              color: "#ffffff",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 700,
              cursor: saving ? "not-allowed" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {saving ? <><Spinner size={12} color="#ffffff" /> Saving...</> : hasBothBuckets ? "Save percentages" : "Save percentage"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function NBFormulaOverrideModal({
  prompt,
  isSysAdmin = false,
  saving = false,
  onCancel,
  onConfirm,
}) {
  return (
    <FormulaOverrideConfirmModal
      isOpen={Boolean(prompt)}
      conflicts={prompt?.conflicts || []}
      message={prompt?.message || ""}
      isAdmin={isSysAdmin}
      saving={saving}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}

/**
 * Confirmation modal shown before switching the 3-way target calculation mode
 * on the New business to find screen.
 */
export function NBModeSwitchConfirmModal({
  isOpen,
  targetMode = null,
  fyLabel = "",
  modeTermLower = "revenue",
  saving = false,
  onConfirm,
  onClose,
}) {
  useModalEscape(Boolean(isOpen), () => {
    if (!saving) onClose?.();
  }, { priority: MODAL_ESCAPE_PRIORITY.CONFIRM, isSaving: Boolean(saving) });

  if (!isOpen || !targetMode) return null;

  const fyText = String(fyLabel || "").replace(/\s+total$/i, "").trim() || "this financial year";
  const modeInfo = {
    budget: {
      label: "Gap to budget",
      description: `Uses the monthly ${modeTermLower} targets from your ${fyText} budget (read-only on this screen) and calculates each open month's new business still to find as the budget target minus confirmed & weighted pipeline ${modeTermLower} (floored at zero once met).`,
    },
    custom: {
      label: "Gap to custom targets",
      description: `Lets you set custom monthly ${modeTermLower} targets on this screen for ${fyText} without altering your main budget, and calculates each open month's new business still to find as your custom target minus confirmed & weighted pipeline ${modeTermLower} (floored at zero once met).`,
    },
    manual: {
      label: "Manual monthly amounts",
      description: `Turns off automatic target-gap calculation across financial years so you enter the exact monthly new business to find ${modeTermLower} figures directly. Confirmed & weighted pipeline is not subtracted automatically.`,
    },
  };

  const info = modeInfo[targetMode];
  if (!info) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Change target calculation mode"
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.55)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 10000,
        padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
        fontFamily: "var(--font-pulse-sans)",
      }}
      onClick={() => !saving && onClose?.()}
    >
      <div
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.2)",
          width: "100%",
          maxWidth: "460px",
          overflow: "hidden",
          border: "1px solid #cbd5e1",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            padding: "14px 18px",
            background: "#0047AB",
            color: "#ffffff",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15.5px)", fontWeight: 700 }}>
            Change target calculation mode
          </h3>
          <button
            type="button"
            disabled={saving}
            onClick={() => onClose?.()}
            aria-label="Close modal"
            style={{
              background: "none",
              border: "none",
              color: "#ffffff",
              fontSize: "var(--pma-text-xl, 18px)",
              cursor: saving ? "not-allowed" : "pointer",
            }}
          >
            ×
          </button>
        </div>

        <div style={{ padding: "18px 20px" }}>
          <div
            style={{
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 700,
              color: "#0047AB",
              background: "#eff6ff",
              border: "1px solid #bfdbfe",
              borderRadius: "6px",
              padding: "6px 10px",
              marginBottom: "12px",
              display: "inline-block",
            }}
          >
            {info.label}
          </div>
          <p style={{ margin: "0 0 12px 0", fontSize: "var(--pma-text-base, 13px)", lineHeight: 1.5, color: "#334155" }}>
            {info.description}
          </p>
          <p style={{ margin: "0 0 18px 0", fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, color: "#0f172a" }}>
            Do you want to switch to this calculation mode?
          </p>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
            <button
              type="button"
              disabled={saving}
              onClick={() => onClose?.()}
              style={{
                padding: "7px 14px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#334155",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
                cursor: saving ? "not-allowed" : "pointer",
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => onConfirm?.()}
              style={{
                padding: "7px 16px",
                borderRadius: "6px",
                border: "none",
                background: saving ? "#94a3b8" : "#0047AB",
                color: "#ffffff",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 700,
                cursor: saving ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {saving && <Spinner size={13} color="#ffffff" />}
              <span>{saving ? "Switching..." : "Confirm change"}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
