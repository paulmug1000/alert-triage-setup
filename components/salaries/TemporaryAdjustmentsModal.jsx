import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import Spinner from "../Spinner";
import DateInput from "../DateInput";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../hooks/useModalEscape";
import { sanitizeSpreadsheetTerms, parseLocaleNumberInput } from "../../utils/helpers";
import {
  ADJUSTMENT_TYPES,
  ADJUSTMENT_TYPE_LIST,
  DEFAULT_MATERNITY_POLICY,
  STATUTORY_FAMILY_TYPES,
  addMonthsToIsoDate,
  addWeeksToIsoDate,
  buildAdjustmentSchedulePreview,
  checkStatutoryLeaveEligibility,
  describeAdjustmentShort,
  formatShortUkDate,
  normalizeAdjustmentConfig,
  normalizeMaternityPolicy,
  validateAdjustmentDraft,
} from "../../utils/salaryAdjustmentCore";

function getClientIdFromSelected(sel) {
  return sel?.clientId || sel?.id || "";
}

function getEmpKey(emp, mode) {
  if (!emp) return "";
  if (mode === "budget") return String(emp.budgetItemUuid || emp.id || "");
  return String(emp.employeeUuid || emp.id || "");
}

function formatMoneyGBP(val, sym = "£") {
  const n = Number(val) || 0;
  const sign = n < 0 ? "-" : "";
  return `${sign}${sym}${Math.abs(n).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function buildEmptyDraft({ mode, defaultEmployeeId = "", defaultMaternityPolicy = DEFAULT_MATERNITY_POLICY }) {
  const today = new Date().toISOString().slice(0, 10);
  const end52 = addWeeksToIsoDate(today, 52) || today;
  const defPol = normalizeMaternityPolicy(defaultMaternityPolicy);
  return {
    id: null,
    employeeId: mode === "live" ? defaultEmployeeId : "",
    budgetItemId: mode === "budget" ? defaultEmployeeId : "",
    adjustmentType: "maternity",
    label: "",
    startDate: today,
    endDate: end52,
    enabled: true,
    note: "",
    config: normalizeAdjustmentConfig(
      "maternity",
      {
        schemeMode: defPol.enabled ? "client_default" : "statutory",
      },
      defPol
    ),
  };
}

function draftFromRecord(rec, mode, defaultMaternityPolicy) {
  const adjType = rec?.adjustment_type || "maternity";
  return {
    id: rec.id,
    employeeId: mode === "live" ? String(rec.employee_id || "") : "",
    budgetItemId: mode === "budget" ? String(rec.budget_item_id || "") : "",
    adjustmentType: adjType,
    label: rec.label || "",
    startDate: rec.start_date || "",
    endDate: rec.end_date || "",
    enabled: rec.enabled !== false,
    note: rec.note || "",
    config: normalizeAdjustmentConfig(adjType, rec.config || {}, defaultMaternityPolicy),
  };
}

export default function TemporaryAdjustmentsModal({
  isOpen,
  onClose,
  selectedClient,
  employees = [],
  salaryIncreaseRules = [],
  payrollTaxTables = null,
  currencySymbol = "£",
  thousandsSeparator = ",",
  isSysAdmin = false,
  mode = "live", // "live" | "budget"
  surface = "pma", // "pma" | "portal"
  fyIdx = 0,
  fyStartYm = "",
  fyLabel = "",
  initialTab = "list", // "list" | "form" | "pull" | "policy"
  initialEmployeeId = "",
  readOnly = false,
  onSaved,
}) {
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const isBudgetMode = mode === "budget";
  const isPortalSurface = surface === "portal";
  const cleanClientId = getClientIdFromSelected(selectedClient);
  const clientName = selectedClient?.clientName || "";

  const activeEmployees = useMemo(
    () =>
      (employees || []).filter(
        (e) =>
          e &&
          !e.isSystemCommissionRow &&
          String(e.name || "").trim() !== "" &&
          Boolean(getEmpKey(e, mode))
      ),
    [employees, mode]
  );

  const empByKey = useMemo(() => {
    const m = new Map();
    for (const e of activeEmployees) {
      const k = getEmpKey(e, mode);
      if (k) m.set(k, e);
    }
    return m;
  }, [activeEmployees, mode]);

  const [activeTab, setActiveTab] = useState(initialTab);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [successMsg, setSuccessMsg] = useState("");
  const [schemaReady, setSchemaReady] = useState(true);
  const [adjustments, setAdjustments] = useState([]);
  const [filterEmpId, setFilterEmpId] = useState("");
  const [serEligible, setSerEligible] = useState(false);
  const [defaultMatPolicy, setDefaultMatPolicy] = useState(DEFAULT_MATERNITY_POLICY);
  const [policyDraft, setPolicyDraft] = useState(DEFAULT_MATERNITY_POLICY);
  const [loadedTaxTables, setLoadedTaxTables] = useState(payrollTaxTables || {});

  const [draft, setDraft] = useState(() =>
    buildEmptyDraft({
      mode,
      defaultEmployeeId: initialEmployeeId || getEmpKey(activeEmployees[0], mode),
    })
  );
  const [kitMonthInput, setKitMonthInput] = useState("");
  const [kitDaysInput, setKitDaysInput] = useState("1");

  // Pull from live salaries state (Budget mode)
  const [pullLoading, setPullLoading] = useState(false);
  const [pullCandidates, setPullCandidates] = useState([]);
  const [pullSelectedIds, setPullSelectedIds] = useState(new Set());
  const [pullReplaceExisting, setPullReplaceExisting] = useState(false);

  const draftBaselineRef = useRef("");

  const cleanErr = useCallback(
    (msg) => (isSysAdmin && !isPortalSurface ? msg : sanitizeSpreadsheetTerms(msg)),
    [isSysAdmin, isPortalSurface]
  );

  const loadAdjSeqRef = useRef(0);
  const loadPullSeqRef = useRef(0);

  const loadAdjustments = useCallback(async () => {
    if (!isOpen || !cleanClientId) return;
    const seq = ++loadAdjSeqRef.current;
    setLoading(true);
    setError("");
    try {
      let data;
      if (isPortalSurface) {
        const res = await fetch("/api/portal/salaries", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "list_temporary_adjustments",
            clientId: cleanClientId,
            clientName,
          }),
        });
        data = await res.json();
        if (seq !== loadAdjSeqRef.current) return;
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || "Failed to load temporary adjustments.");
        }
      } else {
        const qs = new URLSearchParams({
          clientId: cleanClientId,
          clientName,
          scope: isBudgetMode ? "budget" : "live",
          ...(isBudgetMode && fyStartYm ? { fyStartYm } : {}),
        });
        const res = await fetch(`/api/pma/salary-adjustments?${qs.toString()}`);
        data = await res.json();
        if (seq !== loadAdjSeqRef.current) return;
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || "Failed to load temporary adjustments.");
        }
      }
      setSchemaReady(data.schemaReady !== false);
      setAdjustments(Array.isArray(data.adjustments) ? data.adjustments : []);
      setSerEligible(Boolean(data.smallEmployersReliefEligible));
      const normPol = normalizeMaternityPolicy(data.defaultMaternityPolicy || DEFAULT_MATERNITY_POLICY);
      setDefaultMatPolicy(normPol);
      setPolicyDraft(normPol);
      if (data.payrollTaxTables && Object.keys(data.payrollTaxTables).length > 0) {
        setLoadedTaxTables(data.payrollTaxTables);
      }
    } catch (err) {
      if (seq !== loadAdjSeqRef.current) return;
      setError(cleanErr(err?.message || "Failed to load temporary adjustments."));
    } finally {
      if (seq === loadAdjSeqRef.current) setLoading(false);
    }
  }, [isOpen, cleanClientId, clientName, isPortalSurface, isBudgetMode, fyStartYm, cleanErr]);

  useEffect(() => {
    if (!isOpen) return;
    setActiveTab(initialTab || "list");
    setFilterEmpId(initialEmployeeId || "");
    setError("");
    setSuccessMsg("");
    const defId = initialEmployeeId || getEmpKey(activeEmployees[0], mode);
    const fresh = buildEmptyDraft({ mode, defaultEmployeeId: defId, defaultMaternityPolicy: defaultMatPolicy });
    setDraft(fresh);
    draftBaselineRef.current = JSON.stringify(fresh);
    loadAdjustments();
  }, [isOpen, initialTab, initialEmployeeId]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadPullPreview = useCallback(async () => {
    if (!isBudgetMode || !cleanClientId || isPortalSurface) return;
    const seq = ++loadPullSeqRef.current;
    setPullLoading(true);
    setError("");
    try {
      const res = await fetch("/api/pma/salary-adjustments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "preview_pull_live_adjustments",
          clientId: cleanClientId,
          clientName,
          fyIdx,
          fyStartYm,
        }),
      });
      const data = await res.json();
      if (seq !== loadPullSeqRef.current) return;
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to load live temporary adjustments.");
      }
      const cands = Array.isArray(data.candidates) ? data.candidates : [];
      setPullCandidates(cands);
      setPullSelectedIds(
        new Set(cands.filter((c) => c.canPull && !c.alreadyExists && c.overlapsTargetFy).map((c) => c.sourceAdjustmentId))
      );
    } catch (err) {
      if (seq !== loadPullSeqRef.current) return;
      setError(cleanErr(err?.message || "Failed to preview live adjustments."));
    } finally {
      if (seq === loadPullSeqRef.current) setPullLoading(false);
    }
  }, [isBudgetMode, cleanClientId, clientName, isPortalSurface, fyIdx, fyStartYm, cleanErr]);

  useEffect(() => {
    if (isOpen && activeTab === "pull" && isBudgetMode) {
      loadPullPreview();
    }
  }, [isOpen, activeTab, isBudgetMode, loadPullPreview]);

  const hasUnsavedDraft =
    activeTab === "form" &&
    draftBaselineRef.current !== "" &&
    JSON.stringify(draft) !== draftBaselineRef.current;

  useModalEscape(Boolean(isOpen), () => onClose?.(), {
    priority: MODAL_ESCAPE_PRIORITY.MODAL,
    isSaving: saving,
    hasUnsavedChanges: hasUnsavedDraft,
  });

  const selectedEmpObj = useMemo(() => {
    const key = isBudgetMode ? draft.budgetItemId : draft.employeeId;
    return empByKey.get(String(key || "")) || null;
  }, [empByKey, draft.budgetItemId, draft.employeeId, isBudgetMode]);

  const draftForEngine = useMemo(() => {
    const targetId = isBudgetMode ? draft.budgetItemId : draft.employeeId;
    return {
      id: draft.id,
      scope: isBudgetMode ? "budget" : "live",
      employee_id: isBudgetMode ? null : targetId,
      budget_item_id: isBudgetMode ? targetId : null,
      adjustment_type: draft.adjustmentType,
      label: draft.label,
      start_date: draft.startDate,
      end_date: draft.endDate,
      enabled: draft.enabled,
      config: draft.config,
      note: draft.note,
    };
  }, [draft, isBudgetMode]);

  const draftValidation = useMemo(
    () => validateAdjustmentDraft(draftForEngine, adjustments),
    [draftForEngine, adjustments]
  );

  const eligibilityInfo = useMemo(() => {
    if (!selectedEmpObj) return { warnings: [] };
    const fteSalRaw = selectedEmpObj.fteSalary ?? selectedEmpObj.fte_salary ?? selectedEmpObj.equivSalary;
    const fteSalParsed = parseLocaleNumberInput(fteSalRaw, thousandsSeparator);
    const fteSal = Number.isFinite(fteSalParsed) ? fteSalParsed : 0;
    const rawFte = Number(selectedEmpObj.fte);
    const fte = Number.isFinite(rawFte) ? rawFte : 1;
    const awe =
      Number(draft.config?.aweOverrideWeekly) > 0
        ? Number(draft.config.aweOverrideWeekly)
        : (fteSal * fte) / 52;
    return checkStatutoryLeaveEligibility({
      adjustmentType: draft.adjustmentType,
      startDate: draft.startDate,
      empStartDate: selectedEmpObj.startDate || selectedEmpObj.start_date || "",
      aweWeekly: awe,
      payrollTaxTables: loadedTaxTables,
    });
  }, [selectedEmpObj, draft.adjustmentType, draft.startDate, draft.config?.aweOverrideWeekly, loadedTaxTables, thousandsSeparator]);

  const schedulePreview = useMemo(() => {
    if (!selectedEmpObj || !draft.startDate || !draft.endDate || draft.endDate < draft.startDate) {
      return { months: [], totals: null };
    }
    return buildAdjustmentSchedulePreview({
      employee: selectedEmpObj,
      draftAdjustment: draftForEngine,
      existingAdjustments: adjustments,
      salaryIncreaseRules,
      payrollTaxTables: loadedTaxTables,
      smallEmployersReliefEligible: serEligible,
      defaultMaternityPolicy: defaultMatPolicy,
    });
  }, [
    selectedEmpObj,
    draft.startDate,
    draft.endDate,
    draftForEngine,
    adjustments,
    salaryIncreaseRules,
    loadedTaxTables,
    serEligible,
    defaultMatPolicy,
  ]);

  const visibleAdjustments = useMemo(() => {
    let list = adjustments;
    if (isBudgetMode && /^\d{4}-\d{2}$/.test(String(fyStartYm || "").trim())) {
      const cleanFy = String(fyStartYm).trim();
      const [sy, sm] = cleanFy.split("-").map(Number);
      const fyStartYmd = `${cleanFy}-01`;
      const fyEndYmd = new Date(Date.UTC(sy, sm + 11, 0)).toISOString().slice(0, 10);
      list = list.filter((a) => {
        if (!a) return false;
        if (!a.fy_start_ym || a.fy_start_ym === cleanFy) return true;
        return Boolean(a.start_date && a.end_date && String(a.start_date) <= fyEndYmd && String(a.end_date) >= fyStartYmd);
      });
    }
    if (!filterEmpId) return list;
    const selectedEmp = empByKey.get(String(filterEmpId)) || null;
    const selectedNormName = selectedEmp?.name
      ? String(selectedEmp.name).trim().toLowerCase().replace(/\s+/g, " ")
      : "";
    return list.filter((a) => {
      const k = isBudgetMode ? String(a.budget_item_id || "") : String(a.employee_id || "");
      if (k === filterEmpId) return true;
      if (isBudgetMode && selectedNormName && a.employee_name) {
        return String(a.employee_name).trim().toLowerCase().replace(/\s+/g, " ") === selectedNormName;
      }
      return false;
    });
  }, [adjustments, filterEmpId, isBudgetMode, fyStartYm, empByKey]);

  if (!isOpen) return null;

  const postAction = async (pmaAction, portalAction, bodyPayload) => {
    const url = isPortalSurface ? "/api/portal/salaries" : "/api/pma/salary-adjustments";
    const action = isPortalSurface ? portalAction : pmaAction;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action,
        clientId: cleanClientId,
        clientName,
        ...(isBudgetMode ? { scope: "budget", fyIdx, fyStartYm } : { scope: "live" }),
        ...bodyPayload,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data?.success) {
      throw new Error(data?.error || "Request failed.");
    }
    return data;
  };

  const handleSaveDraft = async (e) => {
    e?.preventDefault?.();
    if (readOnly || saving) return;
    if (!draftValidation.valid) {
      setError(draftValidation.errors[0]);
      return;
    }
    setSaving(true);
    setError("");
    setSuccessMsg("");
    try {
      const data = await postAction("save_adjustment", "save_temporary_adjustment", {
        adjustmentId: draft.id || null,
        adjustment: {
          employeeId: isBudgetMode ? null : draft.employeeId,
          budgetItemId: isBudgetMode ? draft.budgetItemId : null,
          fyStartYm: isBudgetMode ? fyStartYm : "",
          adjustmentType: draft.adjustmentType,
          label: draft.label,
          startDate: draft.startDate,
          endDate: draft.endDate,
          enabled: draft.enabled,
          config: draft.config,
          note: draft.note,
        },
      });
      setAdjustments(Array.isArray(data.adjustments) ? data.adjustments : []);
      setSuccessMsg(draft.id ? "Updated temporary adjustment." : "Added temporary adjustment.");
      setActiveTab("list");
      draftBaselineRef.current = "";
      onSaved?.(data, draft.id ? "Updated temporary adjustment" : "Added temporary adjustment");
    } catch (err) {
      setError(cleanErr(err?.message || "Failed to save temporary adjustment."));
    } finally {
      setSaving(false);
    }
  };

  const handleToggle = async (adj) => {
    if (readOnly) return;
    setSaving(true);
    setError("");
    try {
      const data = await postAction("toggle_adjustment", "toggle_temporary_adjustment", {
        adjustmentId: adj.id,
        enabled: adj.enabled === false,
      });
      setAdjustments(Array.isArray(data.adjustments) ? data.adjustments : []);
      onSaved?.(data, adj.enabled === false ? "Resumed temporary adjustment" : "Paused temporary adjustment");
    } catch (err) {
      setError(cleanErr(err?.message || "Failed to update temporary adjustment."));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (adj) => {
    if (readOnly) return;
    setSaving(true);
    setError("");
    try {
      const data = await postAction("delete_adjustment", "delete_temporary_adjustment", {
        adjustmentId: adj.id,
      });
      setAdjustments(Array.isArray(data.adjustments) ? data.adjustments : []);
      setSuccessMsg("Removed temporary adjustment.");
      onSaved?.(data, "Removed temporary adjustment");
    } catch (err) {
      setError(cleanErr(err?.message || "Failed to delete temporary adjustment."));
    } finally {
      setSaving(false);
    }
  };

  const handleSavePolicies = async () => {
    if (readOnly) return;
    setSaving(true);
    setError("");
    setSuccessMsg("");
    try {
      await postAction("save_small_employers_relief", "save_small_employers_relief", {
        eligible: serEligible,
      });
      const polRes = await postAction("save_default_maternity_policy", "save_default_maternity_policy", {
        policy: policyDraft,
      });
      const nextPol = normalizeMaternityPolicy(polRes.defaultMaternityPolicy || policyDraft);
      setDefaultMatPolicy(nextPol);
      setPolicyDraft(nextPol);
      setSuccessMsg("Saved maternity policy and HMRC recovery settings.");
      onSaved?.(polRes, "Saved maternity policy and recovery settings");
    } catch (err) {
      setError(cleanErr(err?.message || "Failed to save policy settings."));
    } finally {
      setSaving(false);
    }
  };

  const handleApplyPull = async () => {
    if (readOnly || pullSelectedIds.size === 0) return;
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/api/pma/salary-adjustments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply_pull_live_adjustments",
          clientId: cleanClientId,
          clientName,
          fyIdx,
          fyStartYm,
          selectedIds: [...pullSelectedIds],
          replaceExisting: pullReplaceExisting,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to pull live temporary adjustments.");
      }
      setAdjustments(Array.isArray(data.adjustments) ? data.adjustments : []);
      setSuccessMsg(`Pulled ${data.pulledCount || 0} temporary adjustment(s) into budget.`);
      setActiveTab("list");
      onSaved?.(data, `Pulled ${data.pulledCount || 0} temporary adjustment(s) from live salaries`);
    } catch (err) {
      setError(cleanErr(err?.message || "Failed to pull temporary adjustments."));
    } finally {
      setSaving(false);
    }
  };

  const handleTypeChange = (nextType) => {
    const meta = ADJUSTMENT_TYPES[nextType] || ADJUSTMENT_TYPES.unpaid_leave;
    const nextEnd = draft.startDate
      ? addWeeksToIsoDate(draft.startDate, meta.defaultWeeks || 4) || draft.endDate
      : draft.endDate;
    setDraft((prev) => ({
      ...prev,
      adjustmentType: nextType,
      endDate: nextEnd,
      config: normalizeAdjustmentConfig(nextType, {}, defaultMatPolicy),
    }));
  };

  const updateCfg = (patch) => {
    setDraft((prev) => ({
      ...prev,
      config: { ...(prev.config || {}), ...patch },
    }));
  };

  const renderTierEditor = (tiers, onChangeTiers) => (
    <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginTop: "6px" }}>
      {(tiers || []).map((t, idx) => (
        <div
          key={idx}
          style={{
            display: "grid",
            gridTemplateColumns: "90px 105px 1fr auto",
            gap: "8px",
            alignItems: "center",
            background: "#f8fafc",
            border: "1px solid #e2e8f0",
            borderRadius: "6px",
            padding: "6px 8px",
          }}
        >
          <div>
            <label style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", display: "block" }}>Weeks</label>
            <input
              type="number"
              min="1"
              max="52"
              value={t.weeks}
              onChange={(e) => {
                const next = [...tiers];
                next[idx] = { ...t, weeks: Number(e.target.value) || 0 };
                onChangeTiers(next);
              }}
              style={smallInputStyle}
            />
          </div>
          <div>
            <label style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", display: "block" }}>Pay (%)</label>
            <input
              type="number"
              min="0"
              max="200"
              step="0.5"
              value={t.payPct}
              onChange={(e) => {
                const next = [...tiers];
                next[idx] = { ...t, payPct: Number(e.target.value) || 0 };
                onChangeTiers(next);
              }}
              style={smallInputStyle}
            />
          </div>
          <label style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155", display: "flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={t.includesStatutory !== false}
              onChange={(e) => {
                const next = [...tiers];
                next[idx] = { ...t, includesStatutory: e.target.checked };
                onChangeTiers(next);
              }}
            />
            Includes statutory pay
          </label>
          <button
            type="button"
            onClick={() => onChangeTiers(tiers.filter((_, j) => j !== idx))}
            style={{
              background: "none",
              border: "none",
              color: "#dc2626",
              cursor: "pointer",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
            }}
          >
            Remove
          </button>
        </div>
      ))}
      <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
        <button
          type="button"
          onClick={() =>
            onChangeTiers([...(tiers || []), { weeks: 12, payPct: 100, includesStatutory: true }])
          }
          style={secondaryBtnSmall}
        >
          + Add enhanced tier
        </button>
        {(tiers || []).length === 0 && (
          <button
            type="button"
            onClick={() =>
              onChangeTiers([
                { weeks: 12, payPct: 100, includesStatutory: true },
                { weeks: 14, payPct: 50, includesStatutory: true },
              ])
            }
            style={secondaryBtnSmall}
          >
            Preset: 12w @ 100%, 14w @ 50%
          </button>
        )}
      </div>
    </div>
  );

  const tabs = [
    { id: "list", label: `Active & planned (${adjustments.length})` },
    { id: "form", label: draft.id ? "Edit adjustment" : "+ Add adjustment" },
    ...(isBudgetMode && !isPortalSurface ? [{ id: "pull", label: "Pull from live salaries" }] : []),
    { id: "policy", label: "Policies & HMRC recovery" },
  ];

  const startNewDraft = (empId = "") => {
    const targetId = empId || filterEmpId || getEmpKey(activeEmployees[0], mode);
    const fresh = buildEmptyDraft({
      mode,
      defaultEmployeeId: targetId,
      defaultMaternityPolicy: defaultMatPolicy,
    });
    setDraft(fresh);
    draftBaselineRef.current = JSON.stringify(fresh);
    setError("");
    setSuccessMsg("");
    setActiveTab("form");
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Temporary salary adjustments"
      onClick={() => !saving && onClose?.()}
      style={{
        position: "fixed",
        overscrollBehavior: "contain",
        inset: 0,
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
        background: "rgba(15, 23, 42, 0.58)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 9999,
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#ffffff",
          borderRadius: "12px",
          boxShadow: "0 24px 48px rgba(15, 23, 42, 0.25)",
          width: "min(96vw, 980px)",
          maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          border: "1px solid #cbd5e1",
        }}
      >
        {/* Modal Header */}
        <div
          style={{
            padding: "14px 20px",
            background: "#f8fafc",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0f172a" }}>
              Temporary salary adjustments &amp; leave
            </h3>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "2px" }}>
              {isBudgetMode
                ? `${clientName || "Client"} · ${fyLabel || "Budget"}${serEligible ? " · Small Employers' Relief active" : ""}`
                : `${clientName || "Client"} · Live salaries${serEligible ? " · Small Employers' Relief active" : ""}`}
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={() => onClose?.()}
            style={{
              background: "none",
              border: "none",
              fontSize: "var(--pma-text-xl, 18px)",
              color: "#64748b",
              cursor: "pointer",
              padding: "4px 8px",
            }}
            aria-label="Close modal"
          >
            ✕
          </button>
        </div>

        {/* Sub-navigation tabs */}
        <div
          style={{
            display: "flex",
            gap: "6px",
            padding: "10px 20px 0",
            borderBottom: "1px solid #e2e8f0",
            background: "#ffffff",
            flexWrap: "wrap",
          }}
        >
          {tabs.map((t) => {
            const active = activeTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  if (t.id === "form" && activeTab !== "form") {
                    startNewDraft();
                  } else {
                    setError("");
                    setActiveTab(t.id);
                  }
                }}
                style={{
                  padding: "8px 13px",
                  border: "none",
                  borderBottom: active ? "2px solid #0047AB" : "2px solid transparent",
                  background: "transparent",
                  color: active ? "#0047AB" : "#475569",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: active ? 700 : 600,
                  cursor: "pointer",
                }}
              >
                {t.label}
              </button>
            );
          })}
        </div>

        {/* Body */}
        <div onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)} style={{ padding: "18px 20px", overflowY: "auto", flex: 1 }}>
          {!schemaReady && (
            <div
              style={{
                marginBottom: "14px",
                padding: "10px 14px",
                borderRadius: "8px",
                background: "#fffbeb",
                border: "1px solid #fcd34d",
                color: "#92400e",
                fontSize: "var(--pma-text-sm, 12.5px)",
              }}
            >
              Temporary adjustments storage has not been enabled yet on this database. Contact an administrator to apply the latest database migration before saving adjustments.
            </div>
          )}

          {error && (
            <div
              style={{
                marginBottom: "12px",
                padding: "9px 12px",
                borderRadius: "7px",
                background: "#fef2f2",
                border: "1px solid #fecaca",
                color: "#b91c1c",
                fontSize: "var(--pma-text-sm, 12.5px)",
              }}
            >
              {error}
            </div>
          )}

          {successMsg && (
            <div
              style={{
                marginBottom: "12px",
                padding: "9px 12px",
                borderRadius: "7px",
                background: "#f0fdf4",
                border: "1px solid #bbf7d0",
                color: "#166534",
                fontSize: "var(--pma-text-sm, 12.5px)",
              }}
            >
              {successMsg}
            </div>
          )}

          {loading ? (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: "10px", padding: "40px 0", color: "#64748b" }}>
              <Spinner size={18} color="#0047AB" />
              <span>Loading adjustments...</span>
            </div>
          ) : activeTab === "list" ? (
            <div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px", marginBottom: "14px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <label style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#475569" }}>Filter by employee:</label>
                  <select
                    value={filterEmpId}
                    onChange={(e) => setFilterEmpId(e.target.value)}
                    style={{ ...smallInputStyle, width: "220px" }}
                  >
                    <option value="">All employees</option>
                    {activeEmployees.map((emp) => {
                      const k = getEmpKey(emp, mode);
                      return (
                        <option key={k} value={k}>
                          {emp.name}
                        </option>
                      );
                    })}
                  </select>
                </div>
                <button
                  type="button"
                  disabled={!schemaReady}
                  onClick={() => startNewDraft(filterEmpId)}
                  style={{
                    padding: "7px 14px",
                    borderRadius: "6px",
                    border: "none",
                    background: schemaReady ? "#0047AB" : "#94a3b8",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    cursor: schemaReady ? "pointer" : "not-allowed",
                  }}
                >
                  + Add temporary adjustment
                </button>
              </div>

              {visibleAdjustments.length === 0 ? (
                <div
                  style={{
                    padding: "36px 20px",
                    textAlign: "center",
                    background: "#f8fafc",
                    border: "1px dashed #cbd5e1",
                    borderRadius: "10px",
                    color: "#64748b",
                    fontSize: "var(--pma-text-base, 13px)",
                  }}
                >
                  No temporary salary adjustments configured{filterEmpId ? " for this employee" : ""}. Add maternity leave, sick leave, unpaid leave, or temporary FTE/pay changes to model them automatically.
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                  {visibleAdjustments.map((adj) => {
                    const meta = ADJUSTMENT_TYPES[adj.adjustment_type] || ADJUSTMENT_TYPES.unpaid_leave;
                    const empId = isBudgetMode ? String(adj.budget_item_id || "") : String(adj.employee_id || "");
                    const emp = empByKey.get(empId);
                    return (
                      <div
                        key={adj.id}
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          flexWrap: "wrap",
                          gap: "12px",
                          padding: "12px 14px",
                          borderRadius: "8px",
                          border: "1px solid #e2e8f0",
                          background: adj.enabled === false ? "#f8fafc" : "#ffffff",
                          opacity: adj.enabled === false ? 0.72 : 1,
                        }}
                      >
                        <div style={{ minWidth: "240px", flex: 1 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                            <span style={{ fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: "#0f172a" }}>
                              {emp?.name || adj.employee_name || "Employee"}
                            </span>
                            <span
                              style={{
                                padding: "2px 8px",
                                borderRadius: "999px",
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: 700,
                                background: meta.colorBg,
                                color: meta.colorText,
                                border: `1px solid ${meta.colorBorder}`,
                              }}
                            >
                              {meta.label}
                            </span>
                            {adj.enabled === false && (
                              <span
                                style={{
                                  padding: "2px 7px",
                                  borderRadius: "999px",
                                  fontSize: "var(--pma-text-2xs, 10.5px)",
                                  fontWeight: 600,
                                  background: "#e2e8f0",
                                  color: "#475569",
                                }}
                              >
                                Paused
                              </span>
                            )}
                          </div>
                          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", marginTop: "4px" }}>
                            <strong>{formatShortUkDate(adj.start_date)}</strong> to{" "}
                            <strong>{formatShortUkDate(adj.end_date)}</strong> ·{" "}
                            {describeAdjustmentShort(adj, defaultMatPolicy)}
                          </div>
                          {adj.note && (
                            <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "2px" }}>
                              {adj.note}
                            </div>
                          )}
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => handleToggle(adj)}
                            style={secondaryBtnSmall}
                          >
                            {adj.enabled === false ? "Resume" : "Pause"}
                          </button>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => {
                              const loaded = draftFromRecord(adj, mode, defaultMatPolicy);
                              setDraft(loaded);
                              draftBaselineRef.current = JSON.stringify(loaded);
                              setError("");
                              setSuccessMsg("");
                              setActiveTab("form");
                            }}
                            style={secondaryBtnSmall}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => handleDelete(adj)}
                            style={{
                              ...secondaryBtnSmall,
                              color: "#b91c1c",
                              borderColor: "#fecaca",
                              background: "#fef2f2",
                            }}
                          >
                            Delete
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : activeTab === "form" ? (
            <form onSubmit={handleSaveDraft}>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 210px), 1fr))", gap: "12px", marginBottom: "14px" }}>
                <div>
                  <label style={fieldLabelStyle}>Employee</label>
                  <select
                    value={isBudgetMode ? draft.budgetItemId : draft.employeeId}
                    onChange={(e) => {
                      const val = e.target.value;
                      setDraft((prev) => ({
                        ...prev,
                        ...(isBudgetMode ? { budgetItemId: val } : { employeeId: val }),
                      }));
                    }}
                    style={inputStyle}
                  >
                    {activeEmployees.map((emp) => {
                      const k = getEmpKey(emp, mode);
                      return (
                        <option key={k} value={k}>
                          {emp.name}
                        </option>
                      );
                    })}
                  </select>
                </div>

                <div>
                  <label style={fieldLabelStyle}>Adjustment type</label>
                  <select
                    value={draft.adjustmentType}
                    onChange={(e) => handleTypeChange(e.target.value)}
                    style={inputStyle}
                  >
                    {ADJUSTMENT_TYPE_LIST.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label style={fieldLabelStyle}>Label (optional)</label>
                  <input
                    type="text"
                    placeholder={ADJUSTMENT_TYPES[draft.adjustmentType]?.label || "Label"}
                    value={draft.label}
                    onChange={(e) => setDraft((prev) => ({ ...prev, label: e.target.value }))}
                    style={inputStyle}
                  />
                </div>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))", gap: "12px", marginBottom: "10px" }}>
                <div>
                  <label style={fieldLabelStyle}>Start date</label>
                  <DateInput
                    outputFormat="iso"
                    value={draft.startDate}
                    onChange={(e) => setDraft((prev) => ({ ...prev, startDate: e.target.value }))}
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label style={fieldLabelStyle}>End date (inclusive)</label>
                  <DateInput
                    outputFormat="iso"
                    value={draft.endDate}
                    onChange={(e) => setDraft((prev) => ({ ...prev, endDate: e.target.value }))}
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label style={fieldLabelStyle}>Quick duration</label>
                  <div style={{ display: "flex", gap: "5px", flexWrap: "wrap", paddingTop: "3px" }}>
                    {[
                      { label: "2 wks", fn: () => addWeeksToIsoDate(draft.startDate, 2) },
                      { label: "4 wks", fn: () => addWeeksToIsoDate(draft.startDate, 4) },
                      { label: "26 wks", fn: () => addWeeksToIsoDate(draft.startDate, 26) },
                      { label: "39 wks", fn: () => addWeeksToIsoDate(draft.startDate, 39) },
                      { label: "52 wks", fn: () => addWeeksToIsoDate(draft.startDate, 52) },
                      { label: "3 mos", fn: () => addMonthsToIsoDate(draft.startDate, 3) },
                    ].map((btn) => (
                      <button
                        key={btn.label}
                        type="button"
                        onClick={() => {
                          const nextEnd = btn.fn();
                          if (nextEnd) setDraft((prev) => ({ ...prev, endDate: nextEnd }));
                        }}
                        style={secondaryBtnSmall}
                      >
                        {btn.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Eligibility guidance warnings */}
              {eligibilityInfo.warnings?.length > 0 && (
                <div
                  style={{
                    marginBottom: "12px",
                    padding: "8px 12px",
                    borderRadius: "7px",
                    background: "#fffbeb",
                    border: "1px solid #fcd34d",
                    color: "#92400e",
                    fontSize: "var(--pma-text-sm, 12px)",
                    lineHeight: 1.4,
                  }}
                >
                  {eligibilityInfo.warnings.map((w, idx) => (
                    <div key={idx}>{w}</div>
                  ))}
                </div>
              )}

              {/* Type-specific configuration */}
              <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "12px 14px", marginBottom: "14px" }}>
                {STATUTORY_FAMILY_TYPES.has(draft.adjustmentType) && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))", gap: "12px" }}>
                      <div>
                        <label style={fieldLabelStyle}>Pay scheme</label>
                        <select
                          value={draft.config.schemeMode || "statutory"}
                          onChange={(e) => updateCfg({ schemeMode: e.target.value })}
                          style={inputStyle}
                        >
                          {draft.adjustmentType === "maternity" && (
                            <option value="client_default">
                              Use client default policy ({defaultMatPolicy.schemeMode === "enhanced" ? "Enhanced" : "Statutory"})
                            </option>
                          )}
                          <option value="statutory">Statutory pay only</option>
                          <option value="enhanced">Custom enhanced policy</option>
                        </select>
                      </div>

                      <div>
                        <label style={fieldLabelStyle}>Paid statutory weeks</label>
                        <input
                          type="number"
                          min="0"
                          max={ADJUSTMENT_TYPES[draft.adjustmentType]?.maxPaidStatutoryWeeks || 39}
                          value={draft.config.paidStatutoryWeeks ?? ADJUSTMENT_TYPES[draft.adjustmentType]?.defaultPaidStatutoryWeeks}
                          onChange={(e) => updateCfg({ paidStatutoryWeeks: Number(e.target.value) || 0 })}
                          style={inputStyle}
                        />
                      </div>

                      <div>
                        <label style={fieldLabelStyle}>Average weekly earnings override (optional)</label>
                        <input
                          type="number"
                          min="0"
                          step="0.01"
                          placeholder="Auto from annual salary / 52"
                          value={draft.config.aweOverrideWeekly ?? ""}
                          onChange={(e) =>
                            updateCfg({
                              aweOverrideWeekly: e.target.value === "" ? null : Number(e.target.value) || 0,
                            })
                          }
                          style={inputStyle}
                        />
                      </div>
                    </div>

                    {draft.config.schemeMode === "enhanced" && (
                      <div>
                        <label style={fieldLabelStyle}>Enhanced company pay tiers (from week 1)</label>
                        {renderTierEditor(draft.config.enhancedTiers || [], (nextTiers) =>
                          updateCfg({ enhancedTiers: nextTiers })
                        )}
                      </div>
                    )}

                    <div style={{ display: "flex", flexWrap: "wrap", gap: "14px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155" }}>
                      <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          checked={draft.config.qualifiesForStatutory !== false}
                          onChange={(e) => updateCfg({ qualifiesForStatutory: e.target.checked })}
                        />
                        Qualifies for statutory pay &amp; HMRC recovery ({serEligible ? "108.5%/109% SER" : "92% standard"})
                      </label>
                      <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          checked={draft.config.erPensionOnNormalPayDuringPaidLeave !== false}
                          onChange={(e) => updateCfg({ erPensionOnNormalPayDuringPaidLeave: e.target.checked })}
                        />
                        Employer pension on normal salary during paid leave (UK rule)
                      </label>
                      <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          checked={Boolean(draft.config.continuePensionDuringUnpaidLeave)}
                          onChange={(e) => updateCfg({ continuePensionDuringUnpaidLeave: e.target.checked })}
                        />
                        Continue employer pension during unpaid weeks
                      </label>
                      <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          checked={draft.config.applyPayRisesDuringLeave !== false}
                          onChange={(e) => updateCfg({ applyPayRisesDuringLeave: e.target.checked })}
                        />
                        Apply planned pay rises during leave
                      </label>
                    </div>

                    {/* Optional KIT days */}
                    <div style={{ borderTop: "1px solid #e2e8f0", paddingTop: "8px" }}>
                      <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#475569", marginBottom: "6px" }}>
                        Keeping in Touch (KIT) days (optional)
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        <input
                          type="month"
                          value={kitMonthInput || (draft.startDate ? draft.startDate.slice(0, 7) : "")}
                          onChange={(e) => setKitMonthInput(e.target.value)}
                          style={{ ...smallInputStyle, width: "150px" }}
                        />
                        <input
                          type="number"
                          min="0.5"
                          max="20"
                          step="0.5"
                          value={kitDaysInput}
                          onChange={(e) => setKitDaysInput(e.target.value)}
                          style={{ ...smallInputStyle, width: "80px" }}
                          placeholder="Days"
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const ym = kitMonthInput || (draft.startDate ? draft.startDate.slice(0, 7) : "");
                            const days = Number(kitDaysInput) || 0;
                            if (!/^\d{4}-\d{2}$/.test(ym) || days <= 0) return;
                            updateCfg({
                              kitDays: { ...(draft.config.kitDays || {}), [ym]: { days } },
                            });
                          }}
                          style={secondaryBtnSmall}
                        >
                          Add KIT days
                        </button>
                        {Object.entries(draft.config.kitDays || {}).map(([ym, val]) => (
                          <span
                            key={ym}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "5px",
                              padding: "2px 8px",
                              borderRadius: "999px",
                              background: "#e0f2fe",
                              color: "#0369a1",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: 600,
                            }}
                          >
                            {ym}: {val.days}d
                            <button
                              type="button"
                              onClick={() => {
                                const next = { ...(draft.config.kitDays || {}) };
                                delete next[ym];
                                updateCfg({ kitDays: next });
                              }}
                              style={{ background: "none", border: "none", color: "#0369a1", cursor: "pointer", padding: 0, fontWeight: 700 }}
                            >
                              ×
                            </button>
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>
                )}

                {draft.adjustmentType === "sick_leave" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", background: "#fff", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "8px 10px" }}>
                      Automatically applies UK Statutory Sick Pay rules by tax year: pre-6 April 2026 uses 3 waiting days + LEL check; from 6 April 2026 applies day-one entitlement at the lower of the flat weekly SSP rate or 80% of average weekly earnings (up to 28 weeks). SSP is not recoverable from HMRC.
                    </div>
                    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))", gap: "12px" }}>
                      <div>
                        <label style={fieldLabelStyle}>Sick pay scheme</label>
                        <select
                          value={draft.config.schemeMode || "statutory"}
                          onChange={(e) => updateCfg({ schemeMode: e.target.value })}
                          style={inputStyle}
                        >
                          <option value="statutory">Statutory Sick Pay (SSP) only</option>
                          <option value="enhanced">Company enhanced sick pay</option>
                        </select>
                      </div>
                      <div>
                        <label style={fieldLabelStyle}>Max SSP weeks</label>
                        <input
                          type="number"
                          min="1"
                          max="28"
                          value={draft.config.maxSspWeeks ?? 28}
                          onChange={(e) => updateCfg({ maxSspWeeks: Number(e.target.value) || 28 })}
                          style={inputStyle}
                        />
                      </div>
                    </div>
                    {draft.config.schemeMode === "enhanced" && (
                      <div>
                        <label style={fieldLabelStyle}>Company sick pay tiers (from week 1)</label>
                        {renderTierEditor(draft.config.enhancedTiers || [], (nextTiers) =>
                          updateCfg({ enhancedTiers: nextTiers })
                        )}
                      </div>
                    )}
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "14px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155" }}>
                      <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          checked={draft.config.qualifiesForStatutory !== false}
                          onChange={(e) => updateCfg({ qualifiesForStatutory: e.target.checked })}
                        />
                        Qualifies for SSP
                      </label>
                      <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          checked={Boolean(draft.config.erPensionOnNormalPayDuringPaidLeave)}
                          onChange={(e) => updateCfg({ erPensionOnNormalPayDuringPaidLeave: e.target.checked })}
                        />
                        Keep employer pension on normal salary
                      </label>
                    </div>
                  </div>
                )}

                {draft.adjustmentType === "unpaid_leave" && (
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: "12px" }}>
                    <div>
                      <label style={fieldLabelStyle}>Unpaid leave proration method</label>
                      <select
                        value={draft.config.prorationBasis || "calendar_days"}
                        onChange={(e) => updateCfg({ prorationBasis: e.target.value })}
                        style={inputStyle}
                      >
                        <option value="calendar_days">Calendar days (days / days in month)</option>
                        <option value="working_days">Working days (Mon–Fri weekdays)</option>
                        <option value="unpaid_days_count">Specific number of unpaid working days</option>
                      </select>
                    </div>
                    {draft.config.prorationBasis === "unpaid_days_count" && (
                      <div>
                        <label style={fieldLabelStyle}>Unpaid working days</label>
                        <input
                          type="number"
                          min="0.5"
                          max="366"
                          step="0.5"
                          value={draft.config.unpaidDays ?? ""}
                          onChange={(e) => updateCfg({ unpaidDays: Number(e.target.value) || 0 })}
                          style={inputStyle}
                        />
                      </div>
                    )}
                  </div>
                )}

                {draft.adjustmentType === "temp_fte" && (
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: "12px" }}>
                    <div>
                      <label style={fieldLabelStyle}>Temporary FTE (e.g. 0.6 for 3 days/week)</label>
                      <input
                        type="number"
                        min="0"
                        max="3"
                        step="0.05"
                        value={draft.config.tempFte ?? 0.5}
                        onChange={(e) => updateCfg({ tempFte: Number(e.target.value) })}
                        style={inputStyle}
                      />
                    </div>
                    <div>
                      <label style={fieldLabelStyle}>Proration method</label>
                      <select
                        value={draft.config.prorationBasis || "calendar_days"}
                        onChange={(e) => updateCfg({ prorationBasis: e.target.value })}
                        style={inputStyle}
                      >
                        <option value="calendar_days">Calendar days</option>
                        <option value="working_days">Working days (Mon–Fri)</option>
                      </select>
                    </div>
                  </div>
                )}

                {draft.adjustmentType === "temp_pay" && (
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 190px), 1fr))", gap: "12px" }}>
                    <div>
                      <label style={fieldLabelStyle}>Pay adjustment mode</label>
                      <select
                        value={draft.config.payMode || "pct"}
                        onChange={(e) => updateCfg({ payMode: e.target.value })}
                        style={inputStyle}
                      >
                        <option value="pct">Percentage change (%)</option>
                        <option value="fixed_monthly">Fixed monthly change ({currencySymbol})</option>
                        <option value="fixed_annual">Fixed annual change ({currencySymbol})</option>
                        <option value="target_annual_fte">Target annual FTE salary ({currencySymbol})</option>
                      </select>
                    </div>
                    <div>
                      <label style={fieldLabelStyle}>
                        {draft.config.payMode === "pct" ? "Percentage (e.g. -20 or 10)" : `Amount (${currencySymbol})`}
                      </label>
                      <input
                        type="number"
                        step="0.01"
                        value={draft.config.value ?? 0}
                        onChange={(e) => updateCfg({ value: Number(e.target.value) || 0 })}
                        style={inputStyle}
                      />
                    </div>
                    <div>
                      <label style={fieldLabelStyle}>Proration method</label>
                      <select
                        value={draft.config.prorationBasis || "calendar_days"}
                        onChange={(e) => updateCfg({ prorationBasis: e.target.value })}
                        style={inputStyle}
                      >
                        <option value="calendar_days">Calendar days</option>
                        <option value="working_days">Working days (Mon–Fri)</option>
                      </select>
                    </div>
                  </div>
                )}
              </div>

              <div style={{ marginBottom: "14px" }}>
                <label style={fieldLabelStyle}>Note (optional)</label>
                <input
                  type="text"
                  placeholder="Optional details about this leave or adjustment..."
                  value={draft.note}
                  onChange={(e) => setDraft((prev) => ({ ...prev, note: e.target.value }))}
                  style={inputStyle}
                />
              </div>

              {/* Live Month-by-Month Preview */}
              {schedulePreview.months.length > 0 && (
                <div style={{ marginBottom: "16px", border: "1px solid #cbd5e1", borderRadius: "8px", overflow: "hidden" }}>
                  <div style={{ padding: "8px 12px", background: "#f1f5f9", borderBottom: "1px solid #cbd5e1", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0f172a" }}>
                      Month-by-month financial preview
                    </span>
                    {schedulePreview.totals && (
                      <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#334155" }}>
                        Net cost change:{" "}
                        <strong style={{ color: schedulePreview.totals.deltaVsNormal <= 0 ? "#166534" : "#b91c1c" }}>
                          {formatMoneyGBP(schedulePreview.totals.deltaVsNormal, currencySymbol)}
                        </strong>
                        {schedulePreview.totals.statutoryRecoveryAmount > 0 && (
                          <>
                            {" "}· HMRC recovery:{" "}
                            <strong style={{ color: "#1d4ed8" }}>
                              {formatMoneyGBP(schedulePreview.totals.statutoryRecoveryAmount, currencySymbol)}
                            </strong>
                          </>
                        )}
                      </span>
                    )}
                  </div>
                  <div style={{ overflowX: "auto", maxHeight: "230px" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                      <thead>
                        <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                          <th style={{ padding: "6px 8px", textAlign: "left" }}>Month</th>
                          <th style={{ padding: "6px 8px", textAlign: "left" }}>Phase</th>
                          <th style={{ padding: "6px 8px", textAlign: "right" }}>Normal gross</th>
                          <th style={{ padding: "6px 8px", textAlign: "right" }}>Adjusted gross</th>
                          <th style={{ padding: "6px 8px", textAlign: "right" }}>Er NIC</th>
                          <th style={{ padding: "6px 8px", textAlign: "right" }}>Er pension</th>
                          <th style={{ padding: "6px 8px", textAlign: "right" }}>HMRC recovery</th>
                          <th style={{ padding: "6px 8px", textAlign: "right" }}>Net cost</th>
                        </tr>
                      </thead>
                      <tbody>
                        {schedulePreview.months.map((m) => (
                          <tr
                            key={m.ym}
                            style={{
                              borderBottom: "1px solid #f1f5f9",
                              background: m.isPostReturnReversion ? "#f0fdf4" : "#ffffff",
                            }}
                          >
                            <td style={{ padding: "5px 8px", fontWeight: 600, whiteSpace: "nowrap" }}>{m.label}</td>
                            <td style={{ padding: "5px 8px", color: "#475569" }}>{m.phaseSummary}</td>
                            <td style={{ padding: "5px 8px", textAlign: "right", color: "#64748b" }}>{formatMoneyGBP(m.normalGross, currencySymbol)}</td>
                            <td style={{ padding: "5px 8px", textAlign: "right", fontWeight: 600 }}>{formatMoneyGBP(m.adjustedGross, currencySymbol)}</td>
                            <td style={{ padding: "5px 8px", textAlign: "right" }}>{formatMoneyGBP(m.erNic, currencySymbol)}</td>
                            <td style={{ padding: "5px 8px", textAlign: "right" }}>{formatMoneyGBP(m.erPension, currencySymbol)}</td>
                            <td style={{ padding: "5px 8px", textAlign: "right", color: m.statutoryRecoveryAmount > 0 ? "#1d4ed8" : "#94a3b8" }}>
                              {m.statutoryRecoveryAmount > 0 ? `-${formatMoneyGBP(m.statutoryRecoveryAmount, currencySymbol)}` : "—"}
                            </td>
                            <td style={{ padding: "5px 8px", textAlign: "right", fontWeight: 700 }}>{formatMoneyGBP(m.netEmployerCostAfterRecovery, currencySymbol)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => {
                    draftBaselineRef.current = "";
                    setActiveTab("list");
                  }}
                  style={secondaryBtnSmall}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving || !schemaReady || !draftValidation.valid}
                  style={{
                    padding: "8px 18px",
                    borderRadius: "6px",
                    border: "none",
                    background: saving || !schemaReady || !draftValidation.valid ? "#94a3b8" : "#0047AB",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor: saving || !schemaReady || !draftValidation.valid ? "not-allowed" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {saving && <Spinner size={14} color="#ffffff" />}
                  {draft.id ? "Save changes" : "Save temporary adjustment"}
                </button>
              </div>
            </form>
          ) : activeTab === "pull" ? (
            <div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px", marginBottom: "12px" }}>
                <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569" }}>
                  Select temporary adjustments from live salaries to copy into {fyLabel || "this budget year"}.
                </div>
                <label style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#334155", display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={pullReplaceExisting}
                    onChange={(e) => setPullReplaceExisting(e.target.checked)}
                  />
                  Replace existing adjustments in this financial year
                </label>
              </div>

              {pullLoading ? (
                <div style={{ display: "flex", alignItems: "center", gap: "8px", padding: "24px 0", color: "#64748b" }}>
                  <Spinner size={16} color="#0047AB" />
                  <span>Loading live salary adjustments...</span>
                </div>
              ) : pullCandidates.length === 0 ? (
                <div style={{ padding: "28px", textAlign: "center", background: "#f8fafc", border: "1px dashed #cbd5e1", borderRadius: "8px", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
                  No temporary adjustments found in live salaries.
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "16px" }}>
                  {pullCandidates.map((c) => {
                    const checked = pullSelectedIds.has(c.sourceAdjustmentId);
                    return (
                      <label
                        key={c.sourceAdjustmentId}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: "12px",
                          padding: "10px 12px",
                          borderRadius: "8px",
                          border: "1px solid #e2e8f0",
                          background: c.canPull ? "#ffffff" : "#f8fafc",
                          cursor: c.canPull ? "pointer" : "not-allowed",
                          opacity: c.canPull ? 1 : 0.65,
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                          <input
                            type="checkbox"
                            disabled={!c.canPull}
                            checked={checked}
                            onChange={(e) => {
                              setPullSelectedIds((prev) => {
                                const next = new Set(prev);
                                if (e.target.checked) next.add(c.sourceAdjustmentId);
                                else next.delete(c.sourceAdjustmentId);
                                return next;
                              });
                            }}
                          />
                          <div>
                            <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>
                              {c.employeeName} · {ADJUSTMENT_TYPES[c.adjustmentType]?.label || c.adjustmentType}
                            </div>
                            <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                              {formatShortUkDate(c.startDate)} to {formatShortUkDate(c.endDate)}
                              {c.label ? ` · ${c.label}` : ""}
                            </div>
                          </div>
                        </div>
                        {c.reason && (
                          <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600 }}>
                            {c.reason}
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
                <button type="button" onClick={() => setActiveTab("list")} style={secondaryBtnSmall}>
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={saving || pullSelectedIds.size === 0 || !schemaReady}
                  onClick={handleApplyPull}
                  style={{
                    padding: "8px 16px",
                    borderRadius: "6px",
                    border: "none",
                    background: saving || pullSelectedIds.size === 0 || !schemaReady ? "#94a3b8" : "#0047AB",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    cursor: saving || pullSelectedIds.size === 0 || !schemaReady ? "not-allowed" : "pointer",
                  }}
                >
                  {saving ? "Pulling..." : `Pull selected (${pullSelectedIds.size})`}
                </button>
              </div>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
              <div style={{ padding: "14px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#f8fafc" }}>
                <h4 style={{ margin: "0 0 6px", fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: "#0f172a" }}>
                  HMRC statutory pay recovery (Small Employers&apos; Relief)
                </h4>
                <p style={{ margin: "0 0 10px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569", lineHeight: 1.45 }}>
                  Employers normally recover 92% of Statutory Maternity, Adoption, Paternity, and Shared Parental Pay from HMRC. If total Class 1 National Insurance contributions (employer + employee, before Employment Allowance) were £45,000 or less in the prior tax year, the business qualifies for Small Employers&apos; Relief (108.5% in 2025/26, 109% in 2026/27+).
                </p>
                <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#0f172a", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={serEligible}
                    onChange={(e) => setSerEligible(e.target.checked)}
                  />
                  Eligible for Small Employers&apos; Relief
                </label>
              </div>

              <div style={{ padding: "14px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#ffffff" }}>
                <h4 style={{ margin: "0 0 6px", fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: "#0f172a" }}>
                  Client default maternity policy
                </h4>
                <p style={{ margin: "0 0 10px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                  Maternity leave entries set to &ldquo;Use client default policy&rdquo; automatically inherit these tiers and pension rules.
                </p>

                <div style={{ marginBottom: "10px" }}>
                  <label style={fieldLabelStyle}>Default scheme</label>
                  <select
                    value={policyDraft.schemeMode}
                    onChange={(e) =>
                      setPolicyDraft((prev) => ({
                        ...prev,
                        enabled: e.target.value === "enhanced",
                        schemeMode: e.target.value,
                      }))
                    }
                    style={{ ...inputStyle, maxWidth: "300px" }}
                  >
                    <option value="statutory">Statutory Maternity Pay (SMP) only</option>
                    <option value="enhanced">Enhanced company maternity policy</option>
                  </select>
                </div>

                {policyDraft.schemeMode === "enhanced" && (
                  <div style={{ marginBottom: "12px" }}>
                    <label style={fieldLabelStyle}>Default enhanced maternity tiers</label>
                    {renderTierEditor(policyDraft.enhancedTiers || [], (nextTiers) =>
                      setPolicyDraft((prev) => ({
                        ...prev,
                        enabled: nextTiers.length > 0,
                        enhancedTiers: nextTiers,
                      }))
                    )}
                  </div>
                )}

                <div style={{ display: "flex", flexDirection: "column", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155" }}>
                  <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={policyDraft.erPensionOnNormalPayDuringPaidLeave !== false}
                      onChange={(e) =>
                        setPolicyDraft((prev) => ({
                          ...prev,
                          erPensionOnNormalPayDuringPaidLeave: e.target.checked,
                        }))
                      }
                    />
                    Employer pension on normal salary during paid leave
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={Boolean(policyDraft.continuePensionDuringUnpaidLeave)}
                      onChange={(e) =>
                        setPolicyDraft((prev) => ({
                          ...prev,
                          continuePensionDuringUnpaidLeave: e.target.checked,
                        }))
                      }
                    />
                    Continue employer pension during unpaid maternity weeks
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={policyDraft.applyPayRisesDuringLeave !== false}
                      onChange={(e) =>
                        setPolicyDraft((prev) => ({
                          ...prev,
                          applyPayRisesDuringLeave: e.target.checked,
                        }))
                      }
                    />
                    Apply planned pay rises during maternity leave
                  </label>
                </div>
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end" }}>
                <button
                  type="button"
                  disabled={saving}
                  onClick={handleSavePolicies}
                  style={{
                    padding: "8px 18px",
                    borderRadius: "6px",
                    border: "none",
                    background: saving ? "#94a3b8" : "#0047AB",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor: saving ? "not-allowed" : "pointer",
                  }}
                >
                  {saving ? "Saving..." : "Save policy & recovery settings"}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

const fieldLabelStyle = {
  fontSize: "var(--pma-text-xs, 11.5px)",
  fontWeight: 600,
  color: "#334155",
  display: "block",
  marginBottom: "4px",
};

const inputStyle = {
  width: "100%",
  padding: "7px 10px",
  borderRadius: "6px",
  border: "1px solid #cbd5e1",
  fontSize: "var(--pma-text-sm, 12.5px)",
  color: "#0f172a",
  background: "#ffffff",
  boxSizing: "border-box",
};

const smallInputStyle = {
  width: "100%",
  padding: "5px 8px",
  borderRadius: "5px",
  border: "1px solid #cbd5e1",
  fontSize: "var(--pma-text-sm, 12px)",
  color: "#0f172a",
  background: "#ffffff",
  boxSizing: "border-box",
};

const secondaryBtnSmall = {
  padding: "5px 10px",
  borderRadius: "5px",
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  color: "#334155",
  fontSize: "var(--pma-text-xs, 11.5px)",
  fontWeight: 600,
  cursor: "pointer",
};
