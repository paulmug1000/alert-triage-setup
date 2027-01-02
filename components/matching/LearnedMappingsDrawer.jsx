import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Spinner from "../Spinner";
import { useModalEscape } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, getSafeAreaOverlayPadding, scrollFieldIntoViewOnMobile } from "../../hooks/useMobileVisualViewport";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { toast } from "../../utils/toastManager";

const FILTER_TABS = [
  { id: "all", label: "All" },
  { id: "invoices", label: "Invoices" },
  { id: "expenses", label: "Suppliers and bills" },
  { id: "rules", label: "VAT and ignore rules" },
];

const KIND_LABELS = {
  invoice_contact_to_client: "Invoice contact alias",
  invoice_line_to_target: "Invoice line mapping",
  supplier_to_contractor: "Supplier to contractor",
  supplier_to_destination: "Supplier routing preference",
  supplier_to_job_target: "Supplier to job",
  supplier_phrase_to_target: "Supplier phrase rule",
  party_vat_default: "Default VAT treatment",
  recurring_alert_ignore: "Recurring ignore rule",
};

const INVOICE_KINDS = new Set(["invoice_contact_to_client", "invoice_line_to_target"]);
const EXPENSE_KINDS = new Set([
  "supplier_to_contractor",
  "supplier_to_destination",
  "supplier_to_job_target",
  "supplier_phrase_to_target",
]);
const RULE_KINDS = new Set(["party_vat_default", "recurring_alert_ignore"]);

const ADD_KIND_OPTIONS = [
  { value: "invoice_contact_to_client", label: "Invoice contact alias" },
  { value: "supplier_to_contractor", label: "Supplier to contractor" },
  { value: "supplier_to_destination", label: "Supplier routing preference" },
  { value: "supplier_to_job_target", label: "Supplier to job" },
  { value: "supplier_phrase_to_target", label: "Supplier phrase rule" },
  { value: "invoice_line_to_target", label: "Invoice line mapping" },
  { value: "party_vat_default", label: "Default VAT treatment" },
  { value: "recurring_alert_ignore", label: "Recurring ignore rule" },
];

const EMPTY_DRAFT = {
  affinityKind: "invoice_contact_to_client",
  sourceDisplay: "",
  contextDisplay: "",
  targetDisplay: "",
  targetKind: "pulse_client_job",
  targetClientName: "",
  targetSeriesName: "",
  partyScope: "exp_supplier",
  ignoreScope: "crm_pipe",
  isPinned: true,
};

const STRUCTURED_TARGET_KINDS = new Set([
  "invoice_line_to_target",
  "supplier_to_job_target",
  "supplier_phrase_to_target",
]);

function getDefaultDraftForKind(affinityKind) {
  return {
    ...EMPTY_DRAFT,
    affinityKind,
    targetDisplay:
      affinityKind === "party_vat_default"
        ? "Yes"
        : affinityKind === "supplier_to_destination"
          ? "Monthly contractors"
          : "",
    targetKind: "pulse_client_job",
    targetClientName: "",
    targetSeriesName: "",
  };
}

function getStatusPill(row) {
  if (!row.is_active) {
    return { label: "Paused", bg: "#F1F5F9", color: "#475569", border: "#CBD5E1" };
  }
  if (row.tier === "suppressed") {
    return { label: "Suppressed", bg: "#FEF2F2", color: "#991B1B", border: "#FECACA" };
  }
  if (row.tier === "confirmed" || row.is_pinned) {
    return { label: "Automated", bg: "#ECFDF5", color: "#047857", border: "#A7F3D0" };
  }
  return { label: "Building confidence", bg: "#EFF6FF", color: "#1D4ED8", border: "#BFDBFE" };
}

export default function LearnedMappingsDrawer({
  isOpen,
  clientId,
  clientName,
  isSysAdmin = false,
  isReadOnly = false,
  onClose,
  onChanged = null,
}) {
  const [affinities, setAffinities] = useState([]);
  const [smartMatchingEnabled, setSmartMatchingEnabled] = useState(true);
  const [schemaReady, setSchemaReady] = useState(true);
  const [summaryCounts, setSummaryCounts] = useState({ total: 0, confirmed: 0, high: 0, emerging: 0, suppressed: 0, paused: 0, pinned: 0 });
  const [filterTab, setFilterTab] = useState("all");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [showAddForm, setShowAddForm] = useState(false);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [seedPreview, setSeedPreview] = useState(null);

  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const hasUnsavedDraft = Boolean(
    showAddForm && (
      draft.sourceDisplay.trim() ||
      draft.contextDisplay.trim() ||
      draft.targetClientName.trim() ||
      draft.targetSeriesName.trim() ||
      (draft.affinityKind !== "party_vat_default" && draft.affinityKind !== "supplier_to_destination" && draft.targetDisplay.trim())
    )
  );
  useModalEscape(Boolean(isOpen), onClose, { isSaving: saving, hasUnsavedChanges: hasUnsavedDraft });

  const reqSeqRef = useRef(0);
  const clientEpochRef = useRef(0);
  const abortRef = useRef(null);

  const fmtMsg = useCallback(
    (msg, fallback) => (isSysAdmin ? String(msg || fallback) : sanitizeSpreadsheetTerms(String(msg || fallback))),
    [isSysAdmin]
  );

  const loadData = useCallback(async () => {
    if (!clientId) return false;
    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams({ clientId, clientName: clientName || "" });
      const resp = await fetch(`/api/pma/matching-learning?${qs.toString()}`, { signal: controller.signal });
      const json = await resp.json().catch(() => ({}));
      if (seq !== reqSeqRef.current) return false;
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to load learned mappings.");
      }
      setSmartMatchingEnabled(json.smartMatchingEnabled !== false);
      setSchemaReady(Boolean(json.schemaReady));
      setAffinities(Array.isArray(json.affinities) ? json.affinities : []);
      setSummaryCounts(json.summaryCounts || { total: 0, confirmed: 0, high: 0, emerging: 0, suppressed: 0, paused: 0, pinned: 0 });
      return true;
    } catch (err) {
      if (err?.name === "AbortError" || seq !== reqSeqRef.current) return false;
      setError(fmtMsg(err?.message, "Failed to load learned mappings."));
      return false;
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [clientId, clientName, fmtMsg]);

  useEffect(() => {
    clientEpochRef.current += 1;
    return () => {
      clientEpochRef.current += 1;
    };
  }, [isOpen, clientId, clientName]);

  useEffect(() => {
    setAffinities([]);
    setSummaryCounts({ total: 0, confirmed: 0, high: 0, emerging: 0, suppressed: 0, paused: 0, pinned: 0 });
    setShowAddForm(false);
    setDraft(EMPTY_DRAFT);
    setSearch("");
    setFilterTab("all");
    setSeedPreview(null);
    setError("");
    setSaving(false);
    return () => {
      reqSeqRef.current += 1;
      if (abortRef.current) abortRef.current.abort();
    };
  }, [clientId, clientName]);

  useEffect(() => {
    if (!isOpen) return;
    loadData();
  }, [isOpen, loadData]);

  const filteredAffinities = useMemo(() => {
    const q = search.trim().toLowerCase();
    return affinities.filter((row) => {
      if (filterTab === "invoices" && !INVOICE_KINDS.has(row.affinity_kind)) return false;
      if (filterTab === "expenses" && !EXPENSE_KINDS.has(row.affinity_kind)) return false;
      if (filterTab === "rules" && !RULE_KINDS.has(row.affinity_kind)) return false;
      if (!q) return true;
      const hay = `${row.source_display} ${row.context_display} ${row.target_display} ${row.target_client_name} ${KIND_LABELS[row.affinity_kind] || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }, [affinities, filterTab, search]);

  const runPost = useCallback(async (payload, successMsg) => {
    const epoch = clientEpochRef.current;
    setSaving(true);
    setError("");
    try {
      const resp = await fetch("/api/pma/matching-learning", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId, clientName, ...payload }),
      });
      const json = await resp.json().catch(() => ({}));
      if (epoch !== clientEpochRef.current) return null;
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Action failed.");
      }
      if (successMsg) toast.success(successMsg);
      const loadCompleted = await loadData();
      if (epoch !== clientEpochRef.current || !loadCompleted) return null;
      onChanged?.(json);
      return json;
    } catch (err) {
      if (epoch !== clientEpochRef.current) return null;
      setError(fmtMsg(err?.message, "Action failed."));
      return null;
    } finally {
      if (epoch === clientEpochRef.current) {
        setSaving(false);
      }
    }
  }, [clientId, clientName, fmtMsg, loadData, onChanged]);

  const handleToggleEnabled = async () => {
    if (isReadOnly || saving) return;
    const next = !smartMatchingEnabled;
    const res = await runPost(
      { action: "toggle_smart_matching", enabled: next },
      next ? "Smart matching and learning enabled." : "Smart matching and learning paused."
    );
    if (res) setSmartMatchingEnabled(next);
  };

  const handleSaveRule = async (e) => {
    e.preventDefault();
    if (isReadOnly || saving) return;
    const isStructuredTarget = STRUCTURED_TARGET_KINDS.has(draft.affinityKind);
    const rulePayload = isStructuredTarget
      ? {
          ...draft,
          targetKind: draft.targetKind || "pulse_client_job",
          targetClientName: draft.targetKind === "outgoing_contractor" ? "" : draft.targetClientName.trim(),
          targetSeriesName: draft.targetSeriesName.trim(),
          targetDisplay:
            draft.targetKind === "outgoing_contractor"
              ? draft.targetSeriesName.trim()
              : draft.targetClientName.trim() && draft.targetSeriesName.trim()
                ? `${draft.targetClientName.trim()} | ${draft.targetSeriesName.trim()}`
                : draft.targetSeriesName.trim(),
        }
      : {
          ...draft,
          contextDisplay:
            draft.affinityKind === "recurring_alert_ignore" && draft.ignoreScope === "inv_draft_contact"
              ? ""
              : draft.contextDisplay,
        };
    const res = await runPost(
      { action: "save_rule", rule: rulePayload },
      "Mapping rule saved."
    );
    if (res) {
      setDraft(EMPTY_DRAFT);
      setShowAddForm(false);
    }
  };

  const handleSeedPreview = async () => {
    if (saving) return;
    const epoch = clientEpochRef.current;
    setSaving(true);
    setError("");
    try {
      const resp = await fetch("/api/pma/matching-learning", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId, clientName, action: "seed_from_history", dryRun: true }),
      });
      const json = await resp.json().catch(() => ({}));
      if (epoch !== clientEpochRef.current) return;
      if (!resp.ok || !json.success) throw new Error(json.error || "Failed to preview history.");
      setSeedPreview(json);
    } catch (err) {
      if (epoch !== clientEpochRef.current) return;
      setError(fmtMsg(err?.message, "Failed to preview history."));
    } finally {
      if (epoch === clientEpochRef.current) setSaving(false);
    }
  };

  const handleApplySeed = async () => {
    if (isReadOnly || saving) return;
    const res = await runPost(
      { action: "seed_from_history", dryRun: false },
      "Historical mappings imported."
    );
    if (res) setSeedPreview(null);
  };

  if (!isOpen) return null;

  const isMobile = Boolean(mobileViewport && mobileViewport.width <= 768);
  const inputStyle = {
    width: "100%",
    padding: isMobile ? "7px 10px" : "6px 10px",
    borderRadius: "6px",
    border: "1px solid #CBD5E1",
    fontSize: isMobile ? "13px" : "12px",
    boxSizing: "border-box",
    background: "#FFFFFF",
  };

  return (
    <div
      style={{
        position: "fixed",
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        zIndex: 1150,
        background: "rgba(15, 23, 42, 0.45)",
        display: "flex",
        justifyContent: "flex-end",
        padding: getSafeAreaOverlayPadding(mobileViewport, 0, 0),
        boxSizing: "border-box",
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose?.();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Learned mappings"
        style={{
          width: isMobile ? "100%" : "min(640px, 96vw)",
          height: "100%",
          background: "#FFFFFF",
          display: "flex",
          flexDirection: "column",
          boxShadow: "-8px 0 28px rgba(15, 23, 42, 0.16)",
        }}
      >
        <div style={{ padding: "16px 20px", borderBottom: "1px solid #E2E8F0", display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px" }}>
          <div>
            <h2 style={{ margin: 0, fontSize: "16px", fontWeight: 700, color: "#0F172A" }}>Learned mappings</h2>
            <p style={{ margin: "3px 0 0", fontSize: "12px", color: "#64748B" }}>
              {clientName ? `${clientName} · ` : ""}{summaryCounts.confirmed ?? summaryCounts.automated ?? 0} automated, {(summaryCounts.high || 0) + (summaryCounts.emerging || 0) || summaryCounts.building || 0} building confidence, {summaryCounts.paused || 0} paused{summaryCounts.suppressed > 0 ? `, ${summaryCounts.suppressed} suppressed` : ""}
            </p>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={() => { if (!saving) onClose?.(); }}
            aria-label="Close drawer"
            style={{ background: "none", border: "1px solid #CBD5E1", borderRadius: "6px", width: "30px", height: "30px", cursor: saving ? "not-allowed" : "pointer", opacity: saving ? 0.5 : 1, color: "#475569", fontSize: "16px", flexShrink: 0 }}
          >
            ×
          </button>
        </div>

        <div
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            overflowX: "hidden",
            WebkitOverflowScrolling: "touch",
            overscrollBehavior: "contain",
            padding: "16px 20px",
            display: "flex",
            flexDirection: "column",
            gap: "14px",
          }}
        >
          {error && (
            <div style={{ padding: "10px 12px", borderRadius: "8px", background: "#FEF2F2", border: "1px solid #FECACA", color: "#991B1B", fontSize: "12px", wordBreak: "break-word" }}>
              {error}
            </div>
          )}

          {!schemaReady && (
            <div style={{ padding: "10px 12px", borderRadius: "8px", background: "#FFFBEB", border: "1px solid #FDE68A", color: "#92400E", fontSize: "12px" }}>
              {isSysAdmin
                ? "Learned mappings storage is not yet active in the database. Apply the latest schema update to begin saving mappings."
                : "Learned mappings are not yet active for this workspace."}
            </div>
          )}

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", padding: "12px 14px", borderRadius: "8px", background: "#F8FAFC", border: "1px solid #E2E8F0" }}>
            <div>
              <div style={{ fontSize: "13px", fontWeight: 600, color: "#0F172A" }}>Smart matching and learning</div>
              <div style={{ fontSize: "12px", color: "#64748B", marginTop: "2px" }}>
                Learns from resolved alerts and manual assignments to boost suggestions and automate confirmed matches.
              </div>
            </div>
            <button
              type="button"
              onClick={handleToggleEnabled}
              disabled={isReadOnly || saving}
              style={{
                padding: "6px 12px",
                borderRadius: "999px",
                fontSize: "12px",
                fontWeight: 600,
                border: "1px solid",
                borderColor: smartMatchingEnabled ? "#059669" : "#CBD5E1",
                background: smartMatchingEnabled ? "#ECFDF5" : "#FFFFFF",
                color: smartMatchingEnabled ? "#047857" : "#475569",
                cursor: isReadOnly || saving ? "not-allowed" : "pointer",
                whiteSpace: "nowrap",
              }}
            >
              {smartMatchingEnabled ? "On" : "Off"}
            </button>
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center", justifyContent: "space-between" }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
              {FILTER_TABS.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilterTab(tab.id)}
                  style={{
                    padding: "5px 10px",
                    borderRadius: "999px",
                    fontSize: "12px",
                    fontWeight: 600,
                    border: "1px solid",
                    borderColor: filterTab === tab.id ? "#1D4ED8" : "#CBD5E1",
                    background: filterTab === tab.id ? "#EFF6FF" : "#FFFFFF",
                    color: filterTab === tab.id ? "#1D4ED8" : "#475569",
                    cursor: "pointer",
                  }}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <div style={{ display: "flex", gap: "8px" }}>
              {!isReadOnly && schemaReady && (
                <>
                  <button
                    type="button"
                    onClick={handleSeedPreview}
                    disabled={saving}
                    style={{ padding: "6px 10px", borderRadius: "6px", fontSize: "12px", fontWeight: 600, border: "1px solid #CBD5E1", background: "#FFFFFF", color: "#334155", cursor: saving ? "not-allowed" : "pointer" }}
                  >
                    Seed from history
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowAddForm((v) => !v)}
                    disabled={saving}
                    style={{ padding: "6px 10px", borderRadius: "6px", fontSize: "12px", fontWeight: 600, border: "none", background: "#1D4ED8", color: "#FFFFFF", cursor: saving ? "not-allowed" : "pointer" }}
                  >
                    {showAddForm ? "Cancel" : "+ Add mapping"}
                  </button>
                </>
              )}
            </div>
          </div>

          {seedPreview && (
            <div style={{ padding: "12px 14px", borderRadius: "8px", background: "#EFF6FF", border: "1px solid #BFDBFE", fontSize: "12px", color: "#1E3A8A" }}>
              <div style={{ fontWeight: 600 }}>History scan ready</div>
              <div style={{ marginTop: "4px" }}>
                Found {seedPreview.previewCount || 0} candidate mappings from previously linked records. Existing pinned rules will not be overwritten.
              </div>
              <div style={{ marginTop: "8px", display: "flex", gap: "8px" }}>
                <button
                  type="button"
                  onClick={handleApplySeed}
                  disabled={saving || isReadOnly}
                  style={{ padding: "5px 12px", borderRadius: "6px", fontSize: "12px", fontWeight: 600, border: "none", background: "#1D4ED8", color: "#FFFFFF", cursor: "pointer" }}
                >
                  Import mappings
                </button>
                <button
                  type="button"
                  onClick={() => setSeedPreview(null)}
                  style={{ padding: "5px 10px", borderRadius: "6px", fontSize: "12px", border: "1px solid #93C5FD", background: "#FFFFFF", color: "#1D4ED8", cursor: "pointer" }}
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {showAddForm && (
            <form onSubmit={handleSaveRule} style={{ padding: "14px", borderRadius: "8px", background: "#F8FAFC", border: "1px solid #CBD5E1", display: "flex", flexDirection: "column", gap: "10px" }}>
              <div style={{ fontSize: "13px", fontWeight: 600, color: "#0F172A" }}>Add mapping rule</div>
              <label style={{ fontSize: "12px", color: "#334155", display: "flex", flexDirection: "column", gap: "4px" }}>
                Mapping type
                <select
                  value={draft.affinityKind}
                  onChange={(e) => setDraft(getDefaultDraftForKind(e.target.value))}
                  style={inputStyle}
                >
                  {ADD_KIND_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </label>
              <label style={{ fontSize: "12px", color: "#334155", display: "flex", flexDirection: "column", gap: "4px" }}>
                {draft.affinityKind === "invoice_contact_to_client" ? "Accounting contact name" : draft.affinityKind === "recurring_alert_ignore" ? "Client or contact name" : "Supplier or contact name"}
                <input
                  type="text"
                  required
                  value={draft.sourceDisplay}
                  onChange={(e) => setDraft((d) => ({ ...d, sourceDisplay: e.target.value }))}
                  placeholder="Enter exact name..."
                  style={inputStyle}
                />
              </label>
              {(draft.affinityKind === "supplier_phrase_to_target" ||
                draft.affinityKind === "invoice_line_to_target" ||
                (draft.affinityKind === "recurring_alert_ignore" && draft.ignoreScope !== "inv_draft_contact")) && (
                <label style={{ fontSize: "12px", color: "#334155", display: "flex", flexDirection: "column", gap: "4px" }}>
                  {draft.affinityKind === "recurring_alert_ignore" ? "Job name (optional)" : "Description phrase"}
                  <input
                    type="text"
                    required={draft.affinityKind !== "recurring_alert_ignore"}
                    value={draft.contextDisplay}
                    onChange={(e) => setDraft((d) => ({ ...d, contextDisplay: e.target.value }))}
                    placeholder="e.g. SEO retainer"
                    style={inputStyle}
                  />
                </label>
              )}
              {draft.affinityKind === "party_vat_default" && (
                <label style={{ fontSize: "12px", color: "#334155", display: "flex", flexDirection: "column", gap: "4px" }}>
                  Applies to
                  <select
                    value={draft.partyScope}
                    onChange={(e) => setDraft((d) => ({ ...d, partyScope: e.target.value }))}
                    style={inputStyle}
                  >
                    <option value="exp_supplier">Expense supplier</option>
                    <option value="inv_contact">Invoice contact</option>
                  </select>
                </label>
              )}
              {draft.affinityKind === "recurring_alert_ignore" && (
                <label style={{ fontSize: "12px", color: "#334155", display: "flex", flexDirection: "column", gap: "4px" }}>
                  Alert scope
                  <select
                    value={draft.ignoreScope}
                    onChange={(e) => {
                      const nextScope = e.target.value;
                      setDraft((d) => ({
                        ...d,
                        ignoreScope: nextScope,
                        ...(nextScope === "inv_draft_contact" ? { contextDisplay: "" } : {}),
                      }));
                    }}
                    style={inputStyle}
                  >
                    <option value="crm_pipe">Missing in CRM pipeline</option>
                    <option value="crm_conf">Missing in CRM confirmed</option>
                    <option value="inv_draft_contact">Draft invoices for contact</option>
                  </select>
                </label>
              )}
              {draft.affinityKind === "party_vat_default" ? (
                <label style={{ fontSize: "12px", color: "#334155", display: "flex", flexDirection: "column", gap: "4px" }}>
                  VAT applicable
                  <select
                    value={draft.targetDisplay === "No" ? "No" : "Yes"}
                    onChange={(e) => setDraft((d) => ({ ...d, targetDisplay: e.target.value }))}
                    style={inputStyle}
                  >
                    <option value="Yes">Yes</option>
                    <option value="No">No</option>
                  </select>
                </label>
              ) : draft.affinityKind === "supplier_to_destination" ? (
                <label style={{ fontSize: "12px", color: "#334155", display: "flex", flexDirection: "column", gap: "4px" }}>
                  Preferred destination
                  <select
                    value={draft.targetDisplay === "Confirmed jobs" ? "Confirmed jobs" : "Monthly contractors"}
                    onChange={(e) => setDraft((d) => ({ ...d, targetDisplay: e.target.value }))}
                    style={inputStyle}
                  >
                    <option value="Monthly contractors">Monthly contractors</option>
                    <option value="Confirmed jobs">Confirmed jobs</option>
                  </select>
                </label>
              ) : STRUCTURED_TARGET_KINDS.has(draft.affinityKind) ? (
                <>
                  <label style={{ fontSize: "12px", color: "#334155", display: "flex", flexDirection: "column", gap: "4px" }}>
                    Target type
                    <select
                      value={draft.targetKind}
                      onChange={(e) => {
                        const nextKind = e.target.value;
                        setDraft((d) => ({
                          ...d,
                          targetKind: nextKind,
                          ...(nextKind === "outgoing_contractor" ? { targetClientName: "" } : {}),
                        }));
                      }}
                      style={inputStyle}
                    >
                      <option value="pulse_client_job">Project or job</option>
                      <option value="var_retainer_series">Variable retainer series</option>
                      <option value="retainer_series">Fixed retainer series</option>
                      {draft.affinityKind === "supplier_phrase_to_target" && (
                        <option value="outgoing_contractor">Monthly contractor</option>
                      )}
                    </select>
                  </label>
                  {draft.targetKind !== "outgoing_contractor" && (
                    <label style={{ fontSize: "12px", color: "#334155", display: "flex", flexDirection: "column", gap: "4px" }}>
                      Target client name
                      <input
                        type="text"
                        required
                        value={draft.targetClientName}
                        onChange={(e) => setDraft((d) => ({ ...d, targetClientName: e.target.value }))}
                        placeholder="Enter client name..."
                        style={inputStyle}
                      />
                    </label>
                  )}
                  <label style={{ fontSize: "12px", color: "#334155", display: "flex", flexDirection: "column", gap: "4px" }}>
                    {draft.targetKind === "outgoing_contractor" ? "Contractor name" : "Target job or retainer name"}
                    <input
                      type="text"
                      required
                      value={draft.targetSeriesName}
                      onChange={(e) => setDraft((d) => ({ ...d, targetSeriesName: e.target.value }))}
                      placeholder={draft.targetKind === "outgoing_contractor" ? "Enter contractor name..." : "Enter job or retainer name..."}
                      style={inputStyle}
                    />
                  </label>
                </>
              ) : (
                <label style={{ fontSize: "12px", color: "#334155", display: "flex", flexDirection: "column", gap: "4px" }}>
                  {draft.affinityKind === "recurring_alert_ignore" ? "Ignore reason" : "Target name"}
                  <input
                    type="text"
                    required
                    value={draft.targetDisplay}
                    onChange={(e) => setDraft((d) => ({ ...d, targetDisplay: e.target.value }))}
                    placeholder="Enter target..."
                    style={inputStyle}
                  />
                </label>
              )}
              <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12px", color: "#334155", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={draft.isPinned}
                  onChange={(e) => setDraft((d) => ({ ...d, isPinned: e.target.checked }))}
                />
                Pin rule for immediate automation
              </label>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
                <button
                  type="submit"
                  disabled={saving}
                  style={{ padding: "6px 14px", borderRadius: "6px", fontSize: "12px", fontWeight: 600, border: "none", background: "#1D4ED8", color: "#FFFFFF", cursor: "pointer" }}
                >
                  {saving ? "Saving..." : "Save mapping"}
                </button>
              </div>
            </form>
          )}

          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search learned mappings..."
            style={inputStyle}
          />

          {loading ? (
            <div style={{ padding: "32px 0", textAlign: "center", color: "#64748B", fontSize: "13px" }}>
              <Spinner /> Loading learned mappings...
            </div>
          ) : filteredAffinities.length === 0 ? (
            <div style={{ padding: "28px 16px", textAlign: "center", borderRadius: "8px", border: "1px dashed #CBD5E1", color: "#64748B", fontSize: "13px" }}>
              No learned mappings found for this view.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              {filteredAffinities.map((row) => {
                const pill = getStatusPill(row);
                return (
                  <div
                    key={row.id || `${row.affinity_kind}-${row.source_key}-${row.context_key}-${row.target_key}`}
                    style={{ padding: "12px 14px", borderRadius: "8px", border: "1px solid #E2E8F0", background: "#FFFFFF", display: "flex", flexDirection: "column", gap: "6px" }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px", flexWrap: "wrap" }}>
                      <div style={{ minWidth: 0, flex: "1 1 200px" }}>
                        <span style={{ fontSize: "11px", color: "#64748B", fontWeight: 600 }}>
                          {KIND_LABELS[row.affinity_kind] || row.affinity_kind}
                        </span>
                        <div style={{ fontSize: "13px", fontWeight: 600, color: "#0F172A", marginTop: "2px", wordBreak: "break-word" }}>
                          {row.source_display}
                          {row.context_display ? ` (${row.context_display})` : ""}
                          {" → "}
                          {row.target_display}
                        </div>
                      </div>
                      <span
                        style={{
                          padding: "2px 8px",
                          borderRadius: "999px",
                          fontSize: "11px",
                          fontWeight: 600,
                          background: pill.bg,
                          color: pill.color,
                          border: `1px solid ${pill.border}`,
                        }}
                      >
                        {pill.label}
                      </span>
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "11px", color: "#64748B" }}>
                      <span>
                        {row.positive_count} positive, {row.negative_count} negative
                        {row.is_pinned ? " · Pinned" : ""}
                      </span>
                      {!isReadOnly && (
                        <div style={{ display: "flex", gap: "6px" }}>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => runPost({ action: "set_state", id: row.id, isPinned: !row.is_pinned }, row.is_pinned ? "Rule unpinned." : "Rule pinned.")}
                            style={{ padding: "3px 8px", borderRadius: "5px", fontSize: "11px", border: "1px solid #CBD5E1", background: "#FFFFFF", color: "#334155", cursor: "pointer" }}
                          >
                            {row.is_pinned ? "Unpin" : "Pin"}
                          </button>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => runPost({ action: "set_state", id: row.id, isActive: !row.is_active }, row.is_active ? "Mapping paused." : "Mapping resumed.")}
                            style={{ padding: "3px 8px", borderRadius: "5px", fontSize: "11px", border: "1px solid #CBD5E1", background: "#FFFFFF", color: "#334155", cursor: "pointer" }}
                          >
                            {row.is_active ? "Pause" : "Resume"}
                          </button>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => runPost({ action: "delete_affinity", id: row.id }, "Mapping deleted.")}
                            style={{ padding: "3px 8px", borderRadius: "5px", fontSize: "11px", border: "1px solid #FECACA", background: "#FEF2F2", color: "#B91C1C", cursor: "pointer" }}
                          >
                            Delete
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
