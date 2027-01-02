import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import Spinner from "./Spinner";
import HelpTooltip from "./HelpTooltip";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../hooks/useModalEscape";
import { toast, dismissToast } from "../utils/toastManager";
import NewClientDefaultsSection from "./globalSettings/NewClientDefaultsSection";
import { normalizeNewClientDefaults } from "../utils/newClientDefaultsConfig";

const GLOBAL_SECTIONS = [
  { id: "payroll", label: "Payroll / UK tax tables" },
  { id: "leadSources", label: "Standard lead sources" },
  { id: "kpi", label: "Default KPI colouring rules" },
  { id: "newClientDefaults", label: "New client defaults" },
];

const TAX_GROUPS = [
  {
    title: "NICs",
    fields: [
      { key: "eeNicPrimaryThreshold", label: "Employee NICs primary threshold (pm)", kind: "currency" },
      { key: "eeNicUel", label: "Employee NICs upper earnings limit (pm)", kind: "currency" },
      { key: "eeNicRateMain", label: "Employee NICs main rate (%)", kind: "percent" },
      { key: "eeNicMaxMain", label: "Employee NICs max main (pm)", kind: "derived" },
      { key: "eeNicRateAboveUel", label: "Employee NICs rate above UEL (%)", kind: "percent" },
      { key: "erNicSecondaryThreshold", label: "Employer NICs secondary threshold (pm)", kind: "currency" },
      { key: "erNicRateAboveSt", label: "Employer NICs rate above ST (%)", kind: "percent" },
    ],
  },
  {
    title: "Student loan",
    fields: [
      { key: "studentLoanThreshold", label: "Employee earnings threshold (pm)", kind: "currency" },
      { key: "studentLoanRate", label: "Student loan deduction rate (%)", kind: "percent" },
    ],
  },
  {
    title: "Pension",
    fields: [
      { key: "pensionMinThreshold", label: "Minimum threshold (pm)", kind: "currency" },
      { key: "pensionMaxThreshold", label: "Maximum threshold (pm)", kind: "currency" },
      { key: "pensionEeRate", label: "Employee contribution (%)", kind: "percent" },
      { key: "pensionErRate", label: "Employer contribution (%)", kind: "percent" },
    ],
  },
  {
    title: "PAYE",
    fields: [
      { key: "payePersonalAllowance", label: "Personal allowance (pm)", kind: "currency" },
      { key: "payeBasicLimit", label: "Basic rate limit (pm)", kind: "currency" },
      { key: "payeBasicRate", label: "Basic rate (%)", kind: "percent" },
      { key: "payeBasicTaxMax", label: "Basic tax band max (pm)", kind: "derived" },
      { key: "payeHigherLimit", label: "Higher rate limit (pm)", kind: "currency" },
      { key: "payeHigherRate", label: "Higher rate (%)", kind: "percent" },
      { key: "payeHigherTaxMax", label: "Higher tax band max (pm)", kind: "derived" },
      { key: "payeAdditionalRate", label: "Additional / advanced rate (%)", kind: "percent" },
      { key: "payeTaperStart", label: "Personal allowance taper start (pm)", kind: "currency" },
      { key: "payeTaperEnd", label: "Personal allowance taper end (pm)", kind: "currency" },
      { key: "payeTaperMaxReduction", label: "Personal allowance taper max reduction (pm)", kind: "derived" },
      { key: "payeTaperRate", label: "Personal allowance taper rate (%)", kind: "percent" },
    ],
  },
  {
    title: "Statutory leave & sick pay",
    fields: [
      { key: "statutoryFamilyWeeklyRate", label: "Statutory family pay flat rate (pw)", kind: "weekly_currency" },
      { key: "statutoryLelWeekly", label: "Lower earnings limit (pw)", kind: "weekly_currency" },
      { key: "statutoryRecoveryRateStandard", label: "HMRC standard recovery rate (%)", kind: "percent" },
      { key: "statutoryRecoveryRateSer", label: "HMRC Small Employers' Relief recovery rate (%)", kind: "percent" },
      { key: "sspWeeklyRate", label: "Statutory sick pay flat rate (pw)", kind: "weekly_currency" },
      { key: "sspEarningsCapPct", label: "SSP earnings cap (% of AWE, from Apr 2026)", kind: "percent" },
      { key: "sspWaitingDays", label: "SSP waiting days (0 from Apr 2026)", kind: "integer" },
    ],
  },
];

function formatTaxYearLabel(code) {
  const n = parseInt(String(code || ""), 10);
  if (!Number.isFinite(n)) return String(code || "");
  const startYr = 2000 + n - 1;
  const endShort = String(n).padStart(2, "0");
  return `${startYr}/${endShort} (${code})`;
}

function parseSafeRationalOrNumber(raw, fallback = 0) {
  if (typeof raw === "number") return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
  const s = String(raw ?? "").trim();
  if (!s) return fallback;
  const divMatch = s.match(/^\s*([0-9]+(?:\.[0-9]+)?)\s*\/\s*([0-9]+(?:\.[0-9]+)?)\s*$/);
  if (divMatch) {
    const num = Number(divMatch[1]);
    const den = Number(divMatch[2]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num >= 0) {
      return num / den;
    }
    return fallback;
  }
  const cleaned = s.replace(/[£$€,\s%]/g, "");
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function computeDerivedPreview(yearObj = {}) {
  const n = (k) => Number(yearObj?.[k] || 0);
  const allZero =
    n("eeNicUel") === 0 &&
    n("eeNicPrimaryThreshold") === 0 &&
    n("payeBasicLimit") === 0 &&
    n("payePersonalAllowance") === 0 &&
    n("payeHigherLimit") === 0 &&
    n("erNicSecondaryThreshold") === 0;
  if (allZero) {
    return {
      eeNicMaxMain: 0,
      payeBasicTaxMax: 0,
      payeHigherTaxMax: 0,
      payeTaperMaxReduction: 0,
    };
  }
  return {
    eeNicMaxMain: Math.max(0, (n("eeNicUel") - n("eeNicPrimaryThreshold")) * n("eeNicRateMain")),
    payeBasicTaxMax: Math.max(0, (n("payeBasicLimit") - n("payePersonalAllowance")) * n("payeBasicRate")),
    payeHigherTaxMax: Math.max(0, (n("payeHigherLimit") - n("payeBasicLimit")) * n("payeHigherRate")),
    payeTaperMaxReduction: Math.max(0, (n("payeTaperEnd") - n("payeTaperStart")) * n("payeTaperRate")),
  };
}

function formatDecimalForInput(val, kind) {
  if (val === undefined || val === null || val === "") return "";
  const num = Number(val);
  if (!Number.isFinite(num)) return String(val);
  if (kind === "percent") {
    const pct = Math.round(num * 1e6) / 1e4;
    return `${pct}%`;
  }
  if (kind === "integer") {
    return String(Math.max(0, Math.trunc(num)));
  }
  return String(num);
}

function formatKpiPct(val) {
  if (val === undefined || val === null || val === "") return "";
  if (typeof val === "string" && val.includes("%")) return val;
  const n = Number(val);
  if (!Number.isFinite(n)) return String(val);
  return `${Math.round(n * 10000) / 100}%`;
}

function buildEditableState(apiSettings) {
  const kpi = apiSettings?.defaultKpiColourRules || {};
  return {
    payrollTaxTables: apiSettings?.payrollTaxTables || {},
    standardLeadSources: Array.isArray(apiSettings?.standardLeadSources) ? apiSettings.standardLeadSources : [],
    defaultKpiColourRules: {
      grossProfit: {
        greenAbove: formatKpiPct(kpi.grossProfit?.greenAbove ?? 0.495),
        orangeAbove: formatKpiPct(kpi.grossProfit?.orangeAbove ?? 0.445),
      },
      overheads: {
        redAbove: formatKpiPct(kpi.overheads?.redAbove ?? 0.309),
        greenAbove: formatKpiPct(kpi.overheads?.greenAbove ?? 0),
      },
      operatingProfit: {
        greenAbove: formatKpiPct(kpi.operatingProfit?.greenAbove ?? 0.145),
        orangeAbove: formatKpiPct(kpi.operatingProfit?.orangeAbove ?? 0.05),
      },
      staffCostsRatio: {
        redAbove: formatKpiPct(kpi.staffCostsRatio?.redAbove ?? 0.705),
        orangeAbove: formatKpiPct(kpi.staffCostsRatio?.orangeAbove ?? 0.66),
        greenAbove: formatKpiPct(kpi.staffCostsRatio?.greenAbove ?? 0.54),
      },
    },
    newClientDefaults: normalizeNewClientDefaults(apiSettings?.newClientDefaults),
  };
}

export default function GlobalSettingsView({
  user,
  isAdmin = false,
  initialSection = "payroll",
  initialNewClientProfile = "standard",
  onRegisterNavGuard,
  onClientsChanged,
}) {
  const effectiveIsAdmin = Boolean(isAdmin || user?.isAdmin || user?.role === "Admin");
  const isReadOnly = Boolean(user?.isReadOnly);

  const [activeSection, setActiveSection] = useState(() =>
    GLOBAL_SECTIONS.some((s) => s.id === initialSection) ? initialSection : "payroll"
  );

  useEffect(() => {
    if (initialSection && GLOBAL_SECTIONS.some((s) => s.id === initialSection)) {
      setActiveSection(initialSection);
    }
  }, [initialSection]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [meta, setMeta] = useState(null);
  const [fleetStats, setFleetStats] = useState({ totalActiveClients: 0, kpiMatchingDefaultCount: 0, kpiCustomOverrideCount: 0 });

  const [formState, setFormState] = useState(null);
  const [initialSnapshot, setInitialSnapshot] = useState("");
  const [activeTaxYear, setActiveTaxYear] = useState("26");
  const [editingTaxDrafts, setEditingTaxDrafts] = useState({});
  const [newLeadSourceText, setNewLeadSourceText] = useState("");

  // Propagation options
  const [propagateToClients, setPropagateToClients] = useState(true);
  const [applyKpiToMatchingDefaults, setApplyKpiToMatchingDefaults] = useState(true);
  const [overwriteCustomKpiOverrides, setOverwriteCustomKpiOverrides] = useState(false);

  // Unsaved changes navigation modal
  const [showUnsavedModal, setShowUnsavedModal] = useState(false);
  const [pendingNavAction, setPendingNavAction] = useState(null);
  const [modalSaving, setModalSaving] = useState(false);
  const [modalSaveError, setModalSaveError] = useState("");

  useModalEscape(
    Boolean(showUnsavedModal),
    () => {
      setShowUnsavedModal(false);
      setPendingNavAction(null);
      setModalSaveError("");
    },
    {
      priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
      isSaving: Boolean(modalSaving || saving),
    }
  );

  const isDirty = useMemo(() => {
    if (!formState || !initialSnapshot) return false;
    return JSON.stringify(formState) !== initialSnapshot;
  }, [formState, initialSnapshot]);

  const hasPropagatableChanges = useMemo(() => {
    if (!formState || !initialSnapshot) return false;
    try {
      const init = JSON.parse(initialSnapshot);
      return (
        JSON.stringify(formState.payrollTaxTables) !== JSON.stringify(init.payrollTaxTables) ||
        JSON.stringify(formState.standardLeadSources) !== JSON.stringify(init.standardLeadSources) ||
        JSON.stringify(formState.defaultKpiColourRules) !== JSON.stringify(init.defaultKpiColourRules)
      );
    } catch {
      return false;
    }
  }, [formState, initialSnapshot]);

  const activeTaxYearRef = useRef(activeTaxYear);
  useEffect(() => {
    activeTaxYearRef.current = activeTaxYear;
  }, [activeTaxYear]);

  const loadGlobalSettings = useCallback(async () => {
    if (!effectiveIsAdmin) return;
    setLoading(true);
    setErrorMsg("");
    try {
      const res = await fetch("/api/pma/global-settings");
      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || "Failed to load global settings.");
      }
      const nextForm = buildEditableState(data.settings);
      setFormState(nextForm);
      setInitialSnapshot(JSON.stringify(nextForm));
      setMeta(data.meta || null);
      setFleetStats(data.fleetStats || { totalActiveClients: 0, kpiMatchingDefaultCount: 0, kpiCustomOverrideCount: 0 });
      setEditingTaxDrafts({});
      const yrs = Object.keys(nextForm.payrollTaxTables || {}).sort();
      if (yrs.length > 0 && !yrs.includes(activeTaxYearRef.current)) {
        setActiveTaxYear(yrs[0]);
      }
    } catch (err) {
      setErrorMsg(err.message || "Failed to load global settings.");
    } finally {
      setLoading(false);
    }
  }, [effectiveIsAdmin]);

  useEffect(() => {
    loadGlobalSettings();
  }, [loadGlobalSettings]);

  useEffect(() => {
    if (isDirty) {
      const guard = (proceedFn) => {
        setPendingNavAction(() => proceedFn);
        setModalSaveError("");
        setShowUnsavedModal(true);
      };
      onRegisterNavGuard?.(guard);
      return () => onRegisterNavGuard?.(null);
    }
    onRegisterNavGuard?.(null);
  }, [isDirty, onRegisterNavGuard]);

  useEffect(() => {
    const handleBeforeUnload = (e) => {
      if (isDirty) {
        e.preventDefault();
        e.returnValue = "You have unsaved global settings changes. Are you sure you want to leave?";
      }
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [isDirty]);

  const handleSave = useCallback(async () => {
    if (!formState || isReadOnly) return false;
    setSaving(true);
    setErrorMsg("");
    dismissToast("global-settings-error");
    dismissToast("global-settings-warning");
    const shouldPropagate = Boolean(propagateToClients && hasPropagatableChanges);
    try {
      const res = await fetch("/api/pma/global-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          payrollTaxTables: formState.payrollTaxTables,
          standardLeadSources: formState.standardLeadSources,
          defaultKpiColourRules: formState.defaultKpiColourRules,
          newClientDefaults: formState.newClientDefaults,
          propagateToClients: shouldPropagate,
          applyKpiToMatchingDefaults,
          overwriteCustomKpiOverrides,
        }),
      });
      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || "Failed to save global settings.");
      }
      const nextForm = buildEditableState(data.settings);
      setFormState(nextForm);
      setInitialSnapshot(JSON.stringify(nextForm));
      setEditingTaxDrafts({});
      setMeta((prev) => ({
        ...(prev || {}),
        updatedAt: data.updatedAt || new Date().toISOString(),
        updatedBy: user?.email || "Admin",
        seededFromTenants: false,
      }));
      const p = data.propagation || {};
      const summary = !hasPropagatableChanges
        ? "Saved new client defaults (applies to newly created clients only)."
        : shouldPropagate
          ? `Saved global settings. Updated ${p.updatedClients || 0}/${p.totalClients || 0} active clients (${p.kpiUpdatedClients || 0} KPI defaults synced, ${p.recalculatedClients || 0} recalculated).`
          : "Saved global settings (client propagation skipped).";
      toast.success(summary, { id: "global-settings-save", duration: 7000 });
      if (Array.isArray(p.failedClients) && p.failedClients.length > 0) {
        toast.warning(`Partial propagation warnings for: ${p.failedClients.map((f) => f.clientName).join(", ")}`, {
          id: "global-settings-warning",
          duration: 0,
        });
      }
      if (shouldPropagate) {
        onClientsChanged?.();
      }
      return true;
    } catch (err) {
      toast.error(err.message || "Failed to save global settings.", { id: "global-settings-error" });
      return false;
    } finally {
      setSaving(false);
    }
  }, [
    formState,
    isReadOnly,
    hasPropagatableChanges,
    propagateToClients,
    applyKpiToMatchingDefaults,
    overwriteCustomKpiOverrides,
    user?.email,
    onClientsChanged,
  ]);

  const handleCancelChanges = () => {
    if (!initialSnapshot) return;
    try {
      setFormState(JSON.parse(initialSnapshot));
      setEditingTaxDrafts({});
      setErrorMsg("");
      dismissToast("global-settings-error");
    } catch { }
  };

  const taxYearCodes = useMemo(
    () => Object.keys(formState?.payrollTaxTables || {}).sort(),
    [formState?.payrollTaxTables]
  );

  const activeTaxObj = useMemo(
    () => formState?.payrollTaxTables?.[activeTaxYear] || {},
    [formState?.payrollTaxTables, activeTaxYear]
  );
  const derivedPreview = useMemo(() => computeDerivedPreview(activeTaxObj), [activeTaxObj]);

  const commitTaxFieldValue = (fieldKey, kind, rawInput) => {
    const draftKey = `${activeTaxYear}:${fieldKey}`;
    setEditingTaxDrafts((prev) => {
      const next = { ...prev };
      delete next[draftKey];
      return next;
    });
    const parsedNum = parseSafeRationalOrNumber(rawInput, 0);
    const decimalVal =
      kind === "percent"
        ? Math.round(parsedNum * 1e6) / 1e8
        : kind === "integer"
          ? Math.max(0, Math.min(14, Math.trunc(parsedNum)))
          : parsedNum;
    setFormState((prev) => {
      if (!prev) return prev;
      const curYear = prev.payrollTaxTables?.[activeTaxYear] || {};
      const updatedYear = { ...curYear, [fieldKey]: decimalVal };
      const derived = computeDerivedPreview(updatedYear);
      return {
        ...prev,
        payrollTaxTables: {
          ...prev.payrollTaxTables,
          [activeTaxYear]: { ...updatedYear, ...derived },
        },
      };
    });
  };

  const handleAddTaxYear = () => {
    const nums = taxYearCodes.map((c) => parseInt(c, 10)).filter(Number.isFinite);
    const nextCode = String((nums.length ? Math.max(...nums) : 25) + 1).padStart(2, "0");
    if (nextCode.length > 2 || taxYearCodes.includes(nextCode)) return;
    const seedYear = formState?.payrollTaxTables?.[activeTaxYear] || {};
    setFormState((prev) => ({
      ...prev,
      payrollTaxTables: {
        ...prev.payrollTaxTables,
        [nextCode]: { ...seedYear },
      },
    }));
    setActiveTaxYear(nextCode);
    setEditingTaxDrafts({});
  };

  const handleCopyPreviousTaxYear = () => {
    const idx = taxYearCodes.indexOf(activeTaxYear);
    if (idx <= 0) return;
    const prevCode = taxYearCodes[idx - 1];
    const prevData = formState?.payrollTaxTables?.[prevCode];
    if (!prevData) return;
    setFormState((prev) => ({
      ...prev,
      payrollTaxTables: {
        ...prev.payrollTaxTables,
        [activeTaxYear]: { ...prevData },
      },
    }));
    setEditingTaxDrafts({});
  };

  const handleAddLeadSource = () => {
    const clean = String(newLeadSourceText || "").trim();
    if (!clean || !formState) return;
    const exists = formState.standardLeadSources.some((s) => s.toLowerCase() === clean.toLowerCase());
    if (exists) {
      toast.error(`Lead source "${clean}" is already in the list.`, { id: "global-settings-error" });
      return;
    }
    setFormState((prev) => ({
      ...prev,
      standardLeadSources: [...(prev.standardLeadSources || []), clean],
    }));
    setNewLeadSourceText("");
    dismissToast("global-settings-error");
  };

  if (!effectiveIsAdmin) {
    return (
      <div style={{ padding: "40px", background: "#FFFFFF", borderRadius: "10px", border: "1px solid #E2E8F0", textAlign: "center", color: "#64748B" }}>
        Admin privileges are required to view global settings.
      </div>
    );
  }

  return (
    <div>
      {/* Top Bar */}
      <div style={{
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        flexWrap: "wrap",
        gap: "12px",
        background: "#FFFFFF",
        border: "1px solid #E2E8F0",
        borderRadius: "10px",
        padding: "12px 18px",
        marginBottom: "16px",
        boxShadow: "0 1px 2px rgba(0,0,0,0.03)",
      }}>
        <div>
          <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700", color: "#0047AB" }}>
            Global settings
          </div>
          <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748B", marginTop: "2px" }}>
            {meta?.seededFromTenants
              ? "Initialised from active client defaults (not yet saved to global config)"
              : meta?.updatedAt
                ? `Last saved ${new Date(meta.updatedAt).toLocaleString()} by ${meta.updatedBy || "Admin"}`
                : "Shared defaults across active and setup clients"}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          {isDirty && (
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#B45309", background: "#FEF3F2", padding: "4px 10px", borderRadius: "12px", fontWeight: "600" }}>
              ● Unsaved changes
            </span>
          )}

          <button
            type="button"
            onClick={loadGlobalSettings}
            disabled={loading || saving}
            style={{
              padding: "7px 12px",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: "600",
              color: "#334155",
              background: "#F1F5F9",
              border: "1px solid #CBD5E1",
              borderRadius: "6px",
              cursor: loading || saving ? "not-allowed" : "pointer",
            }}
          >
            {loading ? "Loading..." : "↻ Reload"}
          </button>

          {isDirty && (
            <button
              type="button"
              onClick={handleCancelChanges}
              disabled={loading || saving}
              style={{
                padding: "7px 14px",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: "600",
                color: "#64748B",
                background: "#F8FAFC",
                border: "1px solid #CBD5E1",
                borderRadius: "6px",
                cursor: "pointer",
              }}
            >
              Cancel changes
            </button>
          )}

          <button
            type="button"
            onClick={handleSave}
            disabled={!isDirty || saving || loading || isReadOnly}
            style={{
              padding: "7px 18px",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: "600",
              color: "#FFFFFF",
              background: isDirty && !isReadOnly ? "#0066CC" : "#94A3B8",
              border: "none",
              borderRadius: "6px",
              cursor: !isDirty || saving || loading || isReadOnly ? "default" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              opacity: isDirty && !isReadOnly ? 1 : 0.7,
            }}
          >
            {saving
              ? (hasPropagatableChanges
                  ? <><Spinner size={12} color="#FFFFFF" /> Saving &amp; propagating...</>
                  : <><Spinner size={12} color="#FFFFFF" /> Saving...</>)
              : (hasPropagatableChanges ? "Save & propagate changes" : "Save changes")}
          </button>
        </div>
      </div>

      {errorMsg && (
        <div style={{ background: "#FEE2E2", border: "1px solid #FECACA", color: "#991B1B", padding: "10px 14px", borderRadius: "8px", fontSize: "var(--pma-text-base, 13px)", marginBottom: "16px" }}>
          {errorMsg}
        </div>
      )}

      {showUnsavedModal && (
        <div style={{
          position: "fixed",
          inset: 0,
          background: "rgba(15, 23, 42, 0.55)",
          zIndex: 9999,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "calc(20px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
        }}>
          <div style={{
            background: "#FFFFFF",
            borderRadius: "12px",
            border: "1px solid #E2E8F0",
            maxWidth: "460px",
            width: "100%",
            padding: "24px",
            boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.15)",
          }}>
            <h3 style={{ margin: "0 0 8px", fontSize: "var(--pma-text-xl, 17px)", fontWeight: "700", color: "#0F172A" }}>
              Save pending global changes?
            </h3>
            <p style={{ margin: "0 0 16px", fontSize: "var(--pma-text-base, 13px)", color: "#475569", lineHeight: "1.5" }}>
              You have unsaved changes in Global settings. Would you like to save and propagate them before leaving?
            </p>
            {modalSaveError && (
              <div style={{ background: "#FEE2E2", border: "1px solid #FECACA", color: "#991B1B", padding: "8px 12px", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)", marginBottom: "12px" }}>
                {modalSaveError}
              </div>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
              <button
                type="button"
                disabled={modalSaving}
                onClick={() => { setShowUnsavedModal(false); setPendingNavAction(null); }}
                style={{ padding: "8px 14px", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#475569", background: "#F1F5F9", border: "1px solid #CBD5E1", borderRadius: "6px", cursor: "pointer" }}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={modalSaving}
                onClick={() => {
                  handleCancelChanges();
                  setShowUnsavedModal(false);
                  const fn = pendingNavAction;
                  setPendingNavAction(null);
                  fn?.();
                }}
                style={{ padding: "8px 14px", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#DC2626", background: "#FEF2F2", border: "1px solid #FCA5A5", borderRadius: "6px", cursor: "pointer" }}
              >
                Discard changes
              </button>
              <button
                type="button"
                disabled={modalSaving}
                onClick={async () => {
                  setModalSaving(true);
                  setModalSaveError("");
                  const ok = await handleSave();
                  setModalSaving(false);
                  if (ok) {
                    setShowUnsavedModal(false);
                    const fn = pendingNavAction;
                    setPendingNavAction(null);
                    fn?.();
                  } else {
                    setModalSaveError("Failed to save global settings.");
                  }
                }}
                style={{ padding: "8px 16px", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#FFFFFF", background: "#0066CC", border: "none", borderRadius: "6px", cursor: "pointer" }}
              >
                {modalSaving ? "Saving..." : "Save changes"}
              </button>
            </div>
          </div>
        </div>
      )}

      {loading || !formState ? (
        <div style={{ padding: "60px 24px", background: "#FFFFFF", borderRadius: "10px", border: "1px solid #E2E8F0", textAlign: "center" }}>
          <Spinner size={28} color="#0066CC" />
          <div style={{ marginTop: "12px", fontSize: "var(--pma-text-md, 14px)", fontWeight: "600", color: "#0F172A" }}>
            Loading global settings...
          </div>
        </div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "240px minmax(0, 1fr)", gap: "20px", alignItems: "start" }}>
          {/* Left Navigation Sidebar */}
          <div style={{ background: "#FFFFFF", borderRadius: "10px", border: "1px solid #E2E8F0", padding: "8px", boxShadow: "0 1px 3px rgba(0,0,0,0.02)" }}>
            {GLOBAL_SECTIONS.map((s) => {
              const active = activeSection === s.id;
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setActiveSection(s.id)}
                  style={{
                    width: "100%",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    padding: "9px 12px",
                    borderRadius: "6px",
                    border: "none",
                    background: active ? "#EFF6FF" : "transparent",
                    color: active ? "#0066CC" : "#334155",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: active ? 700 : 500,
                    cursor: "pointer",
                    textAlign: "left",
                    marginBottom: "2px",
                  }}
                >
                  <span>{s.label}</span>
                </button>
              );
            })}
          </div>

          {/* Right Content Panel */}
          <div style={{ background: "#FFFFFF", borderRadius: "12px", border: "1px solid #E2E8F0", padding: "24px", boxShadow: "0 1px 3px rgba(0,0,0,0.03)", minWidth: 0 }}>
            {/* ── SECTION 1: PAYROLL / UK TAX TABLES ── */}
            {activeSection === "payroll" && (
              <div>
                <div style={{ marginBottom: "18px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px", display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px" }}>
                  <div>
                    <h3 style={{ margin: "0 0 4px", fontSize: "var(--pma-text-xl, 18px)", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                      <span>Payroll / UK tax tables</span>
                      <HelpTooltip helpKey="global.payrollTaxTables" isAdmin={effectiveIsAdmin} />
                    </h3>
                    <p style={{ margin: 0, fontSize: "var(--pma-text-base, 13px)", color: "#64748B" }}>
                      Monthly NIC, student loan, pension, and PAYE bands synced to active clients. Rational expressions (for example <code style={{ background: "#F1F5F9", padding: "1px 4px", borderRadius: "4px" }}>50270/12</code>) preserve full unrounded precision.
                    </p>
                  </div>
                  <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", fontFamily: "monospace" }}>
                    Parent: Info!A59:S87 · KeyInfo!A77:S105
                  </div>
                </div>

                {/* Year tabs */}
                <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "18px" }}>
                  {taxYearCodes.map((code) => {
                    const isAct = activeTaxYear === code;
                    return (
                      <button
                        key={code}
                        type="button"
                        onClick={() => setActiveTaxYear(code)}
                        style={{
                          padding: "6px 12px",
                          borderRadius: "6px",
                          border: isAct ? "1px solid #0066CC" : "1px solid #CBD5E1",
                          background: isAct ? "#EFF6FF" : "#FFFFFF",
                          color: isAct ? "#0066CC" : "#334155",
                          fontSize: "var(--pma-text-sm, 12px)",
                          fontWeight: isAct ? "700" : "600",
                          cursor: "pointer",
                        }}
                      >
                        {formatTaxYearLabel(code)}
                      </button>
                    );
                  })}
                  {taxYearCodes.indexOf(activeTaxYear) > 0 && (
                    <button
                      type="button"
                      onClick={handleCopyPreviousTaxYear}
                      style={{
                        padding: "6px 12px",
                        borderRadius: "6px",
                        border: "1px solid #CBD5E1",
                        background: "#F8FAFC",
                        color: "#334155",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: "600",
                        cursor: "pointer",
                      }}
                    >
                      Copy from {formatTaxYearLabel(taxYearCodes[taxYearCodes.indexOf(activeTaxYear) - 1])}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleAddTaxYear}
                    style={{
                      padding: "6px 12px",
                      borderRadius: "6px",
                      border: "1px dashed #0066CC",
                      background: "#FFFFFF",
                      color: "#0066CC",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: "600",
                      cursor: "pointer",
                    }}
                  >
                    + Add tax year
                  </button>
                </div>

                {/* Tax Groups */}
                <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
                  {TAX_GROUPS.map((grp) => (
                    <div key={grp.title} style={{ background: "#F8FAFC", borderRadius: "10px", border: "1px solid #E2E8F0", padding: "16px" }}>
                      <h4 style={{ margin: "0 0 12px", fontSize: "var(--pma-text-md, 14px)", fontWeight: "700", color: "#0F172A" }}>
                        {grp.title}
                      </h4>
                      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), 1fr))", gap: "12px" }}>
                        {grp.fields.map((f) => {
                          if (f.kind === "derived") {
                            const derivedVal = derivedPreview[f.key] ?? 0;
                            return (
                              <div key={f.key} style={{ background: "#F1F5F9", padding: "10px 12px", borderRadius: "6px", border: "1px solid #CBD5E1" }}>
                                <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", color: "#475569", marginBottom: "4px" }}>
                                  {f.label} <span style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748B" }}>(auto-calculated)</span>
                                </div>
                                <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#0F172A", fontFamily: "monospace" }}>
                                  £{Number(derivedVal).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}
                                </div>
                              </div>
                            );
                          }

                          const draftKey = `${activeTaxYear}:${f.key}`;
                          const rawNum = activeTaxObj[f.key] ?? 0;
                          const displayVal =
                            editingTaxDrafts[draftKey] !== undefined
                              ? editingTaxDrafts[draftKey]
                              : formatDecimalForInput(rawNum, f.kind);
                          const annualPreview =
                            f.kind === "currency" && Number(rawNum) > 0
                              ? `Annual: £${(Number(rawNum) * 12).toLocaleString("en-GB", { maximumFractionDigits: 2 })}`
                              : f.kind === "weekly_currency" && Number(rawNum) > 0
                                ? `Annual (52w): £${(Number(rawNum) * 52).toLocaleString("en-GB", { maximumFractionDigits: 2 })}`
                                : null;

                          return (
                            <div key={f.key}>
                              <label style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#334155", display: "block", marginBottom: "4px" }}>
                                {f.label}
                              </label>
                              <input
                                type="text"
                                value={displayVal}
                                onChange={(e) => {
                                  const v = e.target.value;
                                  setEditingTaxDrafts((prev) => ({ ...prev, [draftKey]: v }));
                                }}
                                onBlur={(e) => commitTaxFieldValue(f.key, f.kind, e.target.value)}
                                style={{ width: "100%", padding: "7px 10px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "var(--pma-text-input, 13px)", background: "#FFFFFF", boxSizing: "border-box" }}
                              />
                              {annualPreview && (
                                <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", marginTop: "3px" }}>
                                  {annualPreview}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* ── SECTION 2: STANDARD LEAD SOURCES ── */}
            {activeSection === "leadSources" && (
              <div>
                <div style={{ marginBottom: "18px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px", display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px" }}>
                  <div>
                    <h3 style={{ margin: "0 0 4px", fontSize: "var(--pma-text-xl, 18px)", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                      <span>Standard lead sources</span>
                      <HelpTooltip helpKey="global.standardLeadSources" isAdmin={effectiveIsAdmin} />
                    </h3>
                    <p style={{ margin: 0, fontSize: "var(--pma-text-base, 13px)", color: "#64748B" }}>
                      Shared baseline lead sources ({formState.standardLeadSources.length} configured; sheet slots 1–29 map to <code style={{ background: "#F1F5F9", padding: "1px 4px", borderRadius: "4px" }}>KeyInfo!G32:G60</code>). Client-specific lead sources in <code style={{ background: "#F1F5F9", padding: "1px 4px", borderRadius: "4px" }}>G63:G72</code> are preserved per client.
                    </p>
                  </div>
                </div>

                <div style={{ display: "flex", gap: "8px", marginBottom: "16px", flexWrap: "wrap" }}>
                  <input
                    type="text"
                    value={newLeadSourceText}
                    onChange={(e) => setNewLeadSourceText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleAddLeadSource();
                      }
                    }}
                    placeholder="Add new standard lead source (e.g. PAR - Partnership)..."
                    style={{ flex: "1 1 260px", padding: "8px 12px", borderRadius: "6px", border: "1px solid #CBD5E1", fontSize: "var(--pma-text-input, 13px)", boxSizing: "border-box" }}
                  />
                  <button
                    type="button"
                    onClick={handleAddLeadSource}
                    disabled={!newLeadSourceText.trim()}
                    style={{
                      padding: "8px 14px",
                      borderRadius: "6px",
                      border: "none",
                      background: newLeadSourceText.trim() ? "#0066CC" : "#94A3B8",
                      color: "#FFFFFF",
                      fontSize: "var(--pma-text-base, 13px)",
                      fontWeight: "600",
                      cursor: newLeadSourceText.trim() ? "pointer" : "not-allowed",
                    }}
                  >
                    + Add lead source
                  </button>
                </div>

                <div style={{ border: "1px solid #E2E8F0", borderRadius: "8px", overflow: "hidden" }}>
                  {formState.standardLeadSources.map((src, idx) => (
                    <div
                      key={`${idx}-${src}`}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        padding: "8px 12px",
                        borderBottom: idx < formState.standardLeadSources.length - 1 ? "1px solid #F1F5F9" : "none",
                        background: idx % 2 === 0 ? "#FFFFFF" : "#F8FAFC",
                      }}
                    >
                      <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", fontWeight: "700", width: "26px", textAlign: "right", flexShrink: 0 }}>
                        {idx + 1}.
                      </span>
                      <input
                        type="text"
                        value={src}
                        onChange={(e) => {
                          const val = e.target.value;
                          setFormState((prev) => {
                            const next = [...(prev.standardLeadSources || [])];
                            next[idx] = val;
                            return { ...prev, standardLeadSources: next };
                          });
                        }}
                        style={{ flex: 1, padding: "6px 10px", borderRadius: "5px", border: "1px solid #CBD5E1", fontSize: "var(--pma-text-input, 13px)", background: "#FFFFFF" }}
                      />
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => {
                          setFormState((prev) => {
                            const next = [...prev.standardLeadSources];
                            [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
                            return { ...prev, standardLeadSources: next };
                          });
                        }}
                        title="Move up"
                        style={{ padding: "4px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", background: "#FFFFFF", color: idx === 0 ? "#CBD5E1" : "#334155", cursor: idx === 0 ? "default" : "pointer", fontSize: "var(--pma-text-sm, 12px)" }}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        disabled={idx === formState.standardLeadSources.length - 1}
                        onClick={() => {
                          setFormState((prev) => {
                            const next = [...prev.standardLeadSources];
                            [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
                            return { ...prev, standardLeadSources: next };
                          });
                        }}
                        title="Move down"
                        style={{ padding: "4px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", background: "#FFFFFF", color: idx === formState.standardLeadSources.length - 1 ? "#CBD5E1" : "#334155", cursor: idx === formState.standardLeadSources.length - 1 ? "default" : "pointer", fontSize: "var(--pma-text-sm, 12px)" }}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setFormState((prev) => ({
                            ...prev,
                            standardLeadSources: prev.standardLeadSources.filter((_, i) => i !== idx),
                          }));
                        }}
                        title="Remove lead source"
                        style={{ padding: "4px 8px", borderRadius: "4px", border: "1px solid #FECACA", background: "#FEF2F2", color: "#DC2626", cursor: "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "700" }}
                      >
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* ── SECTION 3: DEFAULT KPI COLOURING RULES ── */}
            {activeSection === "kpi" && (
              <div>
                <div style={{ marginBottom: "18px", borderBottom: "1px solid #F1F5F9", paddingBottom: "12px", display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: "12px" }}>
                  <div>
                    <h3 style={{ margin: "0 0 4px", fontSize: "var(--pma-text-xl, 18px)", fontWeight: "700", color: "#0F172A", display: "flex", alignItems: "center", gap: "6px" }}>
                      <span>Default KPI colouring rules</span>
                      <HelpTooltip helpKey="global.defaultKpiColourRules" isAdmin={effectiveIsAdmin} />
                    </h3>
                    <p style={{ margin: 0, fontSize: "var(--pma-text-base, 13px)", color: "#64748B" }}>
                      System-wide default thresholds (replacing the parent sheet <code style={{ background: "#F1F5F9", padding: "1px 4px", borderRadius: "4px" }}>Info!A110:B131</code> block) used when resetting or propagating client KPI colouring rules.
                    </p>
                  </div>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))", gap: "14px", marginBottom: "20px" }}>
                  <div style={{ background: "#F8FAFC", padding: "12px", borderRadius: "8px", border: "1px solid #E2E8F0" }}>
                    <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#1E293B", marginBottom: "8px" }}>Gross profit</div>
                    <div style={{ marginBottom: "8px" }}>
                      <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", display: "block" }}>Green is above:</label>
                      <input
                        type="text"
                        value={formState.defaultKpiColourRules?.grossProfit?.greenAbove || ""}
                        onChange={(e) => setFormState((prev) => ({
                          ...prev,
                          defaultKpiColourRules: {
                            ...prev.defaultKpiColourRules,
                            grossProfit: { ...prev.defaultKpiColourRules.grossProfit, greenAbove: e.target.value },
                          },
                        }))}
                        style={{ width: "100%", padding: "6px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "var(--pma-text-sm, 12px)", marginTop: "2px", background: "#FFFFFF", boxSizing: "border-box" }}
                      />
                    </div>
                    <div>
                      <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", display: "block" }}>Orange is above / red below:</label>
                      <input
                        type="text"
                        value={formState.defaultKpiColourRules?.grossProfit?.orangeAbove || ""}
                        onChange={(e) => setFormState((prev) => ({
                          ...prev,
                          defaultKpiColourRules: {
                            ...prev.defaultKpiColourRules,
                            grossProfit: { ...prev.defaultKpiColourRules.grossProfit, orangeAbove: e.target.value },
                          },
                        }))}
                        style={{ width: "100%", padding: "6px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "var(--pma-text-sm, 12px)", marginTop: "2px", background: "#FFFFFF", boxSizing: "border-box" }}
                      />
                    </div>
                  </div>

                  <div style={{ background: "#F8FAFC", padding: "12px", borderRadius: "8px", border: "1px solid #E2E8F0" }}>
                    <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#1E293B", marginBottom: "8px" }}>Overheads</div>
                    <div style={{ marginBottom: "8px" }}>
                      <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", display: "block" }}>Red is above:</label>
                      <input
                        type="text"
                        value={formState.defaultKpiColourRules?.overheads?.redAbove || ""}
                        onChange={(e) => setFormState((prev) => ({
                          ...prev,
                          defaultKpiColourRules: {
                            ...prev.defaultKpiColourRules,
                            overheads: { ...prev.defaultKpiColourRules.overheads, redAbove: e.target.value },
                          },
                        }))}
                        style={{ width: "100%", padding: "6px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "var(--pma-text-sm, 12px)", marginTop: "2px", background: "#FFFFFF", boxSizing: "border-box" }}
                      />
                    </div>
                    <div>
                      <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", display: "block" }}>Orange below, green above:</label>
                      <input
                        type="text"
                        value={formState.defaultKpiColourRules?.overheads?.greenAbove || ""}
                        onChange={(e) => setFormState((prev) => ({
                          ...prev,
                          defaultKpiColourRules: {
                            ...prev.defaultKpiColourRules,
                            overheads: { ...prev.defaultKpiColourRules.overheads, greenAbove: e.target.value },
                          },
                        }))}
                        style={{ width: "100%", padding: "6px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "var(--pma-text-sm, 12px)", marginTop: "2px", background: "#FFFFFF", boxSizing: "border-box" }}
                      />
                    </div>
                  </div>

                  <div style={{ background: "#F8FAFC", padding: "12px", borderRadius: "8px", border: "1px solid #E2E8F0" }}>
                    <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#1E293B", marginBottom: "8px" }}>Operating profit</div>
                    <div style={{ marginBottom: "8px" }}>
                      <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", display: "block" }}>Green is above:</label>
                      <input
                        type="text"
                        value={formState.defaultKpiColourRules?.operatingProfit?.greenAbove || ""}
                        onChange={(e) => setFormState((prev) => ({
                          ...prev,
                          defaultKpiColourRules: {
                            ...prev.defaultKpiColourRules,
                            operatingProfit: { ...prev.defaultKpiColourRules.operatingProfit, greenAbove: e.target.value },
                          },
                        }))}
                        style={{ width: "100%", padding: "6px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "var(--pma-text-sm, 12px)", marginTop: "2px", background: "#FFFFFF", boxSizing: "border-box" }}
                      />
                    </div>
                    <div>
                      <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", display: "block" }}>Orange above, red below:</label>
                      <input
                        type="text"
                        value={formState.defaultKpiColourRules?.operatingProfit?.orangeAbove || ""}
                        onChange={(e) => setFormState((prev) => ({
                          ...prev,
                          defaultKpiColourRules: {
                            ...prev.defaultKpiColourRules,
                            operatingProfit: { ...prev.defaultKpiColourRules.operatingProfit, orangeAbove: e.target.value },
                          },
                        }))}
                        style={{ width: "100%", padding: "6px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "var(--pma-text-sm, 12px)", marginTop: "2px", background: "#FFFFFF", boxSizing: "border-box" }}
                      />
                    </div>
                  </div>

                  <div style={{ background: "#F8FAFC", padding: "12px", borderRadius: "8px", border: "1px solid #E2E8F0" }}>
                    <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#1E293B", marginBottom: "8px" }}>Staff costs ratio</div>
                    <div style={{ marginBottom: "6px" }}>
                      <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", display: "block" }}>Red is above:</label>
                      <input
                        type="text"
                        value={formState.defaultKpiColourRules?.staffCostsRatio?.redAbove || ""}
                        onChange={(e) => setFormState((prev) => ({
                          ...prev,
                          defaultKpiColourRules: {
                            ...prev.defaultKpiColourRules,
                            staffCostsRatio: { ...prev.defaultKpiColourRules.staffCostsRatio, redAbove: e.target.value },
                          },
                        }))}
                        style={{ width: "100%", padding: "6px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "var(--pma-text-sm, 12px)", marginTop: "2px", background: "#FFFFFF", boxSizing: "border-box" }}
                      />
                    </div>
                    <div style={{ marginBottom: "6px" }}>
                      <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", display: "block" }}>Orange is above:</label>
                      <input
                        type="text"
                        value={formState.defaultKpiColourRules?.staffCostsRatio?.orangeAbove || ""}
                        onChange={(e) => setFormState((prev) => ({
                          ...prev,
                          defaultKpiColourRules: {
                            ...prev.defaultKpiColourRules,
                            staffCostsRatio: { ...prev.defaultKpiColourRules.staffCostsRatio, orangeAbove: e.target.value },
                          },
                        }))}
                        style={{ width: "100%", padding: "6px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "var(--pma-text-sm, 12px)", marginTop: "2px", background: "#FFFFFF", boxSizing: "border-box" }}
                      />
                    </div>
                    <div>
                      <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", display: "block" }}>Green above, orange below:</label>
                      <input
                        type="text"
                        value={formState.defaultKpiColourRules?.staffCostsRatio?.greenAbove || ""}
                        onChange={(e) => setFormState((prev) => ({
                          ...prev,
                          defaultKpiColourRules: {
                            ...prev.defaultKpiColourRules,
                            staffCostsRatio: { ...prev.defaultKpiColourRules.staffCostsRatio, greenAbove: e.target.value },
                          },
                        }))}
                        style={{ width: "100%", padding: "6px 8px", borderRadius: "4px", border: "1px solid #CBD5E1", fontSize: "var(--pma-text-sm, 12px)", marginTop: "2px", background: "#FFFFFF", boxSizing: "border-box" }}
                      />
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* ── SECTION 4: NEW CLIENT DEFAULTS ── */}
            {activeSection === "newClientDefaults" && (
              <NewClientDefaultsSection
                value={formState.newClientDefaults}
                initialProfileKey={initialNewClientProfile}
                onChange={(updater) =>
                  setFormState((prev) => ({
                    ...prev,
                    newClientDefaults: updater(prev.newClientDefaults),
                  }))
                }
                isAdmin={effectiveIsAdmin}
                isReadOnly={isReadOnly}
              />
            )}

            {/* ── PROPAGATION SCOPE FOOTER ── */}
            <div style={{ marginTop: "24px", paddingTop: "18px", borderTop: "1px solid #E2E8F0" }}>
              {activeSection === "newClientDefaults" ? (
                <div style={{ background: "#F8FAFC", borderRadius: "10px", border: "1px solid #E2E8F0", padding: "14px 16px" }}>
                  <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#0F172A", marginBottom: "4px" }}>
                    New clients only
                  </div>
                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748B", lineHeight: "1.45" }}>
                    Changes under New client defaults are never propagated to existing clients and apply only when a brand new workspace is created.
                    {hasPropagatableChanges && (
                      <span> Pending changes in Payroll, Lead sources, or Default KPI colouring rules will still follow your propagation settings when saved.</span>
                    )}
                  </div>
                </div>
              ) : (
                <div style={{ background: "#F8FAFC", borderRadius: "10px", border: "1px solid #E2E8F0", padding: "14px 16px" }}>
                  <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#0F172A", marginBottom: "6px", display: "flex", alignItems: "center", gap: "6px" }}>
                    <span>Client propagation options</span>
                    <HelpTooltip helpKey="global.fleetPropagation" isAdmin={effectiveIsAdmin} />
                  </div>
                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748B", marginBottom: "10px" }}>
                    Active / setup clients: <strong>{fleetStats.totalActiveClients}</strong> · Matching KPI defaults:{" "}
                    <strong>{fleetStats.kpiMatchingDefaultCount}</strong> · Custom KPI overrides:{" "}
                    <strong>{fleetStats.kpiCustomOverrideCount}</strong>
                  </div>

                  <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                    <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", cursor: "pointer" }}>
                      <input
                        type="checkbox"
                        checked={propagateToClients}
                        onChange={(e) => setPropagateToClients(e.target.checked)}
                      />
                      <span>Propagate changes to all active and setup clients</span>
                    </label>

                    <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: propagateToClients ? "#334155" : "#94A3B8", cursor: propagateToClients ? "pointer" : "not-allowed" }}>
                      <input
                        type="checkbox"
                        disabled={!propagateToClients}
                        checked={applyKpiToMatchingDefaults}
                        onChange={(e) => setApplyKpiToMatchingDefaults(e.target.checked)}
                      />
                      <span>Apply default KPI colouring rules to clients matching previous defaults</span>
                    </label>

                    <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: propagateToClients ? "#92400E" : "#94A3B8", cursor: propagateToClients ? "pointer" : "not-allowed" }}>
                      <input
                        type="checkbox"
                        disabled={!propagateToClients}
                        checked={overwriteCustomKpiOverrides}
                        onChange={(e) => setOverwriteCustomKpiOverrides(e.target.checked)}
                      />
                      <span>Also overwrite clients with custom KPI thresholds</span>
                    </label>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
