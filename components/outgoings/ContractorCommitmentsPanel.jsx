import React, { useState, useEffect, useCallback } from "react";
import Spinner from "../Spinner";
import { toast } from "../../utils/toastManager";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";

export default function ContractorCommitmentsPanel({
  clientId,
  clientName,
  outgoingItemId,
  contractorName = "",
  currencySymbol = "£",
  isReadOnly = false,
  canManage = false,
  onMutated,
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [commitments, setCommitments] = useState([]);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState({
    title: "",
    supplierMatchName: "",
    commitmentType: "fixed_monthly",
    monthlyAmount: "",
    dayRate: "",
    daysPerMonth: "10",
    paymentLagDays: "30",
    startYm: new Date().toISOString().slice(0, 7),
    endYm: "",
    vatApplicable: "Yes",
    invoiceTiming: "Curr",
  });

  const fetchCommitments = useCallback(async () => {
    if (!outgoingItemId || (!clientId && !clientName)) return;
    setLoading(true);
    setErrorMsg("");
    try {
      const qs = new URLSearchParams({
        clientId: clientId || "",
        clientName: clientName || "",
        outgoingItemId: outgoingItemId || "",
      });
      const resp = await fetch(`/api/portal/contractor-commitments?${qs.toString()}`);
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json?.success) throw new Error(json?.error || "Failed loading commitments.");
      setCommitments(Array.isArray(json.commitments) ? json.commitments : []);
    } catch (err) {
      setErrorMsg(sanitizeSpreadsheetTerms(err?.message || "Failed loading commitments."));
    } finally {
      setLoading(false);
    }
  }, [clientId, clientName, outgoingItemId]);

  useEffect(() => {
    if (open) fetchCommitments();
  }, [open, fetchCommitments]);

  if (!outgoingItemId) return null;

  const resetForm = () => {
    setEditingId(null);
    setForm({
      title: contractorName || "",
      supplierMatchName: contractorName || "",
      commitmentType: "fixed_monthly",
      monthlyAmount: "",
      dayRate: "",
      daysPerMonth: "10",
      paymentLagDays: "30",
      startYm: new Date().toISOString().slice(0, 7),
      endYm: "",
      vatApplicable: "Yes",
      invoiceTiming: "Curr",
    });
  };

  const handleSave = async () => {
    setErrorMsg("");
    setSaving(true);
    try {
      const resp = await fetch("/api/portal/contractor-commitments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save",
          clientId: clientId || "",
          clientName: clientName || "",
          outgoingItemId,
          commitment: {
            id: editingId || undefined,
            outgoingItemId,
            title: form.title || contractorName || "Monthly commitment",
            supplierMatchName: form.supplierMatchName || contractorName || "",
            commitmentType: form.commitmentType,
            monthlyAmount: parseFloat(form.monthlyAmount || "0") || 0,
            dayRate: parseFloat(form.dayRate || "0") || 0,
            daysPerMonth: parseFloat(form.daysPerMonth || "0") || 0,
            paymentLagDays: (() => {
              const p = parseInt(String(form.paymentLagDays ?? ""), 10);
              return Number.isFinite(p) && p >= 0 ? p : 30;
            })(),
            startYm: form.startYm,
            endYm: form.endYm || null,
            vatApplicable: form.vatApplicable,
            invoiceTiming: form.invoiceTiming,
          },
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json?.success) throw new Error(json?.error || "Could not save commitment.");
      toast.success(editingId ? "Commitment updated." : "Commitment saved.");
      resetForm();
      await fetchCommitments();
      if (typeof onMutated === "function") await onMutated(json);
    } catch (err) {
      setErrorMsg(sanitizeSpreadsheetTerms(err?.message || "Could not save commitment."));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id) => {
    setSaving(true);
    setErrorMsg("");
    try {
      const resp = await fetch("/api/portal/contractor-commitments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete",
          clientId: clientId || "",
          clientName: clientName || "",
          outgoingItemId,
          commitmentId: id,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json?.success) throw new Error(json?.error || "Could not remove commitment.");
      toast.success("Commitment removed.");
      await fetchCommitments();
      if (typeof onMutated === "function") await onMutated(json);
    } catch (err) {
      setErrorMsg(sanitizeSpreadsheetTerms(err?.message || "Could not remove commitment."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ marginTop: "10px", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px 12px", background: "#f8fafc" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
        <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#0f172a" }}>Recurring commitments</span>
        <button
          type="button"
          onClick={() => setOpen((p) => !p)}
          style={{ border: "1px solid #cbd5e1", background: "#ffffff", color: "#0f172a", borderRadius: "6px", padding: "3px 9px", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer" }}
        >
          {open ? "Hide" : "Manage"}
        </button>
      </div>

      {open && (
        <div style={{ marginTop: "10px", display: "flex", flexDirection: "column", gap: "8px" }}>
          {loading ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", display: "flex", alignItems: "center", gap: "6px" }}>
              <Spinner size={12} /> Loading commitments...
            </div>
          ) : commitments.length === 0 ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>No recurring commitments set yet.</div>
          ) : (
            commitments.map((c) => (
              <div
                key={c.id}
                style={{
                  border: "1px solid #e2e8f0",
                  borderRadius: "6px",
                  background: "#ffffff",
                  padding: "7px 9px",
                  display: "flex",
                  flexWrap: "wrap",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "6px",
                  fontSize: "var(--pma-text-sm, 12px)",
                }}
              >
                <div>
                  <div style={{ fontWeight: 600, color: "#0f172a" }}>{c.title}</div>
                  <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                    {c.commitmentType === "day_rate"
                      ? `${currencySymbol}${Number(c.dayRate).toFixed(2)}/day × ${c.daysPerMonth} days = ${currencySymbol}${Number(c.monthlyAmount).toFixed(2)}/m`
                      : `${currencySymbol}${Number(c.monthlyAmount).toFixed(2)}/m`}
                    {` · ${c.startYm}${c.endYm ? ` to ${c.endYm}` : " onwards"} · ${c.paymentLagDays}d lag`}
                  </div>
                </div>
                {canManage && !isReadOnly && (
                  <div style={{ display: "flex", gap: "6px" }}>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingId(c.id);
                        setForm({
                          title: c.title || "",
                          supplierMatchName: c.supplierMatchName || "",
                          commitmentType: c.commitmentType || "fixed_monthly",
                          monthlyAmount: String(c.monthlyAmount || ""),
                          dayRate: String(c.dayRate || ""),
                          daysPerMonth: String(c.daysPerMonth || ""),
                          paymentLagDays: String(c.paymentLagDays ?? 30),
                          startYm: c.startYm || "",
                          endYm: c.endYm || "",
                          vatApplicable: c.vatApplicable || "Yes",
                          invoiceTiming: c.invoiceTiming || "Curr",
                        });
                      }}
                      style={{ border: "1px solid #cbd5e1", background: "#fff", color: "#334155", borderRadius: "5px", padding: "2px 8px", fontSize: "var(--pma-text-xs, 11.5px)", cursor: "pointer" }}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => handleDelete(c.id)}
                      style={{ border: "1px solid #fecaca", background: "#fef2f2", color: "#b91c1c", borderRadius: "5px", padding: "2px 8px", fontSize: "var(--pma-text-xs, 11.5px)", cursor: "pointer" }}
                    >
                      Delete
                    </button>
                  </div>
                )}
              </div>
            ))
          )}

          {canManage && !isReadOnly && (
            <div style={{ borderTop: "1px solid #e2e8f0", paddingTop: "8px", display: "flex", flexDirection: "column", gap: "6px" }}>
              <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155" }}>
                {editingId ? "Edit commitment" : "Add commitment"}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                <input
                  type="text"
                  value={form.title}
                  onChange={(e) => setForm((p) => ({ ...p, title: e.target.value }))}
                  placeholder="Title (e.g. Monthly retainer)"
                  style={{ flex: "1 1 150px", fontSize: "var(--pma-text-sm, 12px)", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1" }}
                />
                <select
                  value={form.commitmentType}
                  onChange={(e) => setForm((p) => ({ ...p, commitmentType: e.target.value }))}
                  style={{ fontSize: "var(--pma-text-sm, 12px)", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#fff" }}
                >
                  <option value="fixed_monthly">Fixed monthly</option>
                  <option value="day_rate">Day rate</option>
                </select>
                {form.commitmentType === "fixed_monthly" ? (
                  <input
                    type="number"
                    step="0.01"
                    value={form.monthlyAmount}
                    onChange={(e) => setForm((p) => ({ ...p, monthlyAmount: e.target.value }))}
                    placeholder="Monthly amount"
                    style={{ width: "110px", fontSize: "var(--pma-text-sm, 12px)", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1" }}
                  />
                ) : (
                  <>
                    <input
                      type="number"
                      step="0.01"
                      value={form.dayRate}
                      onChange={(e) => setForm((p) => ({ ...p, dayRate: e.target.value }))}
                      placeholder="Day rate"
                      style={{ width: "90px", fontSize: "var(--pma-text-sm, 12px)", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1" }}
                    />
                    <input
                      type="number"
                      step="0.25"
                      value={form.daysPerMonth}
                      onChange={(e) => setForm((p) => ({ ...p, daysPerMonth: e.target.value }))}
                      placeholder="Days/m"
                      style={{ width: "75px", fontSize: "var(--pma-text-sm, 12px)", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1" }}
                    />
                  </>
                )}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center" }}>
                <input
                  type="month"
                  value={form.startYm}
                  onChange={(e) => setForm((p) => ({ ...p, startYm: e.target.value }))}
                  style={{ fontSize: "var(--pma-text-sm, 12px)", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1" }}
                />
                <input
                  type="month"
                  value={form.endYm}
                  onChange={(e) => setForm((p) => ({ ...p, endYm: e.target.value }))}
                  placeholder="End month"
                  style={{ fontSize: "var(--pma-text-sm, 12px)", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1" }}
                />
                <input
                  type="number"
                  min="0"
                  max="365"
                  value={form.paymentLagDays}
                  onChange={(e) => setForm((p) => ({ ...p, paymentLagDays: e.target.value }))}
                  placeholder="Lag days"
                  style={{ width: "75px", fontSize: "var(--pma-text-sm, 12px)", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1" }}
                />
                <button
                  type="button"
                  disabled={saving}
                  onClick={handleSave}
                  style={{
                    border: "none",
                    background: "#2563eb",
                    color: "#fff",
                    borderRadius: "6px",
                    padding: "4px 10px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    cursor: saving ? "not-allowed" : "pointer",
                  }}
                >
                  {editingId ? "Update" : "Add"}
                </button>
                {editingId && (
                  <button
                    type="button"
                    onClick={resetForm}
                    style={{ border: "1px solid #cbd5e1", background: "#fff", color: "#475569", borderRadius: "6px", padding: "4px 8px", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer" }}
                  >
                    Cancel
                  </button>
                )}
              </div>
            </div>
          )}

          {errorMsg && <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#b91c1c" }}>{errorMsg}</div>}
        </div>
      )}
    </div>
  );
}
