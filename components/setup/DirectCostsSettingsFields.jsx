import React, { useState } from "react";

function formatPctInputFromRatio(ratio) {
  const n = Number(ratio);
  if (!Number.isFinite(n) || n <= 0) return "0";
  return String(Math.round(n * 1e6) / 1e4);
}

/**
 * Unified Dual Direct Costs settings fields (`AGENTS.md` Rules 11, 13):
 *   - "Use direct contractor costs?" (Yes / No)
 *   - "Use direct pass-through costs?" (Yes / No)
 *   - "Job costing %" (shown when direct contractor costs enabled) +
 *     optional day-rate ratio calculator helper
 */
export default function DirectCostsSettingsFields({
  revenueOrIncomeMode = "Revenue",
  useDirectContractorCosts = "No",
  useDirectPassthroughCosts = "No",
  jobCostingPct = 0,
  onChange,
  isSysAdmin = false,
  renderAdminNote = null,
  hasStalePassthroughCats = false,
  disabled = false,
}) {
  const [showHelper, setShowHelper] = useState(false);
  const [chargeRate, setChargeRate] = useState("");
  const [contractorRate, setContractorRate] = useState("");
  const [pctDraft, setPctDraft] = useState(null);
  const [pctFocused, setPctFocused] = useState(false);
  const [pctDirty, setPctDirty] = useState(false);

  const isIncomeMode = String(revenueOrIncomeMode || "Revenue").trim().toLowerCase() === "income";
  const contrYes = String(useDirectContractorCosts || "No").trim().toLowerCase() === "yes";
  const ptYes = isIncomeMode || String(useDirectPassthroughCosts || "No").trim().toLowerCase() === "yes";
  const isContrLocked = disabled || Number(jobCostingPct) > 0;
  const isPtLocked = disabled || isIncomeMode;
  const pctInputValue = pctFocused && pctDraft !== null ? pctDraft : formatPctInputFromRatio(jobCostingPct);

  const emitChange = (patch) => {
    if (typeof onChange !== "function") return;
    const nextPct = Math.min(10, Math.max(0, patch.jobCostingPct !== undefined ? Number(patch.jobCostingPct) || 0 : Number(jobCostingPct) || 0));
    const nextContr = nextPct > 0
      ? "Yes"
      : (patch.useDirectContractorCosts !== undefined ? patch.useDirectContractorCosts : (contrYes ? "Yes" : "No"));
    const nextPt = isIncomeMode
      ? "Yes"
      : (patch.useDirectPassthroughCosts !== undefined ? patch.useDirectPassthroughCosts : (ptYes ? "Yes" : "No"));
    onChange({
      useDirectContractorCosts: nextContr,
      useDirectPassthroughCosts: nextPt,
      jobCostingPct: nextPct,
    });
  };

  const applyDayRateRatio = () => {
    const ch = Number(chargeRate);
    const co = Number(contractorRate);
    if (!Number.isFinite(ch) || ch <= 0 || !Number.isFinite(co) || co < 0) return;
    const ratio = Math.min(10, Math.max(0, Math.round((co / ch) * 1e8) / 1e8));
    emitChange({ jobCostingPct: ratio, useDirectContractorCosts: ratio > 0 ? "Yes" : (contrYes ? "Yes" : "No") });
  };

  return (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "16px", marginTop: "4px" }}>
      <div data-setting-id="setting-main-useDirectContractorCosts">
        <label style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap", fontSize: "12px", fontWeight: "600", color: "#334155", marginBottom: "6px" }}>
          <span>Use direct contractor costs?</span>
          {typeof renderAdminNote === "function" ? renderAdminNote("main.useDirectContractorCosts") : null}
        </label>
        <select
          key={isContrLocked ? "locked" : "unlocked"}
          value={contrYes ? "Yes" : "No"}
          disabled={isContrLocked}
          onChange={(e) => emitChange({ useDirectContractorCosts: e.target.value })}
          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box", background: isContrLocked ? "#F1F5F9" : "#FFFFFF", color: isContrLocked ? "#64748B" : "#0F172A" }}
        >
          <option value="No" disabled={isContrLocked}>No</option>
          <option value="Yes">Yes</option>
        </select>
        {Number(jobCostingPct) > 0 ? (
          <div style={{ fontSize: "11px", color: "#64748B", marginTop: "4px" }}>
            Enabled automatically while job costing % is above 0%.
          </div>
        ) : null}
      </div>

      <div data-setting-id="setting-main-useDirectPassthroughCosts">
        <label style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap", fontSize: "12px", fontWeight: "600", color: "#334155", marginBottom: "6px" }}>
          <span>Use direct pass-through costs?</span>
          {typeof renderAdminNote === "function" ? renderAdminNote("main.useDirectPassthroughCosts") : null}
        </label>
        <select
          key={isPtLocked ? "locked" : "unlocked"}
          value={ptYes ? "Yes" : "No"}
          disabled={isPtLocked}
          onChange={(e) => emitChange({ useDirectPassthroughCosts: e.target.value })}
          style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box", background: isPtLocked ? "#F1F5F9" : "#FFFFFF", color: isPtLocked ? "#64748B" : "#0F172A" }}
        >
          <option value="No" disabled={isPtLocked}>No</option>
          <option value="Yes">Yes</option>
        </select>
        {isIncomeMode ? (
          <div style={{ fontSize: "11px", color: "#64748B", marginTop: "4px" }}>
            Required while Revenue or income focus is set to Income.
          </div>
        ) : !ptYes && hasStalePassthroughCats ? (
          <div style={{ fontSize: "11px", color: "#B45309", marginTop: "4px" }}>
            Saved pass-through accounting categories are still selected. Review them in accounting settings.
          </div>
        ) : null}
      </div>

      {contrYes && (
        <div data-setting-id="setting-jobs-jobCostingPct">
          <label style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap", fontSize: "12px", fontWeight: "600", color: "#334155", marginBottom: "6px" }}>
            <span>Job costing % <span style={{ fontWeight: "400", color: "#64748B" }}>(% of revenue − pass-through costs)</span></span>
            {typeof renderAdminNote === "function" ? renderAdminNote("jobs.jobCostingPct") : null}
          </label>
          <input
            type="number"
            min={0}
            max={1000}
            step="0.0001"
            disabled={disabled}
            value={pctInputValue}
            onFocus={() => {
              setPctFocused(true);
              setPctDirty(false);
              setPctDraft(formatPctInputFromRatio(jobCostingPct));
            }}
            onChange={(e) => {
              const raw = e.target.value;
              setPctDirty(true);
              setPctDraft(raw);
              if (raw.trim() === "") return;
              const parsed = Number(raw);
              if (!Number.isFinite(parsed)) return;
              emitChange({ jobCostingPct: Math.min(10, Math.max(0, Math.round((parsed / 100) * 1e8) / 1e8)) });
            }}
            onBlur={() => {
              const raw = pctDraft;
              const wasDirty = pctDirty;
              setPctFocused(false);
              setPctDirty(false);
              setPctDraft(null);
              if (!wasDirty || raw === null) return;
              if (raw.trim() === "") {
                emitChange({ jobCostingPct: 0 });
                return;
              }
              const parsed = Number(raw);
              if (!Number.isFinite(parsed)) return;
              emitChange({ jobCostingPct: Math.min(10, Math.max(0, Math.round((parsed / 100) * 1e8) / 1e8)) });
            }}
            style={{ width: "100%", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
          />
          <button
            type="button"
            disabled={disabled}
            onClick={() => setShowHelper((v) => !v)}
            style={{ marginTop: "4px", background: "none", border: "none", padding: 0, fontSize: "11px", color: disabled ? "#94A3B8" : "#005EB8", cursor: disabled ? "not-allowed" : "pointer" }}
          >
            {showHelper ? "Hide day-rate calculator" : "Calculate from day rates"}
          </button>
          {showHelper && (
            <div style={{ marginTop: "6px", padding: "8px", background: "#F8FAFC", border: "1px solid #E2E8F0", borderRadius: "6px", display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(90px, 1fr))", gap: "6px", alignItems: "end" }}>
              <div>
                <label style={{ display: "block", fontSize: "10px", color: "#475569" }}>Contractor rate</label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  disabled={disabled}
                  value={contractorRate}
                  onChange={(e) => setContractorRate(e.target.value)}
                  placeholder="2000"
                  style={{ width: "100%", padding: "4px 6px", fontSize: "12px", borderRadius: "4px", border: "1px solid #CBD5E1", boxSizing: "border-box" }}
                />
              </div>
              <div>
                <label style={{ display: "block", fontSize: "10px", color: "#475569" }}>Charge-out rate</label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  disabled={disabled}
                  value={chargeRate}
                  onChange={(e) => setChargeRate(e.target.value)}
                  placeholder="2750"
                  style={{ width: "100%", padding: "4px 6px", fontSize: "12px", borderRadius: "4px", border: "1px solid #CBD5E1", boxSizing: "border-box" }}
                />
              </div>
              <button
                type="button"
                disabled={disabled}
                onClick={applyDayRateRatio}
                style={{ padding: "5px 10px", fontSize: "11px", fontWeight: "600", background: disabled ? "#94A3B8" : "#0F172A", color: "#FFFFFF", border: "none", borderRadius: "4px", cursor: disabled ? "not-allowed" : "pointer" }}
              >
                Apply
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
