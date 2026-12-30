import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Spinner from "../../Spinner";
import { useModalEscape } from "../../../hooks/useModalEscape";
import { useMobileVisualViewport } from "../../../hooks/useMobileVisualViewport";
import { summarizeBankReconRuleConditions } from "../../../utils/bankReconRulesAndLearningEngine";
import { sanitizeSpreadsheetTerms } from "../../../utils/helpers";
import { toast } from "../../../utils/toastManager";
import { VALID_RECON_CATEGORIES } from "./reconWorkflowUtils";

function emptyDraftRule(prefill = null, defaultCategory = "Outgoings") {
  return {
    id: prefill?.id || "",
    rule_name: prefill?.rule_name || "",
    priority: prefill?.priority ?? 100,
    is_active: prefill?.is_active !== false,
    direction: prefill?.direction || "any",
    account_name_match: prefill?.account_name_match || "",
    payee_match_mode: prefill?.payee_match_mode || "contains",
    payee_pattern: prefill?.payee_pattern || "",
    reference_match_mode: prefill?.reference_match_mode || "any",
    reference_pattern: prefill?.reference_pattern || "",
    particulars_pattern: prefill?.particulars_pattern || "",
    amount_min: prefill?.amount_min ?? "",
    amount_max: prefill?.amount_max ?? "",
    day_of_month_min: prefill?.day_of_month_min ?? "",
    day_of_month_max: prefill?.day_of_month_max ?? "",
    action_mode: prefill?.action_mode || "single",
    target_cash_category: prefill?.target_cash_category || defaultCategory,
    target_pl_category: prefill?.target_pl_category || "",
    target_vat_applies: prefill?.target_vat_applies || "",
    split_template:
      Array.isArray(prefill?.split_template) && prefill.split_template.length >= 2
        ? prefill.split_template.map((l, i) => ({ ...l, _uid: `tpl_${i}_${Date.now()}` }))
        : [
            { _uid: "tpl_0", allocationMode: "percent", value: "50", direction: prefill?.direction === "inflow" ? "inflow" : "outflow", cashCategory: defaultCategory, plCategory: "", vatApplies: "No", note: "" },
            { _uid: "tpl_1", allocationMode: "remainder", value: "", direction: prefill?.direction === "inflow" ? "inflow" : "outflow", cashCategory: defaultCategory, plCategory: "", vatApplies: "No", note: "" },
          ],
  };
}

export default function ReconManageRulesDrawer({
  isOpen,
  clientId,
  clientName,
  monthKey,
  trackedBankAccounts = [],
  plOptions = [],
  prefillRule = null,
  canViewSalaries = true,
  isAdmin = false,
  isReadOnly = false,
  onClose,
  onRulesChanged,
}) {
  const [rules, setRules] = useState([]);
  const [schemaReady, setSchemaReady] = useState(true);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(() => emptyDraftRule(null));
  const [applyNow, setApplyNow] = useState(true);
  const [error, setError] = useState("");

  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  useModalEscape(Boolean(isOpen), onClose, { isSaving: saving });

  const availableCategories = useMemo(
    () =>
      canViewSalaries
        ? VALID_RECON_CATEGORIES
        : VALID_RECON_CATEGORIES.filter((c) => c !== "Salaries" && c !== "Dividends"),
    [canViewSalaries]
  );

  const fmtErr = useCallback(
    (msg, fallback) => (isAdmin ? String(msg || fallback) : sanitizeSpreadsheetTerms(String(msg || fallback))),
    [isAdmin]
  );

  const reqSeqRef = useRef(0);
  const abortRef = useRef(null);

  const loadRules = useCallback(async () => {
    if (!clientId) return;
    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams({ clientId, clientName });
      const resp = await fetch(`/api/pma/bank-recon-rules-and-splits?${qs.toString()}`, { signal: controller.signal });
      const json = await resp.json().catch(() => ({}));
      if (seq !== reqSeqRef.current) return;
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to load rules.");
      }
      setRules(Array.isArray(json.rules) ? json.rules : []);
      setSchemaReady(Boolean(json.schemaStatus?.rulesTableReady));
    } catch (err) {
      if (err?.name === "AbortError" || seq !== reqSeqRef.current) return;
      setError(fmtErr(err?.message, "Failed to load rules."));
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [clientId, clientName, fmtErr]);

  useEffect(() => {
    setRules([]);
    setError("");
    return () => {
      reqSeqRef.current += 1;
      if (abortRef.current) abortRef.current.abort();
    };
  }, [clientId, clientName]);

  useEffect(() => {
    if (!isOpen) return;
    loadRules();
    if (prefillRule) {
      setDraft(emptyDraftRule(prefillRule, availableCategories[0] || "Outgoings"));
      setEditing(true);
      setApplyNow(true);
    } else {
      setEditing(false);
    }
  }, [isOpen, prefillRule, loadRules, availableCategories]);

  if (!isOpen) return null;

  const accountNames = (trackedBankAccounts || [])
    .map((a) => String(typeof a === "string" ? a : a?.name || "").trim())
    .filter(Boolean);

  const handleSaveRule = async () => {
    if (isReadOnly) return;
    setSaving(true);
    setError("");
    try {
      const payload = {
        ...draft,
        priority: parseInt(String(draft.priority || 100), 10) || 100,
        split_template:
          draft.action_mode === "split"
            ? draft.split_template.map(({ _uid, ...rest }) => rest)
            : [],
      };
      const resp = await fetch("/api/pma/bank-recon-rules-and-splits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_rule",
          clientId,
          clientName,
          rule: payload,
          ...(applyNow && monthKey ? { applyToMonthKey: monthKey } : {}),
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to save rule.");
      }
      const applied = Number(json.appliedCount || 0);
      toast.success(
        applied > 0
          ? `Saved rule and applied to ${applied} matching transaction${applied === 1 ? "" : "s"}.`
          : "Saved reconciliation rule."
      );
      setEditing(false);
      await loadRules();
      await onRulesChanged?.(applied > 0);
    } catch (err) {
      setError(fmtErr(err?.message, "Failed to save rule."));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (rule) => {
    if (isReadOnly || rule.isRestricted) return;
    setSaving(true);
    try {
      const resp = await fetch("/api/pma/bank-recon-rules-and-splits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_rule",
          clientId,
          clientName,
          rule: { ...rule, is_active: !rule.is_active },
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) throw new Error(json.error || "Failed to update rule.");
      await loadRules();
      await onRulesChanged?.(false);
    } catch (err) {
      toast.error(fmtErr(err?.message, "Failed to update rule."));
    } finally {
      setSaving(false);
    }
  };

  const handleApplyRuleNow = async (rule) => {
    if (isReadOnly || !monthKey || rule.isRestricted) return;
    setSaving(true);
    try {
      const resp = await fetch("/api/pma/bank-recon-rules-and-splits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_rule",
          clientId,
          clientName,
          rule,
          applyToMonthKey: monthKey,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) throw new Error(json.error || "Failed to apply rule.");
      const applied = Number(json.appliedCount || 0);
      toast.success(
        applied > 0
          ? `Applied "${rule.rule_name}" to ${applied} transaction${applied === 1 ? "" : "s"}.`
          : `No matching transactions found for "${rule.rule_name}" this month.`
      );
      await loadRules();
      await onRulesChanged?.(applied > 0);
    } catch (err) {
      toast.error(fmtErr(err?.message, "Failed to apply rule."));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteRule = async (rule) => {
    if (isReadOnly || rule.isRestricted) return;
    if (typeof window !== "undefined" && !window.confirm(`Delete rule "${rule.rule_name}"?`)) return;
    setSaving(true);
    try {
      const resp = await fetch("/api/pma/bank-recon-rules-and-splits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_rule",
          clientId,
          clientName,
          ruleId: rule.id,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) throw new Error(json.error || "Failed to delete rule.");
      toast.success(`Deleted rule "${rule.rule_name}".`);
      await loadRules();
      await onRulesChanged?.(false);
    } catch (err) {
      toast.error(fmtErr(err?.message, "Failed to delete rule."));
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
      background: "rgba(15, 23, 42, 0.38)",
      display: "flex",
      justifyContent: "flex-end",
      zIndex: 1035,
    }}>
      <div style={{ width: "100%", maxWidth: "560px", height: "100%", overflowY: "auto", background: "#ffffff", boxShadow: "-10px 0 30px rgba(15, 23, 42, 0.16)", padding: "calc(20px + env(safe-area-inset-top, 0px)) max(22px, env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) 22px", boxSizing: "border-box", display: "flex", flexDirection: "column", gap: "14px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
              Categorisation rules
            </h3>
            <p style={{ margin: "3px 0 0", fontSize: "12px", color: "#64748b" }}>
              Evaluated in priority order after accounting matches and before automatic learning.
            </p>
          </div>
          <button type="button" onClick={onClose} style={{ background: "none", border: "none", fontSize: "16px", color: "#64748b", cursor: "pointer" }}>
            ✕
          </button>
        </div>

        {!schemaReady && (
          <div style={{ padding: "10px 12px", borderRadius: "8px", background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", fontSize: "12px" }}>
            Rules storage is awaiting database setup. Once enabled, rules can be created and applied here.
          </div>
        )}

        {error && (
          <div style={{ padding: "9px 12px", borderRadius: "8px", background: "#fef2f2", border: "1px solid #fecaca", color: "#991b1b", fontSize: "12px" }}>
            {error}
          </div>
        )}

        {!editing ? (
          <>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ fontSize: "12px", fontWeight: "600", color: "#475569" }}>
                {rules.length} rule{rules.length === 1 ? "" : "s"}
              </span>
              {!isReadOnly && schemaReady && (
                <button
                  type="button"
                  onClick={() => {
                    setDraft(emptyDraftRule(null, availableCategories[0] || "Outgoings"));
                    setApplyNow(true);
                    setEditing(true);
                  }}
                  style={{ padding: "6px 12px", borderRadius: "7px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "12px", fontWeight: "600", cursor: "pointer" }}
                >
                  New rule
                </button>
              )}
            </div>

            {loading ? (
              <div style={{ padding: "24px", display: "flex", alignItems: "center", gap: "8px", color: "#64748b", fontSize: "12.5px" }}>
                <Spinner size={15} />
                <span>Loading rules...</span>
              </div>
            ) : rules.length === 0 ? (
              <div style={{ padding: "24px 16px", background: "#f8fafc", border: "1px dashed #cbd5e1", borderRadius: "10px", textAlign: "center", fontSize: "12.5px", color: "#64748b" }}>
                No rules yet. Create a rule for recurring payees, HMRC references, or automatic splits.
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                {rules.map((r) => (
                  <div
                    key={r.id}
                    style={{
                      padding: "11px 12px",
                      borderRadius: "9px",
                      border: "1px solid #e2e8f0",
                      background: r.is_active === false ? "#f8fafc" : "#ffffff",
                      opacity: r.is_active === false ? 0.72 : 1,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                      <div style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a" }}>
                        <span style={{ fontSize: "11px", fontWeight: "600", color: "#64748b", marginRight: "6px" }}>
                          #{r.priority}
                        </span>
                        {r.rule_name}
                      </div>
                      <span
                        style={{
                          padding: "2px 8px",
                          borderRadius: "999px",
                          fontSize: "11px",
                          fontWeight: "600",
                          background: r.action_mode === "split" ? "#eef2ff" : "#eff6ff",
                          color: r.action_mode === "split" ? "#3730a3" : "#1d4ed8",
                        }}
                      >
                        {r.isRestricted
                          ? "Restricted"
                          : r.action_mode === "split"
                            ? `Split (${(r.split_template || []).length})`
                            : r.target_cash_category}
                      </span>
                    </div>
                    {!r.isRestricted && (
                      <div style={{ marginTop: "4px", fontSize: "11.5px", color: "#475569" }}>
                        {summarizeBankReconRuleConditions(r)}
                      </div>
                    )}
                    <div style={{ marginTop: "8px", display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <span style={{ fontSize: "11px", color: "#64748b" }}>
                        Matched {Number(r.times_matched || 0)} time{Number(r.times_matched || 0) === 1 ? "" : "s"}
                      </span>
                      {!isReadOnly && !r.isRestricted && (
                        <div style={{ display: "flex", gap: "6px" }}>
                          {monthKey && r.is_active !== false && (
                            <button type="button" disabled={saving} onClick={() => handleApplyRuleNow(r)} style={{ padding: "3px 8px", borderRadius: "5px", border: "1px solid #bfdbfe", background: "#eff6ff", color: "#1d4ed8", fontSize: "11px", fontWeight: "600", cursor: "pointer" }}>
                              Apply now
                            </button>
                          )}
                          <button type="button" disabled={saving} onClick={() => handleToggleActive(r)} style={{ padding: "3px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "11px", cursor: "pointer" }}>
                            {r.is_active === false ? "Enable" : "Pause"}
                          </button>
                          <button type="button" disabled={saving} onClick={() => { setDraft(emptyDraftRule(r)); setEditing(true); }} style={{ padding: "3px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "11px", cursor: "pointer" }}>
                            Edit
                          </button>
                          <button type="button" disabled={saving} onClick={() => handleDeleteRule(r)} style={{ padding: "3px 8px", borderRadius: "5px", border: "1px solid #fecaca", background: "#fef2f2", color: "#b91c1c", fontSize: "11px", cursor: "pointer" }}>
                            Delete
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "10px", fontSize: "12.5px" }}>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 84px", gap: "8px" }}>
              <div>
                <label style={{ display: "block", fontSize: "11.5px", fontWeight: "600", color: "#334155", marginBottom: "3px" }}>
                  Rule name
                </label>
                <input
                  type="text"
                  value={draft.rule_name}
                  onChange={(e) => setDraft((p) => ({ ...p, rule_name: e.target.value }))}
                  placeholder="e.g. HMRC PAYE monthly"
                  style={{ width: "100%", minWidth: 0, padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", boxSizing: "border-box" }}
                />
              </div>
              <div>
                <label style={{ display: "block", fontSize: "11.5px", fontWeight: "600", color: "#334155", marginBottom: "3px" }}>
                  Priority
                </label>
                <input
                  type="number"
                  min="1"
                  max="9999"
                  value={draft.priority}
                  onChange={(e) => setDraft((p) => ({ ...p, priority: e.target.value }))}
                  style={{ width: "100%", minWidth: 0, padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", boxSizing: "border-box" }}
                />
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
              <div>
                <label style={{ display: "block", fontSize: "11.5px", fontWeight: "600", color: "#334155", marginBottom: "3px" }}>Direction</label>
                <select value={draft.direction} onChange={(e) => setDraft((p) => ({ ...p, direction: e.target.value }))} style={{ width: "100%", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px", background: "#ffffff" }}>
                  <option value="any">Any direction</option>
                  <option value="outflow">Money out</option>
                  <option value="inflow">Money in</option>
                </select>
              </div>
              <div>
                <label style={{ display: "block", fontSize: "11.5px", fontWeight: "600", color: "#334155", marginBottom: "3px" }}>Account</label>
                <select value={draft.account_name_match} onChange={(e) => setDraft((p) => ({ ...p, account_name_match: e.target.value }))} style={{ width: "100%", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px", background: "#ffffff" }}>
                  <option value="">Any account</option>
                  {accountNames.map((a) => (
                    <option key={a} value={a}>{a}</option>
                  ))}
                </select>
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "130px 1fr", gap: "8px" }}>
              <div>
                <label style={{ display: "block", fontSize: "11.5px", fontWeight: "600", color: "#334155", marginBottom: "3px" }}>Payee match</label>
                <select value={draft.payee_match_mode} onChange={(e) => setDraft((p) => ({ ...p, payee_match_mode: e.target.value }))} style={{ width: "100%", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px", background: "#ffffff" }}>
                  <option value="contains">Contains</option>
                  <option value="exact">Exact match</option>
                  <option value="prefix">Starts with</option>
                  <option value="any">Any payee</option>
                </select>
              </div>
              <div>
                <label style={{ display: "block", fontSize: "11.5px", fontWeight: "600", color: "#334155", marginBottom: "3px" }}>Payee text</label>
                <input type="text" disabled={draft.payee_match_mode === "any"} value={draft.payee_pattern} onChange={(e) => setDraft((p) => ({ ...p, payee_pattern: e.target.value }))} placeholder="e.g. HMRC" style={{ width: "100%", minWidth: 0, padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", boxSizing: "border-box" }} />
              </div>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "180px 1fr", gap: "8px" }}>
              <div>
                <label style={{ display: "block", fontSize: "11.5px", fontWeight: "600", color: "#334155", marginBottom: "3px" }}>Reference match</label>
                <select value={draft.reference_match_mode} onChange={(e) => setDraft((p) => ({ ...p, reference_match_mode: e.target.value }))} style={{ width: "100%", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px", background: "#ffffff" }}>
                  <option value="any">Any reference</option>
                  <option value="contains">Contains</option>
                  <option value="exact">Exact match</option>
                  <option value="prefix">Starts with</option>
                  <option value="hmrc_vat">HMRC VAT (9-digit VRN)</option>
                  <option value="hmrc_paye">HMRC PAYE (AO ref)</option>
                  <option value="hmrc_corp_tax">HMRC Corp tax (UTR ref)</option>
                </select>
              </div>
              <div>
                <label style={{ display: "block", fontSize: "11.5px", fontWeight: "600", color: "#334155", marginBottom: "3px" }}>Reference text</label>
                <input
                  type="text"
                  disabled={["any", "hmrc_vat", "hmrc_paye", "hmrc_corp_tax"].includes(draft.reference_match_mode)}
                  value={draft.reference_pattern}
                  onChange={(e) => setDraft((p) => ({ ...p, reference_pattern: e.target.value }))}
                  placeholder="Optional reference text"
                  style={{ width: "100%", minWidth: 0, padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", boxSizing: "border-box" }}
                />
              </div>
            </div>

            <div>
              <label style={{ display: "block", fontSize: "11.5px", fontWeight: "600", color: "#334155", marginBottom: "3px" }}>Description contains (optional)</label>
              <input type="text" value={draft.particulars_pattern} onChange={(e) => setDraft((p) => ({ ...p, particulars_pattern: e.target.value }))} placeholder="Optional keyword" style={{ width: "100%", minWidth: 0, padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", boxSizing: "border-box" }} />
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", gap: "6px" }}>
              <div>
                <label style={{ display: "block", fontSize: "11px", color: "#475569", marginBottom: "2px" }}>Min £</label>
                <input type="number" step="0.01" min="0" value={draft.amount_min} onChange={(e) => setDraft((p) => ({ ...p, amount_min: e.target.value }))} style={{ width: "100%", minWidth: 0, padding: "5px 6px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px", boxSizing: "border-box" }} />
              </div>
              <div>
                <label style={{ display: "block", fontSize: "11px", color: "#475569", marginBottom: "2px" }}>Max £</label>
                <input type="number" step="0.01" min="0" value={draft.amount_max} onChange={(e) => setDraft((p) => ({ ...p, amount_max: e.target.value }))} style={{ width: "100%", minWidth: 0, padding: "5px 6px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px", boxSizing: "border-box" }} />
              </div>
              <div>
                <label style={{ display: "block", fontSize: "11px", color: "#475569", marginBottom: "2px" }}>Day from</label>
                <input type="number" min="1" max="31" value={draft.day_of_month_min} onChange={(e) => setDraft((p) => ({ ...p, day_of_month_min: e.target.value }))} style={{ width: "100%", minWidth: 0, padding: "5px 6px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px", boxSizing: "border-box" }} />
              </div>
              <div>
                <label style={{ display: "block", fontSize: "11px", color: "#475569", marginBottom: "2px" }}>Day to</label>
                <input type="number" min="1" max="31" value={draft.day_of_month_max} onChange={(e) => setDraft((p) => ({ ...p, day_of_month_max: e.target.value }))} style={{ width: "100%", minWidth: 0, padding: "5px 6px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px", boxSizing: "border-box" }} />
              </div>
            </div>

            <div style={{ borderTop: "1px solid #e2e8f0", paddingTop: "10px" }}>
              <label style={{ display: "block", fontSize: "11.5px", fontWeight: "600", color: "#334155", marginBottom: "5px" }}>Action</label>
              <div style={{ display: "flex", gap: "8px", marginBottom: "8px" }}>
                {[
                  { id: "single", label: "Single category" },
                  { id: "split", label: "Split across categories" },
                ].map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setDraft((p) => ({ ...p, action_mode: opt.id }))}
                    style={{
                      padding: "5px 11px",
                      borderRadius: "6px",
                      border: draft.action_mode === opt.id ? "1.5px solid #0047AB" : "1px solid #cbd5e1",
                      background: draft.action_mode === opt.id ? "#eff6ff" : "#ffffff",
                      color: draft.action_mode === opt.id ? "#0047AB" : "#475569",
                      fontSize: "12px",
                      fontWeight: "600",
                      cursor: "pointer",
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {draft.action_mode === "single" ? (
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 96px", gap: "8px" }}>
                  <select value={draft.target_cash_category} onChange={(e) => setDraft((p) => ({ ...p, target_cash_category: e.target.value }))} style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px", background: "#ffffff" }}>
                    {availableCategories.map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </select>
                  {draft.target_cash_category === "Outgoings" && plOptions.length > 0 ? (
                    <select value={draft.target_pl_category} onChange={(e) => setDraft((p) => ({ ...p, target_pl_category: e.target.value }))} style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px", background: "#ffffff" }}>
                      <option value="">P&amp;L category (optional)</option>
                      {plOptions.map((o) => (
                        <option key={o} value={o}>{o}</option>
                      ))}
                    </select>
                  ) : (
                    <div />
                  )}
                  <select value={draft.target_vat_applies} onChange={(e) => setDraft((p) => ({ ...p, target_vat_applies: e.target.value }))} style={{ padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12px", background: "#ffffff" }}>
                    <option value="">VAT: auto</option>
                    <option value="Yes">VAT: 20%</option>
                    <option value="No">No VAT</option>
                  </select>
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                  {draft.split_template.map((leg, i) => (
                    <div key={leg._uid || i} style={{ display: "grid", gridTemplateColumns: "92px 72px 1fr 24px", gap: "6px", alignItems: "center" }}>
                      <select
                        value={leg.allocationMode}
                        onChange={(e) =>
                          setDraft((p) => ({
                            ...p,
                            split_template: p.split_template.map((x, xi) =>
                              xi === i ? { ...x, allocationMode: e.target.value } : x
                            ),
                          }))
                        }
                        style={{ minWidth: 0, padding: "5px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "11.5px", background: "#ffffff" }}
                      >
                        <option value="fixed">Fixed £</option>
                        <option value="percent">Percent %</option>
                        <option value="remainder">Remainder</option>
                      </select>
                      <input
                        type="number"
                        step="0.01"
                        disabled={leg.allocationMode === "remainder"}
                        value={leg.allocationMode === "remainder" ? "" : (leg.value ?? "")}
                        placeholder={leg.allocationMode === "remainder" ? "Auto" : "0"}
                        onChange={(e) =>
                          setDraft((p) => ({
                            ...p,
                            split_template: p.split_template.map((x, xi) =>
                              xi === i ? { ...x, value: e.target.value } : x
                            ),
                          }))
                        }
                        style={{ minWidth: 0, width: "100%", padding: "5px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "11.5px", boxSizing: "border-box" }}
                      />
                      <select
                        value={leg.cashCategory}
                        onChange={(e) =>
                          setDraft((p) => ({
                            ...p,
                            split_template: p.split_template.map((x, xi) =>
                              xi === i ? { ...x, cashCategory: e.target.value, plCategory: e.target.value === "Outgoings" ? x.plCategory || "" : "" } : x
                            ),
                          }))
                        }
                        style={{ minWidth: 0, padding: "5px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "11.5px", background: "#ffffff" }}
                      >
                        {availableCategories.map((c) => (
                          <option key={c} value={c}>{c}</option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={draft.split_template.length <= 2}
                        onClick={() =>
                          setDraft((p) => ({
                            ...p,
                            split_template: p.split_template.filter((_, xi) => xi !== i),
                          }))
                        }
                        style={{ background: "none", border: "none", color: "#b91c1c", cursor: draft.split_template.length <= 2 ? "not-allowed" : "pointer" }}
                      >
                        ×
                      </button>
                      <div style={{ gridColumn: "1 / -1", display: "flex", gap: "6px", flexWrap: "wrap", alignItems: "center", paddingTop: "3px" }}>
                        <select
                          value={leg.direction || (draft.direction === "inflow" ? "inflow" : "outflow")}
                          onChange={(e) =>
                            setDraft((p) => ({
                              ...p,
                              split_template: p.split_template.map((x, xi) =>
                                xi === i ? { ...x, direction: e.target.value } : x
                              ),
                            }))
                          }
                          style={{ padding: "3px 6px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "11px", background: "#ffffff" }}
                        >
                          <option value="outflow">Outflow</option>
                          <option value="inflow">Inflow</option>
                        </select>
                        {leg.cashCategory === "Outgoings" && plOptions.length > 0 && (
                          <select
                            value={leg.plCategory || ""}
                            onChange={(e) =>
                              setDraft((p) => ({
                                ...p,
                                split_template: p.split_template.map((x, xi) =>
                                  xi === i ? { ...x, plCategory: e.target.value } : x
                                ),
                              }))
                            }
                            style={{ padding: "3px 6px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "11px", background: "#ffffff", maxWidth: "180px" }}
                          >
                            <option value="">P&amp;L category...</option>
                            {plOptions.map((o) => (
                              <option key={o} value={o}>{o}</option>
                            ))}
                          </select>
                        )}
                        <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11px", color: "#475569", cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            checked={String(leg.vatApplies || "No") === "Yes"}
                            onChange={(e) =>
                              setDraft((p) => ({
                                ...p,
                                split_template: p.split_template.map((x, xi) =>
                                  xi === i ? { ...x, vatApplies: e.target.checked ? "Yes" : "No" } : x
                                ),
                              }))
                            }
                          />
                          <span>VAT</span>
                        </label>
                      </div>
                    </div>
                  ))}
                  <button
                    type="button"
                    onClick={() =>
                      setDraft((p) => ({
                        ...p,
                        split_template: [
                          ...p.split_template,
                          { _uid: `tpl_${Date.now()}`, allocationMode: "fixed", value: "0", direction: p.direction === "inflow" ? "inflow" : "outflow", cashCategory: availableCategories[0] || "Outgoings", plCategory: "", vatApplies: "No", note: "" },
                        ],
                      }))
                    }
                    style={{ alignSelf: "flex-start", padding: "4px 9px", borderRadius: "5px", border: "1px solid #cbd5e1", background: "#f8fafc", color: "#334155", fontSize: "11.5px", fontWeight: "600", cursor: "pointer" }}
                  >
                    Add split line
                  </button>
                </div>
              )}
            </div>

            {monthKey && (
              <label style={{ display: "flex", alignItems: "center", gap: "7px", marginTop: "4px", fontSize: "12px", color: "#334155", cursor: "pointer" }}>
                <input type="checkbox" checked={applyNow} onChange={(e) => setApplyNow(e.target.checked)} />
                <span>Apply immediately to matching transactions this month</span>
              </label>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "10px" }}>
              <button type="button" disabled={saving} onClick={() => setEditing(false)} style={{ padding: "7px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "12.5px", fontWeight: "600", cursor: "pointer" }}>
                Cancel
              </button>
              <button type="button" disabled={saving} onClick={handleSaveRule} style={{ padding: "7px 16px", borderRadius: "6px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "12.5px", fontWeight: "600", cursor: "pointer", display: "inline-flex", alignItems: "center", gap: "6px" }}>
                {saving && <Spinner size={12} color="#ffffff" />}
                <span>Save rule</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
