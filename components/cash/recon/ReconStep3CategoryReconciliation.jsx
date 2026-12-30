import React, { useState, useMemo, useEffect } from "react";
import Spinner from "../../Spinner";
import SalariesBreakdownDrawer from "../../SalariesBreakdownDrawer";
import TaxTransferBreakdownDrawer from "../../TaxTransferBreakdownDrawer";
import CashTimingVatSection from "../../expenses/CashTimingVatSection";
import { buildAlignedComparison, formatDateDMmmYy } from "../../../utils/cashflowComparisonHelpers";
import { computeSplitTaxTransferAllocation } from "../../../utils/cashflowHorizonAndBasisHelper";
import { normalizeEffectiveVatRate } from "../../../utils/outgoingsCashScheduleHelpers";
import { useModalEscape } from "../../../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../../hooks/useMobileVisualViewport";
import { sanitizeSpreadsheetTerms } from "../../../utils/helpers";
import { broadcastClientDataChanged } from "../../../utils/clientDataSync";
import { toast } from "../../../utils/toastManager";
import {
  formatReconGBP,
  formatSignedReconGBP,
  round2,
  buildNextMonthIsoDate,
  txMatchesMappedType,
  getTxSignedAmount,
  parseReconNoteParts,
  formatReconCombinedNote,
} from "./reconWorkflowUtils";

function OverheadScheduleModal({
  isOpen,
  overheadItems = [],
  initialItem = null,
  clientId,
  clientName,
  fyStartYm = "",
  isAdmin = false,
  onClose,
  onSaved,
}) {
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const [selectedUuid, setSelectedUuid] = useState(initialItem?.outgoingItemUuid || overheadItems[0]?.outgoingItemUuid || "");
  const activeItem = useMemo(
    () => overheadItems.find((i) => i.outgoingItemUuid === selectedUuid) || initialItem || null,
    [overheadItems, selectedUuid, initialItem]
  );

  const [mode, setMode] = useState(activeItem?.cashScheduleMode || "follow_pnl");
  const [config, setConfig] = useState(activeItem?.cashScheduleConfig || {});
  const [effVatPct, setEffVatPct] = useState(
    activeItem?.effectiveVatRate !== null && activeItem?.effectiveVatRate !== undefined
      ? String(Math.round(Number(activeItem.effectiveVatRate) * 10000) / 100)
      : ""
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useModalEscape(Boolean(isOpen), onClose, { isSaving: saving });

  useEffect(() => {
    if (!isOpen) return;
    const next = initialItem || overheadItems[0] || null;
    if (next) {
      setSelectedUuid(next.outgoingItemUuid || "");
      setMode(next.cashScheduleMode || "follow_pnl");
      setConfig(next.cashScheduleConfig || {});
      setEffVatPct(
        next.effectiveVatRate !== null && next.effectiveVatRate !== undefined
          ? String(Math.round(Number(next.effectiveVatRate) * 10000) / 100)
          : ""
      );
      setError("");
    }
  }, [isOpen, initialItem, overheadItems]);

  if (!isOpen) return null;

  const handleSelectItem = (uuid) => {
    setSelectedUuid(uuid);
    const next = overheadItems.find((i) => i.outgoingItemUuid === uuid);
    if (next) {
      setMode(next.cashScheduleMode || "follow_pnl");
      setConfig(next.cashScheduleConfig || {});
      setEffVatPct(
        next.effectiveVatRate !== null && next.effectiveVatRate !== undefined
          ? String(Math.round(Number(next.effectiveVatRate) * 10000) / 100)
          : ""
      );
    }
  };

  const handleSave = async () => {
    if (!activeItem) return;
    setSaving(true);
    setError("");
    try {
      let resolvedRate = null;
      if (String(effVatPct).trim() !== "") {
        const pct = Number(String(effVatPct).replace(/%/g, "").trim());
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
          throw new Error("Effective VAT rate must be between 0 and 100%.");
        }
        resolvedRate = normalizeEffectiveVatRate(pct / 100);
      }
      const resp = await fetch("/api/portal/update-expense-category", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          ...(activeItem.outgoingItemUuid ? { outgoingItemUuid: activeItem.outgoingItemUuid } : {}),
          ...(activeItem.sheetRow != null ? { sheetRow: activeItem.sheetRow } : {}),
          category: activeItem.category,
          vat: activeItem.vat || "No",
          deliveryPct: activeItem.deliveryPct || "0%",
          cashScheduleMode: mode,
          cashScheduleConfig: config,
          effectiveVatRate: resolvedRate,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json?.success) {
        throw new Error(json?.error || "Failed to save payment schedule.");
      }
      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["outgoings", "cash"],
        source: "guided_recon_overhead_schedule",
      });
      toast.success(`Updated payment schedule for "${activeItem.category}".`);
      await onSaved?.();
      onClose?.();
    } catch (err) {
      const msg = err?.message || "Failed to save payment schedule.";
      setError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ position: "fixed", overscrollBehavior: "contain", inset: 0, ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}), background: "rgba(15, 23, 42, 0.45)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1030, padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16), boxSizing: "border-box" }}>
      <div style={{ width: "100%", maxWidth: "560px", maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)", overflowY: "auto", background: "#ffffff", borderRadius: "12px", padding: "20px 22px", boxShadow: "0 20px 30px rgba(15, 23, 42, 0.18)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px" }}>
          <h4 style={{ margin: 0, fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
            Configure overhead payment schedule
          </h4>
          <button type="button" disabled={saving} onClick={onClose} style={{ background: "none", border: "none", fontSize: "16px", color: "#64748b", cursor: "pointer" }}>
            ✕
          </button>
        </div>

        <label style={{ display: "block", fontSize: "12px", fontWeight: "600", color: "#334155", marginBottom: "4px" }}>
          Overhead line
        </label>
        <select
          value={selectedUuid}
          onChange={(e) => handleSelectItem(e.target.value)}
          style={{ width: "100%", padding: "7px 10px", marginBottom: "14px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", background: "#ffffff" }}
        >
          {overheadItems.map((it) => (
            <option key={it.outgoingItemUuid || it.category} value={it.outgoingItemUuid || ""}>
              {it.category}{it.cashScheduleMode && it.cashScheduleMode !== "follow_pnl" ? ` (${it.cashScheduleMode})` : ""}
            </option>
          ))}
        </select>

        {activeItem && (
          <CashTimingVatSection
            vatApplicable={activeItem.vat || "No"}
            cashScheduleMode={mode}
            cashScheduleConfig={config}
            effectiveVatPctInput={effVatPct}
            fyStartYm={fyStartYm}
            defaultExpanded
            onChangeMode={setMode}
            onChangeConfig={setConfig}
            onChangeEffectiveVatPct={setEffVatPct}
          />
        )}

        {error && (
          <div style={{ marginTop: "12px", padding: "8px 10px", borderRadius: "6px", background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", fontSize: "12px" }}>
            {error}
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "16px" }}>
          <button type="button" disabled={saving} onClick={onClose} style={{ padding: "7px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "12.5px", fontWeight: "600", cursor: "pointer" }}>
            Cancel
          </button>
          <button type="button" disabled={saving || !activeItem} onClick={handleSave} style={{ padding: "7px 16px", borderRadius: "6px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "12.5px", fontWeight: "600", cursor: saving ? "wait" : "pointer" }}>
            {saving ? "Saving..." : "Save schedule"}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function ReconStep3CategoryReconciliation({
  clientId,
  clientName,
  reconData,
  categories = [],
  targetCol,
  nextCol,
  bankTxns = [],
  taxBreakdown = null,
  canViewSalaries = true,
  isAdmin = false,
  isReadOnly = false,
  onOpenTimingDrawer,
  onOpenAdjustmentsDrawer,
  onReconRefresh,
  onBack,
  onContinue,
}) {
  const [showInactive, setShowInactive] = useState(false);
  const [expandedId, setExpandedId] = useState(null);
  const [staffOpen, setStaffOpen] = useState(false);
  const [taxTxnsOpen, setTaxTxnsOpen] = useState(false);
  const [applyingSalariesNote, setApplyingSalariesNote] = useState(false);
  const [pinningAll, setPinningAll] = useState(false);
  const [shiftingId, setShiftingId] = useState("");
  const [customShiftDates, setCustomShiftDates] = useState({});
  const [scheduleModalOpen, setScheduleModalOpen] = useState(false);
  const [splitTransferModal, setSplitTransferModal] = useState(null);
  const mobileViewport = useMobileVisualViewport(Boolean(splitTransferModal));
  const [savingSplit, setSavingSplit] = useState(false);

  useModalEscape(Boolean(splitTransferModal), () => setSplitTransferModal(null), { isSaving: savingSplit });

  const visibleCategories = useMemo(() => {
    const filtered = canViewSalaries
      ? categories
      : categories.filter((c) => c.mappedItemType !== "salaries" && c.mappedItemType !== "dividends");
    return filtered;
  }, [categories, canViewSalaries]);

  const activeCategories = useMemo(
    () => visibleCategories.filter((c) => !c.isZeroActivity),
    [visibleCategories]
  );
  const inactiveCategories = useMemo(
    () => visibleCategories.filter((c) => c.isZeroActivity),
    [visibleCategories]
  );
  const varianceCategories = useMemo(
    () => activeCategories.filter((c) => !c.isMatched),
    [activeCategories]
  );

  const overheadItems = useMemo(
    () => (Array.isArray(reconData?.overheadScheduleItems) ? reconData.overheadScheduleItems : []),
    [reconData?.overheadScheduleItems]
  );

  const defaultNextDate = useMemo(
    () => buildNextMonthIsoDate(nextCol?.monthKey, 15),
    [nextCol?.monthKey]
  );

  const fmtErr = (msg, fallback) => (isAdmin ? msg || fallback : sanitizeSpreadsheetTerms(msg || fallback));

  const handlePinAllVariances = async () => {
    if (isReadOnly || !targetCol || varianceCategories.length === 0) return;
    setPinningAll(true);
    try {
      const adjustments = [];
      for (const el of varianceCategories) {
        if (!el.adjRow) continue;
        const spec = el.isCombinedTransfer
          ? {
              kind: "transfer_recon",
              actualAmount: el.bankActual,
              corpBaseRowKey: el.corpBaseRow?.rowKey || "t1_corporation_tax",
              corpAdjRowKey: el.corpAdjRow?.rowKey || "t1_corporation_tax_adjustment",
              vatBaseRowKey: el.vatBaseRow?.rowKey || "t1_vat",
              ...(el.corpBaseRow?.sheetRow ? { corpBaseSheetRow: el.corpBaseRow.sheetRow } : {}),
              ...(el.corpAdjRow?.sheetRow ? { corpAdjSheetRow: el.corpAdjRow.sheetRow } : {}),
              ...(el.vatBaseRow?.sheetRow ? { vatBaseSheetRow: el.vatBaseRow.sheetRow } : {}),
              colIdx: targetCol.colIdx,
              ...(targetCol.colLetter ? { colLetter: targetCol.colLetter } : {}),
              modelledBaseSnapshot: el.baseVal,
            }
          : {
              kind: "single_recon",
              actualAmount: el.bankActual,
              baseRowKey: el.baseRow?.rowKey || "",
              ...(el.baseRow?.sheetRow ? { baseSheetRow: el.baseRow.sheetRow } : {}),
              colIdx: targetCol.colIdx,
              ...(targetCol.colLetter ? { colLetter: targetCol.colLetter } : {}),
              modelledBaseSnapshot: el.baseVal,
            };
        adjustments.push({
          rowKey: el.adjRow.rowKey || "",
          ...(el.adjRow.sheetRow ? { sheetRow: el.adjRow.sheetRow } : {}),
          formulaSpec: spec,
        });
      }
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "batch_match_cashflow_actuals",
          clientId,
          clientName,
          cashTabSheetId: reconData?.cashTabSheetId,
          colIdx: targetCol.colIdx,
          ...(targetCol.colLetter ? { colLetter: targetCol.colLetter } : {}),
          adjustments,
          resolvedRows: [],
          resolvedRowKeys: [],
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to pin remaining variances.");
      }
      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["cash"],
        source: "guided_recon_batch_pin",
      });
      toast.success(`Pinned ${adjustments.length} categor${adjustments.length === 1 ? "y" : "ies"} to bank actuals.`);
      await onReconRefresh?.();
    } catch (err) {
      toast.error(fmtErr(err?.message, "Failed to pin remaining variances."));
    } finally {
      setPinningAll(false);
    }
  };

  const handleShiftExpectedDate = async (entityType, entityUuid, targetPaymentDate, label) => {
    if (isReadOnly || !entityUuid || !targetPaymentDate) return;
    setShiftingId(entityUuid);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "shift_recon_job_item_timing",
          clientId,
          clientName,
          entityType,
          entityUuid,
          targetPaymentDate,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to move expected payment date.");
      }
      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["jobs", "invoices", "direct-costs", "cash"],
        source: "guided_recon_item_timing",
      });
      toast.success(`Moved expected payment date for ${label} to ${formatDateDMmmYy(targetPaymentDate) || targetPaymentDate}.`);
      await onReconRefresh?.();
    } catch (err) {
      toast.error(fmtErr(err?.message, "Failed to move expected payment date."));
    } finally {
      setShiftingId("");
    }
  };

  const handleApplySalariesNote = async (noteText) => {
    const salEl = visibleCategories.find((c) => c.mappedItemType === "salaries");
    if (!salEl?.adjRow || !noteText || isReadOnly) return;
    setApplyingSalariesNote(true);
    try {
      const existingInternal =
        salEl.compEntry?.primaryInternalNote ||
        parseReconNoteParts(salEl.adjCell?.note || "").internalNote ||
        "";
      const combinedNote = formatReconCombinedNote(existingInternal, noteText);
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_cash_cell_note",
          clientId,
          clientName,
          cashTabSheetId: reconData?.cashTabSheetId,
          rowKey: salEl.adjRow.rowKey || "",
          ...(salEl.adjRow.sheetRow ? { sheetRow: salEl.adjRow.sheetRow } : {}),
          colIdx: targetCol.colIdx,
          note: combinedNote,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) throw new Error(json.error || "Failed to apply salaries note.");
      toast.success("Salaries explanation note saved.");
      await onReconRefresh?.();
    } catch (err) {
      toast.error(fmtErr(err?.message, "Failed to apply salaries note."));
    } finally {
      setApplyingSalariesNote(false);
    }
  };

  const openSplitTransfer = (el) => {
    const tIdx = (reconData?.selectedCols || []).findIndex((c) => c.colIdx === targetCol?.colIdx);
    const numOf = (c) => (c?.numVal !== undefined && c?.numVal !== null ? Number(c.numVal) : 0);
    const corpBaseVal = numOf(el.corpBaseRow?.cells?.[tIdx]);
    const vatBaseVal = numOf(el.vatBaseRow?.cells?.[tIdx]);
    setSplitTransferModal({
      el,
      mode: Math.abs(el.bankActual) < 0.05 ? "missed" : "corp_first",
      corpBaseVal,
      vatBaseVal,
      deferToNextMonth: Boolean(nextCol && Math.abs(el.bankActual) < 0.05),
    });
  };

  const handleSaveSplitTransfer = async () => {
    if (!splitTransferModal || isReadOnly) return;
    setSavingSplit(true);
    try {
      const { el, mode, corpBaseVal, vatBaseVal, deferToNextMonth } = splitTransferModal;
      const alloc = computeSplitTaxTransferAllocation({
        transferActual: el.bankActual,
        corpCurrentTotal: corpBaseVal,
        vatCurrentTotal: vatBaseVal,
        mode,
      });
      const corpCarry = deferToNextMonth ? alloc.corpSuggestedCarryOver : 0;
      const vatCarry = deferToNextMonth ? alloc.vatSuggestedCarryOver : 0;
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply_split_tax_transfer_recon",
          clientId,
          clientName,
          cashTabSheetId: reconData?.cashTabSheetId,
          targetColIdx: targetCol.colIdx,
          ...(targetCol.colLetter ? { targetColLetter: targetCol.colLetter } : {}),
          ...(nextCol ? { nextColIdx: nextCol.colIdx, nextColLetter: nextCol.colLetter } : {}),
          targetPeriodYm: targetCol.monthKey || "",
          nextPeriodYm: nextCol?.monthKey || "",
          corpBaseRowKey: el.corpBaseRow?.rowKey || "t1_corporation_tax",
          ...(el.corpBaseRow?.sheetRow ? { corpBaseSheetRow: el.corpBaseRow.sheetRow } : {}),
          corpAdjRowKey: el.corpAdjRow?.rowKey || "t1_corporation_tax_adjustment",
          ...(el.corpAdjRow?.sheetRow ? { corpAdjSheetRow: el.corpAdjRow.sheetRow } : {}),
          vatBaseRowKey: el.vatBaseRow?.rowKey || "t1_vat",
          ...(el.vatBaseRow?.sheetRow ? { vatBaseSheetRow: el.vatBaseRow.sheetRow } : {}),
          vatAdjRowKey: el.vatAdjRow?.rowKey || "t1_vat_adjustment",
          ...(el.vatAdjRow?.sheetRow ? { vatAdjSheetRow: el.vatAdjRow.sheetRow } : {}),
          corpBaseSnapshot: corpBaseVal,
          vatBaseSnapshot: vatBaseVal,
          corpActualAmount: alloc.corpActual,
          vatActualAmount: alloc.vatActual,
          deferToNextMonth: Boolean(deferToNextMonth && nextCol),
          corpCarryOverAmount: corpCarry,
          vatCarryOverAmount: vatCarry,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to apply split tax transfer reconciliation.");
      }
      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["cash"],
        source: "guided_recon_split_transfer",
      });
      setSplitTransferModal(null);
      toast.success("Split tax transfer reconciliation applied.");
      await onReconRefresh?.();
    } catch (err) {
      toast.error(fmtErr(err?.message, "Failed to apply split tax transfer reconciliation."));
    } finally {
      setSavingSplit(false);
    }
  };

  const renderExpandedBreakdown = (el) => {
    if (el.mappedItemType === "confirmed_cash" || el.mappedItemType === "direct_costs") {
      const isRev = el.mappedItemType === "confirmed_cash";
      const bankItems = isRev
        ? reconData?.revenueBreakdown?.bankItems || []
        : reconData?.directCostsBreakdown?.bankItems || [];
      const pulseItems = isRev
        ? reconData?.revenueBreakdown?.pulseInvoices || []
        : reconData?.directCostsBreakdown?.pulseDirectCosts || [];
      const aligned = buildAlignedComparison(bankItems, pulseItems, {
        type: isRev ? "revenue" : "direct_costs",
      });
      const unmatchedPulse = Array.isArray(aligned?.unmatchedPulse) ? aligned.unmatchedPulse : [];
      const unmatchedBank = Array.isArray(aligned?.unmatchedBank) ? aligned.unmatchedBank : [];

      return (
        <div style={{ padding: "14px 16px", background: "#f8fafc", borderTop: "1px solid #e2e8f0", display: "grid", gridTemplateColumns: "1fr 1fr", gap: "14px" }}>
          <div>
            <div style={{ fontSize: "12px", fontWeight: "700", color: "#0f172a", marginBottom: "8px" }}>
              Unmatched Pulse {isRev ? "invoices" : "direct costs"} ({unmatchedPulse.length})
            </div>
            {unmatchedPulse.length === 0 ? (
              <div style={{ fontSize: "12px", color: "#64748b" }}>No unmatched Pulse items for this month.</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                {unmatchedPulse.map((p, idx) => {
                  const uuid = isRev ? p.invoiceUuid : p.expenseUuid;
                  const draftDate = customShiftDates[uuid] || defaultNextDate;
                  const label = [p.client, p.job, p.ref].filter(Boolean).join(" · ") || "Item";
                  return (
                    <div key={uuid || idx} style={{ padding: "8px 10px", background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "7px", fontSize: "12px" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", gap: "8px" }}>
                        <span style={{ fontWeight: "600", color: "#0f172a" }}>{label}</span>
                        <span style={{ fontWeight: "700", fontVariantNumeric: "tabular-nums" }}>{p.amount}</span>
                      </div>
                      <div style={{ fontSize: "11px", color: "#64748b", marginTop: "2px" }}>
                        Expected: {formatDateDMmmYy(p.expDate) || "—"} · Status: {p.status || "Unpaid"}
                      </div>
                      {!isReadOnly && p.isEditableTiming && uuid && nextCol && (
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", marginTop: "7px", flexWrap: "wrap" }}>
                          <input
                            type="date"
                            value={draftDate}
                            onChange={(e) => setCustomShiftDates((prev) => ({ ...prev, [uuid]: e.target.value }))}
                            style={{ padding: "3px 6px", fontSize: "11.5px", border: "1px solid #cbd5e1", borderRadius: "5px" }}
                          />
                          <button
                            type="button"
                            disabled={shiftingId === uuid}
                            onClick={() => handleShiftExpectedDate(isRev ? "invoice" : "direct_cost", uuid, draftDate, label)}
                            style={{
                              padding: "4px 9px",
                              borderRadius: "5px",
                              border: "1px solid #bfdbfe",
                              background: "#eff6ff",
                              color: "#1d4ed8",
                              fontSize: "11px",
                              fontWeight: "600",
                              cursor: shiftingId === uuid ? "wait" : "pointer",
                            }}
                          >
                            {shiftingId === uuid ? "Moving..." : `Move expected date to ${(nextCol.label || "next month").split(" ")[0]}`}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div>
            <div style={{ fontSize: "12px", fontWeight: "700", color: "#0f172a", marginBottom: "8px" }}>
              Unmatched bank items ({unmatchedBank.length})
            </div>
            {unmatchedBank.length === 0 ? (
              <div style={{ fontSize: "12px", color: "#64748b" }}>All bank items in this category matched Pulse.</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                {unmatchedBank.map((b, idx) => {
                  return (
                    <div key={idx} style={{ padding: "8px 10px", background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "7px", fontSize: "12px" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", gap: "8px" }}>
                        <span style={{ fontWeight: "600", color: "#0f172a" }}>{b.payee || b.particulars || "Bank item"}</span>
                        <span style={{ fontWeight: "700", fontVariantNumeric: "tabular-nums" }}>{b.inAmt || b.outAmt || formatReconGBP(0)}</span>
                      </div>
                      <div style={{ fontSize: "11px", color: "#64748b", marginTop: "2px" }}>
                        {formatDateDMmmYy(b.date) || "—"}{b.ref ? ` · Ref: ${b.ref}` : ""}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      );
    }

    if (el.mappedItemType === "other_expenses") {
      const catTxns = (bankTxns || []).filter((t) => txMatchesMappedType(t, "other_expenses"));
      return (
        <div style={{ padding: "14px 16px", background: "#f8fafc", borderTop: "1px solid #e2e8f0", display: "flex", flexDirection: "column", gap: "10px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            <div style={{ fontSize: "12px", color: "#334155" }}>
              Spotted an annual insurance policy or quarterly rent spike? Set its cash payment schedule so future months forecast accurately automatically.
            </div>
            {!isReadOnly && overheadItems.length > 0 && (
              <button
                type="button"
                onClick={() => setScheduleModalOpen(true)}
                style={{
                  padding: "5px 11px",
                  borderRadius: "6px",
                  border: "1px solid #bfdbfe",
                  background: "#eff6ff",
                  color: "#1d4ed8",
                  fontSize: "11.5px",
                  fontWeight: "600",
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                Configure payment schedule
              </button>
            )}
          </div>
          <div style={{ maxHeight: "180px", overflowY: "auto", background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "7px" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
              <tbody>
                {catTxns.slice(0, 30).map((tx, idx) => {
                  const isSplit = String(tx.category || "").trim().toLowerCase() === "[split]" && Array.isArray(tx.splits);
                  const matchedLegs = isSplit
                    ? tx.splits.filter((l) => String(l?.cash_category || "").trim().toLowerCase() === "outgoings")
                    : [];
                  const displayAmt = matchedLegs.length > 0
                    ? matchedLegs.reduce((s, l) => s + (Number(l?.gross_amount) || 0), 0)
                    : getTxSignedAmount(tx);
                  return (
                    <tr key={idx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                      <td style={{ padding: "5px 9px", whiteSpace: "nowrap", color: "#64748b" }}>{formatDateDMmmYy(tx.date) || "—"}</td>
                      <td style={{ padding: "5px 9px", fontWeight: "500", color: "#0f172a" }}>
                        {tx.payee || tx.particulars || "Expense"}
                        {matchedLegs.length > 0 && (
                          <span style={{ marginLeft: "6px", fontSize: "11px", fontWeight: "400", color: "#64748b" }}>
                            (part of {formatSignedReconGBP(getTxSignedAmount(tx))} split)
                          </span>
                        )}
                      </td>
                      <td style={{ padding: "5px 9px", textAlign: "right", fontVariantNumeric: "tabular-nums", fontWeight: "600" }}>
                        {formatSignedReconGBP(displayAmt)}
                      </td>
                    </tr>
                  );
                })}
                {catTxns.length === 0 && (
                  <tr>
                    <td colSpan={3} style={{ padding: "12px", textAlign: "center", color: "#64748b" }}>No overhead bank transactions this month.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      );
    }

    if (el.mappedItemType === "salaries" && canViewSalaries) {
      return (
        <SalariesBreakdownDrawer
          cashflowComparisons={reconData?.cashflowComparisons || []}
          salariesProfitShare={reconData?.salariesProfitShare || null}
          salariesBaseVal={el.baseVal}
          salariesAdjVal={el.adjVal}
          salariesPulseTotalVal={el.modelled}
          liveCategoryTotals={reconData?.categoryTotals || null}
          staffPayrollBreakdown={reconData?.staffPayrollBreakdown || []}
          bankTxns={bankTxns}
          generatedSalariesNote={reconData?.generatedSalariesNote || ""}
          isReadOnly={isReadOnly}
          staffBreakdownOpen={staffOpen}
          onToggleStaffBreakdown={() => setStaffOpen((p) => !p)}
          onClose={() => setExpandedId(null)}
          onApplySalariesNote={handleApplySalariesNote}
          applyingSalariesNote={applyingSalariesNote}
          compact
        />
      );
    }

    if (el.isCombinedTransfer) {
      return (
        <TaxTransferBreakdownDrawer
          taxBreakdown={taxBreakdown}
          onClose={() => setExpandedId(null)}
          txnsListOpen={taxTxnsOpen}
          onToggleTxnsList={() => setTaxTxnsOpen((p) => !p)}
          compact
        />
      );
    }

    if (el.mappedItemType === "contractors") {
      const bankItems = reconData?.contractorsBreakdown?.bankItems || [];
      const pulseItems = reconData?.contractorsBreakdown?.pulseContractors || [];
      const aligned = buildAlignedComparison(bankItems, pulseItems, { type: "contractors" });
      const contractorRows = [
        ...(aligned?.matchedPairs || []).map((mp) => {
          const b0 = Array.isArray(mp.bank) ? mp.bank[0] : mp.bank;
          const p0 = Array.isArray(mp.pulse) ? mp.pulse[0] : mp.pulse;
          return {
            bankPayee: b0?.payee || b0?.particulars || "—",
            bankAmt: b0?.outAmt || b0?.inAmt || formatReconGBP(mp.bankTotal),
            pulseVendor: p0?.vendor || p0?.description || "—",
            pulseAmt: p0?.amount || formatReconGBP(mp.pulseTotal),
          };
        }),
        ...(aligned?.unmatchedBank || []).map((b) => ({
          bankPayee: b?.payee || b?.particulars || "—",
          bankAmt: b?.outAmt || b?.inAmt || "—",
          pulseVendor: "—",
          pulseAmt: "—",
        })),
        ...(aligned?.unmatchedPulse || []).map((p) => ({
          bankPayee: "—",
          bankAmt: "—",
          pulseVendor: p?.vendor || p?.description || "—",
          pulseAmt: p?.amount || "—",
        })),
      ];
      return (
        <div style={{ padding: "12px 16px", background: "#f8fafc", borderTop: "1px solid #e2e8f0" }}>
          <div style={{ fontSize: "12px", fontWeight: "700", color: "#0f172a", marginBottom: "8px" }}>
            Contractors alignment ({contractorRows.length} rows)
          </div>
          <div style={{ maxHeight: "200px", overflowY: "auto", background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "7px" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
              <thead>
                <tr style={{ background: "#f1f5f9", textAlign: "left" }}>
                  <th style={{ padding: "6px 8px" }}>Bank payee</th>
                  <th style={{ padding: "6px 8px", textAlign: "right" }}>Bank</th>
                  <th style={{ padding: "6px 8px" }}>Pulse contractor</th>
                  <th style={{ padding: "6px 8px", textAlign: "right" }}>Pulse</th>
                </tr>
              </thead>
              <tbody>
                {contractorRows.length === 0 ? (
                  <tr>
                    <td colSpan={4} style={{ padding: "10px 8px", textAlign: "center", color: "#64748b" }}>
                      No contractor items for this month.
                    </td>
                  </tr>
                ) : (
                  contractorRows.map((r, idx) => (
                    <tr key={idx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                      <td style={{ padding: "5px 8px" }}>{r.bankPayee}</td>
                      <td style={{ padding: "5px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{r.bankAmt}</td>
                      <td style={{ padding: "5px 8px" }}>{r.pulseVendor}</td>
                      <td style={{ padding: "5px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{r.pulseAmt}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      );
    }

    const catTxns = (bankTxns || []).filter((t) => txMatchesMappedType(t, el.mappedItemType));
    return (
      <div style={{ padding: "12px 16px", background: "#f8fafc", borderTop: "1px solid #e2e8f0", fontSize: "12px" }}>
        {catTxns.length === 0 ? (
          <span style={{ color: "#64748b" }}>No bank transactions recorded in this category for this month.</span>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
            {catTxns.slice(0, 20).map((tx, idx) => {
              const targetCat = String(el.bankCategory || el.title || "").trim().toLowerCase();
              const isSplit = String(tx.category || "").trim().toLowerCase() === "[split]" && Array.isArray(tx.splits);
              const matchedLegs = isSplit
                ? tx.splits.filter((l) => String(l?.cash_category || "").trim().toLowerCase() === targetCat)
                : [];
              const displayAmt = matchedLegs.length > 0
                ? matchedLegs.reduce((s, l) => s + (Number(l?.gross_amount) || 0), 0)
                : getTxSignedAmount(tx);
              return (
                <div key={idx} style={{ display: "flex", justifyContent: "space-between", padding: "4px 8px", background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "5px" }}>
                  <span>
                    {tx.date ? `${formatDateDMmmYy(tx.date)} · ` : ""}{tx.payee || tx.particulars || "Transaction"}
                    {matchedLegs.length > 0 && (
                      <span style={{ marginLeft: "6px", fontSize: "11px", color: "#64748b" }}>
                        (part of {formatSignedReconGBP(getTxSignedAmount(tx))} split)
                      </span>
                    )}
                  </span>
                  <span style={{ fontWeight: "600", fontVariantNumeric: "tabular-nums" }}>{formatSignedReconGBP(displayAmt)}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const renderCategoryRow = (el) => {
    const isExpanded = expandedId === el.id;
    const statusBadge =
      el.status === "reconciled"
        ? { label: "Reconciled", bg: "#dcfce7", color: "#166534", border: "#86efac" }
        : el.status === "matched"
          ? { label: "Matched", bg: "#f0fdf4", color: "#15803d", border: "#bbf7d0" }
          : { label: "Variance", bg: "#fef2f2", color: "#991b1b", border: "#fecaca" };
    const stackCount = Number(el.compEntry?.totalStackCount) || 0;

    return (
      <div key={el.id} style={{ borderBottom: "1px solid #e2e8f0" }}>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(200px, 1.8fr) 115px 115px 115px 105px minmax(220px, 1.4fr)",
            alignItems: "center",
            gap: "10px",
            padding: "11px 14px",
            background: "#ffffff",
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "3px", minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: "7px", flexWrap: "wrap" }}>
              <span style={{ fontSize: "13px", fontWeight: "600", color: "#0f172a" }}>{el.title}</span>
              {el.inboundCarry && (
                <span style={{ padding: "1px 6px", borderRadius: "999px", background: "#fef3c7", color: "#92400e", fontSize: "10px", fontWeight: "600" }}>
                  Incl. {formatSignedReconGBP(el.inboundCarry.amount)} carry-over
                </span>
              )}
              {el.outboundCarry && (
                <span style={{ padding: "1px 6px", borderRadius: "999px", background: "#e0e7ff", color: "#3730a3", fontSize: "10px", fontWeight: "600" }}>
                  {formatSignedReconGBP(el.outboundCarry.amount)} → {(nextCol?.label || "next").split(" ")[0]}
                </span>
              )}
            </div>
            {el.settlementVariance?.items?.length > 0 && Math.abs(el.settlementVariance.totalCashImpact || 0) >= 0.05 && (
              <span style={{ fontSize: "11px", color: "#b45309" }}>
                Includes {formatSignedReconGBP(el.settlementVariance.totalCashImpact)} FX / fee settlement variance
              </span>
            )}
          </div>

          <div style={{ textAlign: "right", fontSize: "12.5px", fontVariantNumeric: "tabular-nums", color: "#334155" }}>
            {formatReconGBP(el.modelled)}
          </div>
          <div style={{ textAlign: "right", fontSize: "12.5px", fontVariantNumeric: "tabular-nums", fontWeight: "600", color: "#0f172a" }}>
            {formatReconGBP(el.bankActual)}
          </div>
          <div style={{
            textAlign: "right",
            fontSize: "12.5px",
            fontVariantNumeric: "tabular-nums",
            fontWeight: "700",
            color: Math.abs(el.variance) < 0.05 ? "#15803d" : "#991b1b",
          }}>
            {Math.abs(el.variance) < 0.05 ? formatReconGBP(0) : formatSignedReconGBP(el.variance)}
          </div>
          <div style={{ textAlign: "center" }}>
            <span style={{
              display: "inline-block",
              padding: "2px 8px",
              borderRadius: "999px",
              fontSize: "11px",
              fontWeight: "600",
              background: statusBadge.bg,
              color: statusBadge.color,
              border: `1px solid ${statusBadge.border}`,
            }}>
              {statusBadge.label}
            </span>
          </div>

          <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: "6px", flexWrap: "wrap" }}>
            {!isReadOnly && (
              el.isCombinedTransfer ? (
                <button
                  type="button"
                  onClick={() => openSplitTransfer(el)}
                  style={{
                    padding: "4px 9px",
                    borderRadius: "6px",
                    border: "1px solid #bfdbfe",
                    background: "#eff6ff",
                    color: "#1d4ed8",
                    fontSize: "11.5px",
                    fontWeight: "600",
                    cursor: "pointer",
                  }}
                >
                  Split transfer
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => onOpenTimingDrawer?.(el)}
                  style={{
                    padding: "4px 9px",
                    borderRadius: "6px",
                    border: el.isMatched ? "1px solid #cbd5e1" : "1px solid #0047AB",
                    background: el.isMatched ? "#ffffff" : "#0047AB",
                    color: el.isMatched ? "#334155" : "#ffffff",
                    fontSize: "11.5px",
                    fontWeight: "600",
                    cursor: "pointer",
                  }}
                >
                  {el.isMatched ? "Edit / carry" : "Reconcile"}
                </button>
              )
            )}
            {stackCount > 0 && onOpenAdjustmentsDrawer && (
              <button
                type="button"
                onClick={() => onOpenAdjustmentsDrawer(el.composableKey)}
                style={{
                  padding: "4px 8px",
                  borderRadius: "6px",
                  border: "1px solid #c7d2fe",
                  background: "#eef2ff",
                  color: "#3730a3",
                  fontSize: "11px",
                  fontWeight: "600",
                  cursor: "pointer",
                }}
              >
                {stackCount} item{stackCount === 1 ? "" : "s"}
              </button>
            )}
            <button
              type="button"
              onClick={() => setExpandedId(isExpanded ? null : el.id)}
              style={{
                padding: "4px 8px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#f8fafc",
                color: "#334155",
                fontSize: "11.5px",
                fontWeight: "600",
                cursor: "pointer",
              }}
            >
              {isExpanded ? "Hide ▴" : "Inspect ▾"}
            </button>
          </div>
        </div>

        {isExpanded && renderExpandedBreakdown(el)}
      </div>
    );
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
      <div style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "12px",
        padding: "14px 16px",
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        gap: "12px",
        flexWrap: "wrap",
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: "14px", fontSize: "12.5px", color: "#334155", flexWrap: "wrap" }}>
          <span>
            Active categories: <strong>{activeCategories.length}</strong>
          </span>
          <span style={{ color: varianceCategories.length > 0 ? "#991b1b" : "#15803d", fontWeight: "600" }}>
            {varianceCategories.length} variance{varianceCategories.length === 1 ? "" : "s"} remaining
          </span>
        </div>
        {!isReadOnly && varianceCategories.length > 0 && (
          <button
            type="button"
            disabled={pinningAll}
            onClick={handlePinAllVariances}
            style={{
              padding: "6px 13px",
              borderRadius: "7px",
              border: "none",
              background: "#0047AB",
              color: "#ffffff",
              fontSize: "12px",
              fontWeight: "600",
              cursor: pinningAll ? "wait" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {pinningAll && <Spinner size={12} color="#ffffff" />}
            <span>Pin all remaining variances ({varianceCategories.length})</span>
          </button>
        )}
      </div>

      <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "12px", overflow: "hidden" }}>
        <div style={{
          display: "grid",
          gridTemplateColumns: "minmax(200px, 1.8fr) 115px 115px 115px 105px minmax(220px, 1.4fr)",
          gap: "10px",
          padding: "9px 14px",
          background: "#f8fafc",
          borderBottom: "1px solid #e2e8f0",
          fontSize: "11.5px",
          fontWeight: "700",
          color: "#475569",
        }}>
          <div>Category</div>
          <div style={{ textAlign: "right" }}>Modelled</div>
          <div style={{ textAlign: "right" }}>Bank actual</div>
          <div style={{ textAlign: "right" }}>Variance</div>
          <div style={{ textAlign: "center" }}>Status</div>
          <div style={{ textAlign: "right" }}>Actions</div>
        </div>

        {activeCategories.map(renderCategoryRow)}

        {inactiveCategories.length > 0 && (
          <div>
            <button
              type="button"
              onClick={() => setShowInactive((p) => !p)}
              style={{
                width: "100%",
                padding: "9px 14px",
                background: "#f8fafc",
                border: "none",
                borderBottom: showInactive ? "1px solid #e2e8f0" : "none",
                color: "#475569",
                fontSize: "12px",
                fontWeight: "600",
                textAlign: "left",
                cursor: "pointer",
              }}
            >
              {showInactive
                ? `Hide ${inactiveCategories.length} inactive categor${inactiveCategories.length === 1 ? "y" : "ies"} (${formatReconGBP(0)}) ▴`
                : `Show ${inactiveCategories.length} inactive categor${inactiveCategories.length === 1 ? "y" : "ies"} (${formatReconGBP(0)}) ▾`}
            </button>
            {showInactive && inactiveCategories.map(renderCategoryRow)}
          </div>
        )}
      </div>

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <button
          type="button"
          onClick={onBack}
          style={{
            padding: "8px 14px",
            background: "#ffffff",
            color: "#334155",
            border: "1px solid #cbd5e1",
            borderRadius: "8px",
            fontSize: "13px",
            fontWeight: "600",
            cursor: "pointer",
          }}
        >
          Back to categorise transactions
        </button>
        <button
          type="button"
          onClick={onContinue}
          style={{
            padding: "9px 18px",
            background: "#0047AB",
            color: "#ffffff",
            border: "none",
            borderRadius: "8px",
            fontSize: "13px",
            fontWeight: "600",
            cursor: "pointer",
          }}
        >
          Continue to finalise &amp; close
        </button>
      </div>

      <OverheadScheduleModal
        isOpen={scheduleModalOpen}
        overheadItems={overheadItems}
        clientId={clientId}
        clientName={clientName}
        isAdmin={isAdmin}
        onClose={() => setScheduleModalOpen(false)}
        onSaved={onReconRefresh}
      />

      {splitTransferModal && (() => {
        const splitVp = mobileViewport;
        return (
        <div style={{ position: "fixed", inset: 0, ...(splitVp ? { top: `${splitVp.offsetTop}px`, height: `${splitVp.height}px`, bottom: "auto" } : {}), background: "rgba(15, 23, 42, 0.45)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1030, padding: getSafeAreaOverlayPadding(splitVp, 8, 16), boxSizing: "border-box", overscrollBehavior: "contain" }}>
          <div onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)} style={{ width: "100%", maxWidth: "480px", maxHeight: splitVp ? "100%" : "min(90dvh, 100%)", overflowY: "auto", WebkitOverflowScrolling: "touch", background: "#ffffff", borderRadius: "12px", padding: "20px 22px", boxShadow: "0 20px 30px rgba(15, 23, 42, 0.18)" }}>
            <h4 style={{ margin: "0 0 6px", fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
              Split tax transfer reconciliation
            </h4>
            <p style={{ margin: "0 0 14px", fontSize: "12.5px", color: "#64748b" }}>
              Bank transfers total: <strong>{formatReconGBP(splitTransferModal.el.bankActual)}</strong>
            </p>
            <div style={{ display: "flex", flexDirection: "column", gap: "6px", marginBottom: "12px", fontSize: "12.5px" }}>
              {[
                { id: "corp_first", label: "Allocate to corporation tax first, remainder to VAT" },
                { id: "vat_first", label: "Allocate to VAT first, remainder to corporation tax" },
                { id: "missed", label: `Missed transfer (${formatReconGBP(0)} actual for both)` },
              ].map((opt) => (
                <label key={opt.id} style={{ display: "flex", alignItems: "center", gap: "8px", padding: "8px 10px", border: "1px solid #cbd5e1", borderRadius: "7px", cursor: "pointer" }}>
                  <input
                    type="radio"
                    checked={splitTransferModal.mode === opt.id}
                    onChange={() => setSplitTransferModal((prev) => ({ ...prev, mode: opt.id }))}
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>
            {nextCol && (
              <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12.5px", marginBottom: "14px", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={splitTransferModal.deferToNextMonth}
                  onChange={(e) => setSplitTransferModal((prev) => ({ ...prev, deferToNextMonth: e.target.checked }))}
                />
                <span>Carry unallocated balance into {nextCol.label}</span>
              </label>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button type="button" disabled={savingSplit} onClick={() => setSplitTransferModal(null)} style={{ padding: "7px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "12.5px", fontWeight: "600", cursor: "pointer" }}>
                Cancel
              </button>
              <button type="button" disabled={savingSplit} onClick={handleSaveSplitTransfer} style={{ padding: "7px 16px", borderRadius: "6px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "12.5px", fontWeight: "600", cursor: savingSplit ? "wait" : "pointer" }}>
                {savingSplit ? "Applying..." : "Apply split reconciliation"}
              </button>
            </div>
          </div>
        </div>
        );
      })()}
    </div>
  );
}
