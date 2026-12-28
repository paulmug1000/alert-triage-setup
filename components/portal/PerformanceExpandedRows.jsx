import React, { useState } from "react";
import { createPortal } from "react-dom";
import Spinner from "../Spinner";
import { formatMoney as universalFormatMoney } from "../../services/deepDiveHelper";
import { hasNodeCellPopoverBreakdown } from "../../services/performanceExpansionHelper";
import { CompareSelectionBadge, getCompareCellOverlayStyle } from "./PulseCompareTrigger";
import { usePortalJobModal } from "../../contexts/PortalJobModalContext";

/**
 * Compact inline info icon that shows a portal-rendered dark-slate tooltip on hover/focus.
 * Uses fixed positioning via createPortal so overflow-hidden sticky table cells never clip it.
 */
export function InlineRowTooltipBadge({ tooltip }) {
  const [rect, setRect] = useState(null);
  if (!tooltip) return null;

  const show = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    setRect(r);
  };
  const hide = () => setRect(null);

  const leftPos =
    rect && typeof window !== "undefined"
      ? Math.max(12, Math.min(rect.left + rect.width / 2 - 120, window.innerWidth - 260))
      : 12;
  const placeAbove = rect ? rect.top > 72 : true;
  const topPos = rect ? (placeAbove ? rect.top - 8 : rect.bottom + 8) : 0;

  return (
    <span
      role="img"
      tabIndex={0}
      aria-label={tooltip}
      data-tooltip={tooltip}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
      onClick={(e) => e.stopPropagation()}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        marginLeft: "5px",
        verticalAlign: "middle",
        color: "rgba(0, 71, 171, 0.58)",
        cursor: "help",
        lineHeight: 1,
        flexShrink: 0,
      }}
    >
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="10" />
        <line x1="12" y1="16" x2="12" y2="12" />
        <line x1="12" y1="8" x2="12.01" y2="8" />
      </svg>
      {rect && typeof document !== "undefined"
        ? createPortal(
            <div
              role="tooltip"
              style={{
                position: "fixed",
                left: `${leftPos}px`,
                top: `${topPos}px`,
                transform: placeAbove ? "translateY(-100%)" : "translateY(0)",
                maxWidth: "248px",
                background: "#0f172a",
                color: "#ffffff",
                padding: "6px 10px",
                borderRadius: "6px",
                fontSize: "var(--pma-text-xs, 11.5px)",
                fontStyle: "normal",
                fontWeight: 500,
                lineHeight: 1.35,
                boxShadow: "0 4px 14px rgba(15, 23, 42, 0.25)",
                zIndex: 10050,
                pointerEvents: "none",
                whiteSpace: "normal",
                fontFamily: "var(--font-pulse-sans)",
              }}
            >
              {tooltip}
            </div>,
            document.body
          )
        : null}
    </span>
  );
}

const expandedJobLinkBtnStyle = {
  display: "inline",
  background: "none",
  border: "none",
  padding: 0,
  margin: 0,
  font: "inherit",
  color: "inherit",
  textAlign: "left",
  cursor: "pointer",
  textDecoration: "underline",
  textDecorationColor: "rgba(0, 71, 171, 0.35)",
  textUnderlineOffset: "2px",
};

/**
 * Subtle inline expansion triangle rendered inside the existing left gutter
 * of the sticky label cell so collapsed tables look 100% unchanged.
 */
export function SubtleExpansionArrow({
  isExpanded = false,
  onToggle,
  isMajor = false,
  leftPx = null,
  label = "section",
}) {
  const resolvedLeft = leftPx !== null && leftPx !== undefined ? leftPx : isMajor ? "2px" : "4px";
  return (
    <button
      type="button"
      className={`pulse-exp-arrow-btn${isExpanded ? " is-open" : ""}${isMajor ? " is-major" : ""}`}
      aria-expanded={Boolean(isExpanded)}
      aria-label={`${isExpanded ? "Collapse" : "Expand"} ${label}`}
      title={`${isExpanded ? "Collapse" : "Expand"} ${label}`}
      onClick={(e) => {
        e.stopPropagation();
        onToggle?.();
      }}
      style={{
        position: "absolute",
        top: 0,
        bottom: 0,
        left: 0,
        width: isMajor ? "13px" : "16px",
        padding: 0,
        paddingLeft: resolvedLeft,
        display: "flex",
        alignItems: "center",
        justifyContent: "flex-start",
        background: "transparent",
        border: "none",
        cursor: "pointer",
        color: "inherit",
        opacity: isExpanded ? 0.88 : isMajor ? 0.55 : 0.34,
        transition: "opacity 0.15s ease",
      }}
    >
      <svg
        width="6.5"
        height="6.5"
        viewBox="0 0 10 10"
        style={{
          display: "block",
          flexShrink: 0,
          transition: "transform 0.15s ease",
          transform: isExpanded ? "rotate(90deg)" : "rotate(0deg)",
          transformOrigin: "center center",
        }}
      >
        <polygon points="2,1.2 8.8,5 2,8.8" fill="currentColor" />
      </svg>
      <style jsx>{`
        .pulse-exp-arrow-btn:hover {
          opacity: 0.95 !important;
        }
      `}</style>
    </button>
  );
}

function collectVisibleNodes(nodes = [], openMap = {}) {
  const flat = [];
  for (const node of nodes) {
    flat.push(node);
    if (node.children?.length && openMap[node.key]) {
      flat.push(...collectVisibleNodes(node.children, openMap));
    }
  }
  return flat;
}

/**
 * Renders Level 1 / 2 / 3 expanded sub-rows aligned with the parent table's columns.
 */
export function PerformanceExpandedRows({
  nodes = [],
  openMap = {},
  onToggleNode,
  monthStatuses = [],
  colCount = 12,
  colSpans = null,
  hasTotalCol = true,
  isAllActual = false,
  currencySymbol = "£",
  thousandsSeparator = ",",
  isLoading = false,
  onCellPopoverClick = null,
  compareApi = null,
  buildSubCompareSnapshot = null,
  firstColClassName = "",
  firstColBaseStyle = {},
  baseIndentPx = 22,
  cellPadding = "3.5px 4px",
  totalCellPadding = "3.5px 10px",
  underlineColor = "#94a3b8",
  totalUnderlineColor = "#0047AB",
  alignSummaryCenter = false,
  emptyMessage = "No breakdown items in this period.",
  disableJobLinks = false,
}) {
  const { openJobModal } = usePortalJobModal();
  if (isLoading) {
    return (
      <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", height: "24px" }}>
        <td
          className={firstColClassName || undefined}
          style={{
            padding: "4px 10px",
            paddingLeft: `${baseIndentPx}px`,
            position: "sticky",
            left: 0,
            background: "#f8fafc",
            zIndex: 2,
            fontSize: "var(--pma-text-xs, 11px)",
            color: "#0047AB",
            opacity: 0.78,
            fontStyle: "italic",
            boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
            ...firstColBaseStyle,
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
            <Spinner size={11} color="#0047AB" />
            <span>Loading breakdown...</span>
          </span>
        </td>
        {Array.from({ length: colCount }).map((_, mIdx) => {
          const st = String(monthStatuses[mIdx] || "").trim().toLowerCase();
          const isAct = isAllActual || st === "actual";
          const span = Array.isArray(colSpans) ? colSpans[mIdx] || 1 : 1;
          return (
            <td
              key={mIdx}
              colSpan={span > 1 ? span : undefined}
              style={{
                padding: 0,
                background: isAct ? "#f4f7fa" : "#ffffff",
                borderLeft: span > 1 ? "1px solid #e2e8f0" : "none",
              }}
            />
          );
        })}
        {hasTotalCol && (
          <td
            style={{
              padding: 0,
              background: "rgba(0, 71, 171, 0.04)",
              borderLeft: "1px solid #cbd5e1",
            }}
          />
        )}
      </tr>
    );
  }

  const visibleNodes = collectVisibleNodes(nodes, openMap);

  if (visibleNodes.length === 0) {
    return (
      <tr style={{ background: "#fafcff", borderBottom: "1px solid #e2e8f0", height: "24px" }}>
        <td
          className={firstColClassName || undefined}
          style={{
            padding: "4px 10px",
            paddingLeft: `${baseIndentPx}px`,
            position: "sticky",
            left: 0,
            background: "#fafcff",
            zIndex: 2,
            fontSize: "var(--pma-text-xs, 11px)",
            color: "#0047AB",
            opacity: 0.7,
            fontStyle: "italic",
            boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
            ...firstColBaseStyle,
          }}
        >
          {emptyMessage}
        </td>
        {Array.from({ length: colCount }).map((_, mIdx) => {
          const st = String(monthStatuses[mIdx] || "").trim().toLowerCase();
          const isAct = isAllActual || st === "actual";
          const span = Array.isArray(colSpans) ? colSpans[mIdx] || 1 : 1;
          return (
            <td
              key={mIdx}
              colSpan={span > 1 ? span : undefined}
              style={{
                padding: 0,
                background: isAct ? "#f4f7fa" : "#ffffff",
                borderLeft: span > 1 ? "1px solid #e2e8f0" : "none",
              }}
            />
          );
        })}
        {hasTotalCol && (
          <td
            style={{
              padding: 0,
              background: "rgba(0, 71, 171, 0.04)",
              borderLeft: "1px solid #cbd5e1",
            }}
          />
        )}
      </tr>
    );
  }

  return (
    <>
      {visibleNodes.map((node) => {
        const depth = node.depth || 1;
        const hasChildren = Boolean(node.hasChildren || (Array.isArray(node.children) && node.children.length > 0));
        const isOpen = Boolean(openMap[node.key]);
        const isAdj = Boolean(node.isAdjustment);
        const isDimGroup = Boolean(node.isDimensionGroup);
        const isDimEmpty = Boolean(node.isDimensionEmpty);
        const hideCellNumbers = isDimGroup || isDimEmpty;
        const indentPx = baseIndentPx + (depth - 1) * 12;
        const rowBg = depth === 1 ? "#f8fafc" : depth === 2 ? "#fafcff" : "#ffffff";
        const labelColor = "#0047AB";
        const fontSize = depth === 1 ? "11px" : depth === 2 ? "10.5px" : "10px";
        const fontWeight = (depth === 1 && !isAdj) || (depth === 2 && hasChildren && !isAdj) ? 500 : 400;
        const arrowLeftPx = `${Math.max(4, indentPx - 12)}px`;
        const fullTitle = node.subLabel ? `${node.label} (${node.subLabel})` : node.label;
        const canLinkJob = Boolean(
          !disableJobLinks &&
            !hasChildren &&
            !isAdj &&
            !isDimGroup &&
            !isDimEmpty &&
            node.jobTarget &&
            typeof openJobModal === "function"
        );

        return (
          <tr
            key={node.key}
            style={{
              height: depth >= 3 ? "21px" : "23px",
              background: rowBg,
              borderBottom: "1px solid #f1f5f9",
            }}
          >
            <td
              className={firstColClassName || undefined}
              onClick={hasChildren ? () => onToggleNode?.(node.key) : undefined}
              title={node.tooltip || fullTitle}
              style={{
                padding: depth >= 3 ? "2.5px 8px" : "3.5px 8px",
                paddingLeft: `${indentPx}px`,
                position: "sticky",
                left: 0,
                background: rowBg,
                zIndex: 2,
                color: labelColor,
                opacity: isDimEmpty ? 0.72 : 1,
                fontSize,
                fontWeight,
                fontStyle: isAdj ? "italic" : "normal",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                cursor: hasChildren ? "pointer" : "default",
                boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
                ...firstColBaseStyle,
              }}
            >
              {hasChildren && (
                <SubtleExpansionArrow
                  isExpanded={isOpen}
                  onToggle={() => onToggleNode?.(node.key)}
                  leftPx={arrowLeftPx}
                  label={node.label}
                />
              )}
              {canLinkJob ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    openJobModal(node.jobTarget);
                  }}
                  title="Open job details"
                  style={expandedJobLinkBtnStyle}
                >
                  {node.label}
                </button>
              ) : (
                <span>{node.label}</span>
              )}
              {node.tooltip && <InlineRowTooltipBadge tooltip={node.tooltip} />}
              {node.subLabel && (
                <span
                  style={{
                    marginLeft: "5px",
                    fontSize: "var(--pma-text-2xs, 9.5px)",
                    color: "rgba(0, 71, 171, 0.68)",
                    fontWeight: 400,
                  }}
                >
                  {node.subLabel}
                </span>
              )}
            </td>

            {Array.from({ length: colCount }).map((_, mIdx) => {
              const rawVal = Number(node.monthlyValues?.[mIdx]) || 0;
              const st = String(monthStatuses[mIdx] || "").trim().toLowerCase();
              const isAct = isAllActual || st === "actual";
              const colBg = isAct ? "#f4f7fa" : depth === 1 ? "#fcfdff" : "#ffffff";
              const span = Array.isArray(colSpans) ? colSpans[mIdx] || 1 : 1;
              const isNonZero = Math.abs(rawVal) >= 0.005;
              const displayVal = hideCellNumbers
                ? ""
                : !isNonZero && node.isTransaction
                  ? ""
                  : universalFormatMoney(rawVal, 0, currencySymbol, thousandsSeparator);
              const exactTitle =
                !hideCellNumbers && isNonZero
                  ? universalFormatMoney(rawVal, 2, currencySymbol, thousandsSeparator)
                  : undefined;
              const canClick = Boolean(
                !hideCellNumbers && onCellPopoverClick && hasNodeCellPopoverBreakdown(node, mIdx)
              );
              const subSnapshot =
                !hideCellNumbers && compareApi && buildSubCompareSnapshot
                  ? buildSubCompareSnapshot(node, mIdx, rawVal)
                  : null;
              const selOrder = subSnapshot ? compareApi.getSelectionOrder(subSnapshot.id) : 0;
              const isSelected = selOrder > 0;
              const isCompareActive = Boolean(compareApi?.isCompareMode && subSnapshot);
              const canInteract = canClick || isCompareActive;
              const compareStyle = getCompareCellOverlayStyle({
                isSelected,
                isMajor: false,
                isCompareMode: Boolean(compareApi?.isCompareMode),
                isSelectable: Boolean(subSnapshot),
              });

              return (
                <td
                  key={mIdx}
                  colSpan={span > 1 ? span : undefined}
                  title={exactTitle}
                  onMouseDown={(e) => {
                    if (subSnapshot) compareApi?.handleCompareMouseDown?.(e, subSnapshot);
                  }}
                  onClick={(e) => {
                    if (subSnapshot && compareApi?.shouldInterceptCellClick(e)) {
                      e.stopPropagation();
                      compareApi.toggleFigure(subSnapshot);
                      return;
                    }
                    if (canClick) onCellPopoverClick(e, node, mIdx, rawVal);
                  }}
                  onMouseEnter={(e) => {
                    if (subSnapshot) compareApi?.handleCompareMouseEnter?.(e, subSnapshot);
                    if (canInteract) e.currentTarget.style.filter = "brightness(0.92)";
                  }}
                  onMouseLeave={(e) => {
                    if (canInteract) e.currentTarget.style.filter = "none";
                  }}
                  style={{
                    padding: cellPadding,
                    textAlign: alignSummaryCenter && span > 1 ? "center" : "right",
                    background: colBg,
                    color: !isNonZero ? "rgba(0, 71, 171, 0.55)" : "#0047AB",
                    fontSize,
                    fontWeight: (depth === 1 || (depth === 2 && hasChildren)) && isNonZero && !isAdj ? 500 : 400,
                    fontStyle: isAdj ? "italic" : "normal",
                    borderLeft: span > 1 ? "1px solid #e2e8f0" : "none",
                    whiteSpace: "nowrap",
                    fontVariantNumeric: "tabular-nums",
                    cursor: canInteract ? "pointer" : "default",
                    textDecoration: canClick ? `underline dashed ${underlineColor} 1px` : "none",
                    textUnderlineOffset: "2px",
                    transition: "background-color 0.15s ease",
                    ...compareStyle,
                  }}
                >
                  <CompareSelectionBadge order={selOrder} isMajor={false} />
                  {displayVal}
                </td>
              );
            })}

            {hasTotalCol && (() => {
              const canClickTotal = Boolean(
                !hideCellNumbers &&
                  onCellPopoverClick &&
                  hasNodeCellPopoverBreakdown(node, -1)
              );
              const totalSubSnapshot =
                !hideCellNumbers && compareApi && buildSubCompareSnapshot
                  ? buildSubCompareSnapshot(node, -1, node.totalValue)
                  : null;
              const totalSelOrder = totalSubSnapshot ? compareApi.getSelectionOrder(totalSubSnapshot.id) : 0;
              const totalIsSelected = totalSelOrder > 0;
              const canInteractTotal = canClickTotal || Boolean(compareApi?.isCompareMode && totalSubSnapshot);
              const totalCompareStyle = getCompareCellOverlayStyle({
                isSelected: totalIsSelected,
                isMajor: false,
                isCompareMode: Boolean(compareApi?.isCompareMode),
                isSelectable: Boolean(totalSubSnapshot),
              });
              return (
                <td
                  title={
                    !hideCellNumbers && Math.abs(Number(node.totalValue) || 0) >= 0.005
                      ? universalFormatMoney(node.totalValue, 2, currencySymbol, thousandsSeparator)
                      : undefined
                  }
                  onMouseDown={(e) => {
                    if (totalSubSnapshot) compareApi?.handleCompareMouseDown?.(e, totalSubSnapshot);
                  }}
                  onClick={(e) => {
                    if (totalSubSnapshot && compareApi?.shouldInterceptCellClick(e)) {
                      e.stopPropagation();
                      compareApi.toggleFigure(totalSubSnapshot);
                      return;
                    }
                    if (canClickTotal) onCellPopoverClick(e, node, -1, node.totalValue);
                  }}
                  onMouseEnter={(e) => {
                    if (totalSubSnapshot) compareApi?.handleCompareMouseEnter?.(e, totalSubSnapshot);
                    if (canInteractTotal) e.currentTarget.style.filter = "brightness(0.92)";
                  }}
                  onMouseLeave={(e) => {
                    if (canInteractTotal) e.currentTarget.style.filter = "none";
                  }}
                  style={{
                    padding: totalCellPadding,
                    textAlign: "right",
                    background: "rgba(0, 71, 171, 0.04)",
                    borderLeft: "1px solid #cbd5e1",
                    color: "#0047AB",
                    fontSize,
                    fontWeight: (depth === 1 || (depth === 2 && hasChildren)) && !isAdj ? 600 : 500,
                    fontStyle: isAdj ? "italic" : "normal",
                    whiteSpace: "nowrap",
                    fontVariantNumeric: "tabular-nums",
                    cursor: canInteractTotal ? "pointer" : "default",
                    textDecoration: canClickTotal ? `underline dashed ${totalUnderlineColor} 1px` : "none",
                    textUnderlineOffset: "2px",
                    transition: "background-color 0.15s ease",
                    ...totalCompareStyle,
                  }}
                >
                  <CompareSelectionBadge order={totalSelOrder} isMajor={false} />
                  {hideCellNumbers ? "" : universalFormatMoney(node.totalValue, 0, currencySymbol, thousandsSeparator)}
                </td>
              );
            })()}
          </tr>
        );
      })}
    </>
  );
}

/**
 * Renders expanded sub-rows inside BudgetVarianceView across `month`, `ytd`, and `fy` modes.
 */
export function VarianceExpandedRows({
  nodes = [],
  openMap = {},
  onToggleNode,
  viewMode = "ytd",
  limit = 12,
  getMonthIsAct,
  colPercents = /** @type {any} */ ({}),
  currencySymbol = "£",
  thousandsSeparator = ",",
  getVarCells,
  isLoading = false,
  disableJobLinks = false,
  showMonthVariances = false,
  monthVarMode = "amount",
  months = [],
  getMonthStatusText = null,
}) {
  const { openJobModal } = usePortalJobModal();
  const fmt = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);
  const effectiveMonthVars = Boolean(showMonthVariances && viewMode !== "month");
  const isMultiCol = Boolean(effectiveMonthVars && monthVarMode === "columns");
  const isStacked = Boolean(effectiveMonthVars && monthVarMode !== "columns");

  if (isLoading) {
    return (
      <tr style={{ background: "#f8fafc", borderBottom: "1px solid #f1f5f9", height: "23px" }}>
        <td
          style={{
            padding: "3.5px 10px",
            paddingLeft: "24px",
            position: "sticky",
            left: 0,
            background: "#f8fafc",
            zIndex: 2,
            fontSize: "var(--pma-text-2xs, 10.5px)",
            color: "#0047AB",
            opacity: 0.78,
            fontStyle: "italic",
            boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
            <Spinner size={11} color="#0047AB" />
            <span>Loading breakdown...</span>
          </span>
        </td>
        {viewMode === "month" ? (
          <>
            <td style={{ padding: 0, background: "#f4f7fa" }} />
            <td style={{ width: colPercents.gap1, background: "#ffffff", padding: 0 }} />
            <td style={{ padding: 0, background: "#ffffff" }} />
            <td style={{ width: colPercents.gap2, background: "#ffffff", padding: 0 }} />
            <td style={{ padding: 0, background: "#ffffff" }} />
            <td style={{ padding: 0, background: "#ffffff" }} />
          </>
        ) : isMultiCol ? (
          <>
            {Array.from({ length: limit }).map((_, m) => (
              <React.Fragment key={m}>
                <td style={{ padding: 0, background: getMonthIsAct?.(m) ? "#f4f7fa" : "#ffffff", borderLeft: "1.5px solid #e2e8f0" }} />
                <td style={{ padding: 0, background: "#ffffff" }} />
                <td style={{ padding: 0, background: "#ffffff" }} />
                <td style={{ padding: 0, background: "#ffffff" }} />
              </React.Fragment>
            ))}
            <td style={{ width: colPercents.gap, background: "#ffffff", padding: 0 }} />
            <td style={{ padding: 0, background: "#f4f7fa" }} />
            <td style={{ width: colPercents.gap, background: "#ffffff", padding: 0 }} />
            <td style={{ padding: 0, background: "#ffffff" }} />
            <td style={{ width: colPercents.gap, background: "#ffffff", padding: 0 }} />
            <td style={{ padding: 0, background: "#ffffff" }} />
            <td style={{ padding: 0, background: "#ffffff" }} />
          </>
        ) : (
          <>
            {Array.from({ length: limit }).map((_, m) => (
              <td key={m} style={{ padding: 0, background: getMonthIsAct?.(m) ? "#f4f7fa" : "#ffffff" }} />
            ))}
            <td style={{ width: colPercents.gap, background: "#ffffff", padding: 0 }} />
            <td style={{ padding: 0, background: "#f4f7fa" }} />
            <td style={{ width: colPercents.gap, background: "#ffffff", padding: 0 }} />
            <td style={{ padding: 0, background: "#ffffff" }} />
            <td style={{ width: colPercents.gap, background: "#ffffff", padding: 0 }} />
            <td style={{ padding: 0, background: "#ffffff" }} />
            <td style={{ padding: 0, background: "#ffffff" }} />
          </>
        )}
      </tr>
    );
  }

  const visibleNodes = collectVisibleNodes(nodes, openMap);
  if (visibleNodes.length === 0) return null;

  return (
    <>
      {visibleNodes.map((node) => {
        const depth = node.depth || 1;
        const hasChildren = Boolean(node.hasChildren || (Array.isArray(node.children) && node.children.length > 0));
        const isOpen = Boolean(openMap[node.key]);
        const isAdj = Boolean(node.isAdjustment);
        const isDimGroup = Boolean(node.isDimensionGroup);
        const isDimEmpty = Boolean(node.isDimensionEmpty);
        const hideCellNumbers = isDimGroup || isDimEmpty;
        const indentPx = 24 + (depth - 1) * 12;
        const rowBg = depth === 1 ? "#f8fafc" : depth === 2 ? "#fafcff" : "#ffffff";
        const labelColor = "#0047AB";
        const fontSize = viewMode === "fy" ? (depth === 1 ? 10 : 9.5) : depth === 1 ? 11 : 10.5;
        const arrowLeftPx = `${Math.max(4, indentPx - 12)}px`;
        const canLinkJob = Boolean(
          !disableJobLinks &&
            !hasChildren &&
            !isAdj &&
            !isDimGroup &&
            !isDimEmpty &&
            node.jobTarget &&
            typeof openJobModal === "function"
        );
        const showBud = !hideCellNumbers && node.budTotal !== null && node.budTotal !== undefined;
        const hasMonthBudArr = !hideCellNumbers && Array.isArray(node.budMonthlyValues);
        const showNodeMonthVar = Boolean(
          effectiveMonthVars && hasMonthBudArr && !node.hideVariance && typeof getVarCells === "function"
        );
        const varCells =
          showBud && !node.hideVariance && typeof getVarCells === "function"
            ? getVarCells(node.actTotal, node.budTotal, node.isCost, false, false, rowBg)
            : [
                { v: "", bg: rowBg, color: rowBg },
                { v: "", bg: rowBg, color: rowBg },
              ];

        return (
          <tr
            key={node.key}
            style={{
              height: isStacked && showNodeMonthVar ? "35px" : depth >= 3 ? "21px" : "23px",
              background: rowBg,
              borderBottom: "1px solid #f1f5f9",
            }}
          >
            <td
              onClick={hasChildren ? () => onToggleNode?.(node.key) : undefined}
              title={node.tooltip || (node.subLabel ? `${node.label} (${node.subLabel})` : node.label)}
              style={{
                padding: "3.5px 8px",
                paddingLeft: `${indentPx}px`,
                textAlign: "left",
                color: labelColor,
                opacity: isDimEmpty ? 0.72 : 1,
                fontWeight: (depth === 1 && !isAdj) || (depth === 2 && hasChildren && !isAdj) ? 500 : 400,
                fontStyle: isAdj ? "italic" : "normal",
                fontSize,
                position: "sticky",
                left: 0,
                background: rowBg,
                zIndex: 2,
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                cursor: hasChildren ? "pointer" : "default",
                boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
              }}
            >
              {hasChildren && (
                <SubtleExpansionArrow
                  isExpanded={isOpen}
                  onToggle={() => onToggleNode?.(node.key)}
                  leftPx={arrowLeftPx}
                  label={node.label}
                />
              )}
              {canLinkJob ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    openJobModal(node.jobTarget);
                  }}
                  title="Open job details"
                  style={expandedJobLinkBtnStyle}
                >
                  {node.label}
                </button>
              ) : (
                <span>{node.label}</span>
              )}
              {node.tooltip && <InlineRowTooltipBadge tooltip={node.tooltip} />}
              {node.subLabel && (
                <span style={{ marginLeft: "5px", fontSize: "var(--pma-text-2xs, 9.5px)", color: "rgba(0, 71, 171, 0.68)" }}>
                  {node.subLabel}
                </span>
              )}
            </td>

            {viewMode !== "month" && (
              <>
                {Array.from({ length: limit }).map((_, m) => {
                  const val = Number(node.actMonthlyValues?.[m]) || 0;
                  const isAct = Boolean(getMonthIsAct?.(m));
                  const isNonZero = Math.abs(val) >= 0.005;
                  const actStr = hideCellNumbers ? "" : !isNonZero && node.isTransaction ? "" : fmt(val);

                  if (isMultiCol) {
                    const hasMBud = hasMonthBudArr && node.budMonthlyValues[m] !== null && node.budMonthlyValues[m] !== undefined;
                    const budVal = hasMBud ? Number(node.budMonthlyValues[m]) || 0 : 0;
                    const isBudNonZero = Math.abs(budVal) >= 0.005;
                    const mVarCells =
                      showNodeMonthVar && hasMBud
                        ? getVarCells(val, budVal, node.isCost, false, false, rowBg)
                        : [
                            { v: "", bg: rowBg, color: rowBg },
                            { v: "", bg: rowBg, color: rowBg },
                          ];
                    return (
                      <React.Fragment key={m}>
                        <td
                          title={!hideCellNumbers && isNonZero ? universalFormatMoney(val, 2, currencySymbol, thousandsSeparator) : undefined}
                          style={{
                            padding: "3.5px 4px",
                            textAlign: "right",
                            background: isAct ? "#f4f7fa" : "#ffffff",
                            borderLeft: "1.5px solid #e2e8f0",
                            color: !isNonZero ? "rgba(0, 71, 171, 0.55)" : "#0047AB",
                            fontSize,
                            fontStyle: isAdj ? "italic" : "normal",
                            whiteSpace: "nowrap",
                            fontVariantNumeric: "tabular-nums",
                          }}
                        >
                          {actStr}
                        </td>
                        <td
                          title={hasMBud && isBudNonZero ? universalFormatMoney(budVal, 2, currencySymbol, thousandsSeparator) : undefined}
                          style={{
                            padding: "3.5px 4px",
                            textAlign: "right",
                            background: "#ffffff",
                            color: !isBudNonZero ? "rgba(0, 71, 171, 0.55)" : "#0047AB",
                            fontSize,
                            fontStyle: "italic",
                            whiteSpace: "nowrap",
                            fontVariantNumeric: "tabular-nums",
                          }}
                        >
                          {hasMBud ? fmt(budVal) : ""}
                        </td>
                        <td style={{ padding: "2px 3px", textAlign: "right", background: rowBg, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                          {mVarCells[0]?.v ? (
                            <div
                              style={{
                                display: "inline-block",
                                width: "100%",
                                padding: "1px 4px",
                                borderRadius: "4px",
                                background: mVarCells[0].bg,
                                color: mVarCells[0].color,
                                fontWeight: 600,
                                fontStyle: "italic",
                                fontSize,
                                boxSizing: "border-box",
                              }}
                            >
                              {mVarCells[0].v}
                            </div>
                          ) : null}
                        </td>
                        <td style={{ padding: "2px 3px", textAlign: "right", background: rowBg, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                          {mVarCells[1]?.v ? (
                            <div
                              style={{
                                display: "inline-block",
                                width: "100%",
                                padding: "1px 4px",
                                borderRadius: "4px",
                                background: mVarCells[1].bg,
                                color: mVarCells[1].color,
                                fontWeight: 600,
                                fontStyle: "italic",
                                fontSize,
                                boxSizing: "border-box",
                              }}
                            >
                              {mVarCells[1].v}
                            </div>
                          ) : null}
                        </td>
                      </React.Fragment>
                    );
                  }

                  if (isStacked && showNodeMonthVar) {
                    const hasMBud = node.budMonthlyValues[m] !== null && node.budMonthlyValues[m] !== undefined;
                    const budVal = hasMBud ? Number(node.budMonthlyValues[m]) || 0 : 0;
                    const mVarCells = hasMBud ? getVarCells(val, budVal, node.isCost, false, false, rowBg) : null;
                    const pill = mVarCells ? (monthVarMode === "pct" ? mVarCells[1] : mVarCells[0]) : null;
                    const pillText =
                      pill?.v === "Unbudgeted" && viewMode === "fy" && monthVarMode === "pct"
                        ? "Unbudg."
                        : pill?.v || "";
                    const monthLabel = months[m] || `M${m + 1}`;
                    const statusLabel = getMonthStatusText ? getMonthStatusText(m) : isAct ? "Actual" : "Forecast";
                    const stackTitle =
                      hasMBud && mVarCells
                        ? `${monthLabel} (${statusLabel} vs budget) — ${statusLabel}: ${fmt(val)} · Budget: ${fmt(budVal)} · Variance: ${mVarCells[0]?.v || fmt(0)} (${mVarCells[1]?.v || "0%"})`
                        : !hideCellNumbers && isNonZero
                          ? universalFormatMoney(val, 2, currencySymbol, thousandsSeparator)
                          : undefined;
                    return (
                      <td
                        key={m}
                        title={stackTitle}
                        style={{
                          padding: viewMode === "fy" ? "2px 2px" : "2px 4px",
                          textAlign: "right",
                          background: isAct ? "#f4f7fa" : "#ffffff",
                          color: !isNonZero ? "rgba(0, 71, 171, 0.55)" : "#0047AB",
                          fontSize,
                          fontStyle: isAdj ? "italic" : "normal",
                          whiteSpace: "nowrap",
                          fontVariantNumeric: "tabular-nums",
                          verticalAlign: "middle",
                        }}
                      >
                        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "1px", lineHeight: 1.15 }}>
                          <span>{actStr}</span>
                          {pillText ? (
                            <span
                              style={{
                                display: "inline-block",
                                padding: "0.5px 3px",
                                borderRadius: "3px",
                                background: pill.bg,
                                color: pill.color,
                                fontWeight: 600,
                                fontStyle: "italic",
                                fontSize: viewMode === "fy" ? 9 : 9.5,
                                lineHeight: 1.2,
                              }}
                            >
                              {pillText}
                            </span>
                          ) : null}
                        </div>
                      </td>
                    );
                  }

                  return (
                    <td
                      key={m}
                      title={!hideCellNumbers && isNonZero ? universalFormatMoney(val, 2, currencySymbol, thousandsSeparator) : undefined}
                      style={{
                        padding: viewMode === "fy" ? "3.5px 2px" : "3.5px 4px",
                        textAlign: "right",
                        background: isAct ? "#f4f7fa" : "#ffffff",
                        color: !isNonZero ? "rgba(0, 71, 171, 0.55)" : "#0047AB",
                        fontSize,
                        fontStyle: isAdj ? "italic" : "normal",
                        whiteSpace: "nowrap",
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      {actStr}
                    </td>
                  );
                })}
                <td style={{ width: colPercents.gap, background: rowBg, padding: 0 }} />
              </>
            )}

            {/* Actual / Period Total */}
            <td
              style={{
                padding: viewMode === "fy" ? "3.5px 3px" : "3.5px 6px",
                textAlign: "right",
                background: "#f4f7fa",
                color: "#0047AB",
                fontWeight: (depth === 1 || (depth === 2 && hasChildren)) && !isAdj ? 600 : 400,
                fontStyle: isAdj ? "italic" : "normal",
                fontSize,
                whiteSpace: "nowrap",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {hideCellNumbers ? "" : fmt(node.actTotal)}
            </td>

            <td style={{ width: viewMode === "month" ? colPercents.gap1 : colPercents.gap, background: rowBg, padding: 0 }} />

            {/* Budget Total */}
            <td
              style={{
                padding: viewMode === "fy" ? "3.5px 3px" : "3.5px 6px",
                textAlign: "right",
                background: "#ffffff",
                color: "#0047AB",
                fontStyle: "italic",
                fontSize,
                whiteSpace: "nowrap",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {showBud ? fmt(node.budTotal) : ""}
            </td>

            {viewMode === "month" ? (
              <td style={{ width: colPercents.gap2, background: rowBg, padding: 0 }} />
            ) : (
              <td style={{ width: colPercents.gap, background: rowBg, padding: 0 }} />
            )}

            {/* Var (£) */}
            <td style={{ padding: "2px 3px", textAlign: "right", background: rowBg, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
              {varCells[0]?.v ? (
                <div
                  style={{
                    display: "inline-block",
                    width: "100%",
                    padding: "1px 4px",
                    borderRadius: "4px",
                    background: varCells[0].bg,
                    color: varCells[0].color,
                    fontWeight: 600,
                    fontStyle: "italic",
                    fontSize,
                    boxSizing: "border-box",
                  }}
                >
                  {varCells[0].v}
                </div>
              ) : null}
            </td>

            {/* Var (%) */}
            <td style={{ padding: "2px 3px", textAlign: "right", background: rowBg, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
              {varCells[1]?.v ? (
                <div
                  style={{
                    display: "inline-block",
                    width: "100%",
                    padding: "1px 4px",
                    borderRadius: "4px",
                    background: varCells[1].bg,
                    color: varCells[1].color,
                    fontWeight: 600,
                    fontStyle: "italic",
                    fontSize,
                    boxSizing: "border-box",
                  }}
                >
                  {varCells[1].v}
                </div>
              ) : null}
            </td>
          </tr>
        );
      })}
    </>
  );
}
