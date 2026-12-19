import React, { useState, useEffect } from "react";
import Spinner from "../Spinner";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../hooks/useModalEscape";
import { isPlaceholderExpense, sanitizeSpreadsheetTerms, toSheetDateFormat } from "../../utils/helpers";
import { toast } from "../../utils/toastManager";

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export function doesContractorMatchSelectedBills(contractor, selectedBills = []) {
  if (!contractor?.name || !Array.isArray(selectedBills) || selectedBills.length === 0) return false;
  const contrLower = String(contractor.name || "").trim().toLowerCase();
  if (!contrLower) return false;
  const contrWords = contrLower.replace(/[()]/g, " ").split(/\s+/).filter((w) => w.length > 3);
  return selectedBills.some((b) => {
    const hay = `${b.supplier || ""} ${b.displayDescription || ""} ${b.accountName || ""}`.toLowerCase();
    return hay.includes(contrLower) || contrWords.some((w) => hay.includes(w));
  });
}

export function checkVendorMismatchForPlacement(contractorName = "", bills = []) {
  const contrWords = String(contractorName || "")
    .toLowerCase()
    .replace(/[()]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 3);
  if (contrWords.length === 0) return [];
  return (Array.isArray(bills) ? bills : []).filter((b) => {
    const hay = `${b.supplier || ""} ${b.displayDescription || ""} ${b.accountName || ""}`.toLowerCase();
    return !contrWords.some((w) => hay.includes(w));
  });
}

function buildBillBlockDescription(bill) {
  const sup = String(bill?.supplier || "").trim();
  const desc = String(bill?.rawDescription || bill?.displayDescription || "").trim();
  if (sup && desc && desc.toLowerCase().startsWith(sup.toLowerCase())) return desc;
  if (sup && desc) return `${sup} - ${desc}`;
  return desc || sup || bill?.accountName || "Contractor bill";
}

export async function executeMonthlyContractorBillPlacement({
  clientId,
  clientName,
  contractor,
  periodYm,
  existingBlocks = [],
  bills = [],
  mode = "add",
  appGlobals = null,
  triageCtx = null,
  isSysAdmin = false,
}) {
  if (!clientId || !contractor?.outgoingItemUuid || !periodYm || !Array.isArray(bills) || bills.length === 0) {
    return { success: false, error: "Missing contractor placement details." };
  }

  const placedTotal = ROUND2(bills.reduce((s, b) => s + (Number(b.netAmount ?? b.amount) || 0), 0));
  const newBlocks = bills.map((bill) => ({
    appId: bill.rawAppId || bill.appId,
    amount: ROUND2(bill.netAmount ?? bill.amount ?? 0),
    status: String(bill.status || "").trim().toLowerCase() === "paid" ? "Paid" : "Received",
    recDate: bill.recDate ? toSheetDateFormat(bill.recDate) || bill.recDate : "",
    payDate: bill.paidDate ? toSheetDateFormat(bill.paidDate) || bill.paidDate : "",
    description: buildBillBlockDescription(bill),
    vat: Math.abs(Number(bill.vatAmount) || 0) > 0.005 ? "Yes" : "No",
  }));

  const isCommBlock = (b) => String(b?.appId || "").trim().toUpperCase().startsWith("PLACE-COMM-");
  const isPlaceholder = (b) =>
    !isCommBlock(b) && isPlaceholderExpense(b?.appId, b?.description, b?.status);

  const nonPlaceholderBlocks = (existingBlocks || []).filter((b) => !isPlaceholder(b));
  const placeholderBlocks = (existingBlocks || []).filter((b) => isPlaceholder(b));

  let finalBlocks = [];
  if (mode === "replace") {
    finalBlocks = [...nonPlaceholderBlocks, ...newBlocks];
  } else if (mode === "use_up") {
    let remainingToDeduct = placedTotal;
    const adjustedPlaceholders = [];
    for (const pb of placeholderBlocks) {
      const pbAmt = ROUND2(pb?.amount || 0);
      if (remainingToDeduct > 0.004) {
        if (pbAmt > remainingToDeduct + 0.004) {
          adjustedPlaceholders.push({ ...pb, amount: ROUND2(pbAmt - remainingToDeduct) });
          remainingToDeduct = 0;
        } else {
          remainingToDeduct = ROUND2(remainingToDeduct - pbAmt);
        }
      } else {
        adjustedPlaceholders.push(pb);
      }
    }
    finalBlocks = [...nonPlaceholderBlocks, ...adjustedPlaceholders, ...newBlocks];
  } else {
    finalBlocks = [...(existingBlocks || []), ...newBlocks];
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 45000);
  try {
    const res = await fetch("/api/portal/update-outgoing-note", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        clientId,
        clientName,
        contractorName: contractor.name,
        outgoingItemUuid: contractor.outgoingItemUuid,
        periodYm,
        blocks: finalBlocks,
      }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.success) {
      throw new Error(json?.error || "Failed to place bill onto contractor month.");
    }

    const placedIds = new Set(bills.map((b) => String(b.rawAppId || b.appId || "").trim().toLowerCase()).filter(Boolean));
    if (appGlobals) {
      bills.forEach((b) => {
        if (b.appId) appGlobals.addAssignedAppId?.(b.appId, clientName);
      });
      appGlobals.invalidateCachedClientData?.(clientId);
    }
    if (triageCtx) {
      if (typeof triageCtx.setClientAlerts === "function") {
        triageCtx.setClientAlerts((prev) =>
          Array.isArray(prev)
            ? prev.filter((a) => {
                const aId = String(a?.appId || "").trim().toLowerCase();
                return !(aId && placedIds.has(aId));
              })
            : prev
        );
      }
      const targetLower = String(clientName || "").trim().toLowerCase();
      if (typeof triageCtx.setClientsWithFlags === "function" && targetLower) {
        triageCtx.setClientsWithFlags((prev) =>
          Array.isArray(prev)
            ? prev.map((c) => {
                if (String(c?.clientName || "").trim().toLowerCase() !== targetLower) return c;
                const counts = { ...(c.alertCounts || {}) };
                const flags = { ...(c.flags || {}) };
                const nextCount = Math.max(0, (counts.expenseDashboardDiscr || 0) - bills.length);
                counts.expenseDashboardDiscr = nextCount;
                if (nextCount === 0) flags.expenseDashboardDiscr = false;
                return { ...c, alertCounts: counts, flags };
              })
            : prev
        );
      }
      if (triageCtx.outgoingsPullPendingRef) {
        triageCtx.outgoingsPullPendingRef.current = { clientId, clientName };
      }
    }

    toast.success(`Placed ${bills.length} ${bills.length === 1 ? "bill" : "bills"} on ${contractor.name}`, {
      id: "contractor-bill-place",
      duration: 2800,
    });
    return { success: true, data: json };
  } catch (err) {
    const rawMsg = err?.name === "AbortError" ? "Placement timed out. Please try again." : err?.message || "Failed to place bill.";
    const cleanMsg = isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg);
    toast.error(cleanMsg, { id: "contractor-bill-place-err" });
    return { success: false, error: cleanMsg };
  } finally {
    clearTimeout(timeoutId);
  }
}

export function VendorMismatchConfirmModal({ prompt, saving = false, onCancel, onConfirm }) {
  useModalEscape(Boolean(prompt), () => {
    if (!saving) onCancel?.();
  }, { priority: MODAL_ESCAPE_PRIORITY.CONFIRM });

  if (!prompt) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Vendor mismatch"
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.55)",
        zIndex: 10070,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "16px",
        fontFamily: "var(--font-pulse-sans)",
      }}
      onClick={() => !saving && onCancel?.()}
    >
      <div
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          padding: "20px 22px",
          width: "min(94vw, 440px)",
          boxShadow: "0 20px 45px rgba(0,0,0,0.24)",
          border: "1px solid #cbd5e1",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 style={{ margin: "0 0 8px", fontSize: "16px", fontWeight: 700, color: "#92400e" }}>
          Supplier name mismatch
        </h3>
        <p style={{ margin: "0 0 12px", fontSize: "13px", color: "#475569", lineHeight: 1.45 }}>
          You are placing {prompt.bills.length === 1 ? "a bill" : `${prompt.bills.length} bills`} onto{" "}
          <strong>{prompt.contractor?.name}</strong> ({prompt.monthLabel}), which may be a different supplier:
        </p>
        <ul style={{ margin: "0 0 16px", paddingLeft: "18px", fontSize: "12px", color: "#334155" }}>
          {prompt.mismatchedBills.slice(0, 4).map((b) => (
            <li key={b.id}>{b.supplier || b.displayDescription}</li>
          ))}
        </ul>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
          <button
            type="button"
            disabled={saving}
            onClick={() => onCancel?.()}
            style={{ padding: "7px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "12.5px", fontWeight: 600, cursor: "pointer" }}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => onConfirm?.()}
            style={{ padding: "7px 16px", borderRadius: "6px", border: "none", background: "#b45309", color: "#ffffff", fontSize: "12.5px", fontWeight: 700, cursor: "pointer" }}
          >
            Place anyway
          </button>
        </div>
      </div>
    </div>
  );
}

export function ContractorPlaceholderReplaceModal({
  prompt,
  currencySymbol = "£",
  thousandsSeparator = ",",
  saving = false,
  onSelectMode,
  onCancel,
}) {
  useModalEscape(Boolean(prompt), () => {
    if (!saving) onCancel?.();
  }, { priority: MODAL_ESCAPE_PRIORITY.CONFIRM });

  if (!prompt) return null;

  const placedTotal = ROUND2((prompt.bills || []).reduce((s, b) => s + (Number(b.netAmount ?? b.amount) || 0), 0));
  const placeholderTotal = ROUND2(prompt.placeholderTotal || 0);
  const canUseUp = placedTotal > 0 && placedTotal <= placeholderTotal + 0.001;
  const remainder = ROUND2(placeholderTotal - placedTotal);
  const fmt = (n) => `${currencySymbol}${Math.round(n).toLocaleString(thousandsSeparator === "." ? "de-DE" : "en-GB")}`;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Placeholder choice"
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.55)",
        zIndex: 10075,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "16px",
        fontFamily: "var(--font-pulse-sans)",
      }}
      onClick={() => !saving && onCancel?.()}
    >
      <div
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          padding: "20px 22px",
          width: "min(94vw, 460px)",
          boxShadow: "0 20px 45px rgba(0,0,0,0.24)",
          border: "1px solid #cbd5e1",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <h3 style={{ margin: "0 0 6px", fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
          Existing forecast placeholder ({fmt(placeholderTotal)})
        </h3>
        <p style={{ margin: "0 0 16px", fontSize: "13px", color: "#475569", lineHeight: 1.45 }}>
          <strong>{prompt.contractor?.name}</strong> ({prompt.monthLabel}) already has forecast placeholder entries. Choose how to place{" "}
          <strong>{fmt(placedTotal)}</strong>:
        </p>

        <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "16px" }}>
          <button
            type="button"
            disabled={saving}
            onClick={() => onSelectMode?.("replace")}
            style={{ textAlign: "left", padding: "10px 12px", borderRadius: "8px", border: "1px solid #93c5fd", background: "#eff6ff", color: "#0f172a", cursor: "pointer" }}
          >
            <div style={{ fontSize: "13px", fontWeight: 700, color: "#0047AB" }}>Replace placeholder</div>
            <div style={{ fontSize: "11.5px", color: "#475569", marginTop: "2px" }}>Remove forecast placeholder(s) and replace with the placed bill(s)</div>
          </button>

          {canUseUp && (
            <button
              type="button"
              disabled={saving}
              onClick={() => onSelectMode?.("use_up")}
              style={{ textAlign: "left", padding: "10px 12px", borderRadius: "8px", border: "1px solid #86efac", background: "#f0fdf4", color: "#0f172a", cursor: "pointer" }}
            >
              <div style={{ fontSize: "13px", fontWeight: 700, color: "#15803d" }}>Use up placeholder</div>
              <div style={{ fontSize: "11.5px", color: "#475569", marginTop: "2px" }}>
                Deduct {fmt(placedTotal)} from the placeholder{remainder > 0.004 ? ` (${fmt(remainder)} remaining)` : ""}
              </div>
            </button>
          )}

          <button
            type="button"
            disabled={saving}
            onClick={() => onSelectMode?.("add")}
            style={{ textAlign: "left", padding: "10px 12px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#f8fafc", color: "#0f172a", cursor: "pointer" }}
          >
            <div style={{ fontSize: "13px", fontWeight: 700, color: "#334155" }}>Add alongside</div>
            <div style={{ fontSize: "11.5px", color: "#475569", marginTop: "2px" }}>Keep existing forecast placeholder(s) and add the placed bill(s)</div>
          </button>
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end" }}>
          <button
            type="button"
            disabled={saving}
            onClick={() => onCancel?.()}
            style={{ padding: "6px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "12.5px", fontWeight: 600, cursor: "pointer" }}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

export function MakingUpCosInlineTargetEditor({
  clientId,
  clientName,
  targetPctLabel = "0%",
  isReadOnly = false,
  isSysAdmin = false,
  onUpdated,
}) {
  const [editingPct, setEditingPct] = useState(false);
  const [pctDraft, setPctDraft] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const clean = String(targetPctLabel || "0%").replace(/[^0-9]/g, "") || "0";
    setPctDraft(clean);
  }, [targetPctLabel]);

  const handleSaveTarget = async () => {
    if (!clientId || saving || isReadOnly) return;
    setSaving(true);
    try {
      const res = await fetch("/api/portal/making-up-cos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_target",
          clientId,
          clientName,
          targetPct: pctDraft,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) throw new Error(json?.error || "Failed to update Making up CoS target.");
      setEditingPct(false);
      toast.success(`Updated Making up CoS target to ${json.targetPct}`, { id: "making-up-cos-save", duration: 2500 });
      onUpdated?.();
    } catch (err) {
      const msg = err?.message || "Failed to update target.";
      toast.error(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg), { id: "making-up-cos-err" });
    } finally {
      setSaving(false);
    }
  };

  if (editingPct && !isReadOnly) {
    return (
      <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexWrap: "nowrap" }}>
        <input
          type="number"
          min="0"
          max="100"
          value={pctDraft}
          onChange={(e) => setPctDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") handleSaveTarget();
            if (e.key === "Escape") setEditingPct(false);
          }}
          style={{ width: "44px", padding: "1px 4px", border: "1px solid #94a3b8", borderRadius: "4px", fontSize: "10.5px" }}
        />
        <span style={{ fontSize: "10.5px", color: "#475569" }}>%</span>
        <button
          type="button"
          disabled={saving}
          onClick={handleSaveTarget}
          style={{ padding: "1px 5px", borderRadius: "4px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "10px", fontWeight: 700, cursor: "pointer" }}
        >
          {saving ? <Spinner size={9} color="#ffffff" /> : "Save"}
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={() => setEditingPct(false)}
          style={{ padding: "1px 4px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "10px", fontWeight: 600, cursor: "pointer" }}
        >
          Cancel
        </button>
      </span>
    );
  }

  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
      <span
        data-testid="making-up-cos-target-pct"
        style={{
          display: "inline-flex",
          alignItems: "center",
          background: "#eff6ff",
          border: "1px solid #bfdbfe",
          borderRadius: "4px",
          padding: "0px 5px",
          fontSize: "10.5px",
          fontWeight: 700,
          color: "#1d4ed8",
          lineHeight: 1.4,
        }}
      >
        {targetPctLabel}
      </span>
      {!isReadOnly && (
        <button
          type="button"
          onClick={() => setEditingPct(true)}
          style={{
            background: "transparent",
            border: "none",
            padding: "0 2px",
            color: "#0047AB",
            fontSize: "10.5px",
            fontWeight: 600,
            cursor: "pointer",
            textDecoration: "underline",
          }}
        >
          Edit
        </button>
      )}
    </span>
  );
}

export function MakingUpCosZeroMonthsTableRow({
  clientId,
  clientName,
  showDeliveryPct = false,
  months = [],
  isReadOnly = false,
  isSysAdmin = false,
  onUpdated,
}) {
  const [savingYm, setSavingYm] = useState("");

  const handleToggleZeroMonth = async (m) => {
    if (!clientId || !m?.periodYm || savingYm || isReadOnly || m?.isReconciled) return;
    setSavingYm(m.periodYm);
    try {
      const nextZero = !Boolean(m.isZeroed);
      const res = await fetch("/api/portal/making-up-cos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_zero",
          clientId,
          clientName,
          updates: [{ periodYm: m.periodYm, zero: nextZero }],
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) throw new Error(json?.error || "Failed to update month override.");
      toast.success(nextZero ? `Zeroed ${m.label}` : `Restored ${m.label}`, { id: "making-up-cos-save", duration: 2200 });
      onUpdated?.();
    } catch (err) {
      const msg = err?.message || "Failed to update month override.";
      toast.error(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg), { id: "making-up-cos-err" });
    } finally {
      setSavingYm("");
    }
  };

  const zeroedCount = months.filter((m) => Boolean(m?.isZeroed)).length;

  return (
    <tr
      className="making-up-cos-zero-months-row"
      style={{
        background: "#f8fafc",
        borderBottom: "1px solid #e2e8f0",
      }}
    >
      <td
        title="Tick months where Making up CoS should be forced to £0"
        style={{
          padding: "5px 8px",
          position: "sticky",
          left: 0,
          background: "#f8fafc",
          zIndex: 5,
          borderRight: "1px solid #e2e8f0",
          fontSize: "10.5px",
          fontWeight: 600,
          color: "#64748b",
          whiteSpace: "nowrap",
        }}
      >
        Making up CoS zero months
      </td>
      {showDeliveryPct && <td style={{ background: "#f8fafc" }} />}
      {months.map((m, idx) => {
        const disabled = isReadOnly || Boolean(savingYm) || !m.periodYm || Boolean(m.isReconciled);
        const isZeroed = Boolean(m.isZeroed);
        return (
          <td
            key={m.periodYm || m.label || idx}
            style={{
              padding: "4px 4px",
              textAlign: "right",
              background: "#f8fafc",
              verticalAlign: "middle",
            }}
          >
            <button
              type="button"
              disabled={disabled}
              aria-pressed={isZeroed}
              aria-label={isZeroed ? `Restore Making up CoS for ${m.label}` : `Set Making up CoS to zero for ${m.label}`}
              title={
                m.isReconciled
                  ? `Reconciled month (${m.label})`
                  : isZeroed
                    ? `Click to restore Making up CoS for ${m.label}`
                    : `Click to set Making up CoS to £0 for ${m.label}`
              }
              onClick={() => handleToggleZeroMonth(m)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "3px",
                minWidth: "28px",
                padding: "1px 5px",
                borderRadius: "4px",
                border: isZeroed
                  ? "1px solid #fca5a5"
                  : m.isReconciled
                    ? "1px solid #e2e8f0"
                    : "1px solid #cbd5e1",
                background: isZeroed
                  ? "#fee2e2"
                  : m.isReconciled
                    ? "#f1f5f9"
                    : "#ffffff",
                color: isZeroed
                  ? "#991b1b"
                  : m.isReconciled
                    ? "#94a3b8"
                    : "#475569",
                fontSize: "10px",
                fontWeight: isZeroed ? 700 : 500,
                cursor: disabled ? "not-allowed" : "pointer",
                opacity: m.isReconciled ? 0.65 : 1,
              }}
            >
              {savingYm === m.periodYm ? (
                <Spinner size={9} color={isZeroed ? "#991b1b" : "#0047AB"} />
              ) : isZeroed ? (
                "£0"
              ) : (
                "—"
              )}
            </button>
          </td>
        );
      })}
      <td
        style={{
          padding: "5px 8px",
          textAlign: "right",
          fontSize: "10.5px",
          fontWeight: 600,
          color: zeroedCount > 0 ? "#991b1b" : "#94a3b8",
          background: "#f8fafc",
          whiteSpace: "nowrap",
        }}
      >
        {zeroedCount > 0 ? `${zeroedCount} zeroed` : "—"}
      </td>
    </tr>
  );
}

export function MakingUpCosAdminBar({
  clientId,
  clientName,
  targetPct = "0%",
  onUpdated,
  isSysAdmin = false,
}) {
  const [editingPct, setEditingPct] = useState(false);
  const [pctDraft, setPctDraft] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const clean = String(targetPct || "0%").replace(/[^0-9]/g, "") || "0";
    setPctDraft(clean);
  }, [targetPct]);

  const handleSaveTarget = async () => {
    if (!clientId || saving) return;
    setSaving(true);
    try {
      const res = await fetch("/api/portal/making-up-cos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_target",
          clientId,
          clientName,
          targetPct: pctDraft,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) throw new Error(json?.error || "Failed to update Making up CoS target.");
      setEditingPct(false);
      toast.success(`Updated Making up CoS target to ${json.targetPct}`, { id: "making-up-cos-save", duration: 2500 });
      onUpdated?.();
    } catch (err) {
      const msg = err?.message || "Failed to update target.";
      toast.error(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg), { id: "making-up-cos-err" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: "10px 14px",
        padding: "8px 14px",
        background: "#f8fafc",
        border: "1px solid #cbd5e1",
        borderRadius: "8px",
        fontSize: "12px",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
        <span style={{ fontWeight: 700, color: "#0047AB" }}>Making up CoS target:</span>
        {editingPct ? (
          <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
            <input
              type="number"
              min="0"
              max="100"
              value={pctDraft}
              onChange={(e) => setPctDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleSaveTarget();
                if (e.key === "Escape") setEditingPct(false);
              }}
              style={{ width: "62px", padding: "3px 6px", border: "1px solid #94a3b8", borderRadius: "4px", fontSize: "12px" }}
            />
            <span>%</span>
            <button
              type="button"
              disabled={saving}
              onClick={handleSaveTarget}
              style={{ padding: "3px 8px", borderRadius: "4px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "11.5px", fontWeight: 700, cursor: "pointer" }}
            >
              {saving ? <Spinner size={10} color="#ffffff" /> : "Save"}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => setEditingPct(false)}
              style={{ padding: "3px 8px", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "11.5px", fontWeight: 600, cursor: "pointer" }}
            >
              Cancel
            </button>
          </span>
        ) : (
          <button
            type="button"
            onClick={() => setEditingPct(true)}
            style={{
              padding: "3px 8px",
              borderRadius: "5px",
              border: "1px solid #bfdbfe",
              background: "#eff6ff",
              color: "#0047AB",
              fontSize: "12px",
              fontWeight: 700,
              cursor: "pointer",
            }}
          >
            {targetPct || "0%"} · Edit
          </button>
        )}
      </div>
    </div>
  );
}
