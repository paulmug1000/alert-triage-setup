import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import React, { useState, useEffect, useMemo, useRef } from "react";
import Spinner from "./Spinner";
import { formatMoney as universalFormatMoney } from "../services/deepDiveHelper";
import { useModalEscape } from "../hooks/useModalEscape";
import { formatPulseMonthYm } from "../utils/cashflowHorizonAndBasisHelper";
import { reconcileConfiguredAndSavedBankAccounts } from "../utils/bankAccountMatchHelpers";

function normalizeName(s) {
  return String(s || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * CashBankBreakdownModal
 * Allows viewing and editing per-bank-account closing balances for a month on PMA Cash.
 */
export default function CashBankBreakdownModal({
  isOpen,
  monthLabel = "",
  monthKey = "",
  availableMonths = [],
  onSelectMonth = null,
  colLetter = "",
  isSysAdmin = false,
  isTransfersMode = false,
  taxPotAdequacy = null,
  currencySymbol = "£",
  thousandsSeparator,
  configuredBankAccounts = [],
  initialBreakdown = null,
  currentCellNumericValue = null,
  currentFormattedValue = "",
  saving = false,
  error = null,
  onSave,
  onClear,
  onClose,
}) {
  const resolvedThousandsSep = thousandsSeparator || (currencySymbol === "€" ? "." : ",");
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const [rows, setRows] = useState([]);
  const [localError, setLocalError] = useState(null);
  const baselineRowsRef = useRef("");

  useEffect(() => {
    if (!isOpen) return;
    setLocalError(null);

    const existingAccounts = Array.isArray(initialBreakdown?.accounts) ? initialBreakdown.accounts : [];
    const configured = Array.isArray(configuredBankAccounts) ? configuredBankAccounts : [];
    const labelsInferred = Boolean(initialBreakdown?.labelsInferred);

    const reconciled = reconcileConfiguredAndSavedBankAccounts({
      configuredAccounts: configured,
      savedAccounts: existingAccounts,
      singleCellFallbackAmount: currentCellNumericValue,
    });

    const nextRows = [];

    // 1. Seed configured cash bank accounts first, matching by Xero/QB accountId then exact/legacy rules
    reconciled.matchedRows.forEach((row, idx) => {
      nextRows.push({
        key: `cfg_${idx}_${row.name}`,
        name: row.name,
        accountId: row.accountId || "",
        accountRole: row.accountRole || "operating",
        amount: row.hasSavedAmount && row.amount !== null && row.amount !== undefined ? String(row.amount) : "",
        isCustom: false,
      });
    });

    // 2. Append any saved/parsed accounts that were not matched to configuredBankAccounts
    reconciled.unmatchedSavedRows.forEach((ea, eIdx) => {
      nextRows.push({
        key: `extra_${eIdx}_${ea.name}`,
        name: ea.name || `Account ${nextRows.length + 1}`,
        accountId: ea.accountId || "",
        accountRole: ea.accountRole || "operating",
        amount: String(ea.amount ?? ""),
        isCustom: true, // unmatched saved rows remain editable regardless of labelsInferred
      });
    });

    // 3. Fallback when client has no configured accounts and no existing breakdown
    if (nextRows.length === 0) {
      nextRows.push({
        key: "default_0",
        name: "Main bank account",
        accountId: "",
        accountRole: "operating",
        amount:
          currentCellNumericValue !== null && currentCellNumericValue !== undefined
            ? String(currentCellNumericValue)
            : "",
        isCustom: true,
      });
    }

    setRows(nextRows);
    baselineRowsRef.current = JSON.stringify(
      nextRows.map((r) => ({
        name: r.name,
        accountId: r.accountId || "",
        accountRole: r.accountRole || "operating",
        amount: String(r.amount ?? ""),
      }))
    );
  }, [isOpen, configuredBankAccounts, initialBreakdown, currentCellNumericValue]);

  const liveTotal = useMemo(() => {
    return round2(
      rows.reduce((sum, r) => {
        const cleaned = String(r.amount ?? "").replace(/[£$€,\s]/g, "");
        const n = parseFloat(cleaned);
        return sum + (Number.isFinite(n) ? n : 0);
      }, 0)
    );
  }, [rows]);

  const potTotals = useMemo(() => {
    let operating = 0;
    let taxReserve = 0;
    let savings = 0;
    let hasSplit = false;
    for (const r of rows) {
      const cleaned = String(r.amount ?? "").replace(/[£$€,\s]/g, "");
      const n = parseFloat(cleaned);
      const amt = Number.isFinite(n) ? n : 0;
      const role = r.accountRole || "operating";
      if (role === "tax_reserve") {
        taxReserve += amt;
        hasSplit = true;
      } else if (role === "savings") {
        savings += amt;
        hasSplit = true;
      } else {
        operating += amt;
      }
    }
    return {
      operating: round2(operating),
      taxReserve: round2(taxReserve),
      savings: round2(savings),
      hasSplit,
    };
  }, [rows]);

  useModalEscape(Boolean(isOpen), onClose, {
    isSaving: Boolean(saving),
    hasUnsavedChanges: Boolean(
      isOpen &&
        baselineRowsRef.current &&
        JSON.stringify(
          rows.map((r) => ({
            name: r.name,
            accountId: r.accountId || "",
            accountRole: r.accountRole || "operating",
            amount: String(r.amount ?? ""),
          }))
        ) !== baselineRowsRef.current
    ),
  });

  if (!isOpen) return null;

  const formatMoney2 = (v) => universalFormatMoney(v, 2, currencySymbol, resolvedThousandsSep);

  const handleRowChange = (idx, field, val) => {
    setLocalError(null);
    setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, [field]: val } : r)));
  };

  const handleAddAccount = () => {
    setLocalError(null);
    setRows((prev) => [
      ...prev,
      {
        key: `custom_${Date.now()}_${prev.length}`,
        name: "",
        accountId: "",
        accountRole: "operating",
        amount: "",
        isCustom: true,
      },
    ]);
  };

  const handleRemoveRow = (idx) => {
    setLocalError(null);
    setRows((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSubmit = async (e) => {
    if (e) e.preventDefault();
    setLocalError(null);

    const payloadAccounts = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const cleanName = String(r.name || "").trim();
      const rawAmt = String(r.amount ?? "").trim();
      if (!cleanName && !rawAmt) continue;
      if (!cleanName) {
        setLocalError("Please enter a bank account name for every balance entered.");
        return;
      }
      const num = rawAmt === "" ? 0 : parseFloat(rawAmt.replace(/[£$€,\s]/g, ""));
      if (!Number.isFinite(num)) {
        setLocalError(`Please enter a valid number for ${cleanName}.`);
        return;
      }
      payloadAccounts.push({
        name: cleanName,
        accountId: r.accountId || "",
        accountRole: r.accountRole || "operating",
        amount: round2(num),
      });
    }

    if (payloadAccounts.length === 0) {
      setLocalError("Enter at least one bank account balance, or use Clear actual balance.");
      return;
    }

    await onSave(payloadAccounts);
  };

  const hasExistingValue = Boolean(
    (currentFormattedValue && String(currentFormattedValue).trim() !== "") ||
      (currentCellNumericValue !== null && currentCellNumericValue !== undefined) ||
      (initialBreakdown?.accounts?.length > 0)
  );

  const displayError = localError || error;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Actual closing balance breakdown for ${monthLabel || monthKey}`}
      style={{
        position: "fixed",
        overscrollBehavior: "contain",
        inset: 0,
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
        background: "rgba(15, 23, 42, 0.48)",
        backdropFilter: "blur(2px)",
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        zIndex: 10000,
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <form
        onSubmit={handleSubmit}
        onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
        style={{
          background: "#ffffff",
          borderRadius: "12px",
          width: "100%",
          maxWidth: "500px",
          maxHeight: "100%",
          overflowY: "auto",
          boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.18), 0 10px 10px -5px rgba(0, 0, 0, 0.08)",
          border: "1px solid #cbd5e1",
          fontFamily: "var(--font-pulse-sans)",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: "14px 18px",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            background: "#f8fafc",
          }}
        >
          <div>
            <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, color: "#0f172a", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <span>Actual closing balance •</span>
              {Array.isArray(availableMonths) && availableMonths.length > 1 && typeof onSelectMonth === "function" ? (
                <select
                  aria-label="Select closing balance month"
                  value={monthKey}
                  disabled={saving}
                  onChange={(e) => onSelectMonth(e.target.value)}
                  style={{
                    fontSize: "var(--pma-text-input, 13px)",
                    fontWeight: 700,
                    color: "#0047AB",
                    background: "#ffffff",
                    border: "1px solid #cbd5e1",
                    borderRadius: "6px",
                    padding: "3px 8px",
                    cursor: saving ? "not-allowed" : "pointer",
                  }}
                >
                  {availableMonths.map((opt) => (
                    <option key={opt.monthKey} value={opt.monthKey}>
                      {opt.monthLabel}
                    </option>
                  ))}
                </select>
              ) : (
                <span>{formatPulseMonthYm(monthKey || monthLabel)}</span>
              )}
            </div>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "2px" }}>
              {isSysAdmin && colLetter
                ? `Cell Cash!${colLetter}36 • Enter month-end balances by bank account`
                : "Enter month-end balances by bank account"}
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="Close modal"
            style={{
              background: "none",
              border: "none",
              fontSize: "var(--pma-text-xl, 18px)",
              color: "#94a3b8",
              cursor: saving ? "not-allowed" : "pointer",
              padding: "4px",
              lineHeight: 1,
            }}
          >
            ✕
          </button>
        </div>

        {/* Body */}
        <div onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)} style={{ padding: "16px 18px", maxHeight: "65vh", overflowY: "auto" }}>
          {initialBreakdown?.labelsInferred && (
            <div
              style={{
                marginBottom: "12px",
                padding: "8px 10px",
                borderRadius: "6px",
                background: "#eff6ff",
                border: "1px solid #bfdbfe",
                color: "#1e40af",
                fontSize: "var(--pma-text-sm, 12px)",
              }}
            >
              Account names were inferred from existing balances. Confirm or update the names below before saving.
            </div>
          )}

          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            {rows.map((r, idx) => (
              <div
                key={r.key}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "10px",
                }}
              >
                <div style={{ flex: "1 1 58%", minWidth: 0 }}>
                  {r.isCustom ? (
                    <input
                      type="text"
                      value={r.name}
                      onChange={(e) => handleRowChange(idx, "name", e.target.value)}
                      placeholder="Bank account name"
                      disabled={saving}
                      style={{
                        width: "100%",
                        padding: "7px 10px",
                        fontSize: "var(--pma-text-input, 13px)",
                        fontWeight: 500,
                        color: "#0f172a",
                        border: "1px solid #cbd5e1",
                        borderRadius: "6px",
                        boxSizing: "border-box",
                        fontFamily: "inherit",
                      }}
                    />
                  ) : (
                    <div
                      style={{
                        fontSize: "var(--pma-text-base, 13px)",
                        fontWeight: 600,
                        color: "#1e293b",
                        padding: "7px 2px",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                      title={r.name}
                    >
                      {r.name}
                    </div>
                  )}
                </div>

                <select
                  aria-label="Account role"
                  value={r.accountRole || "operating"}
                  onChange={(e) => handleRowChange(idx, "accountRole", e.target.value)}
                  disabled={saving}
                  style={{
                    flex: "0 0 112px",
                    padding: "7px 6px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    color: "#334155",
                    background: "#f8fafc",
                    border: "1px solid #cbd5e1",
                    borderRadius: "6px",
                    fontFamily: "inherit",
                  }}
                >
                  <option value="operating">Operating</option>
                  <option value="tax_reserve">Tax reserve</option>
                  <option value="savings">Savings</option>
                </select>

                <div style={{ flex: "0 0 140px", position: "relative" }}>
                  <span
                    style={{
                      position: "absolute",
                      left: "10px",
                      top: "50%",
                      transform: "translateY(-50%)",
                      fontSize: "var(--pma-text-base, 13px)",
                      color: "#64748b",
                      pointerEvents: "none",
                    }}
                  >
                    {currencySymbol}
                  </span>
                  <input
                    type="number"
                    step="0.01"
                    autoFocus={idx === 0}
                    value={r.amount}
                    onChange={(e) => handleRowChange(idx, "amount", e.target.value)}
                    placeholder="0.00"
                    disabled={saving}
                    style={{
                      width: "100%",
                      padding: "7px 10px 7px 24px",
                      fontSize: "var(--pma-text-input, 13px)",
                      fontWeight: 600,
                      textAlign: "right",
                      color: "#0f172a",
                      border: "1px solid #cbd5e1",
                      borderRadius: "6px",
                      boxSizing: "border-box",
                      fontFamily: "inherit",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  />
                </div>

                {r.isCustom && rows.length > 1 ? (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => handleRemoveRow(idx)}
                    title="Remove bank account"
                    style={{
                      background: "none",
                      border: "1px solid #e2e8f0",
                      borderRadius: "6px",
                      color: "#64748b",
                      cursor: saving ? "not-allowed" : "pointer",
                      padding: "6px 8px",
                      fontSize: "var(--pma-text-sm, 12px)",
                      lineHeight: 1,
                    }}
                  >
                    ✕
                  </button>
                ) : (
                  <div style={{ width: rows.some((x) => x.isCustom) && rows.length > 1 ? "28px" : "0px" }} />
                )}
              </div>
            ))}
          </div>

          <div style={{ marginTop: "12px" }}>
            <button
              type="button"
              disabled={saving}
              onClick={handleAddAccount}
              style={{
                background: "none",
                border: "none",
                color: "#0047AB",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: saving ? "not-allowed" : "pointer",
                padding: "2px 0",
              }}
            >
              + Add bank account
            </button>
          </div>

          {/* Total summary */}
          <div
            style={{
              marginTop: "14px",
              paddingTop: "12px",
              borderTop: "1px solid #e2e8f0",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>
              {isTransfersMode && potTotals.taxReserve !== 0
                ? "Operating cash closing balance"
                : "Total actual closing balance"}
            </span>
            <span
              style={{
                fontSize: "var(--pma-text-lg, 15px)",
                fontWeight: 700,
                color:
                  (isTransfersMode ? round2(potTotals.operating + potTotals.savings) : liveTotal) < 0
                    ? "#dc2626"
                    : "#0047AB",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {formatMoney2(
                isTransfersMode ? round2(potTotals.operating + potTotals.savings) : liveTotal
              )}
            </span>
          </div>
          {potTotals.hasSplit && (
            <div
              style={{
                marginTop: "6px",
                fontSize: "var(--pma-text-xs, 11.5px)",
                color: "#475569",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "12px",
                flexWrap: "wrap",
              }}
            >
              <span>
                {isTransfersMode && potTotals.taxReserve !== 0
                  ? "Tax reserve excluded from operating cashflow."
                  : "Breakdown by account role:"}
              </span>
              <div style={{ display: "flex", gap: "12px", flexWrap: "wrap" }}>
                <span>Operating: <strong>{formatMoney2(potTotals.operating)}</strong></span>
                {potTotals.savings !== 0 && (
                  <span>Savings: <strong>{formatMoney2(potTotals.savings)}</strong></span>
                )}
                <span>Tax reserve: <strong>{formatMoney2(potTotals.taxReserve)}</strong></span>
              </div>
            </div>
          )}
          {isTransfersMode && taxPotAdequacy && (taxPotAdequacy.hasTaxReserveAccount || potTotals.taxReserve !== 0) && (
            (() => {
              const liveDiff = round2(potTotals.taxReserve - (Number(taxPotAdequacy.accruedUnpaidTotal) || 0));
              const isShort = (Number(taxPotAdequacy.accruedUnpaidTotal) || 0) > 0.01 && liveDiff < -0.5;
              return (
                <div
                  style={{
                    marginTop: "8px",
                    padding: "8px 10px",
                    borderRadius: "6px",
                    background: isShort ? "#fef2f2" : "#ecfdf5",
                    border: `1px solid ${isShort ? "#fecaca" : "#a7f3d0"}`,
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    color: isShort ? "#991b1b" : "#065f46",
                    display: "flex",
                    justifyContent: "space-between",
                    gap: "10px",
                    flexWrap: "wrap",
                  }}
                >
                  <span>
                    Accrued unpaid tax (VAT {formatMoney2(taxPotAdequacy.accruedUnpaidVat)} + Corp tax {formatMoney2(taxPotAdequacy.accruedUnpaidCorpTax)}):{" "}
                    <strong>{formatMoney2(taxPotAdequacy.accruedUnpaidTotal)}</strong>
                  </span>
                  <span>
                    <strong>
                      {liveDiff >= -0.5
                        ? `+${formatMoney2(Math.max(0, liveDiff))} cover`
                        : `${formatMoney2(liveDiff)} shortfall`}
                    </strong>
                  </span>
                </div>
              );
            })()
          )}

          {displayError && (
            <div
              style={{
                marginTop: "12px",
                padding: "8px 10px",
                borderRadius: "6px",
                background: "#fef2f2",
                border: "1px solid #fecaca",
                color: "#b91c1c",
                fontSize: "var(--pma-text-sm, 12px)",
              }}
            >
              {displayError}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            padding: "12px 18px",
            borderTop: "1px solid #e2e8f0",
            background: "#f8fafc",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "8px",
          }}
        >
          <div>
            {hasExistingValue && onClear && (
              <button
                type="button"
                disabled={saving}
                onClick={onClear}
                style={{
                  background: "none",
                  border: "1px solid #fecaca",
                  color: "#dc2626",
                  borderRadius: "6px",
                  padding: "7px 12px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: saving ? "not-allowed" : "pointer",
                }}
              >
                Clear actual balance
              </button>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              style={{
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                color: "#475569",
                borderRadius: "6px",
                padding: "7px 14px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: saving ? "not-allowed" : "pointer",
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              style={{
                background: saving ? "#94a3b8" : "#0047AB",
                border: "none",
                color: "#ffffff",
                borderRadius: "6px",
                padding: "7px 16px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: saving ? "not-allowed" : "pointer",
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
                "Save balances"
              )}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
