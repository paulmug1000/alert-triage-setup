import React, { useState, useMemo } from "react";
import { formatMoney as universalFormatMoney } from "../../services/deepDiveHelper";
import { isHistoricalYearObj, computeRoleHireMonthlyCost, normalizeHeaderMonthToYm } from "../../services/scenarioCashRunwayHelper";
import { CompareSelectionBadge, getCompareCellOverlayStyle } from "./PulseCompareTrigger";
import { createFigureSnapshot } from "../../services/figureComparisonHelper";

const CARD_STYLE = {
  background: "#ffffff",
  borderRadius: "10px",
  border: "1px solid #e2e8f0",
  boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
  padding: "16px 18px",
};

const INPUT_STYLE = {
  padding: "6px 10px",
  borderRadius: "6px",
  border: "1px solid #cbd5e1",
  fontSize: "var(--pma-text-sm, 12.5px)",
  color: "#0f172a",
  background: "#ffffff",
};

/**
 * Financial year slot and saved scenarios toolbar (selector, save, reset, delete).
 */
export function ScenariosSavedToolbar({
  savedScenarios = [],
  loadingScenarios = false,
  activeScenarioId = "",
  scenarioName = "",
  setScenarioName,
  scenarioDesc = "",
  setScenarioDesc,
  isPrivateScenario = false,
  setIsPrivateScenario,
  isPinnedScenario = false,
  setIsPinnedScenario,
  canManagePrivacy = false,
  savingScenario = false,
  scenarioError = "",
  isScenarioDataReady = false,
  onSelectScenario,
  onSaveScenario,
  onResetScenario,
  onDeleteScenario,
  isReadOnly = false,
  leftContent = null,
}) {
  const [showSaveForm, setShowSaveForm] = useState(false);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "10px", width: "100%" }}>
      <div
        className="scenarios-saved-row"
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "8px 12px",
          width: "100%",
        }}
      >
        {leftContent && (
          <div className="scenarios-fy-slot" style={{ display: "flex", alignItems: "center", flexShrink: 0 }}>
            {leftContent}
          </div>
        )}

        {/* Right: Saved Scenario Selector & Save/Reset/Delete Controls */}
        <div
          className="scenarios-saved-controls"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "flex-end",
            flexWrap: "wrap",
            gap: "8px 12px",
            marginLeft: "auto",
          }}
        >
          <div
            className="scenarios-saved-select-group"
            style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: "8px", flexWrap: "wrap" }}
          >
            <label htmlFor="saved-scenario-select" className="scen-saved-label" style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap" }}>
              Saved scenario
            </label>
            <select
              id="saved-scenario-select"
              className="scenarios-saved-select"
              value={activeScenarioId}
              onChange={(e) => onSelectScenario(e.target.value)}
              disabled={loadingScenarios}
              style={{ ...INPUT_STYLE, height: "32px", padding: "0 10px", minWidth: "190px", maxWidth: "240px", fontWeight: 600, boxSizing: "border-box" }}
            >
              <option value="">Baseline (unsaved)</option>
              {savedScenarios.map((sc) => (
                <option key={sc.id} value={sc.id}>
                  {sc.is_pinned ? "* " : ""}{sc.name}{sc.is_private ? " (Private)" : ""}
                </option>
              ))}
            </select>

            {!isReadOnly && (
              <button
                type="button"
                disabled={!isScenarioDataReady || savingScenario}
                onClick={() => setShowSaveForm((prev) => !prev)}
                className="scen-toolbar-btn"
                style={{
                  height: "32px",
                  padding: "0 12px",
                  borderRadius: "6px",
                  border: "1px solid #0047AB",
                  background: showSaveForm ? "#eff6ff" : "#0047AB",
                  color: showSaveForm ? "#0047AB" : "#ffffff",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  whiteSpace: "nowrap",
                  boxSizing: "border-box",
                  cursor: isScenarioDataReady && !savingScenario ? "pointer" : "not-allowed",
                  opacity: isScenarioDataReady ? 1 : 0.6,
                }}
              >
                <span className="scen-btn-desktop">{activeScenarioId ? "Save or update" : "Save scenario"}</span>
                <span className="scen-btn-mobile">Save</span>
              </button>
            )}

            {typeof onResetScenario === "function" && (
              <button
                type="button"
                onClick={onResetScenario}
                disabled={!isScenarioDataReady || savingScenario}
                title={isScenarioDataReady ? "Reset scenario inputs" : "Loading scenario data"}
                className="scen-toolbar-btn"
                style={{
                  height: "32px",
                  padding: "0 12px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  whiteSpace: "nowrap",
                  boxSizing: "border-box",
                  cursor: isScenarioDataReady && !savingScenario ? "pointer" : "not-allowed",
                  opacity: isScenarioDataReady && !savingScenario ? 1 : 0.6,
                }}
              >
                <span className="scen-btn-desktop">Reset scenario</span>
                <span className="scen-btn-mobile">Reset</span>
              </button>
            )}

            {!isReadOnly && activeScenarioId && (
              <button
                type="button"
                disabled={savingScenario}
                onClick={() => onDeleteScenario(activeScenarioId)}
                style={{
                  height: "32px",
                  padding: "0 10px",
                  borderRadius: "6px",
                  border: "1px solid #fecaca",
                  background: "#fef2f2",
                  color: "#b91c1c",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  whiteSpace: "nowrap",
                  boxSizing: "border-box",
                  cursor: savingScenario ? "not-allowed" : "pointer",
                }}
              >
                Delete
              </button>
            )}
          </div>
        </div>
      </div>

      {showSaveForm && (
        !isReadOnly ? (
        <div
          style={{
            ...CARD_STYLE,
            background: "#f8fafc",
            display: "flex",
            flexWrap: "wrap",
            gap: "12px",
            alignItems: "flex-end",
          }}
        >
          <div style={{ flex: "1 1 200px", display: "flex", flexDirection: "column", gap: "4px" }}>
            <label style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155" }}>Scenario name</label>
            <input
              type="text"
              value={scenarioName}
              onChange={(e) => setScenarioName(e.target.value)}
              placeholder="e.g. Growth case — two new hires in Q2"
              style={INPUT_STYLE}
            />
          </div>
          <div style={{ flex: "1 1 240px", display: "flex", flexDirection: "column", gap: "4px" }}>
            <label style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155" }}>Notes (optional)</label>
            <input
              type="text"
              value={scenarioDesc}
              onChange={(e) => setScenarioDesc(e.target.value)}
              placeholder="Short summary of assumptions"
              style={INPUT_STYLE}
            />
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "14px", paddingBottom: "6px", flexWrap: "wrap" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={isPinnedScenario}
                onChange={(e) => setIsPinnedScenario(e.target.checked)}
                style={{ accentColor: "#0047AB" }}
              />
              Pin scenario
            </label>
            {canManagePrivacy && (
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={isPrivateScenario}
                  onChange={(e) => setIsPrivateScenario(e.target.checked)}
                  style={{ accentColor: "#0047AB" }}
                />
                Private scenario (only visible to me and admins)
              </label>
            )}
          </div>
          <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
            {!isReadOnly && activeScenarioId && (
              <button
                type="button"
                disabled={savingScenario}
                onClick={async () => {
                  const ok = await onSaveScenario({ asNew: false });
                  if (ok) setShowSaveForm(false);
                }}
                style={{
                  padding: "7px 14px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#0047AB",
                  color: "#ffffff",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: savingScenario ? "default" : "pointer",
                }}
              >
                {savingScenario ? "Saving..." : "Update"}
              </button>
            )}
            <button
              type="button"
              disabled={savingScenario}
              onClick={async () => {
                const ok = await onSaveScenario({ asNew: true });
                if (ok) setShowSaveForm(false);
              }}
              style={{
                padding: "7px 14px",
                borderRadius: "6px",
                border: activeScenarioId ? "1px solid #0047AB" : "none",
                background: activeScenarioId ? "#ffffff" : "#0047AB",
                color: activeScenarioId ? "#0047AB" : "#ffffff",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: savingScenario ? "default" : "pointer",
              }}
            >
              {savingScenario ? "Saving..." : activeScenarioId ? "Save as new" : "Save"}
            </button>
            <button
              type="button"
              onClick={() => setShowSaveForm(false)}
              style={{
                padding: "7px 10px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#475569",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Cancel
            </button>
          </div>
        </div>
        ) : null
      )}

      {scenarioError && (
        <div
          style={{
            padding: "8px 12px",
            borderRadius: "6px",
            fontSize: "var(--pma-text-sm, 12px)",
            background: "#fef2f2",
            border: "1px solid #fecaca",
            color: "#b91c1c",
          }}
        >
          {scenarioError}
        </div>
      )}
      <style jsx>{`
        .scen-btn-mobile {
          display: none;
        }
        @media (max-width: 640px) {
          .scen-saved-label {
            position: absolute;
            width: 1px;
            height: 1px;
            padding: 0;
            margin: -1px;
            overflow: hidden;
            clip: rect(0, 0, 0, 0);
            border: 0;
          }
          .scen-btn-desktop {
            display: none !important;
          }
          .scen-btn-mobile {
            display: inline !important;
          }
          .scenarios-saved-row {
            flex-wrap: nowrap !important;
            gap: 6px !important;
          }
          .scenarios-saved-controls {
            flex: 1 1 auto !important;
            min-width: 0 !important;
            margin-left: 0 !important;
            justify-content: flex-end !important;
            gap: 5px !important;
          }
          .scenarios-saved-select-group {
            width: 100% !important;
            flex-wrap: nowrap !important;
            justify-content: flex-end !important;
            gap: 5px !important;
          }
          .scenarios-saved-select {
            min-width: 0 !important;
            max-width: none !important;
            width: auto !important;
            flex: 1 1 0% !important;
            padding: 0 6px !important;
            font-size: 12px !important;
          }
          .scen-toolbar-btn {
            padding: 0 8px !important;
            font-size: 11.5px !important;
          }
        }
      `}</style>
    </div>
  );
}

/**
 * Collapsible multi-year planners for Roles/Hires (hidden when `isSenior`) & Recurring Adjustments.
 */
export function ScenariosMultiYearPlanners({
  years = [],
  roleHires = [],
  setRoleHires,
  recurringAdjustments = [],
  setRecurringAdjustments,
  isSenior = false,
  isReadOnly = false,
  isYear0 = false,
  isScenarioDataReady = false,
  currencySymbol = "£",
  thousandsSeparator = ",",
  showAddlPassthroughRow = false,
  isIncomeMode = false,
}) {
  const [openHires, setOpenHires] = useState(false);
  const [openRec, setOpenRec] = useState(false);

  const monthOptions = useMemo(() => {
    const out = [];
    years.forEach((yr, yIdx) => {
      if (isHistoricalYearObj(yr, yIdx)) return;
      for (const lbl of yr.headerMonths || []) {
        const ym = normalizeHeaderMonthToYm(lbl);
        if (ym) out.push({ ym, label: `${lbl} (${yr.fyLabel || ""})` });
      }
    });
    return out;
  }, [years]);

  const defaultStartYm = monthOptions[0]?.ym || "";
  const fmtMoney = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);

  const plannerDisabled = isReadOnly || isYear0 || !isScenarioDataReady;
  const addRole = () => {
    setRoleHires((prev) => [
      ...prev,
      {
        id: `role_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        title: "New hire",
        category: "delivery",
        annualSalary: 50000,
        headcount: 1,
        employerNicPct: 13.8,
        employerPensionPct: 3,
        startYm: defaultStartYm,
        endYm: "",
        enabled: true,
      },
    ]);
    setOpenHires(true);
  };

  const addRecurring = () => {
    setRecurringAdjustments((prev) => [
      ...prev,
      {
        id: `rec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        label: "Recurring adjustment",
        category: "rev",
        monthlyAmount: 0,
        startYm: defaultStartYm,
        endYm: "",
        enabled: true,
      },
    ]);
    setOpenRec(true);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
      {!isSenior && (
        <div className="scenarios-planner-card" style={CARD_STYLE}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={() => setOpenHires((p) => !p)}
              style={{
                background: "transparent",
                border: "none",
                padding: 0,
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                gap: "8px",
                color: "#0047AB",
                fontWeight: 700,
                fontSize: "var(--pma-text-md, 14px)",
              }}
            >
              <span>{openHires ? "▾" : "▸"}</span>
              <span>Role and hire planner</span>
              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b" }}>
                ({roleHires.length} {roleHires.length === 1 ? "role" : "roles"})
              </span>
            </button>
            <button
              type="button"
              disabled={isReadOnly || isYear0 || !isScenarioDataReady}
              onClick={addRole}
              style={{
                padding: "5px 12px",
                borderRadius: "6px",
                border: "1px solid #0047AB",
                background: "#ffffff",
                color: "#0047AB",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: isReadOnly || isYear0 || !isScenarioDataReady ? "not-allowed" : "pointer",
                opacity: isReadOnly || isYear0 || !isScenarioDataReady ? 0.5 : 1,
              }}
            >
              + Add planned role
            </button>
          </div>

          {openHires && (
            <div style={{ marginTop: "12px" }}>
              {roleHires.length === 0 ? (
                <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", padding: "8px 0" }}>
                  No planned roles yet. Add a role to model multi-year salary, employer NIC (13.8%), and pension (3%) costs across P&L and cashflow.
                </div>
              ) : (
                <>
                  <div className="scen-planner-desktop-table" style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
                    <table style={{ width: "100%", minWidth: "820px", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                      <thead>
                        <tr style={{ background: "#f8fafc", borderBottom: "1px solid #cbd5e1", color: "#475569", textAlign: "left" }}>
                          <th style={{ padding: "8px" }}>Role title</th>
                          <th style={{ padding: "8px" }}>Team</th>
                          <th style={{ padding: "8px", textAlign: "right" }}>Annual salary</th>
                          <th style={{ padding: "8px", textAlign: "right" }}>Headcount</th>
                          <th style={{ padding: "8px", textAlign: "right" }}>NIC %</th>
                          <th style={{ padding: "8px", textAlign: "right" }}>Pension %</th>
                          <th style={{ padding: "8px" }}>Start month</th>
                          <th style={{ padding: "8px" }}>End month</th>
                          <th style={{ padding: "8px", textAlign: "right" }}>Monthly cost</th>
                          <th style={{ padding: "8px" }}></th>
                        </tr>
                      </thead>
                      <tbody>
                        {roleHires.map((h) => {
                          const upd = (patch) =>
                            setRoleHires((prev) => prev.map((x) => (x.id === h.id ? { ...x, ...patch } : x)));
                          return (
                            <tr key={h.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                              <td style={{ padding: "6px 8px" }}>
                                <input
                                  type="text"
                                  value={h.title}
                                  disabled={plannerDisabled}
                                  onChange={(e) => upd({ title: e.target.value })}
                                  style={{ ...INPUT_STYLE, width: "150px" }}
                                />
                              </td>
                              <td style={{ padding: "6px 8px" }}>
                                <select
                                  value={h.category}
                                  disabled={plannerDisabled}
                                  onChange={(e) => upd({ category: e.target.value })}
                                  style={INPUT_STYLE}
                                >
                                  <option value="delivery">Delivery staff</option>
                                  <option value="overhead">Non-delivery staff</option>
                                </select>
                              </td>
                              <td style={{ padding: "6px 8px", textAlign: "right" }}>
                                <input
                                  type="number"
                                  value={h.annualSalary}
                                  disabled={plannerDisabled}
                                  onChange={(e) => upd({ annualSalary: Number(e.target.value) || 0 })}
                                  style={{ ...INPUT_STYLE, width: "92px", textAlign: "right" }}
                                />
                              </td>
                              <td style={{ padding: "6px 8px", textAlign: "right" }}>
                                <input
                                  type="number"
                                  min="0"
                                  step="0.5"
                                  value={h.headcount}
                                  disabled={plannerDisabled}
                                  onChange={(e) => upd({ headcount: Number(e.target.value) || 0 })}
                                  style={{ ...INPUT_STYLE, width: "60px", textAlign: "right" }}
                                />
                              </td>
                              <td style={{ padding: "6px 8px", textAlign: "right" }}>
                                <input
                                  type="number"
                                  step="0.1"
                                  value={h.employerNicPct}
                                  disabled={plannerDisabled}
                                  onChange={(e) => upd({ employerNicPct: Number(e.target.value) || 0 })}
                                  style={{ ...INPUT_STYLE, width: "64px", textAlign: "right" }}
                                />
                              </td>
                              <td style={{ padding: "6px 8px", textAlign: "right" }}>
                                <input
                                  type="number"
                                  step="0.1"
                                  value={h.employerPensionPct}
                                  disabled={plannerDisabled}
                                  onChange={(e) => upd({ employerPensionPct: Number(e.target.value) || 0 })}
                                  style={{ ...INPUT_STYLE, width: "64px", textAlign: "right" }}
                                />
                              </td>
                              <td style={{ padding: "6px 8px" }}>
                                <select
                                  value={h.startYm}
                                  disabled={plannerDisabled}
                                  onChange={(e) => upd({ startYm: e.target.value })}
                                  style={INPUT_STYLE}
                                >
                                  {monthOptions.map((mo) => (
                                    <option key={mo.ym} value={mo.ym}>{mo.label}</option>
                                  ))}
                                </select>
                              </td>
                              <td style={{ padding: "6px 8px" }}>
                                <select
                                  value={h.endYm}
                                  disabled={plannerDisabled}
                                  onChange={(e) => upd({ endYm: e.target.value })}
                                  style={INPUT_STYLE}
                                >
                                  <option value="">Ongoing</option>
                                  {monthOptions.map((mo) => (
                                    <option key={mo.ym} value={mo.ym}>{mo.label}</option>
                                  ))}
                                </select>
                              </td>
                              <td style={{ padding: "6px 8px", textAlign: "right", fontWeight: 700, color: "#0047AB" }}>
                                {fmtMoney(computeRoleHireMonthlyCost(h))}
                              </td>
                              <td style={{ padding: "6px 8px", textAlign: "right" }}>
                                <button
                                  type="button"
                                  disabled={plannerDisabled}
                                  onClick={() => setRoleHires((prev) => prev.filter((x) => x.id !== h.id))}
                                  style={{
                                    border: "none",
                                    background: "transparent",
                                    color: "#b91c1c",
                                    fontSize: "var(--pma-text-sm, 12px)",
                                    fontWeight: 600,
                                    cursor: plannerDisabled ? "not-allowed" : "pointer",
                                    opacity: plannerDisabled ? 0.45 : 1,
                                  }}
                                >
                                  Remove
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <div className="scen-planner-mobile-list">
                    {roleHires.map((h) => {
                      const upd = (patch) =>
                        setRoleHires((prev) => prev.map((x) => (x.id === h.id ? { ...x, ...patch } : x)));
                      return (
                        <div
                          key={`m_${h.id}`}
                          style={{
                            padding: "10px",
                            borderRadius: "8px",
                            border: "1px solid #e2e8f0",
                            background: "#f8fafc",
                            display: "flex",
                            flexDirection: "column",
                            gap: "8px",
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                            <input
                              type="text"
                              value={h.title}
                              disabled={plannerDisabled}
                              onChange={(e) => upd({ title: e.target.value })}
                              aria-label="Role title"
                              style={{ ...INPUT_STYLE, flex: 1, minWidth: 0, fontWeight: 600 }}
                            />
                            <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0047AB", whiteSpace: "nowrap" }}>
                              {fmtMoney(computeRoleHireMonthlyCost(h))}/m
                            </span>
                          </div>
                          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                            <label style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                              <span>Team</span>
                              <select disabled={plannerDisabled} value={h.category} onChange={(e) => upd({ category: e.target.value })} style={{ ...INPUT_STYLE, width: "100%" }}>
                                <option value="delivery">Delivery staff</option>
                                <option value="overhead">Non-delivery staff</option>
                              </select>
                            </label>
                            <label style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                              <span>Annual salary</span>
                              <input disabled={plannerDisabled} type="number" value={h.annualSalary} onChange={(e) => upd({ annualSalary: Number(e.target.value) || 0 })} style={{ ...INPUT_STYLE, width: "100%" }} />
                            </label>
                            <label style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                              <span>Headcount</span>
                              <input disabled={plannerDisabled} type="number" min="0" step="0.5" value={h.headcount} onChange={(e) => upd({ headcount: Number(e.target.value) || 0 })} style={{ ...INPUT_STYLE, width: "100%" }} />
                            </label>
                            <label style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                              <span>NIC % / Pension %</span>
                              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "4px" }}>
                                <input disabled={plannerDisabled} type="number" step="0.1" value={h.employerNicPct} onChange={(e) => upd({ employerNicPct: Number(e.target.value) || 0 })} style={{ ...INPUT_STYLE, width: "100%", padding: "6px" }} />
                                <input disabled={plannerDisabled} type="number" step="0.1" value={h.employerPensionPct} onChange={(e) => upd({ employerPensionPct: Number(e.target.value) || 0 })} style={{ ...INPUT_STYLE, width: "100%", padding: "6px" }} />
                              </div>
                            </label>
                            <label style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                              <span>Start month</span>
                              <select disabled={plannerDisabled} value={h.startYm} onChange={(e) => upd({ startYm: e.target.value })} style={{ ...INPUT_STYLE, width: "100%" }}>
                                {monthOptions.map((mo) => (
                                  <option key={mo.ym} value={mo.ym}>{mo.label}</option>
                                ))}
                              </select>
                            </label>
                            <label style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                              <span>End month</span>
                              <select disabled={plannerDisabled} value={h.endYm} onChange={(e) => upd({ endYm: e.target.value })} style={{ ...INPUT_STYLE, width: "100%" }}>
                                <option value="">Ongoing</option>
                                {monthOptions.map((mo) => (
                                  <option key={mo.ym} value={mo.ym}>{mo.label}</option>
                                ))}
                              </select>
                            </label>
                          </div>
                          <div style={{ display: "flex", justifyContent: "flex-end" }}>
                            <button
                              type="button"
                              disabled={plannerDisabled}
                              onClick={() => setRoleHires((prev) => prev.filter((x) => x.id !== h.id))}
                              style={{ border: "none", background: "transparent", color: "#b91c1c", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, cursor: plannerDisabled ? "not-allowed" : "pointer", opacity: plannerDisabled ? 0.45 : 1, padding: 0 }}
                            >
                              Remove
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Recurring Multi-Year Adjustments */}
      <div className="scenarios-planner-card" style={CARD_STYLE}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={() => setOpenRec((p) => !p)}
            style={{
              background: "transparent",
              border: "none",
              padding: 0,
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              gap: "8px",
              color: "#0047AB",
              fontWeight: 700,
              fontSize: "var(--pma-text-md, 14px)",
            }}
          >
            <span>{openRec ? "▾" : "▸"}</span>
            <span>Recurring adjustments</span>
            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b" }}>
              ({recurringAdjustments.length} {recurringAdjustments.length === 1 ? "item" : "items"})
            </span>
          </button>
          <button
            type="button"
            disabled={isReadOnly || isYear0 || !isScenarioDataReady}
            onClick={addRecurring}
            style={{
              padding: "5px 12px",
              borderRadius: "6px",
              border: "1px solid #0047AB",
              background: "#ffffff",
              color: "#0047AB",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              cursor: isReadOnly || isYear0 || !isScenarioDataReady ? "not-allowed" : "pointer",
              opacity: isReadOnly || isYear0 || !isScenarioDataReady ? 0.5 : 1,
            }}
          >
            + Add recurring adjustment
          </button>
        </div>

        {openRec && (
          <div style={{ marginTop: "12px" }}>
            {recurringAdjustments.length === 0 ? (
              <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", padding: "8px 0" }}>
                No recurring items yet. Add recurring revenue or expense changes spanning multiple months or financial years.
              </div>
            ) : (
              <>
                <div className="scen-planner-desktop-table" style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
                  <table style={{ width: "100%", minWidth: "700px", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                    <thead>
                      <tr style={{ background: "#f8fafc", borderBottom: "1px solid #cbd5e1", color: "#475569", textAlign: "left" }}>
                        <th style={{ padding: "8px" }}>Description</th>
                        <th style={{ padding: "8px" }}>Category</th>
                        <th style={{ padding: "8px", textAlign: "right" }}>Monthly amount</th>
                        <th style={{ padding: "8px" }}>Start month</th>
                        <th style={{ padding: "8px" }}>End month</th>
                        <th style={{ padding: "8px" }}></th>
                      </tr>
                    </thead>
                    <tbody>
                      {recurringAdjustments
                        .filter((r) => !isSenior || (r.category !== "delStaff" && r.category !== "nonDelStaff"))
                        .map((r) => {
                          const upd = (patch) =>
                            setRecurringAdjustments((prev) => prev.map((x) => (x.id === r.id ? { ...x, ...patch } : x)));
                          return (
                            <tr key={r.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                              <td style={{ padding: "6px 8px" }}>
                                <input
                                  type="text"
                                  value={r.label}
                                  disabled={plannerDisabled}
                                  onChange={(e) => upd({ label: e.target.value })}
                                  style={{ ...INPUT_STYLE, width: "180px" }}
                                />
                              </td>
                              <td style={{ padding: "6px 8px" }}>
                                <select
                                  value={r.category}
                                  disabled={plannerDisabled}
                                  onChange={(e) => upd({ category: e.target.value })}
                                  style={INPUT_STYLE}
                                >
                                  <option value="rev">{isIncomeMode ? "Confirmed income" : "Confirmed revenue"}</option>
                                  {(showAddlPassthroughRow || r.category === "passthrough") && <option value="passthrough">Direct pass-through costs</option>}
                                  <option value="delExp">Other expenses - delivery</option>
                                  <option value="nonDelExp">Other expenses - non-delivery</option>
                                  {!isSenior && <option value="delStaff">Staff costs - delivery</option>}
                                  {!isSenior && <option value="nonDelStaff">Staff costs - non-delivery</option>}
                                </select>
                              </td>
                              <td style={{ padding: "6px 8px", textAlign: "right" }}>
                                <input
                                  type="number"
                                  value={r.monthlyAmount}
                                  disabled={plannerDisabled}
                                  onChange={(e) => upd({ monthlyAmount: Number(e.target.value) || 0 })}
                                  style={{ ...INPUT_STYLE, width: "105px", textAlign: "right" }}
                                />
                              </td>
                              <td style={{ padding: "6px 8px" }}>
                                <select
                                  value={r.startYm}
                                  disabled={plannerDisabled}
                                  onChange={(e) => upd({ startYm: e.target.value })}
                                  style={INPUT_STYLE}
                                >
                                  {monthOptions.map((mo) => (
                                    <option key={mo.ym} value={mo.ym}>{mo.label}</option>
                                  ))}
                                </select>
                              </td>
                              <td style={{ padding: "6px 8px" }}>
                                <select
                                  value={r.endYm}
                                  disabled={plannerDisabled}
                                  onChange={(e) => upd({ endYm: e.target.value })}
                                  style={INPUT_STYLE}
                                >
                                  <option value="">Ongoing</option>
                                  {monthOptions.map((mo) => (
                                    <option key={mo.ym} value={mo.ym}>{mo.label}</option>
                                  ))}
                                </select>
                              </td>
                              <td style={{ padding: "6px 8px", textAlign: "right" }}>
                                <button
                                  type="button"
                                  disabled={plannerDisabled}
                                  onClick={() => setRecurringAdjustments((prev) => prev.filter((x) => x.id !== r.id))}
                                  style={{
                                    border: "none",
                                    background: "transparent",
                                    color: "#b91c1c",
                                    fontSize: "var(--pma-text-sm, 12px)",
                                    fontWeight: 600,
                                    cursor: plannerDisabled ? "not-allowed" : "pointer",
                                    opacity: plannerDisabled ? 0.45 : 1,
                                  }}
                                >
                                  Remove
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                    </tbody>
                  </table>
                </div>
                <div className="scen-planner-mobile-list">
                  {recurringAdjustments
                    .filter((r) => !isSenior || (r.category !== "delStaff" && r.category !== "nonDelStaff"))
                    .map((r) => {
                      const upd = (patch) =>
                        setRecurringAdjustments((prev) => prev.map((x) => (x.id === r.id ? { ...x, ...patch } : x)));
                      return (
                        <div
                          key={`m_${r.id}`}
                          style={{
                            padding: "10px",
                            borderRadius: "8px",
                            border: "1px solid #e2e8f0",
                            background: "#f8fafc",
                            display: "flex",
                            flexDirection: "column",
                            gap: "8px",
                          }}
                        >
                          <input
                            type="text"
                            value={r.label}
                            disabled={plannerDisabled}
                            onChange={(e) => upd({ label: e.target.value })}
                            aria-label="Adjustment description"
                            style={{ ...INPUT_STYLE, width: "100%", fontWeight: 600 }}
                          />
                          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                            <label style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                              <span>Category</span>
                              <select disabled={plannerDisabled} value={r.category} onChange={(e) => upd({ category: e.target.value })} style={{ ...INPUT_STYLE, width: "100%" }}>
                                <option value="rev">{isIncomeMode ? "Confirmed income" : "Confirmed revenue"}</option>
                                {(showAddlPassthroughRow || r.category === "passthrough") && <option value="passthrough">Direct pass-through costs</option>}
                                <option value="delExp">Other expenses - delivery</option>
                                <option value="nonDelExp">Other expenses - non-delivery</option>
                                {!isSenior && <option value="delStaff">Staff costs - delivery</option>}
                                {!isSenior && <option value="nonDelStaff">Staff costs - non-delivery</option>}
                              </select>
                            </label>
                            <label style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                              <span>Monthly amount</span>
                              <input disabled={plannerDisabled} type="number" value={r.monthlyAmount} onChange={(e) => upd({ monthlyAmount: Number(e.target.value) || 0 })} style={{ ...INPUT_STYLE, width: "100%" }} />
                            </label>
                            <label style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                              <span>Start month</span>
                              <select disabled={plannerDisabled} value={r.startYm} onChange={(e) => upd({ startYm: e.target.value })} style={{ ...INPUT_STYLE, width: "100%" }}>
                                {monthOptions.map((mo) => (
                                  <option key={mo.ym} value={mo.ym}>{mo.label}</option>
                                ))}
                              </select>
                            </label>
                            <label style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                              <span>End month</span>
                              <select disabled={plannerDisabled} value={r.endYm} onChange={(e) => upd({ endYm: e.target.value })} style={{ ...INPUT_STYLE, width: "100%" }}>
                                <option value="">Ongoing</option>
                                {monthOptions.map((mo) => (
                                  <option key={mo.ym} value={mo.ym}>{mo.label}</option>
                                ))}
                              </select>
                            </label>
                          </div>
                          <div style={{ display: "flex", justifyContent: "flex-end" }}>
                            <button
                              type="button"
                              disabled={plannerDisabled}
                              onClick={() => setRecurringAdjustments((prev) => prev.filter((x) => x.id !== r.id))}
                              style={{ border: "none", background: "transparent", color: "#b91c1c", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, cursor: plannerDisabled ? "not-allowed" : "pointer", opacity: plannerDisabled ? 0.45 : 1, padding: 0 }}
                            >
                              Remove
                            </button>
                          </div>
                        </div>
                      );
                    })}
                </div>
              </>
            )}
          </div>
        )}
      </div>
      <style jsx>{`
        .scen-planner-mobile-list {
          display: none;
        }
        @media (max-width: 768px) {
          .scen-planner-desktop-table {
            display: none !important;
          }
          .scen-planner-mobile-list {
            display: flex !important;
            flex-direction: column;
            gap: 10px;
          }
        }
        @media (max-width: 640px) {
          .scenarios-planner-card {
            padding: 12px !important;
          }
        }
      `}</style>
    </div>
  );
}

/**
 * Multi-Year Monthly Cash Runway Chart & Adjusted Cashflow Forecast Table.
 */
export function ScenariosCashRunwayPanel({
  cashRunway,
  loadingCash = false,
  revCashLagMonths = 1,
  setRevCashLagMonths,
  includePipelineInCash = true,
  setIncludePipelineInCash,
  includeNbInCash = false,
  setIncludeNbInCash,
  showNBToFind = true,
  currencySymbol = "£",
  thousandsSeparator = ",",
  scenarioName = "",
  scenarioSignature = "unsaved",
  compareApi = null,
  isSenior = false,
}) {
  const fmtMoney = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);
  const months = useMemo(() => cashRunway?.months || [], [cashRunway?.months]);
  const summary = cashRunway?.summary || {};

  const svgGeom = useMemo(() => {
    if (months.length === 0) return null;
    const w = 960;
    const h = 260;
    const padL = 72;
    const padR = 20;
    const padT = 20;
    const padB = 34;
    const allVals = [0];
    months.forEach((m) => {
      allVals.push(m.baselineClosing, m.scenarioClosing);
    });
    const minV = Math.min(...allVals);
    const maxV = Math.max(...allVals);
    const span = Math.max(1000, maxV - minV);
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const toX = (i) => padL + (months.length > 1 ? (i / (months.length - 1)) * plotW : plotW / 2);
    const toY = (v) => padT + ((maxV - v) / span) * plotH;

    const basePts = months.map((m, i) => `${toX(i).toFixed(1)},${toY(m.baselineClosing).toFixed(1)}`).join(" ");
    const scenPts = months.map((m, i) => `${toX(i).toFixed(1)},${toY(m.scenarioClosing).toFixed(1)}`).join(" ");
    const zeroY = toY(0);

    const xTicks = [];
    let lastLabeledX = -Infinity;
    months.forEach((m, i) => {
      const x = toX(i);
      if (i === 0) {
        xTicks.push({ key: m.globalIdx ?? i, x, label: m.label, showLabel: true, anchor: "middle" });
        lastLabeledX = x;
      } else if (m.mIdx === 0) {
        const showLabel = x - lastLabeledX >= 48;
        if (showLabel) lastLabeledX = x;
        xTicks.push({ key: m.globalIdx ?? i, x, label: m.label, showLabel, anchor: "middle" });
      }
    });
    if (months.length > 1) {
      const lastM = months[months.length - 1];
      const lastX = toX(months.length - 1);
      if (lastX - lastLabeledX >= 56) {
        xTicks.push({ key: `end_${lastM.globalIdx ?? months.length - 1}`, x: lastX, label: lastM.label, showLabel: true, anchor: "end" });
      }
    }

    return { w, h, padL, padR, plotW, zeroY, minV, maxV, basePts, scenPts, toX, toY, xTicks };
  }, [months]);

  const runwayTimelines = useMemo(() => {
    if (months.length === 0) return null;
    const baseMonths = months.map((m, tIdx) => {
      const baseNet = Math.round(m.baselineNet || (tIdx > 0 ? m.baselineClosing - months[tIdx - 1].baselineClosing : 0));
      const baseOpen = Math.round(m.baselineOpening ?? (m.baselineClosing - baseNet));
      const baseLines =
        Math.abs(baseNet) >= 1
          ? [
            {
              key: "baseline_cash_flow",
              label: baseNet >= 0 ? "Baseline forecast net inflow" : "Baseline forecast net outflow",
              amount: baseNet,
              entities: [],
            },
          ]
          : [];
      return {
        monthIdx: tIdx,
        periodLabel: m.label,
        opening: baseOpen,
        net: baseNet,
        closing: m.baselineClosing,
        lines: baseLines,
      };
    });

    const scenMonths = months.map((m, tIdx) => {
      const baseNet = Math.round(m.baselineNet || (tIdx > 0 ? m.baselineClosing - months[tIdx - 1].baselineClosing : 0));
      const lines = [];
      if (Math.abs(baseNet) >= 1) {
        lines.push({
          key: "baseline_cash_flow",
          label: baseNet >= 0 ? "Baseline forecast net inflow" : "Baseline forecast net outflow",
          amount: baseNet,
          entities: [],
        });
      }
      if (!m.isActual) {
        const revDelta = Math.round(m.revCashInDelta || 0);
        const staffDelta = -Math.round(m.staffCashOutDelta || 0);
        const expDelta = -Math.round(m.expCashOutDelta || 0);
        const vatDelta = Math.round(m.vatCashDelta || 0);
        const corpTaxDelta = Math.round(m.corpTaxCashDelta || 0);
        if (Math.abs(revDelta) >= 1) lines.push({ key: "scen_rev_cash", label: "Scenario revenue cash delta", amount: revDelta, entities: [] });
        if (isSenior) {
          const combinedStaffExp = staffDelta + expDelta;
          if (Math.abs(combinedStaffExp) >= 1) {
            lines.push({ key: "scen_staff_exp_cash", label: "Scenario staff & expense cash delta", amount: combinedStaffExp, entities: [] });
          }
        } else {
          if (Math.abs(staffDelta) >= 1) lines.push({ key: "scen_staff_cash", label: "Scenario staff cost delta", amount: staffDelta, entities: [] });
          if (Math.abs(expDelta) >= 1) lines.push({ key: "scen_exp_cash", label: "Scenario expense cash delta", amount: expDelta, entities: [] });
        }
        if (Math.abs(vatDelta) >= 1) lines.push({ key: "scen_vat_cash", label: "Scenario VAT cash delta", amount: vatDelta, entities: [] });
        if (Math.abs(corpTaxDelta) >= 1) lines.push({ key: "scen_ct_cash", label: "Scenario corporation tax delta", amount: corpTaxDelta, entities: [] });
      }
      const scenNet = Math.round(m.scenarioNet ?? (baseNet + (m.cashDelta || 0)));
      const scenOpen = Math.round(m.scenarioOpening ?? (m.scenarioClosing - scenNet));
      return {
        monthIdx: tIdx,
        periodLabel: m.label,
        opening: scenOpen,
        net: scenNet,
        closing: m.scenarioClosing,
        lines,
      };
    });

    return {
      base: { sectionKey: "runway_base", months: baseMonths },
      scen: { sectionKey: "runway_scen", months: scenMonths },
    };
  }, [months, isSenior]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
      {/* Controls & KPI Summary */}
      <div className="scenarios-runway-card" style={CARD_STYLE}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px", marginBottom: "14px" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, color: "#0047AB" }}>
              Cashflow forecast
            </h3>
            <p className="scen-runway-desc" style={{ margin: "3px 0 0", fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
              Baseline cash reflects the cashflow forecast (excluding NB to find). Scenario deltas include collection lag on revenue, payroll, supplier and direct costs (+VAT), quarterly VAT settlements, and corporation tax.
            </p>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155", fontWeight: 600 }}>
              Revenue cash lag
              <select
                value={revCashLagMonths}
                onChange={(e) => setRevCashLagMonths(Number(e.target.value))}
                style={INPUT_STYLE}
              >
                <option value={0}>Same month</option>
                <option value={1}>+1 month (default)</option>
                <option value={2}>+2 months</option>
                <option value={3}>+3 months</option>
              </select>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={includePipelineInCash}
                onChange={(e) => setIncludePipelineInCash(e.target.checked)}
                style={{ accentColor: "#0047AB" }}
              />
              Include pipeline in baseline cash
            </label>
            {showNBToFind && typeof setIncludeNbInCash === "function" && (
              <label
                style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155", cursor: "pointer" }}
                title="Add checked NB to find months (net of direct costs, VAT, and corporation tax) into scenario cash. Baseline cash never includes NB to find."
              >
                <input
                  type="checkbox"
                  checked={Boolean(includeNbInCash)}
                  onChange={(e) => setIncludeNbInCash(e.target.checked)}
                  style={{ accentColor: "#0047AB" }}
                />
                Include NB to find in scenario cash
              </label>
            )}
          </div>
        </div>

        {loadingCash && (
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginBottom: "10px" }}>
            Loading baseline cash schedule...
          </div>
        )}

        <div
          className="scenarios-runway-kpis"
          style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: "10px", marginBottom: "14px" }}
        >
          <div style={{ padding: "7px 11px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#f8fafc" }}>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#64748b" }}>Ending scenario cash</div>
            <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: 800, color: summary.endScenarioCash < 0 ? "#b91c1c" : "#0f172a", marginTop: "1px", lineHeight: 1.2 }}>
              {fmtMoney(summary.endScenarioCash || 0)}
            </div>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: (summary.deltaEndCash || 0) >= 0 ? "#047857" : "#b91c1c" }}>
              {(summary.deltaEndCash || 0) >= 0 ? "+" : ""}{fmtMoney(summary.deltaEndCash || 0)} vs baseline
            </div>
          </div>

          <div style={{ padding: "7px 11px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#f8fafc" }}>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#64748b" }}>Lowest cash point</div>
            <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: 800, color: summary.minScenarioCash < 0 ? "#b91c1c" : "#0f172a", marginTop: "1px", lineHeight: 1.2 }}>
              {fmtMoney(summary.minScenarioCash || 0)}
            </div>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>{summary.minCashMonth || "—"}</div>
          </div>

          <div style={{ padding: "7px 11px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#f8fafc" }}>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#64748b" }}>Cash runway</div>
            <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: 800, color: summary.zeroCashMonth ? "#b91c1c" : "#047857", marginTop: "1px", lineHeight: 1.2 }}>
              {summary.zeroCashMonth ? `${summary.runwayMonths} months` : `Full horizon (${summary.horizonMonths || 0}m)`}
            </div>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>
              {summary.zeroCashMonth ? `Goes negative in ${summary.zeroCashMonth}` : "Remains positive throughout"}
            </div>
          </div>

          <div style={{ padding: "7px 11px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#f8fafc" }}>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#64748b" }}>Baseline ending cash</div>
            <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: 800, color: "#0f172a", marginTop: "1px", lineHeight: 1.2 }}>
              {fmtMoney(summary.endBaselineCash || 0)}
            </div>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>Unadjusted forecast closing</div>
          </div>
        </div>

        {/* SVG Chart */}
        {svgGeom && (
          <div style={{ overflowX: "auto" }}>
            <svg viewBox={`0 0 ${svgGeom.w} ${svgGeom.h}`} style={{ width: "100%", height: "250px", display: "block" }}>
              <line x1={svgGeom.padL} x2={svgGeom.w - svgGeom.padR} y1={svgGeom.zeroY} y2={svgGeom.zeroY} stroke="#ef4444" strokeDasharray="4 4" strokeWidth="1.2" />
              <text x={svgGeom.padL - 8} y={svgGeom.zeroY + 4} textAnchor="end" fontSize="10" fill="#dc2626">{currencySymbol}0</text>
              <text x={svgGeom.padL - 8} y={24} textAnchor="end" fontSize="10" fill="#64748b">{fmtMoney(svgGeom.maxV)}</text>
              <text x={svgGeom.padL - 8} y={svgGeom.h - 34} textAnchor="end" fontSize="10" fill="#64748b">{fmtMoney(svgGeom.minV)}</text>

              <polyline fill="none" stroke="#94a3b8" strokeWidth="2" strokeDasharray="5 4" points={svgGeom.basePts} />
              <polyline fill="none" stroke="#0047AB" strokeWidth="2.6" points={svgGeom.scenPts} />

              {svgGeom.xTicks.map((t) => (
                <g key={t.key}>
                  <line x1={t.x} x2={t.x} y1={16} y2={svgGeom.h - 32} stroke="#e2e8f0" strokeWidth="1" />
                  {t.showLabel && (
                    <text x={t.x} y={svgGeom.h - 14} textAnchor={t.anchor} fontSize="10" fill="#475569">{t.label}</text>
                  )}
                </g>
              ))}
            </svg>
            <div
              className="scenarios-runway-legend"
              style={{ display: "flex", flexWrap: "wrap", gap: "6px 14px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569", justifyContent: "center", marginTop: "4px" }}
            >
              <span>— <strong style={{ color: "#0047AB" }}>Scenario closing balance</strong></span>
              <span>- - <strong style={{ color: "#64748b" }}>Baseline closing balance</strong></span>
              <span>- - <strong style={{ color: "#dc2626" }}>Zero cash line</strong></span>
            </div>
          </div>
        )}
      </div>

      {/* Adjusted Cashflow Forecast Table */}
      <div className="scenarios-runway-card" style={CARD_STYLE}>
        <h4 style={{ margin: "0 0 10px", fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: "#0f172a" }}>
          Adjusted cashflow forecast
        </h4>
        <div
          className="scenarios-runway-scroll"
          style={{ overflowX: "auto", maxHeight: "420px", WebkitOverflowScrolling: "touch" }}
        >
          <table style={{ width: "100%", minWidth: "740px", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
            <thead>
              <tr style={{ background: "#0047AB", color: "#ffffff", position: "sticky", top: 0, zIndex: 3 }}>
                <th style={{ padding: "8px 10px", textAlign: "left", position: "sticky", left: 0, zIndex: 4, background: "#0047AB", borderRight: "1px solid rgba(255,255,255,0.2)" }}>Month</th>
                <th style={{ padding: "8px 10px", textAlign: "right" }}>Baseline closing</th>
                <th style={{ padding: "8px 10px", textAlign: "right" }}>Rev cash delta</th>
                <th style={{ padding: "8px 10px", textAlign: "right" }}>Staff & exp delta</th>
                <th style={{ padding: "8px 10px", textAlign: "right" }}>Tax & VAT delta</th>
                <th style={{ padding: "8px 10px", textAlign: "right" }}>Scenario closing</th>
              </tr>
            </thead>
            <tbody>
              {months.length === 0 ? (
                <tr>
                  <td colSpan={6} style={{ padding: "14px 10px", textAlign: "center", color: "#64748b" }}>
                    No forecast months available from the current month onward.
                  </td>
                </tr>
              ) : months.map((m, tIdx) => {
                const costDelta = -(m.staffCashOutDelta + m.expCashOutDelta);
                const taxDelta = m.vatCashDelta + m.corpTaxCashDelta;
                const cleanScenName = String(scenarioName || "").trim();
                const makeRunwayCell = (colLabel, valNum, dispText, extraStyle = {}, isBoldVal = false) => {
                  const isBaseClosing = colLabel === "Baseline closing";
                  const isScenClosing = colLabel === "Scenario closing";
                  const closingTimeline = isBaseClosing
                    ? runwayTimelines?.base || null
                    : isScenClosing
                      ? runwayTimelines?.scen || null
                      : null;
                  const snap = compareApi
                    ? createFigureSnapshot({
                      sourceType: isBaseClosing ? "cash_excl" : "scenario",
                      sourceBadge:
                        isBaseClosing
                          ? "Cashflow baseline"
                          : cleanScenName
                            ? `Scenario: ${cleanScenName}`
                            : "Scenario",
                      scenarioKey: isBaseClosing ? "base_runway" : `${scenarioSignature}_runway`,
                      scenarioName: cleanScenName,
                      label: isBaseClosing || isScenClosing ? "Closing balance" : colLabel,
                      isCash: true,
                      fyLabel: m.fyLabel,
                      periodLabel: m.label,
                      periodKey: `${m.fyLabel}::runway_${m.globalIdx}`,
                      rawValue: valNum,
                      displayValue: dispText,
                      periodStatus: m.isActual ? "actual" : "scenario",
                      monthIdx: isBaseClosing || isScenClosing ? tIdx : m.mIdx,
                      currencySymbol,
                      thousandsSeparator,
                      isSenior,
                      cashBridgeTimeline: closingTimeline,
                    })
                    : null;
                  const ord = snap ? compareApi.getSelectionOrder(snap.id) : 0;
                  const cStyle = getCompareCellOverlayStyle({
                    isSelected: ord > 0,
                    isMajor: false,
                    isCompareMode: Boolean(compareApi?.isCompareMode),
                    isSelectable: Boolean(snap),
                  });
                  return (
                    <td
                      onMouseDown={(e) => {
                        if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                      }}
                      onMouseEnter={(e) => {
                        if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                      }}
                      onClick={(e) => {
                        if (snap && compareApi?.shouldInterceptCellClick(e)) {
                          e.stopPropagation();
                          compareApi.toggleFigure(snap);
                        }
                      }}
                      style={{
                        padding: "6px 10px",
                        textAlign: "right",
                        fontWeight: isBoldVal ? 700 : 400,
                        ...extraStyle,
                        ...cStyle,
                      }}
                    >
                      <CompareSelectionBadge order={ord} isMajor={false} />
                      {dispText}
                    </td>
                  );
                };
                return (
                  <tr key={m.globalIdx} style={{ borderBottom: "1px solid #f1f5f9", background: "#ffffff" }}>
                    <td style={{ padding: "6px 10px", fontWeight: 600, color: "#0f172a", position: "sticky", left: 0, zIndex: 1, background: "#ffffff", borderRight: "1px solid #e2e8f0", whiteSpace: "nowrap" }}>{m.label} <span style={{ color: "#64748b", fontWeight: 400 }}>({m.fyLabel})</span></td>
                    {makeRunwayCell("Baseline closing", m.baselineClosing, fmtMoney(m.baselineClosing), { color: "#475569" })}
                    {makeRunwayCell("Rev cash delta", m.revCashInDelta || 0, m.revCashInDelta ? fmtMoney(m.revCashInDelta) : "—", { color: m.revCashInDelta >= 0 ? "#047857" : "#b91c1c" })}
                    {makeRunwayCell("Staff & exp delta", costDelta || 0, costDelta ? fmtMoney(costDelta) : "—", { color: costDelta >= 0 ? "#047857" : "#b91c1c" })}
                    {makeRunwayCell("Tax & VAT delta", taxDelta || 0, taxDelta ? fmtMoney(taxDelta) : "—", { color: taxDelta >= 0 ? "#047857" : "#b91c1c" })}
                    {makeRunwayCell("Scenario closing", m.scenarioClosing, fmtMoney(m.scenarioClosing), { color: m.scenarioClosing < 0 ? "#b91c1c" : "#0f172a" }, true)}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
      <style jsx>{`
        @media (max-width: 640px) {
          .scenarios-runway-card {
            padding: 12px !important;
          }
          .scen-runway-desc {
            display: none !important;
          }
          .scenarios-runway-kpis {
            grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
            gap: 8px !important;
          }
          .scenarios-runway-legend {
            font-size: 11px !important;
          }
        }
      `}</style>
    </div>
  );
}
