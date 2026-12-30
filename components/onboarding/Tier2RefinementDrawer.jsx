import React, { useState, useEffect, useCallback, useRef } from "react";
import Link from "next/link";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { useModalEscape } from "../../hooks/useModalEscape";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";

export default function Tier2RefinementDrawer({
  isOpen,
  onClose,
  clientId = "",
  clientName = "",
  currencySymbol = "£",
  isReadOnly = false,
  onNavigateView = null,
  onUpdated = null,
}) {
  const mobileViewport = useMobileVisualViewport(isOpen);
  const bodyRef = useRef(null);
  const loadSeqRef = useRef(0);
  const [loading, setLoading] = useState(false);
  const [savingSection, setSavingSection] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [data, setData] = useState(null);

  // Editable drafts
  const [revMode, setRevMode] = useState("Revenue");
  const [dcMode, setDcMode] = useState("Contractors");
  const [selectedContractors, setSelectedContractors] = useState([]);
  const [employeesDraft, setEmployeesDraft] = useState([]);
  const [crmDrives, setCrmDrives] = useState("Pipeline");

  useModalEscape(Boolean(isOpen), onClose);

  const loadData = useCallback(async () => {
    if (!clientId && !clientName) return;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const qs = clientId
        ? `clientId=${encodeURIComponent(clientId)}`
        : `clientName=${encodeURIComponent(clientName)}`;
      const res = await fetch(`/api/onboarding/refine?${qs}`);
      const json = await res.json();
      if (seq !== loadSeqRef.current) return;
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "Could not load setup options.");
      }
      setData(json);
      setRevMode(json.revenueOrIncomeMode === "Income" ? "Income" : "Revenue");
      setDcMode(json.directCostsMode === "Pass-through" ? "Pass-through" : "Contractors");
      setSelectedContractors(Array.isArray(json.contractorCategories) ? json.contractorCategories : []);
      setEmployeesDraft(Array.isArray(json.employees) ? json.employees : []);
      setCrmDrives(json.crmDrives === "PipeAndConf" ? "PipeAndConf" : "Pipeline");
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err?.message || "Could not load setup options.");
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [clientId, clientName]);

  useEffect(() => {
    if (isOpen) {
      setNotice("");
      loadData();
    }
  }, [isOpen, loadData]);

  const saveSection = async (section, payload, successMsg) => {
    setSavingSection(section);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/onboarding/refine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId: data?.clientId || clientId,
          clientName: data?.clientName || clientName,
          section,
          payload,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "Could not save changes.");
      }
      if (section === "dismiss") {
        onUpdated?.({ dismissed: Boolean(payload.dismissed) });
        onClose?.();
        return;
      }
      setData((prev) => (prev ? { ...prev, tier2Checklist: json.tier2Checklist || prev.tier2Checklist } : prev));
      setNotice(successMsg || "Saved and forecast updated.");
      onUpdated?.({ section, tier2Checklist: json.tier2Checklist });
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Could not save changes."));
    } finally {
      setSavingSection("");
    }
  };

  if (!isOpen) return null;

  const checklist = data?.tier2Checklist || {};
  const doneCount = [
    checklist.topLineMode,
    checklist.categoriesAndContractors,
    checklist.teamAndDelivery,
    Boolean(checklist.retainersReviewed || checklist.retainersAndBudget),
    checklist.crmRefinement,
  ].filter(Boolean).length;

  const canViewSalaries = data?.canViewSalaries !== false;
  const coaList = Array.from(
    new Set([
      ...(Array.isArray(data?.chartOfAccounts)
        ? data.chartOfAccounts
            .map((item) => (typeof item === "string" ? item : String(item?.name || item?.Name || "").trim()))
            .filter(Boolean)
        : []),
      ...selectedContractors.map((c) => String(c || "").trim()).filter(Boolean),
    ])
  );

  const updateEmployeeField = (id, field, val) => {
    setEmployeesDraft((prev) => prev.map((e) => (e.id === id ? { ...e, [field]: val } : e)));
  };

  const renderBadge = (done) => (
    <span
      style={{
        fontSize: "11px",
        fontWeight: 700,
        padding: "2px 8px",
        borderRadius: "999px",
        background: done ? "#ecfdf5" : "#f1f5f9",
        color: done ? "#065f46" : "#475569",
        border: `1px solid ${done ? "#a7f3d0" : "#e2e8f0"}`,
        whiteSpace: "nowrap",
      }}
    >
      {done ? "Reviewed" : "Default"}
    </span>
  );

  return (
    <div
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(15, 23, 42, 0.5)",
        display: "flex",
        justifyContent: "flex-end",
        zIndex: 1050,
        padding: getSafeAreaOverlayPadding(mobileViewport, 0, 0),
        boxSizing: "border-box",
      }}
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Refine forecast setup"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "100%",
          maxWidth: "520px",
          height: "100%",
          maxHeight: "100%",
          background: "#f8fafc",
          boxShadow: "-8px 0 32px rgba(15, 23, 42, 0.2)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        {/* Header */}
        <div
          style={{
            background: "#ffffff",
            borderBottom: "1px solid #e2e8f0",
            padding: "16px 20px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
          }}
        >
          <div>
            <h2 style={{ margin: 0, fontSize: "17px", fontWeight: 700, color: "#0f172a" }}>
              Refine forecast setup
            </h2>
            <div style={{ fontSize: "12px", color: "#64748b", marginTop: "2px" }}>
              {doneCount} of 5 areas reviewed · changes recalculate your Pulse forecast live.
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close setup drawer"
            style={{
              background: "#f1f5f9",
              border: "none",
              borderRadius: "7px",
              width: "30px",
              height: "30px",
              cursor: "pointer",
              color: "#334155",
              fontSize: "16px",
              fontWeight: 600,
            }}
          >
            ×
          </button>
        </div>

        {/* Body */}
        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{ flex: 1, minHeight: 0, overflowY: "auto", overflowX: "hidden", padding: "16px 20px", display: "flex", flexDirection: "column", gap: "14px" }}
        >
          {error && (
            <div role="alert" style={{ padding: "10px 12px", borderRadius: "8px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", fontSize: "12.5px" }}>
              {error}
            </div>
          )}
          {notice && (
            <div style={{ padding: "10px 12px", borderRadius: "8px", background: "#ecfdf5", border: "1px solid #a7f3d0", color: "#065f46", fontSize: "12.5px" }}>
              {notice}
            </div>
          )}

          {loading ? (
            <div style={{ padding: "24px", textAlign: "center", fontSize: "13px", color: "#64748b" }}>
              Loading setup preferences...
            </div>
          ) : (
            <>
              {/* 1. Top-line measurement */}
              <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "14px 16px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "8px" }}>
                  <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#0f172a" }}>1. Top-line measurement</div>
                  {renderBadge(checklist.topLineMode)}
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "10px" }}>
                  <label style={{ display: "flex", gap: "8px", alignItems: "flex-start", fontSize: "12.5px", cursor: "pointer" }}>
                    <input
                      type="radio"
                      name="tier2-rev-mode"
                      checked={revMode === "Revenue"}
                      onChange={() => {
                        setRevMode("Revenue");
                        setDcMode("Contractors");
                      }}
                      style={{ marginTop: "2px" }}
                    />
                    <span>
                      <strong>Gross revenue (default)</strong> — track full sales revenue with contractor costs separately.
                    </span>
                  </label>
                  <label style={{ display: "flex", gap: "8px", alignItems: "flex-start", fontSize: "12.5px", cursor: isReadOnly ? "not-allowed" : "pointer" }}>
                    <input
                      type="radio"
                      name="tier2-rev-mode"
                      disabled={isReadOnly}
                      checked={revMode === "Income"}
                      onChange={() => {
                        setRevMode("Income");
                        setDcMode("Pass-through");
                      }}
                      style={{ marginTop: "2px" }}
                    />
                    <span>
                      <strong>Fee income after pass-through costs</strong> — net out media spend, print, or recharged costs.
                    </span>
                  </label>
                </div>
                <button
                  type="button"
                  disabled={isReadOnly || Boolean(savingSection)}
                  onClick={() => {
                    if (isReadOnly) return;
                    saveSection(
                      "top_line_mode",
                      { revenueOrIncomeMode: revMode, directCostsMode: dcMode },
                      "Top-line measurement saved."
                    );
                  }}
                  style={{ padding: "7px 14px", borderRadius: "7px", border: "none", background: isReadOnly ? "#94a3b8" : "#0047AB", color: "#fff", fontSize: "12.5px", fontWeight: 600, cursor: isReadOnly ? "not-allowed" : "pointer" }}
                >
                  {savingSection === "top_line_mode" ? "Saving..." : "Save measurement"}
                </button>
              </div>

              {/* 2. Contractor accounts */}
              <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "14px 16px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "6px" }}>
                  <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#0f172a" }}>2. Contractor accounts</div>
                  {renderBadge(checklist.categoriesAndContractors)}
                </div>
                <p style={{ margin: "0 0 10px 0", fontSize: "12px", color: "#64748b" }}>
                  Select up to 19 accounts that represent freelance or subcontractor delivery costs.
                </p>
                {coaList.length > 0 ? (
                  <div style={{ maxHeight: "160px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "5px", marginBottom: "10px", padding: "6px", border: "1px solid #f1f5f9", borderRadius: "7px" }}>
                    {coaList.map((acct) => {
                      const checked = selectedContractors.includes(acct);
                      return (
                        <label key={acct} style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12.5px", cursor: "pointer" }}>
                          <input
                            type="checkbox"
                            disabled={isReadOnly}
                            checked={checked}
                            onChange={() =>
                              setSelectedContractors((prev) =>
                                prev.includes(acct)
                                  ? prev.filter((v) => v !== acct)
                                  : prev.length < 19
                                    ? [...prev, acct]
                                    : prev
                              )
                            }
                          />
                          <span>{acct}</span>
                        </label>
                      );
                    })}
                  </div>
                ) : (
                  <div style={{ fontSize: "12px", color: "#64748b", marginBottom: "10px" }}>
                    Current contractor categories: {selectedContractors.length > 0 ? selectedContractors.join(", ") : "None detected yet."}
                  </div>
                )}
                <button
                  type="button"
                  disabled={isReadOnly || Boolean(savingSection)}
                  onClick={() => {
                    if (isReadOnly) return;
                    saveSection(
                      "categories_and_contractors",
                      { contractorCategories: selectedContractors },
                      "Contractor accounts saved."
                    );
                  }}
                  style={{ padding: "7px 14px", borderRadius: "7px", border: "none", background: isReadOnly ? "#94a3b8" : "#0047AB", color: "#fff", fontSize: "12.5px", fontWeight: 600, cursor: isReadOnly ? "not-allowed" : "pointer" }}
                >
                  {savingSection === "categories_and_contractors" ? "Saving..." : "Save contractor accounts"}
                </button>
              </div>

              {/* 3. Team salaries & delivery % */}
              <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "14px 16px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "6px" }}>
                  <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#0f172a" }}>3. Team salaries &amp; delivery share</div>
                  {renderBadge(checklist.teamAndDelivery)}
                </div>
                <p style={{ margin: "0 0 10px 0", fontSize: "12px", color: "#64748b" }}>
                  Non-director staff default to 100% client delivery. Directors remain outside cost of sales (0% delivery) unless adjusted.
                </p>
                {employeesDraft.length === 0 ? (
                  <div style={{ fontSize: "12px", color: "#64748b", marginBottom: "10px" }}>
                    No team members imported yet. You can add them anytime under Salaries.
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "10px" }}>
                    <div
                      style={{
                        display: "grid",
                        gridTemplateColumns: canViewSalaries ? "1fr 96px 76px" : "1fr 76px",
                        gap: "8px",
                        fontSize: "11px",
                        fontWeight: 700,
                        color: "#64748b",
                      }}
                    >
                      <span>Team member</span>
                      {canViewSalaries && <span>Salary ({currencySymbol})</span>}
                      <span>Delivery (%)</span>
                    </div>
                    {employeesDraft.map((emp) => (
                      <div
                        key={emp.id}
                        style={{
                          display: "grid",
                          gridTemplateColumns: canViewSalaries ? "1fr 96px 76px" : "1fr 76px",
                          gap: "8px",
                          alignItems: "center",
                          fontSize: "12.5px",
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 600, color: "#0f172a", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {emp.name}
                          </div>
                          {emp.isDirector && (
                            <span style={{ fontSize: "10.5px", color: "#64748b" }}>Director (non-CoS)</span>
                          )}
                        </div>
                        {canViewSalaries && (
                          <input
                            type="number"
                            min="0"
                            step="100"
                            aria-label={`${emp.name} annual salary`}
                            value={emp.fteSalary ?? ""}
                            onChange={(e) => updateEmployeeField(emp.id, "fteSalary", e.target.value)}
                            style={{ width: "100%", minWidth: 0, boxSizing: "border-box", padding: "5px 7px", fontSize: "12.5px", border: "1px solid #cbd5e1", borderRadius: "6px" }}
                          />
                        )}
                        <input
                          type="number"
                          min="0"
                          max="100"
                          aria-label={`${emp.name} delivery percentage`}
                          value={emp.deliveryPct ?? ""}
                          onChange={(e) => updateEmployeeField(emp.id, "deliveryPct", e.target.value)}
                          style={{ width: "100%", minWidth: 0, boxSizing: "border-box", padding: "5px 7px", fontSize: "12.5px", border: "1px solid #cbd5e1", borderRadius: "6px" }}
                        />
                      </div>
                    ))}
                  </div>
                )}
                <button
                  type="button"
                  disabled={isReadOnly || Boolean(savingSection)}
                  onClick={() => {
                    if (isReadOnly) return;
                    saveSection(
                      "team_and_delivery",
                      {
                        employees: employeesDraft.map((e) => ({
                          id: e.id,
                          ...(canViewSalaries ? { fteSalary: Math.max(0, Number(e.fteSalary) || 0) } : {}),
                          deliveryPct: Math.min(100, Math.max(0, Number(e.deliveryPct) || 0)),
                        })),
                      },
                      canViewSalaries
                        ? "Team salaries and delivery percentages saved."
                        : "Team delivery percentages saved."
                    );
                  }}
                  style={{ padding: "7px 14px", borderRadius: "7px", border: "none", background: isReadOnly ? "#94a3b8" : "#0047AB", color: "#fff", fontSize: "12.5px", fontWeight: 600, cursor: isReadOnly ? "not-allowed" : "pointer" }}
                >
                  {savingSection === "team_and_delivery" ? "Saving..." : "Save team setup"}
                </button>
              </div>

              {/* 4. Retainers */}
              <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "14px 16px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "6px" }}>
                  <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#0f172a" }}>4. Recurring retainers</div>
                  {renderBadge(Boolean(checklist.retainersReviewed || checklist.retainersAndBudget))}
                </div>
                <p style={{ margin: "0 0 10px 0", fontSize: "12px", color: "#64748b" }}>
                  {Array.isArray(data?.retainers) ? `${data.retainers.length} recurring retainer series detected.` : "Review your detected recurring retainers in Jobs."}
                </p>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                  {onNavigateView && (
                    <button
                      type="button"
                      onClick={() => {
                        onNavigateView("jobs");
                        onClose?.();
                      }}
                      style={{ padding: "7px 12px", borderRadius: "7px", border: "1px solid #cbd5e1", background: "#fff", fontSize: "12px", fontWeight: 600, cursor: "pointer" }}
                    >
                      Review jobs &amp; retainers
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={isReadOnly || Boolean(savingSection)}
                    onClick={() => { if (!isReadOnly) saveSection("retainers_reviewed", {}, "Retainers marked reviewed."); }}
                    style={{ padding: "7px 12px", borderRadius: "7px", border: "none", background: isReadOnly ? "#94a3b8" : "#0047AB", color: "#fff", fontSize: "12px", fontWeight: 600, cursor: isReadOnly ? "not-allowed" : "pointer" }}
                  >
                    Mark reviewed
                  </button>
                </div>
              </div>

              {/* 5. CRM sync rules */}
              <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "14px 16px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "8px" }}>
                  <div style={{ fontSize: "13.5px", fontWeight: 700, color: "#0f172a" }}>5. CRM sync scope</div>
                  {renderBadge(checklist.crmRefinement)}
                </div>
                {data?.crmTool && data.crmTool !== "None" ? (
                  <>
                    <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "10px" }}>
                      <label style={{ display: "flex", gap: "8px", alignItems: "center", fontSize: "12.5px", cursor: "pointer" }}>
                        <input
                          type="radio"
                          name="tier2-crm-scope"
                          checked={crmDrives === "Pipeline"}
                          onChange={() => setCrmDrives("Pipeline")}
                        />
                        <span>Pipeline opportunities only (default)</span>
                      </label>
                      <label style={{ display: "flex", gap: "8px", alignItems: "center", fontSize: "12.5px", cursor: "pointer" }}>
                        <input
                          type="radio"
                          name="tier2-crm-scope"
                          checked={crmDrives === "PipeAndConf"}
                          onChange={() => setCrmDrives("PipeAndConf")}
                        />
                        <span>Both pipeline and confirmed jobs</span>
                      </label>
                    </div>
                    <button
                      type="button"
                      disabled={isReadOnly || Boolean(savingSection)}
                      onClick={() => { if (!isReadOnly) saveSection("crm_refinement", { crmDrives }, "CRM sync scope saved."); }}
                      style={{ padding: "7px 14px", borderRadius: "7px", border: "none", background: isReadOnly ? "#94a3b8" : "#0047AB", color: "#fff", fontSize: "12.5px", fontWeight: 600, cursor: isReadOnly ? "not-allowed" : "pointer" }}
                    >
                      {savingSection === "crm_refinement" ? "Saving..." : "Save CRM rule"}
                    </button>
                  </>
                ) : (
                  <div style={{ fontSize: "12.5px", color: "#64748b", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                    <span>No CRM connected yet.</span>
                    <Link
                      href={`/pulse/onboarding?client=${encodeURIComponent(data?.clientName || clientName)}&step=crm`}
                      style={{ color: "#0047AB", fontWeight: 600, textDecoration: "none" }}
                    >
                      Connect CRM
                    </Link>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            background: "#ffffff",
            borderTop: "1px solid #e2e8f0",
            padding: "12px 20px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
          }}
        >
          <button
            type="button"
            disabled={isReadOnly || Boolean(savingSection)}
            onClick={() => { if (!isReadOnly) saveSection("dismiss", { dismissed: true }); }}
            style={{ background: "transparent", border: "none", color: "#64748b", fontSize: "12px", fontWeight: 600, cursor: isReadOnly ? "not-allowed" : "pointer", padding: 0, opacity: isReadOnly ? 0.5 : 1 }}
          >
            Hide checklist from header
          </button>
          <button
            type="button"
            onClick={onClose}
            style={{ padding: "8px 16px", borderRadius: "7px", border: "1px solid #cbd5e1", background: "#ffffff", fontSize: "12.5px", fontWeight: 600, cursor: "pointer" }}
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
