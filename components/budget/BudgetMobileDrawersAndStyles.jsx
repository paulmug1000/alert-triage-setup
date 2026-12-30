// Extracted verbatim from components/BudgetView.jsx (mobile drawers & global styles).

import React from "react";
import PmaQuickSumBar from "../PmaQuickSumBar";
import { PortalMobileDrawer } from "../portal/PortalMobileDrawer";
import { formatCleanFyLabel } from "../../utils/budgetCalcHelper";

export function BudgetMobileDrawersAndStyles({ ctx }) {
  const {
    activeBudgetTempAdjCount,
    activeFyLabel,
    activeFyStartYm,
    activePlannedBonusCount,
    activeSalaryIncreaseRuleCount,
    budgetQuickSumScopeRef,
    canEditSalaries,
    canManageBudget,
    canViewSalaries,
    effectiveClientId,
    effectiveFyIdx,
    fyConfigs,
    handleToggleSalaryLiveSync,
    isActiveFyLocked,
    isActiveFySalarySynced,
    isAdmin,
    mobileManageBudgetOpen,
    mobileManageSalOpen,
    renderGovActionButtons,
    salarySyncBusy,
    selectedFyIdx,
    setCopySectionModal,
    setMobileManageBudgetOpen,
    setMobileManageSalOpen,
    setPlannedBonusesOpen,
    setPullEmployeesOpen,
    setSalaryIncreasesOpen,
    setTempAdjustmentsOpen,
    showQuickSumBar,
  } = ctx;
  return (
    <>
      {canManageBudget && (
        <PortalMobileDrawer
          isOpen={mobileManageBudgetOpen}
          onClose={() => setMobileManageBudgetOpen(false)}
          title="Manage budget"
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            {renderGovActionButtons(true)}
          </div>
        </PortalMobileDrawer>
      )}

      {canManageBudget && canViewSalaries && (
        <PortalMobileDrawer
          isOpen={mobileManageSalOpen}
          onClose={() => setMobileManageSalOpen(false)}
          title="Manage budget salaries"
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            {activeFyStartYm && (
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  padding: "9px 12px",
                  borderRadius: "8px",
                  border: `1px solid ${isActiveFySalarySynced ? "#0f766e" : "#cbd5e1"}`,
                  background: isActiveFySalarySynced ? "#f0fdfa" : "#f8fafc",
                  color: isActiveFySalarySynced ? "#0f766e" : "#334155",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: 600,
                }}
              >
                <input
                  type="checkbox"
                  checked={isActiveFySalarySynced}
                  disabled={isActiveFyLocked || salarySyncBusy}
                  onChange={(e) => handleToggleSalaryLiveSync(e.target.checked)}
                />
                <span>Keep aligned with live salaries</span>
              </label>
            )}
            {canEditSalaries && (
              <button
                type="button"
                onClick={() => {
                  setMobileManageSalOpen(false);
                  setPullEmployeesOpen(true);
                }}
                style={{
                  width: "100%",
                  padding: "9px 12px",
                  borderRadius: "6px",
                  border: "1px solid #4f46e5",
                  background: "#eef2ff",
                  color: "#312e81",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Pull latest employees
              </button>
            )}
            {canEditSalaries && fyConfigs.length > 1 && (
              <button
                type="button"
                onClick={() => {
                  setMobileManageSalOpen(false);
                  setCopySectionModal({ isOpen: true, section: "salary" });
                }}
                style={{
                  width: "100%",
                  padding: "9px 12px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {selectedFyIdx > 0
                  ? `Copy from ${formatCleanFyLabel(fyConfigs[selectedFyIdx - 1]?.label, `FY${selectedFyIdx}`)}`
                  : "Copy from another FY"}
              </button>
            )}
            {isAdmin && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setMobileManageSalOpen(false);
                    setSalaryIncreasesOpen(true);
                  }}
                  title={!canEditSalaries ? "View only" : undefined}
                  style={{
                    width: "100%",
                    padding: "9px 12px",
                    borderRadius: "6px",
                    border: "1px solid #4338ca",
                    background: activeSalaryIncreaseRuleCount > 0 ? "#312e81" : "#ffffff",
                    color: activeSalaryIncreaseRuleCount > 0 ? "#ffffff" : "#312e81",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor: "pointer",
                    opacity: canEditSalaries ? 1 : 0.72,
                  }}
                >
                  Salary increases{activeSalaryIncreaseRuleCount > 0 ? ` (${activeSalaryIncreaseRuleCount})` : ""}{!canEditSalaries ? " (view only)" : ""}
                </button>
                <button
                  type="button"
                  disabled={!canEditSalaries}
                  onClick={() => {
                    if (!canEditSalaries) return;
                    setMobileManageSalOpen(false);
                    setTempAdjustmentsOpen({ initialTab: "list", initialEmployeeId: "" });
                  }}
                  style={{
                    width: "100%",
                    padding: "9px 12px",
                    borderRadius: "6px",
                    border: "1px solid #d97706",
                    background: activeBudgetTempAdjCount > 0 ? "#92400e" : "#ffffff",
                    color: activeBudgetTempAdjCount > 0 ? "#ffffff" : "#92400e",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor: canEditSalaries ? "pointer" : "not-allowed",
                    opacity: canEditSalaries ? 1 : 0.55,
                  }}
                >
                  Temporary adjustments{activeBudgetTempAdjCount > 0 ? ` (${activeBudgetTempAdjCount})` : ""}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMobileManageSalOpen(false);
                    setPlannedBonusesOpen(true);
                  }}
                  title={!canEditSalaries ? "View only" : undefined}
                  style={{
                    width: "100%",
                    padding: "9px 12px",
                    borderRadius: "6px",
                    border: "1px solid #0f766e",
                    background: activePlannedBonusCount > 0 ? "#0f766e" : "#ffffff",
                    color: activePlannedBonusCount > 0 ? "#ffffff" : "#0f766e",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor: "pointer",
                    opacity: canEditSalaries ? 1 : 0.72,
                  }}
                >
                  Planned bonuses{activePlannedBonusCount > 0 ? ` (${activePlannedBonusCount})` : ""}{!canEditSalaries ? " (view only)" : ""}
                </button>
              </>
            )}
          </div>
        </PortalMobileDrawer>
      )}

      {showQuickSumBar && (
        <PmaQuickSumBar
          scopeRef={budgetQuickSumScopeRef}
          resetKey={`${effectiveClientId}:${effectiveFyIdx}:${activeFyLabel}`}
        />
      )}

      <style jsx global>{`
        .bud-ov-view-root .perf-lbl-mobile {
          display: none;
        }
        .bud-ov-view-root .budget-mobile-manage-btn {
          display: none;
        }
        .bud-ov-view-root .budget-salaries-table {
          --sal-font-size: 11px;
          --sal-num-font-size: 10.5px;
          --sal-header-font-size: 10.5px;
          --sal-date-font-size: 10px;
          --sal-cell-py: 5px;
          --sal-cell-px: 3.5px;
          --sal-name-max-w: 110px;
        }
        @media (max-width: 1440px) {
          .bud-ov-view-root .budget-salaries-table {
            --sal-font-size: 10.5px;
            --sal-num-font-size: 10px;
            --sal-header-font-size: 10px;
            --sal-date-font-size: 9.5px;
            --sal-cell-py: 4px;
            --sal-cell-px: 2.5px;
            --sal-name-max-w: 97px;
          }
        }
        @media (max-width: 1320px) {
          .bud-ov-view-root .budget-salaries-table {
            --sal-font-size: 9.5px;
            --sal-num-font-size: 9px;
            --sal-header-font-size: 9px;
            --sal-date-font-size: 9px;
            --sal-cell-py: 4px;
            --sal-cell-px: 2px;
            --sal-name-max-w: 86px;
          }
        }
        @media (max-width: 768px) {
          .bud-ov-view-root .budget-desktop-gov-actions,
          .bud-ov-view-root .budget-sal-desktop-actions,
          .bud-ov-view-root .budget-overview-edit-hint {
            display: none !important;
          }
          .bud-ov-view-root .budget-mobile-manage-btn {
            display: inline-flex !important;
          }
          .bud-ov-view-root .budget-sal-header-controls {
            width: 100%;
          }
          .bud-ov-view-root .budget-sal-header-controls input:not([type="checkbox"]) {
            flex: 1 1 140px;
            min-width: 0;
          }
          .bud-ov-view-root .budget-salaries-table th.budget-drag-grip-col + th,
          .bud-ov-view-root .budget-salaries-table td.budget-drag-grip-col + td,
          .bud-ov-view-root .budget-salaries-table th:first-child:not(.budget-drag-grip-col),
          .bud-ov-view-root .budget-salaries-table td:first-child:not(.budget-drag-grip-col) {
            position: sticky;
            left: 0;
            z-index: 2;
            background: inherit;
          }
          .bud-ov-view-root .budget-salaries-table thead th.budget-drag-grip-col + th,
          .bud-ov-view-root .budget-salaries-table thead th:first-child:not(.budget-drag-grip-col) {
            background: #312e81;
            z-index: 3;
          }
        }
        @media (max-width: 640px) {
          .bud-ov-view-root .portal-title-row h2 {
            font-size: 1.25rem !important;
            line-height: 1.25 !important;
          }
          .bud-ov-view-root .perf-lbl-desktop {
            display: none !important;
          }
          .bud-ov-view-root .perf-lbl-mobile {
            display: inline !important;
          }
          .bud-ov-view-root .budget-drag-grip-col {
            display: none !important;
          }
          .bud-ov-view-root .budget-editable-pill {
            display: none !important;
          }
          .bud-ov-view-root .budget-spread-pill-btn {
            padding: 1px 5px !important;
            font-size: 10px !important;
          }
          .bud-ov-view-root .bud-ov-matrix-scope {
            container-type: inline-size;
          }
          .bud-ov-view-root .bud-ov-matrix-scope > * {
            --bud-sticky-w: 135px;
            --bud-month-w: calc((100vw - 34px - 135px) / 3);
            --bud-total-w: calc((100vw - 34px - 135px) / 3);
          }
          @supports (width: 100cqi) {
            .bud-ov-view-root .bud-ov-matrix-scope > * {
              --bud-month-w: calc((100cqi - 2px - 135px) / 3);
              --bud-total-w: calc((100cqi - 2px - 135px) / 3);
            }
          }
          .bud-ov-view-root .fy-main-table {
            width: calc(var(--bud-sticky-w, 135px) + 12 * var(--bud-month-w, 76px) + var(--bud-total-w, 76px)) !important;
            min-width: calc(var(--bud-sticky-w, 135px) + 12 * var(--bud-month-w, 76px) + var(--bud-total-w, 76px)) !important;
            max-width: calc(var(--bud-sticky-w, 135px) + 12 * var(--bud-month-w, 76px) + var(--bud-total-w, 76px)) !important;
          }
          .bud-ov-view-root .fy-col-first,
          .bud-ov-view-root .fy-main-table tr > th:first-child,
          .bud-ov-view-root .fy-main-table tr > td:first-child {
            width: var(--bud-sticky-w, 135px) !important;
            min-width: var(--bud-sticky-w, 135px) !important;
            max-width: var(--bud-sticky-w, 135px) !important;
            white-space: normal !important;
            line-height: 1.2 !important;
            overflow: visible !important;
            text-overflow: clip !important;
          }
          .bud-ov-view-root .fy-col-month,
          .bud-ov-view-root .fy-main-table tr > td:not(:first-child:not(:last-child)) {
            width: var(--bud-month-w, 76px) !important;
            min-width: var(--bud-month-w, 76px) !important;
            max-width: var(--bud-month-w, 76px) !important;
          }
          .bud-ov-view-root .fy-col-total,
          .bud-ov-view-root .fy-main-table tr > th:last-child,
          .bud-ov-view-root .fy-main-table tr > td:last-child {
            width: var(--bud-total-w, 76px) !important;
            min-width: var(--bud-total-w, 76px) !important;
            max-width: var(--bud-total-w, 76px) !important;
          }
          .bud-ov-view-root .budget-salaries-table th:first-child,
          .bud-ov-view-root .budget-salaries-table td:first-child {
            position: sticky;
            left: 0;
            z-index: 2;
            background: inherit;
          }
          .bud-ov-view-root .budget-inline-add-form {
            display: grid !important;
            grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
            gap: 8px !important;
            padding: 12px !important;
          }
          .bud-ov-view-root .budget-inline-add-form > span:first-child,
          .bud-ov-view-root .budget-inline-add-form > input[type="text"],
          .bud-ov-view-root .budget-inline-add-form > button[type="submit"] {
            grid-column: 1 / -1;
            width: 100% !important;
            min-width: 0 !important;
            box-sizing: border-box;
          }
          .bud-ov-view-root .budget-inline-add-form > label {
            display: flex !important;
            flex-direction: column !important;
            align-items: stretch !important;
            gap: 3px !important;
            min-width: 0;
          }
          .bud-ov-view-root .budget-inline-add-form > label input,
          .bud-ov-view-root .budget-inline-add-form > label select {
            width: 100% !important;
            min-width: 0;
            box-sizing: border-box;
          }
        }
      `}</style>
    </>
  );
}
