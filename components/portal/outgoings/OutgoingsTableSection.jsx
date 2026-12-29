// Extracted verbatim from components/portal/PortalOutgoingsView.jsx (renderTableSection).

import React from "react";
import { InlineRowTooltipBadge } from "../PerformanceExpandedRows";
import { MakingUpCosInlineTargetEditor, MakingUpCosZeroMonthsTableRow } from "../../outgoings/ContractorsRoleExtensions";
import PulseNoteTrigger from "../PulseNoteTrigger";
import { buildContractorBillNoteKey } from "../../../utils/pulseNotesKeys";
import { buildExpenseCategoryDeepDiveData, formatMoney, parseMoney } from "../../../services/deepDiveHelper";
import { computeCategoryMonthlySubtotals, resolveContractorCategoryName } from "../../../utils/contractorCategoriesHelpers";
import { getExpenseCashTimingBadge } from "../../expenses/CashTimingVatSection";
import { handleAlwaysRenderedGridKeyDown, resolveSpreadsheetKeyAction } from "../../../utils/spreadsheetNav";
import { isCellInDragFillRange } from "../../../utils/portalGridHelpers";
import { isPlaceholderExpense } from "../../../utils/helpers";
import { resolveContractorDisplayMeta } from "../../../utils/portalDirectCostsHelpers";
import { DragGripIcon, inlineInputStyle, resolveContractorPeriodYm, getContractorStatusPill, getOutgoingItemKey } from "./outgoingsSharedHelpers";

export function renderOutgoingsTableSection(ctx, tableItems, topLeftLabel = "", showTotalRow = false, showDeliveryPct = false) {
  const {
    activeCell,
    activeFyStartYm,
    buildCellNoteKey,
    buildExpenseCellCommissionBreakdown,
    buildRowNoteKey,
    canDragContractors,
    canManageContractors,
    canManageMakingUpCos,
    category,
    clientId,
    clientName,
    colCount,
    collapsedCategories,
    commitInlineCellEditRef,
    committedByKeyRef,
    contractorGrouping,
    contractorRowDrag,
    contractorRowDragRef,
    copiedCell,
    currencySymbol,
    dragArmedKeyRef,
    dragRange,
    editDeliveryPcts,
    editValues,
    expandedRows,
    expenseCommissionViewModel,
    focusedEditCell,
    formatGBP,
    fyLabels,
    getCurrentCellDisplayValue,
    getEntitySummary,
    handleBatchEditPaste,
    handleCellChange,
    handleDeliveryPctChange,
    handleDragFillMouseDown,
    handleReorderCategoryDrag,
    handleReorderContractorDrag,
    handleSetPortalFyVisibility,
    hasCash = true,
    hasDeliveryPctCol,
    initiateMonthlyCellPlacement,
    inlineContractorEdit,
    inlineContractorEditRef,
    inlineContractorValue,
    inlineContractorValueRef,
    inlineEditCancelledRef,
    isAdmin,
    isEditing,
    isLoading,
    isReadOnly,
    isSysAdmin,
    itemOrderMap,
    makingUpCosRow,
    monthHeaders,
    onRefresh,
    openNotes,
    optimisticAllocs,
    optimisticBlocks,
    optimisticDeliveryPcts,
    orderedVisibleItems,
    outgoingsData,
    pageTitle,
    phasedExpenseItemKeySet,
    portalRelevanceInfo,
    recentlyMovedId,
    resolveItemKey,
    rowEntityType,
    selectedContractorBills,
    selectedYear,
    setActiveCell,
    setActivePopover,
    setAddContractorDefaultCategory,
    setContractorModalConfig,
    setContractorRowDrag,
    setEditingContractor,
    setEditingExpenseCategory,
    setFocusedEditCell,
    setInlineContractorEdit,
    setInlineContractorValue,
    setShowAddContractorModal,
    startInlineCellEdit,
    thousandsSeparator,
    toggleCategoryCollapse,
    toggleRowExpand,
    togglingVisKey,
    unusedMasterItems,
    visibleContractorGroups,
  } = ctx;

    const isGroupedContractors = category === "contractors" && Boolean(contractorGrouping?.hasCategories);
    const showMakingUpCosInTable = category === "contractors" && Boolean(makingUpCosRow?.shouldShow);
    const editSystemSummaryRows =
      category === "expenses" && isEditing && expenseCommissionViewModel
        ? (topLeftLabel === "Delivery expenses"
            ? expenseCommissionViewModel.delivery.editSystemSummaryRows
            : expenseCommissionViewModel.nonDelivery.editSystemSummaryRows)
        : [];
    const totalColSpan = showDeliveryPct ? 15 : 14;

    // Grand total across all rows in this table (always excludes header rows because tableItems is real items)
    const grandTotal =
      tableItems.reduce((sum, item, idx) => {
        const itemKey = resolveItemKey(item, idx);
        const optAllocs = optimisticAllocs[selectedYear]?.[itemKey];
        const origAllocs = optAllocs || item.allocations?.[selectedYear] || item.monthlyAllocations || [];
        const currentAllocs = isEditing ? editValues[itemKey] || origAllocs : origAllocs;
        const rowSum = currentAllocs.reduce((rSum, v) => rSum + parseMoney(v, thousandsSeparator), 0);
        return sum + rowSum;
      }, 0) +
      (showMakingUpCosInTable ? makingUpCosRow.fyTotal : 0) +
      editSystemSummaryRows.reduce((sum, sr) => sum + (Number(sr.total) || 0), 0);

    return (
      <div
        className="fy-table-scroll-wrapper"
        style={{
          background: "#ffffff",
          borderRadius: "8px",
          boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
          border: "1px solid #e2e8f0",
          overflow: "hidden",
          width: "100%",
        }}
      >
        <div data-portal-scroll-wrap="true" style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", width: "100%", contain: "layout style" }}>
          <table
            className="outgoings-matrix-table"
            style={{
              width: "100%",
              minWidth: "860px",
              borderCollapse: "separate",
              borderSpacing: 0,
              fontSize: "var(--pma-text-xs, 12px)",
              tableLayout: "fixed",
              userSelect: "none",
            }}
          >
            <thead>
              <tr style={{ background: "#0047AB", color: "#ffffff" }}>
                <th
                  className="outgoings-sticky-col"
                  style={{
                    padding: "6px 8px",
                    textAlign: "left",
                    fontWeight: 700,
                    width: showDeliveryPct ? "14.8%" : "18.8%",
                    position: "sticky",
                    left: 0,
                    background: "#0047AB",
                    zIndex: 6,
                    fontSize: "var(--pma-text-xs, 11.5px)",
                  }}
                >
                  {topLeftLabel}
                </th>

                {showDeliveryPct && (
                  <th
                    className="outgoings-pct-col"
                    style={{
                      padding: "6px 6px",
                      textAlign: "center",
                      fontWeight: 700,
                      width: "7.0%",
                      fontSize: "var(--pma-text-xs, 11px)",
                    }}
                  >
                    Delivery %
                  </th>
                )}

                {monthHeaders.map((m, idx) => {
                  const isMonthReconciled = Boolean(
                    (category === "expenses" || (category === "contractors" && !isAdmin)) &&
                    outgoingsData?.reconciledMonths?.[selectedYear]?.[idx]
                  );
                  return (
                    <th
                      key={idx}
                      className="outgoings-month-col"
                      style={{
                        padding: "6px 4px",
                        textAlign: "right",
                        fontWeight: 700,
                        fontSize: "var(--pma-text-xs, 11px)",
                        width: showDeliveryPct ? "5.85%" : "6.1%",
                        background: isMonthReconciled ? "#003b8e" : "#0047AB",
                        color: isMonthReconciled ? "#e2e8f0" : "#ffffff",
                      }}
                      title={isMonthReconciled ? "This month contains actuals and is locked" : undefined}
                    >
                      <div style={{ display: "inline-flex", alignItems: "center", justifyContent: "flex-end", gap: "3px" }}>
                        {isMonthReconciled && (
                          <svg
                            width="10"
                            height="10"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            style={{ opacity: 0.85 }}
                          >
                            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                          </svg>
                        )}
                        <span>{m}</span>
                      </div>
                    </th>
                  );
                })}

                <th
                  className="outgoings-total-col"
                  style={{
                    padding: "6px 8px",
                    textAlign: "right",
                    fontWeight: 800,
                    width: "8.0%",
                    background: "#0047AB",
                    fontSize: "var(--pma-text-xs, 11px)",
                  }}
                >
                  Total
                </th>
              </tr>
            </thead>

            <tbody>
              {(() => {
                const renderSingleItemRow = (item, idx) => {
                  const itemKey = resolveItemKey(item, idx);
                  const rowIdx = itemOrderMap.get(itemKey);
                  const rel = portalRelevanceInfo.byKey.get(itemKey);
                  const isUnusedRow = Boolean(rel && !rel.isRelevant);
                  const isTogglingThis = togglingVisKey === itemKey;
                  const optAllocs = optimisticAllocs[selectedYear]?.[itemKey];
                  const origAllocs = optAllocs || item.allocations?.[selectedYear] || item.monthlyAllocations || [];
                  const currentAllocs = isEditing ? editValues[itemKey] || origAllocs : origAllocs;

                  const liveTotal = currentAllocs.reduce((sum, v) => sum + parseMoney(v, thousandsSeparator), 0);

                  const delPct = isEditing
                    ? (editDeliveryPcts[itemKey] ?? optimisticDeliveryPcts[itemKey] ?? item.deliveryPct ?? "0%")
                    : (optimisticDeliveryPcts[itemKey] || item.deliveryPct || "0%");

                  const itemUuid = item.outgoingItemUuid || "";
                  const canDragThisItem = Boolean(canDragContractors && itemUuid);
                  const isDraggingThisItem =
                    contractorRowDrag?.kind === "contractor" && contractorRowDrag.id === itemUuid;
                  const isItemDropTarget =
                    contractorRowDrag?.kind === "contractor" &&
                    contractorRowDrag.id !== itemUuid &&
                    contractorRowDrag.overKind === "contractor" &&
                    contractorRowDrag.overId === itemUuid;
                  const dropItemBefore = isItemDropTarget && contractorRowDrag.position === "before";
                  const dropItemAfter = isItemDropTarget && contractorRowDrag.position === "after";
                  const itemDropBoxShadow = dropItemBefore
                    ? "inset 0 2.5px 0 #2563eb"
                    : dropItemAfter
                      ? "inset 0 -2.5px 0 #2563eb"
                      : undefined;
                  const isRecentlyMoved = Boolean(itemUuid && recentlyMovedId === itemUuid);
                  const rowBg = isDraggingThisItem
                    ? "#eff6ff"
                    : isRecentlyMoved
                      ? "#dbeafe"
                      : idx % 2 === 0
                        ? "#ffffff"
                        : "#fbfcfe";

                  const isRowPhasedExpanded =
                    category === "expenses" &&
                    !isEditing &&
                    Array.isArray(item._subRows) &&
                    item._subRows.length > 0 &&
                    expandedRows.has(itemKey || idx);

                  const isContractorRowExpanded =
                    category === "contractors" &&
                    !isEditing &&
                    expandedRows.has(itemKey || idx);

                  const openEditContractor = () =>
                    setEditingContractor({
                      outgoingItemUuid: item.outgoingItemUuid || null,
                      name: item.name,
                      vatFlag: item.vat || "Yes",
                      invTiming: item.invoiceTiming || "Next",
                      payTiming: item.paymentTiming || "Next",
                      deliveryPct: item.deliveryPct || "100%",
                      categoryName: resolveContractorCategoryName(item),
                    });

                  return (
                    <React.Fragment key={itemKey || idx}>
                      <tr
                        className="pulse-note-row"
                      draggable={canDragThisItem}
                      onDragStart={(e) => {
                        if (!canDragThisItem || dragArmedKeyRef.current !== `item:${itemUuid}`) {
                          e.preventDefault();
                          return;
                        }
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", itemUuid);
                        const dragPayload = {
                          kind: "contractor",
                          id: itemUuid,
                          categoryName: resolveContractorCategoryName(item),
                          overKind: null,
                          overId: null,
                          position: null,
                        };
                        contractorRowDragRef.current = dragPayload;
                        setContractorRowDrag(dragPayload);
                      }}
                      onDragOver={(e) => {
                        const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                        if (!canDragThisItem || activeDrag?.kind !== "contractor" || activeDrag.id === itemUuid) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = "move";
                        const rect = e.currentTarget.getBoundingClientRect();
                        const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                        if (
                          activeDrag.overKind !== "contractor" ||
                          activeDrag.overId !== itemUuid ||
                          activeDrag.position !== pos
                        ) {
                          const updatedDrag = { ...activeDrag, overKind: "contractor", overId: itemUuid, position: pos };
                          contractorRowDragRef.current = updatedDrag;
                          setContractorRowDrag(updatedDrag);
                        }
                      }}
                      onDrop={(e) => {
                        const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                        if (!canDragThisItem || activeDrag?.kind !== "contractor" || activeDrag.id === itemUuid) return;
                        e.preventDefault();
                        contractorRowDragRef.current = null;
                        setContractorRowDrag(null);
                        dragArmedKeyRef.current = null;
                        const rect = e.currentTarget.getBoundingClientRect();
                        const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                        handleReorderContractorDrag({
                          contractorUuid: activeDrag.id,
                          targetCategoryName: isGroupedContractors ? resolveContractorCategoryName(item) : "",
                          beforeContractorUuid: pos === "before" ? itemUuid : "",
                          afterContractorUuid: pos === "after" ? itemUuid : "",
                        });
                      }}
                      onDragEnd={() => {
                        contractorRowDragRef.current = null;
                        setContractorRowDrag(null);
                        dragArmedKeyRef.current = null;
                      }}
                      style={{
                        borderBottom: "1px solid #f1f5f9",
                        background: rowBg,
                        opacity: isDraggingThisItem ? 0.45 : 1,
                        boxShadow: itemDropBoxShadow,
                        transition: "background-color 0.35s ease",
                      }}
                    >
                      {/* Line Item name */}
                      <td
                        className="outgoings-sticky-col"
                        style={{
                          padding: "6px 8px",
                          fontWeight: 600,
                          color: "#0f172a",
                          position: "sticky",
                          left: 0,
                          background: rowBg,
                          zIndex: 5,
                          borderRight: "1px solid #e2e8f0",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          verticalAlign: "top",
                          boxShadow: itemDropBoxShadow,
                          transition: "background-color 0.35s ease",
                        }}
                        title={item.name}
                      >
                        <div className="outgoings-item-row-inner" style={{ display: "flex", alignItems: "center", gap: "6px", paddingLeft: isGroupedContractors ? "8px" : 0, opacity: isUnusedRow ? 0.85 : 1 }}>
                          {category === "contractors" && !isReadOnly && !isEditing && itemUuid && (
                            <span
                              data-testid={`portal-contractor-grip-${itemUuid}`}
                              data-pma-sum-ignore="true"
                              onMouseDown={(e) => {
                                e.stopPropagation();
                                if (canDragThisItem) {
                                  dragArmedKeyRef.current = `item:${itemUuid}`;
                                }
                              }}
                              title={
                                isGroupedContractors
                                  ? "Drag to reorder or move to another category"
                                  : "Drag to reorder contractor"
                              }
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                                padding: "2px 2px",
                                color: "#94a3b8",
                                cursor: "grab",
                                flexShrink: 0,
                                borderRadius: "3px",
                              }}
                            >
                              <DragGripIcon size={11} />
                            </span>
                          )}
                          {(category === "contractors" || (category === "expenses" && !isEditing && Array.isArray(item._subRows) && item._subRows.length > 0)) && (
                            <button
                              type="button"
                              onClick={() => toggleRowExpand(itemKey || idx)}
                              style={{
                                background: "none",
                                border: "none",
                                cursor: "pointer",
                                color: "#0047AB",
                                fontSize: "var(--pma-text-xs, 11px)",
                                padding: "2px 4px",
                                lineHeight: 1,
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                                borderRadius: "4px",
                              }}
                              title={expandedRows.has(itemKey || idx) ? "Collapse breakdown" : "Expand breakdown"}
                            >
                              {expandedRows.has(itemKey || idx) ? "▼" : "▶"}
                            </button>
                          )}
                          {category === "contractors" && !isReadOnly ? (
                            <span
                              className="outgoings-item-name"
                              onClick={openEditContractor}
                              style={{
                                cursor: "pointer",
                                textDecoration: "underline",
                                textDecorationStyle: "dotted",
                                textDecorationColor: "#94a3b8",
                                textUnderlineOffset: "3px",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                color: isUnusedRow ? "#64748b" : undefined,
                              }}
                              title="Click to edit contractor details"
                            >
                              {item.name}
                            </span>
                          ) : category === "expenses" && !isReadOnly && !item.isSystemRow && !item._isReadOnlyCommissionRow ? (
                            <span
                              className="outgoings-item-name"
                              onClick={() => setEditingExpenseCategory(item)}
                              style={{
                                cursor: "pointer",
                                textDecoration: "underline",
                                textDecorationStyle: "dotted",
                                textDecorationColor: "#94a3b8",
                                textUnderlineOffset: "3px",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                color: isUnusedRow ? "#64748b" : undefined,
                              }}
                              title="Click to edit category details"
                            >
                              {item.name}
                            </span>
                          ) : (
                            <span className="outgoings-item-name" style={{ overflow: "hidden", textOverflow: "ellipsis", color: isUnusedRow ? "#64748b" : undefined }}>{item.name}</span>
                          )}
                          {hasCash !== false && category === "expenses" && !isEditing && !item._commissionBadgeLabel && (() => {
                            const cashBadge = getExpenseCashTimingBadge(item);
                            if (!cashBadge) return null;
                            return (
                              <span
                                onClick={!isReadOnly && !item.isSystemRow ? () => setEditingExpenseCategory(item) : undefined}
                                title="Custom cashflow payment timing or effective VAT rate"
                                style={{
                                  fontSize: "var(--pma-text-2xs, 9.5px)",
                                  fontWeight: 600,
                                  color: "#0369a1",
                                  background: "#f0f9ff",
                                  border: "1px solid #bae6fd",
                                  borderRadius: "999px",
                                  padding: "0px 6px",
                                  flexShrink: 0,
                                  cursor: !isReadOnly && !item.isSystemRow ? "pointer" : "default",
                                }}
                              >
                                {cashBadge}
                              </span>
                            );
                          })()}
                          {category === "expenses" && !isEditing && item._commissionBadgeLabel && (
                            <span
                              title={
                                item._isReadOnlyCommissionRow
                                  ? "Managed automatically in Commissions"
                                  : "Net phased recognition from Commissions — expand row or click a cell to inspect breakdown"
                              }
                              style={{
                                fontSize: "var(--pma-text-2xs, 9.5px)",
                                fontWeight: 700,
                                color: "#3730a3",
                                background: "#eef2ff",
                                border: "1px solid #c7d2fe",
                                borderRadius: "999px",
                                padding: "0px 6px",
                                flexShrink: 0,
                              }}
                            >
                              {item._commissionBadgeLabel}
                            </span>
                          )}
                          {category === "expenses" && isEditing && !item.commissionExclusiveRow && phasedExpenseItemKeySet.has(itemKey) && (
                            <span
                              title="Editing unphased forecast amounts — commission phasing updates automatically"
                              style={{
                                fontSize: "var(--pma-text-2xs, 9.5px)",
                                fontWeight: 600,
                                color: "#475569",
                                background: "#f1f5f9",
                                border: "1px solid #cbd5e1",
                                borderRadius: "999px",
                                padding: "0px 6px",
                                flexShrink: 0,
                              }}
                            >
                              Unphased forecast
                            </span>
                          )}
                          {(() => {
                            const rKey = buildRowNoteKey(item.name);
                            const rSum = getEntitySummary(rKey);
                            const hasRowNote = Boolean((rSum?.count || 0) > 0 || (rSum?.openNotifyCount || 0) > 0 || (rSum?.unreadReplyCount || 0) > 0);
                            return (
                              <span className={hasRowNote ? undefined : "outgoings-note-empty"} style={{ display: "inline-flex", flexShrink: 0 }}>
                                <PulseNoteTrigger
                                  variant="row"
                                  count={rSum?.count || 0}
                                  openNotifyCount={rSum?.openNotifyCount || 0}
                                  unreadReplyCount={rSum?.unreadReplyCount || 0}
                                  latestSnippet={rSum?.latestSnippet || ""}
                                  onClick={() =>
                                    openNotes({
                                      scopeType: "entity",
                                      entityType: rowEntityType,
                                      entityKey: rKey,
                                      entityLabel: `${item.name} (${pageTitle.slice(0, -1) || pageTitle})`,
                                      drawerTitle: `${pageTitle} notes`,
                                      contextMeta: { category, itemName: item.name },
                                    })
                                  }
                                />
                              </span>
                            );
                          })()}
                          {(category === "contractors" || category === "expenses") && isUnusedRow && (
                            <span
                              style={{
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: 600,
                                color: "#64748b",
                                background: "#f1f5f9",
                                border: "1px solid #cbd5e1",
                                borderRadius: "999px",
                                padding: "0px 6px",
                                flexShrink: 0,
                              }}
                            >
                              Unused
                            </span>
                          )}
                          {(category === "contractors" || category === "expenses") && !isReadOnly && !isEditing && !item._isReadOnlyCommissionRow && !item.isSystemRow && rel?.canPin && activeFyStartYm && (
                            <button
                              type="button"
                              disabled={Boolean(togglingVisKey)}
                              onClick={() => handleSetPortalFyVisibility([item], "pinned")}
                              title={`Keep visible in ${fyLabels[selectedYear] || "this financial year"}`}
                              style={{
                                background: "#eff6ff",
                                border: "1px solid #bfdbfe",
                                color: "#1d4ed8",
                                borderRadius: "4px",
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: 600,
                                padding: "1px 6px",
                                cursor: togglingVisKey ? "wait" : "pointer",
                                flexShrink: 0,
                              }}
                            >
                              {isTogglingThis ? "..." : "Pin"}
                            </button>
                          )}
                          {(category === "contractors" || category === "expenses") && !isReadOnly && !isEditing && !item._isReadOnlyCommissionRow && !item.isSystemRow && rel?.canHide && activeFyStartYm && (
                            <button
                              type="button"
                              disabled={Boolean(togglingVisKey)}
                              onClick={() => handleSetPortalFyVisibility([item], "hidden")}
                              title={`Hide unused item from ${fyLabels[selectedYear] || "this financial year"}`}
                              style={{
                                background: "#f8fafc",
                                border: "1px solid #cbd5e1",
                                color: "#475569",
                                borderRadius: "4px",
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: 600,
                                padding: "1px 6px",
                                cursor: togglingVisKey ? "wait" : "pointer",
                                flexShrink: 0,
                              }}
                            >
                              {isTogglingThis ? "..." : "Hide"}
                            </button>
                          )}
                        </div>
                        {isContractorRowExpanded && (() => {
                          const contractorMeta = resolveContractorDisplayMeta(item);
                          const pillBaseStyle = {
                            display: "inline-flex",
                            alignItems: "center",
                            fontSize: "var(--pma-text-2xs, 10px)",
                            fontWeight: 600,
                            lineHeight: 1.3,
                            padding: "1px 6px",
                            borderRadius: "999px",
                          };
                          const deliveryStyle = contractorMeta.isDelivery
                            ? { ...pillBaseStyle, background: "#f0f9ff", color: "#0369a1", border: "1px solid #bae6fd" }
                            : { ...pillBaseStyle, background: "#f1f5f9", color: "#475569", border: "1px solid #cbd5e1" };
                          const vatStyle = contractorMeta.isVatRegistered
                            ? { ...pillBaseStyle, background: "#f8fafc", color: "#334155", border: "1px solid #cbd5e1" }
                            : { ...pillBaseStyle, background: "#fffbeb", color: "#92400e", border: "1px solid #fde68a" };
                          const detailContainerStyle = {
                            display: "flex",
                            flexWrap: "wrap",
                            alignItems: "center",
                            gap: "4px",
                            marginTop: "5px",
                            paddingLeft: isGroupedContractors ? "26px" : "18px",
                            whiteSpace: "normal",
                            maxWidth: "100%",
                            opacity: isUnusedRow ? 0.85 : 1,
                          };
                          const pillsContent = (
                            <>
                              <span data-testid="contractor-detail-delivery" style={deliveryStyle}>
                                {contractorMeta.deliveryLabel}
                              </span>
                              <span data-testid="contractor-detail-vat" style={vatStyle}>
                                {contractorMeta.vatLabel}
                              </span>
                            </>
                          );
                          if (!isReadOnly) {
                            return (
                              <button
                                type="button"
                                data-testid="contractor-expanded-details"
                                data-pma-sum-ignore="true"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openEditContractor();
                                }}
                                title="Click to edit contractor details"
                                style={{
                                  ...detailContainerStyle,
                                  background: "none",
                                  border: "none",
                                  paddingTop: 0,
                                  paddingRight: 0,
                                  paddingBottom: 0,
                                  cursor: "pointer",
                                  textAlign: "left",
                                  fontFamily: "inherit",
                                }}
                              >
                                {pillsContent}
                              </button>
                            );
                          }
                          return (
                            <div
                              data-testid="contractor-expanded-details"
                              data-pma-sum-ignore="true"
                              title={`${contractorMeta.deliveryLabel} · ${contractorMeta.vatLabel}`}
                              style={detailContainerStyle}
                            >
                              {pillsContent}
                            </div>
                          );
                        })()}
                      </td>

                      {/* Delivery % column for Dividends */}
                      {showDeliveryPct && (() => {
                        const delColIdx = 0;
                        const isDelActive = !isEditing && activeCell?.itemKey === itemKey && activeCell?.colIdx === delColIdx;
                        const isDelInlineEditing = !isEditing && inlineContractorEdit?.itemKey === itemKey && inlineContractorEdit?.colIdx === delColIdx;
                        const isDelCopied = !isEditing && copiedCell?.itemKey === itemKey && copiedCell?.colIdx === delColIdx;
                        const delDragState = rowIdx !== undefined ? isCellInDragFillRange(dragRange, rowIdx, delColIdx) : { inRange: false, isSource: false, isTarget: false };
                        const isDelDragTarget = delDragState.isTarget;
                        const isDelFocusedEdit = isEditing && focusedEditCell?.itemKey === itemKey && focusedEditCell?.colIdx === delColIdx;
                        const delDragPreview = isDelDragTarget && dragRange
                          ? getCurrentCellDisplayValue(orderedVisibleItems[dragRange.startRow], resolveItemKey(orderedVisibleItems[dragRange.startRow], dragRange.startRow), dragRange.startCol)
                          : null;
                        const showDelFillHandle = !isReadOnly && !isDelInlineEditing && (isDelActive || isDelFocusedEdit);
                        const delNumVal = parseFloat(String(delPct || "0").replace(/%/g, "")) || 0;

                        return (
                          <td
                            data-portal-row-idx={rowIdx}
                            data-portal-col-idx={delColIdx}
                            data-portal-outgoings-active={isDelActive ? "true" : undefined}
                            data-sum-key={`div_pct:${selectedYear}:${itemKey}`}
                            data-sum-value={delNumVal}
                            data-sum-unit="percent"
                            data-sum-decimals="0"
                            onClick={() => {
                              if (isEditing || isDelInlineEditing) return;
                              const wasActive = isDelActive;
                              setActiveCell({ itemKey, colIdx: delColIdx });
                              if (wasActive && !isReadOnly) {
                                startInlineCellEdit(item, itemKey, delColIdx);
                              }
                            }}
                            onDoubleClick={() => {
                              if (isEditing || isReadOnly) return;
                              setActiveCell({ itemKey, colIdx: delColIdx });
                              startInlineCellEdit(item, itemKey, delColIdx);
                            }}
                            style={{
                              position: "relative",
                              padding: "4px 6px",
                              textAlign: "center",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: isDelDragTarget ? 700 : 500,
                              color: isDelDragTarget ? "#1d4ed8" : "#334155",
                              background: isDelDragTarget ? "#dbeafe" : isDelActive ? "#eff6ff" : "transparent",
                              boxShadow: isDelDragTarget
                                ? "inset 0 0 0 1.5px #2563eb"
                                : isDelActive
                                  ? "inset 0 0 0 1.5px #0047AB"
                                  : "none",
                              outline: isDelCopied && !isDelActive ? "1.5px dashed #0047AB" : "none",
                              outlineOffset: "-2px",
                              cursor: isReadOnly ? "default" : "pointer",
                              verticalAlign: "top",
                            }}
                            title={isReadOnly ? undefined : "Click to select, double-click or type to edit, or drag corner handle to copy"}
                          >
                            {isEditing ? (
                              <input
                                type="text"
                                data-grid-id="portal-outgoings"
                                data-grid-row={rowIdx}
                                data-grid-col={delColIdx}
                                value={isDelDragTarget && delDragPreview !== null ? delDragPreview : delPct}
                                onFocus={(e) => {
                                  setFocusedEditCell({ rowIdx, colIdx: delColIdx, itemKey });
                                  e.target.select();
                                }}
                                onChange={(e) => handleDeliveryPctChange(itemKey, e.target.value)}
                                onKeyDown={(e) => {
                                  if (rowIdx === undefined) return;
                                  handleAlwaysRenderedGridKeyDown(e, {
                                    row: rowIdx,
                                    col: delColIdx,
                                    rowCount: orderedVisibleItems.length,
                                    colCount,
                                    gridId: "portal-outgoings",
                                    allowVertical: true,
                                    wrapHorizontal: e.key === "Tab",
                                  });
                                }}
                                onPaste={(e) => {
                                  if (rowIdx !== undefined) handleBatchEditPaste(e, rowIdx, delColIdx);
                                }}
                                placeholder="e.g. 50%"
                                style={{ ...inlineInputStyle, textAlign: "center" }}
                              />
                            ) : isDelInlineEditing ? (
                              <input
                                type="text"
                                autoFocus
                                value={inlineContractorValue}
                                onMouseDown={() => {
                                  setInlineContractorEdit((prev) =>
                                    prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: false } : prev
                                  );
                                }}
                                onFocus={(e) => {
                                  if (inlineContractorEdit?.selectAllOnOpen) {
                                    e.target.select();
                                  } else if (inlineContractorEdit?.caretAtEnd) {
                                    const len = e.target.value.length;
                                    try {
                                      e.target.setSelectionRange(len, len);
                                    } catch { }
                                  }
                                }}
                                onChange={(e) => {
                                  inlineContractorValueRef.current = e.target.value;
                                  setInlineContractorValue(e.target.value);
                                }}
                                onClick={(e) => e.stopPropagation()}
                                onDoubleClick={(e) => e.stopPropagation()}
                                onKeyDown={(e) => {
                                  if (e.key === "F2") {
                                    e.preventDefault();
                                    setInlineContractorEdit((prev) =>
                                      prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: true } : prev
                                    );
                                    return;
                                  }
                                  const navAction = resolveSpreadsheetKeyAction(e, {
                                    quickEntryMode: Boolean(inlineContractorEdit?.quickEntry),
                                    allowVertical: true,
                                    allowTab: true,
                                  });
                                  if (!navAction) return;
                                  e.preventDefault();
                                  e.stopPropagation();
                                  committedByKeyRef.current = true;
                                  setTimeout(() => {
                                    committedByKeyRef.current = false;
                                  }, 0);
                                  if (navAction.action === "cancel") {
                                    inlineEditCancelledRef.current = true;
                                    inlineContractorEditRef.current = null;
                                    setInlineContractorEdit(null);
                                    return;
                                  }
                                  commitInlineCellEditRef.current?.(navAction.dir, { wrapHorizontal: e.key === "Tab" });
                                }}
                                onBlur={() => {
                                  if (committedByKeyRef.current) {
                                    committedByKeyRef.current = false;
                                    return;
                                  }
                                  commitInlineCellEditRef.current?.(null);
                                }}
                                placeholder="0%"
                                style={{ ...inlineInputStyle, textAlign: "center", border: "1.5px solid #0047AB", fontWeight: 600 }}
                              />
                            ) : isDelDragTarget && delDragPreview !== null ? (
                              delDragPreview
                            ) : (
                              delPct
                            )}

                            {showDelFillHandle && rowIdx !== undefined && (
                              <div
                                data-pma-sum-ignore="true"
                                onClick={(e) => e.stopPropagation()}
                                onMouseDown={(e) => handleDragFillMouseDown(e, item, itemKey, rowIdx, delColIdx)}
                                style={{
                                  position: "absolute",
                                  bottom: "-3px",
                                  right: "-3px",
                                  width: "12px",
                                  height: "12px",
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "center",
                                  cursor: "crosshair",
                                  zIndex: 4,
                                }}
                                title="Drag up or down to copy percentage"
                              >
                                <div
                                  style={{
                                    width: "7px",
                                    height: "7px",
                                    background: "#0047AB",
                                    border: "1.5px solid #ffffff",
                                    borderRadius: "1px",
                                    boxShadow: "0 1px 2px rgba(0,0,0,0.25)",
                                  }}
                                />
                              </div>
                            )}
                          </td>
                        );
                      })()}

                      {/* 12 monthly columns */}
                      {monthHeaders.map((mLabel, mIdx) => {
                        const colIdx = hasDeliveryPctCol ? mIdx + 1 : mIdx;
                        const isMonthLockedForNonAdmin = !isAdmin && Boolean(outgoingsData?.reconciledMonths?.[selectedYear]?.[mIdx]);
                        const isCommissionLocked =
                          category === "expenses" &&
                          Boolean(item._isReadOnlyCommissionRow || item._isPhasedCommissionRow || item.commissionExclusiveRow);
                        const isCellLocked = category === "expenses"
                          ? (isCommissionLocked || Boolean(outgoingsData?.reconciledMonths?.[selectedYear]?.[mIdx]))
                          : category === "contractors"
                            ? (Boolean(item.lockedCells?.[selectedYear]?.[mIdx]) || isMonthLockedForNonAdmin)
                            : false;

                        const rawCell = currentAllocs[mIdx] !== undefined ? currentAllocs[mIdx] : `${currencySymbol}0`;
                        const val = (isEditing && typeof rawCell === "string" && rawCell.includes("£") && currencySymbol !== "£")
                          ? formatMoney(parseMoney(rawCell, thousandsSeparator), 0, currencySymbol, thousandsSeparator)
                          : rawCell;

                        const lockTooltip = category === "expenses"
                          ? (item._isReadOnlyCommissionRow || item.commissionExclusiveRow)
                            ? "Managed automatically in Commissions"
                            : item._isPhasedCommissionRow
                              ? "Click Edit above to modify unphased forecast amounts, or click to view breakdown"
                              : "This month contains actuals and is locked."
                          : isMonthLockedForNonAdmin
                            ? "This month contains actuals and is locked."
                            : "Contains synced or paid expenses. Only placeholder entries can be edited directly.";

                        const isActiveCell = !isEditing && activeCell?.itemKey === itemKey && activeCell?.colIdx === colIdx;
                        const isInlineEditingCell = !isEditing && inlineContractorEdit?.itemKey === itemKey && inlineContractorEdit?.colIdx === colIdx;
                        const isCopiedBox = !isEditing && copiedCell?.itemKey === itemKey && copiedCell?.colIdx === colIdx;
                        const dragState = rowIdx !== undefined ? isCellInDragFillRange(dragRange, rowIdx, colIdx) : { inRange: false, isSource: false, isTarget: false };
                        const isDragTarget = dragState.isTarget && !isCellLocked;
                        const isFocusedEdit = isEditing && !isCellLocked && focusedEditCell?.itemKey === itemKey && focusedEditCell?.colIdx === colIdx;
                        const dragPreviewVal = isDragTarget && dragRange
                          ? getCurrentCellDisplayValue(orderedVisibleItems[dragRange.startRow], resolveItemKey(orderedVisibleItems[dragRange.startRow], dragRange.startRow), dragRange.startCol)
                          : null;
                        const cellNum = parseMoney(val, thousandsSeparator);

                        if (isContractorRowExpanded) {
                          const monthBlocks = optimisticBlocks[selectedYear]?.[itemKey]?.[mIdx] ?? item.monthlyBlocks?.[selectedYear]?.[mIdx] ?? [];
                          const periodYm = outgoingsData?.monthYms?.[selectedYear]?.[mIdx] || resolveContractorPeriodYm(mLabel);
                          const cCellKey = buildCellNoteKey(item.name, mLabel);
                          const cCellSum = getEntitySummary(cCellKey);
                          const hasPendingSelectedBills = canManageContractors && selectedContractorBills.length > 0;

                          return (
                            <td
                              key={mIdx}
                              className="pulse-note-cell"
                              data-sum-key={`out:${category}:${selectedYear}:${itemKey}:${mIdx}`}
                              data-sum-value={cellNum}
                              data-sum-currency={currencySymbol}
                              data-sum-thousands={thousandsSeparator}
                              data-sum-decimals="0"
                              onClick={(e) => {
                                if (hasPendingSelectedBills) {
                                  e.stopPropagation();
                                  initiateMonthlyCellPlacement(item, periodYm, mLabel, monthBlocks, selectedContractorBills);
                                }
                              }}
                              title={
                                hasPendingSelectedBills
                                  ? `Click to place ${selectedContractorBills.length} selected bill(s) into ${item.name} (${mLabel})`
                                  : undefined
                              }
                              style={{
                                position: "relative",
                                padding: "6px 4px",
                                verticalAlign: "top",
                                textAlign: "right",
                                fontSize: "var(--pma-text-xs, 11px)",
                                background: hasPendingSelectedBills ? "#eff6ff" : isCellLocked ? "#f8fafc" : "#ffffff",
                                borderRight: "1px solid #f1f5f9",
                                cursor: hasPendingSelectedBills ? "copy" : undefined,
                              }}
                            >
                              <PulseNoteTrigger
                                variant="cell"
                                count={cCellSum?.count || 0}
                                openNotifyCount={cCellSum?.openNotifyCount || 0}
                                unreadReplyCount={cCellSum?.unreadReplyCount || 0}
                                latestSnippet={cCellSum?.latestSnippet || ""}
                                onClick={() =>
                                  openNotes({
                                    scopeType: "entity",
                                    entityType: "contractor",
                                    entityKey: cCellKey,
                                    parentEntityKey: buildRowNoteKey(item.name),
                                    entityLabel: `${item.name} — ${mLabel}`,
                                    drawerTitle: "Contractor month notes",
                                    contextMeta: { category, itemName: item.name, monthLabel: mLabel },
                                  })
                                }
                              />
                              {/* Breakdown Total at top */}
                              <div style={{ fontWeight: 700, fontSize: "var(--pma-text-xs, 11px)", color: "#0047AB", marginBottom: "4px" }}>
                                {formatGBP(val)}
                              </div>

                              {/* Breakdown of items */}
                              <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                                {monthBlocks.map((b, bIdx) => {
                                  const cleanBlockAppId = String(b.appId || "").trim().toUpperCase();
                                  const isCommBlock = cleanBlockAppId.startsWith("PLACE-COMM-");
                                  const isCommBaseBlock = cleanBlockAppId.startsWith("PLACE-EXP-COMMBASE-");
                                  const status = b.status || (isPlaceholderExpense(b.appId, b.description, b.status) ? "Placeholder" : "Received");
                                  const isPaidComm = isCommBlock && String(status).trim().toLowerCase() === "paid";
                                  const statusDisplay = isCommBlock
                                    ? (isPaidComm ? "Paid · Comm." : "Comm.")
                                    : isCommBaseBlock
                                      ? "Base"
                                      : String(status).toLowerCase() === "placeholder"
                                        ? "Placeh."
                                        : status;
                                  const statusStyle =
                                    isCommBlock && !isPaidComm
                                      ? { background: "#eef2ff", color: "#3730a3", border: "1px solid #c7d2fe" }
                                      : getContractorStatusPill(status);
                                  const billKey = buildContractorBillNoteKey(item.name, mLabel, b, bIdx + 1);
                                  const billSum = getEntitySummary(billKey);
                                  return (
                                    <div
                                      key={b.appId || bIdx}
                                      onClick={() => {
                                        setContractorModalConfig({
                                          item: b,
                                          contractor: item,
                                          periodYm,
                                          monthLabel: mLabel,
                                          allBlocks: monthBlocks,
                                          selectedYear,
                                          mIdx,
                                          isMonthLocked: isMonthLockedForNonAdmin,
                                        });
                                      }}
                                      title={`${(isReadOnly || isMonthLockedForNonAdmin) ? "Click to view" : "Click to edit"} · ${b.description || "Expense"} · ${status}${billSum?.count ? ` · ${billSum.count} note${billSum.count === 1 ? "" : "s"}` : ""}`}
                                      style={{
                                        padding: "2px 5px",
                                        borderRadius: "4px",
                                        background: statusStyle.background,
                                        color: statusStyle.color,
                                        border: statusStyle.border,
                                        fontSize: "var(--pma-text-2xs, 10px)",
                                        cursor: "pointer",
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "space-between",
                                        gap: "4px",
                                        textAlign: "left",
                                        whiteSpace: "nowrap",
                                        overflow: "hidden",
                                        textOverflow: "ellipsis",
                                        boxShadow: "0 1px 2px rgba(0,0,0,0.02)",
                                      }}
                                    >
                                      <span style={{ fontWeight: 600, display: "inline-flex", alignItems: "center", gap: "3px" }}>
                                        {billSum?.count > 0 && (
                                          <span
                                            style={{
                                              width: "6px",
                                              height: "6px",
                                              borderRadius: "50%",
                                              background: billSum.unreadReplyCount > 0 ? "#dc2626" : billSum.openNotifyCount > 0 ? "#0047AB" : "#d97706",
                                              flexShrink: 0,
                                            }}
                                          />
                                        )}
                                        {formatGBP(b.amount)}
                                      </span>
                                      <span style={{ fontSize: "var(--pma-text-2xs, 9px)", opacity: 0.9 }}>{statusDisplay}</span>
                                    </div>
                                  );
                                })}

                                {/* Add amount / item button */}
                                {!isReadOnly && !isMonthLockedForNonAdmin && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setContractorModalConfig({
                                        item: null,
                                        contractor: item,
                                        periodYm,
                                        monthLabel: mLabel,
                                        allBlocks: monthBlocks,
                                        selectedYear,
                                        mIdx,
                                        isMonthLocked: isMonthLockedForNonAdmin,
                                      });
                                    }}
                                    title={`Add expense for ${item.name} (${mLabel})`}
                                    style={{
                                      marginTop: "2px",
                                      padding: "2px 4px",
                                      background: "#ffffff",
                                      border: "1px dashed #cbd5e1",
                                      borderRadius: "4px",
                                      color: "#0047AB",
                                      fontSize: "var(--pma-text-2xs, 10px)",
                                      fontWeight: 700,
                                      cursor: "pointer",
                                      display: "flex",
                                      alignItems: "center",
                                      justifyContent: "center",
                                      gap: "2px",
                                      width: "100%",
                                      boxSizing: "border-box",
                                    }}
                                  >
                                    <span>+</span>
                                  </button>
                                )}
                              </div>
                            </td>
                          );
                        }

                        if (category === "contractors") {
                          const cCellKey = buildCellNoteKey(item.name, mLabel);
                          const cCellSum = getEntitySummary(cCellKey);
                          const showFillHandle = !isReadOnly && !isInlineEditingCell && (isActiveCell || isFocusedEdit);
                          const periodYm = outgoingsData?.monthYms?.[selectedYear]?.[mIdx] || resolveContractorPeriodYm(mLabel);
                          const monthBlocks = optimisticBlocks[selectedYear]?.[itemKey]?.[mIdx] ?? item.monthlyBlocks?.[selectedYear]?.[mIdx] ?? [];
                          const hasPendingSelectedBills = canManageContractors && selectedContractorBills.length > 0;

                          return (
                            <td
                              key={mIdx}
                              className={!isEditing ? "pulse-note-cell" : ""}
                              data-portal-row-idx={rowIdx}
                              data-portal-col-idx={colIdx}
                              data-portal-outgoings-active={isActiveCell ? "true" : undefined}
                              data-sum-key={`out:contractors:${selectedYear}:${itemKey}:${mIdx}`}
                              data-sum-value={cellNum}
                              data-sum-currency={currencySymbol}
                              data-sum-thousands={thousandsSeparator}
                              data-sum-decimals="0"
                              onClick={(e) => {
                                if (isEditing || isInlineEditingCell) return;
                                if (hasPendingSelectedBills) {
                                  e.stopPropagation();
                                  initiateMonthlyCellPlacement(item, periodYm, mLabel, monthBlocks, selectedContractorBills);
                                  return;
                                }
                                const wasActive = isActiveCell;
                                setActiveCell({ itemKey, colIdx });
                                if (isReadOnly) {
                                  toggleRowExpand(itemKey || idx);
                                  return;
                                }
                                if (wasActive && !isCellLocked) {
                                  startInlineCellEdit(item, itemKey, colIdx);
                                }
                              }}
                              onDoubleClick={() => {
                                if (isEditing || hasPendingSelectedBills) return;
                                if (isReadOnly || isCellLocked) {
                                  toggleRowExpand(itemKey || idx);
                                  return;
                                }
                                setActiveCell({ itemKey, colIdx });
                                startInlineCellEdit(item, itemKey, colIdx);
                              }}
                              style={{
                                position: "relative",
                                padding: "4px 4px",
                                textAlign: "right",
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: isDragTarget ? 700 : 400,
                                background: isDragTarget
                                  ? "#dbeafe"
                                  : hasPendingSelectedBills
                                    ? "#eff6ff"
                                    : isCellLocked
                                      ? isActiveCell
                                        ? "#e2e8f0"
                                        : "#f8fafc"
                                      : isActiveCell
                                        ? "#eff6ff"
                                        : "transparent",
                                boxShadow: isDragTarget
                                  ? "inset 0 0 0 1.5px #2563eb"
                                  : isActiveCell
                                    ? "inset 0 0 0 1.5px #0047AB"
                                    : "none",
                                outline: isCopiedBox && !isActiveCell ? "1.5px dashed #0047AB" : "none",
                                outlineOffset: "-2px",
                                color: isDragTarget ? "#1d4ed8" : isCellLocked ? "#64748b" : "#0f172a",
                                cursor: hasPendingSelectedBills ? "copy" : (isEditing && isCellLocked ? "not-allowed" : "pointer"),
                                verticalAlign: "top",
                                whiteSpace: "nowrap",
                                fontVariantNumeric: "tabular-nums",
                              }}
                              title={
                                hasPendingSelectedBills
                                  ? `Click to place ${selectedContractorBills.length} selected bill(s) into ${item.name} (${mLabel})`
                                  : isEditing && isCellLocked
                                  ? lockTooltip
                                  : isCellLocked
                                    ? isMonthLockedForNonAdmin
                                      ? "This month contains actuals and is locked — double-click to view breakdown, or drag corner handle to copy"
                                      : "Contains synced or paid expenses — double-click to view breakdown, or drag corner handle to copy"
                                    : isReadOnly
                                      ? "Click to view breakdown"
                                      : "Click to select, double-click or type to edit, Ctrl+C/V to copy & paste, or drag corner handle to fill"
                              }
                            >
                              {!isEditing && (
                                <PulseNoteTrigger
                                  variant="cell"
                                  count={cCellSum?.count || 0}
                                  openNotifyCount={cCellSum?.openNotifyCount || 0}
                                  unreadReplyCount={cCellSum?.unreadReplyCount || 0}
                                  latestSnippet={cCellSum?.latestSnippet || ""}
                                  onClick={() =>
                                    openNotes({
                                      scopeType: "entity",
                                      entityType: "contractor",
                                      entityKey: cCellKey,
                                      parentEntityKey: buildRowNoteKey(item.name),
                                      entityLabel: `${item.name} — ${mLabel}`,
                                      drawerTitle: "Contractor month notes",
                                      contextMeta: { category, itemName: item.name, monthLabel: mLabel },
                                    })
                                  }
                                />
                              )}
                              {isEditing && !isCellLocked ? (
                                <input
                                  type="text"
                                  data-grid-id="portal-outgoings"
                                  data-grid-row={rowIdx}
                                  data-grid-col={colIdx}
                                  value={isDragTarget && dragPreviewVal !== null ? formatGBP(dragPreviewVal) : val}
                                  onFocus={(e) => {
                                    setFocusedEditCell({ rowIdx, colIdx, itemKey });
                                    e.target.select();
                                  }}
                                  onChange={(e) => handleCellChange(itemKey, mIdx, e.target.value)}
                                  onKeyDown={(e) => {
                                    if (rowIdx === undefined) return;
                                    handleAlwaysRenderedGridKeyDown(e, {
                                      row: rowIdx,
                                      col: colIdx,
                                      rowCount: orderedVisibleItems.length,
                                      colCount,
                                      gridId: "portal-outgoings",
                                      allowVertical: true,
                                      wrapHorizontal: e.key === "Tab",
                                    });
                                  }}
                                  onPaste={(e) => {
                                    if (rowIdx !== undefined) handleBatchEditPaste(e, rowIdx, colIdx);
                                  }}
                                  style={inlineInputStyle}
                                />
                              ) : isInlineEditingCell ? (
                                <input
                                  type="text"
                                  inputMode="decimal"
                                  autoFocus
                                  value={inlineContractorValue}
                                  onMouseDown={() => {
                                    setInlineContractorEdit((prev) =>
                                      prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: false } : prev
                                    );
                                  }}
                                  onFocus={(e) => {
                                    if (inlineContractorEdit?.selectAllOnOpen) {
                                      e.target.select();
                                    } else if (inlineContractorEdit?.caretAtEnd) {
                                      const len = e.target.value.length;
                                      try {
                                        e.target.setSelectionRange(len, len);
                                      } catch { }
                                    }
                                  }}
                                  onChange={(e) => {
                                    inlineContractorValueRef.current = e.target.value;
                                    setInlineContractorValue(e.target.value);
                                  }}
                                  onClick={(e) => e.stopPropagation()}
                                  onDoubleClick={(e) => e.stopPropagation()}
                                  onKeyDown={(e) => {
                                    if (e.key === "F2") {
                                      e.preventDefault();
                                      setInlineContractorEdit((prev) =>
                                        prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: true } : prev
                                      );
                                      return;
                                    }
                                    const navAction = resolveSpreadsheetKeyAction(e, {
                                      quickEntryMode: Boolean(inlineContractorEdit?.quickEntry),
                                      allowVertical: true,
                                      allowTab: true,
                                    });
                                    if (!navAction) return;
                                    e.preventDefault();
                                    e.stopPropagation();
                                    committedByKeyRef.current = true;
                                    setTimeout(() => {
                                      committedByKeyRef.current = false;
                                    }, 0);
                                    if (navAction.action === "cancel") {
                                      inlineEditCancelledRef.current = true;
                                      inlineContractorEditRef.current = null;
                                      setInlineContractorEdit(null);
                                      return;
                                    }
                                    commitInlineCellEditRef.current?.(navAction.dir, { wrapHorizontal: e.key === "Tab" });
                                  }}
                                  onBlur={() => {
                                    if (committedByKeyRef.current) {
                                      committedByKeyRef.current = false;
                                      return;
                                    }
                                    commitInlineCellEditRef.current?.(null);
                                  }}
                                  placeholder="0"
                                  style={{ ...inlineInputStyle, border: "1.5px solid #0047AB", fontWeight: 600 }}
                                />
                              ) : isDragTarget && dragPreviewVal !== null ? (
                                formatGBP(dragPreviewVal)
                              ) : (
                                <>
                                  <span>{formatGBP(val)}</span>
                                  {(optimisticBlocks[selectedYear]?.[itemKey]?.[mIdx] ?? item.monthlyBlocks?.[selectedYear]?.[mIdx] ?? []).some((b) =>
                                    String(b?.appId || "").trim().toUpperCase().startsWith("PLACE-COMM-")
                                  ) && (
                                    <span
                                      title="Includes managed commission forecast"
                                      style={{
                                        display: "inline-block",
                                        marginLeft: "4px",
                                        padding: "0 4px",
                                        borderRadius: "4px",
                                        fontSize: "var(--pma-text-2xs, 9px)",
                                        fontWeight: 700,
                                        background: "#eef2ff",
                                        color: "#3730a3",
                                        border: "1px solid #c7d2fe",
                                        verticalAlign: "middle",
                                      }}
                                    >
                                      Comm.
                                    </span>
                                  )}
                                </>
                              )}

                              {showFillHandle && rowIdx !== undefined && (
                                <div
                                  data-pma-sum-ignore="true"
                                  onClick={(e) => e.stopPropagation()}
                                  onMouseDown={(e) => handleDragFillMouseDown(e, item, itemKey, rowIdx, colIdx)}
                                  style={{
                                    position: "absolute",
                                    bottom: "-3px",
                                    right: "-3px",
                                    width: "12px",
                                    height: "12px",
                                    display: "flex",
                                    alignItems: "center",
                                    justifyContent: "center",
                                    cursor: "crosshair",
                                    zIndex: 4,
                                  }}
                                  title="Drag along row or column to copy"
                                >
                                  <div
                                    style={{
                                      width: "7px",
                                      height: "7px",
                                      background: "#0047AB",
                                      border: "1.5px solid #ffffff",
                                      borderRadius: "1px",
                                      boxShadow: "0 1px 2px rgba(0,0,0,0.25)",
                                    }}
                                  />
                                </div>
                              )}
                            </td>
                          );
                        }

                        const cellNoteKey = buildCellNoteKey(item.name, mLabel);
                        const cellNoteSum = getEntitySummary(cellNoteKey);
                        const cellNoteTarget = {
                          scopeType: "entity",
                          entityType: rowEntityType,
                          entityKey: cellNoteKey,
                          parentEntityKey: buildRowNoteKey(item.name),
                          entityLabel: `${item.name} — ${mLabel}`,
                          drawerTitle: `${pageTitle} month notes`,
                          contextMeta: { category, itemName: item.name, monthLabel: mLabel },
                        };

                        const cellCommissionBreakdown = category === "expenses" && !isEditing
                          ? buildExpenseCellCommissionBreakdown(item, mIdx)
                          : null;
                        const hasCommBreakdownInMonth = Boolean(
                          cellCommissionBreakdown &&
                          (
                            (item._isPhasedCommissionRow && item._hasZeroNetActivityByMonth?.[mIdx]) ||
                            (item._isEmployeeCommDisplayRow && Math.abs(cellNum) >= 0.005)
                          )
                        );
                        const isClickable = Boolean(
                          category === "expenses" &&
                          !isEditing &&
                          (
                            hasCommBreakdownInMonth ||
                            (isCellLocked && val && val !== "—" && val !== "")
                          )
                        );
                        const showFillHandle = !isReadOnly && !isInlineEditingCell && (isActiveCell || isFocusedEdit);

                        return (
                          <td
                            key={mIdx}
                            className={!isEditing ? "pulse-note-cell" : ""}
                            data-portal-row-idx={rowIdx}
                            data-portal-col-idx={colIdx}
                            data-portal-outgoings-active={isActiveCell ? "true" : undefined}
                            data-sum-key={`out:${category}:${selectedYear}:${itemKey}:${mIdx}`}
                            data-sum-value={cellNum}
                            data-sum-currency={currencySymbol}
                            data-sum-thousands={thousandsSeparator}
                            data-sum-decimals="0"
                            onClick={(e) => {
                              if (isEditing || isInlineEditingCell) return;
                              const wasActive = isActiveCell;
                              setActiveCell({ itemKey, colIdx });
                              if (isClickable) {
                                const rect = e.currentTarget.getBoundingClientRect();
                                const ddData = buildExpenseCategoryDeepDiveData({
                                  categoryName: item.name,
                                  periodLabel: mLabel,
                                  monthIndex: mIdx,
                                  yearIndex: selectedYear,
                                  cellValue: val,
                                  outgoingsData,
                                  commissionBreakdown: cellCommissionBreakdown,
                                });
                                setActivePopover({
                                  isOpen: true,
                                  targetRect: rect,
                                  title: ddData.title,
                                  period: ddData.period,
                                  total: ddData.total,
                                  items: ddData.items || [],
                                  sections: ddData.sections || null,
                                  isLoading: Boolean(isLoading),
                                  noteTarget: cellNoteTarget,
                                  _clickParams: {
                                    categoryName: item.name,
                                    periodLabel: mLabel,
                                    mIdx,
                                    selectedYear,
                                    val,
                                    rect,
                                    commissionBreakdown: cellCommissionBreakdown,
                                  },
                                });
                              } else if (wasActive && !isReadOnly && !isCellLocked) {
                                startInlineCellEdit(item, itemKey, colIdx);
                              }
                            }}
                            onDoubleClick={() => {
                              if (isEditing || isReadOnly || isCellLocked) return;
                              setActiveCell({ itemKey, colIdx });
                              startInlineCellEdit(item, itemKey, colIdx);
                            }}
                            onMouseEnter={(e) => {
                              if (isClickable) e.currentTarget.style.filter = "brightness(0.92)";
                            }}
                            onMouseLeave={(e) => {
                              if (isClickable) e.currentTarget.style.filter = "none";
                            }}
                            style={{
                              position: "relative",
                              padding: "4px 4px",
                              textAlign: "right",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: isDragTarget ? 700 : 400,
                              background: isDragTarget
                                ? "#dbeafe"
                                : isCellLocked
                                  ? isActiveCell
                                    ? "#e2e8f0"
                                    : "#f8fafc"
                                  : isActiveCell
                                    ? "#eff6ff"
                                    : "transparent",
                              boxShadow: isDragTarget
                                ? "inset 0 0 0 1.5px #2563eb"
                                : isActiveCell
                                  ? "inset 0 0 0 1.5px #0047AB"
                                  : "none",
                              outline: isCopiedBox && !isActiveCell ? "1.5px dashed #0047AB" : "none",
                              outlineOffset: "-2px",
                              color: isDragTarget ? "#1d4ed8" : isCellLocked ? "#64748b" : "#0f172a",
                              cursor: isEditing && isCellLocked ? "not-allowed" : isClickable ? "pointer" : isReadOnly ? "default" : "pointer",
                              textDecoration: isClickable ? "underline dashed #94a3b8 1px" : "none",
                              textUnderlineOffset: "2px",
                              verticalAlign: "top",
                              whiteSpace: "nowrap",
                              fontVariantNumeric: "tabular-nums",
                              transition: "background-color 0.12s ease",
                            }}
                            title={
                              isEditing && isCellLocked
                                ? lockTooltip
                                : isClickable
                                  ? `${mLabel} — click to view breakdown, Ctrl+C or drag corner handle to copy`
                                  : isCellLocked
                                    ? `${mLabel} is locked · Ctrl+C or drag corner handle to copy`
                                    : isReadOnly
                                      ? undefined
                                      : `${mLabel}: Click to select, double-click or type to edit, Ctrl+C/V to copy & paste, or drag corner handle to fill`
                            }
                          >
                            {!isEditing && (
                              <PulseNoteTrigger
                                variant="cell"
                                count={cellNoteSum?.count || 0}
                                openNotifyCount={cellNoteSum?.openNotifyCount || 0}
                                unreadReplyCount={cellNoteSum?.unreadReplyCount || 0}
                                latestSnippet={cellNoteSum?.latestSnippet || ""}
                                onClick={() => openNotes(cellNoteTarget)}
                              />
                            )}
                            {isEditing && !isCellLocked ? (
                              <input
                                type="text"
                                data-grid-id="portal-outgoings"
                                data-grid-row={rowIdx}
                                data-grid-col={colIdx}
                                value={isDragTarget && dragPreviewVal !== null ? formatGBP(dragPreviewVal) : val}
                                onFocus={(e) => {
                                  setFocusedEditCell({ rowIdx, colIdx, itemKey });
                                  e.target.select();
                                }}
                                onChange={(e) => handleCellChange(itemKey, mIdx, e.target.value)}
                                onKeyDown={(e) => {
                                  if (rowIdx === undefined) return;
                                  handleAlwaysRenderedGridKeyDown(e, {
                                    row: rowIdx,
                                    col: colIdx,
                                    rowCount: orderedVisibleItems.length,
                                    colCount,
                                    gridId: "portal-outgoings",
                                    allowVertical: true,
                                    wrapHorizontal: e.key === "Tab",
                                  });
                                }}
                                onPaste={(e) => {
                                  if (rowIdx !== undefined) handleBatchEditPaste(e, rowIdx, colIdx);
                                }}
                                style={inlineInputStyle}
                              />
                            ) : isInlineEditingCell ? (
                              <input
                                type="text"
                                inputMode="decimal"
                                autoFocus
                                value={inlineContractorValue}
                                onMouseDown={() => {
                                  setInlineContractorEdit((prev) =>
                                    prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: false } : prev
                                  );
                                }}
                                onFocus={(e) => {
                                  if (inlineContractorEdit?.selectAllOnOpen) {
                                    e.target.select();
                                  } else if (inlineContractorEdit?.caretAtEnd) {
                                    const len = e.target.value.length;
                                    try {
                                      e.target.setSelectionRange(len, len);
                                    } catch { }
                                  }
                                }}
                                onChange={(e) => {
                                  inlineContractorValueRef.current = e.target.value;
                                  setInlineContractorValue(e.target.value);
                                }}
                                onClick={(e) => e.stopPropagation()}
                                onDoubleClick={(e) => e.stopPropagation()}
                                onKeyDown={(e) => {
                                  if (e.key === "F2") {
                                    e.preventDefault();
                                    setInlineContractorEdit((prev) =>
                                      prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: true } : prev
                                    );
                                    return;
                                  }
                                  const navAction = resolveSpreadsheetKeyAction(e, {
                                    quickEntryMode: Boolean(inlineContractorEdit?.quickEntry),
                                    allowVertical: true,
                                    allowTab: true,
                                  });
                                  if (!navAction) return;
                                  e.preventDefault();
                                  e.stopPropagation();
                                  committedByKeyRef.current = true;
                                  setTimeout(() => {
                                    committedByKeyRef.current = false;
                                  }, 0);
                                  if (navAction.action === "cancel") {
                                    inlineEditCancelledRef.current = true;
                                    inlineContractorEditRef.current = null;
                                    setInlineContractorEdit(null);
                                    return;
                                  }
                                  commitInlineCellEditRef.current?.(navAction.dir, { wrapHorizontal: e.key === "Tab" });
                                }}
                                onBlur={() => {
                                  if (committedByKeyRef.current) {
                                    committedByKeyRef.current = false;
                                    return;
                                  }
                                  commitInlineCellEditRef.current?.(null);
                                }}
                                placeholder="0"
                                style={{ ...inlineInputStyle, border: "1.5px solid #0047AB", fontWeight: 600 }}
                              />
                            ) : isDragTarget && dragPreviewVal !== null ? (
                              formatGBP(dragPreviewVal)
                            ) : (
                              formatGBP(val)
                            )}

                            {showFillHandle && rowIdx !== undefined && (
                              <div
                                data-pma-sum-ignore="true"
                                onClick={(e) => e.stopPropagation()}
                                onMouseDown={(e) => handleDragFillMouseDown(e, item, itemKey, rowIdx, colIdx)}
                                style={{
                                  position: "absolute",
                                  bottom: "-3px",
                                  right: "-3px",
                                  width: "12px",
                                  height: "12px",
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "center",
                                  cursor: "crosshair",
                                  zIndex: 4,
                                }}
                                title="Drag along row or column to copy"
                              >
                                <div
                                  style={{
                                    width: "7px",
                                    height: "7px",
                                    background: "#0047AB",
                                    border: "1.5px solid #ffffff",
                                    borderRadius: "1px",
                                    boxShadow: "0 1px 2px rgba(0,0,0,0.25)",
                                  }}
                                />
                              </div>
                            )}
                          </td>
                        );
                      })}

                      {/* Row Total */}
                      <td
                        data-sum-key={`out_tot:${category}:${selectedYear}:${itemKey}`}
                        data-sum-value={liveTotal}
                        data-sum-currency={currencySymbol}
                        data-sum-thousands={thousandsSeparator}
                        data-sum-decimals="0"
                        style={{
                          padding: "6px 8px",
                          textAlign: "right",
                          fontWeight: 700,
                          color: "#0047AB",
                          fontSize: "var(--pma-text-xs, 11.5px)",
                          background: idx % 2 === 0 ? "#ffffff" : "#fbfcfe",
                          verticalAlign: "top",
                        }}
                      >
                        {formatGBP(liveTotal)}
                      </td>
                    </tr>
                    {isRowPhasedExpanded &&
                      item._subRows.map((sub, subIdx) => {
                        const subBg = subIdx % 2 === 0 ? "#f8fafc" : "#fafcff";
                        return (
                          <tr
                            key={`${itemKey}:comm_sub:${sub.id}`}
                            data-testid={`expense-comm-subrow-${sub.id}`}
                            style={{
                              background: subBg,
                              borderBottom: "1px solid #f1f5f9",
                            }}
                          >
                            <td
                              style={{
                                padding: "4px 8px",
                                paddingLeft: "26px",
                                position: "sticky",
                                left: 0,
                                background: subBg,
                                zIndex: 5,
                                borderRight: "1px solid #e2e8f0",
                                fontSize: "var(--pma-text-xs, 11px)",
                                color: "#0047AB",
                                fontStyle: sub.isAdjustment ? "italic" : "normal",
                                fontWeight: sub.isAdjustment ? 400 : 500,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                              title={sub.tooltip || sub.label}
                            >
                              {sub.label}
                              {sub.tooltip && <InlineRowTooltipBadge tooltip={sub.tooltip} />}
                            </td>
                            {showDeliveryPct && <td />}
                            {monthHeaders.map((subMonthLabel, mIdx) => {
                              const subVal = Number(sub.monthlyNums?.[mIdx]) || 0;
                              const isZeroSub = Math.abs(subVal) < 0.005;
                              const subPopItems = Array.isArray(sub.monthlyPopoverItems?.[mIdx])
                                ? sub.monthlyPopoverItems[mIdx]
                                : [];
                              const canClickSub = subPopItems.length > 0;
                              return (
                                <td
                                  key={mIdx}
                                  onClick={
                                    canClickSub
                                      ? (e) => {
                                          const rect = e.currentTarget.getBoundingClientRect();
                                          setActivePopover({
                                            isOpen: true,
                                            targetRect: rect,
                                            title: `${item.name} — ${sub.label}`,
                                            period: subMonthLabel,
                                            total: subVal,
                                            items: subPopItems,
                                            sections: null,
                                            isLoading: false,
                                            noteTarget: null,
                                            _clickParams: null,
                                          });
                                        }
                                      : undefined
                                  }
                                  title={canClickSub ? `${subMonthLabel} — click to view breakdown` : undefined}
                                  onMouseEnter={
                                    canClickSub
                                      ? (e) => {
                                          e.currentTarget.style.filter = "brightness(0.92)";
                                        }
                                      : undefined
                                  }
                                  onMouseLeave={
                                    canClickSub
                                      ? (e) => {
                                          e.currentTarget.style.filter = "none";
                                        }
                                      : undefined
                                  }
                                  style={{
                                    padding: "4px 4px",
                                    textAlign: "right",
                                    fontSize: "var(--pma-text-2xs, 10.5px)",
                                    fontStyle: sub.isAdjustment ? "italic" : "normal",
                                    color: isZeroSub ? "rgba(0, 71, 171, 0.45)" : "#0047AB",
                                    cursor: canClickSub ? "pointer" : "default",
                                    textDecoration: canClickSub ? "underline dashed #94a3b8 1px" : "none",
                                    textUnderlineOffset: "2px",
                                    fontVariantNumeric: "tabular-nums",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {formatGBP(subVal)}
                                </td>
                              );
                            })}
                            {(() => {
                              const subTotPopItems = Array.isArray(sub.totalPopoverItems)
                                ? sub.totalPopoverItems
                                : [];
                              const canClickSubTot = subTotPopItems.length > 0;
                              const activeFyLabel = fyLabels?.[selectedYear] || `FY${selectedYear}`;
                              return (
                                <td
                                  onClick={
                                    canClickSubTot
                                      ? (e) => {
                                          const rect = e.currentTarget.getBoundingClientRect();
                                          setActivePopover({
                                            isOpen: true,
                                            targetRect: rect,
                                            title: `${item.name} — ${sub.label}`,
                                            period: activeFyLabel,
                                            total: sub.total || 0,
                                            items: subTotPopItems,
                                            sections: null,
                                            isLoading: false,
                                            noteTarget: null,
                                            _clickParams: null,
                                          });
                                        }
                                      : undefined
                                  }
                                  title={canClickSubTot ? `${activeFyLabel} — click to view breakdown` : undefined}
                                  onMouseEnter={
                                    canClickSubTot
                                      ? (e) => {
                                          e.currentTarget.style.filter = "brightness(0.92)";
                                        }
                                      : undefined
                                  }
                                  onMouseLeave={
                                    canClickSubTot
                                      ? (e) => {
                                          e.currentTarget.style.filter = "none";
                                        }
                                      : undefined
                                  }
                                  style={{
                                    padding: "4px 8px",
                                    textAlign: "right",
                                    fontSize: "var(--pma-text-2xs, 10.5px)",
                                    fontWeight: 600,
                                    fontStyle: sub.isAdjustment ? "italic" : "normal",
                                    color: "#0047AB",
                                    background: subBg,
                                    cursor: canClickSubTot ? "pointer" : "default",
                                    textDecoration: canClickSubTot ? "underline dashed #94a3b8 1px" : "none",
                                    textUnderlineOffset: "2px",
                                    fontVariantNumeric: "tabular-nums",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {formatGBP(sub.total || 0)}
                                </td>
                              );
                            })()}
                          </tr>
                        );
                      })}
                  </React.Fragment>
                );
                };

                if (isGroupedContractors) {
                  if (visibleContractorGroups.length === 0 && !showMakingUpCosInTable) {
                    return (
                      <tr>
                        <td
                          colSpan={totalColSpan}
                          style={{ padding: "2rem", textAlign: "center", color: "#64748b" }}
                        >
                          {unusedMasterItems.length > 0
                            ? `No active contractors in ${fyLabels[selectedYear] || "this financial year"}.`
                            : "No contractors found."}
                        </td>
                      </tr>
                    );
                  }
                  return visibleContractorGroups.map((grp) => {
                    const isCollapsed = collapsedCategories.has(grp.key);
                    const subtotals = computeCategoryMonthlySubtotals(grp.items, {
                      selectedYear,
                      monthCount: monthHeaders.length,
                      isEditing,
                      editValues,
                      optimisticAllocs,
                      thousandsSeparator,
                      getItemKey: (c, localIdx) => resolveItemKey(c, localIdx),
                      parseMoneyFn: parseMoney,
                    });

                    const catUuid = grp.outgoingItemUuid || "";
                    const canDragThisCat = Boolean(canDragContractors && !grp.isUncategorised && catUuid);
                    const isDraggingThisCat =
                      contractorRowDrag?.kind === "category" && contractorRowDrag.id === catUuid;
                    const isCatReorderDropTarget =
                      contractorRowDrag?.kind === "category" &&
                      !grp.isUncategorised &&
                      catUuid &&
                      contractorRowDrag.id !== catUuid &&
                      contractorRowDrag.overKind === "category" &&
                      contractorRowDrag.overId === catUuid;
                    const isContractorOverCatHeader =
                      contractorRowDrag?.kind === "contractor" &&
                      contractorRowDrag.overKind === "category" &&
                      contractorRowDrag.overId === grp.key;
                    const isContractorOverEmptyCat =
                      contractorRowDrag?.kind === "contractor" &&
                      contractorRowDrag.overKind === "category-empty" &&
                      contractorRowDrag.overId === grp.key;
                    const catDropBoxShadow = isContractorOverCatHeader
                      ? "inset 0 0 0 2px #2563eb"
                      : isCatReorderDropTarget && contractorRowDrag.position === "before"
                        ? "inset 0 2.5px 0 #1d4ed8"
                        : isCatReorderDropTarget && contractorRowDrag.position === "after"
                          ? "inset 0 -2.5px 0 #1d4ed8"
                          : undefined;
                    const isRecentlyMovedCat = Boolean(catUuid && recentlyMovedId === catUuid);
                    const catBg = isContractorOverCatHeader ? "#dbeafe" : isRecentlyMovedCat ? "#dbeafe" : "#eef4ff";

                    return (
                      <React.Fragment key={grp.key}>
                        <tr
                          draggable={canDragThisCat}
                          onDragStart={(e) => {
                            if (!canDragThisCat || dragArmedKeyRef.current !== `cat:${catUuid}`) {
                              e.preventDefault();
                              return;
                            }
                            e.dataTransfer.effectAllowed = "move";
                            e.dataTransfer.setData("text/plain", catUuid);
                            const dragPayload = {
                              kind: "category",
                              id: catUuid,
                              overKind: null,
                              overId: null,
                              position: null,
                            };
                            contractorRowDragRef.current = dragPayload;
                            setContractorRowDrag(dragPayload);
                          }}
                          onDragOver={(e) => {
                            const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                            if (!canDragContractors || !activeDrag) return;
                            if (activeDrag.kind === "category") {
                              if (grp.isUncategorised || !catUuid || activeDrag.id === catUuid) return;
                              e.preventDefault();
                              e.dataTransfer.dropEffect = "move";
                              const rect = e.currentTarget.getBoundingClientRect();
                              const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                              if (
                                activeDrag.overKind !== "category" ||
                                activeDrag.overId !== catUuid ||
                                activeDrag.position !== pos
                              ) {
                                const updatedDrag = { ...activeDrag, overKind: "category", overId: catUuid, position: pos };
                                contractorRowDragRef.current = updatedDrag;
                                setContractorRowDrag(updatedDrag);
                              }
                            } else if (activeDrag.kind === "contractor") {
                              e.preventDefault();
                              e.dataTransfer.dropEffect = "move";
                              if (
                                activeDrag.overKind !== "category" ||
                                activeDrag.overId !== grp.key ||
                                activeDrag.position !== "inside"
                              ) {
                                const updatedDrag = { ...activeDrag, overKind: "category", overId: grp.key, position: "inside" };
                                contractorRowDragRef.current = updatedDrag;
                                setContractorRowDrag(updatedDrag);
                              }
                            }
                          }}
                          onDrop={(e) => {
                            const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                            if (!canDragContractors || !activeDrag) return;
                            if (activeDrag.kind === "category") {
                              if (grp.isUncategorised || !catUuid || activeDrag.id === catUuid) return;
                              e.preventDefault();
                              const draggedId = activeDrag.id;
                              const rect = e.currentTarget.getBoundingClientRect();
                              const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                              contractorRowDragRef.current = null;
                              setContractorRowDrag(null);
                              dragArmedKeyRef.current = null;
                              handleReorderCategoryDrag(draggedId, catUuid, pos);
                            } else if (activeDrag.kind === "contractor") {
                              e.preventDefault();
                              const draggedId = activeDrag.id;
                              contractorRowDragRef.current = null;
                              setContractorRowDrag(null);
                              dragArmedKeyRef.current = null;
                              handleReorderContractorDrag({
                                contractorUuid: draggedId,
                                targetCategoryName: grp.isUncategorised ? "" : grp.name,
                                insertPosition: "start",
                                expandCategoryKey: grp.key,
                              });
                            }
                          }}
                          onDragEnd={() => {
                            contractorRowDragRef.current = null;
                            setContractorRowDrag(null);
                            dragArmedKeyRef.current = null;
                          }}
                          style={{
                            background: catBg,
                            borderTop: "1px solid #dbeafe",
                            borderBottom: "1px solid #dbeafe",
                            opacity: isDraggingThisCat ? 0.45 : 1,
                            boxShadow: catDropBoxShadow,
                            transition: "background-color 0.35s ease",
                          }}
                        >
                          <td
                            style={{
                              padding: "7px 8px",
                              position: "sticky",
                              left: 0,
                              background: catBg,
                              zIndex: 5,
                              borderRight: "1px solid #dbeafe",
                              color: "#1e3a8a",
                              fontWeight: 700,
                              fontSize: "var(--pma-text-xs, 12px)",
                              boxShadow: catDropBoxShadow,
                              transition: "background-color 0.35s ease",
                            }}
                          >
                            <div style={{ display: "flex", alignItems: "center", gap: "6px", justifyContent: "space-between" }}>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: "5px", minWidth: 0, flex: 1 }}>
                                {!isReadOnly && !isEditing && !grp.isUncategorised && catUuid && (
                                  <span
                                    data-testid={`portal-category-grip-${catUuid}`}
                                    data-pma-sum-ignore="true"
                                    onMouseDown={(e) => {
                                      e.stopPropagation();
                                      if (canDragThisCat) {
                                        dragArmedKeyRef.current = `cat:${catUuid}`;
                                      }
                                    }}
                                    title="Drag to reorder category"
                                    style={{
                                      display: "inline-flex",
                                      alignItems: "center",
                                      justifyContent: "center",
                                      padding: "2px 2px",
                                      color: "#64748b",
                                      cursor: "grab",
                                      flexShrink: 0,
                                      borderRadius: "3px",
                                    }}
                                  >
                                    <DragGripIcon size={11} />
                                  </span>
                                )}
                                <button
                                  type="button"
                                  onClick={() => toggleCategoryCollapse(grp.key)}
                                  style={{
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: "6px",
                                    background: "none",
                                    border: "none",
                                    padding: 0,
                                    cursor: "pointer",
                                    color: "#1e3a8a",
                                    fontWeight: 700,
                                    fontSize: "var(--pma-text-sm, 12px)",
                                    textAlign: "left",
                                    minWidth: 0,
                                  }}
                                  title={isCollapsed ? "Expand category" : "Collapse category"}
                                >
                                  <span style={{ fontSize: "var(--pma-text-2xs, 10px)", lineHeight: 1 }}>{isCollapsed ? "▶" : "▼"}</span>
                                  <span className="contractor-cat-title" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{grp.name}</span>
                                  <span
                                    style={{
                                      background: "#dbeafe",
                                      color: "#1e40af",
                                      borderRadius: "999px",
                                      padding: "1px 6px",
                                      fontSize: "var(--pma-text-2xs, 10px)",
                                      fontWeight: 700,
                                      flexShrink: 0,
                                    }}
                                  >
                                    {grp.items.length}
                                  </span>
                                </button>
                              </div>
                              {!isReadOnly && !grp.isUncategorised && (
                                <button
                                  type="button"
                                  className="contractor-cat-inline-add-btn"
                                  onClick={() => {
                                    setAddContractorDefaultCategory(grp.name);
                                    setShowAddContractorModal(true);
                                  }}
                                  style={{
                                    background: "#ffffff",
                                    border: "1px solid #bfdbfe",
                                    color: "#1d4ed8",
                                    borderRadius: "4px",
                                    padding: "1px 6px",
                                    fontSize: "var(--pma-text-2xs, 10.5px)",
                                    fontWeight: 600,
                                    cursor: "pointer",
                                    flexShrink: 0,
                                  }}
                                  title="Add contractor to this category"
                                >
                                  + Add
                                </button>
                              )}
                            </div>
                          </td>
                          {showDeliveryPct && <td style={{ background: catBg }} />}
                          {monthHeaders.map((_, mIdx) => {
                            const subVal = subtotals.monthlyTotals[mIdx] || 0;
                            return (
                              <td
                                key={mIdx}
                                data-sum-key={`out_sub:${grp.key}:${selectedYear}:${mIdx}`}
                                data-sum-value={subVal}
                                data-sum-currency={currencySymbol}
                                data-sum-thousands={thousandsSeparator}
                                data-sum-decimals="0"
                                style={{
                                  padding: "7px 4px",
                                  textAlign: "right",
                                  color: "#1e3a8a",
                                  fontWeight: 700,
                                  fontSize: "var(--pma-text-xs, 11px)",
                                }}
                              >
                                {formatGBP(subVal)}
                              </td>
                            );
                          })}
                          <td
                            data-sum-key={`out_sub_tot:${grp.key}:${selectedYear}`}
                            data-sum-value={subtotals.fyTotal || 0}
                            data-sum-currency={currencySymbol}
                            data-sum-thousands={thousandsSeparator}
                            data-sum-decimals="0"
                            style={{
                              padding: "7px 8px",
                              textAlign: "right",
                              color: "#1e3a8a",
                              fontWeight: 800,
                              fontSize: "var(--pma-text-xs, 11.5px)",
                              background: catBg,
                            }}
                          >
                            {formatGBP(subtotals.fyTotal || 0)}
                          </td>
                        </tr>
                        {!isCollapsed && grp.items.length === 0 && (
                          <tr
                            onDragOver={(e) => {
                              const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                              if (!canDragContractors || activeDrag?.kind !== "contractor") return;
                              e.preventDefault();
                              e.dataTransfer.dropEffect = "move";
                              if (
                                activeDrag.overKind !== "category-empty" ||
                                activeDrag.overId !== grp.key
                              ) {
                                const updatedDrag = { ...activeDrag, overKind: "category-empty", overId: grp.key, position: "inside" };
                                contractorRowDragRef.current = updatedDrag;
                                setContractorRowDrag(updatedDrag);
                              }
                            }}
                            onDrop={(e) => {
                              const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                              if (!canDragContractors || activeDrag?.kind !== "contractor") return;
                              e.preventDefault();
                              const draggedId = activeDrag.id;
                              contractorRowDragRef.current = null;
                              setContractorRowDrag(null);
                              dragArmedKeyRef.current = null;
                              handleReorderContractorDrag({
                                contractorUuid: draggedId,
                                targetCategoryName: grp.isUncategorised ? "" : grp.name,
                                insertPosition: "start",
                                expandCategoryKey: grp.key,
                              });
                            }}
                            style={{
                              background: isContractorOverEmptyCat ? "#eff6ff" : "#fafcff",
                              borderBottom: "1px solid #f1f5f9",
                              boxShadow: isContractorOverEmptyCat ? "inset 0 0 0 2px #2563eb" : undefined,
                            }}
                          >
                            <td
                              colSpan={totalColSpan}
                              style={{
                                padding: "8px 24px",
                                color: isContractorOverEmptyCat ? "#1d4ed8" : "#64748b",
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                fontStyle: "italic",
                              }}
                            >
                              No contractors in this category yet.
                            </td>
                          </tr>
                        )}
                        {!isCollapsed &&
                          grp.items.map((item) => {
                            const globalIdx = tableItems.indexOf(item);
                            return renderSingleItemRow(item, globalIdx >= 0 ? globalIdx : 0);
                          })}
                      </React.Fragment>
                    );
                  });
                }

                if (tableItems.length === 0 && !showMakingUpCosInTable && editSystemSummaryRows.length === 0) {
                  return (
                    <tr>
                      <td
                        colSpan={totalColSpan}
                        style={{ padding: "2.5rem", textAlign: "center", color: "#64748b" }}
                      >
                        No {topLeftLabel ? topLeftLabel.toLowerCase() : pageTitle.toLowerCase()} items found.
                      </td>
                    </tr>
                  );
                }

                if (tableItems.length === 0) return null;

                return tableItems.map((item, idx) => renderSingleItemRow(item, idx));
              })()}

              {/* Making up CoS Row (non-editable, above Total) */}
              {showMakingUpCosInTable && (
                <>
                  <tr
                    data-testid="portal-making-up-cos-row"
                    style={{
                      background: "#f8fafc",
                      borderTop: "1.5px solid #cbd5e1",
                      borderBottom: "1px solid #e2e8f0",
                    }}
                  >
                    <td
                      style={{
                        padding: "7px 8px",
                        position: "sticky",
                        left: 0,
                        background: "#f8fafc",
                        zIndex: 5,
                        borderRight: "1px solid #e2e8f0",
                      }}
                    >
                      <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                        <span
                          style={{
                            fontWeight: 700,
                            color: "#1e293b",
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            lineHeight: 1.25,
                          }}
                        >
                          Making up CoS
                        </span>
                        <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                          <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", fontWeight: 500 }}>
                            Target:
                          </span>
                          {canManageMakingUpCos ? (
                            <MakingUpCosInlineTargetEditor
                              clientId={clientId}
                              clientName={clientName}
                              targetPctLabel={makingUpCosRow.targetPctLabel}
                              isReadOnly={isReadOnly}
                              isSysAdmin={isSysAdmin}
                              onUpdated={() => onRefresh?.()}
                            />
                          ) : (
                            <span
                              data-testid="making-up-cos-target-pct"
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                background: "#eff6ff",
                                border: "1px solid #bfdbfe",
                                borderRadius: "4px",
                                padding: "0px 5px",
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                fontWeight: 700,
                                color: "#1d4ed8",
                                lineHeight: 1.4,
                              }}
                            >
                              {makingUpCosRow.targetPctLabel}
                            </span>
                          )}
                        </div>
                      </div>
                    </td>

                    {showDeliveryPct && <td></td>}

                    {monthHeaders.map((_, mIdx) => {
                      const amt = makingUpCosRow.monthlyAmounts[mIdx] || 0;
                      const isHardZero = Boolean(makingUpCosRow.hardZeroMonths[mIdx]);
                      const isZeroAmt = Math.abs(amt) < 0.005;

                      return (
                        <td
                          key={mIdx}
                          data-sum-key={`out_making_up_cos:${selectedYear}:${mIdx}`}
                          data-sum-value={amt}
                          data-sum-currency={currencySymbol}
                          data-sum-thousands={thousandsSeparator}
                          data-sum-decimals="0"
                          title={isHardZero ? "Set to zero for this month" : undefined}
                          style={{
                            padding: "7px 4px",
                            textAlign: "right",
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: isZeroAmt ? 500 : 600,
                            color: isHardZero || isZeroAmt ? "#94a3b8" : "#334155",
                            fontVariantNumeric: "tabular-nums",
                            cursor: "default",
                          }}
                        >
                          {formatGBP(amt)}
                        </td>
                      );
                    })}

                    <td
                      data-sum-key={`out_making_up_cos_tot:${selectedYear}`}
                      data-sum-value={makingUpCosRow.fyTotal}
                      data-sum-currency={currencySymbol}
                      data-sum-thousands={thousandsSeparator}
                      data-sum-decimals="0"
                      style={{
                        padding: "7px 8px",
                        textAlign: "right",
                        fontWeight: 700,
                        fontSize: "var(--pma-text-xs, 11px)",
                        color: Math.abs(makingUpCosRow.fyTotal) < 0.005 ? "#94a3b8" : "#1e293b",
                        background: "#f8fafc",
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      {formatGBP(makingUpCosRow.fyTotal)}
                    </td>
                  </tr>
                  {canManageMakingUpCos && makingUpCosRow.targetPct > 0 && (
                    <MakingUpCosZeroMonthsTableRow
                      clientId={clientId}
                      clientName={clientName}
                      showDeliveryPct={showDeliveryPct}
                      months={monthHeaders.map((mLbl, mIdx) => ({
                        label: mLbl,
                        periodYm: outgoingsData?.monthYms?.[selectedYear]?.[mIdx] || resolveContractorPeriodYm(mLbl),
                        isZeroed: Boolean(makingUpCosRow?.hardZeroMonths?.[mIdx]),
                        isReconciled: Boolean(outgoingsData?.reconciledMonths?.[selectedYear]?.[mIdx]),
                      }))}
                      isReadOnly={isReadOnly}
                      isSysAdmin={isSysAdmin}
                      onUpdated={() => onRefresh?.()}
                    />
                  )}
                </>
              )}

              {/* Read-only commission system summary rows in Edit mode (invariant Total) */}
              {editSystemSummaryRows.map((sr) => (
                <tr
                  key={sr.id}
                  data-testid={`expense-edit-sys-row-${sr.id}`}
                  style={{
                    background: "#f8fafc",
                    borderTop: "1px solid #cbd5e1",
                    borderBottom: "1px solid #e2e8f0",
                  }}
                >
                  <td
                    style={{
                      padding: "6px 8px",
                      position: "sticky",
                      left: 0,
                      background: "#f8fafc",
                      zIndex: 5,
                      borderRight: "1px solid #e2e8f0",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                      <span
                        title={sr.tooltip || undefined}
                        style={{
                          fontWeight: 600,
                          color: "#334155",
                          fontSize: "var(--pma-text-xs, 11.5px)",
                          fontStyle: sr.isAdjustment ? "italic" : "normal",
                        }}
                      >
                        {sr.label}
                      </span>
                      {sr.tooltip && <InlineRowTooltipBadge tooltip={sr.tooltip} />}
                      <span
                        style={{
                          fontSize: "var(--pma-text-2xs, 9.5px)",
                          fontWeight: 600,
                          color: "#3730a3",
                          background: "#eef2ff",
                          border: "1px solid #c7d2fe",
                          borderRadius: "999px",
                          padding: "0px 6px",
                        }}
                      >
                        From commissions
                      </span>
                    </div>
                  </td>
                  {showDeliveryPct && <td />}
                  {monthHeaders.map((_, mIdx) => {
                    const amt = Number(sr.monthlyNums?.[mIdx]) || 0;
                    const isZeroAmt = Math.abs(amt) < 0.005;
                    return (
                      <td
                        key={mIdx}
                        data-sum-key={`out_edit_sys:${sr.id}:${selectedYear}:${mIdx}`}
                        data-sum-value={amt}
                        data-sum-currency={currencySymbol}
                        data-sum-thousands={thousandsSeparator}
                        data-sum-decimals="0"
                        style={{
                          padding: "6px 4px",
                          textAlign: "right",
                          fontSize: "var(--pma-text-xs, 11px)",
                          fontWeight: isZeroAmt ? 400 : 600,
                          fontStyle: sr.isAdjustment ? "italic" : "normal",
                          color: isZeroAmt ? "#94a3b8" : "#334155",
                          fontVariantNumeric: "tabular-nums",
                        }}
                      >
                        {formatGBP(amt)}
                      </td>
                    );
                  })}
                  <td
                    data-sum-key={`out_edit_sys_tot:${sr.id}:${selectedYear}`}
                    data-sum-value={sr.total || 0}
                    data-sum-currency={currencySymbol}
                    data-sum-thousands={thousandsSeparator}
                    data-sum-decimals="0"
                    style={{
                      padding: "6px 8px",
                      textAlign: "right",
                      fontWeight: 700,
                      fontSize: "var(--pma-text-xs, 11px)",
                      fontStyle: sr.isAdjustment ? "italic" : "normal",
                      color: Math.abs(sr.total || 0) < 0.005 ? "#94a3b8" : "#1e293b",
                      background: "#f8fafc",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {formatGBP(sr.total || 0)}
                  </td>
                </tr>
              ))}

              {/* Total Row */}
              {showTotalRow && (tableItems.length > 0 || showMakingUpCosInTable || editSystemSummaryRows.length > 0) && (
                <tr
                  style={{
                    background: "#f8fafc",
                    borderTop: "2px solid #cbd5e1",
                    fontWeight: 700,
                  }}
                >
                  <td
                    style={{
                      padding: "8px 8px",
                      position: "sticky",
                      left: 0,
                      background: "#f8fafc",
                      zIndex: 5,
                      borderRight: "1px solid #e2e8f0",
                      color: "#0047AB",
                      fontWeight: 800,
                      fontSize: "var(--pma-text-xs, 11.5px)",
                    }}
                  >
                    Total
                  </td>

                  {showDeliveryPct && <td></td>}

                  {monthHeaders.map((mLabel, mIdx) => {
                    const colTotal =
                      tableItems.reduce((sum, item, idx) => {
                        const itemKey = getOutgoingItemKey(item, idx);
                        const optAllocs = optimisticAllocs[selectedYear]?.[itemKey];
                        const origAllocs = optAllocs || item.allocations?.[selectedYear] || item.monthlyAllocations || [];
                        const val = isEditing ? (editValues[itemKey]?.[mIdx] ?? origAllocs[mIdx]) : origAllocs[mIdx];
                        return sum + parseMoney(val, thousandsSeparator);
                      }, 0) +
                      (showMakingUpCosInTable ? (makingUpCosRow.monthlyAmounts[mIdx] || 0) : 0) +
                      editSystemSummaryRows.reduce((s, sr) => s + (Number(sr.monthlyNums?.[mIdx]) || 0), 0);

                    const isSectionTotalClickable = Boolean(
                      category === "expenses" &&
                      !isEditing &&
                      tableItems.length > 0 &&
                      (outgoingsData?.reconciledMonths?.[selectedYear]?.[mIdx] ||
                        tableItems.some((it) => it._isPhasedCommissionRow || it._isEmployeeCommDisplayRow))
                    );

                    return (
                      <td
                        key={mIdx}
                        data-sum-key={`out_coltot:${category}:${topLeftLabel || "main"}:${selectedYear}:${mIdx}`}
                        data-sum-value={colTotal}
                        data-sum-currency={currencySymbol}
                        data-sum-thousands={thousandsSeparator}
                        data-sum-decimals="0"
                        onClick={(e) => {
                          if (!isSectionTotalClickable) return;
                          const rect = e.currentTarget.getBoundingClientRect();
                          const combinedItems = [];
                          tableItems.forEach((it, idx) => {
                            const itemKey = getOutgoingItemKey(it, idx);
                            const optAllocs = optimisticAllocs[selectedYear]?.[itemKey];
                            const origAllocs = optAllocs || it.allocations?.[selectedYear] || it.monthlyAllocations || [];
                            const cVal = origAllocs[mIdx] ?? `${currencySymbol}0`;
                            const dd = buildExpenseCategoryDeepDiveData({
                              categoryName: it.name,
                              periodLabel: mLabel,
                              monthIndex: mIdx,
                              yearIndex: selectedYear,
                              cellValue: cVal,
                              outgoingsData,
                              commissionBreakdown: buildExpenseCellCommissionBreakdown(it, mIdx),
                            });
                            (dd?.items || []).forEach((tx) => {
                              combinedItems.push({
                                ...tx,
                                category: it.name,
                                supplier: tx.supplier ? `${it.name} · ${tx.supplier}` : it.name,
                              });
                            });
                          });
                          setActivePopover({
                            isOpen: true,
                            targetRect: rect,
                            title: `${topLeftLabel || "Expenses"} total`,
                            period: mLabel,
                            total: colTotal,
                            items: combinedItems,
                            sections: null,
                            isLoading: Boolean(isLoading),
                            noteTarget: null,
                          });
                        }}
                        title={isSectionTotalClickable ? `${mLabel} — click to view all ${String(topLeftLabel || "section").toLowerCase()} transactions` : undefined}
                        style={{
                          padding: "8px 4px",
                          textAlign: "right",
                          color: "#0047AB",
                          fontWeight: 700,
                          fontSize: "var(--pma-text-xs, 11px)",
                          cursor: isSectionTotalClickable ? "pointer" : "default",
                          textDecoration: isSectionTotalClickable ? "underline dashed #94a3b8 1px" : "none",
                          textUnderlineOffset: "2px",
                        }}
                      >
                        {formatGBP(colTotal)}
                      </td>
                    );
                  })}

                  <td
                    data-sum-key={`out_grandtot:${category}:${topLeftLabel || "main"}:${selectedYear}`}
                    data-sum-value={grandTotal}
                    data-sum-currency={currencySymbol}
                    data-sum-thousands={thousandsSeparator}
                    data-sum-decimals="0"
                    style={{
                      padding: "8px 8px",
                      textAlign: "right",
                      color: "#0047AB",
                      fontWeight: 800,
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      background: "#f8fafc",
                    }}
                  >
                    {formatGBP(grandTotal)}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
}
