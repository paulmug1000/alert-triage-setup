import React, { useState, useEffect, useMemo } from "react";
import Spinner from "../../Spinner";
import { useModalEscape } from "../../../hooks/useModalEscape";
import { useMobileVisualViewport } from "../../../hooks/useMobileVisualViewport";
import { sanitizeSpreadsheetTerms } from "../../../utils/helpers";
import { broadcastClientDataChanged } from "../../../utils/clientDataSync";
import { formatDateDMmmYy } from "../../../utils/cashflowComparisonHelpers";
import { toast } from "../../../utils/toastManager";
import {
  formatReconGBP,
  formatSignedReconGBP,
  round2,
  parseReconNoteParts,
  formatReconCombinedNote,
  txMatchesMappedType,
  getTxSignedAmount,
} from "./reconWorkflowUtils";

export default function ReconTimingShiftDrawer({
  isOpen,
  element,
  targetCol,
  nextCol,
  clientId,
  clientName,
  cashTabSheetId,
  unreconItems = [],
  isAdmin = false,
  isReadOnly = false,
  onClose,
  onSaved,
}) {
  const [mode, setMode] = useState("pin_only"); // pin_only | carry_full | carry_selected
  const [customAmount, setCustomAmount] = useState("");
  const [selectedUnreconIds, setSelectedUnreconIds] = useState(() => new Set());
  const [clientNote, setClientNote] = useState("");
  const [internalNote, setInternalNote] = useState("");
  const [showInternal, setShowInternal] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const mobileViewport = useMobileVisualViewport(Boolean(isOpen && element));
  useModalEscape(Boolean(isOpen), onClose, { isSaving: saving });

  const categoryUnrecon = useMemo(() => {
    if (!element) return [];
    return (unreconItems || []).filter(
      (u) => u && !u.isNonCash && txMatchesMappedType(u, element.mappedItemType)
    );
  }, [unreconItems, element]);

  const settlementImpact = useMemo(() => {
    const sv = element?.settlementVariance;
    if (!sv || !Array.isArray(sv.items) || sv.items.length === 0) return 0;
    return round2(Number(sv.totalCashImpact) || 0);
  }, [element]);

  const targetAdjAtPin = useMemo(() => {
    if (!element) return 0;
    return round2(element.bankActual - element.baseVal);
  }, [element]);

  const fullLinkedCarry = useMemo(() => round2(-targetAdjAtPin), [targetAdjAtPin]);
  const timingOnlyCarry = useMemo(
    () => (Math.abs(targetAdjAtPin - settlementImpact) < 0.05 ? 0 : round2(-(targetAdjAtPin - settlementImpact))),
    [targetAdjAtPin, settlementImpact]
  );

  useEffect(() => {
    if (!isOpen || !element) return;
    setError("");
    const existingCarry = element.outboundCarry || null;
    const compEntry = element.compEntry || null;
    const fallbackNote = parseReconNoteParts(element.adjCell?.note || "");
    const initClient = compEntry?.primaryClientNote || fallbackNote.clientNote || "";
    const initInternal = compEntry?.primaryInternalNote || fallbackNote.internalNote || "";
    setClientNote(initClient);
    setInternalNote(initInternal);
    setShowInternal(Boolean(initInternal));
    setSelectedUnreconIds(new Set());

    if (existingCarry && Math.abs(Number(existingCarry.amount) || 0) >= 0.01) {
      if (existingCarry.offsetMode === "linked") {
        setMode("carry_full");
        setCustomAmount(String(round2(existingCarry.amount)));
      } else {
        setMode("carry_selected");
        setCustomAmount(String(round2(existingCarry.amount)));
      }
    } else {
      setMode("pin_only");
      setCustomAmount(
        String(Math.abs(settlementImpact) >= 0.05 ? timingOnlyCarry : fullLinkedCarry)
      );
    }
  }, [isOpen, element, nextCol, categoryUnrecon, fullLinkedCarry, timingOnlyCarry, settlementImpact]);

  if (!isOpen || !element || !targetCol) return null;

  const targetLabel = targetCol.label || targetCol.monthKey || "this month";
  const nextLabel = nextCol?.label || nextCol?.monthKey || "next month";
  const fmtErr = (msg, fallback) => (isAdmin ? msg || fallback : sanitizeSpreadsheetTerms(msg || fallback));

  const preCloseItems = (element.compEntry?.items || []).filter(
    (it) => it && it.effectMode !== "recon_pin" && !it.supersededByRecon
  );

  const selectedUnreconList = categoryUnrecon.filter((u, idx) =>
    selectedUnreconIds.has(String(u.id ?? `idx_${idx}`))
  );

  const handleToggleUnrecon = (uid) => {
    setSelectedUnreconIds((prev) => {
      const next = new Set(prev);
      if (next.has(uid)) next.delete(uid);
      else next.add(uid);
      const sum = round2(
        categoryUnrecon
          .filter((u, idx) => next.has(String(u.id ?? `idx_${idx}`)))
          .reduce((acc, u) => acc - getTxSignedAmount(u), 0)
      );
      if (next.size > 0) setCustomAmount(String(sum));
      return next;
    });
  };

  const buildSuggestedClientNote = () => {
    if (mode === "pin_only") {
      if (Math.abs(settlementImpact) >= 0.01) {
        return `Actual ${targetLabel} total reconciled (${formatReconGBP(element.bankActual)}), including ${formatSignedReconGBP(settlementImpact)} permanent FX/settlement variance.`;
      }
      return `Actual ${targetLabel} total reconciled to bank (${formatReconGBP(element.bankActual)}).`;
    }
    const carryAmt =
      mode === "carry_full"
        ? (Math.abs(settlementImpact) >= 0.01 ? timingOnlyCarry : fullLinkedCarry)
        : Number(String(customAmount).replace(/[£,\s]/g, "")) || 0;
    return `Timing difference of ${formatSignedReconGBP(carryAmt)} carried from ${targetLabel} into ${nextLabel}.`;
  };

  const buildFormulaSpec = () => {
    if (element.isCombinedTransfer) {
      return {
        kind: "transfer_recon",
        actualAmount: element.bankActual,
        corpBaseRowKey: element.corpBaseRow?.rowKey || "t1_corporation_tax",
        corpAdjRowKey: element.corpAdjRow?.rowKey || "t1_corporation_tax_adjustment",
        vatBaseRowKey: element.vatBaseRow?.rowKey || "t1_vat",
        ...(element.corpBaseRow?.sheetRow ? { corpBaseSheetRow: element.corpBaseRow.sheetRow } : {}),
        ...(element.corpAdjRow?.sheetRow ? { corpAdjSheetRow: element.corpAdjRow.sheetRow } : {}),
        ...(element.vatBaseRow?.sheetRow ? { vatBaseSheetRow: element.vatBaseRow.sheetRow } : {}),
        colIdx: targetCol.colIdx,
        ...(targetCol.colLetter ? { colLetter: targetCol.colLetter } : {}),
        modelledBaseSnapshot: element.baseVal,
      };
    }
    return {
      kind: "single_recon",
      actualAmount: element.bankActual,
      baseRowKey: element.baseRow?.rowKey || "",
      ...(element.baseRow?.sheetRow ? { baseSheetRow: element.baseRow.sheetRow } : {}),
      colIdx: targetCol.colIdx,
      ...(targetCol.colLetter ? { colLetter: targetCol.colLetter } : {}),
      modelledBaseSnapshot: element.baseVal,
    };
  };

  const handleSave = async () => {
    if (isReadOnly || !element.adjRow) return;
    setSaving(true);
    setError("");
    try {
      const combinedNote = formatReconCombinedNote(internalNote, clientNote);
      const targetSpec = buildFormulaSpec();
      const targetRowKey = element.adjRow.rowKey || "";
      const targetSheetRow = element.adjRow.sheetRow || null;

      if (mode === "pin_only" || !nextCol) {
        const resp = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "update_cash_adjustment",
            clientId,
            clientName,
            ...(cashTabSheetId !== undefined && cashTabSheetId !== null ? { cashTabSheetId } : {}),
            rowKey: targetRowKey,
            ...(targetSheetRow ? { sheetRow: targetSheetRow } : {}),
            ...(targetCol.colLetter ? { colLetter: targetCol.colLetter } : {}),
            colIdx: targetCol.colIdx,
            formulaSpec: targetSpec,
            note: combinedNote,
          }),
        });
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok || !json.success) {
          throw new Error(json.error || "Failed to pin category to bank actual.");
        }

        if (element.outboundCarry && nextCol) {
          const clearResp = await fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "apply_cash_future_offset",
              clientName,
              clientId,
              ...(cashTabSheetId !== undefined && cashTabSheetId !== null ? { cashTabSheetId } : {}),
              rowKey: targetRowKey,
              ...(targetSheetRow ? { sheetRow: targetSheetRow } : {}),
              targetColIdx: targetCol.colIdx,
              ...(targetCol.colLetter ? { targetColLetter: targetCol.colLetter } : {}),
              nextColIdx: nextCol.colIdx,
              ...(nextCol.colLetter ? { nextColLetter: nextCol.colLetter } : {}),
              targetPeriodYm: targetCol.monthKey || "",
              nextPeriodYm: nextCol.monthKey || "",
              clearNextOnly: true,
              nextValue: "",
            }),
          });
          const clearJson = await clearResp.json().catch(() => ({}));
          if (!clearResp.ok || clearJson?.success === false) {
            throw new Error(clearJson?.error || "Pinned current month, but failed to clear future carry-over.");
          }
        }
        toast.success(`Pinned ${element.title} to ${formatReconGBP(element.bankActual)}.`);
      } else {
        const isFullAuto = mode === "carry_full" && Math.abs(settlementImpact) < 0.05;
        const carryAmt =
          mode === "carry_full"
            ? (Math.abs(settlementImpact) >= 0.05 ? timingOnlyCarry : fullLinkedCarry)
            : round2(parseFloat(String(customAmount || "0").replace(/[£,\s]/g, "")) || 0);

        const fingerprints =
          selectedUnreconList.length > 0
            ? selectedUnreconList.map((u) => ({
                id: u.id || "",
                date: String(u.date || "").slice(0, 10),
                payee: String(u.payee || "").slice(0, 80),
                amount: getTxSignedAmount(u),
                category: String(u.category || "").slice(0, 60),
              }))
            : undefined;

        const resp = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "apply_cash_future_offset",
            clientName,
            clientId,
            ...(cashTabSheetId !== undefined && cashTabSheetId !== null ? { cashTabSheetId } : {}),
            rowKey: targetRowKey,
            ...(targetSheetRow ? { sheetRow: targetSheetRow } : {}),
            targetColIdx: targetCol.colIdx,
            ...(targetCol.colLetter ? { targetColLetter: targetCol.colLetter } : {}),
            nextColIdx: nextCol.colIdx,
            ...(nextCol.colLetter ? { nextColLetter: nextCol.colLetter } : {}),
            targetPeriodYm: targetCol.monthKey || "",
            nextPeriodYm: nextCol.monthKey || "",
            targetFormulaSpec: targetSpec,
            nextValue: isFullAuto ? undefined : carryAmt,
            ...(isFullAuto
              ? {
                  nextValueSpec: {
                    kind: "linked_offset",
                    sourceRowKey: targetRowKey,
                    targetColIdx: targetCol.colIdx,
                    ...(targetCol.colLetter ? { targetColLetter: targetCol.colLetter } : {}),
                  },
                }
              : {}),
            carryOverAmount: carryAmt,
            offsetMode: isFullAuto ? "linked" : "custom",
            modelledBaseSnapshot: element.baseVal,
            permanentFxImpact: settlementImpact,
            ...(fingerprints ? { unreconciledFingerprints: fingerprints } : {}),
            targetNote: combinedNote,
            nextNote: combinedNote,
          }),
        });
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok || !json.success) {
          throw new Error(json.error || "Failed to apply reconciliation and timing shift.");
        }
        toast.success(`Pinned ${element.title} and carried ${formatSignedReconGBP(carryAmt)} into ${nextLabel}.`);
      }

      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["cash"],
        source: "guided_recon_pin",
      });
      await onSaved?.();
      onClose?.();
    } catch (err) {
      setError(fmtErr(err?.message, "Failed to save reconciliation."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{
      position: "fixed",
      inset: 0,
      ...(mobileViewport
        ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" }
        : {}),
      background: "rgba(15, 23, 42, 0.45)",
      display: "flex",
      justifyContent: "flex-end",
      zIndex: 1020,
    }}>
      <div style={{
        width: "100%",
        maxWidth: "520px",
        background: "#ffffff",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        boxShadow: "-10px 0 30px rgba(15, 23, 42, 0.16)",
      }}>
        <div style={{ padding: "calc(18px + env(safe-area-inset-top, 0px)) max(20px, env(safe-area-inset-right, 0px)) 18px 20px", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px" }}>
          <div>
            <h3 style={{ margin: "0 0 3px", fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
              Reconcile {element.title}
            </h3>
            <p style={{ margin: 0, fontSize: "12px", color: "#64748b" }}>
              {targetLabel}{nextCol ? ` → carry timing differences into ${nextLabel}` : ""}
            </p>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            style={{ background: "none", border: "none", color: "#64748b", fontSize: "18px", cursor: "pointer", padding: "2px 6px" }}
          >
            ✕
          </button>
        </div>

        <div style={{ flex: 1, overflowY: "auto", padding: "18px 20px", display: "flex", flexDirection: "column", gap: "16px" }}>
          {/* Summary cards */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "8px" }}>
            <div style={{ padding: "10px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px" }}>
              <div style={{ fontSize: "11px", color: "#64748b", marginBottom: "2px" }}>Modelled</div>
              <div style={{ fontSize: "14px", fontWeight: "700", color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                {formatReconGBP(element.modelled)}
              </div>
            </div>
            <div style={{ padding: "10px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px" }}>
              <div style={{ fontSize: "11px", color: "#64748b", marginBottom: "2px" }}>Bank actual</div>
              <div style={{ fontSize: "14px", fontWeight: "700", color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                {formatReconGBP(element.bankActual)}
              </div>
            </div>
            <div style={{
              padding: "10px",
              background: Math.abs(element.variance) < 0.05 ? "#f0fdf4" : "#fffbeb",
              border: Math.abs(element.variance) < 0.05 ? "1px solid #bbf7d0" : "1px solid #fde68a",
              borderRadius: "8px",
            }}>
              <div style={{ fontSize: "11px", color: Math.abs(element.variance) < 0.05 ? "#166534" : "#92400e", marginBottom: "2px" }}>
                Variance
              </div>
              <div style={{ fontSize: "14px", fontWeight: "700", color: Math.abs(element.variance) < 0.05 ? "#166534" : "#92400e", fontVariantNumeric: "tabular-nums" }}>
                {formatSignedReconGBP(element.variance)}
              </div>
            </div>
          </div>

          {preCloseItems.length > 0 && (
            <div style={{ padding: "10px 12px", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px", fontSize: "12px", color: "#1e3a8a", lineHeight: 1.45 }}>
              <strong>Forecast accuracy preserved:</strong> pinning to bank actual keeps {preCloseItems.length} pre-close forecast adjustment{preCloseItems.length === 1 ? "" : "s"} in history as superseded rather than deleting them.
            </div>
          )}

          {Math.abs(settlementImpact) >= 0.05 && (
            <div style={{ padding: "10px 12px", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "8px", fontSize: "12px", color: "#92400e", lineHeight: 1.45 }}>
              Permanent FX or fee settlement variance detected: <strong>{formatSignedReconGBP(settlementImpact)}</strong>. This portion is excluded from the suggested timing carry-over.
            </div>
          )}

          {/* 3-mode radio selection */}
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <label style={{ fontSize: "12px", fontWeight: "700", color: "#334155" }}>
              Reconciliation approach
            </label>

            <label style={{
              display: "flex",
              gap: "10px",
              padding: "11px 12px",
              borderRadius: "8px",
              border: mode === "pin_only" ? "1.5px solid #0047AB" : "1px solid #cbd5e1",
              background: mode === "pin_only" ? "#eff6ff" : "#ffffff",
              cursor: "pointer",
            }}>
              <input
                type="radio"
                name="guidedReconMode"
                checked={mode === "pin_only"}
                onChange={() => setMode("pin_only")}
                style={{ marginTop: "2px" }}
              />
              <div>
                <div style={{ fontSize: "13px", fontWeight: "600", color: "#0f172a" }}>
                  Pin to bank actual (permanent variance)
                </div>
                <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                  Records {formatReconGBP(element.bankActual)} as the final actual in {targetLabel} with no carry-over into future months.
                </div>
              </div>
            </label>

            {nextCol && (
              <>
                <label style={{
                  display: "flex",
                  gap: "10px",
                  padding: "11px 12px",
                  borderRadius: "8px",
                  border: mode === "carry_full" ? "1.5px solid #0047AB" : "1px solid #cbd5e1",
                  background: mode === "carry_full" ? "#eff6ff" : "#ffffff",
                  cursor: "pointer",
                }}>
                  <input
                    type="radio"
                    name="guidedReconMode"
                    checked={mode === "carry_full"}
                    onChange={() => setMode("carry_full")}
                    style={{ marginTop: "2px" }}
                  />
                  <div style={{ flex: 1 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", fontSize: "13px", fontWeight: "600", color: "#0f172a" }}>
                      <span>Pin &amp; carry timing difference to {nextLabel}</span>
                      <span style={{ color: "#1d4ed8", fontVariantNumeric: "tabular-nums" }}>
                        {formatSignedReconGBP(Math.abs(settlementImpact) >= 0.05 ? timingOnlyCarry : fullLinkedCarry)}
                      </span>
                    </div>
                    <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                      {Math.abs(settlementImpact) >= 0.05
                        ? `Excludes permanent FX/fee variance and carries the timing gap into ${nextLabel}.`
                        : `Creates a linked reversing carry-over in ${nextLabel} that updates automatically if ${targetLabel} changes.`}
                    </div>
                  </div>
                </label>

                <label style={{
                  display: "flex",
                  gap: "10px",
                  padding: "11px 12px",
                  borderRadius: "8px",
                  border: mode === "carry_selected" ? "1.5px solid #0047AB" : "1px solid #cbd5e1",
                  background: mode === "carry_selected" ? "#eff6ff" : "#ffffff",
                  cursor: "pointer",
                }}>
                  <input
                    type="radio"
                    name="guidedReconMode"
                    checked={mode === "carry_selected"}
                    onChange={() => setMode("carry_selected")}
                    style={{ marginTop: "2px" }}
                  />
                  <div style={{ flex: 1 }}>
                    <div style={{ fontSize: "13px", fontWeight: "600", color: "#0f172a" }}>
                      Pin &amp; carry selected items or custom amount
                    </div>
                    <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                      Choose specific unreconciled statement lines or enter the exact amount shifting into {nextLabel}.
                    </div>
                  </div>
                </label>
              </>
            )}
          </div>

          {mode === "carry_selected" && nextCol && (
            <div style={{ padding: "12px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", display: "flex", flexDirection: "column", gap: "10px" }}>
              {categoryUnrecon.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                  <div style={{ fontSize: "11.5px", fontWeight: "600", color: "#334155" }}>
                    Unreconciled statement lines in this category
                  </div>
                  <div style={{ maxHeight: "150px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "4px" }}>
                    {categoryUnrecon.map((u, idx) => {
                      const uid = String(u.id ?? `idx_${idx}`);
                      const signed = getTxSignedAmount(u);
                      return (
                        <label key={uid} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", padding: "5px 8px", background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "6px", fontSize: "12px", cursor: "pointer" }}>
                          <span style={{ display: "flex", alignItems: "center", gap: "7px", minWidth: 0 }}>
                            <input
                              type="checkbox"
                              checked={selectedUnreconIds.has(uid)}
                              onChange={() => handleToggleUnrecon(uid)}
                            />
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {u.date ? `${formatDateDMmmYy(u.date)} · ` : ""}{u.payee || u.particulars || "Item"}
                            </span>
                          </span>
                          <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: "600", whiteSpace: "nowrap" }}>
                            {formatSignedReconGBP(signed)}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              <div>
                <label style={{ display: "block", fontSize: "11.5px", fontWeight: "600", color: "#334155", marginBottom: "4px" }}>
                  Carry-over amount into {nextLabel}
                </label>
                <input
                  type="text"
                  value={customAmount}
                  onChange={(e) => setCustomAmount(e.target.value)}
                  placeholder="e.g. -2500 or 4000"
                  style={{
                    width: "100%",
                    padding: "7px 10px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    fontSize: "13px",
                    fontVariantNumeric: "tabular-nums",
                    boxSizing: "border-box",
                  }}
                />
              </div>
            </div>
          )}

          {/* Single client-facing note + collapsible internal memo */}
          <div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "4px" }}>
              <label style={{ fontSize: "12px", fontWeight: "700", color: "#334155" }}>
                Client-facing explanation note
              </label>
              <button
                type="button"
                onClick={() => setClientNote(buildSuggestedClientNote())}
                style={{ background: "none", border: "none", color: "#0047AB", fontSize: "11.5px", fontWeight: "600", cursor: "pointer" }}
              >
                Fill suggested note
              </button>
            </div>
            <textarea
              rows={3}
              value={clientNote}
              onChange={(e) => setClientNote(e.target.value)}
              placeholder="Concise explanation visible in Pulse breakdowns..."
              style={{
                width: "100%",
                padding: "8px 10px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                fontSize: "12.5px",
                fontFamily: "inherit",
                boxSizing: "border-box",
              }}
            />
          </div>

          <div>
            <button
              type="button"
              onClick={() => setShowInternal((prev) => !prev)}
              style={{ background: "none", border: "none", color: "#475569", fontSize: "12px", fontWeight: "600", cursor: "pointer", padding: 0 }}
            >
              {showInternal ? "Hide internal team memo ▴" : "Add internal team memo (hidden from client) ▾"}
            </button>
            {showInternal && (
              <textarea
                rows={2}
                value={internalNote}
                onChange={(e) => setInternalNote(e.target.value)}
                placeholder="Private audit memo — never shown in the client portal..."
                style={{
                  width: "100%",
                  marginTop: "6px",
                  padding: "8px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#f8fafc",
                  fontSize: "12px",
                  fontFamily: "inherit",
                  boxSizing: "border-box",
                }}
              />
            )}
          </div>

          {error && (
            <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", fontSize: "12px" }}>
              {error}
            </div>
          )}
        </div>

        <div style={{ padding: "14px max(20px, env(safe-area-inset-right, 0px)) calc(14px + env(safe-area-inset-bottom, 0px)) 20px", borderTop: "1px solid #e2e8f0", display: "flex", justifyContent: "flex-end", gap: "8px" }}>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            style={{
              padding: "8px 14px",
              borderRadius: "7px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#475569",
              fontSize: "13px",
              fontWeight: "600",
              cursor: "pointer",
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving || isReadOnly}
            onClick={handleSave}
            style={{
              padding: "8px 16px",
              borderRadius: "7px",
              border: "none",
              background: "#0047AB",
              color: "#ffffff",
              fontSize: "13px",
              fontWeight: "600",
              cursor: saving || isReadOnly ? "not-allowed" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {saving && <Spinner size={12} color="#ffffff" />}
            <span>Apply reconciliation</span>
          </button>
        </div>
      </div>
    </div>
  );
}
