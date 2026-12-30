import React, { useState, useMemo, useEffect } from "react";
import { formatMoney, parseMoney } from "../../services/deepDiveHelper";
import { isPlaceholderExpense } from "../../utils/helpers";
import { formatInvoiceDateDdMmmYy } from "../../utils/portalInvoicesHelpers";
import { scoreMonthlyContractorMatch } from "../../utils/invoiceJobMatchScoring";
import { useMobileVisualViewport } from "../../hooks/useMobileVisualViewport";

export { scoreMonthlyContractorMatch };

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function formatCompactMonthDate(val) {
  const f = formatInvoiceDateDdMmmYy(val);
  if (!f || f === "—") return "";
  return f.replace(/^0(\d-)/, "$1");
}

function getContractorEntryStatusStyle(status, isPlaceholder) {
  if (isPlaceholder) {
    return { background: "#fef3c7", color: "#92400e", border: "1px solid #fcd34d" };
  }
  const s = String(status || "").trim().toLowerCase();
  if (s === "paid") {
    return { background: "#dcfce7", color: "#166534", border: "1px solid #86efac" };
  }
  if (s === "part-paid" || s === "part paid") {
    return { background: "#e0f2fe", color: "#0369a1", border: "1px solid #7dd3fc" };
  }
  return { background: "#dbeafe", color: "#1d4ed8", border: "1px solid #93c5fd" };
}

/**
 * Normalizes a contractor month's placed bills and explicit/synthetic forecast placeholders
 * for progressive-disclosure detail inspection.
 */
export function buildContractorMonthDetailEntries({
  blocks = [],
  amount = 0,
  contractorName = "",
  contractorVat = "Yes",
  thousandsSeparator = ",",
} = {}) {
  const entries = [];
  let blocksSum = 0;
  const list = Array.isArray(blocks) ? blocks : [];

  list.forEach((b, idx) => {
    if (!b) return;
    const amt = ROUND2(parseMoney(b?.amount, thousandsSeparator) || 0);
    blocksSum = ROUND2(blocksSum + amt);
    const appId = String(b?.appId || "").trim();
    const isCommBlock = appId.toUpperCase().startsWith("PLACE-COMM-");
    const isPlaceholder = !isCommBlock && isPlaceholderContractorBlock(b);
    const status = String(b?.status || "").trim() || (isPlaceholder ? "Placeholder" : "Received");
    const vatFlag = String(b?.vat || contractorVat || "Yes").trim() || "Yes";
    entries.push({
      id: appId ? `${appId}-${idx}` : `blk-${idx}`,
      appId,
      amount: amt,
      isPlaceholder,
      isSyntheticForecast: false,
      isCommission: isCommBlock,
      status,
      description: String(b?.description || b?.rawDesc || "").trim() || (isPlaceholder ? `Forecast placeholder — ${contractorName || "Contractor"}` : ""),
      supplier: String(b?.supplier || "").trim(),
      reference: String(b?.reference || "").trim(),
      accountName: String(b?.accountName || "").trim(),
      recDate: String(b?.recDate || "").trim(),
      payDate: String(b?.payDate || b?.paidDate || "").trim(),
      dueDate: String(b?.dueDate || "").trim(),
      vat: vatFlag,
      vatAmount: b?.vatAmount !== undefined && b?.vatAmount !== null && Number.isFinite(Number(b.vatAmount)) ? Number(b.vatAmount) : null,
      grossAmount: b?.grossAmount !== undefined && b?.grossAmount !== null && Number.isFinite(Number(b.grossAmount)) ? Number(b.grossAmount) : null,
      currencyCode: String(b?.currencyCode || "").trim(),
      hasAttachment: Boolean(b?.hasAttachment),
    });
  });

  const cleanAmount = ROUND2(Number(amount) || 0);
  if (list.length === 0 && cleanAmount > 0.004) {
    entries.push({
      id: "synthetic-forecast",
      appId: "",
      amount: cleanAmount,
      isPlaceholder: true,
      isSyntheticForecast: true,
      isCommission: false,
      status: "Placeholder",
      description: `Forecast placeholder — ${contractorName || "Contractor"}`,
      supplier: "",
      reference: "",
      accountName: "",
      recDate: "",
      payDate: "",
      dueDate: "",
      vat: String(contractorVat || "Yes").trim() || "Yes",
      vatAmount: null,
      grossAmount: null,
      currencyCode: "",
      hasAttachment: false,
    });
  } else if (list.length > 0 && cleanAmount > blocksSum + 0.01) {
    entries.push({
      id: "synthetic-forecast-gap",
      appId: "",
      amount: ROUND2(cleanAmount - blocksSum),
      isPlaceholder: true,
      isSyntheticForecast: true,
      isCommission: false,
      status: "Placeholder",
      description: "Remaining forecast placeholder",
      supplier: "",
      reference: "",
      accountName: "",
      recDate: "",
      payDate: "",
      dueDate: "",
      vat: String(contractorVat || "Yes").trim() || "Yes",
      vatAmount: null,
      grossAmount: null,
      currencyCode: "",
      hasAttachment: false,
    });
  }

  return entries;
}

function deriveFyLabelFromMonths(months = [], fallbackIdx = 1) {
  const lastYm = months[months.length - 1]?.ym || "";
  const m = String(lastYm).match(/^(\d{4})-/);
  return m ? `FY${m[1].slice(-2)}` : `FY${fallbackIdx}`;
}

function isHiddenForFy(fyVisibility, fyIndex) {
  if (!fyVisibility || !Number.isInteger(fyIndex) || fyIndex < 1) return false;
  if (Array.isArray(fyVisibility)) {
    const val = fyVisibility[fyIndex - 1];
    return val === false;
  }
  if (typeof fyVisibility === "object") {
    if (Object.prototype.hasOwnProperty.call(fyVisibility, fyIndex)) {
      return fyVisibility[fyIndex] === false;
    }
    const key = String(fyIndex);
    if (Object.prototype.hasOwnProperty.call(fyVisibility, key)) {
      return fyVisibility[key] === false;
    }
  }
  return false;
}

function isPlaceholderContractorBlock(block) {
  if (!block) return false;
  const appId = String(block.appId || "").trim().toUpperCase();
  if (appId.startsWith("PLACE-COMM-")) return false;
  return isPlaceholderExpense(block.appId, block.description, block.status);
}

/**
 * Pure view-model builder for the monthly contractor context grid.
 */
export function buildMonthlyContractorCostsGridModel({
  monthlyContractors = [],
  availableContractorMonths = [],
  selectedFyIdx = 0,
  selectedContractorId = "",
  selectedYm = "",
  search = "",
  hideZeroRows = false,
  supplierHint = "",
  descriptionHint = "",
  thousandsSeparator = ",",
} = {}) {
  const normalizedMonths = (Array.isArray(availableContractorMonths) ? availableContractorMonths : [])
    .filter((m) => m && m.ym);

  const fyGroups = [];
  if (normalizedMonths.length > 0) {
    const hasExplicitFy = normalizedMonths.some((m) => Number.isInteger(Number(m.fyIndex)) && Number(m.fyIndex) >= 1);
    if (hasExplicitFy) {
      for (const m of normalizedMonths) {
        const fyIndex = Number.isInteger(Number(m.fyIndex)) && Number(m.fyIndex) >= 1 ? Number(m.fyIndex) : 1;
        const lastGroup = fyGroups[fyGroups.length - 1];
        if (lastGroup && lastGroup.fyIndex === fyIndex) {
          lastGroup.months.push(m);
        } else {
          fyGroups.push({
            fyIndex,
            fyLabel: String(m.fyLabel || "").trim(),
            months: [m],
          });
        }
      }
      for (let i = 0; i < fyGroups.length; i++) {
        if (!fyGroups[i].fyLabel) {
          fyGroups[i].fyLabel = deriveFyLabelFromMonths(fyGroups[i].months, fyGroups[i].fyIndex || i + 1);
        }
      }
    } else {
      for (let i = 0; i < normalizedMonths.length; i += 12) {
        const band = normalizedMonths.slice(i, i + 12);
        const fyIndex = Math.floor(i / 12) + 1;
        fyGroups.push({
          fyIndex,
          fyLabel: deriveFyLabelFromMonths(band, fyIndex),
          months: band,
        });
      }
    }
  }

  const maxFyIdx = Math.max(0, fyGroups.length - 1);
  const activeFyIdx = Math.min(Math.max(0, Number(selectedFyIdx) || 0), maxFyIdx);
  const activeFy = fyGroups[activeFyIdx] || { fyIndex: 1, fyLabel: "", months: [] };
  const months = activeFy.months;

  const q = String(search || "").trim().toLowerCase();
  const seenIds = new Set();
  const visibleRows = [];

  for (const c of Array.isArray(monthlyContractors) ? monthlyContractors : []) {
    if (!c || c.isCategoryHeader || c.rowType === "header") continue;
    const id = String(c.outgoingItemUuid || c.name || "").trim();
    const name = String(c.name || "").trim();
    if (!id || !name || seenIds.has(id)) continue;
    seenIds.add(id);

    const categoryName = String(c.categoryName || "").trim();
    if (q) {
      const hay = `${name} ${categoryName}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    const matchScore = supplierHint || descriptionHint
      ? scoreMonthlyContractorMatch(name, supplierHint, descriptionHint)
      : 0;
    const isSelected = Boolean(selectedContractorId && id === selectedContractorId);

    const cells = months.map((m, mIdx) => {
      const blocks = Array.isArray(c.blocksByYm?.[m.ym]) ? c.blocksByYm[m.ym] : [];
      let amount = 0;
      if (c.amountsByYm && Object.prototype.hasOwnProperty.call(c.amountsByYm, m.ym)) {
        amount = ROUND2(Number(c.amountsByYm[m.ym]) || 0);
      } else if (c.rawAllocations?.[activeFy.fyIndex]?.[mIdx] !== undefined) {
        amount = ROUND2(parseMoney(c.rawAllocations[activeFy.fyIndex][mIdx], thousandsSeparator) || 0);
      } else if (c.allocations?.[activeFy.fyIndex]?.[mIdx] !== undefined) {
        amount = ROUND2(parseMoney(c.allocations[activeFy.fyIndex][mIdx], thousandsSeparator) || 0);
      } else if (blocks.length > 0) {
        amount = ROUND2(blocks.reduce((sum, b) => sum + (parseMoney(b?.amount, thousandsSeparator) || 0), 0));
      }

      let hasPlaceholder = false;
      let placeholderTotal = 0;
      let placedBillCount = 0;
      let blocksSum = 0;
      for (const b of blocks) {
        const bAmt = parseMoney(b?.amount, thousandsSeparator) || 0;
        blocksSum = ROUND2(blocksSum + bAmt);
        if (isPlaceholderContractorBlock(b)) {
          hasPlaceholder = true;
          placeholderTotal = ROUND2(placeholderTotal + bAmt);
        } else if (b) {
          placedBillCount += 1;
        }
      }
      // Treat cell-value-only forecasts or positive gaps above existing blocks as forecast placeholders
      if (blocks.length === 0 && amount > 0.004) {
        hasPlaceholder = true;
        placeholderTotal = amount;
      } else if (amount > blocksSum + 0.01) {
        hasPlaceholder = true;
        placeholderTotal = ROUND2(placeholderTotal + (amount - blocksSum));
      }

      const entries = buildContractorMonthDetailEntries({
        blocks,
        amount,
        contractorName: name,
        contractorVat: String(c.vat || "Yes").trim() || "Yes",
        thousandsSeparator,
      });

      return {
        ym: m.ym,
        label: m.label || m.ym,
        isReconciled: Boolean(m.isReconciled),
        amount,
        hasPlaceholder,
        placeholderTotal,
        placedBillCount,
        entries,
      };
    });

    const rowTotal = ROUND2(cells.reduce((sum, cell) => sum + cell.amount, 0));
    const hasAnyActivity = cells.some((cell) => Math.abs(cell.amount) >= 0.005 || cell.hasPlaceholder || cell.placedBillCount > 0);

    if (isHiddenForFy(c.fyVisibility, activeFy.fyIndex) && !isSelected && matchScore < 75 && !hasAnyActivity) {
      continue;
    }

    if (hideZeroRows && Math.abs(rowTotal) < 0.005 && !isSelected && matchScore < 75 && !hasAnyActivity) {
      continue;
    }

    visibleRows.push({
      id,
      name,
      categoryName,
      vat: String(c.vat || "Yes").trim() || "Yes",
      matchScore,
      isSelected,
      cells,
      rowTotal,
    });
  }

  const hasCategories = visibleRows.some((r) => Boolean(r.categoryName));
  const sections = [];
  if (hasCategories) {
    const groupMap = new Map();
    for (const r of visibleRows) {
      const key = r.categoryName || "Other contractors";
      if (!groupMap.has(key)) groupMap.set(key, []);
      groupMap.get(key).push(r);
    }
    for (const [categoryName, rows] of groupMap.entries()) {
      sections.push({ categoryName, rows });
    }
  } else {
    sections.push({ categoryName: "", rows: visibleRows });
  }

  const monthTotals = months.map((_, mIdx) =>
    ROUND2(visibleRows.reduce((sum, r) => sum + (r.cells[mIdx]?.amount || 0), 0))
  );
  const grandTotal = ROUND2(visibleRows.reduce((sum, r) => sum + r.rowTotal, 0));
  const anyPlaceholderVisible = visibleRows.some((r) => r.cells.some((c) => c.hasPlaceholder));
  const anyPlacedBillVisible = visibleRows.some((r) => r.cells.some((c) => c.placedBillCount > 0));

  return {
    fyGroups,
    activeFyIdx,
    activeFy,
    months,
    sections,
    visibleRowCount: visibleRows.length,
    monthTotals,
    grandTotal,
    anyPlaceholderVisible,
    anyPlacedBillVisible,
    selectedYm,
  };
}

function findFyIdxForYm(availableContractorMonths = [], targetYm = "") {
  if (!targetYm) return 0;
  const list = (Array.isArray(availableContractorMonths) ? availableContractorMonths : []).filter((m) => m && m.ym);
  const hasExplicitFy = list.some((m) => Number.isInteger(Number(m.fyIndex)) && Number(m.fyIndex) >= 1);
  if (hasExplicitFy) {
    const seenFy = [];
    for (const m of list) {
      const fyIndex = Number.isInteger(Number(m.fyIndex)) && Number(m.fyIndex) >= 1 ? Number(m.fyIndex) : 1;
      if (seenFy[seenFy.length - 1] !== fyIndex) seenFy.push(fyIndex);
      if (m.ym === targetYm) return seenFy.length - 1;
    }
    return 0;
  }
  const idx = list.findIndex((m) => m.ym === targetYm);
  return idx >= 0 ? Math.floor(idx / 12) : 0;
}

/**
 * Reusable expandable detail panel showing every placed bill and forecast placeholder
 * for a contractor's selected month.
 */
export function ContractorMonthEntriesPanel({
  contractorName = "",
  contractorVat = "Yes",
  activeCell = null,
  currencySymbol = "£",
  thousandsSeparator = ",",
  compact = false,
  onInspectBill = null,
}) {
  if (!activeCell) return null;

  const entries = Array.isArray(activeCell.entries) ? activeCell.entries : [];

  return (
    <div
      data-testid="contractor-month-entries-panel"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "8px",
        maxWidth: compact ? "100%" : "600px",
        width: "100%",
      }}
    >
      {/* Selected month header */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "6px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", minWidth: 0 }}>
          <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0f172a" }}>
            {`${contractorName} · ${activeCell.label || activeCell.ym}`}
          </span>
          <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, color: "#0047AB", fontVariantNumeric: "tabular-nums" }}>
            {formatMoney(activeCell.amount || 0, 2, currencySymbol, thousandsSeparator)}
          </span>
          {activeCell.isReconciled && (
            <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, padding: "1px 6px", borderRadius: "999px", background: "#f1f5f9", color: "#475569", border: "1px solid #cbd5e1" }}>
              Reconciled
            </span>
          )}
        </div>
        <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600 }}>
          {entries.length === 0
            ? "No entries"
            : `${entries.length} ${entries.length === 1 ? "entry" : "entries"}`}
        </span>
      </div>

      {/* Existing bills and placeholders list */}
      {entries.length === 0 ? (
        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", padding: "6px 10px", background: "#ffffff", border: "1px dashed #cbd5e1", borderRadius: "6px" }}>
          {`No existing bills or placeholders in ${activeCell.label || activeCell.ym}.`}
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
          {entries.map((entry) => {
            const stStyle = getContractorEntryStatusStyle(entry.status, entry.isPlaceholder);
            const canInspect = Boolean(!entry.isPlaceholder && entry.appId && typeof onInspectBill === "function");
            const recFmt = formatCompactMonthDate(entry.recDate);
            const dueFmt = formatCompactMonthDate(entry.dueDate);
            const payFmt = formatCompactMonthDate(entry.payDate);
            const primaryText = entry.supplier || entry.description || (entry.isPlaceholder ? "Forecast placeholder" : "Placed bill");
            const secondaryDesc =
              entry.supplier && entry.description && entry.description.toLowerCase() !== entry.supplier.toLowerCase()
                ? entry.description
                : "";
            const hasVatAmount = entry.vatAmount !== null && Number.isFinite(entry.vatAmount);

            return (
              <div
                key={entry.id}
                onClick={(e) => {
                  if (!canInspect) return;
                  e.stopPropagation();
                  onInspectBill(entry, contractorName);
                }}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "flex-start",
                  gap: "10px",
                  padding: "7px 10px",
                  borderRadius: "7px",
                  background: entry.isPlaceholder ? "#fffbeb" : "#ffffff",
                  border: entry.isPlaceholder ? "1px dashed #f59e0b" : "1px solid #cbd5e1",
                  cursor: canInspect ? "pointer" : "default",
                }}
              >
                <div style={{ minWidth: 0, flex: 1, display: "flex", flexDirection: "column", gap: "2px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: entry.isPlaceholder ? "#92400e" : "#0f172a", wordBreak: "break-word" }}>
                      {primaryText}
                    </span>
                    {entry.reference && (
                      <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#334155" }}>
                        {`#${String(entry.reference).replace(/^#/, "")}`}
                      </span>
                    )}
                    <span
                      style={{
                        fontSize: "var(--pma-text-2xs, 9.5px)",
                        fontWeight: 700,
                        padding: "1px 6px",
                        borderRadius: "999px",
                        background: stStyle.background,
                        color: stStyle.color,
                        border: stStyle.border,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {entry.isPlaceholder ? "Forecast placeholder" : entry.isCommission ? "Commission" : entry.status}
                    </span>
                    {entry.hasAttachment && (
                      <span style={{ fontSize: "var(--pma-text-2xs, 9.5px)", fontWeight: 700, padding: "1px 5px", borderRadius: "4px", background: "#f1f5f9", color: "#334155", border: "1px solid #cbd5e1", whiteSpace: "nowrap" }}>
                        Attachment
                      </span>
                    )}
                  </div>

                  {secondaryDesc && (
                    <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", lineHeight: 1.3, wordBreak: "break-word" }}>
                      {secondaryDesc}
                    </div>
                  )}

                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b" }}>
                    {recFmt && <span>{`Rec ${recFmt}`}</span>}
                    {dueFmt && <span>{`Due ${dueFmt}`}</span>}
                    {payFmt && <span style={{ color: "#166534", fontWeight: 600 }}>{`Paid ${payFmt}`}</span>}
                    {entry.accountName && <span>{entry.accountName}</span>}
                    {hasVatAmount ? (
                      <span>{`VAT ${formatMoney(entry.vatAmount, 2, currencySymbol, thousandsSeparator)}`}</span>
                    ) : (
                      <span>{`VAT: ${entry.vat || contractorVat}`}</span>
                    )}
                  </div>
                </div>

                <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "4px", flexShrink: 0 }}>
                  <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: entry.isPlaceholder ? "#92400e" : "#0f172a", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                    {formatMoney(entry.amount, 2, currencySymbol, thousandsSeparator)}
                  </span>
                  {canInspect && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onInspectBill(entry, contractorName);
                      }}
                      style={{
                        background: "none",
                        border: "none",
                        padding: 0,
                        color: "#0047AB",
                        fontSize: "var(--pma-text-xs, 11px)",
                        fontWeight: 700,
                        textDecoration: "underline",
                        cursor: "pointer",
                      }}
                    >
                      Details
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default function MonthlyContractorCostsGrid({
  monthlyContractors = [],
  availableContractorMonths = [],
  selectedContractorId = "",
  selectedYm = "",
  likelyYm = "",
  search = "",
  supplierHint = "",
  descriptionHint = "",
  currencySymbol = "£",
  thousandsSeparator = ",",
  canSelectReconciled = true,
  embedded = false,
  hideZeroRows: propHideZeroRows = undefined,
  onHideZeroRowsChange = null,
  forceTableOnMobile: propForceTableOnMobile = undefined,
  onForceTableOnMobileChange = null,
  hideMobileControlsBar = false,
  onSelectContractor,
  onSelectMonth,
  onSelectCell,
  onInspectBill = null,
}) {
  const mobileViewport = useMobileVisualViewport(true);
  const isMobile = Boolean(mobileViewport);
  const isShortMobile = Boolean(mobileViewport && mobileViewport.height <= 540);
  const isLandscapeWide = Boolean(
    mobileViewport?.isLandscape &&
      (mobileViewport?.width || 0) >= 640 &&
      !mobileViewport?.isKeyboardOpen
  );
  const isMobilePortrait = Boolean(isMobile && !isLandscapeWide);
  const [selectedFyIdx, setSelectedFyIdx] = useState(() =>
    findFyIdxForYm(availableContractorMonths, selectedYm || likelyYm)
  );
  const [internalHideZeroRows, setInternalHideZeroRows] = useState(false);
  const [internalForceTableOnMobile, setInternalForceTableOnMobile] = useState(false);
  const [mobileMonthOffset, setMobileMonthOffset] = useState(0);
  const [collapsedContractorId, setCollapsedContractorId] = useState("");
  const [expandedRowId, setExpandedRowId] = useState("");
  const [mobileEntriesOpenId, setMobileEntriesOpenId] = useState("");

  const hideZeroRows = propHideZeroRows !== undefined ? propHideZeroRows : internalHideZeroRows;
  const setHideZeroRows = (next) => {
    const val = typeof next === "function" ? next(hideZeroRows) : next;
    if (typeof onHideZeroRowsChange === "function") onHideZeroRowsChange(val);
    else setInternalHideZeroRows(val);
  };
  const forceTableOnMobile = propForceTableOnMobile !== undefined ? propForceTableOnMobile : internalForceTableOnMobile;
  const setForceTableOnMobile = (next) => {
    const val = typeof next === "function" ? next(forceTableOnMobile) : next;
    if (typeof onForceTableOnMobileChange === "function") onForceTableOnMobileChange(val);
    else setInternalForceTableOnMobile(val);
  };

  useEffect(() => {
    setCollapsedContractorId("");
    setExpandedRowId("");
    setMobileEntriesOpenId("");
  }, [selectedContractorId, selectedYm]);

  useEffect(() => {
    const anchorYm = selectedYm || likelyYm;
    if (!anchorYm) return;
    const nextIdx = findFyIdxForYm(availableContractorMonths, anchorYm);
    setSelectedFyIdx(nextIdx);
  }, [selectedYm, likelyYm, availableContractorMonths]);

  const model = useMemo(
    () =>
      buildMonthlyContractorCostsGridModel({
        monthlyContractors,
        availableContractorMonths,
        selectedFyIdx,
        selectedContractorId,
        selectedYm,
        search,
        hideZeroRows,
        supplierHint,
        descriptionHint,
        thousandsSeparator,
      }),
    [
      monthlyContractors,
      availableContractorMonths,
      selectedFyIdx,
      selectedContractorId,
      selectedYm,
      search,
      hideZeroRows,
      supplierHint,
      descriptionHint,
      thousandsSeparator,
    ]
  );

  const { fyGroups, activeFyIdx, activeFy, months, sections, visibleRowCount, monthTotals, grandTotal, anyPlaceholderVisible, anyPlacedBillVisible } = model;

  const canGoPrev = activeFyIdx > 0;
  const canGoNext = activeFyIdx < fyGroups.length - 1;

  // Compute focused month pill strip window for mobile cards (4 wide pills on portrait, 5 on landscape)
  const MOBILE_WINDOW = isMobilePortrait ? 4 : 5;
  useEffect(() => {
    const anchorYm = selectedYm || likelyYm;
    if (!anchorYm || months.length === 0) {
      setMobileMonthOffset(0);
      return;
    }
    const idx = months.findIndex((m) => m.ym === anchorYm);
    if (idx >= 0) {
      const maxOff = Math.max(0, months.length - MOBILE_WINDOW);
      setMobileMonthOffset(Math.max(0, Math.min(maxOff, idx - Math.floor(MOBILE_WINDOW / 2))));
    }
  }, [selectedYm, likelyYm, months, MOBILE_WINDOW]);

  const maxMobileOffset = Math.max(0, months.length - MOBILE_WINDOW);
  const mobileMonthsSlice = months.slice(mobileMonthOffset, mobileMonthOffset + MOBILE_WINDOW);
  const useMobileCards = isMobile ? (isLandscapeWide ? forceTableOnMobile : !forceTableOnMobile) : false;

  const resolveActiveCellForRow = (row) => {
    if (!row || !Array.isArray(row.cells) || row.cells.length === 0) return null;
    if (selectedYm) {
      const exact = row.cells.find((c) => c.ym === selectedYm);
      if (exact) return exact;
    }
    if (likelyYm) {
      const likely = row.cells.find((c) => c.ym === likelyYm);
      if (likely) return likely;
    }
    return row.cells.find((c) => (c.entries?.length > 0) || Math.abs(c.amount) >= 0.005) || row.cells[0];
  };

  const isRowExpanded = (row) => {
    if (!row) return false;
    if (expandedRowId && expandedRowId === row.id) return true;
    return Boolean(row.isSelected && collapsedContractorId !== row.id);
  };

  return (
    <div
      data-testid="monthly-contractor-costs-grid"
      style={{ display: "flex", flexDirection: "column", gap: "8px", width: "100%", minWidth: 0 }}
    >
      {/* Top context bar */}
      {isMobilePortrait && useMobileCards ? (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "6px",
            flexWrap: "nowrap",
            padding: "2px 0",
          }}
        >
          {fyGroups.length > 1 ? (
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "1px",
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "7px",
                padding: "2px",
                flexShrink: 0,
              }}
            >
              <button
                type="button"
                aria-label="Previous year"
                disabled={!canGoPrev}
                onClick={() => setSelectedFyIdx((i) => Math.max(0, i - 1))}
                style={{
                  width: "26px",
                  height: "26px",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  border: "none",
                  borderRadius: "5px",
                  background: "transparent",
                  color: canGoPrev ? "#0f172a" : "#cbd5e1",
                  cursor: canGoPrev ? "pointer" : "not-allowed",
                  padding: 0,
                }}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="15 18 9 12 15 6" />
                </svg>
              </button>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB", padding: "0 5px", textAlign: "center", whiteSpace: "nowrap" }}>
                {activeFy.fyLabel}
              </span>
              <button
                type="button"
                aria-label="Next year"
                disabled={!canGoNext}
                onClick={() => setSelectedFyIdx((i) => Math.min(fyGroups.length - 1, i + 1))}
                style={{
                  width: "26px",
                  height: "26px",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  border: "none",
                  borderRadius: "5px",
                  background: "transparent",
                  color: canGoNext ? "#0f172a" : "#cbd5e1",
                  cursor: canGoNext ? "pointer" : "not-allowed",
                  padding: 0,
                }}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="9 18 15 12 9 6" />
                </svg>
              </button>
            </div>
          ) : (
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "6px", padding: "4px 8px", flexShrink: 0, whiteSpace: "nowrap" }}>
              {activeFy.fyLabel}
            </span>
          )}

          {months.length > MOBILE_WINDOW ? (
            <div style={{ display: "inline-flex", alignItems: "center", gap: "3px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "7px", padding: "2px", minWidth: 0 }}>
              <button
                type="button"
                aria-label="Earlier months"
                disabled={mobileMonthOffset <= 0}
                onClick={() => setMobileMonthOffset((o) => Math.max(0, o - 2))}
                style={{ width: "26px", height: "26px", borderRadius: "5px", border: "none", background: "transparent", color: mobileMonthOffset <= 0 ? "#cbd5e1" : "#0f172a", fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, cursor: mobileMonthOffset <= 0 ? "not-allowed" : "pointer", padding: 0, flexShrink: 0 }}
              >
                ‹
              </button>
              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, color: "#334155", whiteSpace: "nowrap", padding: "0 2px" }}>
                {mobileMonthsSlice[0]?.label || ""} – {mobileMonthsSlice[mobileMonthsSlice.length - 1]?.label || ""}
              </span>
              <button
                type="button"
                aria-label="Later months"
                disabled={mobileMonthOffset >= maxMobileOffset}
                onClick={() => setMobileMonthOffset((o) => Math.min(maxMobileOffset, o + 2))}
                style={{ width: "26px", height: "26px", borderRadius: "5px", border: "none", background: "transparent", color: mobileMonthOffset >= maxMobileOffset ? "#cbd5e1" : "#0f172a", fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, cursor: mobileMonthOffset >= maxMobileOffset ? "not-allowed" : "pointer", padding: 0, flexShrink: 0 }}
              >
                ›
              </button>
            </div>
          ) : null}

          {!hideMobileControlsBar && (
            <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
              <button
                type="button"
                onClick={() => setHideZeroRows((v) => !v)}
                style={{
                  padding: "4px 7px",
                  borderRadius: "6px",
                  border: hideZeroRows ? "1px solid #0047AB" : "1px solid #cbd5e1",
                  background: hideZeroRows ? "#eff6ff" : "#ffffff",
                  color: hideZeroRows ? "#0047AB" : "#475569",
                  fontSize: "var(--pma-text-2xs, 10.5px)",
                  fontWeight: 700,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                {hideZeroRows ? `Showing >${currencySymbol}0` : `Hide ${currencySymbol}0`}
              </button>
              <button
                type="button"
                onClick={() => setForceTableOnMobile((v) => !v)}
                style={{
                  padding: "4px 7px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#0047AB",
                  fontSize: "var(--pma-text-2xs, 10.5px)",
                  fontWeight: 700,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                Grid
              </button>
            </div>
          )}
        </div>
      ) : (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "8px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            {fyGroups.length > 1 ? (
              <div
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "2px",
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "7px",
                  padding: "2px",
                }}
              >
                <button
                  type="button"
                  aria-label="Previous year"
                  disabled={!canGoPrev}
                  onClick={() => setSelectedFyIdx((i) => Math.max(0, i - 1))}
                  style={{
                    width: "24px",
                    height: "24px",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    border: "none",
                    borderRadius: "5px",
                    background: "transparent",
                    color: canGoPrev ? "#0f172a" : "#cbd5e1",
                    cursor: canGoPrev ? "pointer" : "not-allowed",
                    padding: 0,
                  }}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <polyline points="15 18 9 12 15 6" />
                  </svg>
                </button>
                <span
                  style={{
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 700,
                    color: "#0047AB",
                    padding: "0 8px",
                    minWidth: "46px",
                    textAlign: "center",
                  }}
                >
                  {activeFy.fyLabel}
                </span>
                <button
                  type="button"
                  aria-label="Next year"
                  disabled={!canGoNext}
                  onClick={() => setSelectedFyIdx((i) => Math.min(fyGroups.length - 1, i + 1))}
                  style={{
                    width: "24px",
                    height: "24px",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    border: "none",
                    borderRadius: "5px",
                    background: "transparent",
                    color: canGoNext ? "#0f172a" : "#cbd5e1",
                    cursor: canGoNext ? "pointer" : "not-allowed",
                    padding: 0,
                  }}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <polyline points="9 18 15 12 9 6" />
                  </svg>
                </button>
              </div>
            ) : (
              <span
                style={{
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 700,
                  color: "#0047AB",
                  background: "#eff6ff",
                  border: "1px solid #bfdbfe",
                  borderRadius: "6px",
                  padding: "3px 8px",
                }}
              >
                {activeFy.fyLabel}
              </span>
            )}
            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
              {useMobileCards ? "Tap a month pill to select contractor and month" : "Tap or click any month entry to assign"}
            </span>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
              <span style={{ width: "10px", height: "10px", borderRadius: "2px", background: "#dbeafe", border: "1.5px solid #0047AB" }} />
              <span>Target</span>
            </span>
            {anyPlaceholderVisible && (
              <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                <span style={{ width: "7px", height: "7px", borderRadius: "50%", background: "#d97706" }} />
                <span>Placeholder</span>
              </span>
            )}
            {anyPlacedBillVisible && (
              <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                <span style={{ width: "7px", height: "7px", borderRadius: "50%", background: "#2563eb" }} />
                <span>Placed bill</span>
              </span>
            )}
            <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
              <span style={{ width: "10px", height: "10px", borderRadius: "2px", background: "#f1f5f9", border: "1px solid #cbd5e1" }} />
              <span>Reconciled</span>
            </span>
            {isMobile && (
              <button
                type="button"
                onClick={() => setForceTableOnMobile((v) => !v)}
                style={{
                  padding: "3px 8px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#0047AB",
                  fontSize: "var(--pma-text-xs, 11px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {useMobileCards ? "Full year grid" : "Card view"}
              </button>
            )}
            <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer", fontWeight: 600, color: "#334155" }}>
              <input
                type="checkbox"
                checked={hideZeroRows}
                onChange={(e) => setHideZeroRows(e.target.checked)}
                style={{ margin: 0, cursor: "pointer" }}
              />
              <span>{`Hide ${currencySymbol}0 rows`}</span>
            </label>
          </div>
        </div>
      )}

      {/* Mobile contractor cards with touch-friendly 5-month pill strip */}
      {months.length === 0 ? (
        <div style={{ padding: "24px 12px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-sm, 12.5px)", border: "1px solid #e2e8f0", borderRadius: "8px", background: "#ffffff" }}>
          No monthly periods available to display.
        </div>
      ) : visibleRowCount === 0 ? (
        <div style={{ padding: "24px 12px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-sm, 12.5px)", border: "1px solid #e2e8f0", borderRadius: "8px", background: "#ffffff" }}>
          No monthly contractors match the current filter.
        </div>
      ) : useMobileCards ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          {!isMobilePortrait && months.length > MOBILE_WINDOW && (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "6px 10px" }}>
              <button
                type="button"
                disabled={mobileMonthOffset <= 0}
                onClick={() => setMobileMonthOffset((o) => Math.max(0, o - 2))}
                style={{ padding: "4px 10px", minHeight: "34px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: mobileMonthOffset <= 0 ? "#cbd5e1" : "#0f172a", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, cursor: mobileMonthOffset <= 0 ? "not-allowed" : "pointer" }}
              >
                ‹ Earlier
              </button>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#334155" }}>
                {mobileMonthsSlice[0]?.label || ""} – {mobileMonthsSlice[mobileMonthsSlice.length - 1]?.label || ""}
              </span>
              <button
                type="button"
                disabled={mobileMonthOffset >= maxMobileOffset}
                onClick={() => setMobileMonthOffset((o) => Math.min(maxMobileOffset, o + 2))}
                style={{ padding: "4px 10px", minHeight: "34px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: mobileMonthOffset >= maxMobileOffset ? "#cbd5e1" : "#0f172a", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, cursor: mobileMonthOffset >= maxMobileOffset ? "not-allowed" : "pointer" }}
              >
                Later ›
              </button>
            </div>
          )}

          {sections.map((section) => (
            <div key={section.categoryName || "__ungrouped"} style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              {section.categoryName && (
                <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, color: "#334155", background: "#f1f5f9", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "5px 10px" }}>
                  {section.categoryName}
                </div>
              )}
              {section.rows.map((row) => {
                const isMatch = row.matchScore >= 75;
                return (
                  <div
                    key={row.id}
                    style={{
                      background: row.isSelected ? "#f0f7ff" : "#ffffff",
                      border: row.isSelected ? "1.5px solid #0047AB" : isMatch ? "1.5px solid #93c5fd" : "1px solid #e2e8f0",
                      borderRadius: "10px",
                      padding: "10px 12px",
                      display: "flex",
                      flexDirection: "column",
                      gap: "8px",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                      <div style={{ minWidth: 0, display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                        <span style={{ fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: row.isSelected ? "#0047AB" : "#0f172a" }}>
                          {row.name}
                        </span>
                        {isMatch && (
                          <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, padding: "1px 6px", borderRadius: "999px", background: "#dbeafe", color: "#1d4ed8", border: "1px solid #93c5fd" }}>
                            Potential match
                          </span>
                        )}
                      </div>
                      <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
                        {formatMoney(row.rowTotal, 0, currencySymbol, thousandsSeparator)}
                      </span>
                    </div>

                    <div style={{ display: "grid", gridTemplateColumns: `repeat(${Math.min(MOBILE_WINDOW, mobileMonthsSlice.length)}, minmax(0, 1fr))`, gap: "5px" }}>
                      {mobileMonthsSlice.map((m) => {
                        const cell = row.cells.find((c) => c.ym === m.ym);
                        if (!cell) return null;
                        const isTargetPill = row.isSelected && cell.ym === selectedYm;
                        const isLikelyPill = Boolean(likelyYm && cell.ym === likelyYm);
                        const canTap = canSelectReconciled || !cell.isReconciled;
                        const isZero = Math.abs(cell.amount) < 0.005;
                        const shortLbl = String(cell.label || cell.ym).split(" ")[0];
                        return (
                          <button
                            key={cell.ym}
                            type="button"
                            disabled={!canTap}
                            onClick={() => canTap && onSelectCell?.(row.id, cell.ym)}
                            style={{
                              minHeight: "58px",
                              padding: "6px 4px",
                              borderRadius: "7px",
                              border: isTargetPill
                                ? "2px solid #0047AB"
                                : isLikelyPill
                                  ? "1.5px solid #16a34a"
                                  : "1px solid #cbd5e1",
                              background: isTargetPill
                                ? "#dbeafe"
                                : isLikelyPill
                                  ? "#f0fdf4"
                                  : cell.isReconciled
                                    ? "#f1f5f9"
                                    : "#f8fafc",
                              color: isTargetPill ? "#0047AB" : "#0f172a",
                              display: "flex",
                              flexDirection: "column",
                              alignItems: "center",
                              justifyContent: "center",
                              gap: "2px",
                              cursor: canTap ? "pointer" : "not-allowed",
                              fontVariantNumeric: "tabular-nums",
                            }}
                          >
                            <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, color: isLikelyPill ? "#15803d" : "#475569" }}>
                              {shortLbl}
                            </span>
                            <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700 }}>
                              {isZero ? "—" : formatMoney(cell.amount, 0, currencySymbol, thousandsSeparator)}
                            </span>
                            {cell.hasPlaceholder ? (
                              <span style={{ fontSize: "var(--pma-text-2xs, 8.5px)", fontWeight: 700, color: "#92400e", background: "#fef3c7", padding: "0 4px", borderRadius: "4px" }}>
                                Est.
                              </span>
                            ) : cell.placedBillCount > 0 ? (
                              <span style={{ fontSize: "var(--pma-text-2xs, 8.5px)", fontWeight: 600, color: "#1d4ed8" }}>
                                {cell.placedBillCount} {cell.placedBillCount === 1 ? "bill" : "bills"}
                              </span>
                            ) : cell.isReconciled ? (
                              <span style={{ fontSize: "var(--pma-text-2xs, 8.5px)", color: "#64748b" }}>Rec</span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>

                    {row.isSelected && (() => {
                      const activeCell = resolveActiveCellForRow(row);
                      if (!isMobilePortrait) {
                        return (
                          <div style={{ paddingTop: "8px", borderTop: "1px solid #e2e8f0" }}>
                            <ContractorMonthEntriesPanel
                              contractorName={row.name}
                              contractorVat={row.vat}
                              activeCell={activeCell}
                              currencySymbol={currencySymbol}
                              thousandsSeparator={thousandsSeparator}
                              compact={true}
                              onInspectBill={onInspectBill}
                            />
                          </div>
                        );
                      }
                      const cellEntries = Array.isArray(activeCell?.entries) ? activeCell.entries : [];
                      const isEntriesOpen = mobileEntriesOpenId === row.id;
                      const summaryText = (() => {
                        if (!activeCell) return "No month selected";
                        if (cellEntries.length === 0) return `${activeCell.label || activeCell.ym}: no entries`;
                        const phCount = cellEntries.filter((e) => e.isPlaceholder).length;
                        const realCount = cellEntries.length - phCount;
                        const parts = [];
                        if (realCount > 0) parts.push(`${realCount} ${realCount === 1 ? "bill" : "bills"}`);
                        if (phCount > 0) parts.push(`${phCount} placeholder${phCount === 1 ? "" : "s"}`);
                        return `${activeCell.label || activeCell.ym}: ${parts.join(", ")} (${formatMoney(activeCell.amount || 0, 0, currencySymbol, thousandsSeparator)})`;
                      })();
                      return (
                        <div style={{ paddingTop: "6px", borderTop: "1px solid #dbeafe", display: "flex", flexDirection: "column", gap: "8px" }}>
                          <button
                            type="button"
                            aria-expanded={isEntriesOpen}
                            onClick={() => setMobileEntriesOpenId((prev) => (prev === row.id ? "" : row.id))}
                            style={{
                              width: "100%",
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: "8px",
                              padding: "6px 9px",
                              borderRadius: "6px",
                              border: "1px solid #bfdbfe",
                              background: "#f8fbff",
                              color: "#1e3a8a",
                              fontSize: "var(--pma-text-xs, 11.5px)",
                              fontWeight: 600,
                              cursor: "pointer",
                              textAlign: "left",
                            }}
                          >
                            <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {summaryText}
                            </span>
                            <span style={{ color: "#0047AB", fontWeight: 700, whiteSpace: "nowrap", flexShrink: 0 }}>
                              {isEntriesOpen ? "Hide entries ▾" : "View entries ▸"}
                            </span>
                          </button>
                          {isEntriesOpen && (
                            <ContractorMonthEntriesPanel
                              contractorName={row.name}
                              contractorVat={row.vat}
                              activeCell={activeCell}
                              currencySymbol={currencySymbol}
                              thousandsSeparator={thousandsSeparator}
                              compact={true}
                              onInspectBill={onInspectBill}
                            />
                          )}
                        </div>
                      );
                    })()}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      ) : (
        <div
          style={{
            overflow: "auto",
            ...(embedded || isShortMobile ? {} : { maxHeight: "380px" }),
            border: "1px solid #cbd5e1",
            borderRadius: "8px",
            background: "#ffffff",
          }}
        >
          <table
            style={{
              width: "100%",
              borderCollapse: "separate",
              borderSpacing: 0,
              fontSize: "var(--pma-text-xs, 11.5px)",
              fontVariantNumeric: "tabular-nums",
            }}
          >
            <thead>
              <tr>
                <th
                  style={{
                    position: "sticky",
                    top: 0,
                    left: 0,
                    zIndex: 4,
                    background: "#0047AB",
                    color: "#ffffff",
                    textAlign: "left",
                    padding: "8px 10px",
                    minWidth: "185px",
                    maxWidth: "230px",
                    borderBottom: "1px solid #003a8c",
                    borderRight: "1px solid rgba(255,255,255,0.22)",
                    fontWeight: 700,
                    whiteSpace: "nowrap",
                  }}
                >
                  Contractor
                </th>
                {months.map((m) => {
                  const isTargetCol = m.ym === selectedYm;
                  const isLikelyCol = Boolean(likelyYm && m.ym === likelyYm);
                  const canClickCol = canSelectReconciled || !m.isReconciled;
                  return (
                    <th
                      key={m.ym}
                      onClick={() => canClickCol && onSelectMonth?.(m.ym)}
                      title={
                        !canClickCol
                          ? `${m.label || m.ym} (reconciled)`
                          : `Select target month ${m.label || m.ym}`
                      }
                      style={{
                        position: "sticky",
                        top: 0,
                        zIndex: 3,
                        background: isTargetCol ? "#1d4ed8" : isLikelyCol ? "#15803d" : "#0047AB",
                        color: "#ffffff",
                        textAlign: "right",
                        padding: "6px 7px",
                        minWidth: "66px",
                        borderBottom: isTargetCol ? "3px solid #93c5fd" : isLikelyCol ? "3px solid #86efac" : "1px solid #003a8c",
                        borderRight: "1px solid rgba(255,255,255,0.12)",
                        fontWeight: 700,
                        whiteSpace: "nowrap",
                        cursor: canClickCol ? "pointer" : "default",
                      }}
                    >
                      <div>{m.label || m.ym}</div>
                      {isLikelyCol && (
                        <div style={{ fontSize: "var(--pma-text-2xs, 8.5px)", fontWeight: 700, opacity: 0.95, marginTop: "1px" }}>
                          Bill month
                        </div>
                      )}
                      {!isLikelyCol && m.isReconciled && (
                        <div style={{ fontSize: "var(--pma-text-2xs, 9px)", fontWeight: 600, opacity: 0.85, marginTop: "1px" }}>
                          Rec
                        </div>
                      )}
                    </th>
                  );
                })}
                <th
                  style={{
                    position: "sticky",
                    top: 0,
                    zIndex: 3,
                    background: "#003d94",
                    color: "#ffffff",
                    textAlign: "right",
                    padding: "8px 9px",
                    minWidth: "76px",
                    borderBottom: "1px solid #003075",
                    fontWeight: 700,
                    whiteSpace: "nowrap",
                  }}
                >
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {sections.map((section) => (
                <React.Fragment key={section.categoryName || "__ungrouped"}>
                  {section.categoryName && (
                    <tr>
                      <td
                        colSpan={months.length + 2}
                        style={{
                          padding: "5px 10px",
                          background: "#f1f5f9",
                          color: "#334155",
                          fontWeight: 700,
                          fontSize: "var(--pma-text-xs, 11px)",
                          borderBottom: "1px solid #cbd5e1",
                          position: "sticky",
                          left: 0,
                        }}
                      >
                        {section.categoryName}
                      </td>
                    </tr>
                  )}
                  {section.rows.map((row) => {
                    const rowExpanded = isRowExpanded(row);
                    const activeCell = rowExpanded ? resolveActiveCellForRow(row) : null;
                    return (
                    <React.Fragment key={row.id}>
                    <tr>
                      <td
                        onClick={() => onSelectContractor?.(row.id)}
                        title={`Select contractor ${row.name}`}
                        style={{
                          position: "sticky",
                          left: 0,
                          zIndex: 2,
                          padding: "7px 10px",
                          background: row.isSelected ? "#eff6ff" : "#ffffff",
                          borderBottom: rowExpanded ? "none" : "1px solid #e2e8f0",
                          borderRight: "1px solid #cbd5e1",
                          minWidth: "185px",
                          maxWidth: "230px",
                          cursor: "pointer",
                          boxShadow: row.isSelected ? "inset 3px 0 0 #0047AB" : "none",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "nowrap", minWidth: 0 }}>
                          <button
                            type="button"
                            aria-label={rowExpanded ? `Hide month details for ${row.name}` : `Show month details for ${row.name}`}
                            aria-expanded={rowExpanded}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (rowExpanded) {
                                if (row.isSelected) setCollapsedContractorId(row.id);
                                if (expandedRowId === row.id) setExpandedRowId("");
                              } else {
                                if (row.isSelected) setCollapsedContractorId("");
                                else setExpandedRowId(row.id);
                              }
                            }}
                            style={{
                              background: "none",
                              border: "none",
                              padding: "0 2px",
                              color: rowExpanded ? "#0047AB" : "#64748b",
                              fontSize: "var(--pma-text-xs, 11px)",
                              cursor: "pointer",
                              flexShrink: 0,
                              lineHeight: 1,
                            }}
                          >
                            {rowExpanded ? "▾" : "▸"}
                          </button>
                          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", minWidth: 0 }}>
                          <span
                            style={{
                              fontWeight: row.isSelected ? 700 : 600,
                              color: row.isSelected ? "#0047AB" : "#0f172a",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {row.name}
                          </span>
                          {row.matchScore >= 75 && (
                            <span
                              style={{
                                fontSize: "var(--pma-text-2xs, 9.5px)",
                                fontWeight: 700,
                                padding: "1px 5px",
                                borderRadius: "999px",
                                background: "#dbeafe",
                                color: "#1d4ed8",
                                border: "1px solid #93c5fd",
                                whiteSpace: "nowrap",
                              }}
                            >
                              Potential match
                            </span>
                          )}
                          </div>
                        </div>
                      </td>
                      {row.cells.map((cell) => {
                        const isTargetCol = cell.ym === selectedYm;
                        const isTargetCell = row.isSelected && isTargetCol;
                        const canClickCell = canSelectReconciled || !cell.isReconciled;
                        const isZero = Math.abs(cell.amount) < 0.005;
                        const displayVal = isZero
                          ? "—"
                          : formatMoney(cell.amount, 0, currencySymbol, thousandsSeparator);

                        const parts = [`${row.name} · ${cell.label}: ${formatMoney(cell.amount, 0, currencySymbol, thousandsSeparator)}`];
                        if (cell.hasPlaceholder) {
                          parts.push(`(includes ${formatMoney(cell.placeholderTotal, 0, currencySymbol, thousandsSeparator)} placeholder)`);
                        } else if (cell.placedBillCount > 0) {
                          parts.push(`(${cell.placedBillCount} ${cell.placedBillCount === 1 ? "bill" : "bills"})`);
                        }
                        if (cell.isReconciled) parts.push("— reconciled");
                        if (canClickCell) parts.push("— click to select");

                        const bg = isTargetCell
                          ? "#dbeafe"
                          : row.isSelected
                            ? "#eff6ff"
                            : isTargetCol
                              ? "#f5f9ff"
                              : cell.isReconciled
                                ? "#f8fafc"
                                : "#ffffff";

                        const color = isTargetCell
                          ? "#0047AB"
                          : isZero
                            ? "#94a3b8"
                            : cell.isReconciled
                              ? "#64748b"
                              : "#0f172a";

                        return (
                          <td
                            key={cell.ym}
                            onClick={() => canClickCell && onSelectCell?.(row.id, cell.ym)}
                            title={parts.join(" ")}
                            style={{
                              padding: "7px 7px",
                              textAlign: "right",
                              background: bg,
                              color,
                              fontWeight: isTargetCell ? 700 : isZero ? 400 : 500,
                              borderBottom: rowExpanded ? "none" : "1px solid #e2e8f0",
                              borderRight: "1px solid #f1f5f9",
                              boxShadow: isTargetCell ? "inset 0 0 0 2px #0047AB" : "none",
                              cursor: canClickCell ? "pointer" : "not-allowed",
                              whiteSpace: "nowrap",
                            }}
                          >
                            <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "flex-end", gap: "3px" }}>
                              {cell.hasPlaceholder && (
                                <span
                                  aria-label="Placeholder entry"
                                  style={{
                                    width: "6px",
                                    height: "6px",
                                    borderRadius: "50%",
                                    background: "#d97706",
                                    flexShrink: 0,
                                  }}
                                />
                              )}
                              {cell.placedBillCount > 0 && (
                                <span
                                  aria-label="Placed bill"
                                  style={{
                                    width: "6px",
                                    height: "6px",
                                    borderRadius: "50%",
                                    background: "#2563eb",
                                    flexShrink: 0,
                                  }}
                                />
                              )}
                              <span>{displayVal}</span>
                            </span>
                          </td>
                        );
                      })}
                      <td
                        style={{
                          padding: "7px 9px",
                          textAlign: "right",
                          fontWeight: 700,
                          color: "#0047AB",
                          background: row.isSelected ? "#eff6ff" : "#fbfcfe",
                          borderBottom: rowExpanded ? "none" : "1px solid #e2e8f0",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {formatMoney(row.rowTotal, 0, currencySymbol, thousandsSeparator)}
                      </td>
                    </tr>
                    {rowExpanded && activeCell && (
                      <tr data-testid="contractor-month-details-drawer">
                        <td
                          colSpan={months.length + 2}
                          style={{
                            padding: 0,
                            background: "#f8fafc",
                            borderTop: "1px solid #dbeafe",
                            borderBottom: "1px solid #cbd5e1",
                          }}
                        >
                          <div
                            style={{
                              position: "sticky",
                              left: 0,
                              padding: "10px 14px",
                              maxWidth: "min(620px, calc(100vw - 48px))",
                              boxSizing: "border-box",
                            }}
                          >
                            <ContractorMonthEntriesPanel
                              contractorName={row.name}
                              contractorVat={row.vat}
                              activeCell={activeCell}
                              currencySymbol={currencySymbol}
                              thousandsSeparator={thousandsSeparator}
                              compact={false}
                              onInspectBill={onInspectBill}
                            />
                          </div>
                        </td>
                      </tr>
                    )}
                    </React.Fragment>
                    );
                  })}
                </React.Fragment>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td
                  style={{
                    position: "sticky",
                    bottom: 0,
                    left: 0,
                    zIndex: 3,
                    padding: "7px 10px",
                    background: "#f8fafc",
                    borderTop: "2px solid #cbd5e1",
                    borderRight: "1px solid #cbd5e1",
                    fontWeight: 700,
                    color: "#0f172a",
                  }}
                >
                  Total
                </td>
                {monthTotals.map((tot, mIdx) => {
                  const m = months[mIdx];
                  const isTargetCol = m.ym === selectedYm;
                  return (
                    <td
                      key={m.ym}
                      style={{
                        position: "sticky",
                        bottom: 0,
                        zIndex: 2,
                        padding: "7px 7px",
                        textAlign: "right",
                        background: isTargetCol ? "#eff6ff" : "#f8fafc",
                        borderTop: "2px solid #cbd5e1",
                        borderRight: "1px solid #e2e8f0",
                        fontWeight: 700,
                        color: "#0f172a",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {formatMoney(tot, 0, currencySymbol, thousandsSeparator)}
                    </td>
                  );
                })}
                <td
                  style={{
                    position: "sticky",
                    bottom: 0,
                    zIndex: 2,
                    padding: "7px 9px",
                    textAlign: "right",
                    background: "#f1f5f9",
                    borderTop: "2px solid #cbd5e1",
                    fontWeight: 800,
                    color: "#0047AB",
                    whiteSpace: "nowrap",
                  }}
                >
                  {formatMoney(grandTotal, 0, currencySymbol, thousandsSeparator)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </div>
  );
}
