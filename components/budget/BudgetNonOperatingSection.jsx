import React, { useState, useEffect, useMemo } from "react";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";

const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

function toNumOrZero(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const cleaned = String(val ?? "").replace(/[£$€,\s]/g, "").trim();
  if (!cleaned) return 0;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Collapsible (default collapsed with subtle "+") PMA Budget card for modelling
 * per-FY monthly Non-operating income and Non-operating expenses (e.g. bank
 * interest received or loan interest paid) feeding Taxable profit & Post-tax profit.
 */
export default function BudgetNonOperatingSection({
  selectedClient,
  selectedFyIdx = 0,
  fyStartYm = "",
  activeFyLabel = "",
  monthHeaders = [],
  fyConfigs = [],
  isAdmin = false,
  isSysAdmin = false,
  nonOperatingConfig = null,
  allNonOperatingByFy = null,
  formatMoney,
  onSaved,
}) {
  const [expanded, setExpanded] = useState(false);
  const [enabledDraft, setEnabledDraft] = useState(false);
  const [incLabelDraft, setIncLabelDraft] = useState("Non-operating income");
  const [expLabelDraft, setExpLabelDraft] = useState("Non-operating expenses");
  const [incDrafts, setIncDrafts] = useState(() => new Array(12).fill("0"));
  const [expDrafts, setExpDrafts] = useState(() => new Array(12).fill("0"));
  const [annualSpreadInc, setAnnualSpreadInc] = useState("");
  const [annualSpreadExp, setAnnualSpreadExp] = useState("");
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  useEffect(() => {
    const cfg = nonOperatingConfig && typeof nonOperatingConfig === "object" ? nonOperatingConfig : null;
    const incArr = Array.isArray(cfg?.nonOpIncomeMonths) ? cfg.nonOpIncomeMonths : new Array(12).fill(0);
    const expArr = Array.isArray(cfg?.nonOpExpenseMonths) ? cfg.nonOpExpenseMonths : new Array(12).fill(0);
    setEnabledDraft(Boolean(cfg?.enabled));
    setIncLabelDraft(String(cfg?.incomeLabel || "Non-operating income").trim() || "Non-operating income");
    setExpLabelDraft(String(cfg?.expenseLabel || "Non-operating expenses").trim() || "Non-operating expenses");
    setIncDrafts(Array.from({ length: 12 }, (_, m) => String(round2(incArr[m] ?? 0))));
    setExpDrafts(Array.from({ length: 12 }, (_, m) => String(round2(expArr[m] ?? 0))));
    setAnnualSpreadInc("");
    setAnnualSpreadExp("");
    setErrorMsg("");
  }, [nonOperatingConfig, fyStartYm, selectedClient?.clientName]);

  const incTotal = useMemo(
    () => round2(incDrafts.reduce((acc, v) => acc + toNumOrZero(v), 0)),
    [incDrafts]
  );
  const expTotal = useMemo(
    () => round2(expDrafts.reduce((acc, v) => acc + toNumOrZero(v), 0)),
    [expDrafts]
  );
  const netTotal = round2(incTotal - expTotal);

  const prevFyHasConfig = useMemo(() => {
    if (selectedFyIdx <= 0 || !allNonOperatingByFy || typeof allNonOperatingByFy !== "object") return false;
    return Object.keys(allNonOperatingByFy).some((k) => k !== fyStartYm && allNonOperatingByFy[k]?.enabled);
  }, [selectedFyIdx, allNonOperatingByFy, fyStartYm]);

  const handleSpreadAnnual = (kind) => {
    const raw = kind === "inc" ? annualSpreadInc : annualSpreadExp;
    const ann = toNumOrZero(raw);
    const each = round2(ann / 12);
    const next = Array.from({ length: 12 }, () => String(each));
    if (kind === "inc") setIncDrafts(next);
    else setExpDrafts(next);
    if (Math.abs(ann) >= 0.005) setEnabledDraft(true);
  };

  const handleSave = async () => {
    if (!isAdmin || !selectedClient || !fyStartYm || saving) return;
    setSaving(true);
    setErrorMsg("");
    try {
      const nonOpIncomeMonths = incDrafts.map((v) => round2(toNumOrZero(v)));
      const nonOpExpenseMonths = expDrafts.map((v) => round2(toNumOrZero(v)));
      const hasNonZeroMonthly =
        nonOpIncomeMonths.some((v) => Math.abs(v) >= 0.005) ||
        nonOpExpenseMonths.some((v) => Math.abs(v) >= 0.005);
      const effectiveEnabled = Boolean(enabledDraft || hasNonZeroMonthly);
      if (effectiveEnabled && !enabledDraft) setEnabledDraft(true);
      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_non_operating_items",
          clientName: selectedClient.clientName || "",
          clientId: selectedClient.clientId || "",
          fyIdx: selectedFyIdx,
          fyStartYm,
          config: {
            enabled: effectiveEnabled,
            incomeLabel: incLabelDraft.trim() || "Non-operating income",
            expenseLabel: expLabelDraft.trim() || "Non-operating expenses",
            nonOpIncomeMonths,
            nonOpExpenseMonths,
          },
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to save non-operating items");
      }
      onSaved?.(json, `Saved non-operating items for ${activeFyLabel}`);
    } catch (err) {
      const msg = err?.message || "Failed to save non-operating items";
      setErrorMsg(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setSaving(false);
    }
  };

  const handleCopyFromPrevFy = async () => {
    if (!isAdmin || !selectedClient || selectedFyIdx <= 0 || saving) return;
    setSaving(true);
    setErrorMsg("");
    try {
      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "copy_budget_section_from_prev_fy",
          clientName: selectedClient.clientName || "",
          clientId: selectedClient.clientId || "",
          section: "non_operating",
          targetFyIdx: selectedFyIdx,
          sourceFyIdx: selectedFyIdx - 1,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to copy non-operating items from previous financial year");
      }
      onSaved?.(json, `Copied non-operating items to ${activeFyLabel}`);
    } catch (err) {
      const msg = err?.message || "Failed to copy non-operating items";
      setErrorMsg(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setSaving(false);
    }
  };

  const hasSavedActive = Boolean(
    nonOperatingConfig?.enabled && (Math.abs(incTotal) >= 0.005 || Math.abs(expTotal) >= 0.005)
  );

  return (
    <div
      style={{
        background: "#ffffff",
        borderRadius: "8px",
        boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
        border: "1px solid #cbd5e1",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "10px",
          padding: "10px 18px",
          background: "#f8fafc",
          borderBottom: expanded ? "1px solid #e2e8f0" : "none",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          <h3 style={{ margin: 0, fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#1e293b" }}>
            Non-operating income & expenses
          </h3>
          {hasSavedActive ? (
            <span
              style={{
                fontSize: "var(--pma-text-xs, 11.5px)",
                fontWeight: 600,
                padding: "2px 8px",
                borderRadius: "12px",
                background: "#eff6ff",
                color: "#1d4ed8",
                border: "1px solid #bfdbfe",
              }}
            >
              Net {formatMoney ? formatMoney(netTotal) : netTotal}
            </span>
          ) : (
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
              Optional (interest, non-operating items)
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          aria-label={expanded ? "Collapse non-operating items" : "Expand non-operating items"}
          title={expanded ? "Collapse non-operating items" : "Expand non-operating items"}
          data-budget-nonop-toggle="true"
          style={{
            width: "24px",
            height: "24px",
            padding: 0,
            borderRadius: "5px",
            border: "1px solid #cbd5e1",
            background: expanded ? "#eff6ff" : "#ffffff",
            color: expanded ? "#0047AB" : "#64748b",
            fontSize: "var(--pma-text-md, 14px)",
            fontWeight: 700,
            lineHeight: 1,
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            cursor: "pointer",
          }}
        >
          {expanded ? "−" : "+"}
        </button>
      </div>

      {expanded && (
        <div style={{ padding: "14px 18px" }}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "12px",
              marginBottom: "12px",
            }}
          >
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "8px",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
                color: "#0f172a",
                cursor: isAdmin ? "pointer" : "default",
              }}
            >
              <input
                type="checkbox"
                checked={enabledDraft}
                disabled={!isAdmin || saving}
                onChange={(e) => setEnabledDraft(e.target.checked)}
                style={{ width: "15px", height: "15px", accentColor: "#0047AB" }}
              />
              <span>Model non-operating income and expenses in {activeFyLabel}</span>
            </label>

            {isAdmin && (
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                {selectedFyIdx > 0 && fyConfigs.length > 1 && prevFyHasConfig && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={handleCopyFromPrevFy}
                    style={{
                      padding: "5px 10px",
                      borderRadius: "5px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#334155",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      cursor: saving ? "not-allowed" : "pointer",
                    }}
                  >
                    Copy from previous FY
                  </button>
                )}
                <button
                  type="button"
                  disabled={saving}
                  onClick={handleSave}
                  style={{
                    padding: "5px 14px",
                    borderRadius: "5px",
                    border: "1px solid #0047AB",
                    background: "#0047AB",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 700,
                    cursor: saving ? "not-allowed" : "pointer",
                  }}
                >
                  {saving ? "Saving..." : "Save non-operating"}
                </button>
              </div>
            )}
          </div>

          {errorMsg && (
            <div
              style={{
                marginBottom: "10px",
                padding: "8px 12px",
                borderRadius: "6px",
                background: "#fef2f2",
                border: "1px solid #fecaca",
                color: "#b91c1c",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
              }}
            >
              {errorMsg}
            </div>
          )}

          {isAdmin && (
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "12px",
                marginBottom: "12px",
                fontSize: "var(--pma-text-sm, 12px)",
                color: "#475569",
              }}
            >
              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                <span>Spread annual income:</span>
                <input
                  type="number"
                  step="10"
                  value={annualSpreadInc}
                  disabled={saving}
                  onChange={(e) => setAnnualSpreadInc(e.target.value)}
                  placeholder="0"
                  style={{
                    width: "84px",
                    padding: "3px 6px",
                    borderRadius: "4px",
                    border: "1px solid #cbd5e1",
                    fontSize: "var(--pma-text-sm, 12px)",
                    textAlign: "right",
                  }}
                />
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => handleSpreadAnnual("inc")}
                  style={{
                    padding: "3px 8px",
                    borderRadius: "4px",
                    border: "1px solid #cbd5e1",
                    background: "#f8fafc",
                    color: "#334155",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Apply
                </button>
              </div>

              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                <span>Spread annual expense:</span>
                <input
                  type="number"
                  step="10"
                  value={annualSpreadExp}
                  disabled={saving}
                  onChange={(e) => setAnnualSpreadExp(e.target.value)}
                  placeholder="0"
                  style={{
                    width: "84px",
                    padding: "3px 6px",
                    borderRadius: "4px",
                    border: "1px solid #cbd5e1",
                    fontSize: "var(--pma-text-sm, 12px)",
                    textAlign: "right",
                  }}
                />
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => handleSpreadAnnual("exp")}
                  style={{
                    padding: "3px 8px",
                    borderRadius: "4px",
                    border: "1px solid #cbd5e1",
                    background: "#f8fafc",
                    color: "#334155",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Apply
                </button>
              </div>
            </div>
          )}

          <div className="budget-nonop-scroll" style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
            <table className="budget-nonop-table" style={{ width: "100%", minWidth: "960px", tableLayout: "fixed", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
              <thead>
                <tr style={{ background: "#f1f5f9", borderBottom: "1px solid #cbd5e1" }}>
                  <th style={{ width: "18%", padding: "7px 10px", textAlign: "left", color: "#475569", fontWeight: 700 }}>
                    Item
                  </th>
                  {Array.from({ length: 12 }, (_, m) => (
                    <th key={m} style={{ width: "6.1%", padding: "7px 4px", textAlign: "right", color: "#475569", fontWeight: 700 }}>
                      {monthHeaders[m] || `M${m + 1}`}
                    </th>
                  ))}
                  <th style={{ width: "8.8%", padding: "7px 8px", textAlign: "right", color: "#0047AB", fontWeight: 800, background: "#eff6ff" }}>
                    Total
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr style={{ borderBottom: "1px solid #f1f5f9" }}>
                  <td style={{ padding: "6px 10px", fontWeight: 600, color: "#0f172a" }}>Non-operating income</td>
                  {incDrafts.map((val, m) => (
                    <td key={m} style={{ padding: "4px 2px", textAlign: "right" }}>
                      <input
                        type="number"
                        step="1"
                        disabled={!isAdmin || saving}
                        value={val}
                        onChange={(e) => {
                          const next = [...incDrafts];
                          next[m] = e.target.value;
                          setIncDrafts(next);
                        }}
                        aria-label={`Non-operating income ${monthHeaders[m] || `M${m + 1}`}`}
                        style={{
                          width: "100%",
                          boxSizing: "border-box",
                          padding: "3px 4px",
                          borderRadius: "4px",
                          border: "1px solid #e2e8f0",
                          fontSize: "var(--pma-text-sm, 12px)",
                          textAlign: "right",
                          fontVariantNumeric: "tabular-nums",
                          background: isAdmin ? "#ffffff" : "#f8fafc",
                        }}
                      />
                    </td>
                  ))}
                  <td style={{ padding: "6px 8px", textAlign: "right", fontWeight: 700, color: "#0047AB", background: "#f8fafc", fontVariantNumeric: "tabular-nums" }}>
                    {formatMoney ? formatMoney(incTotal) : incTotal}
                  </td>
                </tr>

                <tr>
                  <td style={{ padding: "6px 10px", fontWeight: 600, color: "#0f172a" }}>Non-operating expenses</td>
                  {expDrafts.map((val, m) => (
                    <td key={m} style={{ padding: "4px 2px", textAlign: "right" }}>
                      <input
                        type="number"
                        step="1"
                        disabled={!isAdmin || saving}
                        value={val}
                        onChange={(e) => {
                          const next = [...expDrafts];
                          next[m] = e.target.value;
                          setExpDrafts(next);
                        }}
                        aria-label={`Non-operating expenses ${monthHeaders[m] || `M${m + 1}`}`}
                        style={{
                          width: "100%",
                          boxSizing: "border-box",
                          padding: "3px 4px",
                          borderRadius: "4px",
                          border: "1px solid #e2e8f0",
                          fontSize: "var(--pma-text-sm, 12px)",
                          textAlign: "right",
                          fontVariantNumeric: "tabular-nums",
                          background: isAdmin ? "#ffffff" : "#f8fafc",
                        }}
                      />
                    </td>
                  ))}
                  <td style={{ padding: "6px 8px", textAlign: "right", fontWeight: 700, color: "#0047AB", background: "#f8fafc", fontVariantNumeric: "tabular-nums" }}>
                    {formatMoney ? formatMoney(expTotal) : expTotal}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}
      <style jsx>{`
        @media (max-width: 768px) {
          .budget-nonop-table :global(th:first-child),
          .budget-nonop-table :global(td:first-child) {
            position: sticky;
            left: 0;
            z-index: 2;
          }
          .budget-nonop-table :global(thead th:first-child) {
            background: #f1f5f9;
            z-index: 3;
          }
          .budget-nonop-table :global(tbody td:first-child) {
            background: #ffffff;
          }
        }
        @media (max-width: 640px) {
          .budget-nonop-table :global(th:first-child),
          .budget-nonop-table :global(td:first-child) {
            width: 140px !important;
            min-width: 140px !important;
          }
        }
      `}</style>
    </div>
  );
}
