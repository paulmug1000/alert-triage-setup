import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import Spinner from "../Spinner";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import {
  buildMonthMetaFromYm,
  computeEmployerPayrollComponents,
  normalizeBudgetCategoryName,
  resolvePayrollTaxTableForMonth,
} from "../../utils/budgetCalcHelper";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";

export default function BudgetPlannedBonusesModal({
  isOpen,
  onClose,
  selectedClient,
  fyIdx = 0,
  fyStartYm = "",
  fyLabel = "",
  monthYms = [],
  monthHeaders = [],
  employees = [],
  bonuses = [],
  payrollTaxTables = null,
  formatMoney2,
  isSysAdmin = false,
  readOnly = false,
  onSaved,
}) {
  const [draftBonuses, setDraftBonuses] = useState([]);
  const [selectedEmpKey, setSelectedEmpKey] = useState("");
  const [periodYm, setPeriodYm] = useState("");
  const [amountInput, setAmountInput] = useState("");
  const [labelInput, setLabelInput] = useState("");
  const [pullingLive, setPullingLive] = useState(false);
  const [alsoApplyToLive, setAlsoApplyToLive] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const baselineRef = useRef("[]");
  const mobileViewport = useMobileVisualViewport(isOpen);

  const fyBonuses = useMemo(() => {
    const ymSet = new Set(monthYms || []);
    return (Array.isArray(bonuses) ? bonuses : []).filter((b) => {
      if (!b) return false;
      if (b.fyStartYm && fyStartYm) return b.fyStartYm === fyStartYm;
      return ymSet.has(b.periodYm);
    });
  }, [bonuses, fyStartYm, monthYms]);

  useEffect(() => {
    if (!isOpen) return;
    const cloned = fyBonuses.map((b) => ({ ...b }));
    setDraftBonuses(cloned);
    baselineRef.current = JSON.stringify(cloned);
    setSelectedEmpKey(
      employees[0] ? String(employees[0].budgetItemUuid || employees[0].sheetRow || "") : ""
    );
    setPeriodYm(monthYms[0] || "");
    setAmountInput("");
    setLabelInput("");
    setError("");
  }, [isOpen, fyBonuses, employees, monthYms]);

  const hasUnsavedChanges = useMemo(
    () => isOpen && JSON.stringify(draftBonuses) !== baselineRef.current,
    [isOpen, draftBonuses]
  );

  useModalEscape(isOpen, onClose, {
    priority: MODAL_ESCAPE_PRIORITY.MODAL,
    isSaving: saving || pullingLive,
    hasUnsavedChanges,
  });

  const employeeOptions = useMemo(() => {
    return (Array.isArray(employees) ? employees : []).map((emp) => ({
      key: String(emp.budgetItemUuid || emp.sheetRow || emp.name || ""),
      budgetItemId: emp.budgetItemUuid || emp.id || null,
      sheetRow: emp.sheetRow ?? null,
      name: String(emp.name || "").trim() || "Unnamed employee",
      fteSalary: Number(emp.fteSalary) || 0,
      fte: Number(emp.fte) > 0 ? Number(emp.fte) : 1,
      equivSalary: Number(emp.equivSalary) || 0,
      hasPension: emp.pensionOptIn !== false,
    }));
  }, [employees]);

  const resolveBonusCostPreview = useCallback(
    (b) => {
      const emp =
        employeeOptions.find((e) => b.budgetItemId && e.budgetItemId === b.budgetItemId) ||
        employeeOptions.find((e) => b.sheetRow != null && e.sheetRow === b.sheetRow) ||
        employeeOptions.find(
          (e) => normalizeBudgetCategoryName(e.name) === normalizeBudgetCategoryName(b.employeeName)
        ) ||
        null;
      const baseMonthly = emp ? ((emp.fteSalary * emp.fte) || emp.equivSalary) / 12 : 0;
      const hasPension = emp ? emp.hasPension : true;
      const meta = buildMonthMetaFromYm(b.periodYm);
      const tbl = resolvePayrollTaxTableForMonth(payrollTaxTables, meta?.ukTaxYearCode || "");
      const before = computeEmployerPayrollComponents(baseMonthly, { hasPension }, tbl);
      const after = computeEmployerPayrollComponents(baseMonthly + (Number(b.amount) || 0), { hasPension }, tbl);
      return {
        marginalErNic: Math.max(0, Math.round((after.erNic - before.erNic) * 100) / 100),
        marginalErPension: Math.max(0, Math.round((after.erPension - before.erPension) * 100) / 100),
        marginalEmployerCost: Math.max(0, Math.round((after.totalCost - before.totalCost) * 100) / 100),
      };
    },
    [employeeOptions, payrollTaxTables]
  );

  const handleAddBonus = (e) => {
    e?.preventDefault?.();
    if (readOnly) return;
    setError("");
    const emp = employeeOptions.find((o) => o.key === selectedEmpKey) || null;
    if (!emp) {
      setError("Please select an employee.");
      return;
    }
    if (!periodYm) {
      setError("Please select a month.");
      return;
    }
    const amt = parseFloat(String(amountInput || "").replace(/[£$€,\s]/g, ""));
    if (!Number.isFinite(amt) || amt <= 0 || amt > 10_000_000) {
      setError("Bonus amount must be greater than 0.");
      return;
    }
    const nextItem = {
      id: `pb_${typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : Date.now()}_${draftBonuses.length}`,
      fyStartYm,
      periodYm,
      budgetItemId: emp.budgetItemId,
      sheetRow: emp.sheetRow,
      employeeName: emp.name,
      amount: Math.round(amt * 100) / 100,
      label: String(labelInput || "").trim().slice(0, 120),
      source: "manual",
      enabled: true,
    };
    setDraftBonuses((prev) => [...prev, nextItem]);
    setAmountInput("");
    setLabelInput("");
  };

  const handlePullLive = async () => {
    if (readOnly || !selectedClient || pullingLive) return;
    setPullingLive(true);
    setError("");
    try {
      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "preview_pull_live_bonuses",
          clientName: selectedClient.clientName,
          clientId: selectedClient.clientId,
          fyIdx,
          fyStartYm,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to load live forecast bonuses");
      }
      const matchedItems = (data.items || []).filter((it) => it.matchStatus === "matched");
      if (matchedItems.length === 0) {
        setError(`No matching forecast bonuses found in Live salaries for ${fyLabel || fyStartYm}.`);
        return;
      }
      setDraftBonuses((prev) => {
        const existingSigs = new Set(
          prev.map(
            (x) =>
              `${x.periodYm}::${x.budgetItemId || normalizeBudgetCategoryName(x.employeeName)}::${x.amount}::${x.label || ""}`
          )
        );
        const merged = [...prev];
        for (const it of matchedItems) {
          const sig = `${it.periodYm}::${it.matchedBudgetItemId || normalizeBudgetCategoryName(it.matchedEmployeeName)}::${it.amount}::${it.label || ""}`;
          if (existingSigs.has(sig)) continue;
          existingSigs.add(sig);
          merged.push({
            id: `pb_live_${it.liveBonusId || merged.length}`,
            fyStartYm,
            periodYm: it.periodYm,
            budgetItemId: it.matchedBudgetItemId,
            sheetRow: it.matchedBudgetSheetRow,
            employeeName: it.matchedEmployeeName,
            amount: it.amount,
            label: it.label || "",
            source: "live_pull",
            enabled: true,
          });
        }
        return merged;
      });
    } catch (err) {
      const msg = err.message || "Failed loading live forecast bonuses";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setPullingLive(false);
    }
  };

  const handleSave = async () => {
    if (!selectedClient || saving || readOnly) return;
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_planned_bonuses",
          clientName: selectedClient.clientName,
          clientId: selectedClient.clientId,
          fyIdx,
          fyStartYm,
          bonuses: draftBonuses,
          alsoApplyToLive,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to save planned bonuses");
      }
      const liveCount = Number(data?.liveAppliedCount) || 0;
      const baseMsg = `Saved ${draftBonuses.length} planned bonus${draftBonuses.length === 1 ? "" : "es"} for ${fyLabel || fyStartYm}`;
      onSaved?.(
        data,
        liveCount > 0 ? `${baseMsg} and applied ${liveCount} to live salaries` : baseMsg
      );
      onClose?.();
    } catch (err) {
      const msg = err.message || "Failed to save planned bonuses";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setSaving(false);
    }
  };

  const totals = useMemo(() => {
    let gross = 0;
    let employerCost = 0;
    for (const b of draftBonuses) {
      gross += Number(b.amount) || 0;
      employerCost += resolveBonusCostPreview(b).marginalEmployerCost;
    }
    return {
      gross: Math.round(gross * 100) / 100,
      employerCost: Math.round(employerCost * 100) / 100,
    };
  }, [draftBonuses, resolveBonusCostPreview]);

  if (!isOpen) return null;

  return (
    <div
      onClick={() => !saving && onClose()}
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
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          boxShadow: "0 20px 35px rgba(0, 0, 0, 0.22)",
          width: "100%",
          maxWidth: "820px",
          maxHeight: mobileViewport ? "100%" : "min(88vh, 100%)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          border: "1px solid #cbd5e1",
        }}
      >
        <div
          style={{
            padding: "13px 18px",
            background: "#0f766e",
            color: "#ffffff",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "10px",
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15.5px)", fontWeight: 700 }}>
              Planned one-off bonuses · {fyLabel || fyStartYm}
            </h3>
            <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#ccfbf1", marginTop: "2px" }}>
              Bonuses compose pensionably onto employee forecast salaries with marginal employer NIC & pension.
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            style={{ background: "none", border: "none", color: "#ffffff", fontSize: "var(--pma-text-xl, 18px)", cursor: "pointer" }}
          >
            ✕
          </button>
        </div>

        <div
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
          style={{ padding: "14px 18px", overflowY: "auto", overscrollBehavior: "contain", display: "flex", flexDirection: "column", gap: "12px" }}
        >
          {error && (
            <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", fontSize: "var(--pma-text-sm, 12px)" }}>
              {error}
            </div>
          )}

          {/* Add bonus form */}
          <form
            className="budget-bonuses-add-form"
            onSubmit={handleAddBonus}
            style={{
              background: "#f8fafc",
              border: "1px solid #e2e8f0",
              borderRadius: "8px",
              padding: "10px 12px",
              display: "grid",
              gridTemplateColumns: "minmax(150px, 1.3fr) minmax(110px, 0.9fr) minmax(100px, 0.8fr) minmax(120px, 1.1fr) auto",
              gap: "8px",
              alignItems: "end",
            }}
          >
            <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155" }}>
              <span>Employee</span>
              <select
                disabled={readOnly}
                value={selectedEmpKey}
                onChange={(e) => setSelectedEmpKey(e.target.value)}
                style={{ padding: "5px 6px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", background: "#ffffff" }}
              >
                {employeeOptions.map((o) => (
                  <option key={o.key} value={o.key}>
                    {o.name}
                  </option>
                ))}
              </select>
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155" }}>
              <span>Month</span>
              <select
                disabled={readOnly}
                value={periodYm}
                onChange={(e) => setPeriodYm(e.target.value)}
                style={{ padding: "5px 6px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", background: "#ffffff" }}
              >
                {(monthYms || []).map((ym, idx) => (
                  <option key={ym} value={ym}>
                    {monthHeaders[idx] || ym}
                  </option>
                ))}
              </select>
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155" }}>
              <span>Gross amount</span>
              <input
                type="number"
                min="0.01"
                step="0.01"
                disabled={readOnly}
                placeholder="e.g. 2500"
                value={amountInput}
                onChange={(e) => setAmountInput(e.target.value)}
                style={{ padding: "5px 7px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)" }}
              />
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155" }}>
              <span>Label (optional)</span>
              <input
                type="text"
                maxLength={120}
                disabled={readOnly}
                placeholder="Annual bonus"
                value={labelInput}
                onChange={(e) => setLabelInput(e.target.value)}
                style={{ padding: "5px 7px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)" }}
              />
            </label>

            <button
              type="submit"
              disabled={readOnly}
              style={{
                padding: "6px 12px",
                borderRadius: "5px",
                border: "none",
                background: readOnly ? "#94a3b8" : "#0f766e",
                color: "#ffffff",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: readOnly ? "not-allowed" : "pointer",
                height: "30px",
              }}
            >
              Add bonus
            </button>
          </form>

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
            <button
              type="button"
              disabled={pullingLive || readOnly}
              onClick={handlePullLive}
              style={{
                padding: "5px 10px",
                borderRadius: "5px",
                border: "1px solid #99f6e4",
                background: "#f0fdfa",
                color: readOnly ? "#94a3b8" : "#0f766e",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: pullingLive ? "wait" : readOnly ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
              }}
            >
              {pullingLive && <Spinner size={12} color="#0f766e" />}
              <span>Pull live forecast bonuses</span>
            </button>

            <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
              {draftBonuses.length} planned · Gross {formatMoney2(totals.gross)} · Est. employer cost before EA{" "}
              <strong>{formatMoney2(totals.employerCost)}</strong>
            </span>
          </div>

          {draftBonuses.length === 0 ? (
            <div style={{ padding: "20px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-sm, 12.5px)", border: "1px dashed #cbd5e1", borderRadius: "6px" }}>
              No planned one-off bonuses added for {fyLabel || fyStartYm}.
            </div>
          ) : (
            <div style={{ border: "1px solid #e2e8f0", borderRadius: "6px", overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                <thead>
                  <tr style={{ background: "#f1f5f9", color: "#334155", textAlign: "left" }}>
                    <th style={{ padding: "7px 10px" }}>Employee</th>
                    <th style={{ padding: "7px 8px" }}>Month</th>
                    <th style={{ padding: "7px 8px" }}>Label</th>
                    <th style={{ padding: "7px 8px", textAlign: "right" }}>Gross bonus</th>
                    <th style={{ padding: "7px 8px", textAlign: "right" }}>Est. Er NIC & pension</th>
                    <th style={{ padding: "7px 8px", textAlign: "right" }}>Est. employer cost</th>
                    <th style={{ padding: "7px 8px", textAlign: "center" }}>Remove</th>
                  </tr>
                </thead>
                <tbody>
                  {draftBonuses.map((b) => {
                    const prev = resolveBonusCostPreview(b);
                    const mIdx = (monthYms || []).indexOf(b.periodYm);
                    const mLbl = mIdx >= 0 ? monthHeaders[mIdx] || b.periodYm : b.periodYm;
                    return (
                      <tr key={b.id} style={{ borderTop: "1px solid #e2e8f0" }}>
                        <td style={{ padding: "7px 10px", fontWeight: 600, color: "#1e293b" }}>{b.employeeName}</td>
                        <td style={{ padding: "7px 8px", color: "#475569" }}>{mLbl}</td>
                        <td style={{ padding: "7px 8px", color: "#475569" }}>{b.label || "One-off bonus"}</td>
                        <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                          {formatMoney2(b.amount)}
                        </td>
                        <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#64748b" }}>
                          {formatMoney2(prev.marginalErNic + prev.marginalErPension)}
                        </td>
                        <td style={{ padding: "7px 8px", textAlign: "right", fontWeight: 600, fontVariantNumeric: "tabular-nums", color: "#0f766e" }}>
                          {formatMoney2(prev.marginalEmployerCost)}
                        </td>
                        <td style={{ padding: "7px 8px", textAlign: "center" }}>
                          <button
                            type="button"
                            disabled={readOnly}
                            onClick={() => { if (!readOnly) setDraftBonuses((list) => list.filter((x) => x.id !== b.id)); }}
                            style={{ background: "none", border: "none", color: readOnly ? "#cbd5e1" : "#dc2626", fontWeight: 700, cursor: readOnly ? "not-allowed" : "pointer" }}
                          >
                            ✕
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div style={{ padding: "12px 18px", borderTop: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12.5px)", color: readOnly ? "#94a3b8" : "#334155", cursor: readOnly ? "not-allowed" : "pointer" }}>
            <input
              type="checkbox"
              checked={alsoApplyToLive}
              disabled={saving || readOnly}
              onChange={(e) => setAlsoApplyToLive(e.target.checked)}
            />
            <span>Also apply to live salaries</span>
          </label>
          <div style={{ display: "flex", gap: "10px" }}>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            style={{
              padding: "6px 14px",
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
          <button
            type="button"
            disabled={saving || readOnly}
            onClick={handleSave}
            style={{
              padding: "6px 16px",
              borderRadius: "6px",
              border: "none",
              background: readOnly ? "#94a3b8" : "#0f766e",
              color: "#ffffff",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 600,
              cursor: saving ? "wait" : readOnly ? "not-allowed" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {saving && <Spinner size={13} color="#ffffff" />}
            <span>Save planned bonuses</span>
          </button>
          </div>
        </div>
      </div>
      <style jsx>{`
        @media (max-width: 640px) {
          .budget-bonuses-add-form {
            grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
          }
          .budget-bonuses-add-form > label:first-child,
          .budget-bonuses-add-form > button[type="submit"] {
            grid-column: 1 / -1;
            width: 100%;
          }
        }
      `}</style>
    </div>
  );
}
