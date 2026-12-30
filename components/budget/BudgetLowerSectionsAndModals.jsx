import React from "react";
import Spinner from "../Spinner";
import DeferredSearchInput from "../DeferredSearchInput";
import { toast } from "../../utils/toastManager";
import { formatCleanFyLabel, getBudgetFyMetaCols, normalizeBudgetCategoryName } from "../../utils/budgetCalcHelper";
import CellNoteModal from "../CellNoteModal";
import FormulaOverrideConfirmModal from "../FormulaOverrideConfirmModal";
import DeepDivePopover from "../portal/DeepDivePopover";
import BudgetNonOperatingSection from "./BudgetNonOperatingSection";
import { CopyBudgetSectionModal, PullEmployeesModal, SalaryIncreasesModal } from "./BudgetSalaryModals";
import BudgetPlannedBonusesModal from "./BudgetPlannedBonusesModal";
import TemporaryAdjustmentsModal from "../salaries/TemporaryAdjustmentsModal";
import ImportBudgetSpreadsheetModal from "./ImportBudgetSpreadsheetModal";
import { PortalMobileDrawer } from "../portal/PortalMobileDrawer";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { scrollGridCellIntoView } from "../../utils/spreadsheetNav";
import { parseFiniteTargetNumber } from "../../utils/clientTargetsHelper";
import { computeBudgetExpenseBulkCopyPlan, PullCurrentExpensesModal, PullPrevFyActualsModal } from "./BudgetExpensesModals";
import { colIndexToLetter, parseNum, parsePct, EditableBudgetCell, EditableGridCell } from "./BudgetEditableCells";

export function BudgetLowerSections({ ctx }) {
  const {
    activeContractorCount,
    activeExpenseCount,
    activeFyLabel,
    activeFyMonthYms,
    activeFyStartYm,
    activeItemMetaByRow,
    activeMetaCols,
    activeQuarterlyTargets,
    activeTargetTotal,
    activeTargetValues,
    addingContractor,
    addingExpCat,
    applyTargetMonthUpdates,
    budgetData,
    computedModel,
    contractorsSearch,
    copiedExpColumn,
    cosTargetError,
    cosTargetInput,
    currencySymbol,
    desCosColIdx,
    desCosPct,
    editingTargetCell,
    expDragArmedRowRef,
    expDragClientYRef,
    expHistory,
    expRowDragState,
    expTableWrapperRef,
    expensesFilter,
    expensesSearch,
    fillDragRef,
    fillDragState,
    filteredContractorRows,
    filteredExpenseRows,
    formatMoney,
    fyCols,
    fyConfigs,
    getEditableOpts,
    handleAddContractor,
    handleAddExpenseCategory,
    handleExpRedo,
    handleExpUndo,
    handleOpenNoteModal,
    handleReorderExpenseRows,
    handleServerPayloadApplied,
    handleToggleUseBudgetTargets,
    isAdmin,
    isEditingCosTarget,
    isRevMode,
    isSysAdmin,
    matrix,
    mobileManageExpOpen,
    setMobileManageExpOpen,
    monthHeaders,
    newContractorDelPct,
    newContractorName,
    newExpCatName,
    newExpDelPct,
    openDeleteBudgetRowPrompt,
    queueBatchSave,
    reorderingExpenses,
    row0,
    savingKey,
    savingTargets,
    selectedClient,
    selectedExpCell,
    selectedFyIdx,
    selectedTargetMIdx,
    setContractorsSearch,
    setCopiedExpColumn,
    setCopySectionModal,
    setCosTargetError,
    setCosTargetInput,
    setEditingTargetCell,
    setExpCellCtxMenu,
    setExpColMenu,
    setExpRowDragState,
    setExpensesFilter,
    setExpensesSearch,
    setFillDragState,
    setIsEditingCosTarget,
    setNewContractorDelPct,
    setNewContractorName,
    setNewExpCatName,
    setNewExpDelPct,
    setPullCurrentExpensesOpen,
    setPullCurrentExpensesTarget,
    setPullPrevFyOpen,
    setSelectedExpCell,
    setSelectedTargetMIdx,
    setSpreadModal,
    setTargetFillDragState,
    spreadInitialRef,
    targetCancellingRef,
    targetCommittedByKeyRef,
    targetCommittingRef,
    targetFillDragRef,
    targetFillDragState,
    thousandsSeparator,
    useBudgetTargetsForFy,
  } = ctx;

  return (
    <>
          {/* ═════════════════════════════════════════════════════════════════ */}
          {/* 3. CONTRACTORS SUB-SECTION (Rows 126 to 140 + Making up CoS 142) */}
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
                  Contractors & subcontractors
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
                  {activeContractorCount} active
                </span>

                {/* Prominent "Making up CoS" Target Setting Control */}
                <div
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    background: "#faf5ff",
                    border: "1px solid #e9d5ff",
                    padding: "3px 10px",
                    borderRadius: "6px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    marginLeft: "8px",
                  }}
                >
                  <span style={{ fontWeight: 600, color: "#7e22ce" }}>Making up CoS target{isSysAdmin ? ` (${colIndexToLetter(desCosColIdx + 1)}142)` : ""}:</span>
                  {savingKey === `142_${desCosColIdx}` ? (
                    <Spinner size={12} color="#7e22ce" />
                  ) : isAdmin && isEditingCosTarget ? (
                    <div style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                      <div style={{ display: "inline-flex", alignItems: "center", border: cosTargetError ? "1px solid #dc2626" : "1px solid #a855f7", borderRadius: "4px", background: "#ffffff", overflow: "hidden" }}>
                        <input
                          type="number"
                          min={0}
                          max={100}
                          step="0.5"
                          value={cosTargetInput}
                          autoFocus
                          onChange={(e) => {
                            setCosTargetInput(e.target.value);
                            if (cosTargetError) setCosTargetError("");
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              e.currentTarget.blur();
                            } else if (e.key === "Escape") {
                              e.currentTarget.dataset.cancelled = "true";
                              setCosTargetError("");
                              setIsEditingCosTarget(false);
                            }
                          }}
                          onBlur={(e) => {
                            if (e.currentTarget.dataset.cancelled === "true") {
                              delete e.currentTarget.dataset.cancelled;
                              return;
                            }
                            const cleaned = String(cosTargetInput ?? "").replace(/[%\s,]/g, "").trim();
                            const num = cleaned === "" ? 0 : Number(cleaned);
                            if (!Number.isFinite(num) || num < 0 || num > 100) {
                              setCosTargetError("Enter 0 to 100");
                              return;
                            }
                            const rounded = Math.round(num * 100) / 100;
                            setCosTargetError("");
                            setIsEditingCosTarget(false);
                            queueBatchSave([{ sheetRow: 142, colIdx: desCosColIdx, value: `${rounded}%` }], [], { immediate: true });
                          }}
                          style={{
                            width: "56px",
                            padding: "2px 4px",
                            fontSize: "var(--pma-text-sm, 12px)",
                            border: "none",
                            textAlign: "right",
                            outline: "none",
                          }}
                        />
                        <span style={{ padding: "2px 5px", background: "#f3e8ff", color: "#6b21a8", fontWeight: 700, fontSize: "var(--pma-text-xs, 11.5px)", borderLeft: "1px solid #e9d5ff" }}>
                          %
                        </span>
                      </div>
                      {cosTargetError && (
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#dc2626", fontWeight: 600 }}>{cosTargetError}</span>
                      )}
                    </div>
                  ) : isAdmin ? (
                    <button
                      type="button"
                      onClick={() => {
                        const num = Math.round(desCosPct * 10000) / 100;
                        setCosTargetInput(Number.isFinite(num) ? String(num) : "0");
                        setCosTargetError("");
                        setIsEditingCosTarget(true);
                      }}
                      style={{
                        background: "#f3e8ff",
                        border: "1px solid #d8b4fe",
                        color: "#6b21a8",
                        fontWeight: 700,
                        fontSize: "var(--pma-text-sm, 12px)",
                        padding: "1px 8px",
                        borderRadius: "4px",
                        cursor: "pointer",
                      }}
                      title="Click to edit target CoS %"
                    >
                      {`${Math.round(desCosPct * 10000) / 100}%`}
                    </button>
                  ) : (
                    <span
                      style={{
                        background: "#f3e8ff",
                        border: "1px solid #d8b4fe",
                        color: "#6b21a8",
                        fontWeight: 700,
                        fontSize: "var(--pma-text-sm, 12px)",
                        padding: "1px 8px",
                        borderRadius: "4px",
                      }}
                    >
                      {`${Math.round(desCosPct * 10000) / 100}%`}
                    </span>
                  )}
                </div>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
                {isAdmin && fyConfigs.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setCopySectionModal({ isOpen: true, section: "contractor" })}
                    style={{
                      padding: "4px 9px",
                      borderRadius: "4px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#164e63",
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
                <DeferredSearchInput
                  resetKey={selectedClient?.clientId || selectedClient?.clientName || ""}
                  type="text"
                  placeholder="Search contractors..."
                  value={contractorsSearch}
                  onChange={(e) => setContractorsSearch(e.target.value)}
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
            <div ref={expTableWrapperRef} style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
              <table
                className="budget-contractors-table"
                data-sum-currency={currencySymbol}
                data-sum-thousands={thousandsSeparator}
                style={{
                  width: "100%",
                  borderCollapse: "collapse",
                  fontSize: "var(--pma-text-xs, 12px)",
                  fontFamily: "var(--font-pulse-sans)",
                }}
              >
                <thead>
                  <tr style={{ background: "#0e7490", color: "#ffffff" }}>
                    <th style={{ padding: "8px 10px", textAlign: "left", minWidth: "240px" }}>Contractor name</th>
                    <th style={{ padding: "8px 6px", textAlign: "center", width: "70px" }}>Del %</th>
                    {fyCols.map((cIdx) => (
                      <th
                        key={cIdx}
                        style={{
                          padding: "8px 6px",
                          textAlign: "right",
                          minWidth: "75px",
                          borderLeft: "1px solid #155e75",
                        }}
                      >
                        {row0[cIdx]?.v || `M${cIdx}`}
                      </th>
                    ))}
                    <th
                      style={{
                        padding: "8px 8px",
                        textAlign: "right",
                        minWidth: "85px",
                        background: "#164e63",
                        borderLeft: "1px solid #155e75",
                      }}
                    >
                      Total
                    </th>
                    {isAdmin && (
                      <th
                        style={{
                          padding: "8px 6px",
                          textAlign: "center",
                          width: "48px",
                          background: "#164e63",
                          borderLeft: "1px solid #155e75",
                        }}
                      />
                    )}
                  </tr>
                </thead>
                <tbody>
                  {filteredContractorRows.length === 0 && (
                    <tr>
                      <td colSpan={isAdmin ? 16 : 15} style={{ padding: "14px 12px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                        <span>
                          No contractors listed for {activeFyLabel}.
                          {isAdmin && " Use Add contractor below"}
                        </span>
                        {isAdmin && fyConfigs.length > 1 && selectedFyIdx > 0 && (
                          <>
                            <span> or </span>
                            <button
                              type="button"
                              onClick={() => setCopySectionModal({ isOpen: true, section: "contractor" })}
                              style={{
                                background: "none",
                                border: "none",
                                color: "#0e7490",
                                fontWeight: 700,
                                textDecoration: "underline",
                                cursor: "pointer",
                                fontSize: "var(--pma-text-sm, 12.5px)",
                              }}
                            >
                              copy from {formatCleanFyLabel(fyConfigs[selectedFyIdx - 1]?.label, `FY${selectedFyIdx}`)}
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  )}
                  {filteredContractorRows.map(({ sheetRow, row, hasContent }) => {
                    const rowMeta = activeItemMetaByRow?.[sheetRow] || activeItemMetaByRow?.[String(sheetRow)] || null;
                    const name = row[activeMetaCols.nameCol]?.v || "";
                    const delPct = row[activeMetaCols.delCol]?.v ?? "";

                    return (
                      <tr
                        key={rowMeta?.id || row[activeMetaCols.nameCol]?.id || sheetRow}
                        style={{
                          borderBottom: "1px solid #f1f5f9",
                          background: hasContent ? "#ffffff" : "#fafafa",
                        }}
                      >
                        {/* Contractor Name */}
                          <EditableGridCell
                            sheetRow={sheetRow}
                            colIdx={activeMetaCols.nameCol}
                            value={name}
                            align="left"
                            isSysAdmin={isSysAdmin}
                            isSelected={selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === activeMetaCols.nameCol}
                            editableOpts={getEditableOpts(sheetRow, activeMetaCols.nameCol, name)}
                            note={row[activeMetaCols.nameCol]?.note || ""}
                            onNoteClick={() =>
                              handleOpenNoteModal(
                                sheetRow,
                                activeMetaCols.nameCol,
                                `Cell note: ${name || "Contractor"} (Name)`,
                                `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.nameCol + 1)}`
                              )
                            }
                          />

                          {/* Del % */}
                          <EditableGridCell
                            sheetRow={sheetRow}
                            colIdx={activeMetaCols.delCol}
                            value={delPct}
                            align="center"
                            isPercent={true}
                            isSysAdmin={isSysAdmin}
                            isSelected={selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === activeMetaCols.delCol}
                            editableOpts={getEditableOpts(sheetRow, activeMetaCols.delCol, delPct)}
                            note={row[activeMetaCols.delCol]?.note || ""}
                            onNoteClick={() =>
                              handleOpenNoteModal(
                                sheetRow,
                                activeMetaCols.delCol,
                                `Cell note: ${name || "Contractor"} (Delivery %)`,
                                `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.delCol + 1)}`
                              )
                            }
                          />

                          {/* Monthly Columns (Editable + Drag Fill) */}
                          {fyCols.map((cIdx, mIdx) => {
                            const cell = row[cIdx];
                            const opts = getEditableOpts(sheetRow, cIdx, cell?.v);
                            const isConFillTarget = (() => {
                              if (fillDragState?.section !== "contractor") return false;
                              const d = fillDragState;
                              const rSpan = Math.abs(d.targetRow - d.startRow);
                              const cSpan = Math.abs(d.targetMIdx - d.startMIdx);
                              if (cSpan >= rSpan) {
                                return (
                                  sheetRow === d.startRow &&
                                  mIdx >= Math.min(d.startMIdx, d.targetMIdx) &&
                                  mIdx <= Math.max(d.startMIdx, d.targetMIdx)
                                );
                              }
                              const visRows = filteredContractorRows.map((x) => x.sheetRow);
                              const sP = visRows.indexOf(d.startRow);
                              const tP = visRows.indexOf(d.targetRow);
                              const curP = visRows.indexOf(sheetRow);
                              return (
                                cIdx === d.startCol &&
                                sP !== -1 &&
                                tP !== -1 &&
                                curP >= Math.min(sP, tP) &&
                                curP <= Math.max(sP, tP)
                              );
                            })();
                            return (
                              <EditableGridCell
                                key={cIdx}
                                sheetRow={sheetRow}
                                colIdx={cIdx}
                                value={cell?.v}
                                align="right"
                                isCurrency={true}
                                formatDisplay={formatMoney}
                                isSysAdmin={isSysAdmin}
                                isSelected={selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === cIdx}
                                editableOpts={opts}
                                note={cell?.note || ""}
                                isInFillRange={isConFillTarget}
                                dragCellProps={{
                                  "data-budget-drag-section": "contractor",
                                  "data-budget-row": sheetRow,
                                  "data-budget-col": cIdx,
                                  "data-budget-midx": mIdx,
                                }}
                                onMouseEnterCell={() => {
                                  if (!fillDragRef.current || fillDragRef.current.section !== "contractor") return;
                                  const updated = { ...fillDragRef.current, targetRow: sheetRow, targetCol: cIdx, targetMIdx: mIdx };
                                  fillDragRef.current = updated;
                                  setFillDragState(updated);
                                }}
                                fillHandleProps={
                                  isAdmin && !opts?.isEditing
                                    ? {
                                        onMouseDown: (e) => {
                                          e.stopPropagation();
                                          e.preventDefault();
                                          const drag = {
                                            section: "contractor",
                                            startRow: sheetRow,
                                            startCol: cIdx,
                                            startMIdx: mIdx,
                                            targetRow: sheetRow,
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
                                  cell?.v !== undefined && cell?.v !== null && cell?.v !== ""
                                    ? {
                                        "data-sum-key": `bud_con:${selectedFyIdx}:${sheetRow}:${cIdx}`,
                                        "data-sum-value": parseNum(cell?.v),
                                      }
                                    : null
                                }
                                onNoteClick={() =>
                                  handleOpenNoteModal(
                                    sheetRow,
                                    cIdx,
                                    `Cell note: ${name || "Contractor"}`,
                                    `${monthHeaders[mIdx] || `Month ${mIdx + 1}`} (Row ${sheetRow}, Col ${colIndexToLetter(cIdx + 1)})`
                                  )
                                }
                              />
                            );
                          })}

                          {/* FY Total (live) */}
                          {(() => {
                            const liveContTotal = fyCols.reduce((s, cIdx) => s + parseNum(row[cIdx]?.v), 0);
                            const showTot = hasContent || liveContTotal !== 0;
                            return (
                              <td
                                data-sum-key={showTot ? `bud_con_tot:${selectedFyIdx}:${sheetRow}` : undefined}
                                data-sum-value={showTot ? liveContTotal : undefined}
                                style={{
                                  padding: "5px 8px",
                                  textAlign: "right",
                                  fontWeight: 700,
                                  background: "#f8fafc",
                                  borderLeft: "1px solid #e2e8f0",
                                  fontVariantNumeric: "tabular-nums",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {showTot ? formatMoney(liveContTotal) : ""}
                              </td>
                            );
                          })()}
                          {isAdmin && (
                            <td style={{ padding: "4px 6px", textAlign: "center", borderLeft: "1px solid #f1f5f9" }}>
                              <button
                                type="button"
                                onClick={() => openDeleteBudgetRowPrompt("contractor", sheetRow, name, rowMeta?.id || null)}
                                title={`Delete ${name || "contractor"}`}
                                style={{
                                  background: "none",
                                  border: "none",
                                  color: "#94a3b8",
                                  cursor: "pointer",
                                  fontSize: "var(--pma-text-base, 13px)",
                                  padding: "3px 6px",
                                  borderRadius: "4px",
                                  fontWeight: 700,
                                }}
                                onMouseEnter={(e) => {
                                  e.currentTarget.style.color = "#dc2626";
                                  e.currentTarget.style.background = "#fef2f2";
                                }}
                                onMouseLeave={(e) => {
                                  e.currentTarget.style.color = "#94a3b8";
                                  e.currentTarget.style.background = "none";
                                }}
                              >
                                ✕
                              </button>
                            </td>
                          )}
                        </tr>
                      );
                    })}

                    {/* ── Making up CoS Row (Row 142) ── */}
                    {matrix[141] && (
                      <tr style={{ background: "#faf5ff", borderTop: "2px solid #e9d5ff", fontWeight: 600 }}>
                        <td style={{ padding: "6px 10px", color: "#7e22ce" }}>
                          <span>{matrix[141][0]?.v || "Making up CoS"}</span>
                          <span
                            style={{
                              fontSize: "var(--pma-text-2xs, 10px)",
                              background: "#e9d5ff",
                              color: "#6b21a8",
                              padding: "1px 6px",
                              borderRadius: "4px",
                              marginLeft: "8px",
                            }}
                          >
                            {isSysAdmin ? "Formula top-up" : "Target top-up"}
                          </span>
                        </td>

                        {/* Del % (100%) */}
                        <td style={{ padding: "6px 6px", textAlign: "center", color: "#6b21a8" }}>
                          {matrix[141][4]?.v || "100%"}
                        </td>

                        {/* Calculated monthly Making up CoS values */}
                        {fyCols.map((cIdx, mIdx) => (
                          <td
                            key={cIdx}
                            data-sum-key={`bud_con_cos:${selectedFyIdx}:${mIdx}`}
                            data-sum-value={computedModel?.makingUpCosVals?.[mIdx] ?? 0}
                            style={{
                              padding: "6px 6px",
                              textAlign: "right",
                              borderLeft: "1px solid #f3e8ff",
                              color: "#7e22ce",
                              fontVariantNumeric: "tabular-nums",
                            }}
                          >
                            {formatMoney(computedModel?.makingUpCosVals?.[mIdx] ?? 0)}
                          </td>
                        ))}

                        <td
                          data-sum-key={`bud_con_cos_tot:${selectedFyIdx}`}
                          data-sum-value={computedModel?.makingUpCosVals?.[12] ?? 0}
                          style={{
                            padding: "6px 8px",
                            textAlign: "right",
                            fontWeight: 700,
                            background: "#f3e8ff",
                            fontVariantNumeric: "tabular-nums",
                          }}
                        >
                          {formatMoney(computedModel?.makingUpCosVals?.[12] ?? 0)}
                        </td>
                        {isAdmin && <td style={{ background: "#faf5ff" }} />}
                      </tr>
                    )}
                  </tbody>
                  <tfoot>
                    {(() => {
                      const totMonths = fyCols.map((cIdx, mIdx) =>
                        filteredContractorRows.reduce((s, { row }) => s + parseNum(row[cIdx]?.v), 0) +
                        (matrix[141] ? (computedModel?.makingUpCosVals?.[mIdx] ?? 0) : 0)
                      );
                      const grandTotal = totMonths.reduce((s, v) => s + v, 0);
                      return (
                        <tr
                          style={{
                            background: "#ecfeff",
                            borderTop: "2px solid #0e7490",
                            color: "#164e63",
                            fontWeight: 700,
                          }}
                        >
                          <td style={{ padding: "8px 10px" }}>Total contractors</td>
                          <td style={{ padding: "8px 6px" }} />
                          {totMonths.map((mv, mIdx) => (
                            <td
                              key={fyCols[mIdx]}
                              data-sum-key={`bud_con_gtot:${selectedFyIdx}:${mIdx}`}
                              data-sum-value={mv}
                              style={{
                                padding: "8px 6px",
                                textAlign: "right",
                                borderLeft: "1px solid #a5f3fc",
                                fontVariantNumeric: "tabular-nums",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {formatMoney(mv)}
                            </td>
                          ))}
                          <td
                            data-sum-key={`bud_con_gtot_fy:${selectedFyIdx}`}
                            data-sum-value={grandTotal}
                            style={{
                              padding: "8px 8px",
                              textAlign: "right",
                              background: "#cffafe",
                              borderLeft: "1px solid #67e8f9",
                              fontVariantNumeric: "tabular-nums",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {formatMoney(grandTotal)}
                          </td>
                          {isAdmin && <td style={{ background: "#ecfeff" }} />}
                        </tr>
                      );
                    })()}
                  </tfoot>
                </table>
              </div>

              {/* Inline Add Contractor Bar */}
              {isAdmin && (
                <form
                  className="budget-inline-add-form"
                  onSubmit={handleAddContractor}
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
                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0e7490" }}>
                    Add contractor:
                  </span>
                  <input
                    type="text"
                    value={newContractorName}
                    onChange={(e) => setNewContractorName(e.target.value)}
                    placeholder="Contractor name..."
                    maxLength={150}
                    style={{
                      padding: "5px 9px",
                      borderRadius: "5px",
                      border: "1px solid #cbd5e1",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      minWidth: "200px",
                      background: "#ffffff",
                    }}
                  />
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                    <span>Delivery %:</span>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={newContractorDelPct}
                      onChange={(e) => setNewContractorDelPct(e.target.value)}
                      style={{
                        width: "64px",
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
                    disabled={addingContractor || !newContractorName.trim()}
                    style={{
                      padding: "6px 12px",
                      borderRadius: "5px",
                      border: "none",
                      background: newContractorName.trim() ? "#0e7490" : "#94a3b8",
                      color: "#ffffff",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      cursor: newContractorName.trim() && !addingContractor ? "pointer" : "not-allowed",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                    }}
                  >
                    {addingContractor && <Spinner size={12} color="#ffffff" />}
                    <span>Add contractor</span>
                  </button>
                </form>
              )}
          </div>

          {/* ═════════════════════════════════════════════════════════════════ */}
          {/* 4. OTHER EXPENSES SUB-SECTION (Rows 149 to 251)                  */}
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
                  Other expenses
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
                  {activeExpenseCount} active
                </span>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                {/* Delivery / Non-delivery grouping filter */}
                <div style={{ display: "inline-flex", background: "#e2e8f0", padding: "2px", borderRadius: "6px", gap: "2px" }}>
                  {[
                    { id: "all", label: "All" },
                    { id: "delivery", label: "Delivery" },
                    { id: "non-delivery", label: "Non-delivery" },
                  ].map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setExpensesFilter(tab.id)}
                      style={{
                        padding: "3px 9px",
                        borderRadius: "4px",
                        border: "none",
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        fontWeight: expensesFilter === tab.id ? 700 : 500,
                        background: expensesFilter === tab.id ? "#ffffff" : "transparent",
                        color: expensesFilter === tab.id ? "#0047AB" : "#475569",
                        cursor: "pointer",
                      }}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                {isAdmin && (
                  <>
                    <div className="budget-exp-desktop-actions" style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                    <div style={{ display: "inline-flex", gap: "4px" }}>
                      <button
                        type="button"
                        disabled={expHistory.undoStack.length === 0}
                        onClick={handleExpUndo}
                        title={
                          expHistory.undoStack.length > 0
                            ? `Undo: ${expHistory.undoStack[expHistory.undoStack.length - 1].label} (Ctrl+Z)`
                            : "Nothing to undo"
                        }
                        style={{
                          padding: "4px 8px",
                          borderRadius: "4px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: expHistory.undoStack.length > 0 ? "#1e293b" : "#94a3b8",
                          fontSize: "var(--pma-text-xs, 11.5px)",
                          fontWeight: 600,
                          cursor: expHistory.undoStack.length > 0 ? "pointer" : "not-allowed",
                        }}
                      >
                        Undo
                      </button>
                      <button
                        type="button"
                        disabled={expHistory.redoStack.length === 0}
                        onClick={handleExpRedo}
                        title={
                          expHistory.redoStack.length > 0
                            ? `Redo: ${expHistory.redoStack[expHistory.redoStack.length - 1].label} (Ctrl+Y)`
                            : "Nothing to redo"
                        }
                        style={{
                          padding: "4px 8px",
                          borderRadius: "4px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: expHistory.redoStack.length > 0 ? "#1e293b" : "#94a3b8",
                          fontSize: "var(--pma-text-xs, 11.5px)",
                          fontWeight: 600,
                          cursor: expHistory.redoStack.length > 0 ? "pointer" : "not-allowed",
                        }}
                      >
                        Redo
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        setPullCurrentExpensesTarget(null);
                        setPullCurrentExpensesOpen(true);
                      }}
                      style={{
                        padding: "4px 9px",
                        borderRadius: "4px",
                        border: "1px solid #93c5fd",
                        background: "#eff6ff",
                        color: "#1d4ed8",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Copy from actual expenses
                    </button>

                    <button
                      type="button"
                      onClick={() => setPullPrevFyOpen(true)}
                      style={{
                        padding: "4px 9px",
                        borderRadius: "4px",
                        border: "1px solid #0f766e",
                        background: "#f0fdfa",
                        color: "#115e59",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Pull previous FY actuals
                    </button>

                    {fyConfigs.length > 1 && (
                      <button
                        type="button"
                        onClick={() => setCopySectionModal({ isOpen: true, section: "expense" })}
                        style={{
                          padding: "4px 9px",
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
                    </div>
                    <button
                      type="button"
                      className="budget-mobile-manage-btn"
                      onClick={() => setMobileManageExpOpen?.(true)}
                      style={{
                        padding: "5px 10px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: "#1e293b",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: "pointer",
                        alignItems: "center",
                        gap: "5px",
                      }}
                    >
                      <span>Manage expenses</span>
                    </button>
                  </>
                )}

                <DeferredSearchInput
                  resetKey={selectedClient?.clientId || selectedClient?.clientName || ""}
                  type="text"
                  placeholder="Search expenses..."
                  value={expensesSearch}
                  onChange={(e) => setExpensesSearch(e.target.value)}
                  showClearButton
                  spinnerSize={11}
                  spinnerRight="6px"
                  style={{
                    padding: "4px 8px",
                    borderRadius: "4px",
                    border: "1px solid #cbd5e1",
                    fontSize: "var(--pma-text-sm, 12px)",
                    outline: "none",
                    width: "150px",
                  }}
                />
              </div>
            </div>

            {copiedExpColumn && (
              <div
                style={{
                  padding: "7px 18px",
                  background: "#eff6ff",
                  borderBottom: "1px solid #bfdbfe",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  fontSize: "var(--pma-text-sm, 12px)",
                  color: "#1d4ed8",
                }}
              >
                <span>
                  Copied column: <strong>{copiedExpColumn.label}</strong> ({fyConfigs[copiedExpColumn.fyIdx]?.label || `FY${copiedExpColumn.fyIdx + 1}`}). Click any month column header below to paste into that month.
                </span>
                <button
                  type="button"
                  onClick={() => setCopiedExpColumn(null)}
                  style={{ background: "none", border: "none", color: "#1d4ed8", fontWeight: 700, cursor: "pointer" }}
                >
                  Clear
                </button>
              </div>
            )}

            {/* Content Table */}
            <div ref={expTableWrapperRef} style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
              <table
                className="budget-expenses-table"
                data-sum-currency={currencySymbol}
                data-sum-thousands={thousandsSeparator}
                style={{
                  width: "100%",
                  minWidth: "940px",
                  tableLayout: "fixed",
                  borderCollapse: "collapse",
                  fontSize: "var(--exp-font-size, 11.5px)",
                  fontFamily: "var(--font-pulse-sans)",
                }}
              >
                <thead>
                  <tr style={{ background: "#334155", color: "#ffffff" }}>
                    {isAdmin && (
                      <th
                        className="budget-drag-grip-col"
                        aria-label="Reorder"
                        style={{ width: "var(--exp-grip-w, 22px)", padding: "7px 2px" }}
                      />
                    )}
                    <th
                      style={{
                        padding: "7px 8px",
                        textAlign: "left",
                        fontSize: "var(--exp-header-font-size, 11px)",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      Expense category
                    </th>
                        <th
                          style={{
                            padding: "7px 3px",
                            textAlign: "center",
                            width: "var(--exp-del-w, 48px)",
                            fontSize: "var(--exp-header-font-size, 11px)",
                            whiteSpace: "nowrap",
                          }}
                        >
                          Del %
                        </th>
                        {fyCols.map((cIdx, mIdx) => {
                          const mLbl = row0[cIdx]?.v || `M${mIdx + 1}`;
                          return (
                            <th
                              key={cIdx}
                              onClick={(e) => {
                                if (!isAdmin) return;
                                e.stopPropagation();
                                const rect = e.currentTarget.getBoundingClientRect();
                                setExpCellCtxMenu(null);
                                setExpColMenu({
                                  fyIdx: selectedFyIdx,
                                  monthIdx: mIdx,
                                  colIdx: cIdx,
                                  label: mLbl,
                                  left: Math.min(rect.left, window.innerWidth - 230),
                                  top: rect.bottom + 4,
                                });
                              }}
                              title={isAdmin ? "Click for copy & paste month actions" : undefined}
                              style={{
                                padding: "7px var(--exp-cell-px, 4px)",
                                textAlign: "right",
                                width: "var(--exp-month-w, 72px)",
                                fontSize: "var(--exp-header-font-size, 11px)",
                                whiteSpace: "nowrap",
                                borderLeft: "1px solid #475569",
                                cursor: isAdmin ? "pointer" : "default",
                                userSelect: "none",
                              }}
                            >
                              <span style={{ display: "inline-flex", alignItems: "center", gap: "2px" }}>
                                <span>{mLbl}</span>
                                {isAdmin && <span style={{ fontSize: "var(--pma-text-2xs, 8.5px)", opacity: 0.75 }}>▾</span>}
                              </span>
                            </th>
                          );
                        })}
                        <th
                          style={{
                            padding: "7px var(--exp-cell-px, 4px)",
                            textAlign: "right",
                            width: "var(--exp-total-w, 84px)",
                            fontSize: "var(--exp-header-font-size, 11px)",
                            whiteSpace: "nowrap",
                            background: "#1e293b",
                            borderLeft: "1px solid #475569",
                          }}
                        >
                          Total
                        </th>
                        {isAdmin && (
                          <th
                            style={{
                              padding: "7px 2px",
                              textAlign: "center",
                              width: "var(--exp-actions-w, 28px)",
                              background: "#1e293b",
                              borderLeft: "1px solid #475569",
                            }}
                          />
                        )}
                      </tr>
                    </thead>
                    <tbody>
                      {filteredExpenseRows.length === 0 && (
                        <tr>
                          <td colSpan={isAdmin ? 17 : 15} style={{ padding: "14px 12px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                            <span>
                              No expense categories listed for {activeFyLabel}.
                              {isAdmin && " Use Add expense category below"}
                            </span>
                            {isAdmin && fyConfigs.length > 1 && selectedFyIdx > 0 && (
                              <>
                                <span> or </span>
                                <button
                                  type="button"
                                  onClick={() => setCopySectionModal({ isOpen: true, section: "expense" })}
                                  style={{
                                    background: "none",
                                    border: "none",
                                    color: "#1e293b",
                                    fontWeight: 700,
                                    textDecoration: "underline",
                                    cursor: "pointer",
                                    fontSize: "var(--pma-text-sm, 12.5px)",
                                  }}
                                >
                                  copy from {formatCleanFyLabel(fyConfigs[selectedFyIdx - 1]?.label, `FY${selectedFyIdx}`)}
                                </button>
                              </>
                            )}
                          </td>
                        </tr>
                      )}
                      {filteredExpenseRows.map(({ sheetRow, row, hasContent }) => {
                        const rowMeta = activeItemMetaByRow?.[sheetRow] || activeItemMetaByRow?.[String(sheetRow)] || null;
                        const name = row[activeMetaCols.nameCol]?.v || "";
                        const delPct = row[activeMetaCols.delCol]?.v ?? "";
                        const liveRowTotal = fyCols.reduce((s, cIdx) => s + parseNum(row[cIdx]?.v), 0);
                        const canDragExpRow = isAdmin && !reorderingExpenses;
                        const isDraggingExpRow = expRowDragState?.draggedRow === sheetRow;
                        const isDropTarget =
                          expRowDragState &&
                          expRowDragState.draggedRow !== sheetRow &&
                          expRowDragState.overRow === sheetRow;
                        const dropBefore = isDropTarget && expRowDragState.position === "before";
                        const dropAfter = isDropTarget && expRowDragState.position === "after";

                        return (
                          <tr
                            key={rowMeta?.id || row[activeMetaCols.nameCol]?.id || sheetRow}
                            draggable={canDragExpRow}
                            onDragStart={(e) => {
                              if (!canDragExpRow || fillDragRef.current || expDragArmedRowRef.current !== sheetRow) {
                                e.preventDefault();
                                return;
                              }
                              e.dataTransfer.effectAllowed = "move";
                              e.dataTransfer.setData("text/plain", String(sheetRow));
                              expDragClientYRef.current = typeof e.clientY === "number" ? e.clientY : null;
                              setExpRowDragState({ draggedRow: sheetRow, overRow: sheetRow, position: "before" });
                            }}
                            onDragOver={(e) => {
                              if (!expRowDragState) return;
                              e.preventDefault();
                              e.dataTransfer.dropEffect = "move";
                              if (!(e.clientX === 0 && e.clientY === 0)) {
                                expDragClientYRef.current = e.clientY;
                              }
                              if (expRowDragState.draggedRow === sheetRow) return;
                              const rect = e.currentTarget.getBoundingClientRect();
                              const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                              if (expRowDragState.overRow !== sheetRow || expRowDragState.position !== pos) {
                                setExpRowDragState((prev) =>
                                  prev ? { ...prev, overRow: sheetRow, position: pos } : prev
                                );
                              }
                            }}
                            onDrop={(e) => {
                              e.preventDefault();
                              const drag = expRowDragState;
                              setExpRowDragState(null);
                              expDragArmedRowRef.current = null;
                              expDragClientYRef.current = null;
                              if (drag?.draggedRow && drag.draggedRow !== sheetRow) {
                                const rect = e.currentTarget.getBoundingClientRect();
                                const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                                handleReorderExpenseRows(drag.draggedRow, sheetRow, pos);
                              }
                            }}
                            onDragEnd={() => {
                              setExpRowDragState(null);
                              expDragArmedRowRef.current = null;
                              expDragClientYRef.current = null;
                            }}
                            style={{
                              borderBottom: "1px solid #f1f5f9",
                              background: isDraggingExpRow ? "#eff6ff" : hasContent ? "#ffffff" : "#fafafa",
                              opacity: isDraggingExpRow ? 0.45 : 1,
                              boxShadow: dropBefore
                                ? "inset 0 2px 0 #2563eb"
                                : dropAfter
                                  ? "inset 0 -2px 0 #2563eb"
                                  : undefined,
                            }}
                          >
                            {isAdmin && (
                              <td
                                className="budget-drag-grip-col"
                                data-testid={`budget-exp-grip-${sheetRow}`}
                                onMouseDown={(e) => {
                                  e.stopPropagation();
                                  if (!reorderingExpenses) {
                                    expDragArmedRowRef.current = sheetRow;
                                  }
                                }}
                                title={reorderingExpenses ? "Reordering..." : "Drag to reorder row"}
                                style={{
                                  width: "var(--exp-grip-w, 22px)",
                                  padding: "2px",
                                  textAlign: "center",
                                  cursor: reorderingExpenses ? "wait" : "grab",
                                  color: "#94a3b8",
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
                            {/* Expense Name */}
                            <EditableGridCell
                              sheetRow={sheetRow}
                              colIdx={activeMetaCols.nameCol}
                              value={name}
                              align="left"
                              compact={true}
                              compactVarPrefix="exp"
                              truncate={true}
                              truncateFullWidth={true}
                              isSysAdmin={isSysAdmin}
                              isSelected={selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === activeMetaCols.nameCol}
                              editableOpts={getEditableOpts(sheetRow, activeMetaCols.nameCol, name)}
                              note={row[activeMetaCols.nameCol]?.note || ""}
                              onNoteClick={() =>
                                handleOpenNoteModal(
                                  sheetRow,
                                  activeMetaCols.nameCol,
                                  `Cell note: ${name || "Expense"} (Name)`,
                                  `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.nameCol + 1)}`
                                )
                              }
                            />

                            {/* Del % */}
                            <EditableGridCell
                              sheetRow={sheetRow}
                              colIdx={activeMetaCols.delCol}
                              value={delPct}
                              align="center"
                              isPercent={true}
                              compact={true}
                              compactVarPrefix="exp"
                              isSysAdmin={isSysAdmin}
                              isSelected={selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === activeMetaCols.delCol}
                              editableOpts={getEditableOpts(sheetRow, activeMetaCols.delCol, delPct)}
                              note={row[activeMetaCols.delCol]?.note || ""}
                              onNoteClick={() =>
                                handleOpenNoteModal(
                                  sheetRow,
                                  activeMetaCols.delCol,
                                  `Cell note: ${name || "Expense"} (Delivery %)`,
                                  `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.delCol + 1)}`
                                )
                              }
                            />

                            {/* Monthly Columns (Editable with selection, copy/paste, context menu & drag-fill) */}
                            {fyCols.map((cIdx, mIdx) => {
                              const cell = row[cIdx];
                              const opts = getEditableOpts(sheetRow, cIdx, cell?.v);
                              const isSel = selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === cIdx;
                              const isFillTarget = (() => {
                                if (!fillDragState || (fillDragState.section && fillDragState.section !== "expense")) return false;
                                const d = fillDragState;
                                const rSpan = Math.abs(d.targetRow - d.startRow);
                                const cSpan = Math.abs(d.targetMIdx - d.startMIdx);
                                if (cSpan >= rSpan) {
                                  return (
                                    sheetRow === d.startRow &&
                                    mIdx >= Math.min(d.startMIdx, d.targetMIdx) &&
                                    mIdx <= Math.max(d.startMIdx, d.targetMIdx)
                                  );
                                }
                                const visRows = filteredExpenseRows.map((x) => x.sheetRow);
                                const sP = visRows.indexOf(d.startRow);
                                const tP = visRows.indexOf(d.targetRow);
                                const curP = visRows.indexOf(sheetRow);
                                return (
                                  cIdx === d.startCol &&
                                  sP !== -1 &&
                                  tP !== -1 &&
                                  curP >= Math.min(sP, tP) &&
                                  curP <= Math.max(sP, tP)
                                );
                              })();

                              return (
                                <EditableGridCell
                                  key={cIdx}
                                  sheetRow={sheetRow}
                                  colIdx={cIdx}
                                  value={cell?.v}
                                  align="right"
                                  isCurrency={true}
                                  compact={true}
                                  compactVarPrefix="exp"
                                  formatDisplay={formatMoney}
                                  isSysAdmin={isSysAdmin}
                                  editableOpts={opts}
                                  note={cell?.note || ""}
                                  isSelected={isSel}
                                  dragCellProps={{
                                    "data-budget-drag-section": "expense",
                                    "data-budget-row": sheetRow,
                                    "data-budget-col": cIdx,
                                    "data-budget-midx": mIdx,
                                  }}
                                  sumProps={
                                    cell?.v !== undefined && cell?.v !== null && cell?.v !== ""
                                      ? {
                                          "data-sum-key": `bud_exp:${selectedFyIdx}:${sheetRow}:${cIdx}`,
                                          "data-sum-value": parseNum(cell?.v),
                                        }
                                      : null
                                  }
                                  isInFillRange={isFillTarget}
                                  onSelectCell={() => {
                                    setSelectedExpCell({ sheetRow, colIdx: cIdx });
                                    setSelectedTargetMIdx(null);
                                    setExpColMenu(null);
                                    setExpCellCtxMenu(null);
                                  }}
                                  onContextMenu={(e) => {
                                    if (!isAdmin) return;
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setSelectedExpCell({ sheetRow, colIdx: cIdx });
                                    setSelectedTargetMIdx(null);
                                    setExpColMenu(null);
                                    setExpCellCtxMenu({
                                      sheetRow,
                                      budgetItemUuid: rowMeta?.id || null,
                                      colIdx: cIdx,
                                      mIdx,
                                      value: parseNum(cell?.v),
                                      name: name || "Expense",
                                      left: Math.min(e.clientX, window.innerWidth - 230),
                                      top: Math.min(e.clientY, window.innerHeight - 220),
                                    });
                                  }}
                                  onMouseEnterCell={() => {
                                    if (!fillDragRef.current || (fillDragRef.current.section && fillDragRef.current.section !== "expense")) return;
                                    const updated = { ...fillDragRef.current, targetRow: sheetRow, targetCol: cIdx, targetMIdx: mIdx };
                                    fillDragRef.current = updated;
                                    setFillDragState(updated);
                                  }}
                                  fillHandleProps={
                                    isAdmin && !opts?.isEditing
                                      ? {
                                          onMouseDown: (e) => {
                                            e.stopPropagation();
                                            e.preventDefault();
                                            const drag = {
                                              section: "expense",
                                              startRow: sheetRow,
                                              startCol: cIdx,
                                              startMIdx: mIdx,
                                              targetRow: sheetRow,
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
                                  onNoteClick={() =>
                                    handleOpenNoteModal(
                                      sheetRow,
                                      cIdx,
                                      `Cell note: ${name || "Expense"}`,
                                      `${monthHeaders[mIdx] || `Month ${mIdx + 1}`} (Row ${sheetRow}, Col ${colIndexToLetter(cIdx + 1)})`
                                    )
                                  }
                                />
                              );
                            })}

                            {/* Live FY Total */}
                            <td
                              data-sum-key={hasContent || liveRowTotal !== 0 ? `bud_exp_tot:${selectedFyIdx}:${sheetRow}` : undefined}
                              data-sum-value={hasContent || liveRowTotal !== 0 ? liveRowTotal : undefined}
                              style={{
                                padding: "var(--exp-cell-py, 5px) var(--exp-cell-px, 4px)",
                                textAlign: "right",
                                fontWeight: 700,
                                background: "#f8fafc",
                                borderLeft: "1px solid #e2e8f0",
                                fontSize: "var(--exp-num-font-size, 11px)",
                                letterSpacing: "-0.015em",
                                fontVariantNumeric: "tabular-nums",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {hasContent || liveRowTotal !== 0 ? formatMoney(liveRowTotal) : ""}
                            </td>
                            {isAdmin && (
                              <td style={{ padding: "3px 2px", textAlign: "center", borderLeft: "1px solid #f1f5f9" }}>
                                <button
                                  type="button"
                                  onClick={() => openDeleteBudgetRowPrompt("expense", sheetRow, name, rowMeta?.id || null)}
                                  title={`Delete ${name || "expense"}`}
                                  style={{
                                    background: "none",
                                    border: "none",
                                    color: "#94a3b8",
                                    cursor: "pointer",
                                    fontSize: "var(--pma-text-xs, 11px)",
                                    lineHeight: 1,
                                    padding: "2px 3px",
                                    borderRadius: "4px",
                                    fontWeight: 700,
                                  }}
                                  onMouseEnter={(e) => {
                                    e.currentTarget.style.color = "#dc2626";
                                    e.currentTarget.style.background = "#fef2f2";
                                  }}
                                  onMouseLeave={(e) => {
                                    e.currentTarget.style.color = "#94a3b8";
                                    e.currentTarget.style.background = "none";
                                  }}
                                >
                                  ✕
                                </button>
                              </td>
                            )}
                          </tr>
                        );
                      })}
                      {!expensesSearch.trim() &&
                        ((expensesFilter === "all" && (computedModel?.commTotalMonths || []).some((v) => Math.abs(v) >= 0.005)) ||
                          (expensesFilter === "delivery" && (computedModel?.commDelMonths || []).some((v) => Math.abs(v) >= 0.005)) ||
                          (expensesFilter === "non-delivery" && (computedModel?.commNonDelMonths || []).some((v) => Math.abs(v) >= 0.005))) &&
                        (() => {
                          const rowMonths =
                            expensesFilter === "delivery"
                              ? computedModel.commDelMonths
                              : expensesFilter === "non-delivery"
                                ? computedModel.commNonDelMonths
                                : computedModel.commTotalMonths;
                          const rowTot = rowMonths.reduce((s, n) => s + n, 0);
                          const cfgDel = budgetData?.commissionsAssumptionsByFy?.[activeFyStartYm]?.deliveryPct ?? 100;
                          return (
                            <tr style={{ background: "#ecfdf5", borderTop: "1px solid #a7f3d0", color: "#065f46" }}>
                              {isAdmin && <td style={{ padding: "5px 2px" }} />}
                              <td style={{ padding: "6px 8px", fontWeight: 600, fontSize: "var(--exp-font-size, 11.5px)" }}>
                                Assumed commissions{" "}
                                <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 600, background: "#d1fae5", color: "#047857", padding: "1px 5px", borderRadius: "4px" }}>
                                  Modelled
                                </span>
                              </td>
                              <td style={{ padding: "6px 3px", textAlign: "center", fontSize: "var(--exp-num-font-size, 11px)" }}>
                                {computedModel.useGpMethod === false ? "—" : `${cfgDel}%`}
                              </td>
                              {rowMonths.map((mv, mIdx) => (
                                <td
                                  key={fyCols[mIdx]}
                                  style={{
                                    padding: "5px var(--exp-cell-px, 4px)",
                                    textAlign: "right",
                                    borderLeft: "1px solid #d1fae5",
                                    fontSize: "var(--exp-num-font-size, 11px)",
                                    fontVariantNumeric: "tabular-nums",
                                    fontWeight: 600,
                                  }}
                                >
                                  {formatMoney(mv)}
                                </td>
                              ))}
                              <td
                                style={{
                                  padding: "5px var(--exp-cell-px, 4px)",
                                  textAlign: "right",
                                  borderLeft: "1px solid #a7f3d0",
                                  background: "#d1fae5",
                                  fontWeight: 700,
                                  fontSize: "var(--exp-num-font-size, 11px)",
                                  fontVariantNumeric: "tabular-nums",
                                }}
                              >
                                {formatMoney(rowTot)}
                              </td>
                              {isAdmin && <td />}
                            </tr>
                          );
                        })()}
                    </tbody>
                    <tfoot>
                      {(() => {
                        const includeCommInFoot = !expensesSearch.trim();
                        const delMonths = fyCols.map((cIdx, mIdx) => {
                          const manualDel = filteredExpenseRows.reduce(
                            (s, { row }) => s + parseNum(row[cIdx]?.v) * parsePct(row[activeMetaCols.delCol]?.v),
                            0
                          );
                          const commDel =
                            includeCommInFoot && expensesFilter !== "non-delivery"
                              ? Number(computedModel?.commDelMonths?.[mIdx]) || 0
                              : 0;
                          return manualDel + commDel;
                        });
                        const nonDelMonths = fyCols.map((cIdx, mIdx) => {
                          const manualNonDel = filteredExpenseRows.reduce(
                            (s, { row }) => s + parseNum(row[cIdx]?.v) * (1 - parsePct(row[activeMetaCols.delCol]?.v)),
                            0
                          );
                          const commNonDel =
                            includeCommInFoot && expensesFilter !== "delivery"
                              ? Number(computedModel?.commNonDelMonths?.[mIdx]) || 0
                              : 0;
                          return manualNonDel + commNonDel;
                        });
                        const totalRows =
                          computedModel?.useGpMethod === false
                            ? [
                                {
                                  testId: "budget-exp-total-all",
                                  label: "Total other expenses",
                                  months: delMonths.map((v, idx) => v + nonDelMonths[idx]),
                                  sumPrefix: "bud_exp_gtot:",
                                  fyPrefix: "bud_exp_gtot_fy:",
                                  background: "#f1f5f9",
                                  borderTop: "2px solid #334155",
                                  color: "#1e293b",
                                },
                              ]
                            : [
                                {
                                  testId: "budget-exp-total-delivery",
                                  label: "Total other expenses - delivery",
                                  months: delMonths,
                                  sumPrefix: "bud_exp_del_gtot:",
                                  fyPrefix: "bud_exp_del_gtot_fy:",
                                  background: "#f1f5f9",
                                  borderTop: "2px solid #334155",
                                  color: "#166534",
                                },
                                {
                                  testId: "budget-exp-total-nondelivery",
                                  label: "Total other expenses - non-delivery",
                                  months: nonDelMonths,
                                  sumPrefix: "bud_exp_nondel_gtot:",
                                  fyPrefix: "bud_exp_nondel_gtot_fy:",
                                  background: "#f8fafc",
                                  borderTop: "1px solid #cbd5e1",
                                  color: "#334155",
                                },
                              ];
                        return totalRows.map((tot) => {
                          const fySum = tot.months.reduce((s, v) => s + v, 0);
                          return (
                            <tr
                              key={tot.testId}
                              data-testid={tot.testId}
                              style={{
                                background: tot.background,
                                borderTop: tot.borderTop,
                                color: tot.color,
                                fontWeight: 700,
                              }}
                            >
                              {isAdmin && <td style={{ padding: "6px 2px" }} />}
                              <td
                                style={{
                                  padding: "6px 8px",
                                  fontSize: "var(--exp-font-size, 11.5px)",
                                  lineHeight: 1.2,
                                  whiteSpace: "normal",
                                }}
                              >
                                {tot.label}
                              </td>
                              <td style={{ padding: "6px 3px" }} />
                              {tot.months.map((mv, mIdx) => (
                                <td
                                  key={fyCols[mIdx]}
                                  data-sum-key={`${tot.sumPrefix}${selectedFyIdx}:${mIdx}`}
                                  data-sum-value={mv}
                                  style={{
                                    padding: "6px var(--exp-cell-px, 4px)",
                                    textAlign: "right",
                                    borderLeft: "1px solid #cbd5e1",
                                    fontSize: "var(--exp-num-font-size, 11px)",
                                    letterSpacing: "-0.015em",
                                    fontVariantNumeric: "tabular-nums",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {formatMoney(mv)}
                                </td>
                              ))}
                              <td
                                data-sum-key={`${tot.fyPrefix}${selectedFyIdx}`}
                                data-sum-value={fySum}
                                style={{
                                  padding: "6px var(--exp-cell-px, 4px)",
                                  textAlign: "right",
                                  background: "#e2e8f0",
                                  borderLeft: "1px solid #94a3b8",
                                  fontSize: "var(--exp-num-font-size, 11px)",
                                  letterSpacing: "-0.015em",
                                  fontVariantNumeric: "tabular-nums",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {formatMoney(fySum)}
                              </td>
                              {isAdmin && <td style={{ background: tot.background }} />}
                            </tr>
                          );
                        });
                      })()}
                    </tfoot>
                  </table>
                </div>

                {/* Inline Add Expense Category Bar */}
                {isAdmin && (
                  <form
                    className="budget-inline-add-form"
                    onSubmit={handleAddExpenseCategory}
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
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#334155" }}>
                      Add expense category:
                    </span>
                    <input
                      type="text"
                      value={newExpCatName}
                      onChange={(e) => setNewExpCatName(e.target.value)}
                      placeholder="Category name..."
                      maxLength={150}
                      style={{
                        padding: "5px 9px",
                        borderRadius: "5px",
                        border: "1px solid #cbd5e1",
                        fontSize: "var(--pma-text-sm, 12.5px)",
                        minWidth: "220px",
                        background: "#ffffff",
                      }}
                    />
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                      <span>Delivery %:</span>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={newExpDelPct}
                        onChange={(e) => setNewExpDelPct(e.target.value)}
                        style={{
                          width: "64px",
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
                      disabled={addingExpCat || !newExpCatName.trim()}
                      style={{
                        padding: "6px 12px",
                        borderRadius: "5px",
                        border: "none",
                        background: newExpCatName.trim() ? "#334155" : "#94a3b8",
                        color: "#ffffff",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: newExpCatName.trim() && !addingExpCat ? "pointer" : "not-allowed",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "6px",
                      }}
                    >
                      {addingExpCat && <Spinner size={12} color="#ffffff" />}
                      <span>Add category</span>
                    </button>
                  </form>
                )}
          </div>

          <BudgetNonOperatingSection
            selectedClient={selectedClient}
            selectedFyIdx={selectedFyIdx}
            fyStartYm={activeFyStartYm}
            activeFyLabel={activeFyLabel}
            monthHeaders={monthHeaders}
            fyConfigs={fyConfigs}
            isAdmin={isAdmin}
            isSysAdmin={isSysAdmin}
            nonOperatingConfig={activeFyStartYm ? budgetData?.nonOperatingByFy?.[activeFyStartYm] || null : null}
            allNonOperatingByFy={budgetData?.nonOperatingByFy || null}
            formatMoney={formatMoney}
            onSaved={(data, msg) => handleServerPayloadApplied(data, msg)}
          />

          {/* ═════════════════════════════════════════════════════════════════ */}
          {/* 5. TARGETS SUB-SECTION (EoM Management Reporting & NB to find)    */}
          {/* ═════════════════════════════════════════════════════════════════ */}
          <div
            data-testid="budget-targets-section"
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
                gap: "12px",
                padding: "12px 18px",
                background: "#f8fafc",
                borderBottom: "1px solid #e2e8f0",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#1e293b" }}>
                  Targets
                </h3>
                <span
                  style={{
                    fontSize: "var(--pma-text-sm, 12px)",
                    background: "#ede9fe",
                    color: "#5b21b6",
                    padding: "2px 8px",
                    borderRadius: "12px",
                    fontWeight: 600,
                  }}
                >
                  {activeFyLabel}
                </span>
                <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
                  Used in management reporting and new business to find
                </span>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                {isAdmin ? (
                  <label
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "7px",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 600,
                      color: "#1e293b",
                      cursor: savingTargets || !activeFyStartYm ? "not-allowed" : "pointer",
                      background: useBudgetTargetsForFy ? "#eff6ff" : "#ffffff",
                      border: `1px solid ${useBudgetTargetsForFy ? "#93c5fd" : "#cbd5e1"}`,
                      padding: "5px 10px",
                      borderRadius: "6px",
                      userSelect: "none",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={useBudgetTargetsForFy}
                      disabled={savingTargets || !activeFyStartYm}
                      onChange={(e) => handleToggleUseBudgetTargets(e.target.checked)}
                      style={{ cursor: savingTargets || !activeFyStartYm ? "not-allowed" : "pointer" }}
                    />
                    <span>Use budget figures</span>
                  </label>
                ) : (
                  <span
                    style={{
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      color: useBudgetTargetsForFy ? "#1d4ed8" : "#475569",
                      background: useBudgetTargetsForFy ? "#eff6ff" : "#f1f5f9",
                      border: "1px solid #cbd5e1",
                      padding: "4px 10px",
                      borderRadius: "6px",
                    }}
                  >
                    {useBudgetTargetsForFy ? "Using budget figures" : "Custom targets"}
                  </span>
                )}

                {isAdmin && !useBudgetTargetsForFy && (
                  <button
                    type="button"
                    disabled={savingTargets || !activeFyStartYm}
                    onClick={() => {
                      const initTotal = activeTargetTotal ? String(Math.round(activeTargetTotal)) : "";
                      spreadInitialRef.current = initTotal;
                      setSpreadModal({
                        isOpen: true,
                        mode: "targets",
                        sheetRow: null,
                        label: isRevMode ? "revenue targets" : "income targets",
                        annualTotal: initTotal,
                        spreadType: "even",
                        firstMonthAmount: "",
                      });
                    }}
                    style={{
                      padding: "5px 11px",
                      borderRadius: "6px",
                      border: "1px solid #bfdbfe",
                      background: "#eff6ff",
                      color: "#1d4ed8",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      cursor: savingTargets || !activeFyStartYm ? "not-allowed" : "pointer",
                    }}
                    title="Spread an annual target amount evenly across all 12 months"
                  >
                    Spread
                  </button>
                )}

                {savingTargets && (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "var(--pma-text-sm, 12px)", color: "#1d4ed8", fontWeight: 600 }}>
                    <Spinner size={12} color="#1d4ed8" />
                    <span>Saving targets...</span>
                  </span>
                )}
              </div>
            </div>

            <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
              <table className="budget-targets-table" style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                <thead>
                  <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                    <th style={{ padding: "8px 12px", textAlign: "left", color: "#475569", fontWeight: 700, minWidth: "210px" }}>
                      Target
                    </th>
                    {monthHeaders.map((hdr, idx) => (
                      <th
                        key={idx}
                        style={{
                          padding: "8px 6px",
                          textAlign: "right",
                          color: "#475569",
                          fontWeight: 700,
                          minWidth: "68px",
                          borderLeft: "1px solid #f1f5f9",
                        }}
                      >
                        {hdr}
                      </th>
                    ))}
                    <th
                      style={{
                        padding: "8px 10px",
                        textAlign: "right",
                        color: "#0f172a",
                        fontWeight: 700,
                        background: "#f1f5f9",
                        borderLeft: "1px solid #cbd5e1",
                        minWidth: "90px",
                      }}
                    >
                      {activeFyLabel} total
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr style={{ borderBottom: "1px solid #e2e8f0", background: "#ffffff" }}>
                    <td style={{ padding: "7px 12px", fontWeight: 600, color: "#1e293b", textAlign: "left" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                        <span>{isRevMode ? "Monthly revenue target" : "Monthly income target"}</span>
                        {useBudgetTargetsForFy ? (
                          <span
                            style={{
                              fontSize: "var(--pma-text-2xs, 10.5px)",
                              fontWeight: 600,
                              background: "#eff6ff",
                              color: "#1d4ed8",
                              padding: "1px 6px",
                              borderRadius: "4px",
                            }}
                          >
                            Linked to budget
                          </span>
                        ) : (
                          isAdmin && (
                            <span
                              style={{
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                fontWeight: 600,
                                background: "#dbeafe",
                                color: "#1e40af",
                                padding: "1px 6px",
                                borderRadius: "4px",
                              }}
                            >
                              Editable
                            </span>
                          )
                        )}
                      </div>
                    </td>
                    {Array.from({ length: 12 }).map((_, mIdx) => {
                      const val = Number(activeTargetValues[mIdx]) || 0;
                      const ym = activeFyMonthYms[mIdx] || "";
                      const displayVal = formatMoney(val);

                      if (useBudgetTargetsForFy || !isAdmin || !ym) {
                        return (
                          <td
                            key={mIdx}
                            data-sum-key={`bud_tgt:${selectedFyIdx}:${mIdx}`}
                            data-sum-value={val}
                            style={{
                              padding: "7px 6px",
                              textAlign: "right",
                              color: useBudgetTargetsForFy ? "#334155" : "#0047AB",
                              fontVariantNumeric: "tabular-nums",
                              borderLeft: "1px solid #f1f5f9",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {displayVal}
                          </td>
                        );
                      }

                      const isEditingTgt = editingTargetCell?.mIdx === mIdx;
                      const isInTgtFill = Boolean(
                        targetFillDragState &&
                        mIdx >= Math.min(targetFillDragState.startMIdx, targetFillDragState.targetMIdx) &&
                        mIdx <= Math.max(targetFillDragState.startMIdx, targetFillDragState.targetMIdx)
                      );
                      const commitTargetEdit = (rawVal, { moveDirection = null, viaKey = false } = {}) => {
                        if (viaKey) {
                          targetCommittedByKeyRef.current = true;
                        } else if (targetCommittedByKeyRef.current) {
                          targetCommittedByKeyRef.current = false;
                          return;
                        }
                        if (targetCancellingRef.current || targetCommittingRef.current) return;
                        targetCommittingRef.current = true;
                        const numVal = parseFiniteTargetNumber(rawVal) ?? 0;
                        const prevNum = Number(activeTargetValues[mIdx]) || 0;
                        setEditingTargetCell(null);
                        if (moveDirection === "left" && mIdx > 0) {
                          setSelectedTargetMIdx(mIdx - 1);
                          setSelectedExpCell(null);
                          scrollGridCellIntoView('[data-budget-active="true"]');
                        } else if (moveDirection === "right" && mIdx < 11) {
                          setSelectedTargetMIdx(mIdx + 1);
                          setSelectedExpCell(null);
                          scrollGridCellIntoView('[data-budget-active="true"]');
                        } else if (moveDirection) {
                          setSelectedTargetMIdx(mIdx);
                          setSelectedExpCell(null);
                        }
                        setTimeout(() => {
                          targetCommittingRef.current = false;
                          targetCommittedByKeyRef.current = false;
                        }, 60);
                        if (Math.abs(numVal - prevNum) > 1e-6 && ym) {
                          applyTargetMonthUpdates({ [ym]: numVal }, `Updated ${monthHeaders[mIdx] || "month"} target`);
                        }
                      };

                      return (
                        <EditableBudgetCell
                          key={mIdx}
                          value={val}
                          displayValue={displayVal}
                          isHighlighted={true}
                          isSelected={selectedTargetMIdx === mIdx}
                          isInFillRange={isInTgtFill}
                          align="right"
                          sumProps={{
                            "data-sum-key": `bud_tgt:${selectedFyIdx}:${mIdx}`,
                            "data-sum-value": val,
                          }}
                          dragCellProps={{
                            "data-budget-drag-section": "targets",
                            "data-budget-row": "targets",
                            "data-budget-col": String(mIdx),
                            "data-budget-midx": String(mIdx),
                          }}
                          fillHandleProps={
                            !isEditingTgt
                              ? {
                                  onMouseDown: (e) => {
                                    e.stopPropagation();
                                    e.preventDefault();
                                    const drag = { startMIdx: mIdx, targetMIdx: mIdx, value: val };
                                    targetFillDragRef.current = drag;
                                    setTargetFillDragState(drag);
                                  },
                                }
                              : null
                          }
                          editableOpts={{
                            isEditable: true,
                            isEditing: isEditingTgt,
                            isSaving: false,
                            quickEntry: Boolean(editingTargetCell?.quickEntry),
                            selectAllOnFocus: editingTargetCell?.selectAllOnOpen !== false,
                            editValue: isEditingTgt ? editingTargetCell.editValue : String(Math.round(val * 100) / 100),
                            onChangeEditValue: (nextV) =>
                              setEditingTargetCell((prev) => (prev ? { ...prev, editValue: nextV } : null)),
                            onInteraction: () =>
                              setEditingTargetCell((prev) => (prev ? { ...prev, quickEntry: false, selectAllOnOpen: false } : null)),
                            onCommitEdit: commitTargetEdit,
                            onStartEdit: () => {
                              targetCancellingRef.current = false;
                              targetCommittedByKeyRef.current = false;
                              setSelectedTargetMIdx(mIdx);
                              setSelectedExpCell(null);
                              setEditingTargetCell({
                                mIdx,
                                ym,
                                editValue: String(Math.round(val * 100) / 100),
                                initialVal: val,
                                quickEntry: false,
                                selectAllOnOpen: true,
                              });
                            },
                            onCancelEdit: () => {
                              targetCancellingRef.current = true;
                              targetCommittedByKeyRef.current = true;
                              setEditingTargetCell(null);
                              setTimeout(() => {
                                targetCancellingRef.current = false;
                                targetCommittedByKeyRef.current = false;
                              }, 120);
                            },
                          }}
                        />
                      );
                    })}
                    <td
                      data-sum-key={`bud_tgt_tot:${selectedFyIdx}`}
                      data-sum-value={activeTargetTotal}
                      style={{
                        padding: "7px 10px",
                        textAlign: "right",
                        fontWeight: 700,
                        color: "#0047AB",
                        background: "#f8fafc",
                        borderLeft: "1px solid #cbd5e1",
                        fontVariantNumeric: "tabular-nums",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {formatMoney(activeTargetTotal)}
                    </td>
                  </tr>

                  {/* Quarterly Target Summary Row */}
                  <tr className="budget-targets-desktop-qtr-row" style={{ background: "#f8fafc", color: "#475569" }}>
                    <td style={{ padding: "7px 12px", fontWeight: 600, fontSize: "var(--pma-text-xs, 11.5px)", textAlign: "left" }}>
                      Quarterly targets
                    </td>
                    {activeQuarterlyTargets.map((qSum, qIdx) => (
                      <td
                        key={qIdx}
                        colSpan={3}
                        data-sum-key={`bud_tgt_q:${selectedFyIdx}:${qIdx}`}
                        data-sum-value={qSum}
                        style={{
                          padding: "7px 10px",
                          textAlign: "right",
                          fontSize: "var(--pma-text-xs, 11.5px)",
                          fontWeight: 600,
                          borderLeft: "1px solid #e2e8f0",
                          fontVariantNumeric: "tabular-nums",
                          whiteSpace: "nowrap",
                        }}
                      >
                        <span style={{ color: "#64748b", marginRight: "6px" }}>Q{qIdx + 1}:</span>
                        <span style={{ color: "#1e293b" }}>{formatMoney(qSum)}</span>
                      </td>
                    ))}
                    <td
                      style={{
                        padding: "7px 10px",
                        textAlign: "right",
                        fontWeight: 700,
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        background: "#f1f5f9",
                        borderLeft: "1px solid #cbd5e1",
                        fontVariantNumeric: "tabular-nums",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {formatMoney(activeTargetTotal)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <div className="budget-targets-mobile-qtr-grid">
              {activeQuarterlyTargets.map((qSum, qIdx) => (
                <div
                  key={qIdx}
                  style={{
                    padding: "8px 10px",
                    borderRadius: "6px",
                    border: "1px solid #e2e8f0",
                    background: "#f8fafc",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    fontSize: "var(--pma-text-sm, 12px)",
                  }}
                >
                  <span style={{ color: "#64748b", fontWeight: 600 }}>Q{qIdx + 1}</span>
                  <span style={{ color: "#1e293b", fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{formatMoney(qSum)}</span>
                </div>
              ))}
            </div>
          </div>

          {isAdmin && (
            <PortalMobileDrawer
              isOpen={Boolean(mobileManageExpOpen)}
              onClose={() => setMobileManageExpOpen?.(false)}
              title="Manage budget expenses"
            >
              <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                <button
                  type="button"
                  onClick={() => {
                    setMobileManageExpOpen?.(false);
                    setPullCurrentExpensesTarget(null);
                    setPullCurrentExpensesOpen(true);
                  }}
                  style={{
                    width: "100%",
                    padding: "9px 12px",
                    borderRadius: "6px",
                    border: "1px solid #93c5fd",
                    background: "#eff6ff",
                    color: "#1d4ed8",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Copy from actual expenses
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMobileManageExpOpen?.(false);
                    setPullPrevFyOpen(true);
                  }}
                  style={{
                    width: "100%",
                    padding: "9px 12px",
                    borderRadius: "6px",
                    border: "1px solid #0f766e",
                    background: "#f0fdfa",
                    color: "#115e59",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Pull previous FY actuals
                </button>
                {fyConfigs.length > 1 && (
                  <button
                    type="button"
                    onClick={() => {
                      setMobileManageExpOpen?.(false);
                      setCopySectionModal({ isOpen: true, section: "expense" });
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
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
                  <button
                    type="button"
                    disabled={expHistory.undoStack.length === 0}
                    onClick={() => {
                      setMobileManageExpOpen?.(false);
                      handleExpUndo();
                    }}
                    style={{
                      padding: "8px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: expHistory.undoStack.length > 0 ? "#1e293b" : "#94a3b8",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 600,
                      cursor: expHistory.undoStack.length > 0 ? "pointer" : "not-allowed",
                    }}
                  >
                    Undo
                  </button>
                  <button
                    type="button"
                    disabled={expHistory.redoStack.length === 0}
                    onClick={() => {
                      setMobileManageExpOpen?.(false);
                      handleExpRedo();
                    }}
                    style={{
                      padding: "8px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: expHistory.redoStack.length > 0 ? "#1e293b" : "#94a3b8",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 600,
                      cursor: expHistory.redoStack.length > 0 ? "pointer" : "not-allowed",
                    }}
                  >
                    Redo
                  </button>
                </div>
              </div>
            </PortalMobileDrawer>
          )}

      <style jsx>{`
        .budget-expenses-table {
          --exp-font-size: 11.5px;
          --exp-num-font-size: 11px;
          --exp-header-font-size: 11px;
          --exp-cell-py: 5px;
          --exp-cell-px: 4px;
          --exp-grip-w: 22px;
          --exp-del-w: 48px;
          --exp-month-w: 72px;
          --exp-total-w: 84px;
          --exp-actions-w: 28px;
        }
        @media (max-width: 1440px) {
          .budget-expenses-table {
            --exp-font-size: 11px;
            --exp-num-font-size: 10.5px;
            --exp-header-font-size: 10.5px;
            --exp-cell-py: 4.5px;
            --exp-cell-px: 3px;
            --exp-grip-w: 20px;
            --exp-del-w: 44px;
            --exp-month-w: 66px;
            --exp-total-w: 76px;
            --exp-actions-w: 26px;
          }
        }
        @media (max-width: 1320px) {
          .budget-expenses-table {
            --exp-font-size: 10.5px;
            --exp-num-font-size: 10px;
            --exp-header-font-size: 10px;
            --exp-cell-py: 4px;
            --exp-cell-px: 2.5px;
            --exp-grip-w: 20px;
            --exp-del-w: 42px;
            --exp-month-w: 60px;
            --exp-total-w: 70px;
            --exp-actions-w: 24px;
          }
        }
        @media (max-width: 1180px) {
          .budget-expenses-table {
            --exp-font-size: 10px;
            --exp-num-font-size: 9.5px;
            --exp-header-font-size: 9.5px;
            --exp-cell-py: 4px;
            --exp-cell-px: 2px;
            --exp-grip-w: 18px;
            --exp-del-w: 38px;
            --exp-month-w: 55px;
            --exp-total-w: 64px;
            --exp-actions-w: 22px;
          }
        }
        .budget-mobile-manage-btn,
        .budget-targets-mobile-qtr-grid {
          display: none;
        }
        @media (max-width: 768px) {
          .budget-exp-desktop-actions {
            display: none !important;
          }
          .budget-mobile-manage-btn {
            display: inline-flex !important;
          }
          .budget-contractors-table :global(th:first-child),
          .budget-contractors-table :global(td:first-child),
          .budget-targets-table :global(th:first-child),
          .budget-targets-table :global(td:first-child) {
            position: sticky;
            left: 0;
            z-index: 2;
          }
          .budget-contractors-table :global(thead th:first-child) {
            background: #0e7490;
            z-index: 3;
          }
          .budget-contractors-table :global(tbody td:first-child) {
            background: #ffffff;
          }
          .budget-expenses-table :global(th.budget-drag-grip-col + th),
          .budget-expenses-table :global(td.budget-drag-grip-col + td),
          .budget-expenses-table :global(th:first-child:not(.budget-drag-grip-col)),
          .budget-expenses-table :global(td:first-child:not(.budget-drag-grip-col)) {
            position: sticky;
            left: 0;
            z-index: 2;
          }
          .budget-expenses-table :global(thead th.budget-drag-grip-col + th),
          .budget-expenses-table :global(thead th:first-child:not(.budget-drag-grip-col)) {
            background: #334155;
            z-index: 3;
          }
          .budget-expenses-table :global(tbody td.budget-drag-grip-col + td),
          .budget-expenses-table :global(tbody td:first-child:not(.budget-drag-grip-col)) {
            background: #ffffff;
          }
          .budget-targets-table :global(thead th:first-child),
          .budget-targets-table :global(tbody td:first-child) {
            background: #f8fafc;
            z-index: 3;
          }
        }
        @media (max-width: 640px) {
          .budget-drag-grip-col {
            display: none !important;
          }
          .budget-expenses-table :global(th:first-child),
          .budget-expenses-table :global(td:first-child) {
            position: sticky;
            left: 0;
            z-index: 2;
          }
          .budget-targets-desktop-qtr-row {
            display: none !important;
          }
          .budget-targets-mobile-qtr-grid {
            display: grid !important;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 8px;
            padding: 10px 12px 12px;
            border-top: 1px solid #e2e8f0;
          }
          .budget-inline-add-form {
            display: grid !important;
            grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
            gap: 8px !important;
            padding: 12px !important;
          }
          .budget-inline-add-form > span:first-child,
          .budget-inline-add-form > input[type="text"],
          .budget-inline-add-form > button[type="submit"] {
            grid-column: 1 / -1;
            width: 100% !important;
            min-width: 0 !important;
            box-sizing: border-box;
          }
        }
      `}</style>
    </>
  );
}

export function BudgetModalsAndMenus({ ctx }) {
  const {
    activeContractorCount,
    activeEmployeeCount,
    activeExpenseCount,
    activeFyLabel,
    activeFyMonthYms,
    activeFyStartYm,
    activePopover,
    activeSalaryEmployees,
    applyExpenseChangesWithHistory,
    budgetData,
    canEditSalaries,
    canViewSalaries,
    contractorRows,
    copiedExpColumn,
    copySectionModal,
    currencySymbol,
    deleteBudgetRowPrompt,
    deleteEmpPrompt,
    deletingBudgetRow,
    deletingEmp,
    expCellCtxMenu,
    expClipboard,
    expColMenu,
    expenseRows,
    expensesFilter,
    fetchBudgetData,
    formatMoney,
    formatMoney2,
    formulaOverridePrompt,
    fyCols,
    fyConfigs,
    getClientId,
    handleConfirmDeleteBudgetRow,
    handleConfirmDeleteEmployee,
    handleOpenNoteModal,
    handleSaveCellNote,
    handleServerPayloadApplied,
    handleSetBudgetLockState,
    handleSpreadRow,
    handleSpreadTargets,
    importSpreadsheetOpen,
    invalidateCachedClientData,
    isAdmin,
    isSalaryParityFy,
    isSysAdmin,
    lockActionBusy,
    matrix,
    monthHeaders,
    noteModalData,
    openDeleteBudgetRowPrompt,
    payrollTaxTable,
    perFyListsEnabled,
    plannedBonusesOpen,
    prevFySpreadSuggestions,
    pullCurrentExpensesOpen,
    pullCurrentExpensesTarget,
    pullEmployeesOpen,
    pullPrevFyOpen,
    row0,
    salaryIncreaseRules,
    salaryIncreasesOpen,
    savingSpread,
    selectedClient,
    selectedFyIdx,
    setActivePopover,
    setBudgetData,
    setCopiedExpColumn,
    setCopySectionModal,
    setDeleteBudgetRowPrompt,
    setDeleteEmpPrompt,
    setExpCellCtxMenu,
    setExpClipboard,
    setExpColMenu,
    setFormulaOverridePrompt,
    setImportSpreadsheetOpen,
    setNoteModalData,
    setPlannedBonusesOpen,
    setPullCurrentExpensesOpen,
    setPullCurrentExpensesTarget,
    setPullEmployeesOpen,
    setPullPrevFyOpen,
    setSalaryIncreasesOpen,
    setSpreadModal,
    setTempAdjustmentsOpen,
    setUnlockModalOpen,
    sourceRuleCountByFyIdx,
    spreadModal,
    steppedSpreadPreview,
    tempAdjustmentsOpen,
    thousandsSeparator,
    unlockModalOpen,
  } = ctx;

  const anyInlineModalOpen = Boolean(
    spreadModal?.isOpen ||
      unlockModalOpen ||
      (canViewSalaries && deleteEmpPrompt) ||
      deleteBudgetRowPrompt ||
      noteModalData ||
      formulaOverridePrompt
  );
  const mobileViewport = useMobileVisualViewport(anyInlineModalOpen);

  return (
    <>
      {/* ───────────────────────────────────────────────────────────────────── */}
      {/* SPREAD MODAL (FOR CONFIRMED REV / PASS-THROUGH / TARGETS)            */}
      {/* ───────────────────────────────────────────────────────────────────── */}
      {spreadModal.isOpen && (
        <div
          style={{
            position: "fixed",
            top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
            left: 0,
            right: 0,
            bottom: mobileViewport ? "auto" : 0,
            height: mobileViewport ? `${mobileViewport.height}px` : undefined,
            background: "rgba(15, 23, 42, 0.55)",
            display: "flex",
            alignItems: mobileViewport ? "stretch" : "center",
            justifyContent: "center",
            zIndex: 9999,
            padding: getSafeAreaOverlayPadding(mobileViewport, 6, 16),
            boxSizing: "border-box",
          }}
          onClick={() =>
            !savingSpread &&
            setSpreadModal({
              isOpen: false,
              mode: "budget_row",
              sheetRow: null,
              label: "",
              annualTotal: "",
              spreadType: "even",
              firstMonthAmount: "",
            })
          }
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.2)",
              width: "100%",
              maxWidth: spreadModal.spreadType === "stepped" ? "560px" : "480px",
              maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              border: "1px solid #cbd5e1",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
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
                Spread {spreadModal.label?.toLowerCase()}
              </h3>
              <button
                type="button"
                onClick={() =>
                  setSpreadModal({
                    isOpen: false,
                    mode: "budget_row",
                    sheetRow: null,
                    label: "",
                    annualTotal: "",
                    spreadType: "even",
                    firstMonthAmount: "",
                  })
                }
                disabled={savingSpread}
                style={{
                  background: "none",
                  border: "none",
                  color: "#ffffff",
                  fontSize: "var(--pma-text-xl, 18px)",
                  cursor: "pointer",
                }}
              >
                ✕
              </button>
            </div>

            {/* Modal Body */}
            <div
              onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
              style={{ padding: "20px", overflowY: "auto", overscrollBehavior: "contain" }}
            >
              {(spreadModal.sheetRow === 5 || spreadModal.mode === "targets") && (
                <div
                  style={{
                    display: "inline-flex",
                    background: "#e2e8f0",
                    padding: "3px",
                    borderRadius: "6px",
                    gap: "3px",
                    marginBottom: "14px",
                  }}
                >
                  {[
                    { id: "even", label: "Even spread" },
                    { id: "stepped", label: "Stepped increase" },
                  ].map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        setSpreadModal((prev) => ({
                          ...prev,
                          spreadType: opt.id,
                          firstMonthAmount:
                            opt.id === "stepped" && !prev.firstMonthAmount && prevFySpreadSuggestions[0]
                              ? String(prevFySpreadSuggestions[0].amount)
                              : prev.firstMonthAmount,
                        }));
                      }}
                      style={{
                        padding: "5px 12px",
                        borderRadius: "4px",
                        border: "none",
                        fontSize: "var(--pma-text-sm, 12.5px)",
                        fontWeight: spreadModal.spreadType === opt.id ? 700 : 500,
                        background: spreadModal.spreadType === opt.id ? "#ffffff" : "transparent",
                        color: spreadModal.spreadType === opt.id ? "#0047AB" : "#475569",
                        cursor: "pointer",
                      }}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}

              <p style={{ margin: "0 0 14px 0", fontSize: "var(--pma-text-base, 13px)", color: "#475569" }}>
                {spreadModal.spreadType === "stepped" ? (
                  <>
                    Enter the full-year target and starting month for <strong>{activeFyLabel}</strong>. Monthly amounts will step steadily from month 1 to reach the annual total.
                  </>
                ) : (
                  <>
                    Enter the full-year target amount for <strong>{activeFyLabel}</strong>. This will be spread evenly across all 12 months.
                  </>
                )}
              </p>

              <label
                style={{
                  display: "block",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: 600,
                  color: "#1e293b",
                  marginBottom: "6px",
                }}
              >
                Annual target ({currencySymbol})
              </label>
              <input
                type="text"
                autoFocus
                placeholder="e.g. 240,000"
                value={spreadModal.annualTotal}
                onChange={(e) =>
                  setSpreadModal((prev) => ({ ...prev, annualTotal: e.target.value }))
                }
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

              {spreadModal.spreadType === "stepped" ? (
                <>
                  <label
                    style={{
                      display: "block",
                      fontSize: "var(--pma-text-base, 13px)",
                      fontWeight: 600,
                      color: "#1e293b",
                      marginBottom: "6px",
                    }}
                  >
                    First month ({monthHeaders[0] || "Month 1"}) ({currencySymbol})
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. 15,000"
                    value={spreadModal.firstMonthAmount}
                    onChange={(e) =>
                      setSpreadModal((prev) => ({ ...prev, firstMonthAmount: e.target.value }))
                    }
                    style={{
                      width: "100%",
                      padding: "9px 12px",
                      fontSize: "var(--pma-text-input, 13px)",
                      fontWeight: 600,
                      border: "1px solid #cbd5e1",
                      borderRadius: "6px",
                      outline: "none",
                      boxSizing: "border-box",
                      marginBottom: "10px",
                    }}
                  />

                  {/* Previous-FY Suggestions */}
                  {prevFySpreadSuggestions.length > 0 ? (
                    <div style={{ marginBottom: "14px" }}>
                      <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#475569", marginBottom: "6px" }}>
                        Suggestions from previous financial year
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                        {prevFySpreadSuggestions.map((s) => {
                          const isChosen = String(spreadModal.firstMonthAmount || "").trim() === String(s.amount);
                          return (
                            <button
                              key={s.id}
                              type="button"
                              onClick={() =>
                                setSpreadModal((prev) => ({ ...prev, firstMonthAmount: String(s.amount) }))
                              }
                              title={s.detail}
                              style={{
                                display: "inline-flex",
                                flexDirection: "column",
                                alignItems: "flex-start",
                                padding: "5px 9px",
                                borderRadius: "6px",
                                border: isChosen ? "1.5px solid #0047AB" : "1px solid #cbd5e1",
                                background: isChosen ? "#eff6ff" : "#f8fafc",
                                color: "#1e293b",
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                cursor: "pointer",
                                textAlign: "left",
                              }}
                            >
                              <span style={{ fontWeight: 700, color: isChosen ? "#0047AB" : "#334155" }}>
                                {s.label}: {formatMoney(s.amount)}
                              </span>
                              <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b" }}>{s.detail}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginBottom: "12px" }}>
                      No previous financial year figures available for automatic suggestions.
                    </div>
                  )}

                  {steppedSpreadPreview && !steppedSpreadPreview.valid && (
                    <div
                      style={{
                        padding: "9px 12px",
                        borderRadius: "6px",
                        background: "#fef2f2",
                        border: "1px solid #fecaca",
                        color: "#b91c1c",
                        fontSize: "var(--pma-text-sm, 12px)",
                        marginBottom: "14px",
                      }}
                    >
                      {steppedSpreadPreview.error}
                    </div>
                  )}

                  {steppedSpreadPreview?.valid && (
                    <div
                      style={{
                        background: "#f8fafc",
                        border: "1px solid #e2e8f0",
                        borderRadius: "6px",
                        padding: "12px",
                        marginBottom: "18px",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155", marginBottom: "8px" }}>
                        <span>
                          <strong>{formatMoney(steppedSpreadPreview.firstMonth)}</strong> →{" "}
                          <strong>{formatMoney(steppedSpreadPreview.lastMonth)}</strong>
                          <span style={{ color: "#64748b", marginLeft: "6px" }}>
                            ({steppedSpreadPreview.step >= 0 ? "+" : ""}
                            {formatMoney(steppedSpreadPreview.step)}/month)
                          </span>
                        </span>
                        <span style={{ fontWeight: 700, color: "#0047AB" }}>
                          Total: {formatMoney(steppedSpreadPreview.total)}
                        </span>
                      </div>
                      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "6px" }}>
                        {steppedSpreadPreview.values.map((v, mIdx) => (
                          <div
                            key={mIdx}
                            style={{
                              padding: "5px 7px",
                              background: "#ffffff",
                              border: "1px solid #e2e8f0",
                              borderRadius: "4px",
                              fontSize: "var(--pma-text-xs, 11.5px)",
                              display: "flex",
                              justifyContent: "space-between",
                              gap: "4px",
                            }}
                          >
                            <span style={{ color: "#64748b" }}>{monthHeaders[mIdx] || `M${mIdx + 1}`}</span>
                            <span style={{ fontWeight: 700, color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                              {formatMoney(v)}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              ) : (
                /* Monthly Breakdown Preview */
                <div
                  style={{
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    borderRadius: "6px",
                    padding: "12px",
                    marginBottom: "20px",
                  }}
                >
                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginBottom: "4px" }}>
                    Calculated monthly amount:
                  </div>
                  <div style={{ fontSize: "var(--pma-text-xl, 18px)", fontWeight: 700, color: "#0047AB" }}>
                    {formatMoney(Math.round(parseNum(spreadModal.annualTotal) / 12))}
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 500, color: "#64748b", marginLeft: "6px" }}>
                      / month (12 months)
                    </span>
                  </div>
                </div>
              )}

              {/* Action Buttons */}
              {(() => {
                const isSteppedInvalid =
                  spreadModal.spreadType === "stepped" &&
                  (!spreadModal.firstMonthAmount || !steppedSpreadPreview?.valid);
                const applyDisabled = savingSpread || !spreadModal.annualTotal || isSteppedInvalid;
                return (
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
                    <button
                      type="button"
                      onClick={() =>
                        setSpreadModal({
                          isOpen: false,
                          mode: "budget_row",
                          sheetRow: null,
                          label: "",
                          annualTotal: "",
                          spreadType: "even",
                          firstMonthAmount: "",
                        })
                      }
                      disabled={savingSpread}
                      style={{
                        padding: "8px 16px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: "#475569",
                        fontSize: "var(--pma-text-base, 13px)",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={applyDisabled}
                      onClick={() => {
                        const customVals =
                          spreadModal.spreadType === "stepped" && steppedSpreadPreview?.valid
                            ? steppedSpreadPreview.values
                            : null;
                        if (spreadModal.mode === "targets") {
                          handleSpreadTargets(spreadModal.annualTotal, customVals);
                        } else {
                          handleSpreadRow(spreadModal.sheetRow, spreadModal.annualTotal, false, customVals);
                        }
                      }}
                      style={{
                        padding: "8px 18px",
                        borderRadius: "6px",
                        border: "none",
                        background: applyDisabled ? "#94a3b8" : "#0047AB",
                        color: "#ffffff",
                        fontSize: "var(--pma-text-base, 13px)",
                        fontWeight: 700,
                        cursor: savingSpread ? "wait" : applyDisabled ? "not-allowed" : "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "6px",
                      }}
                    >
                      {savingSpread && <Spinner size={14} color="#ffffff" />}
                      <span>Apply spread</span>
                    </button>
                  </div>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {/* Cell Note Modal */}
      <CellNoteModal
        isOpen={Boolean(noteModalData)}
        title={noteModalData?.title || (isSysAdmin ? "Cell note" : "Note")}
        subtitle={noteModalData?.subtitle || ""}
        initialNote={noteModalData?.initialNote || ""}
        readOnly={!isAdmin}
        onSave={handleSaveCellNote}
        onClose={() => setNoteModalData(null)}
      />

      <FormulaOverrideConfirmModal
        isOpen={Boolean(formulaOverridePrompt)}
        conflicts={formulaOverridePrompt?.conflicts || []}
        message={formulaOverridePrompt?.message || ""}
        isAdmin={isSysAdmin}
        saving={savingSpread}
        onCancel={() => {
          const cancelFn = formulaOverridePrompt?.onCancelAction;
          setFormulaOverridePrompt(null);
          if (typeof cancelFn === "function") cancelFn();
        }}
        onConfirm={() => {
          const actionFn = formulaOverridePrompt?.onConfirmAction;
          setFormulaOverridePrompt(null);
          if (typeof actionFn === "function") actionFn();
        }}
      />

      {/* Column Header Action Menu (Other expenses) */}
      {expColMenu && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            position: "fixed",
            left: `${expColMenu.left}px`,
            top: `${expColMenu.top}px`,
            background: "#ffffff",
            border: "1px solid #cbd5e1",
            borderRadius: "8px",
            boxShadow: "0 10px 25px rgba(0,0,0,0.16)",
            zIndex: 9998,
            minWidth: "220px",
            padding: "5px 0",
            fontSize: "var(--pma-text-sm, 12.5px)",
          }}
        >
          <div style={{ padding: "5px 12px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: "#64748b", borderBottom: "1px solid #f1f5f9" }}>
            {expColMenu.label} ({activeFyLabel})
          </div>
          <button
            type="button"
            onClick={() => {
              const valuesByRow = {};
              const valuesByName = {};
              const srcMetaCols = getBudgetFyMetaCols(expColMenu.fyIdx, perFyListsEnabled);
              for (let r = 149; r <= 251; r++) {
                const row = matrix[r - 1];
                const nm = row ? String(row[srcMetaCols.nameCol]?.v || "").trim() : "";
                if (nm) {
                  const val = parseNum(row[expColMenu.colIdx]?.v);
                  valuesByRow[r] = val;
                  const norm = normalizeBudgetCategoryName(nm);
                  if (norm) valuesByName[norm] = val;
                }
              }
              setCopiedExpColumn({
                fyIdx: expColMenu.fyIdx,
                monthIdx: expColMenu.monthIdx,
                label: expColMenu.label,
                valuesByRow,
                valuesByName,
              });
              setExpColMenu(null);
            }}
            style={{ width: "100%", textAlign: "left", padding: "7px 12px", background: "none", border: "none", cursor: "pointer", color: "#1e293b" }}
          >
            Copy {expColMenu.label} column
          </button>
          <button
            type="button"
            disabled={!copiedExpColumn}
            onClick={() => {
              if (!copiedExpColumn) return;
              const plan = computeBudgetExpenseBulkCopyPlan({
                matrix,
                fyConfigs,
                row0,
                sourceMode: "month",
                sourceFyIdx: copiedExpColumn.fyIdx,
                sourceMonthIdx: copiedExpColumn.monthIdx,
                targetFyIdx: expColMenu.fyIdx,
                targetMonthIndices: [expColMenu.monthIdx],
                categoryScope: expensesFilter,
                overwriteMode: "overwrite",
                overrideValuesByRow: copiedExpColumn.valuesByRow,
                overrideValuesByName: copiedExpColumn.valuesByName || null,
                perFyListsEnabled,
              });
              applyExpenseChangesWithHistory(
                plan.changes,
                `Pasted ${copiedExpColumn.label} into ${expColMenu.label}`
              );
              setExpColMenu(null);
            }}
            style={{
              width: "100%",
              textAlign: "left",
              padding: "7px 12px",
              background: "none",
              border: "none",
              cursor: copiedExpColumn ? "pointer" : "not-allowed",
              color: copiedExpColumn ? "#0047AB" : "#94a3b8",
              fontWeight: copiedExpColumn ? 600 : 400,
            }}
          >
            {copiedExpColumn ? `Paste ${copiedExpColumn.label} here` : "Paste copied column"}
          </button>
          <button
            type="button"
            disabled={expColMenu.monthIdx >= 11}
            onClick={() => {
              const targetIndices = Array.from({ length: 11 - expColMenu.monthIdx }, (_, i) => expColMenu.monthIdx + 1 + i);
              const plan = computeBudgetExpenseBulkCopyPlan({
                matrix,
                fyConfigs,
                row0,
                sourceMode: "month",
                sourceFyIdx: expColMenu.fyIdx,
                sourceMonthIdx: expColMenu.monthIdx,
                targetFyIdx: expColMenu.fyIdx,
                targetMonthIndices: targetIndices,
                categoryScope: expensesFilter,
                overwriteMode: "overwrite",
                perFyListsEnabled,
              });
              applyExpenseChangesWithHistory(plan.changes, `Filled ${expColMenu.label} right through ${activeFyLabel}`);
              setExpColMenu(null);
            }}
            style={{
              width: "100%",
              textAlign: "left",
              padding: "7px 12px",
              background: "none",
              border: "none",
              cursor: expColMenu.monthIdx < 11 ? "pointer" : "not-allowed",
              color: expColMenu.monthIdx < 11 ? "#1e293b" : "#94a3b8",
            }}
          >
            Fill right to end of {activeFyLabel}
          </button>
          <div style={{ height: "1px", background: "#e2e8f0", margin: "4px 0" }} />
          <button
            type="button"
            onClick={() => {
              const target = {
                monthIdx: expColMenu.monthIdx,
                monthLabel: expColMenu.label,
              };
              setExpColMenu(null);
              setPullCurrentExpensesTarget(target);
              setPullCurrentExpensesOpen(true);
            }}
            style={{
              width: "100%",
              textAlign: "left",
              padding: "7px 12px",
              background: "none",
              border: "none",
              cursor: "pointer",
              color: "#0047AB",
              fontWeight: 600,
            }}
            onMouseEnter={(e) => { e.currentTarget.style.background = "#eff6ff"; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = "none"; }}
          >
            Copy from expenses ({expColMenu.label})
          </button>
        </div>
      )}

      {/* Right-Click Context Menu on Expense Cells */}
      {expCellCtxMenu && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            position: "fixed",
            left: `${expCellCtxMenu.left}px`,
            top: `${expCellCtxMenu.top}px`,
            background: "#ffffff",
            border: "1px solid #cbd5e1",
            borderRadius: "8px",
            boxShadow: "0 10px 25px rgba(0,0,0,0.16)",
            zIndex: 9998,
            minWidth: "220px",
            padding: "5px 0",
            fontSize: "var(--pma-text-sm, 12.5px)",
          }}
        >
          <div style={{ padding: "5px 12px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: "#64748b", borderBottom: "1px solid #f1f5f9" }}>
            {expCellCtxMenu.name} · {monthHeaders[expCellCtxMenu.mIdx] || `M${expCellCtxMenu.mIdx + 1}`}
          </div>
          <button
            type="button"
            onClick={() => {
              setExpClipboard({ value: expCellCtxMenu.value });
              setExpCellCtxMenu(null);
            }}
            style={{ width: "100%", textAlign: "left", padding: "7px 12px", background: "none", border: "none", cursor: "pointer", color: "#1e293b" }}
          >
            Copy amount ({formatMoney(expCellCtxMenu.value)})
          </button>
          <button
            type="button"
            disabled={!expClipboard}
            onClick={() => {
              if (!expClipboard) return;
              applyExpenseChangesWithHistory(
                [{ sheetRow: expCellCtxMenu.sheetRow, colIdx: expCellCtxMenu.colIdx, value: expClipboard.value }],
                "Pasted expense amount"
              );
              setExpCellCtxMenu(null);
            }}
            style={{
              width: "100%",
              textAlign: "left",
              padding: "7px 12px",
              background: "none",
              border: "none",
              cursor: expClipboard ? "pointer" : "not-allowed",
              color: expClipboard ? "#0047AB" : "#94a3b8",
            }}
          >
            Paste amount
          </button>
          <button
            type="button"
            disabled={expCellCtxMenu.mIdx >= 11}
            onClick={() => {
              const changes = fyCols
                .slice(expCellCtxMenu.mIdx + 1)
                .map((cIdx) => ({ sheetRow: expCellCtxMenu.sheetRow, colIdx: cIdx, value: expCellCtxMenu.value }));
              applyExpenseChangesWithHistory(changes, `Filled ${expCellCtxMenu.name} right in ${activeFyLabel}`);
              setExpCellCtxMenu(null);
            }}
            style={{
              width: "100%",
              textAlign: "left",
              padding: "7px 12px",
              background: "none",
              border: "none",
              cursor: expCellCtxMenu.mIdx < 11 ? "pointer" : "not-allowed",
              color: expCellCtxMenu.mIdx < 11 ? "#1e293b" : "#94a3b8",
            }}
          >
            Fill right in {activeFyLabel}
          </button>
          <button
            type="button"
            onClick={() => {
              const changes = fyCols.map((cIdx) => ({
                sheetRow: expCellCtxMenu.sheetRow,
                colIdx: cIdx,
                value: expCellCtxMenu.value,
              }));
              applyExpenseChangesWithHistory(changes, `Applied amount to all 12 months for ${expCellCtxMenu.name}`);
              setExpCellCtxMenu(null);
            }}
            style={{ width: "100%", textAlign: "left", padding: "7px 12px", background: "none", border: "none", cursor: "pointer", color: "#1e293b" }}
          >
            Apply to all 12 months ({activeFyLabel})
          </button>
          <button
            type="button"
            onClick={() => {
              const { sheetRow, colIdx, name, mIdx } = expCellCtxMenu;
              setExpCellCtxMenu(null);
              handleOpenNoteModal(
                sheetRow,
                colIdx,
                `Cell note: ${name}`,
                `${monthHeaders[mIdx] || `Month ${mIdx + 1}`} (Row ${sheetRow}, Col ${colIndexToLetter(colIdx + 1)})`
              );
            }}
            style={{ width: "100%", textAlign: "left", padding: "7px 12px", background: "none", border: "none", cursor: "pointer", color: "#1e293b", borderTop: "1px solid #f1f5f9" }}
          >
            Add or edit note
          </button>
          <button
            type="button"
            onClick={() => {
              const { sheetRow, budgetItemUuid, name } = expCellCtxMenu;
              setExpCellCtxMenu(null);
              openDeleteBudgetRowPrompt("expense", sheetRow, name, budgetItemUuid || null);
            }}
            style={{ width: "100%", textAlign: "left", padding: "7px 12px", background: "none", border: "none", cursor: "pointer", color: "#dc2626", fontWeight: 600, borderTop: "1px solid #f1f5f9" }}
          >
            {isSysAdmin ? "Delete expense row" : "Delete expense category"}
          </button>
        </div>
      )}

      {/* New Salary & Expense Feature Modals */}
      <DeepDivePopover
        isOpen={Boolean(activePopover?.isOpen)}
        targetRect={activePopover?.targetRect}
        title={activePopover?.title}
        period={activePopover?.period}
        total={activePopover?.total}
        items={activePopover?.items || []}
        sections={activePopover?.sections || null}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        onClose={() => setActivePopover(null)}
        isLoading={Boolean(activePopover?.isLoading)}
        noteTarget={null}
        compareSnapshot={activePopover?.compareSnapshot || null}
        disableJobLinks={true}
      />

      {canViewSalaries && (
        <>
          <PullEmployeesModal
            isOpen={pullEmployeesOpen}
            onClose={() => setPullEmployeesOpen(false)}
            selectedClient={selectedClient}
            selectedFyIdx={selectedFyIdx}
            fyStartYm={activeFyStartYm}
            activeFyLabel={activeFyLabel}
            isSalaryParityFy={isSalaryParityFy}
            formatMoney2={formatMoney2}
            isSysAdmin={isSysAdmin}
            onApplied={(data) =>
              handleServerPayloadApplied(
                data,
                data?.overwriteAll
                  ? `Replaced budget employees with ${data?.addedCount || 0} actual ${data?.addedCount === 1 ? "employee" : "employees"}`
                  : `Synced employees (${data?.updatedCount || 0} updated, ${data?.addedCount || 0} added)`
              )
            }
          />

          <SalaryIncreasesModal
            isOpen={salaryIncreasesOpen}
            onClose={() => setSalaryIncreasesOpen(false)}
            selectedClient={selectedClient}
            employees={activeSalaryEmployees}
            rules={salaryIncreaseRules}
            payrollTaxTable={payrollTaxTable}
            currencySymbol={currencySymbol}
            formatMoney2={formatMoney2}
            isSysAdmin={isSysAdmin}
            mode="budget"
            surface="pma"
            fyIdx={selectedFyIdx}
            fyStartYm={activeFyStartYm}
            fyLabel={activeFyLabel}
            perFyListsEnabled={perFyListsEnabled}
            isSalaryParityFy={isSalaryParityFy}
            readOnly={!canEditSalaries}
            onSaved={(data) => handleServerPayloadApplied(data, "Saved planned salary increase rules")}
          />

          <TemporaryAdjustmentsModal
            isOpen={Boolean(tempAdjustmentsOpen)}
            onClose={() => setTempAdjustmentsOpen(null)}
            selectedClient={selectedClient}
            readOnly={!canEditSalaries}
            employees={activeSalaryEmployees}
            salaryIncreaseRules={salaryIncreaseRules}
            payrollTaxTables={budgetData?.payrollTaxTables || null}
            currencySymbol={currencySymbol}
            isSysAdmin={isSysAdmin}
            mode="budget"
            surface="pma"
            fyIdx={selectedFyIdx}
            fyStartYm={activeFyStartYm}
            fyLabel={activeFyLabel}
            initialTab={tempAdjustmentsOpen?.initialTab || "list"}
            initialEmployeeId={tempAdjustmentsOpen?.initialEmployeeId || ""}
            onSaved={(data, msg) => {
              const targetKey = getClientId(selectedClient);
              if (targetKey) {
                invalidateCachedClientData(targetKey, ["budget", "views", "nbtofind", "dashboard", "expenses", "cash"]);
              }
              if (data?.adjustments) {
                setBudgetData((prev) =>
                  prev
                    ? {
                        ...prev,
                        temporaryAdjustments: data.adjustments,
                        ...(data.statutoryRecoveryConfig
                          ? { statutoryRecoveryConfig: data.statutoryRecoveryConfig }
                          : {}),
                      }
                    : prev
                );
              }
              if (msg) {
                toast.success(msg, { id: "budget-save-success", duration: 3500 });
              }
              if (selectedClient) fetchBudgetData(selectedClient, true, true);
            }}
          />

          <BudgetPlannedBonusesModal
            isOpen={plannedBonusesOpen}
            onClose={() => setPlannedBonusesOpen(false)}
            selectedClient={selectedClient}
            fyIdx={selectedFyIdx}
            fyStartYm={activeFyStartYm}
            fyLabel={activeFyLabel}
            monthYms={activeFyMonthYms}
            monthHeaders={monthHeaders}
            employees={activeSalaryEmployees}
            bonuses={budgetData?.plannedBonuses || []}
            payrollTaxTables={budgetData?.payrollTaxTables || null}
            formatMoney2={formatMoney2}
            isSysAdmin={isSysAdmin}
            readOnly={!canEditSalaries}
            onSaved={(data, msg) => handleServerPayloadApplied(data, msg)}
          />

          {unlockModalOpen && (
            <div
              onClick={() => !lockActionBusy && setUnlockModalOpen(false)}
              style={{
                position: "fixed",
                top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
                left: 0,
                right: 0,
                bottom: mobileViewport ? "auto" : 0,
                height: mobileViewport ? `${mobileViewport.height}px` : undefined,
                background: "rgba(15, 23, 42, 0.55)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                zIndex: 9999,
                padding: getSafeAreaOverlayPadding(mobileViewport, 6, 16),
                boxSizing: "border-box",
              }}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                style={{
                  background: "#ffffff",
                  borderRadius: "10px",
                  boxShadow: "0 20px 35px rgba(0, 0, 0, 0.22)",
                  width: "100%",
                  maxWidth: "480px",
                  maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)",
                  display: "flex",
                  flexDirection: "column",
                  overflow: "hidden",
                  border: "1px solid #cbd5e1",
                }}
              >
                <div style={{ padding: "14px 20px", background: "#065f46", color: "#ffffff", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15.5px)", fontWeight: 700 }}>
                    Unlock {activeFyLabel} budget
                  </h3>
                  <button
                    type="button"
                    disabled={lockActionBusy}
                    onClick={() => setUnlockModalOpen(false)}
                    style={{ background: "none", border: "none", color: "#ffffff", fontSize: "var(--pma-text-xl, 18px)", cursor: "pointer" }}
                  >
                    ✕
                  </button>
                </div>
                <div style={{ padding: "18px 20px", fontSize: "var(--pma-text-base, 13px)", color: "#334155", lineHeight: 1.5, display: "flex", flexDirection: "column", gap: "12px", overflowY: "auto", minHeight: 0, WebkitOverflowScrolling: "touch" }}>
                  <p style={{ margin: 0 }}>
                    Choose how you would like to unlock the approved budget for <strong>{activeFyLabel}</strong>:
                  </p>
                  <button
                    type="button"
                    disabled={lockActionBusy}
                    onClick={() => handleSetBudgetLockState({ locked: false, absorbLiveSalariesOnUnlock: false })}
                    style={{
                      textAlign: "left",
                      padding: "12px 14px",
                      borderRadius: "8px",
                      border: "1px solid #cbd5e1",
                      background: "#f8fafc",
                      cursor: lockActionBusy ? "wait" : "pointer",
                      display: "flex",
                      flexDirection: "column",
                      gap: "4px",
                    }}
                  >
                    <span style={{ fontWeight: 700, color: "#0f172a", fontSize: "var(--pma-text-base, 13.5px)" }}>
                      Unlock and keep current figures
                    </span>
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                      Keeps all current salary, bonus, dividend, and expense values intact so you can make targeted edits.
                    </span>
                  </button>
                  {canViewSalaries && (
                    <button
                      type="button"
                      disabled={lockActionBusy}
                      onClick={() => handleSetBudgetLockState({ locked: false, absorbLiveSalariesOnUnlock: true })}
                      style={{
                        textAlign: "left",
                        padding: "12px 14px",
                        borderRadius: "8px",
                        border: "1px solid #99f6e4",
                        background: "#f0fdfa",
                        cursor: lockActionBusy ? "wait" : "pointer",
                        display: "flex",
                        flexDirection: "column",
                        gap: "4px",
                      }}
                    >
                      <span style={{ fontWeight: 700, color: "#0f766e", fontSize: "var(--pma-text-base, 13.5px)" }}>
                        Unlock and update salaries from live
                      </span>
                      <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#115e59" }}>
                        Unlocks this financial year and refreshes employees, dividends, salary increases, bonuses, and temporary adjustments from Live salaries.
                      </span>
                    </button>
                  )}
                  <p style={{ margin: 0, fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                    The last locked snapshot will remain saved so you can revert back if needed.
                  </p>
                </div>
                <div style={{ padding: "12px 20px", borderTop: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    disabled={lockActionBusy}
                    onClick={() => setUnlockModalOpen(false)}
                    style={{
                      padding: "7px 14px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#334155",
                      fontSize: "var(--pma-text-base, 13px)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </div>
          )}

          {deleteEmpPrompt && (
            <div
              onClick={() => !deletingEmp && setDeleteEmpPrompt(null)}
              style={{
                position: "fixed",
                top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
                left: 0,
                right: 0,
                bottom: mobileViewport ? "auto" : 0,
                height: mobileViewport ? `${mobileViewport.height}px` : undefined,
                background: "rgba(15, 23, 42, 0.55)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                zIndex: 9999,
                padding: getSafeAreaOverlayPadding(mobileViewport, 6, 16),
                boxSizing: "border-box",
              }}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                style={{
                  background: "#ffffff",
                  borderRadius: "10px",
                  boxShadow: "0 20px 35px rgba(0, 0, 0, 0.22)",
                  width: "100%",
                  maxWidth: "420px",
                  maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)",
                  display: "flex",
                  flexDirection: "column",
                  overflow: "hidden",
                  border: "1px solid #cbd5e1",
                }}
              >
                <div style={{ padding: "14px 20px", background: "#991b1b", color: "#ffffff", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15.5px)", fontWeight: 700 }}>
                    Remove employee from budget
                  </h3>
                  <button
                    type="button"
                    disabled={deletingEmp}
                    onClick={() => setDeleteEmpPrompt(null)}
                    style={{ background: "none", border: "none", color: "#ffffff", fontSize: "var(--pma-text-xl, 18px)", cursor: "pointer" }}
                  >
                    ✕
                  </button>
                </div>
                <div style={{ padding: "18px 20px", fontSize: "var(--pma-text-base, 13px)", color: "#334155", lineHeight: 1.5, overflowY: "auto", minHeight: 0, WebkitOverflowScrolling: "touch" }}>
                  Are you sure you want to remove <strong>{deleteEmpPrompt.name}</strong> from the budget? This will recalculate staff costs, profit, and any linked salary increase rules.
                </div>
                <div style={{ padding: "12px 20px", borderTop: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "flex-end", gap: "10px" }}>
                  <button
                    type="button"
                    disabled={deletingEmp}
                    onClick={() => setDeleteEmpPrompt(null)}
                    style={{
                      padding: "7px 14px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#334155",
                      fontSize: "var(--pma-text-base, 13px)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={deletingEmp}
                    onClick={handleConfirmDeleteEmployee}
                    style={{
                      padding: "7px 16px",
                      borderRadius: "6px",
                      border: "none",
                      background: "#dc2626",
                      color: "#ffffff",
                      fontSize: "var(--pma-text-base, 13px)",
                      fontWeight: 600,
                      cursor: deletingEmp ? "wait" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                    }}
                  >
                    {deletingEmp && <Spinner size={13} color="#ffffff" />}
                    <span>Remove employee</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      <PullCurrentExpensesModal
        isOpen={pullCurrentExpensesOpen}
        onClose={() => {
          setPullCurrentExpensesOpen(false);
          setPullCurrentExpensesTarget(null);
        }}
        selectedClient={selectedClient}
        selectedFyIdx={selectedFyIdx}
        fyStartYm={activeFyStartYm}
        activeFyLabel={activeFyLabel}
        targetMonthIdx={pullCurrentExpensesTarget?.monthIdx ?? null}
        targetMonthLabel={pullCurrentExpensesTarget?.monthLabel || ""}
        currencySymbol={currencySymbol}
        formatMoney={formatMoney}
        isSysAdmin={isSysAdmin}
        onApplied={(data) => {
          const appliedCount = (data?.updatedCount || 0) + (data?.addedCount || 0);
          const zeroedCount = data?.zeroedCount || 0;
          const removedCount = data?.removedCount || 0;
          const targetDesc = pullCurrentExpensesTarget?.monthLabel
            ? `${pullCurrentExpensesTarget.monthLabel} (${activeFyLabel})`
            : activeFyLabel;
          const extras = [];
          if (zeroedCount > 0) extras.push(`zeroed ${zeroedCount} inactive`);
          if (removedCount > 0) extras.push(`removed ${removedCount} unused`);
          const msg =
            extras.length > 0
              ? `Copied ${appliedCount} expense categories and ${extras.join(", ")} in ${targetDesc}`
              : `Copied ${appliedCount} expense categories from expenses into ${targetDesc}`;
          setPullCurrentExpensesTarget(null);
          handleServerPayloadApplied(data, msg);
        }}
      />

      <PullPrevFyActualsModal
        isOpen={pullPrevFyOpen}
        onClose={() => setPullPrevFyOpen(false)}
        selectedClient={selectedClient}
        selectedFyIdx={selectedFyIdx}
        fyStartYm={activeFyStartYm}
        activeFyLabel={activeFyLabel}
        currencySymbol={currencySymbol}
        formatMoney={formatMoney}
        isSysAdmin={isSysAdmin}
        onApplied={(data) => {
          const appliedCount = (data?.updatedCount || 0) + (data?.addedCount || 0);
          const zeroedCount = data?.zeroedCount || 0;
          const msg =
            zeroedCount > 0
              ? `Applied monthly budget averages to ${appliedCount} categories and zeroed ${zeroedCount} categories without prior-year spend in ${activeFyLabel}`
              : `Applied monthly budget averages to ${appliedCount} expense categories in ${activeFyLabel}`;
          handleServerPayloadApplied(data, msg);
        }}
      />

      <CopyBudgetSectionModal
        isOpen={copySectionModal.isOpen}
        onClose={() => setCopySectionModal((prev) => ({ ...prev, isOpen: false }))}
        selectedClient={selectedClient}
        section={copySectionModal.section}
        targetFyIdx={selectedFyIdx}
        targetFyLabel={activeFyLabel}
        fyConfigs={fyConfigs}
        existingTargetCount={
          copySectionModal.section === "salary"
            ? activeEmployeeCount
            : copySectionModal.section === "contractor"
              ? activeContractorCount
              : activeExpenseCount
        }
        sourceRuleCountByFyIdx={sourceRuleCountByFyIdx}
        currencySymbol={currencySymbol}
        formatMoney={formatMoney}
        formatMoney2={formatMoney2}
        isSysAdmin={isSysAdmin}
        onCopied={(data, msg) => handleServerPayloadApplied(data, msg)}
      />

      {deleteBudgetRowPrompt && (
        <div
          onClick={() => !deletingBudgetRow && setDeleteBudgetRowPrompt(null)}
          style={{
            position: "fixed",
            top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
            left: 0,
            right: 0,
            bottom: mobileViewport ? "auto" : 0,
            height: mobileViewport ? `${mobileViewport.height}px` : undefined,
            background: "rgba(15, 23, 42, 0.55)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 9999,
            padding: getSafeAreaOverlayPadding(mobileViewport, 6, 16),
            boxSizing: "border-box",
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              boxShadow: "0 20px 35px rgba(0, 0, 0, 0.22)",
              width: "100%",
              maxWidth: "440px",
              maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              border: "1px solid #cbd5e1",
            }}
          >
            <div style={{ padding: "14px 20px", background: "#991b1b", color: "#ffffff", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15.5px)", fontWeight: 700 }}>
                {deleteBudgetRowPrompt.kind === "contractor" ? "Delete contractor from budget" : "Delete expense category from budget"}
              </h3>
              <button
                type="button"
                disabled={deletingBudgetRow}
                onClick={() => setDeleteBudgetRowPrompt(null)}
                style={{ background: "none", border: "none", color: "#ffffff", fontSize: "var(--pma-text-xl, 18px)", cursor: "pointer" }}
              >
                ✕
              </button>
            </div>
            <div style={{ padding: "18px 20px", fontSize: "var(--pma-text-base, 13px)", color: "#334155", lineHeight: 1.5, overflowY: "auto", minHeight: 0, WebkitOverflowScrolling: "touch" }}>
              Are you sure you want to remove <strong>{deleteBudgetRowPrompt.name}</strong>
              {deleteBudgetRowPrompt.otherFyActive
                ? `? This ${deleteBudgetRowPrompt.kind} also has values in other financial years.`
                : " from the budget? This will clear all monthly values and recalculate totals."}
            </div>
            <div style={{ padding: "12px 20px", borderTop: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "flex-end", gap: "8px", flexWrap: "wrap" }}>
              <button
                type="button"
                disabled={deletingBudgetRow}
                onClick={() => setDeleteBudgetRowPrompt(null)}
                style={{
                  padding: "7px 14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Cancel
              </button>
              {deleteBudgetRowPrompt.otherFyActive && (
                <button
                  type="button"
                  disabled={deletingBudgetRow}
                  onClick={() => handleConfirmDeleteBudgetRow("fy")}
                  style={{
                    padding: "7px 14px",
                    borderRadius: "6px",
                    border: "1px solid #d97706",
                    background: "#fffbeb",
                    color: "#92400e",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    cursor: deletingBudgetRow ? "wait" : "pointer",
                  }}
                >
                  Clear {activeFyLabel} only
                </button>
              )}
              <button
                type="button"
                disabled={deletingBudgetRow}
                onClick={() => handleConfirmDeleteBudgetRow("all")}
                style={{
                  padding: "7px 16px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#dc2626",
                  color: "#ffffff",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  cursor: deletingBudgetRow ? "wait" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                {deletingBudgetRow && <Spinner size={13} color="#ffffff" />}
                <span>{deleteBudgetRowPrompt.otherFyActive ? "Delete across all financial years" : "Delete"}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      <ImportBudgetSpreadsheetModal
        isOpen={importSpreadsheetOpen}
        onClose={() => setImportSpreadsheetOpen(false)}
        selectedClient={selectedClient}
        selectedFyIdx={selectedFyIdx}
        activeFyLabel={activeFyLabel}
        activeFyStartYm={activeFyStartYm}
        fyMonthLabels={monthHeaders}
        existingExpenseCategories={expenseRows.map((e) => e.name).filter(Boolean)}
        existingContractors={contractorRows.map((c) => c.name).filter(Boolean)}
        canViewSalaries={canViewSalaries}
        formatMoney={formatMoney}
        isSysAdmin={isSysAdmin}
        onImported={(data) => {
          const sum = data?.importSummary || {};
          const count = (sum.overviewUpdated || 0) + (sum.dividendsUpdated || 0) + (sum.contractorsUpdated || 0) + (sum.expensesUpdated || 0);
          const removed = Number(sum.removedExisting) || 0;
          const msg = removed > 0
            ? `Replaced ${removed} existing row${removed === 1 ? "" : "s"} and imported ${count} budget row${count === 1 ? "" : "s"} into ${activeFyLabel}`
            : `Imported ${count} budget row${count === 1 ? "" : "s"} into ${activeFyLabel}`;
          handleServerPayloadApplied(data, msg);
        }}
      />
    </>
  );
}
