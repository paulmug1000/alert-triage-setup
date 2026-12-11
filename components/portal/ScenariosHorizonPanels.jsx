import React, { useState, useMemo } from "react";
import { parseMoney, formatMoney as universalFormatMoney } from "../../services/deepDiveHelper";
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
  fontSize: "12.5px",
  color: "#0f172a",
  background: "#ffffff",
};

function getYearRowVal_(yearObj, prefixes, field = "totalVal") {
  if (!yearObj?.rows) return null;
  for (const r of yearObj.rows) {
    const lbl = String(r?.label || "").trim().toLowerCase();
    if (!lbl || lbl === "hide") continue;
    if (prefixes.some((p) => lbl.startsWith(p))) {
      return r[field];
    }
  }
  return null;
}

/**
 * Saved Scenarios bar & segmented view mode selector (`Annual P&L` | `Multi-year summary` | `Cash runway`).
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
  scenarioSuccess = "",
  viewMode = "pnl",
  setViewMode,
  isScenarioDataReady = false,
  onSelectScenario,
  onSaveScenario,
  onDeleteScenario,
}) {
  const [showSaveForm, setShowSaveForm] = useState(false);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
      <div
        style={{
          ...CARD_STYLE,
          padding: "12px 16px",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px",
        }}
      >
        {/* Left: Saved Scenario Selector & Save Controls */}
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <label htmlFor="saved-scenario-select" style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
            Saved scenario
          </label>
          <select
            id="saved-scenario-select"
            value={activeScenarioId}
            onChange={(e) => onSelectScenario(e.target.value)}
            disabled={loadingScenarios}
            style={{ ...INPUT_STYLE, minWidth: "210px", fontWeight: 600 }}
          >
            <option value="">Baseline (unsaved)</option>
            {savedScenarios.map((sc) => (
              <option key={sc.id} value={sc.id}>
                {sc.is_pinned ? "* " : ""}{sc.name}{sc.is_private ? " (Private)" : ""}
              </option>
            ))}
          </select>

          <button
            type="button"
            disabled={!isScenarioDataReady || savingScenario}
            onClick={() => setShowSaveForm((prev) => !prev)}
            style={{
              padding: "6px 12px",
              borderRadius: "6px",
              border: "1px solid #0047AB",
              background: showSaveForm ? "#eff6ff" : "#0047AB",
              color: showSaveForm ? "#0047AB" : "#ffffff",
              fontSize: "12px",
              fontWeight: 600,
              cursor: isScenarioDataReady && !savingScenario ? "pointer" : "not-allowed",
              opacity: isScenarioDataReady ? 1 : 0.6,
            }}
          >
            {activeScenarioId ? "Save or update" : "Save scenario"}
          </button>

          {activeScenarioId && (
            <button
              type="button"
              disabled={savingScenario}
              onClick={() => onDeleteScenario(activeScenarioId)}
              style={{
                padding: "6px 10px",
                borderRadius: "6px",
                border: "1px solid #fecaca",
                background: "#fef2f2",
                color: "#b91c1c",
                fontSize: "12px",
                fontWeight: 600,
                cursor: savingScenario ? "not-allowed" : "pointer",
              }}
            >
              Delete
            </button>
          )}
        </div>

        {/* Right: Mode Switcher */}
        <div
          style={{
            display: "inline-flex",
            background: "#f1f5f9",
            padding: "3px",
            borderRadius: "8px",
            border: "1px solid #e2e8f0",
            gap: "2px",
          }}
        >
          {[
            { id: "pnl", label: "Annual P&L" },
            { id: "summary", label: "Multi-year summary" },
            { id: "runway", label: "Cash runway" },
          ].map((tab) => {
            const active = viewMode === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setViewMode(tab.id)}
                style={{
                  padding: "6px 12px",
                  borderRadius: "6px",
                  border: "none",
                  background: active ? "#ffffff" : "transparent",
                  color: active ? "#0047AB" : "#475569",
                  fontSize: "12px",
                  fontWeight: active ? 700 : 600,
                  cursor: "pointer",
                  boxShadow: active ? "0 1px 2px rgba(0, 0, 0, 0.08)" : "none",
                }}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {showSaveForm && (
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
            <label style={{ fontSize: "11.5px", fontWeight: 600, color: "#334155" }}>Scenario name</label>
            <input
              type="text"
              value={scenarioName}
              onChange={(e) => setScenarioName(e.target.value)}
              placeholder="e.g. Growth case — two new hires in Q2"
              style={INPUT_STYLE}
            />
          </div>
          <div style={{ flex: "1 1 240px", display: "flex", flexDirection: "column", gap: "4px" }}>
            <label style={{ fontSize: "11.5px", fontWeight: 600, color: "#334155" }}>Notes (optional)</label>
            <input
              type="text"
              value={scenarioDesc}
              onChange={(e) => setScenarioDesc(e.target.value)}
              placeholder="Short summary of assumptions"
              style={INPUT_STYLE}
            />
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "14px", paddingBottom: "6px", flexWrap: "wrap" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", color: "#334155", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={isPinnedScenario}
                onChange={(e) => setIsPinnedScenario(e.target.checked)}
                style={{ accentColor: "#0047AB" }}
              />
              Pin scenario
            </label>
            {canManagePrivacy && (
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", color: "#334155", cursor: "pointer" }}>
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
            {activeScenarioId && (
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
                  fontSize: "12px",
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
                fontSize: "12px",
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
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {(scenarioError || scenarioSuccess) && (
        <div
          style={{
            padding: "8px 12px",
            borderRadius: "6px",
            fontSize: "12px",
            background: scenarioError ? "#fef2f2" : "#ecfdf5",
            border: `1px solid ${scenarioError ? "#fecaca" : "#a7f3d0"}`,
            color: scenarioError ? "#b91c1c" : "#047857",
          }}
        >
          {scenarioError || scenarioSuccess}
        </div>
      )}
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
  isYear0 = false,
  isScenarioDataReady = false,
  currencySymbol = "£",
  thousandsSeparator = ",",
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
        <div style={CARD_STYLE}>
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
                fontSize: "14px",
              }}
            >
              <span>{openHires ? "▾" : "▸"}</span>
              <span>Role and hire planner</span>
              <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b" }}>
                ({roleHires.length} {roleHires.length === 1 ? "role" : "roles"})
              </span>
            </button>
            <button
              type="button"
              disabled={isYear0 || !isScenarioDataReady}
              onClick={addRole}
              style={{
                padding: "5px 12px",
                borderRadius: "6px",
                border: "1px solid #0047AB",
                background: "#ffffff",
                color: "#0047AB",
                fontSize: "12px",
                fontWeight: 600,
                cursor: isYear0 || !isScenarioDataReady ? "not-allowed" : "pointer",
                opacity: isYear0 || !isScenarioDataReady ? 0.5 : 1,
              }}
            >
              + Add planned role
            </button>
          </div>

          {openHires && (
            <div style={{ marginTop: "12px", overflowX: "auto" }}>
              {roleHires.length === 0 ? (
                <div style={{ fontSize: "12.5px", color: "#64748b", padding: "8px 0" }}>
                  No planned roles yet. Add a role to model multi-year salary, employer NIC (13.8%), and pension (3%) costs across P&L and cashflow.
                </div>
              ) : (
                <table style={{ width: "100%", minWidth: "820px", borderCollapse: "collapse", fontSize: "12px" }}>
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
                              onChange={(e) => upd({ title: e.target.value })}
                              style={{ ...INPUT_STYLE, width: "150px" }}
                            />
                          </td>
                          <td style={{ padding: "6px 8px" }}>
                            <select
                              value={h.category}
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
                              onChange={(e) => upd({ headcount: Number(e.target.value) || 0 })}
                              style={{ ...INPUT_STYLE, width: "60px", textAlign: "right" }}
                            />
                          </td>
                          <td style={{ padding: "6px 8px", textAlign: "right" }}>
                            <input
                              type="number"
                              step="0.1"
                              value={h.employerNicPct}
                              onChange={(e) => upd({ employerNicPct: Number(e.target.value) || 0 })}
                              style={{ ...INPUT_STYLE, width: "64px", textAlign: "right" }}
                            />
                          </td>
                          <td style={{ padding: "6px 8px", textAlign: "right" }}>
                            <input
                              type="number"
                              step="0.1"
                              value={h.employerPensionPct}
                              onChange={(e) => upd({ employerPensionPct: Number(e.target.value) || 0 })}
                              style={{ ...INPUT_STYLE, width: "64px", textAlign: "right" }}
                            />
                          </td>
                          <td style={{ padding: "6px 8px" }}>
                            <select
                              value={h.startYm}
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
                              onClick={() => setRoleHires((prev) => prev.filter((x) => x.id !== h.id))}
                              style={{
                                border: "none",
                                background: "transparent",
                                color: "#b91c1c",
                                fontSize: "12px",
                                fontWeight: 600,
                                cursor: "pointer",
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
              )}
            </div>
          )}
        </div>
      )}

      {/* Recurring Multi-Year Adjustments */}
      <div style={CARD_STYLE}>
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
              fontSize: "14px",
            }}
          >
            <span>{openRec ? "▾" : "▸"}</span>
            <span>Recurring adjustments</span>
            <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b" }}>
              ({recurringAdjustments.length} {recurringAdjustments.length === 1 ? "item" : "items"})
            </span>
          </button>
          <button
            type="button"
            disabled={isYear0 || !isScenarioDataReady}
            onClick={addRecurring}
            style={{
              padding: "5px 12px",
              borderRadius: "6px",
              border: "1px solid #0047AB",
              background: "#ffffff",
              color: "#0047AB",
              fontSize: "12px",
              fontWeight: 600,
              cursor: isYear0 || !isScenarioDataReady ? "not-allowed" : "pointer",
              opacity: isYear0 || !isScenarioDataReady ? 0.5 : 1,
            }}
          >
            + Add recurring adjustment
          </button>
        </div>

        {openRec && (
          <div style={{ marginTop: "12px", overflowX: "auto" }}>
            {recurringAdjustments.length === 0 ? (
              <div style={{ fontSize: "12.5px", color: "#64748b", padding: "8px 0" }}>
                No recurring items yet. Add recurring revenue or expense changes spanning multiple months or financial years.
              </div>
            ) : (
              <table style={{ width: "100%", minWidth: "700px", borderCollapse: "collapse", fontSize: "12px" }}>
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
                              onChange={(e) => upd({ label: e.target.value })}
                              style={{ ...INPUT_STYLE, width: "180px" }}
                            />
                          </td>
                          <td style={{ padding: "6px 8px" }}>
                            <select
                              value={r.category}
                              onChange={(e) => upd({ category: e.target.value })}
                              style={INPUT_STYLE}
                            >
                              <option value="rev">Confirmed revenue</option>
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
                              onChange={(e) => upd({ monthlyAmount: Number(e.target.value) || 0 })}
                              style={{ ...INPUT_STYLE, width: "105px", textAlign: "right" }}
                            />
                          </td>
                          <td style={{ padding: "6px 8px" }}>
                            <select
                              value={r.startYm}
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
                              onClick={() => setRecurringAdjustments((prev) => prev.filter((x) => x.id !== r.id))}
                              style={{
                                border: "none",
                                background: "transparent",
                                color: "#b91c1c",
                                fontSize: "12px",
                                fontWeight: 600,
                                cursor: "pointer",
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
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Multi-Year Summary Table comparing Baseline vs Scenario across all forecast FYs.
 */
export function ScenariosMultiYearSummaryPanel({
  years = [],
  mutatedYearsByIdx = {},
  cashRunway = null,
  isSenior = false,
  currencySymbol = "£",
  thousandsSeparator = ",",
  scenarioName = "",
  scenarioSignature = "unsaved",
  compareApi = null,
}) {
  const fmtMoney = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);

  const hasGrossProfit = useMemo(() => {
    const forecastYr = years.find((yr, idx) => !isHistoricalYearObj(yr, idx));
    const rows = forecastYr?.rows || [];
    if (rows.some((r) => String(r?.label || "").toLowerCase().trim() === "total outgoings")) return false;
    return rows.some((r) => {
      const l = String(r?.label || "").toLowerCase().trim();
      return l === "gross profit";
    });
  }, [years]);

  const isIncomeMode = useMemo(() => {
    const forecastYr = years.find((yr, idx) => !isHistoricalYearObj(yr, idx));
    return Boolean(
      forecastYr?.rows?.some((r) => String(r?.label || "").toLowerCase().includes("total income") || String(r?.label || "").toLowerCase().includes("confirmed income"))
    );
  }, [years]);

  const forecastCols = useMemo(() => {
    const out = [];
    years.forEach((baseYr, yIdx) => {
      if (isHistoricalYearObj(baseYr, yIdx)) return;
      const mutYr = mutatedYearsByIdx[yIdx] || baseYr;
      const yearRunwayMonths = (cashRunway?.months || []).filter((m) => m.yIdx === yIdx);
      const lastCashMonth = yearRunwayMonths[yearRunwayMonths.length - 1];
      out.push({
        yIdx,
        fyLabel: baseYr.fyLabel || baseYr.displayTitle,
        rangeLabel: baseYr.headerMonths?.length >= 12 ? `${baseYr.headerMonths[0]} – ${baseYr.headerMonths[11]}` : "",
        mutRows: Array.isArray(mutYr?.rows) ? mutYr.rows : [],
        baseRev: parseMoney(getYearRowVal_(baseYr, ["total revenue", "total income"]), thousandsSeparator),
        scenRev: parseMoney(getYearRowVal_(mutYr, ["total revenue", "total income"]), thousandsSeparator),
        baseGp: parseMoney(getYearRowVal_(baseYr, ["gross profit"]), thousandsSeparator),
        scenGp: parseMoney(getYearRowVal_(mutYr, ["gross profit"]), thousandsSeparator),
        scenGpPct: getYearRowVal_(mutYr, ["gross profit margin", "gross profit %"]) || "0%",
        baseOh: parseMoney(getYearRowVal_(baseYr, hasGrossProfit ? ["total overheads"] : ["total outgoings", "total overheads"]), thousandsSeparator),
        scenOh: parseMoney(getYearRowVal_(mutYr, hasGrossProfit ? ["total overheads"] : ["total outgoings", "total overheads"]), thousandsSeparator),
        baseOp: parseMoney(getYearRowVal_(baseYr, ["operating profit"]), thousandsSeparator),
        scenOp: parseMoney(getYearRowVal_(mutYr, ["operating profit"]), thousandsSeparator),
        scenOpPct: getYearRowVal_(mutYr, ["operating profit %", "operating profit margin"]) || "0%",
        baseCloseCash: lastCashMonth?.baselineClosing ?? null,
        scenCloseCash: lastCashMonth?.scenarioClosing ?? null,
      });
    });
    return out;
  }, [years, mutatedYearsByIdx, cashRunway, thousandsSeparator, hasGrossProfit]);

  const metrics = [
    { key: "Rev", label: isIncomeMode ? "Income" : "Revenue", baseKey: "baseRev", scenKey: "scenRev", bold: true },
    ...(hasGrossProfit
      ? [{ key: "Gp", label: "Gross profit", baseKey: "baseGp", scenKey: "scenGp", subPctKey: "scenGpPct", bold: true }]
      : []),
    { key: "Oh", label: hasGrossProfit ? "Total overheads" : "Total outgoings", baseKey: "baseOh", scenKey: "scenOh", invertDelta: true },
    { key: "Op", label: "Operating profit", baseKey: "baseOp", scenKey: "scenOp", subPctKey: "scenOpPct", bold: true },
    ...(!isSenior
      ? [{ key: "Cash", label: "Closing bank balance", baseKey: "baseCloseCash", scenKey: "scenCloseCash", bold: true }]
      : []),
  ];

  return (
    <div style={CARD_STYLE}>
      <div style={{ marginBottom: "12px" }}>
        <h3 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0047AB" }}>
          Multi-year scenario summary
        </h3>
        <p style={{ margin: "4px 0 0", fontSize: "12px", color: "#64748b" }}>
          Full forecast horizon comparing scenario outcomes against the current baseline for each financial year.
        </p>
      </div>
      <div style={{ overflowX: "auto" }}>
        <table style={{ width: "100%", minWidth: "760px", borderCollapse: "collapse", fontSize: "12.5px" }}>
          <thead>
            <tr style={{ background: "#0047AB", color: "#ffffff" }}>
              <th style={{ padding: "9px 12px", textAlign: "left" }}>Metric</th>
              {forecastCols.map((c) => (
                <th key={c.yIdx} style={{ padding: "9px 12px", textAlign: "right" }}>
                  <div>{c.fyLabel}</div>
                  <div style={{ fontSize: "10.5px", fontWeight: 400, opacity: 0.85 }}>{c.rangeLabel}</div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {metrics.map((m) => (
              <tr key={m.key} style={{ borderBottom: "1px solid #e2e8f0" }}>
                <td style={{ padding: "10px 12px", fontWeight: m.bold ? 700 : 500, color: "#0f172a" }}>{m.label}</td>
                {forecastCols.map((c) => {
                  const baseV = c[m.baseKey];
                  const scenV = c[m.scenKey];
                  if (scenV === null || scenV === undefined) {
                    return <td key={c.yIdx} style={{ padding: "10px 12px", textAlign: "right", color: "#94a3b8" }}>—</td>;
                  }
                  const delta = scenV - (baseV || 0);
                  const positiveIsGood = m.invertDelta ? delta <= 0 : delta >= 0;
                  const cleanScenName = String(scenarioName || "").trim();
                  const sumSnap = compareApi
                    ? createFigureSnapshot({
                        sourceType: "scenario",
                        sourceBadge: cleanScenName ? `Scenario: ${cleanScenName}` : "Scenario",
                        scenarioKey: `${scenarioSignature}_summary`,
                        scenarioName: cleanScenName,
                        label: (m.label === "Revenue" || m.label === "Income") ? (isIncomeMode ? "Total income" : "Total revenue") : m.label,
                        isCash: m.key === "Cash",
                        fyLabel: c.fyLabel,
                        periodLabel: `${c.fyLabel} total`,
                        periodKey: `${c.fyLabel}::summary_${m.key}`,
                        rawValue: scenV,
                        displayValue: fmtMoney(scenV),
                        periodStatus: "scenario",
                        yearIdx: c.yIdx,
                        monthIdx: -1,
                        currencySymbol,
                        thousandsSeparator,
                        isSenior,
                        ...(m.key !== "Cash"
                          ? {
                              isIncomeMode,
                              rowsForComposite: c.mutRows,
                              readCompositeRowValue: (r) => {
                                if (!r || r.totalVal === "—") return 0;
                                if (typeof r.totalMath === "number" && Number.isFinite(r.totalMath)) return r.totalMath;
                                return r.totalVal ? parseMoney(r.totalVal, thousandsSeparator) : 0;
                              },
                            }
                          : {}),
                      })
                    : null;
                  const sumOrder = sumSnap ? compareApi.getSelectionOrder(sumSnap.id) : 0;
                  const sumCompareStyle = getCompareCellOverlayStyle({
                    isSelected: sumOrder > 0,
                    isMajor: false,
                    isCompareMode: Boolean(compareApi?.isCompareMode),
                    isSelectable: Boolean(sumSnap),
                  });
                  return (
                    <td
                      key={c.yIdx}
                      onMouseDown={(e) => {
                        if (sumSnap) compareApi?.handleCompareMouseDown?.(e, sumSnap);
                      }}
                      onMouseEnter={(e) => {
                        if (sumSnap) compareApi?.handleCompareMouseEnter?.(e, sumSnap);
                      }}
                      onClick={(e) => {
                        if (sumSnap && compareApi?.shouldInterceptCellClick(e)) {
                          e.stopPropagation();
                          compareApi.toggleFigure(sumSnap);
                        }
                      }}
                      style={{ padding: "10px 12px", textAlign: "right", ...sumCompareStyle }}
                    >
                      <CompareSelectionBadge order={sumOrder} isMajor={false} />
                      <div style={{ fontWeight: 700, color: "#0f172a" }}>
                        {fmtMoney(scenV)}
                        {m.subPctKey && (
                          <span style={{ marginLeft: "6px", fontSize: "11px", color: "#64748b", fontWeight: 600 }}>
                            ({c[m.subPctKey]})
                          </span>
                        )}
                      </div>
                      {Math.abs(delta) >= 1 && (
                        <div style={{ fontSize: "11px", fontWeight: 600, color: positiveIsGood ? "#047857" : "#b91c1c" }}>
                          {delta > 0 ? "+" : ""}{fmtMoney(delta)} vs baseline
                        </div>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * Multi-Year Monthly Cash Runway Chart & Cash Bridge Table.
 */
export function ScenariosCashRunwayPanel({
  cashRunway,
  loadingCash = false,
  revCashLagMonths = 1,
  setRevCashLagMonths,
  includePipelineInCash = true,
  setIncludePipelineInCash,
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
    return { w, h, padL, padR, plotW, zeroY, minV, maxV, basePts, scenPts, toX, toY };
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
        if (Math.abs(staffDelta) >= 1) lines.push({ key: "scen_staff_cash", label: "Scenario staff cost delta", amount: staffDelta, entities: [] });
        if (Math.abs(expDelta) >= 1) lines.push({ key: "scen_exp_cash", label: "Scenario expense cash delta", amount: expDelta, entities: [] });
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
  }, [months]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
      {/* Controls & KPI Summary */}
      <div style={CARD_STYLE}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px", marginBottom: "14px" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "15px", fontWeight: 700, color: "#0047AB" }}>
              Multi-year cash runway
            </h3>
            <p style={{ margin: "3px 0 0", fontSize: "12px", color: "#64748b" }}>
              Includes collection lag on revenue deltas, payroll (0% VAT), supplier VAT, quarterly VAT settlements, and Month-9 corporation tax. Reconciled actual months stay locked.
            </p>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", color: "#334155", fontWeight: 600 }}>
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
            <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", color: "#334155", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={includePipelineInCash}
                onChange={(e) => setIncludePipelineInCash(e.target.checked)}
                style={{ accentColor: "#0047AB" }}
              />
              Include pipeline in baseline cash
            </label>
          </div>
        </div>

        {loadingCash && (
          <div style={{ fontSize: "12px", color: "#64748b", marginBottom: "10px" }}>
            Loading baseline cash schedule...
          </div>
        )}

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: "10px", marginBottom: "14px" }}>
          <div style={{ padding: "10px 12px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#f8fafc" }}>
            <div style={{ fontSize: "11px", fontWeight: 600, color: "#64748b" }}>Ending scenario cash</div>
            <div style={{ fontSize: "16px", fontWeight: 800, color: summary.endScenarioCash < 0 ? "#b91c1c" : "#0f172a", marginTop: "2px" }}>
              {fmtMoney(summary.endScenarioCash || 0)}
            </div>
            <div style={{ fontSize: "11px", fontWeight: 600, color: (summary.deltaEndCash || 0) >= 0 ? "#047857" : "#b91c1c" }}>
              {(summary.deltaEndCash || 0) >= 0 ? "+" : ""}{fmtMoney(summary.deltaEndCash || 0)} vs baseline
            </div>
          </div>

          <div style={{ padding: "10px 12px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#f8fafc" }}>
            <div style={{ fontSize: "11px", fontWeight: 600, color: "#64748b" }}>Lowest cash point</div>
            <div style={{ fontSize: "16px", fontWeight: 800, color: summary.minScenarioCash < 0 ? "#b91c1c" : "#0f172a", marginTop: "2px" }}>
              {fmtMoney(summary.minScenarioCash || 0)}
            </div>
            <div style={{ fontSize: "11px", color: "#475569" }}>{summary.minCashMonth || "—"}</div>
          </div>

          <div style={{ padding: "10px 12px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#f8fafc" }}>
            <div style={{ fontSize: "11px", fontWeight: 600, color: "#64748b" }}>Cash runway</div>
            <div style={{ fontSize: "16px", fontWeight: 800, color: summary.zeroCashMonth ? "#b91c1c" : "#047857", marginTop: "2px" }}>
              {summary.zeroCashMonth ? `${summary.runwayMonths} months` : `Full horizon (${summary.horizonMonths || 0}m)`}
            </div>
            <div style={{ fontSize: "11px", color: "#475569" }}>
              {summary.zeroCashMonth ? `Goes negative in ${summary.zeroCashMonth}` : "Remains positive throughout"}
            </div>
          </div>

          <div style={{ padding: "10px 12px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#f8fafc" }}>
            <div style={{ fontSize: "11px", fontWeight: 600, color: "#64748b" }}>Baseline ending cash</div>
            <div style={{ fontSize: "16px", fontWeight: 800, color: "#0f172a", marginTop: "2px" }}>
              {fmtMoney(summary.endBaselineCash || 0)}
            </div>
            <div style={{ fontSize: "11px", color: "#475569" }}>Unadjusted forecast closing</div>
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

              {months.map((m, i) => (
                m.mIdx === 0 ? (
                  <g key={m.globalIdx}>
                    <line x1={svgGeom.toX(i)} x2={svgGeom.toX(i)} y1={16} y2={svgGeom.h - 32} stroke="#e2e8f0" strokeWidth="1" />
                    <text x={svgGeom.toX(i)} y={svgGeom.h - 14} textAnchor="middle" fontSize="10" fill="#475569">{m.label}</text>
                  </g>
                ) : null
              ))}
            </svg>
            <div style={{ display: "flex", gap: "18px", fontSize: "11.5px", color: "#475569", justifyContent: "center", marginTop: "4px" }}>
              <span>— <strong style={{ color: "#0047AB" }}>Scenario closing balance</strong></span>
              <span>- - <strong style={{ color: "#64748b" }}>Baseline closing balance</strong></span>
              <span>- - <strong style={{ color: "#dc2626" }}>Zero cash line</strong></span>
            </div>
          </div>
        )}
      </div>

      {/* Monthly Cash Runway Table */}
      <div style={CARD_STYLE}>
        <h4 style={{ margin: "0 0 10px", fontSize: "13.5px", fontWeight: 700, color: "#0f172a" }}>
          Monthly cash bridge
        </h4>
        <div style={{ overflowX: "auto", maxHeight: "420px" }}>
          <table style={{ width: "100%", minWidth: "820px", borderCollapse: "collapse", fontSize: "12px" }}>
            <thead>
              <tr style={{ background: "#0047AB", color: "#ffffff", position: "sticky", top: 0 }}>
                <th style={{ padding: "8px 10px", textAlign: "left" }}>Month</th>
                <th style={{ padding: "8px 10px", textAlign: "left" }}>Status</th>
                <th style={{ padding: "8px 10px", textAlign: "right" }}>Baseline closing</th>
                <th style={{ padding: "8px 10px", textAlign: "right" }}>Rev cash delta</th>
                <th style={{ padding: "8px 10px", textAlign: "right" }}>Staff & exp delta</th>
                <th style={{ padding: "8px 10px", textAlign: "right" }}>Tax & VAT delta</th>
                <th style={{ padding: "8px 10px", textAlign: "right" }}>Scenario closing</th>
              </tr>
            </thead>
            <tbody>
              {months.map((m, tIdx) => {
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
                  <tr key={m.globalIdx} style={{ borderBottom: "1px solid #f1f5f9", background: m.isActual ? "#f8fafc" : "#ffffff" }}>
                    <td style={{ padding: "6px 10px", fontWeight: 600, color: "#0f172a" }}>{m.label} <span style={{ color: "#64748b", fontWeight: 400 }}>({m.fyLabel})</span></td>
                    <td style={{ padding: "6px 10px", color: m.isActual ? "#475569" : "#0047AB" }}>{m.isActual ? "Locked actual" : "Forecast"}</td>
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
    </div>
  );
}
