import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  buildJobDeliveryMonthsList,
  compileJobRecognitionSchedule,
} from "../../../utils/jobRecognitionScheduleEngine";
import { sanitizeSpreadsheetTerms } from "../../../utils/helpers";
import { formatMoney, parseMoney } from "../../../services/deepDiveHelper";

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function fmtMoney(val, symbol = "£", thousandsSeparator = ",") {
  return formatMoney(Number(val) || 0, 2, symbol, thousandsSeparator);
}

function parseMoneySafe(raw, thousandsSeparator = ",") {
  const n = parseMoney(raw, thousandsSeparator);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Unified per-job revenue & direct-cost phasing schedule editor with
 * automatic closed-month recognition locks. Shared across `/pulse` and `/pma`
 * inside `PortalJobEditModal.jsx`.
 */
export default function JobPhasingScheduleSection({
  clientId = "",
  clientName = "",
  jobUuid = "",
  startDate = "",
  endDate = "",
  revenue = 0,
  directCosts = 0,
  originalStartDate = "",
  originalEndDate = "",
  originalRevenue = 0,
  originalDirectCosts = 0,
  currencySymbol = "£",
  thousandsSeparator = ",",
  canUnlockClosedMonths = false,
  isReadOnly = false,
  isRevenueLocked = false,
  showDirectCosts = true,
  useContractorCosts = true,
  usePassthroughCosts = true,
  onScheduleLoaded = null,
  onScheduleSaved = null,
}) {
  const revLocked = Boolean(isReadOnly || isRevenueLocked);
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [schemaReady, setSchemaReady] = useState(true);
  const [reconciledThroughYm, setReconciledThroughYm] = useState("");
  const [signedOffMonths, setSignedOffMonths] = useState([]);
  const [spreadMethod, setSpreadMethod] = useState("EvenByMonth");
  const [recognitionMode, setRecognitionMode] = useState("straight_line");
  const [directCostPhasingMode, setDirectCostPhasingMode] = useState("follow_revenue");
  const [rows, setRows] = useState([]);
  const [activeTab, setActiveTab] = useState("revenue");
  const [unlockClosedMonths, setUnlockClosedMonths] = useState(false);
  const hydratedKeyRef = useRef("");
  const onScheduleLoadedRef = useRef(onScheduleLoaded);
  onScheduleLoadedRef.current = onScheduleLoaded;

  const hasId = Boolean((clientId || clientName) && jobUuid);
  const lookupKey = `${clientId}|${clientName}|${jobUuid}`;

  const draftRev = useMemo(() => ROUND2(parseMoneySafe(revenue, thousandsSeparator)), [revenue, thousandsSeparator]);
  const draftDc = useMemo(() => ROUND2(parseMoneySafe(directCosts, thousandsSeparator)), [directCosts, thousandsSeparator]);
  const origRev = useMemo(() => ROUND2(parseMoneySafe(originalRevenue, thousandsSeparator)), [originalRevenue, thousandsSeparator]);
  const origDc = useMemo(() => ROUND2(parseMoneySafe(originalDirectCosts, thousandsSeparator)), [originalDirectCosts, thousandsSeparator]);

  const hydrateSeqRef = useRef(0);
  const hydrate = useCallback(async () => {
    const reqSeq = ++hydrateSeqRef.current;
    if (!hasId) return;
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams();
      if (clientId) qs.set("clientId", clientId);
      if (clientName) qs.set("clientName", clientName);
      qs.set("jobId", jobUuid);
      const res = await fetch(`/api/portal/job-recognition-schedule?${qs.toString()}`);
      const json = await res.json().catch(() => ({}));
      if (hydrateSeqRef.current !== reqSeq) return;
      if (!res.ok || json?.success === false) {
        if (res.status !== 404) {
          setError(sanitizeSpreadsheetTerms(json?.error || "Could not load phasing schedule."));
        }
        return;
      }
      setSchemaReady(json?.schemaReady !== false);
      setReconciledThroughYm(String(json?.reconciledThroughYm || ""));
      setSignedOffMonths(Array.isArray(json?.signedOffMonths) ? json.signedOffMonths : []);
      setSpreadMethod(String(json?.spreadMethod || "EvenByMonth"));
      setRecognitionMode(String(json?.recognitionMode || "straight_line"));
      setDirectCostPhasingMode(String(json?.directCostPhasingMode || "follow_revenue"));
      const loadedRows = Array.isArray(json?.rows) ? json.rows : [];
      setRows(loadedRows);
      if (typeof onScheduleLoadedRef.current === "function") onScheduleLoadedRef.current(json);
      if (
        json?.compiled?.hasClosedPins ||
        json?.compiled?.hasCustomDirectCostSplit ||
        (json?.recognitionMode && json.recognitionMode !== "straight_line")
      ) {
        setExpanded(true);
      }
    } catch (err) {
      if (hydrateSeqRef.current !== reqSeq) return;
      setError(sanitizeSpreadsheetTerms(err?.message || "Could not load phasing schedule."));
    } finally {
      if (hydrateSeqRef.current === reqSeq) setLoading(false);
    }
  }, [hasId, clientId, clientName, jobUuid]);

  useEffect(() => {
    if (!hasId || hydratedKeyRef.current === lookupKey) return;
    hydratedKeyRef.current = lookupKey;
    hydrate();
  }, [hasId, lookupKey, hydrate]);

  const months = useMemo(() => buildJobDeliveryMonthsList(startDate, endDate), [startDate, endDate]);

  const compiled = useMemo(
    () =>
      compileJobRecognitionSchedule({
        months,
        scheduleRows: rows,
        totalRevenue: draftRev,
        totalDirectCosts: draftDc,
        recognitionMode,
        directCostPhasingMode,
        reconciledThroughYm,
        spreadMethod,
      }),
    [months, rows, draftRev, draftDc, recognitionMode, directCostPhasingMode, reconciledThroughYm, spreadMethod]
  );

  const closedOverlapMonths = useMemo(() => {
    if (!reconciledThroughYm) return [];
    return compiled.months.filter((m) => m.periodYm <= reconciledThroughYm);
  }, [compiled.months, reconciledThroughYm]);

  const closedOverlapSignedOff = useMemo(() => {
    if (!signedOffMonths.length || !closedOverlapMonths.length) return [];
    const set = new Set(signedOffMonths);
    return closedOverlapMonths.filter((m) => set.has(m.periodYm));
  }, [signedOffMonths, closedOverlapMonths]);

  const hasDraftChange = useMemo(() => {
    const startChanged = String(startDate || "") !== String(originalStartDate || "");
    const endChanged = String(endDate || "") !== String(originalEndDate || "");
    const revChanged = Math.abs(draftRev - origRev) > 0.01;
    const dcChanged = Math.abs(draftDc - origDc) > 0.01;
    return startChanged || endChanged || revChanged || dcChanged;
  }, [startDate, originalStartDate, endDate, originalEndDate, draftRev, origRev, draftDc, origDc]);

  const updateRow = (periodYm, patch) => {
    setError("");
    setNotice("");
    setRows((prev) => {
      const idx = prev.findIndex((r) => r.periodYm === periodYm);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { ...next[idx], ...patch };
        return next;
      }
      const fromCompiled = compiled.months.find((m) => m.periodYm === periodYm);
      return [
        ...prev,
        {
          periodYm,
          revenueMode: fromCompiled?.revenueMode || "auto",
          revenueAmount: fromCompiled?.revenueAmount ?? 0,
          milestonePct: fromCompiled?.milestonePct ?? 0,
          milestoneLabel: fromCompiled?.milestoneLabel || "",
          directCostMode: fromCompiled?.directCostMode || "follow_revenue",
          directCostAmount: fromCompiled?.directCostAmount ?? 0,
          ...patch,
        },
      ];
    });
  };

  const handleSave = async (mode = "save") => {
    if (isReadOnly || saving) return;
    if (mode === "save" && !compiled.isValid) {
      setError(compiled.validationError || "Schedule must balance before saving.");
      return;
    }
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const payloadRows =
        mode === "clear"
          ? []
          : compiled.months.map((m) => ({
              periodYm: m.periodYm,
              revenueMode: m.revenueMode,
              revenueAmount: ROUND2(m.revenueAmount),
              milestonePct: Number(m.milestonePct) || 0,
              milestoneLabel: m.milestoneLabel || "",
              directCostMode: m.directCostMode,
              directCostAmount: ROUND2(m.directCostAmount),
              notes: m.notes || "",
            }));

      const res = await fetch("/api/portal/job-recognition-schedule", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          jobId: jobUuid,
          recognitionMode: mode === "clear" ? "straight_line" : recognitionMode,
          directCostPhasingMode: mode === "clear" ? "follow_revenue" : directCostPhasingMode,
          rows: payloadRows,
          unlockClosedMonths: Boolean(unlockClosedMonths && canUnlockClosedMonths),
          mode,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) {
        setError(sanitizeSpreadsheetTerms(json?.error || "Failed to save phasing schedule."));
        return;
      }
      setRecognitionMode(String(json?.recognitionMode || "straight_line"));
      setDirectCostPhasingMode(String(json?.directCostPhasingMode || "follow_revenue"));
      setRows(Array.isArray(json?.rows) ? json.rows : []);
      setNotice(mode === "clear" ? "Phasing schedule reset to straight-line." : "Phasing schedule saved.");
      if (typeof onScheduleSaved === "function") {
        await onScheduleSaved(json);
      }
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Failed to save phasing schedule."));
    } finally {
      setSaving(false);
    }
  };

  if (!hasId) return null;

  const closedSumRev = ROUND2(closedOverlapMonths.reduce((s, m) => s + (Number(m.revenueAmount) || 0), 0));
  const openSumRev = ROUND2(draftRev - closedSumRev);
  const badgeText = compiled.hasClosedPins
    ? "Closed months locked"
    : compiled.hasCustomDirectCostSplit
      ? "Custom cost phasing"
      : recognitionMode === "milestone_pct"
        ? "Milestone %"
        : recognitionMode === "custom_schedule"
          ? "Custom schedule"
          : "Straight-line";

  const capturesCosts = Boolean(showDirectCosts || draftDc > 0.01);
  const costScopeLabel =
    !capturesCosts
      ? ""
      : useContractorCosts && usePassthroughCosts
        ? "direct cost"
        : useContractorCosts
          ? "contractor cost"
          : usePassthroughCosts
            ? "pass-through cost"
            : "direct cost";
  const sectionHeading = capturesCosts
    ? `Delivery & ${costScopeLabel} phasing`
    : "Delivery phasing";
  const costTabLabel =
    useContractorCosts && !usePassthroughCosts
      ? "Contractor cost phasing"
      : !useContractorCosts && usePassthroughCosts
        ? "Pass-through cost phasing"
        : "Direct-cost phasing";

  return (
    <div
      style={{
        marginTop: "0.55rem",
        border: "1px solid #cbd5e1",
        borderRadius: "8px",
        background: "#f8fafc",
        padding: "10px 12px",
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "8px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#0f172a" }}>
            {sectionHeading}
          </span>
          <span
            style={{
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: 600,
              padding: "2px 8px",
              borderRadius: "999px",
              background: compiled.hasClosedPins ? "#fef3c7" : compiled.hasCustomRevenueSplit || compiled.hasCustomDirectCostSplit ? "#dbeafe" : "#e2e8f0",
              color: compiled.hasClosedPins ? "#92400e" : compiled.hasCustomRevenueSplit || compiled.hasCustomDirectCostSplit ? "#1e40af" : "#334155",
            }}
          >
            {loading ? "Loading..." : badgeText}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          style={{
            padding: "4px 9px",
            borderRadius: "6px",
            border: "1px solid #cbd5e1",
            background: "#ffffff",
            color: "#334155",
            fontSize: "var(--pma-text-sm, 12px)",
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          {expanded ? "Hide phasing" : "Edit phasing"}
        </button>
      </div>

      {!schemaReady && (
        <div style={{ marginTop: "6px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#92400e" }}>
          Saving schedules in compatibility mode while database updates finish.
        </div>
      )}

      {closedOverlapMonths.length > 0 && hasDraftChange && !unlockClosedMonths && (
        <div
          style={{
            marginTop: "8px",
            padding: "7px 10px",
            borderRadius: "6px",
            background: "#fffbeb",
            border: "1px solid #fde68a",
            fontSize: "var(--pma-text-sm, 12px)",
            color: "#92400e",
          }}
        >
          Closed months up to {closedOverlapMonths[closedOverlapMonths.length - 1]?.mmmYyLabel} ({fmtMoney(closedSumRev, currencySymbol, thousandsSeparator)}) stay locked; remaining {fmtMoney(openSumRev, currencySymbol, thousandsSeparator)} spreads across open months.
        </div>
      )}

      {expanded && (
        <div style={{ marginTop: "10px" }}>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center", marginBottom: "8px" }}>
            <button
              type="button"
              onClick={() => setActiveTab("revenue")}
              style={{
                padding: "4px 10px",
                borderRadius: "6px",
                border: activeTab === "revenue" ? "1px solid #0047AB" : "1px solid #cbd5e1",
                background: activeTab === "revenue" ? "#eff6ff" : "#ffffff",
                color: activeTab === "revenue" ? "#0047AB" : "#334155",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Revenue phasing
            </button>
            {draftDc > 0.01 && (
              <button
                type="button"
                onClick={() => setActiveTab("direct_costs")}
                style={{
                  padding: "4px 10px",
                  borderRadius: "6px",
                  border: activeTab === "direct_costs" ? "1px solid #0047AB" : "1px solid #cbd5e1",
                  background: activeTab === "direct_costs" ? "#eff6ff" : "#ffffff",
                  color: activeTab === "direct_costs" ? "#0047AB" : "#334155",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {costTabLabel}
              </button>
            )}
          </div>

          {activeTab === "revenue" && (
            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginBottom: "8px" }}>
              {[
                ["straight_line", "Straight-line"],
                ["custom_schedule", `Custom ${currencySymbol || "£"} schedule`],
                ["milestone_pct", "Milestone %"],
              ].map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  disabled={revLocked || saving}
                  onClick={() => setRecognitionMode(val)}
                  style={{
                    padding: "4px 8px",
                    borderRadius: "6px",
                    border: recognitionMode === val ? "1px solid #0047AB" : "1px solid #cbd5e1",
                    background: recognitionMode === val ? "#0047AB" : "#ffffff",
                    color: recognitionMode === val ? "#ffffff" : "#334155",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 600,
                    cursor: revLocked || saving ? "not-allowed" : "pointer",
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          {activeTab === "direct_costs" && (
            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginBottom: "8px" }}>
              {[
                ["follow_revenue", "Follow revenue %"],
                ["auto_even", "Spread evenly"],
                ["custom_schedule", "Custom monthly costs"],
              ].map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  disabled={isReadOnly || saving}
                  onClick={() => setDirectCostPhasingMode(val)}
                  style={{
                    padding: "4px 8px",
                    borderRadius: "6px",
                    border: directCostPhasingMode === val ? "1px solid #0047AB" : "1px solid #cbd5e1",
                    background: directCostPhasingMode === val ? "#0047AB" : "#ffffff",
                    color: directCostPhasingMode === val ? "#ffffff" : "#334155",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 600,
                    cursor: isReadOnly || saving ? "not-allowed" : "pointer",
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          {canUnlockClosedMonths && closedOverlapMonths.length > 0 && !isReadOnly && (
            <div style={{ marginBottom: "8px" }}>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={unlockClosedMonths}
                  onChange={(e) => setUnlockClosedMonths(e.target.checked)}
                />
                Unlock closed months to restate
              </label>
              {unlockClosedMonths && closedOverlapSignedOff.length > 0 && (
                <div style={{ marginTop: "4px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#b91c1c" }}>
                  Warning: {closedOverlapSignedOff.map((m) => m.mmmYyLabel).join(", ")} already has a completed cross-check sign-off.
                </div>
              )}
            </div>
          )}

          {compiled.months.length === 0 ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
              Set valid start and end dates above to view monthly phasing.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: "6px", maxHeight: "260px", overflowY: "auto" }}>
              {compiled.months.map((m) => {
                const isLockedClosed = m.isClosedMonth && !unlockClosedMonths;
                const isRevTab = activeTab === "revenue";
                const isPaused = isRevTab ? m.revenueMode === "paused" : m.directCostMode === "paused";
                return (
                  <div
                    key={m.periodYm}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "68px minmax(92px, 115px) auto 1fr",
                      gap: "6px",
                      alignItems: "center",
                      background: isLockedClosed ? "#f1f5f9" : "#ffffff",
                      border: "1px solid #e2e8f0",
                      borderRadius: "6px",
                      padding: "5px 8px",
                    }}
                  >
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#0f172a" }}>{m.mmmYyLabel}</span>
                    {isRevTab && recognitionMode === "milestone_pct" ? (
                      <input
                        type="number"
                        step="0.01"
                        disabled={revLocked || isLockedClosed || isPaused || saving}
                        value={m.milestonePct}
                        onChange={(e) =>
                          updateRow(m.periodYm, {
                            revenueMode: "milestone_pct",
                            milestonePct: Number(e.target.value) || 0,
                          })
                        }
                        aria-label={`${m.mmmYyLabel} milestone percent`}
                        style={{
                          width: "100%",
                          fontSize: "var(--pma-text-sm, 12px)",
                          padding: "3px 6px",
                          borderRadius: "5px",
                          border: "1px solid #cbd5e1",
                        }}
                      />
                    ) : (
                      <input
                        type="number"
                        step="0.01"
                        disabled={
                          (isRevTab ? revLocked : isReadOnly) ||
                          isLockedClosed ||
                          isPaused ||
                          saving ||
                          (isRevTab && recognitionMode === "straight_line") ||
                          (!isRevTab && directCostPhasingMode !== "custom_schedule")
                        }
                        value={isRevTab ? m.revenueAmount : m.directCostAmount}
                        onChange={(e) => {
                          const num = e.target.value === "" ? 0 : Number(e.target.value);
                          if (isRevTab) {
                            updateRow(m.periodYm, {
                              revenueMode: "locked_amount",
                              revenueAmount: Number.isFinite(num) ? num : 0,
                            });
                          } else {
                            updateRow(m.periodYm, {
                              directCostMode: "locked_amount",
                              directCostAmount: Number.isFinite(num) ? num : 0,
                            });
                          }
                        }}
                        aria-label={`${m.mmmYyLabel} ${isRevTab ? "revenue" : "direct cost"}`}
                        style={{
                          width: "100%",
                          fontSize: "var(--pma-text-sm, 12px)",
                          padding: "3px 6px",
                          borderRadius: "5px",
                          border: "1px solid #cbd5e1",
                        }}
                      />
                    )}
                    <span
                      style={{
                        fontSize: "var(--pma-text-xs, 11px)",
                        fontWeight: 600,
                        padding: "2px 6px",
                        borderRadius: "999px",
                        background: m.revenueMode === "closed_pin" || isLockedClosed ? "#fef3c7" : isPaused ? "#fee2e2" : "#e2e8f0",
                        color: m.revenueMode === "closed_pin" || isLockedClosed ? "#92400e" : isPaused ? "#991b1b" : "#334155",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {m.revenueMode === "closed_pin" || isLockedClosed
                        ? "Locked (closed)"
                        : isPaused
                          ? "Paused"
                          : isRevTab
                            ? m.revenueMode === "locked_amount"
                              ? "Pinned"
                              : m.revenueMode === "milestone_pct"
                                ? `${fmtMoney(m.revenueAmount, currencySymbol, thousandsSeparator)}`
                                : "Auto"
                            : m.directCostMode === "locked_amount"
                              ? "Pinned"
                              : "Auto"}
                    </span>
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: "4px" }}>
                      {!(isRevTab ? revLocked : isReadOnly) && !isLockedClosed && (
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => {
                            if (isRevTab) {
                              if (recognitionMode === "straight_line") setRecognitionMode("custom_schedule");
                              updateRow(m.periodYm, {
                                revenueMode: isPaused ? "auto" : "paused",
                                revenueAmount: 0,
                              });
                            } else {
                              if (directCostPhasingMode !== "custom_schedule") setDirectCostPhasingMode("custom_schedule");
                              updateRow(m.periodYm, {
                                directCostMode: isPaused ? "auto_even" : "paused",
                                directCostAmount: 0,
                              });
                            }
                          }}
                          style={{
                            padding: "2px 6px",
                            borderRadius: "5px",
                            border: "1px solid #cbd5e1",
                            background: "#ffffff",
                            color: "#475569",
                            fontSize: "var(--pma-text-xs, 11px)",
                            cursor: "pointer",
                          }}
                        >
                          {isPaused ? "Resume" : "Pause"}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div
            style={{
              marginTop: "8px",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "8px",
            }}
          >
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: compiled.isValid ? "#166534" : "#b91c1c" }}>
              {compiled.isValid
                ? activeTab === "revenue"
                  ? `Allocated ${fmtMoney(compiled.totalAllocatedRevenue, currencySymbol, thousandsSeparator)} of ${fmtMoney(draftRev, currencySymbol, thousandsSeparator)}`
                  : `Allocated ${fmtMoney(compiled.totalAllocatedDirectCosts, currencySymbol, thousandsSeparator)} of ${fmtMoney(draftDc, currencySymbol, thousandsSeparator)}`
                : compiled.validationError}
            </div>
            {!(activeTab === "revenue" ? revLocked : isReadOnly) && (
              <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                {(compiled.hasCustomRevenueSplit || compiled.hasCustomDirectCostSplit) && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => handleSave("clear")}
                    style={{
                      padding: "4px 9px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#334155",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Reset to straight-line
                  </button>
                )}
                <button
                  type="button"
                  disabled={saving || !compiled.isValid}
                  onClick={() => handleSave("save")}
                  style={{
                    padding: "4px 11px",
                    borderRadius: "6px",
                    border: "none",
                    background: compiled.isValid ? "#0047AB" : "#94a3b8",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    cursor: saving || !compiled.isValid ? "not-allowed" : "pointer",
                  }}
                >
                  {saving ? "Saving..." : "Save phasing"}
                </button>
              </div>
            )}
          </div>

          {error && <div style={{ marginTop: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#b91c1c" }}>{error}</div>}
          {notice && <div style={{ marginTop: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#166534" }}>{notice}</div>}
        </div>
      )}
    </div>
  );
}
