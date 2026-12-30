import React, { useState, useMemo, useEffect } from "react";
import Spinner from "../../Spinner";
import { useModalEscape } from "../../../hooks/useModalEscape";
import { useMobileVisualViewport, getSafeAreaOverlayPadding } from "../../../hooks/useMobileVisualViewport";
import { formatDateDMmmYy } from "../../../utils/cashflowComparisonHelpers";
import { sanitizeSpreadsheetTerms } from "../../../utils/helpers";
import { toast } from "../../../utils/toastManager";
import {
  VALID_RECON_CATEGORIES,
  formatSignedReconGBP,
  getTxSignedAmount,
  round2,
} from "./reconWorkflowUtils";

function makeLegUid() {
  return `leg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

export default function ReconSplitTransactionModal({
  isOpen,
  tx,
  clientId,
  clientName,
  monthKey,
  plOptions = [],
  canViewSalaries = true,
  isAdmin = false,
  isReadOnly = false,
  onClose,
  onSaved,
}) {
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const parentSigned = useMemo(() => getTxSignedAmount(tx), [tx]);
  const defaultDir = parentSigned > 0 ? "inflow" : "outflow";
  const isUnrec = tx?._kind === "unreconciled" || tx?.isReconciled === false;
  const availableCategories = useMemo(
    () =>
      canViewSalaries
        ? VALID_RECON_CATEGORIES
        : VALID_RECON_CATEGORIES.filter((c) => c !== "Salaries" && c !== "Dividends"),
    [canViewSalaries]
  );

  const [legs, setLegs] = useState([]);
  const [saveAsRule, setSaveAsRule] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useModalEscape(Boolean(isOpen), onClose, { isSaving: saving });

  useEffect(() => {
    if (!isOpen || !tx) return;
    setError("");
    setSaveAsRule(false);
    const existing = Array.isArray(tx.splits) && tx.splits.length >= 2 ? tx.splits : null;
    if (existing) {
      setLegs(
        existing.map((s) => {
          const g = Number(s.gross_amount ?? s.grossAmount) || 0;
          return {
            uid: s.id || makeLegUid(),
            mode: "fixed",
            direction: g > 0 ? "inflow" : "outflow",
            value: String(Math.abs(g)),
            cashCategory: s.cash_category || s.cashCategory || "Outgoings",
            plCategory: s.pl_category || s.plCategory || "",
            vatApplies: String(s.vat_applies || s.vatApplies || "No") === "Yes" ? "Yes" : "No",
            note: s.note || "",
          };
        })
      );
      return;
    }
    const baseCat =
      tx.category && tx.category !== "[Split]" && availableCategories.includes(tx.category)
        ? tx.category
        : defaultDir === "inflow"
          ? "Revenue"
          : "Outgoings";
    const secondCat =
      defaultDir === "inflow"
        ? "Outgoings"
        : availableCategories.includes("Dividends") && baseCat === "Salaries"
          ? "Dividends"
          : availableCategories[0] || "Outgoings";
    setLegs([
      {
        uid: makeLegUid(),
        mode: "fixed",
        direction: defaultDir,
        value: String(round2(Math.abs(parentSigned) / 2)),
        cashCategory: baseCat,
        plCategory: tx.plCategory || "",
        vatApplies: tx.vatApplies === "Yes" ? "Yes" : "No",
        note: "",
      },
      {
        uid: makeLegUid(),
        mode: "remainder",
        direction: defaultDir,
        value: "",
        cashCategory: secondCat,
        plCategory: "",
        vatApplies: "No",
        note: "",
      },
    ]);
  }, [isOpen, tx, parentSigned, defaultDir, availableCategories]);

  const computedLegs = useMemo(() => {
    let allocated = 0;
    const remIdx = legs.findIndex((l) => l.mode === "remainder");
    const staged = legs.map((l) => {
      if (l.mode === "remainder") return { ...l, signedGross: 0 };
      const rawNum = Math.abs(parseFloat(String(l.value || "").replace(/[£$€%,\s]/g, "")) || 0);
      if (l.mode === "percent") {
        const g = round2(parentSigned * (rawNum / 100));
        allocated = round2(allocated + g);
        return { ...l, signedGross: g };
      }
      const g = round2((l.direction === "inflow" ? 1 : -1) * rawNum);
      allocated = round2(allocated + g);
      return { ...l, signedGross: g };
    });
    if (remIdx !== -1) {
      staged[remIdx].signedGross = round2(parentSigned - allocated);
    }
    const totalAllocated = round2(staged.reduce((s, l) => s + l.signedGross, 0));
    const remaining = round2(parentSigned - totalAllocated);
    return { staged, totalAllocated, remaining };
  }, [legs, parentSigned]);

  if (!isOpen || !tx) return null;

  const fmtErr = (msg, fallback) =>
    isAdmin ? String(msg || fallback) : sanitizeSpreadsheetTerms(String(msg || fallback));

  const updateLeg = (uid, patch) => {
    setLegs((prev) =>
      prev.map((l) => {
        if (l.uid === uid) return { ...l, ...patch };
        if (patch.mode === "remainder" && l.mode === "remainder") {
          return { ...l, mode: "fixed", value: "0" };
        }
        return l;
      })
    );
  };

  const addLeg = () => {
    if (legs.length >= 20) return;
    setLegs((prev) => [
      ...prev,
      {
        uid: makeLegUid(),
        mode: prev.some((l) => l.mode === "remainder") ? "fixed" : "remainder",
        direction: defaultDir,
        value: prev.some((l) => l.mode === "remainder") ? "0" : "",
        cashCategory: defaultDir === "inflow" ? "Revenue" : "Outgoings",
        plCategory: "",
        vatApplies: "No",
        note: "",
      },
    ]);
  };

  const removeLeg = (uid) => {
    if (legs.length <= 2) return;
    setLegs((prev) => prev.filter((l) => l.uid !== uid));
  };

  const isBalanced = Math.abs(computedLegs.remaining) < 0.005;
  const hasAllAmounts = computedLegs.staged.every((l) => Math.abs(l.signedGross) >= 0.005 && l.cashCategory);
  const canSubmit = !isReadOnly && !saving && legs.length >= 2 && isBalanced && hasAllAmounts;
  const hasExistingSplit = Array.isArray(tx.splits) && tx.splits.length >= 2 && Boolean(tx.bankReconItemId);
  const hasRestrictedLeg = Array.isArray(tx?.splits) && tx.splits.some(
    (s) => s?.isRestricted || ["Salaries", "Dividends"].includes(s?.cash_category || s?.cashCategory)
  );
  const canClearSplit = Boolean(hasExistingSplit && !isReadOnly && (canViewSalaries || !hasRestrictedLeg));

  const handleSave = async () => {
    if (!canSubmit) return;
    setSaving(true);
    setError("");
    try {
      const payloadSplits = computedLegs.staged.map((l) => ({
        cash_category: l.cashCategory,
        pl_category: l.cashCategory === "Outgoings" ? l.plCategory || "" : "",
        vat_applies: l.vatApplies === "Yes" ? "Yes" : "No",
        gross_amount: l.signedGross,
        note: l.note || "",
      }));

      const expectedTx = {
        date: tx.date || "",
        payee: tx.payee || "",
        outAmount: tx.outAmount ?? "",
        inAmount: tx.inAmount ?? "",
        accountName: tx.accountName || "",
        reference: tx.reference || "",
      };

      const resp = await fetch("/api/pma/bank-recon-rules-and-splits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_item_splits",
          clientId,
          clientName,
          monthKey,
          itemType: isUnrec ? "unreconciled" : "reconciled",
          bankReconItemId: tx.bankReconItemId || "",
          rowNum: tx.rowNum ?? null,
          expectedTx,
          splits: payloadSplits,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to save split transaction.");
      }

      let ruleSavedOk = true;
      let ruleErrorMsg = "";
      if (saveAsRule && String(tx.payee || "").trim()) {
        const templateLegs = legs.map((l) => ({
          allocationMode: l.mode,
          ...(l.mode !== "remainder"
            ? { value: Math.abs(parseFloat(String(l.value || "").replace(/[£$€%,\s]/g, "")) || 0) }
            : {}),
          direction: l.direction,
          cashCategory: l.cashCategory,
          plCategory: l.cashCategory === "Outgoings" ? l.plCategory || "" : "",
          vatApplies: l.vatApplies === "Yes" ? "Yes" : "No",
          note: l.note || "",
        }));
        try {
          const ruleResp = await fetch("/api/pma/bank-recon-rules-and-splits", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "save_rule",
              clientId,
              clientName,
              rule: {
                rule_name: `${String(tx.payee).trim().slice(0, 48)} split`,
                priority: 50,
                direction: parentSigned > 0 ? "inflow" : "outflow",
                payee_match_mode: "contains",
                payee_pattern: String(tx.payee).trim(),
                action_mode: "split",
                split_template: templateLegs,
              },
            }),
          });
          const ruleJson = await ruleResp.json().catch(() => ({}));
          if (!ruleResp.ok || !ruleJson?.success) {
            ruleSavedOk = false;
            ruleErrorMsg = fmtErr(ruleJson?.error, "Recurring rule could not be saved.");
          }
        } catch (ruleErr) {
          ruleSavedOk = false;
          ruleErrorMsg = fmtErr(ruleErr?.message, "Recurring rule could not be saved.");
        }
      }

      if (saveAsRule && String(tx.payee || "").trim() && !ruleSavedOk) {
        toast.warning(`Saved split transaction, but recurring rule failed: ${ruleErrorMsg}`);
      } else {
        toast.success(
          saveAsRule && String(tx.payee || "").trim()
            ? "Saved split transaction and recurring rule."
            : "Saved split transaction."
        );
      }
      onClose?.();
      Promise.resolve(onSaved?.()).catch(() => {});
    } catch (err) {
      setError(fmtErr(err?.message, "Failed to save split transaction."));
    } finally {
      setSaving(false);
    }
  };

  const handleClear = async () => {
    if (!canClearSplit) return;
    setSaving(true);
    setError("");
    try {
      const resp = await fetch("/api/pma/bank-recon-rules-and-splits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "clear_item_splits",
          clientId,
          clientName,
          monthKey,
          itemType: isUnrec ? "unreconciled" : "reconciled",
          bankReconItemId: tx.bankReconItemId || "",
          rowNum: tx.rowNum ?? null,
          expectedTx: {
            date: tx.date || "",
            payee: tx.payee || "",
            outAmount: tx.outAmount ?? "",
            inAmount: tx.inAmount ?? "",
            accountName: tx.accountName || "",
            reference: tx.reference || "",
          },
          fallbackCategory: parentSigned > 0 ? "Revenue" : "Outgoings",
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to clear split transaction.");
      }
      toast.success("Cleared split allocation.");
      onClose?.();
      Promise.resolve(onSaved?.()).catch(() => {});
    } catch (err) {
      setError(fmtErr(err?.message, "Failed to clear split transaction."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ position: "fixed", overscrollBehavior: "contain", inset: 0, ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}), background: "rgba(15, 23, 42, 0.45)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1040, padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16), boxSizing: "border-box" }}>
      <div style={{ width: "100%", maxWidth: "780px", maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)", overflowY: "auto", background: "#ffffff", borderRadius: "12px", padding: "20px 22px", boxShadow: "0 20px 30px rgba(15, 23, 42, 0.2)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", marginBottom: "14px" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
              Split bank transaction
            </h3>
            <div style={{ marginTop: "4px", fontSize: "12.5px", color: "#475569" }}>
              {formatDateDMmmYy(tx.date) || "—"} · <strong>{tx.payee || tx.particulars || "Transaction"}</strong>
              {tx.reference ? ` · Ref: ${tx.reference}` : ""} · Total:{" "}
              <strong style={{ color: parentSigned >= 0 ? "#166534" : "#0f172a" }}>
                {formatSignedReconGBP(parentSigned)}
              </strong>
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            style={{ background: "none", border: "none", fontSize: "16px", color: "#64748b", cursor: "pointer" }}
          >
            ✕
          </button>
        </div>

        <div style={{ overflowX: "auto" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: "8px", minWidth: "660px" }}>
          {computedLegs.staged.map((leg, idx) => (
            <div
              key={leg.uid}
              style={{
                display: "grid",
                gridTemplateColumns: "92px 66px 104px minmax(120px, 1fr) minmax(110px, 1fr) 64px 28px",
                gap: "6px",
                alignItems: "center",
                padding: "8px",
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: "8px",
              }}
            >
              <select
                value={leg.mode}
                disabled={isReadOnly || saving}
                onChange={(e) => updateLeg(leg.uid, { mode: e.target.value })}
                style={{ minWidth: 0, padding: "5px 6px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", background: "#ffffff" }}
              >
                <option value="fixed">Fixed (£)</option>
                <option value="percent">Percent (%)</option>
                <option value="remainder">Remainder</option>
              </select>

              <select
                value={leg.direction}
                disabled={isReadOnly || saving || leg.mode === "remainder" || leg.mode === "percent"}
                onChange={(e) => updateLeg(leg.uid, { direction: e.target.value })}
                style={{ minWidth: 0, padding: "5px 6px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", background: "#ffffff" }}
              >
                <option value="outflow">Out</option>
                <option value="inflow">In</option>
              </select>

              {leg.mode === "remainder" ? (
                <div style={{ padding: "5px 8px", borderRadius: "6px", background: "#e2e8f0", fontSize: "12px", fontWeight: "600", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                  {formatSignedReconGBP(leg.signedGross)}
                </div>
              ) : (
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  disabled={isReadOnly || saving}
                  value={leg.value}
                  onChange={(e) => updateLeg(leg.uid, { value: e.target.value })}
                  placeholder={leg.mode === "percent" ? "%" : "0.00"}
                  style={{ minWidth: 0, width: "100%", padding: "5px 7px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", textAlign: "right", boxSizing: "border-box" }}
                />
              )}

              <select
                value={leg.cashCategory}
                disabled={isReadOnly || saving}
                onChange={(e) => updateLeg(leg.uid, { cashCategory: e.target.value })}
                style={{ minWidth: 0, padding: "5px 6px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", background: "#ffffff" }}
              >
                {availableCategories.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>

              {leg.cashCategory === "Outgoings" && plOptions.length > 0 ? (
                <div style={{ display: "flex", flexDirection: "column", gap: "4px", minWidth: 0 }}>
                  <select
                    value={leg.plCategory}
                    disabled={isReadOnly || saving}
                    onChange={(e) => updateLeg(leg.uid, { plCategory: e.target.value })}
                    style={{ minWidth: 0, padding: "5px 6px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", background: "#ffffff" }}
                  >
                    <option value="">P&amp;L category...</option>
                    {plOptions.map((o) => (
                      <option key={o} value={o}>
                        {o}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    disabled={isReadOnly || saving}
                    value={leg.note}
                    onChange={(e) => updateLeg(leg.uid, { note: e.target.value })}
                    placeholder={`Note (optional)`}
                    style={{ minWidth: 0, width: "100%", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "13px", boxSizing: "border-box" }}
                  />
                </div>
              ) : (
                <input
                  type="text"
                  disabled={isReadOnly || saving}
                  value={leg.note}
                  onChange={(e) => updateLeg(leg.uid, { note: e.target.value })}
                  placeholder={`Note (line ${idx + 1})`}
                  style={{ minWidth: 0, width: "100%", padding: "5px 7px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", boxSizing: "border-box" }}
                />
              )}

              <button
                type="button"
                disabled={isReadOnly || saving}
                onClick={() => updateLeg(leg.uid, { vatApplies: leg.vatApplies === "Yes" ? "No" : "Yes" })}
                style={{
                  padding: "4px 5px",
                  borderRadius: "5px",
                  border: leg.vatApplies === "Yes" ? "1px solid #86efac" : "1px solid #cbd5e1",
                  background: leg.vatApplies === "Yes" ? "#dcfce7" : "#ffffff",
                  color: leg.vatApplies === "Yes" ? "#166534" : "#475569",
                  fontSize: "10.5px",
                  fontWeight: "600",
                  cursor: "pointer",
                }}
              >
                {leg.vatApplies === "Yes" ? "20%" : "No VAT"}
              </button>

              <button
                type="button"
                disabled={isReadOnly || saving || legs.length <= 2}
                onClick={() => removeLeg(leg.uid)}
                title="Remove split line"
                style={{ background: "none", border: "none", color: legs.length <= 2 ? "#cbd5e1" : "#b91c1c", fontSize: "14px", cursor: legs.length <= 2 ? "not-allowed" : "pointer" }}
              >
                ×
              </button>
            </div>
          ))}
        </div>
        </div>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", marginTop: "10px", flexWrap: "wrap" }}>
          <button
            type="button"
            disabled={isReadOnly || saving || legs.length >= 20}
            onClick={addLeg}
            style={{ padding: "5px 10px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#f8fafc", color: "#334155", fontSize: "12px", fontWeight: "600", cursor: "pointer" }}
          >
            Add split line
          </button>

          <div
            style={{
              padding: "5px 10px",
              borderRadius: "6px",
              fontSize: "12px",
              fontWeight: "600",
              background: isBalanced ? "#dcfce7" : "#fef2f2",
              color: isBalanced ? "#166534" : "#991b1b",
              border: isBalanced ? "1px solid #86efac" : "1px solid #fecaca",
              fontVariantNumeric: "tabular-nums",
            }}
          >
            Allocated: {formatSignedReconGBP(computedLegs.totalAllocated)} · Remaining: {formatSignedReconGBP(computedLegs.remaining)}
          </div>
        </div>

        {String(tx.payee || "").trim() && !isReadOnly && (
          <label style={{ display: "flex", alignItems: "center", gap: "7px", marginTop: "12px", fontSize: "12.5px", color: "#334155", cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={saveAsRule}
              onChange={(e) => setSaveAsRule(e.target.checked)}
            />
            <span>Also save as recurring split rule for &ldquo;{String(tx.payee).trim()}&rdquo;</span>
          </label>
        )}

        {error && (
          <div style={{ marginTop: "10px", padding: "8px 10px", borderRadius: "6px", background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", fontSize: "12px" }}>
            {error}
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginTop: "16px" }}>
          <div>
            {canClearSplit && (
              <button
                type="button"
                disabled={saving}
                onClick={handleClear}
                style={{ padding: "7px 12px", borderRadius: "6px", border: "1px solid #fecaca", background: "#fef2f2", color: "#b91c1c", fontSize: "12.5px", fontWeight: "600", cursor: "pointer" }}
              >
                Clear split
              </button>
            )}
          </div>
          <div style={{ display: "flex", gap: "8px" }}>
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              style={{ padding: "7px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "12.5px", fontWeight: "600", cursor: "pointer" }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!canSubmit}
              onClick={handleSave}
              style={{
                padding: "7px 16px",
                borderRadius: "6px",
                border: "none",
                background: canSubmit ? "#0047AB" : "#94a3b8",
                color: "#ffffff",
                fontSize: "12.5px",
                fontWeight: "600",
                cursor: canSubmit ? "pointer" : "not-allowed",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {saving && <Spinner size={12} color="#ffffff" />}
              <span>Save split</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
