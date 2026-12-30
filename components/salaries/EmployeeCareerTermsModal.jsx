import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import DateInput from "../DateInput";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { sanitizeSpreadsheetTerms, parseLocaleNumberInput } from "../../utils/helpers";
import { toast } from "../../utils/toastManager";

const CHANGE_TYPE_LABELS = {
  initial: "Initial terms",
  pay_review: "Pay review",
  promotion: "Promotion",
  fte_change: "FTE change",
  role_transfer: "Role transfer",
  pension_or_tax_change: "Pension or student loan change",
};

const NI_METHOD_OPTIONS = [
  {
    value: "standard",
    label: "Standard employee NI",
    help: "Monthly earnings period thresholds (standard PAYE staff).",
  },
  {
    value: "director_annual",
    label: "Director annual cumulative NI",
    help: "Cumulative UK tax-year (6 April – 5 April) thresholds applied every month (£12,570 PT, £5,000 employer ST, pro-rated if appointed mid-year).",
  },
  {
    value: "director_alternative",
    label: "Director alternative cumulative NI",
    help: "Standard monthly NI Apr–Feb with cumulative tax-year balancing reconciliation in March (or leaving month).",
  },
  {
    value: "ni_exempt",
    label: "NI exempt",
    help: "Zero employee and employer NIC (e.g. exempt category); PAYE, student loan, and pension still apply.",
  },
];

const inputStyle = {
  width: "100%",
  minWidth: 0,
  boxSizing: "border-box",
  padding: "6px 8px",
  borderRadius: "6px",
  border: "1px solid #cbd5e1",
  fontSize: "var(--pma-text-input, 13px)",
  background: "#ffffff",
  color: "#0f172a",
  fontFamily: "inherit",
};

const labelStyle = {
  display: "block",
  fontSize: "var(--pma-text-xs, 11.5px)",
  fontWeight: 600,
  color: "#475569",
  marginBottom: "3px",
};

function fmtMoney(val, sym = "£", thousandsSeparator = ",") {
  const n = Number(val) || 0;
  const locale = thousandsSeparator === "." ? "de-DE" : "en-GB";
  return `${sym}${n.toLocaleString(locale, { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

function toIsoDate(raw) {
  if (!raw) return "";
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dmy = /^(\d{1,2})[-/\s]([A-Za-z]{3})[-/\s](\d{2,4})$/.exec(s);
  if (dmy) {
    const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    const mIdx = months.indexOf(dmy[2].toLowerCase());
    let yr = parseInt(dmy[3], 10);
    if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
    if (mIdx >= 0) return `${yr}-${String(mIdx + 1).padStart(2, "0")}-${String(parseInt(dmy[1], 10)).padStart(2, "0")}`;
  }
  return "";
}

function toPctDisplay(val) {
  const str = String(val ?? "0").trim();
  const hasPctSign = str.includes("%");
  const n = Number(str.replace(/[%\s,]/g, ""));
  if (!Number.isFinite(n)) return "0";
  const pct = !hasPctSign && n > 0 && n <= 1 ? n * 100 : n;
  return String(Math.round(pct * 100) / 100);
}

export default function EmployeeCareerTermsModal({
  isOpen,
  onClose,
  clientId,
  clientName = "",
  surface = "portal",
  employee = null,
  initialTerms = [],
  currencySymbol = "£",
  thousandsSeparator = ",",
  hasBudget = true,
  isReadOnly = false,
  onSaved,
}) {
  const apiUrl =
    surface === "pma"
      ? "/api/pma/employee-terms-and-dividends"
      : "/api/portal/employee-terms-and-dividends";

  const [terms, setTerms] = useState([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [editingTermId, setEditingTermId] = useState(null);
  const [alsoSyncBudget, setAlsoSyncBudget] = useState(true);

  const [niMethod, setNiMethod] = useState("standard");
  const [directorAppointedDate, setDirectorAppointedDate] = useState("");
  const [savingNi, setSavingNi] = useState(false);

  const [draft, setDraft] = useState({
    effectiveFromDate: "",
    effectiveToDate: "",
    changeType: "promotion",
    roleTitle: "",
    fteSalary: "",
    fte: "1",
    deliveryPct: "0",
    pensionPct: "Yes",
    studentLoanPlan: "No",
    note: "",
  });
  const reqSeqRef = useRef(0);
  const bodyRef = useRef(null);
  const initialDraftSnapshotRef = useRef("");
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));

  const empUuid = employee?.employeeUuid || employee?.id || "";
  const empId = empUuid;
  const hasUnsavedChanges = Boolean(
    isOpen &&
      initialDraftSnapshotRef.current &&
      JSON.stringify(draft) !== initialDraftSnapshotRef.current
  );

  useModalEscape(Boolean(isOpen), onClose, {
    priority: MODAL_ESCAPE_PRIORITY.MODAL,
    isSaving: Boolean(saving || savingNi),
    hasUnsavedChanges,
  });
  const empName = String(employee?.name || employee?.cells?.[0] || "Employee").trim();
  const empRole = String(employee?.role || employee?.cells?.[1] || "").trim();
  const empSalaryRaw = employee?.fteSalary ?? employee?.cells?.[2] ?? "";
  const empFteRaw = employee?.fte ?? employee?.cells?.[3] ?? "1";
  const empDelRaw = employee?.deliveryPct ?? employee?.cells?.[6] ?? "0";
  const empSlRaw = String(employee?.studentLoan ?? employee?.cells?.[7] ?? "No").trim() || "No";
  const empPenRaw = String(employee?.pension ?? employee?.cells?.[8] ?? "Yes").trim() || "Yes";

  const resetDraftToCurrent = useCallback(() => {
    setEditingTermId(null);
    const todayIso = new Date().toISOString().slice(0, 10);
    const parsedSal = parseLocaleNumberInput(empSalaryRaw, thousandsSeparator);
    const nextDraft = {
      effectiveFromDate: todayIso,
      effectiveToDate: "",
      changeType: "pay_review",
      roleTitle: empRole,
      fteSalary: Number.isFinite(parsedSal)
        ? String(parsedSal)
        : String(empSalaryRaw || "").replace(/[£$€,\s]/g, ""),
      fte: String(empFteRaw || "1").replace(/\s/g, ""),
      deliveryPct: toPctDisplay(empDelRaw),
      pensionPct: empPenRaw.toLowerCase().startsWith("n") ? "No" : "Yes",
      studentLoanPlan: empSlRaw.toLowerCase().startsWith("y") ? "Yes" : "No",
      note: "",
    };
    initialDraftSnapshotRef.current = JSON.stringify(nextDraft);
    setDraft(nextDraft);
  }, [empRole, empSalaryRaw, empFteRaw, empDelRaw, empPenRaw, empSlRaw, thousandsSeparator]);

  useEffect(() => {
    if (!isOpen || !empUuid) return;
    const reqSeq = ++reqSeqRef.current;
    setError("");
    const seed = Array.isArray(initialTerms) ? initialTerms : [];
    setTerms(seed);
    const lastNi = seed.length > 0 ? seed[seed.length - 1]?.ni_calculation_method : employee?.niCalculationMethod;
    const lastApp = seed.length > 0 ? seed[seed.length - 1]?.director_appointed_date : employee?.directorAppointedDate;
    setNiMethod(lastNi || "standard");
    setDirectorAppointedDate(toIsoDate(lastApp || ""));
    resetDraftToCurrent();

    let cancelled = false;
    setLoading(true);
    const qs = new URLSearchParams({ clientId });
    if (clientName) qs.set("clientName", clientName);
    fetch(`${apiUrl}?${qs.toString()}`)
      .then((r) => r.json())
      .then((json) => {
        if (cancelled || reqSeqRef.current !== reqSeq) return;
        if (!json?.success) return;
        const empTerms = json.termsByEmployeeId?.[empUuid] || [];
        setTerms(empTerms);
        if (empTerms.length > 0) {
          const latest = empTerms[empTerms.length - 1];
          setNiMethod(latest.ni_calculation_method || "standard");
          setDirectorAppointedDate(toIsoDate(latest.director_appointed_date || ""));
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled && reqSeqRef.current === reqSeq) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, clientId, empUuid]); // eslint-disable-line react-hooks/exhaustive-deps

  const sortedTerms = useMemo(
    () =>
      [...terms].sort((a, b) =>
        String(a?.effective_from_date || "").localeCompare(String(b?.effective_from_date || ""))
      ),
    [terms]
  );

  if (!isOpen || !employee) return null;

  const handleSaveNiSettings = async () => {
    if (isReadOnly) return;
    setSavingNi(true);
    setError("");
    try {
      const res = await fetch(apiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_employee_ni_settings",
          clientId,
          clientName,
          employeeId: empId,
          niCalculationMethod: niMethod,
          directorAppointedDate:
            niMethod === "director_annual" || niMethod === "director_alternative"
              ? directorAppointedDate
              : "",
          alsoSyncBudget,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) throw new Error(json?.error || "Failed to save NI settings.");
      if (Array.isArray(json.terms) && json.terms.length > 0) setTerms(json.terms);
      toast.success("National Insurance settings saved.");
      onSaved?.();
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Failed to save NI settings."));
    } finally {
      setSavingNi(false);
    }
  };

  const handleSaveTerm = async (e) => {
    e.preventDefault();
    if (isReadOnly) return;
    setSaving(true);
    setError("");
    try {
      const res = await fetch(apiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_employee_term",
          clientId,
          clientName,
          employeeId: empId,
          termId: editingTermId || null,
          alsoSyncBudget,
          termData: {
            effective_from_date: draft.effectiveFromDate,
            effective_to_date: draft.effectiveToDate,
            change_type: draft.changeType,
            role_title: draft.roleTitle,
            fte_salary: (() => {
              const p = parseLocaleNumberInput(draft.fteSalary, thousandsSeparator);
              return Number.isFinite(p) ? String(p) : draft.fteSalary;
            })(),
            fte: (() => {
              const p = parseLocaleNumberInput(draft.fte, thousandsSeparator);
              return Number.isFinite(p) ? String(p) : draft.fte;
            })(),
            delivery_pct: `${draft.deliveryPct}%`,
            pension_pct: draft.pensionPct,
            student_loan_plan: draft.studentLoanPlan,
            ni_calculation_method: niMethod,
            director_appointed_date:
              niMethod === "director_annual" || niMethod === "director_alternative"
                ? directorAppointedDate
                : "",
            note: draft.note,
          },
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) throw new Error(json?.error || "Failed to save term change.");
      setTerms(Array.isArray(json.terms) ? json.terms : []);
      resetDraftToCurrent();
      toast.success("Employee terms updated.");
      onSaved?.();
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Failed to save term change."));
    } finally {
      setSaving(false);
    }
  };

  const handleEditTerm = (t) => {
    setEditingTermId(t.id);
    const nextDraft = {
      effectiveFromDate: toIsoDate(t.effective_from_date),
      effectiveToDate: toIsoDate(t.effective_to_date),
      changeType: t.change_type || "pay_review",
      roleTitle: t.role_title || "",
      fteSalary: String(t.fte_salary ?? ""),
      fte: String(t.fte ?? "1"),
      deliveryPct: toPctDisplay(t.delivery_pct ?? 0),
      pensionPct: String(t.pension_pct || "Yes").toLowerCase().startsWith("n") ? "No" : "Yes",
      studentLoanPlan: String(t.student_loan_plan || "No").toLowerCase().startsWith("y") ? "Yes" : "No",
      note: t.note || "",
    };
    initialDraftSnapshotRef.current = JSON.stringify(nextDraft);
    setDraft(nextDraft);
  };

  const handleDeleteTerm = async (termId) => {
    if (isReadOnly || !termId) return;
    setSaving(true);
    setError("");
    try {
      const res = await fetch(apiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_employee_term",
          clientId,
          clientName,
          employeeId: empId,
          termId,
          alsoSyncBudget,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) throw new Error(json?.error || "Failed to remove term.");
      setTerms(Array.isArray(json.terms) ? json.terms : []);
      if (editingTermId === termId) resetDraftToCurrent();
      toast.success("Term record removed.");
      onSaved?.();
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Failed to remove term."));
    } finally {
      setSaving(false);
    }
  };

  const selectedNiOption = NI_METHOD_OPTIONS.find((o) => o.value === niMethod) || NI_METHOD_OPTIONS[0];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Career and pay timeline for ${empName}`}
      onClick={onClose}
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
        zIndex: 10020,
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          width: "100%",
          maxWidth: mobileViewport ? "100%" : "740px",
          maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)",
          display: "flex",
          flexDirection: "column",
          boxShadow: "0 20px 35px rgba(15, 23, 42, 0.25)",
          border: "1px solid #cbd5e1",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            padding: "14px 18px",
            background: "#0047AB",
            color: "#ffffff",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15.5px)", fontWeight: 700 }}>
              Career and pay timeline — {empName}
            </h3>
            {empRole && (
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", opacity: 0.9, marginTop: "2px" }}>
                Current role: {empRole}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            style={{
              background: "none",
              border: "none",
              color: "#ffffff",
              fontSize: "var(--pma-text-xl, 18px)",
              cursor: "pointer",
              lineHeight: 1,
            }}
          >
            ✕
          </button>
        </div>

        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{ padding: "16px 18px", overflowY: "auto", overscrollBehavior: "contain", display: "flex", flexDirection: "column", gap: "16px" }}
        >
          {error && (
            <div
              style={{
                padding: "9px 12px",
                background: "#fef2f2",
                border: "1px solid #fecaca",
                color: "#b91c1c",
                borderRadius: "6px",
                fontSize: "var(--pma-text-sm, 12.5px)",
              }}
            >
              {error}
            </div>
          )}

          {/* UK National Insurance method */}
          <div
            style={{
              background: "#f8fafc",
              border: "1px solid #e2e8f0",
              borderRadius: "8px",
              padding: "12px 14px",
            }}
          >
            <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a", marginBottom: "8px" }}>
              National Insurance calculation method
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "10px", alignItems: "end" }}>
              <div>
                <label style={labelStyle}>Method</label>
                <select
                  value={niMethod}
                  disabled={isReadOnly || savingNi}
                  onChange={(e) => setNiMethod(e.target.value)}
                  style={inputStyle}
                >
                  {NI_METHOD_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              {(niMethod === "director_annual" || niMethod === "director_alternative") && (
                <div>
                  <label style={labelStyle}>Director appointed date (optional)</label>
                  <DateInput
                    outputFormat="iso"
                    value={directorAppointedDate}
                    disabled={isReadOnly || savingNi}
                    onChange={(e) => setDirectorAppointedDate(e.target.value)}
                    style={inputStyle}
                  />
                </div>
              )}
              {!isReadOnly && (
                <div>
                  <button
                    type="button"
                    disabled={savingNi}
                    onClick={handleSaveNiSettings}
                    style={{
                      padding: "7px 14px",
                      borderRadius: "6px",
                      border: "none",
                      background: "#0047AB",
                      color: "#ffffff",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 600,
                      cursor: savingNi ? "wait" : "pointer",
                    }}
                  >
                    {savingNi ? "Saving..." : "Save NI method"}
                  </button>
                </div>
              )}
            </div>
            <div style={{ marginTop: "6px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
              {selectedNiOption.help}
            </div>
          </div>

          {/* Career timeline list */}
          <div>
            <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a", marginBottom: "8px" }}>
              Recorded terms history
            </div>
            {loading && sortedTerms.length === 0 ? (
              <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", padding: "8px 0" }}>Loading terms history...</div>
            ) : sortedTerms.length === 0 ? (
              <div
                style={{
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  color: "#64748b",
                  padding: "10px 12px",
                  background: "#f8fafc",
                  border: "1px dashed #cbd5e1",
                  borderRadius: "6px",
                }}
              >
                No separate term changes recorded yet. Add a promotion, pay review, FTE change, or delivery % shift below to preserve historical pay automatically.
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                {sortedTerms.map((t, idx) => {
                  const next = idx + 1 < sortedTerms.length ? sortedTerms[idx + 1] : null;
                  const annualActual = (Number(t.fte_salary) || 0) * (Number(t.fte) || 1);
                  const delPctDisp = toPctDisplay(t.delivery_pct);
                  return (
                    <div
                      key={t.id || `${t.effective_from_date}_${idx}`}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "flex-start",
                        gap: "12px",
                        padding: "10px 12px",
                        borderRadius: "7px",
                        border: editingTermId === t.id ? "1.5px solid #0047AB" : "1px solid #e2e8f0",
                        background: editingTermId === t.id ? "#eff6ff" : "#ffffff",
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ minWidth: 0, flex: "1 1 320px" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0f172a" }}>
                            {t.effective_from_date}
                            {t.effective_to_date
                              ? ` to ${t.effective_to_date}`
                              : next
                                ? ` until ${next.effective_from_date}`
                                : " onwards"}
                          </span>
                          <span
                            style={{
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: 600,
                              padding: "1px 7px",
                              borderRadius: "999px",
                              background: "#e0e7ff",
                              color: "#3730a3",
                            }}
                          >
                            {CHANGE_TYPE_LABELS[t.change_type] || t.change_type}
                          </span>
                        </div>
                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#334155", marginTop: "4px" }}>
                          {t.role_title ? `${t.role_title} · ` : ""}
                          FTE salary {fmtMoney(t.fte_salary, currencySymbol, thousandsSeparator)} · FTE {Number(t.fte || 1)} (actual {fmtMoney(annualActual, currencySymbol, thousandsSeparator)}/yr) · {delPctDisp}% delivery · Pension: {t.pension_pct || "Yes"} · Student loan: {t.student_loan_plan || "No"}
                        </div>
                        {t.note && (
                          <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "2px" }}>
                            {t.note}
                          </div>
                        )}
                      </div>
                      {!isReadOnly && t.id && (
                        <div style={{ display: "flex", gap: "6px" }}>
                          <button
                            type="button"
                            onClick={() => handleEditTerm(t)}
                            style={{
                              padding: "4px 9px",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 600,
                              borderRadius: "5px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#334155",
                              cursor: "pointer",
                            }}
                          >
                            Edit
                          </button>
                          {sortedTerms.length > 1 && (
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => handleDeleteTerm(t.id)}
                              style={{
                                padding: "4px 9px",
                                fontSize: "var(--pma-text-sm, 12px)",
                                fontWeight: 600,
                                borderRadius: "5px",
                                border: "1px solid #fecaca",
                                background: "#fef2f2",
                                color: "#b91c1c",
                                cursor: "pointer",
                              }}
                            >
                              Remove
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Record promotion / term change form */}
          {!isReadOnly && (
            <form
              onSubmit={handleSaveTerm}
              style={{
                background: "#f8fafc",
                border: "1px solid #cbd5e1",
                borderRadius: "8px",
                padding: "14px",
                display: "flex",
                flexDirection: "column",
                gap: "10px",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>
                  {editingTermId ? "Edit recorded term" : "Record promotion or term change"}
                </span>
                {editingTermId && (
                  <button
                    type="button"
                    onClick={resetDraftToCurrent}
                    style={{
                      background: "none",
                      border: "none",
                      color: "#0047AB",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Cancel edit
                  </button>
                )}
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "10px" }}>
                <div>
                  <label style={labelStyle}>Effective from *</label>
                  <DateInput
                    outputFormat="iso"
                    required
                    value={draft.effectiveFromDate}
                    onChange={(e) => setDraft((p) => ({ ...p, effectiveFromDate: e.target.value }))}
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label style={labelStyle}>Effective to (optional)</label>
                  <DateInput
                    outputFormat="iso"
                    value={draft.effectiveToDate}
                    onChange={(e) => setDraft((p) => ({ ...p, effectiveToDate: e.target.value }))}
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label style={labelStyle}>Change type</label>
                  <select
                    value={draft.changeType}
                    onChange={(e) => setDraft((p) => ({ ...p, changeType: e.target.value }))}
                    style={inputStyle}
                  >
                    {Object.entries(CHANGE_TYPE_LABELS).map(([k, lbl]) => (
                      <option key={k} value={k}>
                        {lbl}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label style={labelStyle}>Role title</label>
                  <input
                    type="text"
                    value={draft.roleTitle}
                    onChange={(e) => setDraft((p) => ({ ...p, roleTitle: e.target.value }))}
                    placeholder="e.g. Senior designer"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label style={labelStyle}>FTE salary ({currencySymbol})</label>
                  <input
                    type="text"
                    required
                    value={draft.fteSalary}
                    onChange={(e) => setDraft((p) => ({ ...p, fteSalary: e.target.value }))}
                    placeholder="55000"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label style={labelStyle}>FTE</label>
                  <input
                    type="text"
                    required
                    value={draft.fte}
                    onChange={(e) => setDraft((p) => ({ ...p, fte: e.target.value }))}
                    placeholder="1.0"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label style={labelStyle}>Delivery %</label>
                  <input
                    type="text"
                    value={draft.deliveryPct}
                    onChange={(e) => setDraft((p) => ({ ...p, deliveryPct: e.target.value }))}
                    placeholder="80"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label style={labelStyle}>Pension</label>
                  <select
                    value={draft.pensionPct}
                    onChange={(e) => setDraft((p) => ({ ...p, pensionPct: e.target.value }))}
                    style={inputStyle}
                  >
                    <option value="Yes">Yes</option>
                    <option value="No">No</option>
                  </select>
                </div>
                <div>
                  <label style={labelStyle}>Student loan</label>
                  <select
                    value={draft.studentLoanPlan}
                    onChange={(e) => setDraft((p) => ({ ...p, studentLoanPlan: e.target.value }))}
                    style={inputStyle}
                  >
                    <option value="No">No</option>
                    <option value="Yes">Yes</option>
                  </select>
                </div>
              </div>

              <div>
                <label style={labelStyle}>Note (optional)</label>
                <input
                  type="text"
                  maxLength={500}
                  value={draft.note}
                  onChange={(e) => setDraft((p) => ({ ...p, note: e.target.value }))}
                  placeholder="e.g. Promoted to head of delivery from 15 Oct"
                  style={inputStyle}
                />
              </div>

              <div style={{ display: "flex", justifyContent: hasBudget ? "space-between" : "flex-end", alignItems: "center", flexWrap: "wrap", gap: "10px", marginTop: "4px" }}>
                {hasBudget && (
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={alsoSyncBudget}
                      onChange={(e) => setAlsoSyncBudget(e.target.checked)}
                    />
                    <span>Also update unlocked synced budget years</span>
                  </label>
                )}
                <button
                  type="submit"
                  disabled={saving}
                  style={{
                    padding: "7px 16px",
                    borderRadius: "6px",
                    border: "none",
                    background: "#0047AB",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    cursor: saving ? "wait" : "pointer",
                  }}
                >
                  {saving ? "Saving..." : editingTermId ? "Save term changes" : "Add term change"}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
