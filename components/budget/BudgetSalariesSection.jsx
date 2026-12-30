// Extracted verbatim from components/BudgetView.jsx (Salaries & Dividends sub-section).

import React from "react";
import { BudgetDateCell, EditableGridCell, SEMANTIC_COL_FTE, SEMANTIC_COL_FTE_SALARY, colIndexToLetter, formatBudgetSalaryDate, parseNum } from "./BudgetEditableCells";
import CellNoteIndicator from "../CellNoteIndicator";
import DeferredSearchInput from "../DeferredSearchInput";
import Spinner from "../Spinner";
import { formatCleanFyLabel, resolveBudgetSalaryFields } from "../../utils/budgetCalcHelper";

export function BudgetSalariesSection({ ctx }) {
  const {
    activeBudgetTempAdjCount,
    activeEmployeeCount,
    activeFyLabel,
    activeFyStartYm,
    activeItemMetaByRow,
    activeMetaCols,
    activePlannedBonusCount,
    activeSalaryIncreaseRuleCount,
    activeSalaryToolsBadge,
    addingEmp,
    canEditSalaries,
    canManageBudget,
    canViewSalaries,
    computedModel,
    currencySymbol,
    fillDragRef,
    fillDragState,
    filteredSalaryRows,
    formatMoney2,
    fyCols,
    fyConfigs,
    getEditableOpts,
    handleAddSalaryEmployee,
    handleOpenNoteModal,
    handleReorderSalaryRows,
    handleToggleSalaryLiveSync,
    handleToggleSalarySort,
    handleUpdateSemanticSalaryField,
    isActiveFyLocked,
    isActiveFySalarySynced,
    isAdmin,
    isSalaryParityFy,
    isSysAdmin,
    matrix,
    monthHeaders,
    newEmpDelPct,
    newEmpEndDate,
    newEmpFte,
    newEmpName,
    newEmpPension,
    newEmpSalary,
    newEmpStartDate,
    queueBatchSave,
    reorderingSalaries,
    row0,
    salDragArmedRowRef,
    salDragClientYRef,
    salRowDragState,
    salTableWrapperRef,
    salariesSearch,
    salarySort,
    salarySyncBusy,
    selectedClient,
    selectedExpCell,
    selectedFyIdx,
    setCopySectionModal,
    setDeleteEmpPrompt,
    setFillDragState,
    setMobileManageSalOpen,
    setNewEmpDelPct,
    setNewEmpEndDate,
    setNewEmpFte,
    setNewEmpName,
    setNewEmpPension,
    setNewEmpSalary,
    setNewEmpStartDate,
    setPlannedBonusesOpen,
    setPullEmployeesOpen,
    setSalRowDragState,
    setSalariesSearch,
    setSalaryIncreasesOpen,
    setSalarySort,
    setTempAdjustmentsOpen,
    thousandsSeparator,
  } = ctx;
  return (
    <>
          {/* ═════════════════════════════════════════════════════════════════ */}
          {/* 2. SALARIES SUB-SECTION (Rows 58 to 112 + Dividends Row 119)     */}
          {/* ═════════════════════════════════════════════════════════════════ */}
          <div
            style={{
              background: "#ffffff",
              borderRadius: "8px",
              boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
              border: "1px solid #cbd5e1",
              overflow: "hidden",
            }}
          >
            {/* Section Header */}
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: "10px",
                padding: "12px 18px",
                background: "#f8fafc",
                borderBottom: "1px solid #e2e8f0",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#1e293b" }}>
                  Salaries & staff costs
                </h3>
                <span
                  style={{
                    fontSize: "var(--pma-text-sm, 12px)",
                    background: "#e0e7ff",
                    color: "#3730a3",
                    padding: "2px 8px",
                    borderRadius: "12px",
                    fontWeight: 600,
                  }}
                >
                  {activeEmployeeCount} active
                </span>
                {salarySort.key === "manual" && (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                    <span
                      style={{
                        fontSize: "var(--pma-text-xs, 11px)",
                        background: "#f1f5f9",
                        color: "#475569",
                        padding: "2px 8px",
                        borderRadius: "12px",
                        fontWeight: 600,
                        border: "1px solid #cbd5e1",
                      }}
                    >
                      Custom order
                    </span>
                    <button
                      type="button"
                      onClick={() => setSalarySort({ key: "name", dir: "asc" })}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "4px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: "#312e81",
                        fontSize: "var(--pma-text-xs, 11px)",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Sort A–Z
                    </button>
                  </span>
                )}
              </div>

              <div className="budget-sal-header-controls" style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                <div className="budget-sal-desktop-actions" style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                {canViewSalaries && canManageBudget && activeFyStartYm && (
                  <label
                    title={
                      isActiveFyLocked
                        ? "Unlock this financial year to change live salary alignment"
                        : "Mirror live employees, dividends, salary increases, planned bonuses, and temporary adjustments into this financial year"
                    }
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                      padding: "4px 10px",
                      borderRadius: "999px",
                      border: `1px solid ${isActiveFySalarySynced ? "#0f766e" : "#cbd5e1"}`,
                      background: isActiveFySalarySynced ? "#f0fdfa" : "#ffffff",
                      color: isActiveFySalarySynced ? "#0f766e" : "#334155",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      cursor: isActiveFyLocked || salarySyncBusy ? "not-allowed" : "pointer",
                      opacity: isActiveFyLocked ? 0.65 : 1,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={isActiveFySalarySynced}
                      disabled={isActiveFyLocked || salarySyncBusy}
                      onChange={(e) => handleToggleSalaryLiveSync(e.target.checked)}
                    />
                    {salarySyncBusy && <Spinner size={11} color="#0f766e" />}
                    <span>Keep aligned with live salaries</span>
                  </label>
                )}
                {canViewSalaries && isActiveFySalarySynced && (
                  <span
                    style={{
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      padding: "3px 8px",
                      borderRadius: "999px",
                      background: "#ccfbf1",
                      color: "#115e59",
                      fontWeight: 600,
                    }}
                  >
                    Synced with live salaries
                  </span>
                )}
                {canViewSalaries && isAdmin && (
                  <>
                    {canEditSalaries && (
                      <button
                        type="button"
                        onClick={() => setPullEmployeesOpen(true)}
                        style={{
                          padding: "5px 10px",
                          borderRadius: "4px",
                          border: "1px solid #4f46e5",
                          background: "#eef2ff",
                          color: "#312e81",
                          fontSize: "var(--pma-text-sm, 12px)",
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
                        onClick={() => setCopySectionModal({ isOpen: true, section: "salary" })}
                        style={{
                          padding: "5px 10px",
                          borderRadius: "4px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: "#334155",
                          fontSize: "var(--pma-text-sm, 12px)",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        {selectedFyIdx > 0
                          ? `Copy from ${formatCleanFyLabel(fyConfigs[selectedFyIdx - 1]?.label, `FY${selectedFyIdx}`)}`
                          : "Copy from another FY"}
                      </button>
                    )}
                    <button
                      type="button"
                      title={!canEditSalaries ? "View only (locked or synced with live salaries)" : undefined}
                      onClick={() => setSalaryIncreasesOpen(true)}
                      style={{
                        padding: "5px 10px",
                        borderRadius: "4px",
                        border: "1px solid #4338ca",
                        background: activeSalaryIncreaseRuleCount > 0 ? "#312e81" : "#ffffff",
                        color: activeSalaryIncreaseRuleCount > 0 ? "#ffffff" : "#312e81",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: "pointer",
                        opacity: canEditSalaries ? 1 : 0.72,
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                      }}
                    >
                      <span>Salary increases{!canEditSalaries ? " (view only)" : ""}</span>
                      {activeSalaryIncreaseRuleCount > 0 && (
                        <span
                          style={{
                            background: "#c7d2fe",
                            color: "#1e1b4b",
                            borderRadius: "10px",
                            padding: "0 6px",
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: 700,
                          }}
                        >
                          {activeSalaryIncreaseRuleCount}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={!canEditSalaries}
                      title={!canEditSalaries ? "Synced with live salaries — edit temporary adjustments in Salaries or turn off alignment first" : undefined}
                      onClick={() => canEditSalaries && setTempAdjustmentsOpen({ initialTab: "list", initialEmployeeId: "" })}
                      style={{
                        padding: "5px 10px",
                        borderRadius: "4px",
                        border: "1px solid #d97706",
                        background: activeBudgetTempAdjCount > 0 ? "#92400e" : "#ffffff",
                        color: activeBudgetTempAdjCount > 0 ? "#ffffff" : "#92400e",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: canEditSalaries ? "pointer" : "not-allowed",
                        opacity: canEditSalaries ? 1 : 0.55,
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                      }}
                    >
                      <span>Temporary adjustments</span>
                      {activeBudgetTempAdjCount > 0 && (
                        <span
                          style={{
                            background: "#fde68a",
                            color: "#78350f",
                            borderRadius: "10px",
                            padding: "0 6px",
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: 700,
                          }}
                        >
                          {activeBudgetTempAdjCount}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      title={!canEditSalaries ? "View only (locked or synced with live salaries)" : undefined}
                      onClick={() => setPlannedBonusesOpen(true)}
                      style={{
                        padding: "5px 10px",
                        borderRadius: "4px",
                        border: "1px solid #0f766e",
                        background: activePlannedBonusCount > 0 ? "#0f766e" : "#ffffff",
                        color: activePlannedBonusCount > 0 ? "#ffffff" : "#0f766e",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                      }}
                    >
                      <span>Planned bonuses</span>
                      {activePlannedBonusCount > 0 && (
                        <span
                          style={{
                            background: "#ccfbf1",
                            color: "#115e59",
                            borderRadius: "10px",
                            padding: "0 6px",
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: 700,
                          }}
                        >
                          {activePlannedBonusCount}
                        </span>
                      )}
                    </button>
                  </>
                )}
                </div>
                {canViewSalaries && canManageBudget && (
                  <button
                    type="button"
                    className="budget-mobile-manage-btn"
                    onClick={() => setMobileManageSalOpen(true)}
                    style={{
                      alignItems: "center",
                      gap: "5px",
                      padding: "4px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#312e81",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    <span>Manage salaries</span>
                    {activeSalaryToolsBadge > 0 && (
                      <span
                        style={{
                          padding: "0 5px",
                          borderRadius: "999px",
                          background: "#e0e7ff",
                          color: "#312e81",
                          fontSize: "var(--pma-text-2xs, 10.5px)",
                          fontWeight: 700,
                        }}
                      >
                        {activeSalaryToolsBadge}
                      </span>
                    )}
                  </button>
                )}
                <DeferredSearchInput
                  resetKey={selectedClient?.clientId || selectedClient?.clientName || ""}
                  type="text"
                  placeholder="Search staff..."
                  value={salariesSearch}
                  onChange={(e) => setSalariesSearch(e.target.value)}
                  showClearButton
                  spinnerSize={11}
                  spinnerRight="6px"
                  style={{
                    padding: "4px 8px",
                    borderRadius: "4px",
                    border: "1px solid #cbd5e1",
                    fontSize: "var(--pma-text-sm, 12px)",
                    outline: "none",
                    width: "160px",
                  }}
                />
              </div>
            </div>

            {/* Content Table */}
            {!canViewSalaries && (
              <div style={{ padding: "16px 18px", fontSize: "var(--pma-text-base, 13px)", color: "#64748b", background: "#f8fafc" }}>
                Salary and dividend figures are restricted for your role.
              </div>
            )}
            {canViewSalaries && (
              <>
                <div ref={salTableWrapperRef} style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
                  <table
                    className="budget-salaries-table"
                    data-sum-currency={currencySymbol}
                    data-sum-thousands={thousandsSeparator}
                    data-sum-decimals="2"
                    style={{
                      width: "100%",
                      borderCollapse: "collapse",
                      fontSize: "var(--sal-font-size, 10.5px)",
                      fontFamily: "var(--font-pulse-sans)",
                    }}
                  >
                    <thead>
                      {(() => {
                        const renderSortArrow = (key) => {
                          if (salarySort.key !== key) return null;
                          return (
                            <span style={{ fontSize: "var(--pma-text-2xs, 8px)", marginLeft: "2px", opacity: 0.9 }}>
                              {salarySort.dir === "asc" ? "▲" : "▼"}
                            </span>
                          );
                        };
                        const getAriaSort = (key) =>
                          salarySort.key === key
                            ? salarySort.dir === "asc"
                              ? "ascending"
                              : "descending"
                            : "none";
                        return (
                          <tr style={{ background: "#312e81", color: "#ffffff" }}>
                            {isAdmin && (
                              <th
                                className="budget-drag-grip-col"
                                aria-label="Reorder"
                                style={{
                                  padding: "6px 2px",
                                  width: "22px",
                                  minWidth: "22px",
                                }}
                              />
                            )}
                            <th
                              onClick={() => handleToggleSalarySort("name")}
                              aria-sort={getAriaSort("name")}
                              title="Sort by name"
                              style={{
                                padding: "6px 6px",
                                textAlign: "left",
                                fontSize: "var(--sal-header-font-size, 10.5px)",
                                width: "var(--sal-name-max-w, 110px)",
                                maxWidth: "var(--sal-name-max-w, 110px)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                cursor: "pointer",
                                userSelect: "none",
                                whiteSpace: "nowrap",
                              }}
                            >
                              <span>Name</span>
                              {renderSortArrow("name")}
                            </th>
                            {isSalaryParityFy ? (
                              <>
                                <th
                                  onClick={() => handleToggleSalarySort("fteSalary")}
                                  aria-sort={getAriaSort("fteSalary")}
                                  title="Sort by FTE salary"
                                  style={{
                                    padding: "6px var(--sal-cell-px, 3px)",
                                    textAlign: "right",
                                    fontSize: "var(--sal-header-font-size, 10px)",
                                    lineHeight: 1.15,
                                    whiteSpace: "normal",
                                    cursor: "pointer",
                                    userSelect: "none",
                                  }}
                                >
                                  <span>FTE salary</span>
                                  {renderSortArrow("fteSalary")}
                                </th>
                                <th
                                  onClick={() => handleToggleSalarySort("fte")}
                                  aria-sort={getAriaSort("fte")}
                                  title="Sort by FTE"
                                  style={{
                                    padding: "6px 2px",
                                    textAlign: "center",
                                    width: "36px",
                                    fontSize: "var(--sal-header-font-size, 10px)",
                                    whiteSpace: "nowrap",
                                    cursor: "pointer",
                                    userSelect: "none",
                                  }}
                                >
                                  <span>FTE</span>
                                  {renderSortArrow("fte")}
                                </th>
                                <th
                                  onClick={() => handleToggleSalarySort("pensionOptIn")}
                                  aria-sort={getAriaSort("pensionOptIn")}
                                  title="Sort by workplace pension participation"
                                  style={{
                                    padding: "6px 2px",
                                    textAlign: "center",
                                    width: "46px",
                                    fontSize: "var(--sal-header-font-size, 10px)",
                                    whiteSpace: "nowrap",
                                    cursor: "pointer",
                                    userSelect: "none",
                                  }}
                                >
                                  <span>Pension</span>
                                  {renderSortArrow("pensionOptIn")}
                                </th>
                              </>
                            ) : (
                              <th
                                onClick={() => handleToggleSalarySort("equivSalary")}
                                aria-sort={getAriaSort("equivSalary")}
                                title="Sort by equivalent salary"
                                style={{
                                  padding: "6px var(--sal-cell-px, 3px)",
                                  textAlign: "right",
                                  fontSize: "var(--sal-header-font-size, 10px)",
                                  lineHeight: 1.15,
                                  whiteSpace: "normal",
                                  cursor: "pointer",
                                  userSelect: "none",
                                }}
                              >
                                <span>Equiv salary</span>
                                {renderSortArrow("equivSalary")}
                              </th>
                            )}
                            <th
                              onClick={() => handleToggleSalarySort("startDate")}
                              aria-sort={getAriaSort("startDate")}
                              title="Sort by start date"
                              style={{
                                padding: "6px 2px",
                                textAlign: "center",
                                fontSize: "var(--sal-header-font-size, 10px)",
                                whiteSpace: "nowrap",
                                cursor: "pointer",
                                userSelect: "none",
                              }}
                            >
                              <span>Start</span>
                              {renderSortArrow("startDate")}
                            </th>
                            <th
                              onClick={() => handleToggleSalarySort("endDate")}
                              aria-sort={getAriaSort("endDate")}
                              title="Sort by end date"
                              style={{
                                padding: "6px 2px",
                                textAlign: "center",
                                fontSize: "var(--sal-header-font-size, 10px)",
                                whiteSpace: "nowrap",
                                cursor: "pointer",
                                userSelect: "none",
                              }}
                            >
                              <span>End</span>
                              {renderSortArrow("endDate")}
                            </th>
                            <th
                              onClick={() => handleToggleSalarySort("deliveryPct")}
                              aria-sort={getAriaSort("deliveryPct")}
                              title="Sort by delivery %"
                              style={{
                                padding: "6px 3px",
                                textAlign: "center",
                                width: "42px",
                                fontSize: "var(--sal-header-font-size, 10.5px)",
                                whiteSpace: "nowrap",
                                cursor: "pointer",
                                userSelect: "none",
                              }}
                            >
                              <span>Del %</span>
                              {renderSortArrow("deliveryPct")}
                            </th>
                            {fyCols.map((cIdx, mIdx) => {
                              const mSortKey = `month_${mIdx}`;
                              return (
                                <th
                                  key={cIdx}
                                  onClick={() => handleToggleSalarySort(mSortKey)}
                                  aria-sort={getAriaSort(mSortKey)}
                                  title={`Sort by ${row0[cIdx]?.v || `M${cIdx}`}`}
                                  style={{
                                    padding: "6px var(--sal-cell-px, 3px)",
                                    textAlign: "right",
                                    fontSize: "var(--sal-header-font-size, 10px)",
                                    whiteSpace: "nowrap",
                                    borderLeft: "1px solid #4338ca",
                                    cursor: "pointer",
                                    userSelect: "none",
                                  }}
                                >
                                  <span>{row0[cIdx]?.v || `M${cIdx}`}</span>
                                  {renderSortArrow(mSortKey)}
                                </th>
                              );
                            })}
                            <th
                              onClick={() => handleToggleSalarySort("total")}
                              aria-sort={getAriaSort("total")}
                              title="Sort by FY total"
                              style={{
                                padding: "6px 4px",
                                textAlign: "right",
                                fontSize: "var(--sal-header-font-size, 10px)",
                                whiteSpace: "nowrap",
                                background: "#1e1b4b",
                                borderLeft: "1px solid #4338ca",
                                cursor: "pointer",
                                userSelect: "none",
                              }}
                            >
                              <span>Total</span>
                              {renderSortArrow("total")}
                            </th>
                            {isAdmin && (
                              <th
                                style={{
                                  padding: "6px 2px",
                                  width: "22px",
                                  textAlign: "center",
                                  background: "#1e1b4b",
                                }}
                              />
                            )}
                          </tr>
                        );
                      })()}
                    </thead>
                    <tbody>
                      {filteredSalaryRows.length === 0 && (
                        <tr>
                          <td
                            colSpan={isAdmin ? (isSalaryParityFy ? 22 : 20) : (isSalaryParityFy ? 20 : 18)}
                            style={{ padding: "14px 12px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-sm, 12.5px)" }}
                          >
                            <span>
                              No employees listed for {activeFyLabel}.
                              {isAdmin && canViewSalaries && " Use Add employee below, Pull latest employees, or "}
                            </span>
                            {isAdmin && canViewSalaries && fyConfigs.length > 1 && selectedFyIdx > 0 && (
                              <button
                                type="button"
                                onClick={() => setCopySectionModal({ isOpen: true, section: "salary" })}
                                style={{
                                  marginLeft: "4px",
                                  background: "none",
                                  border: "none",
                                  color: "#312e81",
                                  fontWeight: 700,
                                  textDecoration: "underline",
                                  cursor: "pointer",
                                  fontSize: "var(--pma-text-sm, 12.5px)",
                                }}
                              >
                                copy from {formatCleanFyLabel(fyConfigs[selectedFyIdx - 1]?.label, `FY${selectedFyIdx}`)}
                              </button>
                            )}
                          </td>
                        </tr>
                      )}
                      {filteredSalaryRows.map(({ sheetRow, row, hasContent }) => {
                        const rowMeta = activeItemMetaByRow?.[sheetRow] || activeItemMetaByRow?.[String(sheetRow)] || null;
                        const name = row[activeMetaCols.nameCol]?.v || "";
                        const equivRaw = row[activeMetaCols.equivCol]?.v ?? "";
                        const equivDisplay =
                          equivRaw !== "" && equivRaw !== null && equivRaw !== undefined
                            ? formatMoney2(parseNum(equivRaw))
                            : "";
                        const salFields = resolveBudgetSalaryFields({
                          equivSalary: parseNum(equivRaw),
                          fteSalary: rowMeta?.fteSalary,
                          fte: rowMeta?.fte,
                          pensionOptIn: rowMeta?.pensionOptIn,
                        });
                        const fteSalaryDisplay =
                          hasContent || salFields.fteSalary > 0 ? formatMoney2(salFields.fteSalary) : "";
                        const fteDisplay =
                          hasContent || salFields.fteSalary > 0 ? String(salFields.fte) : "";
                        const startMth = formatBudgetSalaryDate(row[activeMetaCols.startCol]?.v, { parseAllDates: true });
                        const endMth = formatBudgetSalaryDate(row[activeMetaCols.endCol]?.v, { parseAllDates: true });
                        const delPct = row[activeMetaCols.delCol]?.v ?? "";
                        const calcSalaryRow = computedModel?.salaryByRow?.[sheetRow] || null;
                        const canDragSalRow = canEditSalaries && !reorderingSalaries;
                        const isDraggingSalRow = salRowDragState?.draggedRow === sheetRow;
                        const isSalDropTarget =
                          salRowDragState &&
                          salRowDragState.draggedRow !== sheetRow &&
                          salRowDragState.overRow === sheetRow;
                        const salDropBefore = isSalDropTarget && salRowDragState.position === "before";
                        const salDropAfter = isSalDropTarget && salRowDragState.position === "after";

                        return (
                          <tr
                            key={rowMeta?.id || sheetRow}
                            draggable={canDragSalRow}
                            onDragStart={(e) => {
                              if (!canDragSalRow || fillDragRef.current || salDragArmedRowRef.current !== sheetRow) {
                                e.preventDefault();
                                return;
                              }
                              e.dataTransfer.effectAllowed = "move";
                              e.dataTransfer.setData("text/plain", String(sheetRow));
                              salDragClientYRef.current = typeof e.clientY === "number" ? e.clientY : null;
                              setSalRowDragState({ draggedRow: sheetRow, overRow: sheetRow, position: "before" });
                            }}
                            onDragOver={(e) => {
                              if (!salRowDragState) return;
                              e.preventDefault();
                              e.dataTransfer.dropEffect = "move";
                              if (!(e.clientX === 0 && e.clientY === 0)) {
                                salDragClientYRef.current = e.clientY;
                              }
                              if (salRowDragState.draggedRow === sheetRow) return;
                              const rect = e.currentTarget.getBoundingClientRect();
                              const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                              if (salRowDragState.overRow !== sheetRow || salRowDragState.position !== pos) {
                                setSalRowDragState((prev) =>
                                  prev ? { ...prev, overRow: sheetRow, position: pos } : prev
                                );
                              }
                            }}
                            onDrop={(e) => {
                              e.preventDefault();
                              const drag = salRowDragState;
                              setSalRowDragState(null);
                              salDragArmedRowRef.current = null;
                              salDragClientYRef.current = null;
                              if (drag?.draggedRow && drag.draggedRow !== sheetRow) {
                                const rect = e.currentTarget.getBoundingClientRect();
                                const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                                handleReorderSalaryRows(drag.draggedRow, sheetRow, pos);
                              }
                            }}
                            onDragEnd={() => {
                              setSalRowDragState(null);
                              salDragArmedRowRef.current = null;
                              salDragClientYRef.current = null;
                            }}
                            style={{
                              borderBottom: "1px solid #f1f5f9",
                              background: isDraggingSalRow ? "#eff6ff" : hasContent ? "#ffffff" : "#fafafa",
                              opacity: isDraggingSalRow ? 0.45 : 1,
                              boxShadow: salDropBefore
                                ? "inset 0 2px 0 #2563eb"
                                : salDropAfter
                                  ? "inset 0 -2px 0 #2563eb"
                                  : undefined,
                            }}
                          >
                            {isAdmin && (
                              <td
                                className="budget-drag-grip-col"
                                data-testid={`budget-sal-grip-${sheetRow}`}
                                onMouseDown={(e) => {
                                  e.stopPropagation();
                                  if (canEditSalaries && !reorderingSalaries) {
                                    salDragArmedRowRef.current = sheetRow;
                                  }
                                }}
                                title={
                                  !canEditSalaries
                                    ? "Synced with live salaries"
                                    : reorderingSalaries
                                      ? "Reordering..."
                                      : "Drag to reorder employee"
                                }
                                style={{
                                  width: "22px",
                                  minWidth: "22px",
                                  padding: "2px",
                                  textAlign: "center",
                                  cursor: !canEditSalaries ? "default" : reorderingSalaries ? "wait" : "grab",
                                  color: "#94a3b8",
                                  opacity: canEditSalaries ? 1 : 0.3,
                                  userSelect: "none",
                                  verticalAlign: "middle",
                                }}
                              >
                                <svg
                                  width="10"
                                  height="14"
                                  viewBox="0 0 12 16"
                                  fill="currentColor"
                                  aria-hidden="true"
                                  style={{ display: "inline-block", verticalAlign: "middle" }}
                                >
                                  <circle cx="3.5" cy="3" r="1.25" />
                                  <circle cx="8.5" cy="3" r="1.25" />
                                  <circle cx="3.5" cy="8" r="1.25" />
                                  <circle cx="8.5" cy="8" r="1.25" />
                                  <circle cx="3.5" cy="13" r="1.25" />
                                  <circle cx="8.5" cy="13" r="1.25" />
                                </svg>
                              </td>
                            )}
                            {/* Name */}
                            <EditableGridCell
                              sheetRow={sheetRow}
                              colIdx={activeMetaCols.nameCol}
                              value={name}
                              align="left"
                              compact={true}
                              truncate={true}
                              isSysAdmin={isSysAdmin}
                              isSelected={selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === activeMetaCols.nameCol}
                              editableOpts={getEditableOpts(sheetRow, activeMetaCols.nameCol, name)}
                              note={row[activeMetaCols.nameCol]?.note || ""}
                              onNoteClick={() =>
                                handleOpenNoteModal(
                                  sheetRow,
                                  activeMetaCols.nameCol,
                                  `Cell note: ${name || "Employee"} (Name)`,
                                  `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.nameCol + 1)}`
                                )
                              }
                            />

                            {/* Equiv Salary OR Parity FTE salary / FTE / Pension */}
                            {isSalaryParityFy ? (
                              <>
                                <EditableGridCell
                                  sheetRow={sheetRow}
                                  colIdx={SEMANTIC_COL_FTE_SALARY}
                                  value={fteSalaryDisplay}
                                  align="right"
                                  isCurrency={true}
                                  compact={true}
                                  formatDisplay={formatMoney2}
                                  isSysAdmin={isSysAdmin}
                                  isSelected={
                                    selectedExpCell?.sheetRow === sheetRow &&
                                    selectedExpCell?.colIdx === SEMANTIC_COL_FTE_SALARY
                                  }
                                  editableOpts={getEditableOpts(sheetRow, SEMANTIC_COL_FTE_SALARY, salFields.fteSalary)}
                                  note={row[activeMetaCols.equivCol]?.note || ""}
                                  sumProps={
                                    hasContent || salFields.fteSalary > 0
                                      ? {
                                          "data-sum-key": `bud_sal_fte_sal:${selectedFyIdx}:${sheetRow}`,
                                          "data-sum-value": salFields.fteSalary,
                                          "data-sum-decimals": "2",
                                        }
                                      : null
                                  }
                                  onNoteClick={() =>
                                    handleOpenNoteModal(
                                      sheetRow,
                                      activeMetaCols.equivCol,
                                      `Cell note: ${name || "Employee"} (FTE salary)`,
                                      `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.equivCol + 1)}`
                                    )
                                  }
                                />
                                <EditableGridCell
                                  sheetRow={sheetRow}
                                  colIdx={SEMANTIC_COL_FTE}
                                  value={fteDisplay}
                                  align="center"
                                  compact={true}
                                  isSysAdmin={isSysAdmin}
                                  isSelected={
                                    selectedExpCell?.sheetRow === sheetRow &&
                                    selectedExpCell?.colIdx === SEMANTIC_COL_FTE
                                  }
                                  editableOpts={getEditableOpts(sheetRow, SEMANTIC_COL_FTE, salFields.fte)}
                                />
                                <td
                                  style={{
                                    padding: "2px 2px",
                                    textAlign: "center",
                                    borderRight: "1px solid #f1f5f9",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {canEditSalaries ? (
                                    <select
                                      aria-label={`Pension participation for ${name || "employee"}`}
                                      value={salFields.hasPension ? "yes" : "no"}
                                      onChange={(e) =>
                                        handleUpdateSemanticSalaryField(
                                          sheetRow,
                                          "pensionOptIn",
                                          e.target.value === "yes"
                                        )
                                      }
                                      style={{
                                        padding: "1px 3px",
                                        fontSize: "var(--sal-num-font-size, 10px)",
                                        borderRadius: "4px",
                                        border: "1px solid #cbd5e1",
                                        background: salFields.hasPension ? "#f8fafc" : "#fef2f2",
                                        color: salFields.hasPension ? "#1e293b" : "#b91c1c",
                                        fontWeight: salFields.hasPension ? 500 : 600,
                                        cursor: "pointer",
                                      }}
                                    >
                                      <option value="yes">Yes</option>
                                      <option value="no">No</option>
                                    </select>
                                  ) : (
                                    <span style={{ fontSize: "var(--sal-num-font-size, 10px)", color: "#475569" }}>
                                      {salFields.hasPension ? "Yes" : "No"}
                                    </span>
                                  )}
                                </td>
                              </>
                            ) : (
                              <EditableGridCell
                                sheetRow={sheetRow}
                                colIdx={activeMetaCols.equivCol}
                                value={equivDisplay}
                                align="right"
                                isCurrency={true}
                                compact={true}
                                formatDisplay={formatMoney2}
                                isSysAdmin={isSysAdmin}
                                isSelected={selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === activeMetaCols.equivCol}
                                editableOpts={getEditableOpts(sheetRow, activeMetaCols.equivCol, equivRaw)}
                                note={row[activeMetaCols.equivCol]?.note || ""}
                                sumProps={
                                  equivRaw !== "" && equivRaw !== null && equivRaw !== undefined
                                    ? {
                                        "data-sum-key": `bud_sal_eq:${selectedFyIdx}:${sheetRow}`,
                                        "data-sum-value": parseNum(equivRaw),
                                        "data-sum-decimals": "2",
                                      }
                                    : null
                                }
                                onNoteClick={() =>
                                  handleOpenNoteModal(
                                    sheetRow,
                                    activeMetaCols.equivCol,
                                    `Cell note: ${name || "Employee"} (Salary)`,
                                    `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.equivCol + 1)}`
                                  )
                                }
                              />
                            )}

                            {/* Start Date */}
                            <td
                              style={{
                                position: "relative",
                                padding: "2px 2px",
                                textAlign: "center",
                                borderRight: "1px solid #f1f5f9",
                                whiteSpace: "nowrap",
                              }}
                            >
                              <BudgetDateCell
                                value={startMth}
                                emptyLabel="Set date"
                                isAdmin={canEditSalaries}
                                compact={true}
                                onCommit={(nextVal) => {
                                  if (nextVal !== startMth) {
                                    queueBatchSave([{ sheetRow, colIdx: activeMetaCols.startCol, value: nextVal }], [], { immediate: true });
                                  }
                                }}
                              />
                              <CellNoteIndicator
                                note={row[activeMetaCols.startCol]?.note || ""}
                                showAddOnHover={canEditSalaries}
                                onClick={() =>
                                  handleOpenNoteModal(
                                    sheetRow,
                                    activeMetaCols.startCol,
                                    `Cell note: ${name || "Employee"} (Start date)`,
                                    `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.startCol + 1)}`
                                  )
                                }
                              />
                            </td>

                            {/* End Date ("No end date" badge when blank) */}
                            <td
                              style={{
                                position: "relative",
                                padding: "2px 2px",
                                textAlign: "center",
                                borderRight: "1px solid #f1f5f9",
                                whiteSpace: "nowrap",
                              }}
                            >
                              <BudgetDateCell
                                value={endMth}
                                emptyLabel="No end date"
                                isAdmin={canEditSalaries}
                                compact={true}
                                onCommit={(nextVal) => {
                                  if (nextVal !== endMth) {
                                    queueBatchSave([{ sheetRow, colIdx: activeMetaCols.endCol, value: nextVal }], [], { immediate: true });
                                  }
                                }}
                              />
                              <CellNoteIndicator
                                note={row[activeMetaCols.endCol]?.note || ""}
                                showAddOnHover={canEditSalaries}
                                onClick={() =>
                                  handleOpenNoteModal(
                                    sheetRow,
                                    activeMetaCols.endCol,
                                    `Cell note: ${name || "Employee"} (End date)`,
                                    `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.endCol + 1)}`
                                  )
                                }
                              />
                            </td>

                            {/* Del % */}
                            <EditableGridCell
                              sheetRow={sheetRow}
                              colIdx={activeMetaCols.delCol}
                              value={delPct}
                              align="center"
                              isPercent={true}
                              compact={true}
                              isSysAdmin={isSysAdmin}
                              isSelected={selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === activeMetaCols.delCol}
                              editableOpts={getEditableOpts(sheetRow, activeMetaCols.delCol, delPct)}
                              note={row[activeMetaCols.delCol]?.note || ""}
                              onNoteClick={() =>
                                handleOpenNoteModal(
                                  sheetRow,
                                  activeMetaCols.delCol,
                                  `Cell note: ${name || "Employee"} (Delivery %)`,
                                  `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.delCol + 1)}`
                                )
                              }
                            />

                            {/* Live Monthly Salary Columns across FY (2 decimal places) */}
                            {fyCols.map((cIdx, mIdx) => {
                              const mCalc = calcSalaryRow?.months?.[mIdx] || null;
                              const numVal = mCalc ? mCalc.value : parseNum(row[cIdx]?.v);
                              const hasIncrease = Boolean(mCalc?.hasIncrease);
                              const hasTempAdj = Boolean(mCalc?.hasTemporaryAdjustment);
                              const hasBonus = Boolean(mCalc?.hasPlannedBonus);
                              const statRecovVal = Number(mCalc?.statutoryRecovery) || 0;
                              const cellDisplay = hasContent || Math.abs(numVal) > 0.005 || hasTempAdj || hasBonus ? formatMoney2(numVal) : "";
                              const ruleDetails = hasIncrease
                                ? (mCalc.appliedRules || [])
                                    .map((r) => r.label || `${r.adjustmentType === "pct" ? `${r.value}%` : formatMoney2(r.value)} from ${r.effectiveDate}`)
                                    .join("; ")
                                : "";
                              const bonusDetails = hasBonus
                                ? (mCalc.matchedBonuses || [])
                                    .map((b) => `${formatMoney2(b.amount)}${b.label ? ` (${b.label})` : ""}`)
                                    .join(" + ")
                                : "";
                              let tooltipTxt;
                              if (mCalc?.isStaticOverride) {
                                tooltipTxt = `Manual override: ${formatMoney2(numVal)}`;
                              } else if (hasTempAdj) {
                                tooltipTxt = `${mCalc.temporaryAdjustmentSummary || "Temporary salary adjustment"} · Net cost: Gross ${formatMoney2(mCalc.gross || 0)} + Er NIC ${formatMoney2(mCalc.erNic || 0)} + Er pension ${formatMoney2(mCalc.erPension || 0)}`;
                                if (statRecovVal > 0.005) {
                                  tooltipTxt += ` - HMRC recovery ${formatMoney2(statRecovVal)}`;
                                }
                                tooltipTxt += ` = ${formatMoney2(numVal)}`;
                                if (hasIncrease && ruleDetails) {
                                  tooltipTxt += ` (Effective FTE salary: ${formatMoney2(mCalc.effectiveSalary)} · ${ruleDetails})`;
                                }
                              } else if (isSalaryParityFy && mCalc && Number.isFinite(mCalc.gross) && Math.abs(numVal) > 0.005) {
                                tooltipTxt = `Gross: ${formatMoney2(mCalc.gross)} + Er NIC: ${formatMoney2(mCalc.erNic)} + Er pension: ${formatMoney2(mCalc.erPension)} = ${formatMoney2(numVal)}`;
                                if (hasIncrease) {
                                  tooltipTxt += ` (Effective FTE salary: ${formatMoney2(mCalc.effectiveSalary)}${ruleDetails ? ` · ${ruleDetails}` : ""})`;
                                }
                              } else if (hasIncrease) {
                                tooltipTxt = `Effective salary: ${formatMoney2(mCalc.effectiveSalary)} (${ruleDetails})`;
                              }
                              if (hasBonus && bonusDetails) {
                                tooltipTxt = tooltipTxt
                                  ? `${tooltipTxt} · Planned bonus: ${bonusDetails}`
                                  : `Planned bonus: ${bonusDetails} · Employer cost ${formatMoney2(numVal)}`;
                              }
                              return (
                                <td
                                  key={cIdx}
                                  title={tooltipTxt}
                                  data-sum-key={cellDisplay ? `bud_sal:${selectedFyIdx}:${sheetRow}:${cIdx}` : undefined}
                                  data-sum-value={cellDisplay ? numVal : undefined}
                                  style={{
                                    padding: "var(--sal-cell-py, 4px) var(--sal-cell-px, 3px)",
                                    textAlign: "right",
                                    borderLeft: "1px solid #f1f5f9",
                                    background: hasTempAdj ? "#fffbeb" : hasBonus ? "#f0fdfa" : hasIncrease ? "#eef2ff" : "transparent",
                                    color: hasTempAdj ? "#92400e" : hasBonus ? "#0f766e" : hasIncrease ? "#312e81" : "#334155",
                                    fontWeight: hasTempAdj || hasBonus || hasIncrease ? 600 : 400,
                                    fontSize: "var(--sal-num-font-size, 10px)",
                                    letterSpacing: "-0.015em",
                                    fontVariantNumeric: "tabular-nums",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {cellDisplay}
                                </td>
                              );
                            })}

                            {/* Live FY Total (2 decimal places) */}
                            <td
                              data-sum-key={hasContent || (calcSalaryRow?.total || 0) > 0 ? `bud_sal_tot:${selectedFyIdx}:${sheetRow}` : undefined}
                              data-sum-value={hasContent || (calcSalaryRow?.total || 0) > 0 ? (calcSalaryRow?.total || 0) : undefined}
                              style={{
                                padding: "var(--sal-cell-py, 4px) 4px",
                                textAlign: "right",
                                fontWeight: 700,
                                background: "#f8fafc",
                                borderLeft: "1px solid #e2e8f0",
                                fontSize: "var(--sal-num-font-size, 10px)",
                                letterSpacing: "-0.015em",
                                fontVariantNumeric: "tabular-nums",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {hasContent || (calcSalaryRow?.total || 0) > 0 ? formatMoney2(calcSalaryRow?.total || 0) : ""}
                            </td>

                            {isAdmin && (
                              <td style={{ padding: "3px 2px", textAlign: "center", background: "#f8fafc", borderLeft: "1px solid #f1f5f9" }}>
                                {canEditSalaries && (
                                <button
                                  type="button"
                                  title={`Remove ${name || "employee"}`}
                                  onClick={() =>
                                    setDeleteEmpPrompt({
                                      sheetRow,
                                      budgetItemUuid: rowMeta?.id || null,
                                      name: name || "Employee",
                                    })
                                  }
                                  style={{
                                    background: "none",
                                    border: "none",
                                    color: "#94a3b8",
                                    cursor: "pointer",
                                    padding: "2px 3px",
                                    borderRadius: "4px",
                                    fontSize: "var(--pma-text-xs, 11px)",
                                    lineHeight: 1,
                                  }}
                                  onMouseEnter={(e) => {
                                    e.currentTarget.style.color = "#dc2626";
                                    e.currentTarget.style.background = "#fee2e2";
                                  }}
                                  onMouseLeave={(e) => {
                                    e.currentTarget.style.color = "#94a3b8";
                                    e.currentTarget.style.background = "transparent";
                                  }}
                                >
                                  ✕
                                </button>
                                )}
                              </td>
                            )}
                          </tr>
                        );
                      })}

                      {/* ── Dividends Row (Row 119, 2 decimal places) ── */}
                      {matrix[118] && (
                        <tr style={{ background: "#fefce8", borderTop: "2px solid #fef08a", fontWeight: 600 }}>
                          {isAdmin && <td style={{ background: "#fefce8" }} />}
                          <td
                            style={{
                              padding: "4px 6px",
                              color: "#854d0e",
                              maxWidth: "var(--sal-name-max-w, 110px)",
                            }}
                          >
                            <div
                              style={{
                                display: "flex",
                                flexWrap: "wrap",
                                alignItems: "center",
                                gap: "2px 4px",
                                lineHeight: 1.2,
                              }}
                            >
                              <span>{matrix[118][0]?.v || "Div in lieu of salary"}</span>
                              <span
                                style={{
                                  fontSize: "var(--pma-text-2xs, 8.5px)",
                                  background: "#fef08a",
                                  color: "#854d0e",
                                  padding: "1px 4px",
                                  borderRadius: "4px",
                                }}
                              >
                                Dividends
                              </span>
                            </div>
                          </td>
                          <td
                            style={{
                              padding: "4px var(--sal-cell-px, 3px)",
                              textAlign: "right",
                              color: "#94a3b8",
                              fontSize: "var(--sal-num-font-size, 10px)",
                            }}
                          >
                            —
                          </td>
                          {isSalaryParityFy && (
                            <>
                              <td
                                style={{
                                  padding: "4px 2px",
                                  textAlign: "center",
                                  color: "#94a3b8",
                                  fontSize: "var(--sal-num-font-size, 10px)",
                                }}
                              >
                                —
                              </td>
                              <td
                                style={{
                                  padding: "4px 2px",
                                  textAlign: "center",
                                  color: "#94a3b8",
                                  fontSize: "var(--sal-num-font-size, 10px)",
                                }}
                              >
                                —
                              </td>
                            </>
                          )}
                          <td
                            style={{
                              padding: "4px 2px",
                              textAlign: "center",
                              color: "#94a3b8",
                              fontSize: "var(--sal-num-font-size, 10px)",
                            }}
                          >
                            —
                          </td>
                          <td
                            style={{
                              padding: "4px 2px",
                              textAlign: "center",
                              color: "#94a3b8",
                              fontSize: "var(--sal-num-font-size, 10px)",
                            }}
                          >
                            —
                          </td>

                          {/* Del % (Col E) - Editable */}
                          <EditableGridCell
                            sheetRow={119}
                            colIdx={4}
                            value={matrix[118][4]?.v ?? "0%"}
                            align="center"
                            isPercent={true}
                            compact={true}
                            isSysAdmin={isSysAdmin}
                            isSelected={selectedExpCell?.sheetRow === 119 && selectedExpCell?.colIdx === 4}
                            editableOpts={getEditableOpts(119, 4, matrix[118][4]?.v ?? "0%")}
                            note={matrix[118][4]?.note || ""}
                            onNoteClick={() =>
                              handleOpenNoteModal(119, 4, "Cell note: Dividends (Delivery %)", "Row 119, Col E")
                            }
                          />

                          {/* Monthly Dividend Cells - Editable (2 decimal places) */}
                          {fyCols.map((cIdx, mIdx) => {
                            const cell = matrix[118][cIdx];
                            const opts = getEditableOpts(119, cIdx, cell?.v);
                            const hasVal = cell?.v !== undefined && cell?.v !== null && cell?.v !== "";
                            const displayDiv = hasVal ? formatMoney2(parseNum(cell?.v)) : "";
                            const isDivFillTarget = Boolean(
                              fillDragState?.section === "dividends" &&
                              fillDragState.startRow === 119 &&
                              mIdx >= Math.min(fillDragState.startMIdx, fillDragState.targetMIdx) &&
                              mIdx <= Math.max(fillDragState.startMIdx, fillDragState.targetMIdx)
                            );
                            return (
                              <EditableGridCell
                                key={cIdx}
                                sheetRow={119}
                                colIdx={cIdx}
                                value={displayDiv}
                                align="right"
                                isCurrency={true}
                                compact={true}
                                formatDisplay={formatMoney2}
                                isSysAdmin={isSysAdmin}
                                isSelected={selectedExpCell?.sheetRow === 119 && selectedExpCell?.colIdx === cIdx}
                                editableOpts={opts}
                                note={cell?.note || ""}
                                isInFillRange={isDivFillTarget}
                                dragCellProps={{
                                  "data-budget-drag-section": "dividends",
                                  "data-budget-row": 119,
                                  "data-budget-col": cIdx,
                                  "data-budget-midx": mIdx,
                                }}
                                onMouseEnterCell={() => {
                                  if (!fillDragRef.current || fillDragRef.current.section !== "dividends") return;
                                  const updated = { ...fillDragRef.current, targetRow: 119, targetCol: cIdx, targetMIdx: mIdx };
                                  fillDragRef.current = updated;
                                  setFillDragState(updated);
                                }}
                                fillHandleProps={
                                  canEditSalaries && !opts?.isEditing
                                    ? {
                                        onMouseDown: (e) => {
                                          e.stopPropagation();
                                          e.preventDefault();
                                          const drag = {
                                            section: "dividends",
                                            startRow: 119,
                                            startCol: cIdx,
                                            startMIdx: mIdx,
                                            targetRow: 119,
                                            targetCol: cIdx,
                                            targetMIdx: mIdx,
                                            value: parseNum(cell?.v),
                                          };
                                          fillDragRef.current = drag;
                                          setFillDragState(drag);
                                        },
                                      }
                                    : null
                                }
                                sumProps={
                                  hasVal
                                    ? {
                                        "data-sum-key": `bud_div:${selectedFyIdx}:${cIdx}`,
                                        "data-sum-value": parseNum(cell?.v),
                                        "data-sum-decimals": "2",
                                      }
                                    : null
                                }
                                onNoteClick={() =>
                                  handleOpenNoteModal(
                                    119,
                                    cIdx,
                                    "Cell note: Dividends",
                                    `${monthHeaders[mIdx] || `Month ${mIdx + 1}`} (Row 119, Col ${colIndexToLetter(cIdx + 1)})`
                                  )
                                }
                              />
                            );
                          })}

                          <td
                            data-sum-key={`bud_div_tot:${selectedFyIdx}`}
                            data-sum-value={fyCols.reduce((s, cIdx) => s + parseNum(matrix[118][cIdx]?.v), 0)}
                            style={{
                              padding: "4px 4px",
                              textAlign: "right",
                              fontWeight: 700,
                              background: "#fef9c3",
                              fontSize: "var(--sal-num-font-size, 10px)",
                              letterSpacing: "-0.015em",
                              fontVariantNumeric: "tabular-nums",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {formatMoney2(fyCols.reduce((s, cIdx) => s + parseNum(matrix[118][cIdx]?.v), 0))}
                          </td>
                          {isAdmin && <td style={{ background: "#fefce8" }} />}
                        </tr>
                      )}
                    </tbody>
                    <tfoot>
                      {(() => {
                        const totEquiv = filteredSalaryRows.reduce((s, { row }) => s + parseNum(row[activeMetaCols.equivCol]?.v), 0);
                        const totFteSal = filteredSalaryRows.reduce((s, { sheetRow, row }) => {
                          const meta = activeItemMetaByRow?.[sheetRow] || activeItemMetaByRow?.[String(sheetRow)] || null;
                          return (
                            s +
                            resolveBudgetSalaryFields({
                              equivSalary: parseNum(row[activeMetaCols.equivCol]?.v),
                              fteSalary: meta?.fteSalary,
                              fte: meta?.fte,
                              pensionOptIn: meta?.pensionOptIn,
                            }).fteSalary
                          );
                        }, 0);
                        const totMonthsPreEa = fyCols.map((cIdx, mIdx) =>
                          filteredSalaryRows.reduce(
                            (s, { sheetRow, row }) =>
                              s + (computedModel?.salaryByRow?.[sheetRow]?.months?.[mIdx]?.value ?? parseNum(row[cIdx]?.v)),
                            0
                          ) + (matrix[118] ? parseNum(matrix[118][cIdx]?.v) : 0)
                        );
                        const eaClaimedMonths = fyCols.map((_, mIdx) =>
                          isSalaryParityFy && !salariesSearch.trim()
                            ? Number(computedModel?.eaClaimedByMonth?.[mIdx]) || 0
                            : 0
                        );
                        const showEaFooterRows =
                          isSalaryParityFy && !salariesSearch.trim() && eaClaimedMonths.some((v) => v > 0.005);
                        const totMonths = totMonthsPreEa.map((v, mIdx) => v - eaClaimedMonths[mIdx]);
                        const preEaGrandTotal = totMonthsPreEa.reduce((s, v) => s + v, 0);
                        const eaGrandTotal = eaClaimedMonths.reduce((s, v) => s + v, 0);
                        const grandTotal = totMonths.reduce((s, v) => s + v, 0);
                        return (
                          <>
                            {showEaFooterRows && (
                              <>
                                <tr
                                  style={{
                                    background: "#f8fafc",
                                    borderTop: "2px solid #cbd5e1",
                                    color: "#334155",
                                    fontWeight: 600,
                                  }}
                                >
                                  {isAdmin && <td style={{ background: "#f8fafc" }} />}
                                  <td
                                    style={{
                                      padding: "5px 6px",
                                      fontSize: "var(--sal-font-size, 10.5px)",
                                      lineHeight: 1.2,
                                      maxWidth: "var(--sal-name-max-w, 110px)",
                                      whiteSpace: "normal",
                                    }}
                                  >
                                    Subtotal salaries (before Employment Allowance)
                                  </td>
                                  <td
                                    style={{
                                      padding: "5px var(--sal-cell-px, 3px)",
                                      textAlign: "right",
                                      fontSize: "var(--sal-num-font-size, 10px)",
                                      fontVariantNumeric: "tabular-nums",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {formatMoney2(totFteSal)}
                                  </td>
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  {totMonthsPreEa.map((mv, mIdx) => (
                                    <td
                                      key={fyCols[mIdx]}
                                      style={{
                                        padding: "5px var(--sal-cell-px, 3px)",
                                        textAlign: "right",
                                        borderLeft: "1px solid #e2e8f0",
                                        fontSize: "var(--sal-num-font-size, 10px)",
                                        letterSpacing: "-0.015em",
                                        fontVariantNumeric: "tabular-nums",
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      {formatMoney2(mv)}
                                    </td>
                                  ))}
                                  <td
                                    style={{
                                      padding: "5px 4px",
                                      textAlign: "right",
                                      background: "#f1f5f9",
                                      borderLeft: "1px solid #cbd5e1",
                                      fontSize: "var(--sal-num-font-size, 10px)",
                                      letterSpacing: "-0.015em",
                                      fontVariantNumeric: "tabular-nums",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {formatMoney2(preEaGrandTotal)}
                                  </td>
                                  {isAdmin && <td style={{ background: "#f8fafc" }} />}
                                </tr>
                                <tr
                                  style={{
                                    background: "#f0fdf4",
                                    borderTop: "1px solid #bbf7d0",
                                    color: "#166534",
                                    fontWeight: 600,
                                  }}
                                >
                                  {isAdmin && <td style={{ background: "#f0fdf4" }} />}
                                  <td
                                    style={{
                                      padding: "5px 6px",
                                      fontSize: "var(--sal-font-size, 10.5px)",
                                      lineHeight: 1.2,
                                      maxWidth: "var(--sal-name-max-w, 110px)",
                                      whiteSpace: "normal",
                                    }}
                                  >
                                    Less: Employment Allowance
                                  </td>
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  {eaClaimedMonths.map((mv, mIdx) => {
                                    const step = computedModel?.eaSteps?.[mIdx];
                                    const eaTitle = step
                                      ? `Employment Allowance claimed: ${formatMoney2(mv)} (Available: ${formatMoney2(step.eaAvailable)}, Remaining: ${formatMoney2(step.eaRemaining)})`
                                      : undefined;
                                    return (
                                      <td
                                        key={fyCols[mIdx]}
                                        title={eaTitle}
                                        style={{
                                          padding: "5px var(--sal-cell-px, 3px)",
                                          textAlign: "right",
                                          borderLeft: "1px solid #bbf7d0",
                                          fontSize: "var(--sal-num-font-size, 10px)",
                                          letterSpacing: "-0.015em",
                                          fontVariantNumeric: "tabular-nums",
                                          whiteSpace: "nowrap",
                                        }}
                                      >
                                        {mv > 0.005 ? `-${formatMoney2(mv)}` : "—"}
                                      </td>
                                    );
                                  })}
                                  <td
                                    style={{
                                      padding: "5px 4px",
                                      textAlign: "right",
                                      background: "#dcfce7",
                                      borderLeft: "1px solid #86efac",
                                      fontSize: "var(--sal-num-font-size, 10px)",
                                      letterSpacing: "-0.015em",
                                      fontVariantNumeric: "tabular-nums",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {eaGrandTotal > 0.005 ? `-${formatMoney2(eaGrandTotal)}` : "—"}
                                  </td>
                                  {isAdmin && <td style={{ background: "#f0fdf4" }} />}
                                </tr>
                              </>
                            )}
                            <tr
                              style={{
                                background: "#eef2ff",
                                borderTop: "2px solid #312e81",
                                color: "#1e1b4b",
                                fontWeight: 700,
                              }}
                            >
                              {isAdmin && <td style={{ background: "#eef2ff" }} />}
                              <td
                                style={{
                                  padding: "6px 6px",
                                  fontSize: "var(--sal-font-size, 10.5px)",
                                  lineHeight: 1.2,
                                  maxWidth: "var(--sal-name-max-w, 110px)",
                                  whiteSpace: "normal",
                                }}
                              >
                                Total salaries &amp; staff costs
                              </td>
                              <td
                                data-sum-key={`bud_sal_gtot_eq:${selectedFyIdx}`}
                                data-sum-value={isSalaryParityFy ? totFteSal : totEquiv}
                                style={{
                                  padding: "6px var(--sal-cell-px, 3px)",
                                  textAlign: "right",
                                  fontSize: "var(--sal-num-font-size, 10px)",
                                  letterSpacing: "-0.015em",
                                  fontVariantNumeric: "tabular-nums",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {showEaFooterRows ? "" : formatMoney2(isSalaryParityFy ? totFteSal : totEquiv)}
                              </td>
                              {isSalaryParityFy && (
                                <>
                                  <td style={{ padding: "6px 2px" }} />
                                  <td style={{ padding: "6px 2px" }} />
                                </>
                              )}
                              <td style={{ padding: "6px 2px" }} />
                              <td style={{ padding: "6px 2px" }} />
                              <td style={{ padding: "6px 2px" }} />
                              {totMonths.map((mv, mIdx) => (
                                <td
                                  key={fyCols[mIdx]}
                                  data-sum-key={`bud_sal_gtot:${selectedFyIdx}:${mIdx}`}
                                  data-sum-value={mv}
                                  style={{
                                    padding: "6px var(--sal-cell-px, 3px)",
                                    textAlign: "right",
                                    borderLeft: "1px solid #c7d2fe",
                                    fontSize: "var(--sal-num-font-size, 10px)",
                                    letterSpacing: "-0.015em",
                                    fontVariantNumeric: "tabular-nums",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {formatMoney2(mv)}
                                </td>
                              ))}
                              <td
                                data-sum-key={`bud_sal_gtot_fy:${selectedFyIdx}`}
                                data-sum-value={grandTotal}
                                style={{
                                  padding: "6px 4px",
                                  textAlign: "right",
                                  background: "#e0e7ff",
                                  borderLeft: "1px solid #a5b4fc",
                                  fontSize: "var(--sal-num-font-size, 10px)",
                                  letterSpacing: "-0.015em",
                                  fontVariantNumeric: "tabular-nums",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {formatMoney2(grandTotal)}
                              </td>
                              {isAdmin && <td style={{ background: "#eef2ff" }} />}
                            </tr>
                            {!salariesSearch.trim() && (Number(computedModel?.statRecovTotal) || 0) > 0.005 && (
                              <tr
                                style={{
                                  background: "#f0fdfa",
                                  borderTop: "1px solid #99f6e4",
                                  color: "#0f766e",
                                  fontWeight: 600,
                                }}
                              >
                                {isAdmin && <td style={{ background: "#f0fdfa" }} />}
                                <td
                                  title="Informational total — already netted from affected employee rows and Total salaries above"
                                  style={{
                                    padding: "5px 6px",
                                    fontSize: "var(--sal-font-size, 10px)",
                                    lineHeight: 1.2,
                                    maxWidth: "var(--sal-name-max-w, 110px)",
                                    whiteSpace: "normal",
                                  }}
                                >
                                  Includes HMRC statutory recovery (netted above)
                                </td>
                                <td style={{ padding: "5px 2px" }} />
                                {isSalaryParityFy && (
                                  <>
                                    <td style={{ padding: "5px 2px" }} />
                                    <td style={{ padding: "5px 2px" }} />
                                  </>
                                )}
                                <td style={{ padding: "5px 2px" }} />
                                <td style={{ padding: "5px 2px" }} />
                                <td style={{ padding: "5px 2px" }} />
                                {(computedModel?.statRecovByMonth || new Array(12).fill(0)).map((sr, mIdx) => (
                                  <td
                                    key={fyCols[mIdx]}
                                    title={sr > 0.005 ? `HMRC statutory pay recovery already netted above: -${formatMoney2(sr)}` : undefined}
                                    style={{
                                      padding: "5px var(--sal-cell-px, 3px)",
                                      textAlign: "right",
                                      borderLeft: "1px solid #ccfbf1",
                                      fontSize: "var(--sal-num-font-size, 10px)",
                                      letterSpacing: "-0.015em",
                                      fontVariantNumeric: "tabular-nums",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {sr > 0.005 ? `-${formatMoney2(sr)}` : "—"}
                                  </td>
                                ))}
                                <td
                                  style={{
                                    padding: "5px 4px",
                                    textAlign: "right",
                                    background: "#ccfbf1",
                                    borderLeft: "1px solid #5eead4",
                                    fontSize: "var(--sal-num-font-size, 10px)",
                                    letterSpacing: "-0.015em",
                                    fontVariantNumeric: "tabular-nums",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  -{formatMoney2(computedModel?.statRecovTotal || 0)}
                                </td>
                                {isAdmin && <td style={{ background: "#f0fdfa" }} />}
                              </tr>
                            )}
                          </>
                        );
                      })()}
                    </tfoot>
                  </table>
                </div>

                {/* Inline Add Employee Bar */}
                {canEditSalaries && (
                  <form
                    className="budget-inline-add-form"
                    onSubmit={handleAddSalaryEmployee}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: "10px",
                      padding: "10px 18px",
                      background: "#f8fafc",
                      borderTop: "1px solid #e2e8f0",
                    }}
                  >
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#312e81" }}>
                      Add employee:
                    </span>
                    <input
                      type="text"
                      value={newEmpName}
                      onChange={(e) => setNewEmpName(e.target.value)}
                      placeholder="Employee name..."
                      maxLength={150}
                      style={{
                        padding: "5px 9px",
                        borderRadius: "5px",
                        border: "1px solid #cbd5e1",
                        fontSize: "var(--pma-text-sm, 12.5px)",
                        minWidth: "180px",
                        background: "#ffffff",
                      }}
                    />
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                      <span>{isSalaryParityFy ? `FTE salary (${currencySymbol}):` : `Equiv salary (${currencySymbol}):`}</span>
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        value={newEmpSalary}
                        onChange={(e) => setNewEmpSalary(e.target.value)}
                        placeholder="0.00"
                        style={{
                          width: "96px",
                          padding: "5px 6px",
                          borderRadius: "5px",
                          border: "1px solid #cbd5e1",
                          fontSize: "var(--pma-text-sm, 12.5px)",
                          textAlign: "right",
                          background: "#ffffff",
                        }}
                      />
                    </label>
                    {isSalaryParityFy && (
                      <>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                          <span>FTE:</span>
                          <input
                            type="number"
                            min={0.01}
                            max={2}
                            step="0.05"
                            value={newEmpFte}
                            onChange={(e) => setNewEmpFte(e.target.value)}
                            style={{
                              width: "60px",
                              padding: "5px 6px",
                              borderRadius: "5px",
                              border: "1px solid #cbd5e1",
                              fontSize: "var(--pma-text-sm, 12.5px)",
                              textAlign: "right",
                              background: "#ffffff",
                            }}
                          />
                        </label>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                          <span>Pension:</span>
                          <select
                            value={newEmpPension ? "yes" : "no"}
                            onChange={(e) => setNewEmpPension(e.target.value === "yes")}
                            style={{
                              padding: "5px 6px",
                              borderRadius: "5px",
                              border: "1px solid #cbd5e1",
                              fontSize: "var(--pma-text-sm, 12.5px)",
                              background: "#ffffff",
                            }}
                          >
                            <option value="yes">Yes</option>
                            <option value="no">No</option>
                          </select>
                        </label>
                      </>
                    )}
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                      <span>Start:</span>
                      <BudgetDateCell
                        value={newEmpStartDate}
                        emptyLabel="Set start date"
                        isAdmin={true}
                        onCommit={(val) => setNewEmpStartDate(val)}
                      />
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                      <span>End:</span>
                      <BudgetDateCell
                        value={newEmpEndDate}
                        emptyLabel="No end date"
                        isAdmin={true}
                        onCommit={(val) => setNewEmpEndDate(val)}
                      />
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                      <span>Delivery %:</span>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={newEmpDelPct}
                        onChange={(e) => setNewEmpDelPct(e.target.value)}
                        style={{
                          width: "60px",
                          padding: "5px 6px",
                          borderRadius: "5px",
                          border: "1px solid #cbd5e1",
                          fontSize: "var(--pma-text-sm, 12.5px)",
                          textAlign: "right",
                          background: "#ffffff",
                        }}
                      />
                    </label>
                    <button
                      type="submit"
                      disabled={addingEmp || !newEmpName.trim()}
                      style={{
                        padding: "6px 12px",
                        borderRadius: "5px",
                        border: "none",
                        background: newEmpName.trim() ? "#312e81" : "#94a3b8",
                        color: "#ffffff",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: newEmpName.trim() && !addingEmp ? "pointer" : "not-allowed",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "6px",
                      }}
                    >
                      {addingEmp && <Spinner size={12} color="#ffffff" />}
                      <span>Add employee</span>
                    </button>
                  </form>
                )}
              </>
            )}
          </div>
    </>
  );
}
