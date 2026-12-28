import React, { useState, useEffect, useRef } from "react";
import Spinner from "../Spinner";
import DateInput from "../DateInput";
import { formatBudgetDateDMmmYy } from "../../utils/budgetCalcHelper";
import CellNoteIndicator from "../CellNoteIndicator";
import { resolveSpreadsheetKeyAction } from "../../utils/spreadsheetNav";

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────
export function colIndexToLetter(colNum) {
  let letter = "";
  let n = colNum;
  while (n > 0) {
    const rem = (n - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    n = Math.floor((n - 1) / 26);
  }
  return letter;
}

export const BUDGET_SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const SEMANTIC_COL_FTE_SALARY = -101;
export const SEMANTIC_COL_FTE = -102;

export const parseSheetDate = (dStr) => {
  if (dStr === null || dStr === undefined || dStr === "") return null;
  if (dStr instanceof Date) return isNaN(dStr.getTime()) ? null : dStr;
  if (typeof dStr === "number" && Number.isFinite(dStr) && dStr >= 20000 && dStr <= 75000) {
    const utc = new Date(Math.round((Math.floor(dStr) - 25569) * 86400 * 1000));
    return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
  }
  const s = String(dStr).trim();
  if (!s) return null;
  const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

  // 0. Serial number (Google Sheets date integer/float)
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const serial = parseFloat(s);
    if (serial >= 20000 && serial <= 75000) {
      const utc = new Date(Math.round((Math.floor(serial) - 25569) * 86400 * 1000));
      return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
    }
  }

  // 1. ISO format: YYYY-MM-DD
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (isoMatch) {
    const yr = parseInt(isoMatch[1], 10);
    const mIdx = parseInt(isoMatch[2], 10) - 1;
    const day = parseInt(isoMatch[3], 10);
    return new Date(yr, mIdx, day);
  }

  // 2. DD-Mon-YY or DD-Mon-YYYY or D Mon YYYY or DD/Mon/YYYY
  const m = s.match(/^(\d{1,2})[-/\s]([A-Za-z]+)[-/\s](\d{2,4})$/);
  if (m) {
    const mIdx = months[m[2].toLowerCase().slice(0, 3)];
    if (mIdx !== undefined) {
      let yr = parseInt(m[3], 10);
      if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
      return new Date(yr, mIdx, parseInt(m[1], 10));
    }
  }

  // 3. Mon-YY or Mon YYYY
  const myMatch = s.match(/^([A-Za-z]+)[-/\s](\d{2,4})$/);
  if (myMatch) {
    const mIdx = months[myMatch[1].toLowerCase().slice(0, 3)];
    if (mIdx !== undefined) {
      let yr = parseInt(myMatch[2], 10);
      if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
      return new Date(yr, mIdx, 1);
    }
  }

  // 4. DD/MM/YYYY
  const slashMatch = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (slashMatch) {
    let yr = parseInt(slashMatch[3], 10);
    if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
    return new Date(yr, parseInt(slashMatch[2], 10) - 1, parseInt(slashMatch[1], 10));
  }

  if (/^\d+$/.test(s)) return null;

  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
};

export function formatBudgetSalaryDate(val, { parseAllDates = false } = {}) {
  if (val === null || val === undefined || val === "") return "";
  const isSerial =
    (typeof val === "number" && Number.isFinite(val) && val >= 20000 && val <= 75000) ||
    (typeof val === "string" && /^\d{5}(?:\.\d+)?$/.test(val.trim()) && Number(val.trim()) >= 20000 && Number(val.trim()) <= 75000);
  if (isSerial || parseAllDates) {
    return formatBudgetDateDMmmYy(val) || String(val);
  }
  return String(val);
}

export function parseNum(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return isNaN(val) ? 0 : val;
  const s = String(val).trim();
  if (!s || s === "-" || s === "£-" || s === "$-" || s === "€-") return 0;
  const isNeg = (s.startsWith("(") && s.endsWith(")")) || s.startsWith("-");
  const cleaned = s.replace(/[£$€,\s()]/g, "");
  const num = parseFloat(cleaned);
  if (isNaN(num)) return 0;
  return isNeg ? -Math.abs(num) : num;
}

export function parsePct(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return val > 1 ? val / 100 : val;
  const str = String(val).trim();
  const hasPct = str.includes("%");
  const clean = str.replace(/[%\s,]/g, "");
  const num = parseFloat(clean);
  if (isNaN(num)) return 0;
  return hasPct || num > 1 ? num / 100 : num;
}

export function formatBudgetPctDisplay(val) {
  if (val === null || val === undefined || String(val).trim() === "") return "";
  const str = String(val).trim();
  if (str.startsWith("=")) return str;
  const pct = parsePct(str);
  const rounded = Math.round(pct * 10000) / 100;
  return `${rounded}%`;
}

export function isBudgetMonthColIdx(colIdx) {
  return (
    (colIdx >= 6 && colIdx <= 17) ||
    (colIdx >= 21 && colIdx <= 32) ||
    (colIdx >= 36 && colIdx <= 47)
  );
}

export function isBudgetCellEditable(sheetRow, colIdx) {
  const isMonthCol = isBudgetMonthColIdx(colIdx);

  // Rows 5-7: months
  if (sheetRow >= 5 && sheetRow <= 7) return isMonthCol;
  // Rows 13-15: months
  if (sheetRow >= 13 && sheetRow <= 15) return isMonthCol;
  // Employees: Rows 58-112, FY1 A-E (0-4), FY2 U (20) & BP:BS (67-70), FY3 AJ (35) & BU:BX (72-75)
  if (sheetRow >= 58 && sheetRow <= 112) {
    return (
      (colIdx >= 0 && colIdx <= 4) ||
      colIdx === 20 ||
      colIdx === 35 ||
      (colIdx >= 67 && colIdx <= 70) ||
      (colIdx >= 72 && colIdx <= 75)
    );
  }
  // Dividends: Row 119, Col E (4) + months
  if (sheetRow === 119) return colIdx === 4 || isMonthCol;
  // Contractors: Rows 126-140, Cols A/E (0, 4), FY2 U/BS (20, 70), FY3 AJ/BX (35, 75) + months
  if (sheetRow >= 126 && sheetRow <= 140) {
    return colIdx === 0 || colIdx === 4 || colIdx === 20 || colIdx === 35 || colIdx === 70 || colIdx === 75 || isMonthCol;
  }
  // Making up CoS: B142 (Col B = 1), BP142 (Col BP = 67), BU142 (Col BU = 72)
  if (sheetRow === 142) return colIdx === 1 || colIdx === 67 || colIdx === 72;
  // Other expenses: Rows 149-251, Cols A/E (0, 4), FY2 U/BS (20, 70), FY3 AJ/BX (35, 75) + months
  if (sheetRow >= 149 && sheetRow <= 251) {
    return colIdx === 0 || colIdx === 4 || colIdx === 20 || colIdx === 35 || colIdx === 70 || colIdx === 75 || isMonthCol;
  }

  return false;
}


// ─────────────────────────────────────────────────────────────────────────────
// TOP TABLE EDITABLE MONTH CELL (ROWS 5 & 13)
// ─────────────────────────────────────────────────────────────────────────────
export function EditableBudgetCell({
  value,
  displayValue,
  editableOpts,
  isHighlighted = false,
  isSelected = false,
  isInFillRange = false,
  align = "right",
  note = "",
  onNoteClick = undefined,
  onMouseEnterCell = undefined,
  dragCellProps = null,
  fillHandleProps = null,
  sumProps = null,
}) {
  const [isCellHovered, setIsCellHovered] = useState(false);

  if (!editableOpts || !editableOpts.isEditable) {
    return (
      <td
        {...(sumProps || {})}
        style={{
          position: "relative",
          padding: "4px 4px",
          textAlign: align,
          fontSize: "var(--pma-text-xs, 11.5px)",
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {displayValue}
        <CellNoteIndicator note={note} onClick={onNoteClick} />
      </td>
    );
  }

  const { isEditing, isSaving, editValue, onChangeEditValue, onCommitEdit, onInteraction, onStartEdit, onCancelEdit } = editableOpts;

  if (isSaving) {
    return (
      <td style={{ position: "relative", padding: "4px 4px", textAlign: align, background: "#fef9c3" }}>
        <Spinner size={12} color="#ca8a04" />
      </td>
    );
  }

  if (isEditing) {
    return (
      <td style={{ position: "relative", padding: "2px", textAlign: align, background: "#eff6ff" }}>
        <input
          data-pma-sum-ignore="true"
          type="text"
          value={editValue}
          autoFocus
          onMouseDown={() => onInteraction?.()}
          onFocus={(e) => {
            if (editableOpts?.selectAllOnFocus !== false) {
              e.target.select();
            } else {
              const len = e.target.value.length;
              try {
                e.target.setSelectionRange(len, len);
              } catch { }
            }
          }}
          onChange={(e) => onChangeEditValue(e.target.value)}
          onBlur={(e) => onCommitEdit(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "F2") {
              e.preventDefault();
              onInteraction?.();
              return;
            }
            const navAction = resolveSpreadsheetKeyAction(e, {
              quickEntryMode: Boolean(editableOpts?.quickEntry),
              allowVertical: true,
              allowTab: true,
            });
            if (!navAction) return;
            e.preventDefault();
            e.stopPropagation();
            if (navAction.action === "cancel") {
              onCancelEdit();
              return;
            }
            onCommitEdit(e.currentTarget.value, { moveDirection: navAction.dir, viaKey: true });
          }}
          style={{
            width: "100%",
            fontSize: "var(--pma-text-sm, 11.5px)",
            padding: "2px 4px",
            border: "1px solid #3b82f6",
            borderRadius: "3px",
            textAlign: align,
            boxSizing: "border-box",
            outline: "none",
            fontWeight: 600,
          }}
        />
      </td>
    );
  }

  const baseBg = isInFillRange ? "#dbeafe" : isSelected ? "#eff6ff" : isHighlighted ? "#f0f7ff" : "transparent";

  return (
    <td
      {...(sumProps || {})}
      {...(dragCellProps || {})}
      data-budget-active={isSelected ? "true" : undefined}
      onClick={onStartEdit}
      title="Click to edit amount, or drag corner handle across months"
      style={{
        position: "relative",
        padding: "3px 4px",
        textAlign: align,
        fontSize: "var(--pma-text-xs, 11.5px)",
        cursor: "pointer",
        whiteSpace: "nowrap",
        fontVariantNumeric: "tabular-nums",
        background: baseBg,
        outline: isSelected ? "2px solid #2563eb" : "none",
        outlineOffset: "-2px",
        border: isInFillRange ? "1px dashed #2563eb" : isHighlighted ? "1px dashed #bfdbfe" : "none",
        borderRadius: "3px",
        transition: "all 0.15s ease",
      }}
      onMouseEnter={(e) => {
        setIsCellHovered(true);
        onMouseEnterCell?.();
        if (!isInFillRange && !isSelected) {
          e.currentTarget.style.backgroundColor = "#dbeafe";
          e.currentTarget.style.borderColor = "#60a5fa";
        }
      }}
      onMouseLeave={(e) => {
        setIsCellHovered(false);
        e.currentTarget.style.backgroundColor = baseBg;
        e.currentTarget.style.borderColor = isInFillRange ? "#2563eb" : isHighlighted ? "#bfdbfe" : "transparent";
      }}
    >
      {displayValue}
      <CellNoteIndicator note={note} onClick={onNoteClick} showAddOnHover={Boolean(editableOpts?.isEditable)} />
      {fillHandleProps && isCellHovered && (
        <span
          data-pma-sum-ignore="true"
          {...fillHandleProps}
          onClick={(e) => e.stopPropagation()}
          title="Drag across months to fill this amount"
          style={{
            position: "absolute",
            right: 0,
            bottom: 0,
            width: "7px",
            height: "7px",
            background: "#2563eb",
            cursor: "crosshair",
            zIndex: 3,
          }}
        />
      )}
    </td>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SUB-SECTIONS GRID CELL COMPONENT
// ─────────────────────────────────────────────────────────────────────────────
/** @param {any} props */
export function EditableGridCell({
  value,
  align = "left",
  isCurrency = false,
  isPercent = false,
  compact = false,
  compactVarPrefix = "sal",
  truncate = false,
  truncateFullWidth = false,
  formatDisplay = null,
  isSysAdmin = false,
  editableOpts,
  note = "",
  onNoteClick = undefined,
  isSelected = false,
  isInFillRange = false,
  onSelectCell = undefined,
  onContextMenu = undefined,
  onMouseEnterCell = undefined,
  dragCellProps = null,
  fillHandleProps = null,
  sumProps = null,
}) {
  const inputRef = useRef(null);
  const [isCellHovered, setIsCellHovered] = useState(false);
  const isEditingCell = Boolean(editableOpts?.isEditable && editableOpts?.isEditing);
  const selectAllOnFocus = editableOpts?.selectAllOnFocus !== false;

  const isNumeric = isCurrency || isPercent;
  const cellPadding = compact
    ? compactVarPrefix === "exp"
      ? "var(--exp-cell-py, 5px) var(--exp-cell-px, 4px)"
      : "var(--sal-cell-py, 4px) var(--sal-cell-px, 3px)"
    : "5px 8px";
  const cellFontSize = compact
    ? compactVarPrefix === "exp"
      ? isNumeric
        ? "var(--exp-num-font-size, 11px)"
        : "var(--exp-font-size, 11.5px)"
      : isNumeric
        ? "var(--sal-num-font-size, 10px)"
        : "var(--sal-font-size, 10.5px)"
    : "12px";
  const cellLetterSpacing = compact && isCurrency ? "-0.015em" : undefined;

  useEffect(() => {
    if (!isEditingCell || !inputRef.current) return;
    const el = inputRef.current;
    el.focus();
    if (selectAllOnFocus) {
      el.select();
    } else {
      const len = el.value.length;
      try {
        el.setSelectionRange(len, len);
      } catch { }
    }
  }, [isEditingCell, selectAllOnFocus]);

  const displayValue = (() => {
    if (value === null || value === undefined || String(value).trim() === "") return "";
    const str = String(value).trim();
    if (str.startsWith("=")) {
      return isSysAdmin
        ? str
        : isCurrency && typeof formatDisplay === "function"
          ? formatDisplay(parseNum(str))
          : isPercent
            ? formatBudgetPctDisplay(parseNum(str))
            : "";
    }
    if (isCurrency && typeof formatDisplay === "function") {
      return formatDisplay(parseNum(str));
    }
    if (isPercent) {
      return formatBudgetPctDisplay(str);
    }
    return value;
  })();

  const renderedContent =
    compact && truncate ? (
      <div
        style={{
          ...(truncateFullWidth ? { width: "100%" } : { maxWidth: "var(--sal-name-max-w, 110px)" }),
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {displayValue}
      </div>
    ) : (
      displayValue
    );

  if (!editableOpts || !editableOpts.isEditable) {
    return (
      <td
        {...(sumProps || {})}
        title={compact && truncate && displayValue ? String(displayValue) : undefined}
        style={{
          position: "relative",
          padding: cellPadding,
          textAlign: align,
          fontSize: cellFontSize,
          letterSpacing: cellLetterSpacing,
          maxWidth: compact && truncate && !truncateFullWidth ? "var(--sal-name-max-w, 110px)" : undefined,
          borderRight: "1px solid #f1f5f9",
          whiteSpace: "nowrap",
          fontVariantNumeric: isNumeric ? "tabular-nums" : undefined,
        }}
      >
        {renderedContent}
        <CellNoteIndicator note={note} onClick={onNoteClick} />
      </td>
    );
  }

  const { isEditing, isSaving, editValue, onChangeEditValue, onCommitEdit, onInteraction, onStartEdit, onCancelEdit } = editableOpts;

  if (isSaving) {
    return (
      <td style={{ position: "relative", padding: cellPadding, textAlign: align, background: "#fef9c3", borderRight: "1px solid #fde047" }}>
        <Spinner size={12} color="#ca8a04" />
      </td>
    );
  }

  if (isEditing) {
    return (
      <td style={{ position: "relative", padding: compact ? "1px 2px" : "2px", textAlign: align, background: "#eff6ff" }}>
        <input
          ref={inputRef}
          data-pma-sum-ignore="true"
          type="text"
          size={1}
          value={editValue}
          autoFocus
          onMouseDown={() => onInteraction?.()}
          onChange={(e) => onChangeEditValue(e.target.value)}
          onBlur={(e) => onCommitEdit(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "F2") {
              e.preventDefault();
              onInteraction?.();
              return;
            }
            const navAction = resolveSpreadsheetKeyAction(e, {
              quickEntryMode: Boolean(editableOpts?.quickEntry),
              allowVertical: true,
              allowTab: true,
            });
            if (!navAction) return;
            e.preventDefault();
            e.stopPropagation();
            if (navAction.action === "cancel") {
              onCancelEdit();
              return;
            }
            onCommitEdit(e.currentTarget.value, { moveDirection: navAction.dir, viaKey: true });
          }}
          style={{
            width: "100%",
            minWidth: 0,
            fontSize: cellFontSize,
            padding: compact ? "2px 3px" : "3px 5px",
            border: "1px solid #3b82f6",
            borderRadius: "3px",
            textAlign: align,
            boxSizing: "border-box",
            outline: "none",
          }}
        />
      </td>
    );
  }

  const defaultBg = isInFillRange
    ? "#dbeafe"
    : isSelected
      ? "#eff6ff"
      : displayValue !== ""
        ? "transparent"
        : "#fafafa";

  const baseHoverTitle = onSelectCell ? "Click to select, double-click or press Enter to edit" : "Click to edit";

  return (
    <td
      {...(sumProps || {})}
      {...(dragCellProps || {})}
      data-budget-active={isSelected ? "true" : undefined}
      onClick={() => {
        if (onSelectCell) {
          if (isSelected) onStartEdit();
          else onSelectCell();
        } else {
          onStartEdit();
        }
      }}
      onDoubleClick={onSelectCell ? onStartEdit : undefined}
      onContextMenu={onContextMenu}
      onMouseEnter={(e) => {
        setIsCellHovered(true);
        onMouseEnterCell?.();
        if (!isInFillRange && !isSelected) {
          e.currentTarget.style.backgroundColor = "#eff6ff";
        }
      }}
      onMouseLeave={(e) => {
        setIsCellHovered(false);
        e.currentTarget.style.backgroundColor = defaultBg;
      }}
      title={compact && truncate && displayValue ? `${displayValue} — ${baseHoverTitle}` : baseHoverTitle}
      style={{
        position: "relative",
        padding: cellPadding,
        textAlign: align,
        fontSize: cellFontSize,
        letterSpacing: cellLetterSpacing,
        maxWidth: compact && truncate && !truncateFullWidth ? "var(--sal-name-max-w, 110px)" : undefined,
        borderRight: "1px solid #f1f5f9",
        outline: isSelected ? "2px solid #2563eb" : isInFillRange ? "1px dashed #2563eb" : "none",
        outlineOffset: "-2px",
        cursor: "pointer",
        whiteSpace: "nowrap",
        fontVariantNumeric: isNumeric ? "tabular-nums" : undefined,
        background: defaultBg,
        transition: "background 0.1s ease",
      }}
    >
      {renderedContent}
      <CellNoteIndicator note={note} onClick={onNoteClick} showAddOnHover={Boolean(editableOpts?.isEditable)} />
      {fillHandleProps && (isSelected || isCellHovered) && (
        <span
          data-pma-sum-ignore="true"
          {...fillHandleProps}
          onClick={(e) => e.stopPropagation()}
          title="Drag across months or rows to fill"
          style={{
            position: "absolute",
            right: 0,
            bottom: 0,
            width: "7px",
            height: "7px",
            background: "#2563eb",
            cursor: "crosshair",
            zIndex: 2,
          }}
        />
      )}
    </td>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SALARY DATE CELL (DISPLAYS CLEAN "No end date" / "Set date" BADGE WHEN BLANK)
// ─────────────────────────────────────────────────────────────────────────────
export function BudgetDateCell({ value = "", emptyLabel = "No end date", onCommit, isAdmin = false, compact = false }) {
  const [picking, setPicking] = useState(false);
  const pickerWrapperRef = useRef(null);

  const openPicker = () => {
    setPicking(true);
    setTimeout(() => {
      const inp = pickerWrapperRef.current?.querySelector('input[type="date"]');
      if (inp) {
        inp.focus();
        try {
          if (typeof inp.showPicker === "function") inp.showPicker();
        } catch { }
      }
    }, 20);
  };

  if (!isAdmin) {
    return (
      <span
        style={{
          color: value ? "#1e293b" : "#94a3b8",
          fontSize: compact ? "var(--sal-date-font-size, 10px)" : "12px",
          whiteSpace: "nowrap",
        }}
      >
        {value || emptyLabel}
      </span>
    );
  }

  if (compact) {
    return (
      <div
        ref={pickerWrapperRef}
        style={{
          position: "relative",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          gap: "1px",
          maxWidth: "100%",
        }}
      >
        {value ? (
          <>
            <button
              type="button"
              onClick={openPicker}
              title="Click to edit date"
              style={{
                padding: "2px 4px",
                fontSize: "var(--sal-date-font-size, 10px)",
                lineHeight: 1.2,
                border: "1px solid #e2e8f0",
                borderRadius: "4px",
                background: "#ffffff",
                color: "#1e293b",
                cursor: "pointer",
                whiteSpace: "nowrap",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {value}
            </button>
            <button
              type="button"
              title={`Clear (${emptyLabel.toLowerCase()})`}
              onClick={(e) => {
                e.stopPropagation();
                setPicking(false);
                onCommit?.("");
              }}
              style={{
                background: "none",
                border: "none",
                color: "#94a3b8",
                cursor: "pointer",
                padding: "0 1px",
                fontSize: "var(--pma-text-xs, 11px)",
                lineHeight: 1,
              }}
            >
              ×
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={openPicker}
            title="Click to select a date"
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              padding: "2px 4px",
              borderRadius: "4px",
              border: "1px dashed #cbd5e1",
              background: "#f8fafc",
              color: "#94a3b8",
              fontSize: "var(--sal-date-font-size, 10px)",
              lineHeight: 1.2,
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            {emptyLabel}
          </button>
        )}

        {picking && (
          <div
            style={{
              position: "absolute",
              top: "calc(100% / 2)",
              left: "calc(100% / 2)",
              transform: "translate(-50%, -50%)",
              zIndex: 30,
              display: "inline-flex",
              alignItems: "center",
              gap: "3px",
              padding: "3px 4px",
              background: "#ffffff",
              border: "1px solid #3b82f6",
              borderRadius: "5px",
              boxShadow: "0 6px 16px rgba(15, 23, 42, 0.16)",
            }}
          >
            <DateInput
              value={value}
              outputFormat="sheet"
              autoFocus
              onChange={(e, formatted) => {
                const nextVal = formatted || e?.target?.value || "";
                onCommit?.(nextVal);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setPicking(false);
                }
              }}
              onBlur={() => {
                setTimeout(() => {
                  if (!pickerWrapperRef.current?.contains(document.activeElement)) {
                    setPicking(false);
                  }
                }, 150);
              }}
              style={{
                width: "112px",
                padding: "2px 4px",
                fontSize: "var(--pma-text-sm, 11px)",
                border: "1px solid #cbd5e1",
                borderRadius: "4px",
                background: "#ffffff",
                textAlign: "center",
                boxSizing: "border-box",
              }}
            />
            <button
              type="button"
              title="Done"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setPicking(false)}
              style={{
                background: "#eff6ff",
                border: "1px solid #bfdbfe",
                color: "#1d4ed8",
                borderRadius: "3px",
                padding: "2px 5px",
                fontSize: "var(--pma-text-2xs, 10.5px)",
                fontWeight: 700,
                lineHeight: 1.1,
                cursor: "pointer",
              }}
            >
              ✓
            </button>
          </div>
        )}
      </div>
    );
  }

  if (value || picking) {
    return (
      <div
        ref={pickerWrapperRef}
        style={{ display: "inline-flex", alignItems: "center", gap: "3px" }}
      >
        <DateInput
          value={value}
          outputFormat="sheet"
          autoFocus={picking && !value}
          onChange={(e, formatted) => {
            const nextVal = formatted || e?.target?.value || "";
            setPicking(false);
            onCommit?.(nextVal);
          }}
          onBlur={() => {
            setTimeout(() => setPicking(false), 120);
          }}
          style={{
            width: "104px",
            padding: "3px 5px",
            fontSize: "var(--pma-text-sm, 11.5px)",
            border: "1px solid #cbd5e1",
            borderRadius: "4px",
            background: "#ffffff",
            textAlign: "center",
            boxSizing: "border-box",
          }}
        />
        {value && (
          <button
            type="button"
            title={`Clear (${emptyLabel.toLowerCase()})`}
            onClick={() => {
              setPicking(false);
              onCommit?.("");
            }}
            style={{
              background: "none",
              border: "none",
              color: "#94a3b8",
              cursor: "pointer",
              padding: "0 2px",
              fontSize: "var(--pma-text-sm, 12px)",
              lineHeight: 1,
            }}
          >
            ×
          </button>
        )}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={openPicker}
      title="Click to select a date"
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "3px 8px",
        borderRadius: "4px",
        border: "1px dashed #cbd5e1",
        background: "#f8fafc",
        color: "#94a3b8",
        fontSize: "var(--pma-text-xs, 11.5px)",
        cursor: "pointer",
        minWidth: "92px",
      }}
    >
      {emptyLabel}
    </button>
  );
}

