import React, { useState, useEffect, useMemo } from "react";
import Spinner from "../Spinner";
import { scrollFieldIntoViewOnMobile } from "../../hooks/useMobileVisualViewport";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";

export default function BudgetAssumptionsBar({
  selectedClient,
  selectedFyIdx = 0,
  fyStartYm = "",
  activeFyLabel = "",
  monthHeaders = [],
  isAdmin = false,
  isSysAdmin = false,
  isIncomeMode = false,
  useGpMethod = true,
  commissionsEnabled = true,
  useDirectContractorCosts = true,
  useDirectPassthroughCosts = false,
  assumedDirectCostsConfig = null,
  commissionsConfig = null,
  commissionSuggestion = null,
  computedAssumedDcTotal = 0,
  computedCommSummary = null,
  overlappingCommissionCategories = [],
  formatMoney,
  onSaved,
}) {
  // Assumed direct costs state
  const [dcOpen, setDcOpen] = useState(false);
  const [dcEnabled, setDcEnabled] = useState(Boolean(assumedDirectCostsConfig?.enabled));
  const [dcPct, setDcPct] = useState(String(assumedDirectCostsConfig?.pctOfRevenue ?? 0));
  const [dcContrPct, setDcContrPct] = useState(String(assumedDirectCostsConfig?.contractorPctOfRevenue ?? ""));
  const [dcPtPct, setDcPtPct] = useState(String(assumedDirectCostsConfig?.passthroughPctOfRevenue ?? ""));
  const hasBothBuckets = Boolean(useDirectContractorCosts && useDirectPassthroughCosts);
  const isPassThroughOnly = Boolean(!useDirectContractorCosts && useDirectPassthroughCosts);
  const isContractorOnly = Boolean(useDirectContractorCosts && !useDirectPassthroughCosts);
  const showDcCard = Boolean(useDirectContractorCosts || useDirectPassthroughCosts || assumedDirectCostsConfig?.enabled);
  const isDualDcMode = hasBothBuckets;
  const dcCostLabelLower = hasBothBuckets ? "direct costs" : isPassThroughOnly ? "pass-through costs" : "contractor costs";
  const dcCostTitle = hasBothBuckets ? "Assumed direct costs" : isPassThroughOnly ? "Assumed pass-through costs" : "Assumed contractor costs";
  const effectiveDefaultPct = useMemo(() => {
    if (hasBothBuckets) {
      const c = parseFloat(String(dcContrPct || "0").replace(/%/g, ""));
      const p = parseFloat(String(dcPtPct || "0").replace(/%/g, ""));
      const tot = (Number.isFinite(c) ? c : 0) + (Number.isFinite(p) ? p : 0);
      return Math.round(tot * 100) / 100;
    }
    const n = parseFloat(String(dcPct || "0").replace(/%/g, ""));
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
  }, [hasBothBuckets, dcContrPct, dcPtPct, dcPct]);
  const [dcMonthlyOv, setDcMonthlyOv] = useState(() => ({ ...(assumedDirectCostsConfig?.monthlyPctOverrides || {}) }));
  const [dcShowMonthly, setDcShowMonthly] = useState(false);
  const [dcSaving, setDcSaving] = useState(false);
  const [dcError, setDcError] = useState("");

  // Budget commissions (Option A) state
  const [commOpen, setCommOpen] = useState(false);
  const [commEnabled, setCommEnabled] = useState(Boolean(commissionsConfig?.enabled));
  const [commRevPct, setCommRevPct] = useState(String(commissionsConfig?.pctRevenueWithCommission ?? 0));
  const [commRatePct, setCommRatePct] = useState(String(commissionsConfig?.commissionRatePct ?? 0));
  const [commEmpSharePct, setCommEmpSharePct] = useState(
    String(commissionsConfig?.employeeSharePct ?? 100)
  );
  const [commDelPct, setCommDelPct] = useState(String(commissionsConfig?.deliveryPct ?? 100));
  const [commIncludePension, setCommIncludePension] = useState(
    commissionsConfig?.includeEmployerPension !== false
  );
  const [commMonthlyOv, setCommMonthlyOv] = useState(() => ({ ...(commissionsConfig?.monthlyOverrides || {}) }));
  const [commShowMonthly, setCommShowMonthly] = useState(false);
  const [commSaving, setCommSaving] = useState(false);
  const [commError, setCommError] = useState("");

  const resetSyncKey = `${selectedClient?.clientId || selectedClient?.clientName || ""}::${fyStartYm}::${selectedFyIdx}`;
  useEffect(() => {
    setDcEnabled(Boolean(assumedDirectCostsConfig?.enabled));
    setDcPct(
      String(
        isPassThroughOnly && assumedDirectCostsConfig?.passthroughPctOfRevenue !== undefined && assumedDirectCostsConfig?.passthroughPctOfRevenue !== null && assumedDirectCostsConfig?.passthroughPctOfRevenue !== ""
          ? assumedDirectCostsConfig.passthroughPctOfRevenue
          : isContractorOnly && assumedDirectCostsConfig?.contractorPctOfRevenue !== undefined && assumedDirectCostsConfig?.contractorPctOfRevenue !== null && assumedDirectCostsConfig?.contractorPctOfRevenue !== ""
            ? assumedDirectCostsConfig.contractorPctOfRevenue
            : (assumedDirectCostsConfig?.pctOfRevenue ?? 0)
      )
    );
    setDcContrPct(String(assumedDirectCostsConfig?.contractorPctOfRevenue ?? ""));
    setDcPtPct(String(assumedDirectCostsConfig?.passthroughPctOfRevenue ?? ""));
    setDcMonthlyOv({ ...(assumedDirectCostsConfig?.monthlyPctOverrides || {}) });
    setDcError("");
    setDcShowMonthly(Object.keys(assumedDirectCostsConfig?.monthlyPctOverrides || {}).length > 0);
  }, [resetSyncKey, assumedDirectCostsConfig, isPassThroughOnly, isContractorOnly]);

  useEffect(() => {
    setCommEnabled(Boolean(commissionsConfig?.enabled));
    setCommRevPct(String(commissionsConfig?.pctRevenueWithCommission ?? 0));
    setCommRatePct(String(commissionsConfig?.commissionRatePct ?? 0));
    setCommEmpSharePct(String(commissionsConfig?.employeeSharePct ?? 100));
    setCommDelPct(String(commissionsConfig?.deliveryPct ?? 100));
    setCommIncludePension(commissionsConfig?.includeEmployerPension !== false);
    setCommMonthlyOv({ ...(commissionsConfig?.monthlyOverrides || {}) });
    setCommError("");
    setCommShowMonthly(Object.keys(commissionsConfig?.monthlyOverrides || {}).length > 0);
  }, [resetSyncKey, commissionsConfig]);

  const dcOverrideCount = useMemo(
    () =>
      Object.values(assumedDirectCostsConfig?.monthlyPctOverrides || {}).filter(
        (v) => v !== "" && v !== null && v !== undefined
      ).length,
    [assumedDirectCostsConfig]
  );
  const commOverrideCount = useMemo(
    () => Object.keys(commissionsConfig?.monthlyOverrides || {}).length,
    [commissionsConfig]
  );

  const showCommCard = commissionsEnabled || Boolean(commissionsConfig?.enabled);
  const clientIdOrNameReady = Boolean(selectedClient && fyStartYm);

  const handleSaveDirectCosts = async (e) => {
    e?.preventDefault?.();
    if (!isAdmin || !clientIdOrNameReady || dcSaving) return;
    setDcSaving(true);
    setDcError("");
    try {
      const cNum = isDualDcMode ? parseFloat(String(dcContrPct || "0").replace(/%/g, "")) : 0;
      const pNum = isDualDcMode ? parseFloat(String(dcPtPct || "0").replace(/%/g, "")) : 0;
      if (dcEnabled && isDualDcMode) {
        if (!Number.isFinite(cNum) || cNum < 0 || cNum > 100) {
          throw new Error("Assumed direct contractor costs percentage must be between 0% and 100%.");
        }
        if (!Number.isFinite(pNum) || pNum < 0 || pNum > 100) {
          throw new Error("Assumed direct pass-through costs percentage must be between 0% and 100%.");
        }
      }
      const parsedPct = isDualDcMode
        ? ((Number.isFinite(cNum) ? cNum : 0) + (Number.isFinite(pNum) ? pNum : 0))
        : parseFloat(String(dcPct || "0").replace(/%/g, ""));
      if (dcEnabled && (!Number.isFinite(parsedPct) || parsedPct < 0 || parsedPct > 100)) {
        throw new Error(`Assumed ${dcCostLabelLower} percentage must be between 0% and 100%.`);
      }
      const cleanMonthly = {};
      for (const [mKey, val] of Object.entries(dcMonthlyOv || {})) {
        const s = String(val ?? "").trim();
        if (!s) continue;
        const n = parseFloat(s.replace(/%/g, ""));
        if (!Number.isFinite(n) || n < 0 || n > 100) {
          throw new Error(`Monthly ${dcCostLabelLower} overrides must be between 0% and 100%.`);
        }
        cleanMonthly[mKey] = Math.round(n * 100) / 100;
      }

      const pctRounded = Number.isFinite(parsedPct) ? Math.max(0, Math.min(100, Math.round(parsedPct * 100) / 100)) : 0;
      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_assumed_direct_costs",
          clientName: selectedClient.clientName,
          clientId: selectedClient.clientId,
          fyIdx: selectedFyIdx,
          fyStartYm,
          config: {
            enabled: Boolean(dcEnabled),
            pctOfRevenue: pctRounded,
            ...(hasBothBuckets
              ? {
                  contractorPctOfRevenue: Number.isFinite(cNum) ? Math.max(0, Math.min(100, Math.round(cNum * 100) / 100)) : 0,
                  passthroughPctOfRevenue: Number.isFinite(pNum) ? Math.max(0, Math.min(100, Math.round(pNum * 100) / 100)) : 0,
                }
              : isPassThroughOnly
                ? {
                    contractorPctOfRevenue: 0,
                    passthroughPctOfRevenue: pctRounded,
                  }
                : isContractorOnly
                  ? {
                      contractorPctOfRevenue: pctRounded,
                      passthroughPctOfRevenue: 0,
                    }
                  : {}),
            monthlyPctOverrides: cleanMonthly,
          },
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || `Failed to save assumed ${dcCostLabelLower}`);
      }
      onSaved?.(
        data,
        dcEnabled
          ? `Saved assumed ${dcCostLabelLower} (${pctRounded}% of revenue for ${activeFyLabel})`
          : `Disabled assumed ${dcCostLabelLower} percentage for ${activeFyLabel}`
      );
      setDcOpen(false);
    } catch (err) {
      const msg = err.message || `Failed to save assumed ${dcCostLabelLower}`;
      setDcError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setDcSaving(false);
    }
  };

  const handleSaveCommissions = async (e) => {
    e?.preventDefault?.();
    if (!isAdmin || !clientIdOrNameReady || commSaving) return;
    setCommSaving(true);
    setCommError("");
    try {
      const parseBoundPct = (raw, label) => {
        const n = parseFloat(String(raw ?? "0").replace(/[%\s,]/g, ""));
        if (!Number.isFinite(n) || n < 0 || n > 100) {
          throw new Error(`${label} must be between 0% and 100%.`);
        }
        return Math.round(n * 100) / 100;
      };
      const pctRev = parseBoundPct(commRevPct, "Revenue with commission");
      const ratePct = parseBoundPct(commRatePct, "Assumed commission rate");
      const empPct = parseBoundPct(commEmpSharePct, "Employee share");
      const delPct = useGpMethod ? parseBoundPct(commDelPct, "Delivery allocation") : 100;

      const cleanMonthly = {};
      for (const [mKey, obj] of Object.entries(commMonthlyOv || {})) {
        if (!obj || typeof obj !== "object") continue;
        const entry = {};
        const rStr = String(obj.pctRevenueWithCommission ?? "").trim();
        const kStr = String(obj.commissionRatePct ?? "").trim();
        if (rStr) entry.pctRevenueWithCommission = parseBoundPct(rStr, "Monthly % revenue with commission");
        if (kStr) entry.commissionRatePct = parseBoundPct(kStr, "Monthly commission rate");
        if (Object.keys(entry).length > 0) cleanMonthly[mKey] = entry;
      }

      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_budget_commissions",
          clientName: selectedClient.clientName,
          clientId: selectedClient.clientId,
          fyIdx: selectedFyIdx,
          fyStartYm,
          config: {
            enabled: Boolean(commEnabled),
            pctRevenueWithCommission: pctRev,
            commissionRatePct: ratePct,
            employeeSharePct: empPct,
            deliveryPct: delPct,
            includeEmployerPension: Boolean(commIncludePension),
            monthlyOverrides: cleanMonthly,
          },
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to save budget commissions");
      }
      onSaved?.(
        data,
        commEnabled
          ? `Saved assumed commissions for ${activeFyLabel}`
          : `Disabled assumed commissions for ${activeFyLabel}`
      );
      setCommOpen(false);
    } catch (err) {
      const msg = err.message || "Failed to save budget commissions";
      setCommError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setCommSaving(false);
    }
  };

  const extSharePreviewPct = useMemo(() => {
    const emp = parseFloat(String(commEmpSharePct || "0").replace(/[%\s,]/g, ""));
    if (!Number.isFinite(emp)) return 0;
    return Math.max(0, Math.min(100, Math.round((100 - emp) * 100) / 100));
  }, [commEmpSharePct]);

  if (!showDcCard && !showCommCard) return null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "12px", marginBottom: "22px" }}>
      <div
        className={showDcCard && showCommCard ? "budget-assumptions-grid has-two" : "budget-assumptions-grid"}
      >
        {/* 1. Assumed Direct Costs % Card */}
        {showDcCard && (
        <div
          style={{
            background: "#ffffff",
            borderRadius: "8px",
            border: assumedDirectCostsConfig?.enabled ? "1px solid #93c5fd" : "1px solid #cbd5e1",
            boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              padding: "10px 14px",
              background: assumedDirectCostsConfig?.enabled ? "#eff6ff" : "#f8fafc",
              borderBottom: dcOpen ? "1px solid #e2e8f0" : "none",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: "10px",
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#1e293b" }}>
                  {dcCostTitle}
                </span>
                <span
                  style={{
                    fontSize: "var(--pma-text-xs, 11px)",
                    fontWeight: 600,
                    padding: "1px 7px",
                    borderRadius: "10px",
                    background: assumedDirectCostsConfig?.enabled ? "#dbeafe" : "#e2e8f0",
                    color: assumedDirectCostsConfig?.enabled ? "#1d4ed8" : "#475569",
                  }}
                >
                  {assumedDirectCostsConfig?.enabled
                    ? `${hasBothBuckets
                        ? (() => {
                            const cVal = Number(assumedDirectCostsConfig.contractorPctOfRevenue ?? 0);
                            const pVal = Number(assumedDirectCostsConfig.passthroughPctOfRevenue ?? 0);
                            const tVal = Math.round((cVal + pVal) * 100) / 100 || Number(assumedDirectCostsConfig.pctOfRevenue ?? 0);
                            return `${cVal}% contractor + ${pVal}% pass-through (${tVal}% total)`;
                          })()
                        : `${assumedDirectCostsConfig.pctOfRevenue}% of revenue`}${dcOverrideCount > 0 ? ` (+${dcOverrideCount} monthly)` : ""}`
                    : "Manual"}
                </span>
              </div>
              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                {assumedDirectCostsConfig?.enabled
                  ? `${activeFyLabel} modelled ${dcCostLabelLower}: ${formatMoney(computedAssumedDcTotal)} (${isIncomeMode ? "deducted to calculate income" : "linked to budgeted revenue"})`
                  : `Auto-calculate ${dcCostLabelLower} as a % of ${activeFyLabel} budgeted revenue instead of entering fixed monthly numbers.`}
              </span>
            </div>

            {isAdmin && (
              <button
                type="button"
                onClick={() => setDcOpen((p) => !p)}
                style={{
                  padding: "5px 10px",
                  borderRadius: "5px",
                  border: "1px solid #bfdbfe",
                  background: "#ffffff",
                  color: "#1d4ed8",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {dcOpen ? "Close" : assumedDirectCostsConfig?.enabled ? "Configure" : "Set %"}
              </button>
            )}
          </div>

          {dcOpen && isAdmin && (
            <form
              onSubmit={handleSaveDirectCosts}
              onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
              style={{ padding: "12px 14px", display: "flex", flexDirection: "column", gap: "10px" }}
            >
              {dcError && (
                <div style={{ padding: "7px 10px", borderRadius: "5px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", fontSize: "var(--pma-text-sm, 12px)" }}>
                  {dcError}
                </div>
              )}

              <div style={{ display: "flex", alignItems: "center", gap: "14px", flexWrap: "wrap" }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#1e293b", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={dcEnabled}
                    onChange={(e) => setDcEnabled(e.target.checked)}
                  />
                  <span>Assume {dcCostLabelLower} as % of revenue in {activeFyLabel}</span>
                </label>

                {isDualDcMode ? (
                  <>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155" }}>
                      <span>Direct contractor costs %</span>
                      <input type="number" min="0" max="100" step="0.1" disabled={!dcEnabled} value={dcContrPct} onChange={(e) => setDcContrPct(e.target.value)} style={{ width: "68px", padding: "4px 6px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", textAlign: "right" }} />
                      <span>%</span>
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155" }}>
                      <span>Direct pass-through costs %</span>
                      <input type="number" min="0" max="100" step="0.1" disabled={!dcEnabled} value={dcPtPct} onChange={(e) => setDcPtPct(e.target.value)} style={{ width: "68px", padding: "4px 6px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", textAlign: "right" }} />
                      <span>%</span>
                    </label>
                  </>
                ) : (
                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155" }}>
                  <span>Default % of revenue</span>
                  <input
                    type="number"
                    min="0"
                    max="100"
                    step="0.1"
                    disabled={!dcEnabled}
                    value={dcPct}
                    onChange={(e) => setDcPct(e.target.value)}
                    style={{
                      width: "74px",
                      padding: "4px 6px",
                      borderRadius: "4px",
                      border: "1px solid #cbd5e1",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      textAlign: "right",
                    }}
                  />
                  <span>%</span>
                </label>
                )}

                <button
                  type="button"
                  disabled={!dcEnabled}
                  onClick={() => setDcShowMonthly((p) => !p)}
                  style={{
                    background: "none",
                    border: "none",
                    color: dcEnabled ? "#1d4ed8" : "#94a3b8",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    textDecoration: "underline",
                    cursor: dcEnabled ? "pointer" : "default",
                  }}
                >
                  {dcShowMonthly ? "Hide monthly overrides" : "Monthly overrides"}
                </button>
              </div>

              {dcShowMonthly && dcEnabled && (
                <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "8px 10px" }}>
                  <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginBottom: "6px" }}>
                    Leave blank to use default ({effectiveDefaultPct}%). Enter a percentage to override a specific month:
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(74px, 1fr))", gap: "6px" }}>
                    {Array.from({ length: 12 }, (_, mIdx) => {
                      const val = dcMonthlyOv?.[String(mIdx)] ?? "";
                      return (
                        <div key={mIdx} style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                          <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#475569", fontWeight: 600 }}>
                            {monthHeaders[mIdx] || `M${mIdx + 1}`}
                          </span>
                          <input
                            type="number"
                            min="0"
                            max="100"
                            step="0.1"
                            placeholder={`${effectiveDefaultPct}`}
                            value={val}
                            onChange={(e) =>
                              setDcMonthlyOv((prev) => ({
                                ...prev,
                                [String(mIdx)]: e.target.value,
                              }))
                            }
                            style={{
                              width: "100%",
                              padding: "3px 5px",
                              borderRadius: "4px",
                              border: "1px solid #cbd5e1",
                              fontSize: "var(--pma-text-sm, 12px)",
                              textAlign: "right",
                            }}
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
                <button
                  type="button"
                  disabled={dcSaving}
                  onClick={() => setDcOpen(false)}
                  style={{
                    padding: "5px 11px",
                    borderRadius: "5px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#334155",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={dcSaving}
                  style={{
                    padding: "5px 12px",
                    borderRadius: "5px",
                    border: "none",
                    background: "#0047AB",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    cursor: dcSaving ? "wait" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "5px",
                  }}
                >
                  {dcSaving && <Spinner size={12} color="#ffffff" />}
                  <span>Save {dcCostLabelLower}</span>
                </button>
              </div>
            </form>
          )}
        </div>
        )}

        {/* 2. Assumed Commissions (Option A) Card */}
        {showCommCard && (
          <div
            style={{
              background: "#ffffff",
              borderRadius: "8px",
              border: commissionsConfig?.enabled ? "1px solid #a7f3d0" : "1px solid #cbd5e1",
              boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                padding: "10px 14px",
                background: commissionsConfig?.enabled ? "#ecfdf5" : "#f8fafc",
                borderBottom: commOpen ? "1px solid #e2e8f0" : "none",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "10px",
                flexWrap: "wrap",
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#1e293b" }}>
                    Assumed commissions
                  </span>
                  <span
                    style={{
                      fontSize: "var(--pma-text-xs, 11px)",
                      fontWeight: 600,
                      padding: "1px 7px",
                      borderRadius: "10px",
                      background: commissionsConfig?.enabled ? "#d1fae5" : "#e2e8f0",
                      color: commissionsConfig?.enabled ? "#065f46" : "#475569",
                    }}
                  >
                    {commissionsConfig?.enabled
                      ? `${commissionsConfig.pctRevenueWithCommission}% rev @ ${commissionsConfig.commissionRatePct}%${commOverrideCount > 0 ? ` (+${commOverrideCount} monthly)` : ""}`
                      : "Off"}
                  </span>
                </div>
                <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                  {commissionsConfig?.enabled && computedCommSummary
                    ? `${activeFyLabel} total in other expenses: ${formatMoney(computedCommSummary.totalExpense)} (base ${formatMoney(computedCommSummary.baseCommission)} + employer on-costs ${formatMoney(computedCommSummary.netEmployerOnCosts)})`
                    : commissionSuggestion?.hasCommissionActuals
                      ? `Model ${activeFyLabel} commissions paid on a % of budgeted ${isIncomeMode ? "income" : "revenue"}, routed into other expenses. ${commissionSuggestion.sourceLabel}: ${commissionSuggestion.effectivePctOfRevenue}% of ${isIncomeMode ? "income" : "revenue"}.`
                      : `Model ${activeFyLabel} commissions paid on a % of budgeted revenue, routed into other expenses.`}
                </span>
              </div>

              {isAdmin && (
                <button
                  type="button"
                  onClick={() => setCommOpen((p) => !p)}
                  style={{
                    padding: "5px 10px",
                    borderRadius: "5px",
                    border: "1px solid #a7f3d0",
                    background: "#ffffff",
                    color: "#065f46",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  {commOpen ? "Close" : commissionsConfig?.enabled ? "Configure" : "Model commissions"}
                </button>
              )}
            </div>

            {commissionsConfig?.enabled && overlappingCommissionCategories.length > 0 && (
              <div
                style={{
                  padding: "8px 14px",
                  background: "#fffbeb",
                  borderTop: "1px solid #fde68a",
                  borderBottom: commOpen ? "1px solid #fde68a" : "none",
                  color: "#92400e",
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  lineHeight: 1.45,
                }}
              >
                <strong>Duplicate expense check:</strong> Manual expense{" "}
                {overlappingCommissionCategories.length === 1 ? "category" : "categories"}{" "}
                <strong>{overlappingCommissionCategories.join(", ")}</strong> also has non-zero figures in{" "}
                {activeFyLabel}. Both manual categories and assumed commissions will be included in other expenses unless zeroed.
              </div>
            )}

            {commOpen && isAdmin && (
              <form
                onSubmit={handleSaveCommissions}
                onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
                style={{ padding: "12px 14px", display: "flex", flexDirection: "column", gap: "10px" }}
              >
                {commError && (
                  <div style={{ padding: "7px 10px", borderRadius: "5px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", fontSize: "var(--pma-text-sm, 12px)" }}>
                    {commError}
                  </div>
                )}

                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#1e293b", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={commEnabled}
                    onChange={(e) => setCommEnabled(e.target.checked)}
                  />
                  <span>Include assumed commissions in {activeFyLabel} budget</span>
                </label>

                {commissionSuggestion?.hasCommissionActuals ? (
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: "8px",
                      padding: "8px 10px",
                      background: "#f0fdf4",
                      border: "1px solid #bbf7d0",
                      borderRadius: "6px",
                    }}
                  >
                    <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#166534", lineHeight: 1.45, flex: "1 1 260px" }}>
                      <strong>Suggested from {commissionSuggestion.sourceLabel}:</strong>{" "}
                      {formatMoney(commissionSuggestion.totalBaseCommission)} base commissions across{" "}
                      {formatMoney(commissionSuggestion.actualRevenueTotal)} {isIncomeMode ? "income" : "revenue"} (
                      <strong>{commissionSuggestion.effectivePctOfRevenue}% effective</strong> —{" "}
                      {commissionSuggestion.pctRevenueWithCommission}% of {isIncomeMode ? "income" : "revenue"} at{" "}
                      {commissionSuggestion.commissionRatePct}% rate, {commissionSuggestion.employeeSharePct}% employee /{" "}
                      {Math.round((100 - commissionSuggestion.employeeSharePct) * 10) / 10}% external).
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setCommEnabled(true);
                        setCommRevPct(String(commissionSuggestion.pctRevenueWithCommission));
                        setCommRatePct(String(commissionSuggestion.commissionRatePct));
                        setCommEmpSharePct(String(commissionSuggestion.employeeSharePct));
                        if (useGpMethod) {
                          setCommDelPct(String(commissionSuggestion.deliveryPct ?? 100));
                        }
                      }}
                      style={{
                        padding: "5px 10px",
                        borderRadius: "5px",
                        border: "1px solid #86efac",
                        background: "#ffffff",
                        color: "#15803d",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: "pointer",
                        whiteSpace: "nowrap",
                      }}
                    >
                      Apply suggestion
                    </button>
                  </div>
                ) : commissionSuggestion && commissionSuggestion.actualMonthsCount > 0 ? (
                  <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                    No commissions recorded in {commissionSuggestion.sourceLabel}.
                  </div>
                ) : null}

                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "10px" }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155" }}>
                    <span>Revenue with commission (%)</span>
                    <input
                      type="number"
                      min="0"
                      max="100"
                      step="0.5"
                      disabled={!commEnabled}
                      value={commRevPct}
                      onChange={(e) => setCommRevPct(e.target.value)}
                      style={{ padding: "5px 7px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)" }}
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155" }}>
                    <span>Assumed commission rate (%)</span>
                    <input
                      type="number"
                      min="0"
                      max="100"
                      step="0.25"
                      disabled={!commEnabled}
                      value={commRatePct}
                      onChange={(e) => setCommRatePct(e.target.value)}
                      style={{ padding: "5px 7px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)" }}
                    />
                  </label>

                  <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155" }}>
                    <span>Employee share (%)</span>
                    <input
                      type="number"
                      min="0"
                      max="100"
                      step="1"
                      disabled={!commEnabled}
                      value={commEmpSharePct}
                      onChange={(e) => setCommEmpSharePct(e.target.value)}
                      style={{ padding: "5px 7px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)" }}
                    />
                    <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b" }}>
                      External payee share: {extSharePreviewPct}%
                    </span>
                  </label>

                  {useGpMethod && (
                    <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155" }}>
                      <span>Delivery allocation (%)</span>
                      <input
                        type="number"
                        min="0"
                        max="100"
                        step="5"
                        disabled={!commEnabled}
                        value={commDelPct}
                        onChange={(e) => setCommDelPct(e.target.value)}
                        style={{ padding: "5px 7px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)" }}
                      />
                    </label>
                  )}
                </div>

                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      disabled={!commEnabled}
                      checked={commIncludePension}
                      onChange={(e) => setCommIncludePension(e.target.checked)}
                    />
                    <span>Include employer pension (3%) on employee commissions</span>
                  </label>

                  <button
                    type="button"
                    disabled={!commEnabled}
                    onClick={() => setCommShowMonthly((p) => !p)}
                    style={{
                      background: "none",
                      border: "none",
                      color: commEnabled ? "#065f46" : "#94a3b8",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      textDecoration: "underline",
                      cursor: commEnabled ? "pointer" : "default",
                    }}
                  >
                    {commShowMonthly ? "Hide monthly overrides" : "Monthly overrides"}
                  </button>
                </div>

                {commShowMonthly && commEnabled && (
                  <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "8px 10px" }}>
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginBottom: "6px" }}>
                      Optional monthly overrides (top: % revenue with commission, bottom: commission rate %):
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(84px, 1fr))", gap: "6px" }}>
                      {Array.from({ length: 12 }, (_, mIdx) => {
                        const mObj = commMonthlyOv?.[String(mIdx)] || {};
                        return (
                          <div key={mIdx} style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                            <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#475569", fontWeight: 600 }}>
                              {monthHeaders[mIdx] || `M${mIdx + 1}`}
                            </span>
                            <input
                              type="number"
                              min="0"
                              max="100"
                              step="0.5"
                              placeholder={`Rev ${commRevPct || 0}%`}
                              value={mObj.pctRevenueWithCommission ?? ""}
                              onChange={(e) =>
                                setCommMonthlyOv((prev) => ({
                                  ...prev,
                                  [String(mIdx)]: {
                                    ...(prev?.[String(mIdx)] || {}),
                                    pctRevenueWithCommission: e.target.value,
                                  },
                                }))
                              }
                              style={{ padding: "3px 4px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 11.5px)", textAlign: "right" }}
                            />
                            <input
                              type="number"
                              min="0"
                              max="100"
                              step="0.25"
                              placeholder={`Rate ${commRatePct || 0}%`}
                              value={mObj.commissionRatePct ?? ""}
                              onChange={(e) =>
                                setCommMonthlyOv((prev) => ({
                                  ...prev,
                                  [String(mIdx)]: {
                                    ...(prev?.[String(mIdx)] || {}),
                                    commissionRatePct: e.target.value,
                                  },
                                }))
                              }
                              style={{ padding: "3px 4px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 11.5px)", textAlign: "right" }}
                            />
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
                  <button
                    type="button"
                    disabled={commSaving}
                    onClick={() => setCommOpen(false)}
                    style={{
                      padding: "5px 11px",
                      borderRadius: "5px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#334155",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={commSaving}
                    style={{
                      padding: "5px 12px",
                      borderRadius: "5px",
                      border: "none",
                      background: "#047857",
                      color: "#ffffff",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      cursor: commSaving ? "wait" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "5px",
                    }}
                  >
                    {commSaving && <Spinner size={12} color="#ffffff" />}
                    <span>Save commissions</span>
                  </button>
                </div>
              </form>
            )}
          </div>
        )}
      </div>
      <style jsx>{`
        .budget-assumptions-grid {
          display: grid;
          grid-template-columns: 1fr;
          gap: 14px;
        }
        .budget-assumptions-grid.has-two {
          grid-template-columns: repeat(2, minmax(0, 1fr));
        }
        @media (max-width: 768px) {
          .budget-assumptions-grid,
          .budget-assumptions-grid.has-two {
            grid-template-columns: 1fr !important;
          }
        }
      `}</style>
    </div>
  );
}
