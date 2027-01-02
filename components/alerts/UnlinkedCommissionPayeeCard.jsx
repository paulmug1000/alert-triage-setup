import React, { useState, useEffect } from "react";

import { formatMoney } from "../../utils/formatMoney";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { formatClientNameDisplay } from "../../utils/noClientNameHelpers";

function fmtMoney(amount, currencySymbol, thousandsSeparator) {
  return formatMoney(amount, 2, currencySymbol, thousandsSeparator);
}

/**
 * One-click payee alias resolution card for `unlinked_commission_payee` alerts on `/pma/alerts`.
 * Strict sentence case and zero decorative emojis (Rule 11).
 */
const _payeeMetaCache = new Map();
const _payeeMetaInFlight = new Map();
const PAYEE_META_TTL_MS = 15_000;

function fetchCommissionPayeeMetaCoalesced_(clientId, clientName) {
  const key = `${clientId}::${clientName}`;
  const cached = _payeeMetaCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return Promise.resolve(cached.data);
  }
  const inflight = _payeeMetaInFlight.get(key);
  if (inflight) return inflight;
  const p = fetch(
    `/api/pma/commissions?clientId=${encodeURIComponent(clientId)}&clientName=${encodeURIComponent(clientName)}`
  )
    .then((res) => res.json().catch(() => ({})))
    .then((d) => {
      if (d?.success) {
        if (_payeeMetaCache.size > 50) {
          const oldest = _payeeMetaCache.keys().next().value;
          if (oldest !== undefined) _payeeMetaCache.delete(oldest);
        }
        _payeeMetaCache.set(key, { data: d, expiresAt: Date.now() + PAYEE_META_TTL_MS });
      }
      return d;
    })
    .finally(() => {
      if (_payeeMetaInFlight.get(key) === p) _payeeMetaInFlight.delete(key);
    });
  _payeeMetaInFlight.set(key, p);
  return p;
}

export default function UnlinkedCommissionPayeeCard({
  alert,
  user = null,
  clientId = "",
  clientName = "",
  sessionId = "",
  currencySymbol = undefined,
  thousandsSeparator = undefined,
  invalidateCachedClientData = null,
  onResolved = null,
  onOpenCommissions = null,
}) {
  const isSysAdmin = Boolean(user?.isAdmin || user?.role === "Admin");
  const cleanErr = (msg) => (isSysAdmin ? String(msg ?? "") : sanitizeSpreadsheetTerms(String(msg ?? "")));
  const m = alert?.metadata || {};
  const resolvedClientId = clientId || m.clientId || alert?.clientId || alert?.pulseClientId || "";
  const resolvedClientName = clientName || alert?.clientName || "";
  const aliasRaw = String(m.aliasRaw || alert?.aliasRaw || "Unassigned payee").trim();
  const agreementCount = Number(m.agreementCount ?? alert?.agreementCount ?? 0) || 1;
  const totalEffectiveAmount = Number(m.totalEffectiveAmount ?? alert?.totalEffectiveAmount ?? 0);
  const deals = Array.isArray(m.deals) ? m.deals : [];

  const canEdit = Boolean(
    user &&
      !user.isReadOnly &&
      (user.isAdmin || user.role === "Admin" || user.role === "ClientManager")
  );

  const [mode, setMode] = useState("contractor"); // contractor (external payee) | employee | new_contractor
  const [contractors, setContractors] = useState(() =>
    Array.isArray(m.contractorOptions) ? m.contractorOptions : []
  );
  const [externalPayees, setExternalPayees] = useState(() =>
    Array.isArray(m.externalPayeeOptions) ? m.externalPayeeOptions : []
  );
  const [expenseCategories, setExpenseCategories] = useState(() =>
    Array.isArray(m.expenseCategoryOptions) ? m.expenseCategoryOptions : []
  );
  const [employees, setEmployees] = useState(() =>
    Array.isArray(m.employeeOptions) ? m.employeeOptions : []
  );
  const [selectedContractorId, setSelectedContractorId] = useState("");
  const [selectedExternalName, setSelectedExternalName] = useState("");
  const [selectedExpenseItemId, setSelectedExpenseItemId] = useState("");
  const [selectedCostType, setSelectedCostType] = useState("delivery");
  const [selectedEmployeeId, setSelectedEmployeeId] = useState("");
  const [newContractorName, setNewContractorName] = useState(aliasRaw);
  const [newContractorVat, setNewContractorVat] = useState("No");
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState(null);

  useEffect(() => {
    setNewContractorName(aliasRaw);
  }, [aliasRaw]);

  useEffect(() => {
    setContractors(Array.isArray(m.contractorOptions) ? m.contractorOptions : []);
    setExternalPayees(Array.isArray(m.externalPayeeOptions) ? m.externalPayeeOptions : []);
    setExpenseCategories(Array.isArray(m.expenseCategoryOptions) ? m.expenseCategoryOptions : []);
    setEmployees(Array.isArray(m.employeeOptions) ? m.employeeOptions : []);
    setSelectedContractorId("");
    setSelectedExternalName("");
    setSelectedExpenseItemId("");
    setSelectedEmployeeId("");
    setFeedback(null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resolvedClientId]);

  useEffect(() => {
    if (!canEdit || !resolvedClientId) return;
    const needsExternal = externalPayees.length === 0 && contractors.length === 0;
    const needsEmployees = employees.length === 0;
    const needsExpenseCats = expenseCategories.length === 0;
    if (!needsExternal && !needsEmployees && !needsExpenseCats) return;
    let cancelled = false;
    fetchCommissionPayeeMetaCoalesced_(resolvedClientId, resolvedClientName)
      .then((d) => {
        if (cancelled || !d?.success) return;
        if (Array.isArray(d.contractors)) setContractors(d.contractors);
        if (Array.isArray(d.externalPayees)) setExternalPayees(d.externalPayees);
        if (Array.isArray(d.expenseCategories)) setExpenseCategories(d.expenseCategories);
        if (Array.isArray(d.employees)) setEmployees(d.employees);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [canEdit, resolvedClientId, resolvedClientName, externalPayees.length, expenseCategories.length, contractors.length, employees.length]);

  if (!alert) return null;

  const handleLinkPayee = async () => {
    if (!canEdit || saving) return;
    if (mode === "contractor" && !selectedExternalName && !selectedContractorId) {
      setFeedback({ type: "error", text: "Select an external payee to link." });
      return;
    }
    if (mode === "employee" && !selectedEmployeeId) {
      setFeedback({ type: "error", text: "Select an employee to link." });
      return;
    }
    if (mode === "new_contractor" && !String(newContractorName || "").trim()) {
      setFeedback({ type: "error", text: "Enter an external payee name." });
      return;
    }

    setSaving(true);
    setFeedback(null);
    try {
      const chosenEp = externalPayees.find((ep) => ep.name === selectedExternalName);
      const chosenContr = contractors.find((c) => c.id === selectedContractorId);
      const bodyPayload = {
        action: "upsert_alias",
        ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
        clientName: resolvedClientName,
        aliasRaw,
        payeeType: mode === "employee" ? "employee" : "contractor",
        employeeId: mode === "employee" ? selectedEmployeeId : null,
        outgoingItemId: mode === "contractor" && selectedContractorId ? selectedContractorId : null,
        ...(mode !== "employee"
          ? {
              externalPayeeName:
                mode === "new_contractor"
                  ? newContractorName.trim()
                  : selectedExternalName || chosenContr?.name || aliasRaw,
              expenseItemId: selectedExpenseItemId || null,
              costType: chosenEp?.defaultCostType || selectedCostType || "delivery",
              newContractorVat: chosenEp?.vatApplicable || newContractorVat || "No",
            }
          : {}),
      };

      const res = await fetch("/api/pma/commissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bodyPayload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.success === false) {
        throw new Error(data?.error || "Failed to link commission payee.");
      }

      if (alert.alertKey) {
        await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "resolve_proactive_alert",
            alertKey: alert.alertKey,
            ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
            clientName: resolvedClientName,
            sessionId,
            alertData: alert,
            rowIndex: alert.rowIndex,
            resolution: `Linked commission payee alias ${aliasRaw}`,
          }),
        }).catch(() => {});
      }

      invalidateCachedClientData?.(resolvedClientId || resolvedClientName);
      setFeedback({
        type: "success",
        text: `Linked "${aliasRaw}" and updated forecasts.`,
      });
      if (typeof onResolved === "function") {
        setTimeout(() => onResolved(alert), 220);
      }
    } catch (err) {
      setFeedback({ type: "error", text: cleanErr(err?.message || "Failed to link payee.") });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", display: "flex", flexDirection: "column", gap: "6px", marginTop: "4px", marginBottom: "6px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
        <span>
          <strong>CRM payee name:</strong> {aliasRaw}
        </span>
        <span style={{ padding: "1px 8px", borderRadius: "999px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, background: "#fef2f2", color: "#b91c1c", border: "1px solid #fecaca" }}>
          {agreementCount} {agreementCount === 1 ? "agreement" : "agreements"} · {fmtMoney(totalEffectiveAmount, currencySymbol, thousandsSeparator)}
        </span>
      </div>

      {deals.length > 0 && (
        <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "7px 10px", display: "flex", flexDirection: "column", gap: "3px" }}>
          {deals.slice(0, 5).map((d, idx) => (
            <div key={d.commissionId || idx} style={{ display: "flex", justifyContent: "space-between", gap: "10px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
              <span style={{ color: "#1e293b", fontWeight: 500, minWidth: 0, overflowWrap: "anywhere" }}>
                {formatClientNameDisplay(d.customerName)} — {d.jobName || "Untitled job"}
                <span style={{ color: "#64748b", fontWeight: 400 }}> ({d.tabType === "pipeline" ? "Pipeline" : "Confirmed"})</span>
              </span>
              <span style={{ fontWeight: 600, color: "#0f172a", whiteSpace: "nowrap" }}>{fmtMoney(d.effectiveAmount, currencySymbol, thousandsSeparator)}</span>
            </div>
          ))}
          {deals.length > 5 && (
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
              and {deals.length - 5} more deal{deals.length - 5 === 1 ? "" : "s"}
            </div>
          )}
        </div>
      )}

      {canEdit && (
        <div style={{ marginTop: "4px", padding: "10px 12px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", display: "flex", flexDirection: "column", gap: "8px" }}>
          <div style={{ display: "flex", gap: "12px", flexWrap: "wrap", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer" }}>
              <input type="radio" name={`comm-link-mode-${alert.alertKey}`} checked={mode === "contractor"} onChange={() => setMode("contractor")} />
              <span>Link to external payee</span>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer" }}>
              <input type="radio" name={`comm-link-mode-${alert.alertKey}`} checked={mode === "employee"} onChange={() => setMode("employee")} />
              <span>Link to employee</span>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer" }}>
              <input type="radio" name={`comm-link-mode-${alert.alertKey}`} checked={mode === "new_contractor"} onChange={() => setMode("new_contractor")} />
              <span>Create new external payee</span>
            </label>
          </div>

          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
            {mode === "contractor" && (() => {
              const savedEps = externalPayees.filter((ep) => ep.source !== "direct_cost");
              const dcEps = externalPayees.filter((ep) => ep.source === "direct_cost");
              const epNormSet = new Set(externalPayees.map((ep) => String(ep?.name || "").trim().toLowerCase()));
              const dedupedContrs = contractors.filter(
                (c) => !epNormSet.has(String(c?.name || "").trim().toLowerCase())
              );
              return (
              <select
                value={selectedExternalName ? `ep:${selectedExternalName}` : selectedContractorId ? `ct:${selectedContractorId}` : ""}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v.startsWith("ep:")) {
                    setSelectedExternalName(v.slice(3));
                    setSelectedContractorId("");
                  } else if (v.startsWith("ct:")) {
                    setSelectedExternalName("");
                    setSelectedContractorId(v.slice(3));
                  } else {
                    setSelectedExternalName("");
                    setSelectedContractorId("");
                  }
                }}
                disabled={saving}
                style={{ minWidth: 0, flex: "1 1 200px", width: "min(260px, 100%)", maxWidth: "100%", boxSizing: "border-box", padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", background: "#ffffff" }}
              >
                <option value="">Select existing external payee...</option>
                {savedEps.length > 0 && (
                  <optgroup label="Saved external payees">
                    {savedEps.map((ep) => (
                      <option key={`ep:${ep.name}`} value={`ep:${ep.name}`}>{ep.name}</option>
                    ))}
                  </optgroup>
                )}
                {(dcEps.length > 0 || dedupedContrs.length > 0) && (
                  <optgroup label="Direct cost contractors">
                    {dcEps.map((ep) => (
                      <option key={`ep:${ep.name}`} value={`ep:${ep.name}`}>{ep.name}</option>
                    ))}
                    {dedupedContrs.map((c) => (
                      <option key={`ct:${c.id}`} value={`ct:${c.id}`}>{c.name}</option>
                    ))}
                  </optgroup>
                )}
              </select>
              );
            })()}

            {mode === "employee" && (
              <select
                value={selectedEmployeeId}
                onChange={(e) => setSelectedEmployeeId(e.target.value)}
                disabled={saving}
                style={{ minWidth: 0, flex: "1 1 200px", width: "min(260px, 100%)", maxWidth: "100%", boxSizing: "border-box", padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", background: "#ffffff" }}
              >
                <option value="">Select existing employee...</option>
                {employees.map((emp) => (
                  <option key={emp.id} value={emp.id}>{emp.name}</option>
                ))}
              </select>
            )}

            {mode === "new_contractor" && (
              <>
                <input
                  type="text"
                  value={newContractorName}
                  onChange={(e) => setNewContractorName(e.target.value)}
                  placeholder="External payee name"
                  disabled={saving}
                  style={{ minWidth: 0, flex: "1 1 180px", maxWidth: "100%", boxSizing: "border-box", padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", background: "#ffffff" }}
                />
                <select
                  value={selectedCostType}
                  onChange={(e) => setSelectedCostType(e.target.value)}
                  disabled={saving}
                  style={{ minWidth: 0, maxWidth: "100%", boxSizing: "border-box", padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", background: "#ffffff" }}
                >
                  <option value="delivery">Other costs - delivery</option>
                  <option value="non_delivery">Other costs - non-delivery</option>
                </select>
                {expenseCategories.length > 0 && (
                  <select
                    value={selectedExpenseItemId}
                    onChange={(e) => setSelectedExpenseItemId(e.target.value)}
                    disabled={saving}
                    style={{ minWidth: 0, maxWidth: "100%", boxSizing: "border-box", padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", background: "#ffffff" }}
                  >
                    <option value="">Default expense category</option>
                    {expenseCategories.map((c) => (
                      <option key={c.id} value={c.id}>{c.name}</option>
                    ))}
                  </select>
                )}
                <select
                  value={newContractorVat}
                  onChange={(e) => setNewContractorVat(e.target.value)}
                  disabled={saving}
                  style={{ minWidth: 0, maxWidth: "100%", boxSizing: "border-box", padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", background: "#ffffff" }}
                >
                  <option value="No">VAT: No</option>
                  <option value="Yes">VAT: Yes</option>
                </select>
              </>
            )}

            <button
              type="button"
              className="triage-btn"
              disabled={saving}
              onClick={handleLinkPayee}
              style={{
                padding: "5px 12px",
                borderRadius: "5px",
                border: "none",
                background: "#023f98",
                color: "#ffffff",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: saving ? "wait" : "pointer",
                opacity: saving ? 0.7 : 1,
              }}
            >
              {saving
                ? "Linking..."
                : mode === "new_contractor"
                  ? "Create external payee & link"
                  : "Save alias & link"}
            </button>

            {typeof onOpenCommissions === "function" && (
              <button
                type="button"
                className="triage-btn"
                onClick={onOpenCommissions}
                style={{
                  padding: "5px 10px",
                  borderRadius: "5px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Open commissions
              </button>
            )}
          </div>

          {feedback && (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: feedback.type === "error" ? "#dc2626" : "#15803d" }}>
              {feedback.text}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
