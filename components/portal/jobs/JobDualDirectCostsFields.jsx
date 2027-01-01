import React from "react";
import { formatMoney } from "../../../utils/formatMoney.js";

/**
 * Clean 0 / 1 / 2 direct cost input fields for Job & Retainer modals (`AGENTS.md` Rules 11, 13, 21).
 * Shows:
 *   - Hidden when both toggles are off and values are £0
 *   - 1 input when only one bucket is enabled
 *   - 2 side-by-side inputs + compact "Total direct costs" pill when both are enabled
 */
export default function JobDualDirectCostsFields({
  useDirectContractorCosts = false,
  useDirectPassthroughCosts = false,
  jobCostingPct = 0,
  jobCostingOptOut = false,
  contractorCosts = "",
  passthroughCosts = "",
  currencySymbol = "£",
  thousandsSeparator = ",",
  onChangeContractor,
  onChangePassthrough,
  onToggleOptOut,
  readOnly = false,
  isSysAdmin = false,
  pmaMode = false,
}) {
  const cNum = Number(contractorCosts) || 0;
  const pNum = Number(passthroughCosts) || 0;
  const showContractor = Boolean(useDirectContractorCosts || cNum > 0);
  const showPassthrough = Boolean(useDirectPassthroughCosts || pNum > 0);

  if (!showContractor && !showPassthrough) return null;

  const bothVisible = showContractor && showPassthrough;
  const totalDc = Math.round((cNum + pNum) * 100) / 100;
  const fmt = (n) => formatMoney(n, 2, currencySymbol, thousandsSeparator);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
      <div style={{ display: "grid", gridTemplateColumns: bothVisible ? "1fr 1fr" : "1fr", gap: "12px" }}>
        {showContractor && (
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "4px" }}>
              <label style={{ fontSize: "12px", fontWeight: "600", color: "#334155" }}>
                Contractor costs
                {isSysAdmin && pmaMode ? <span style={{ marginLeft: "6px", fontSize: "10px", color: "#94A3B8" }}>Col K</span> : null}
              </label>
              {Number(jobCostingPct) > 0 && !readOnly && (
                <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11px", color: "#475569", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={!jobCostingOptOut}
                    onChange={(e) => onToggleOptOut?.(!e.target.checked)}
                  />
                  Apply job costing %
                </label>
              )}
            </div>
            <input
              type="number"
              min="0"
              step="0.01"
              disabled={readOnly}
              value={contractorCosts ?? ""}
              onChange={(e) => onChangeContractor?.(e.target.value)}
              placeholder="0.00"
              style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
            />
          </div>
        )}

        {showPassthrough && (
          <div>
            <label style={{ display: "block", fontSize: "12px", fontWeight: "600", color: "#334155", marginBottom: "4px" }}>
              Pass-through costs
              {isSysAdmin && pmaMode ? <span style={{ marginLeft: "6px", fontSize: "10px", color: "#94A3B8" }}>Col Q</span> : null}
            </label>
            <input
              type="number"
              min="0"
              step="0.01"
              disabled={readOnly}
              value={passthroughCosts ?? ""}
              onChange={(e) => onChangePassthrough?.(e.target.value)}
              placeholder="0.00"
              style={{ width: "100%", padding: "8px 10px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "13px", boxSizing: "border-box" }}
            />
          </div>
        )}
      </div>

      {bothVisible && (
        <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", alignSelf: "flex-start", background: "#F1F5F9", border: "1px solid #E2E8F0", borderRadius: "999px", padding: "3px 10px", fontSize: "12px", color: "#334155" }}>
          <span style={{ fontWeight: "600" }}>Total direct costs:</span>
          <span>{fmt(totalDc)}</span>
        </div>
      )}
    </div>
  );
}
