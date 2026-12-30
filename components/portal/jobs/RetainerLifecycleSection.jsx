import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { sanitizeSpreadsheetTerms } from "../../../utils/helpers";
import { formatYmShortLabel } from "../../../utils/retainerLifecycleEngine";
import {
  DEFAULT_STRETCH_LEAD_SOURCE,
  getLondonTodayYm,
  getLondonTodayYmd,
  parseBookingDateYm,
  resolveDefaultStretchLeadSource,
} from "../../../utils/bookingAdjustmentsEngine";

function fmtMoney(val, symbol = "£", thousandsSep = ",") {
  const n = Number(val) || 0;
  const locale = thousandsSep === "." ? "de-DE" : "en-GB";
  const abs = Math.abs(n).toLocaleString(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${n < 0 ? "-" : ""}${symbol}${abs}`;
}

function cadenceLabel(interval) {
  const n = Number(interval) || 1;
  if (n === 2) return "Bi-monthly";
  if (n === 3) return "Quarterly";
  if (n === 6) return "Semi-annual";
  if (n === 12) return "Annual";
  return "Monthly";
}

function timingLabel(timing) {
  const t = String(timing || "upfront").toLowerCase();
  if (t === "in_month") return "In month";
  if (t === "arrears") return "In arrears";
  return "Upfront";
}

/**
 * Unified retainer contract timeline editor (effective-dated rate tiers,
 * pause ranges, decoupled billing cadences, monthly overrides, and
 * one-click pipeline promotion). Shared across `/pulse` and `/pma` inside
 * `PortalJobEditModal.jsx`.
 */
export default function RetainerLifecycleSection({
  clientId = "",
  clientName = "",
  jobUuid = "",
  retainerSeriesId = "",
  isPipeline = false,
  currencySymbol = "£",
  thousandsSeparator = ",",
  canUnlockClosedMonths = false,
  canManageBookings = false,
  leadSourceOptions = [],
  dateConfirmed = "",
  excludeFromBookings = false,
  isReadOnly = false,
  onLifecycleMutated = null,
  onPromoted = null,
}) {
  const [expanded, setExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState("tiers");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [schemaReady, setSchemaReady] = useState(true);
  const [isLegacyVar, setIsLegacyVar] = useState(false);
  const [reconciledThroughYm, setReconciledThroughYm] = useState("");
  const [signedOffMonths, setSignedOffMonths] = useState([]);
  const [unlockClosedMonths, setUnlockClosedMonths] = useState(false);
  const [compiled, setCompiled] = useState(null);

  // Add rate tier form state
  const [tierFromYm, setTierFromYm] = useState("");
  const [tierRevenue, setTierRevenue] = useState("");
  const [tierDirectCosts, setTierDirectCosts] = useState("0");
  const [tierInterval, setTierInterval] = useState("1");
  const [tierTiming, setTierTiming] = useState("upfront");
  const [tierSendDay, setTierSendDay] = useState("28");
  const [tierReason, setTierReason] = useState("");

  // Pause range form state
  const [pauseStartYm, setPauseStartYm] = useState("");
  const [pauseEndYm, setPauseEndYm] = useState("");
  const [pauseReason, setPauseReason] = useState("");

  // Inline period override state
  const [editingYm, setEditingYm] = useState("");
  const [editRev, setEditRev] = useState("");
  const [editDc, setEditDc] = useState("");
  const [bookingOptions, setBookingOptions] = useState({});

  const hydratedKeyRef = useRef("");
  const hasId = Boolean((clientId || clientName) && (jobUuid || retainerSeriesId));
  const lookupKey = `${clientId}|${clientName}|${jobUuid}|${retainerSeriesId}`;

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
      if (jobUuid) qs.set("jobId", jobUuid);
      if (retainerSeriesId) qs.set("retainerSeriesId", retainerSeriesId);
      const res = await fetch(`/api/portal/retainer-lifecycle?${qs.toString()}`);
      const json = await res.json().catch(() => ({}));
      if (hydrateSeqRef.current !== reqSeq) return;
      if (!res.ok || json?.success === false) {
        if (res.status !== 404) {
          setError(sanitizeSpreadsheetTerms(json?.error || "Could not load retainer timeline."));
        }
        return;
      }
      setSchemaReady(json?.schemaReady !== false);
      setIsLegacyVar(Boolean(json?.isLegacyVariableRetainer));
      setReconciledThroughYm(String(json?.reconciledThroughYm || ""));
      setSignedOffMonths(Array.isArray(json?.signedOffMonths) ? json.signedOffMonths : []);
      setCompiled(json?.compiled || null);

      const nextTiers = json?.compiled?.tiers || [];
      if (
        nextTiers.length > 1 ||
        json?.compiled?.hasPausedPeriods ||
        json?.compiled?.hasDecoupledBilling
      ) {
        setExpanded(true);
      }
    } catch (err) {
      if (hydrateSeqRef.current !== reqSeq) return;
      setError(sanitizeSpreadsheetTerms(err?.message || "Could not load retainer timeline."));
    } finally {
      if (hydrateSeqRef.current === reqSeq) setLoading(false);
    }
  }, [hasId, clientId, clientName, jobUuid, retainerSeriesId]);

  useEffect(() => {
    if (!hasId || hydratedKeyRef.current === lookupKey) return;
    hydratedKeyRef.current = lookupKey;
    hydrate();
  }, [hasId, lookupKey, hydrate]);

  const tiers = useMemo(() => (Array.isArray(compiled?.tiers) ? compiled.tiers : []), [compiled]);
  const periods = useMemo(() => (Array.isArray(compiled?.periods) ? compiled.periods : []), [compiled]);
  const pausedPeriods = useMemo(() => periods.filter((p) => p.periodStatus === "paused"), [periods]);

  const runAction = async (payload) => {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/portal/retainer-lifecycle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          jobId: jobUuid,
          retainerSeriesId,
          unlockClosedMonths,
          ...(canManageBookings && !isPipeline && Object.keys(bookingOptions).length > 0 ? { bookingOptions } : {}),
          ...payload,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.success === false) {
        setError(sanitizeSpreadsheetTerms(json?.error || "Could not save retainer change."));
        return false;
      }
      if (json?.compiled) setCompiled(json.compiled);
      if (json?.isLegacyVariableRetainer !== undefined) {
        setIsLegacyVar(Boolean(json.isLegacyVariableRetainer));
      }
      setNotice(sanitizeSpreadsheetTerms(String(json?.message || "Saved.")));
      if (canManageBookings && !isPipeline) setBookingOptions({});
      if (payload?.action === "promote_pipeline_retainer" && typeof onPromoted === "function") {
        await onPromoted(json);
      } else if (typeof onLifecycleMutated === "function") {
        await onLifecycleMutated(json);
      }
      return true;
    } catch (err) {
      setError(sanitizeSpreadsheetTerms(err?.message || "Could not save retainer change."));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSaveTier = async () => {
    if (!tierFromYm) {
      setError("Please select an effective month.");
      return;
    }
    const ok = await runAction({
      action: "save_tier",
      effectiveFromYm: tierFromYm,
      monthlyRevenue: Number(tierRevenue) || 0,
      monthlyDirectCosts: Number(tierDirectCosts) || 0,
      billingIntervalMonths: Number(tierInterval) || 1,
      billingTiming: tierTiming,
      invoiceSendDay: Number(tierSendDay) || 28,
      changeReason: tierReason,
    });
    if (ok) {
      setTierFromYm("");
      setTierRevenue("");
      setTierDirectCosts("0");
      setTierReason("");
    }
  };

  const handlePauseRange = async () => {
    if (!pauseStartYm) {
      setError("Please select a start month to pause.");
      return;
    }
    const ok = await runAction({
      action: "set_pause_range",
      startYm: pauseStartYm,
      endYm: pauseEndYm || pauseStartYm,
      paused: true,
      reason: pauseReason,
    });
    if (ok) {
      setPauseStartYm("");
      setPauseEndYm("");
      setPauseReason("");
    }
  };

  const handleSaveOverride = async (periodYm) => {
    const ok = await runAction({
      action: "set_period_override",
      periodYm,
      monthlyRevenue: editRev === "" ? null : Number(editRev),
      monthlyDirectCosts: editDc === "" ? null : Number(editDc),
      resetToTier: false,
    });
    if (ok) {
      setEditingYm("");
      setEditRev("");
      setEditDc("");
    }
  };

  const hasSignedOffOverlap = useMemo(() => {
    if (!signedOffMonths.length || !periods.length) return false;
    const pSet = new Set(periods.map((p) => p.periodYm));
    return signedOffMonths.some((ym) => pSet.has(ym));
  }, [signedOffMonths, periods]);

  if (!hasId) return null;

  const badgeParts = [];
  if (tiers.length > 1) badgeParts.push(`${tiers.length} rate tiers`);
  if (pausedPeriods.length > 0) badgeParts.push(`${pausedPeriods.length} paused`);
  if (compiled?.hasDecoupledBilling) badgeParts.push("Multi-month billing");
  const summaryText = badgeParts.length > 0 ? badgeParts.join(" · ") : "Single tier · monthly billing";

  const tabBtnStyle = (active) => ({
    padding: "5px 10px",
    borderRadius: "6px",
    border: active ? "1px solid #0047AB" : "1px solid #cbd5e1",
    background: active ? "#eff6ff" : "#ffffff",
    color: active ? "#0047AB" : "#475569",
    fontSize: "var(--pma-text-sm, 12px)",
    fontWeight: 600,
    cursor: "pointer",
  });

  const inputStyle = {
    padding: "4px 6px",
    borderRadius: "5px",
    border: "1px solid #cbd5e1",
    fontSize: "var(--pma-text-sm, 12px)",
    color: "#0f172a",
    background: "#ffffff",
  };

  return (
    <div
      style={{
        marginTop: "0.5rem",
        marginBottom: "0.5rem",
        border: "1px solid #cbd5e1",
        borderRadius: "8px",
        background: "#f8fafc",
        overflow: "hidden",
      }}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        style={{
          width: "100%",
          padding: "8px 12px",
          background: expanded ? "#eff6ff" : "#f8fafc",
          border: "none",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "8px",
          cursor: "pointer",
          textAlign: "left",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0047AB" }}>
            Retainer contract timeline
          </span>
          <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>{summaryText}</span>
        </div>
        <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#0047AB" }}>
          {expanded ? "Hide" : "Manage"}
        </span>
      </button>

      {expanded && (
        <div style={{ padding: "10px 12px", borderTop: "1px solid #e2e8f0", background: "#ffffff" }}>
          {canManageBookings &&
            !isPipeline &&
            !excludeFromBookings &&
            parseBookingDateYm(dateConfirmed) &&
            parseBookingDateYm(dateConfirmed) !== getLondonTodayYm() && (
              <div
                style={{
                  marginBottom: "10px",
                  padding: "7px 10px",
                  borderRadius: "6px",
                  border: "1px solid #bfdbfe",
                  background: "#eff6ff",
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  color: "#1e293b",
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: "8px 12px",
                }}
              >
                <span style={{ fontWeight: 700, color: "#1e40af" }}>Bookings update:</span>
                {!bookingOptions.treatAsCorrection && !bookingOptions.ignoreAdjustment && (
                  <>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                      <span>Date</span>
                      <input
                        type="date"
                        value={bookingOptions.effectiveDate || getLondonTodayYmd()}
                        onChange={(e) => setBookingOptions((prev) => ({ ...prev, effectiveDate: e.target.value }))}
                        style={{ ...inputStyle, fontSize: "var(--pma-text-sm, 11px)", padding: "2px 6px" }}
                      />
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                      <span>Lead source (additions)</span>
                      <select
                        value={
                          bookingOptions.leadSource ||
                          resolveDefaultStretchLeadSource(leadSourceOptions) ||
                          DEFAULT_STRETCH_LEAD_SOURCE
                        }
                        onChange={(e) => setBookingOptions((prev) => ({ ...prev, leadSource: e.target.value }))}
                        style={{ ...inputStyle, fontSize: "var(--pma-text-sm, 11px)", padding: "2px 6px", maxWidth: "200px" }}
                      >
                        {Array.from(
                          new Set(
                            [
                              resolveDefaultStretchLeadSource(leadSourceOptions) || DEFAULT_STRETCH_LEAD_SOURCE,
                              ...(leadSourceOptions || []),
                            ].filter(Boolean)
                          )
                        ).map((src) => (
                          <option key={src} value={src}>
                            {src}
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                )}
                <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={Boolean(bookingOptions.treatAsCorrection)}
                    onChange={(e) =>
                      setBookingOptions((prev) => ({
                        ...prev,
                        treatAsCorrection: e.target.checked,
                        ignoreAdjustment: e.target.checked ? false : prev.ignoreAdjustment,
                      }))
                    }
                  />
                  <span>This is a correction</span>
                </label>
                <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={Boolean(bookingOptions.ignoreAdjustment)}
                    onChange={(e) =>
                      setBookingOptions((prev) => ({
                        ...prev,
                        ignoreAdjustment: e.target.checked,
                        treatAsCorrection: e.target.checked ? false : prev.treatAsCorrection,
                      }))
                    }
                  />
                  <span>Ignore this change</span>
                </label>
              </div>
            )}
          {!schemaReady && (
            <div style={{ marginBottom: "8px", padding: "6px 8px", borderRadius: "6px", background: "#fefce8", border: "1px solid #fde047", fontSize: "var(--pma-text-xs, 11.5px)", color: "#854d0e" }}>
              Compatibility mode is active until the latest database update is applied.
            </div>
          )}

          {isLegacyVar && (
            <div style={{ marginBottom: "8px", padding: "8px 10px", borderRadius: "6px", background: "#f0f9ff", border: "1px solid #bae6fd", fontSize: "var(--pma-text-xs, 11.5px)", color: "#0369a1", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
              <span>This legacy variable retainer is shown in read-only timeline mode until consolidated into a single retainer schedule.</span>
              {!isReadOnly && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => runAction({ action: "consolidate_legacy_variable_retainer" })}
                  style={{
                    padding: "4px 10px",
                    borderRadius: "6px",
                    border: "1px solid #0284c7",
                    background: "#0284c7",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 600,
                    cursor: saving ? "wait" : "pointer",
                    whiteSpace: "nowrap",
                  }}
                >
                  Upgrade to unified schedule
                </button>
              )}
            </div>
          )}

          {reconciledThroughYm && (
            <div style={{ marginBottom: "8px", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
              <span>Closed months locked through {formatYmShortLabel(reconciledThroughYm)}.</span>
              {canUnlockClosedMonths && !isReadOnly && (
                <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer", fontWeight: 600, color: "#b45309" }}>
                  <input
                    type="checkbox"
                    checked={unlockClosedMonths}
                    onChange={(e) => setUnlockClosedMonths(e.target.checked)}
                  />
                  <span>Unlock closed months to restate</span>
                </label>
              )}
            </div>
          )}

          {unlockClosedMonths && hasSignedOffOverlap && (
            <div style={{ marginBottom: "8px", padding: "6px 8px", borderRadius: "6px", background: "#fffbeb", border: "1px solid #f59e0b", fontSize: "var(--pma-text-xs, 11.5px)", color: "#92400e" }}>
              One or more affected months have a completed cross-check sign-off. Restating may trigger a drift warning.
            </div>
          )}

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap", marginBottom: "10px" }}>
            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
              <button type="button" onClick={() => setActiveTab("tiers")} style={tabBtnStyle(activeTab === "tiers")}>
                Rate history &amp; renewals
              </button>
              <button type="button" onClick={() => setActiveTab("pauses")} style={tabBtnStyle(activeTab === "pauses")}>
                Pause periods
              </button>
              <button type="button" onClick={() => setActiveTab("schedule")} style={tabBtnStyle(activeTab === "schedule")}>
                Monthly schedule
              </button>
            </div>
            {isPipeline && !isReadOnly && !isLegacyVar && (
              <button
                type="button"
                disabled={saving}
                onClick={() => runAction({ action: "promote_pipeline_retainer" })}
                style={{
                  padding: "5px 10px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#16a34a",
                  color: "#ffffff",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: saving ? "wait" : "pointer",
                }}
              >
                Promote retainer to confirmed
              </button>
            )}
          </div>

          {error && (
            <div style={{ marginBottom: "8px", fontSize: "var(--pma-text-sm, 12px)", color: "#dc2626", fontWeight: 600 }}>{error}</div>
          )}
          {notice && (
            <div style={{ marginBottom: "8px", fontSize: "var(--pma-text-sm, 12px)", color: "#15803d", fontWeight: 600 }}>{notice}</div>
          )}

          {loading ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", padding: "6px 0" }}>Loading retainer timeline...</div>
          ) : activeTab === "tiers" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
              <div style={{ overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                  <thead>
                    <tr style={{ borderBottom: "1px solid #e2e8f0", textAlign: "left", color: "#475569" }}>
                      <th style={{ padding: "5px 6px" }}>Effective</th>
                      <th style={{ padding: "5px 6px" }}>Monthly fee</th>
                      <th style={{ padding: "5px 6px" }}>Direct costs</th>
                      <th style={{ padding: "5px 6px" }}>Billing cadence</th>
                      <th style={{ padding: "5px 6px" }}>Send day</th>
                      <th style={{ padding: "5px 6px" }}>Reason</th>
                      <th style={{ padding: "5px 6px", textAlign: "right" }}>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tiers.map((t) => (
                      <tr key={t.id || t.effectiveFromYm} style={{ borderBottom: "1px solid #f1f5f9" }}>
                        <td style={{ padding: "5px 6px", whiteSpace: "nowrap" }}>
                          {formatYmShortLabel(t.effectiveFromYm)}
                          {t.effectiveToYm ? ` – ${formatYmShortLabel(t.effectiveToYm)}` : " onwards"}
                        </td>
                        <td style={{ padding: "5px 6px", fontWeight: 600 }}>{fmtMoney(t.monthlyRevenue, currencySymbol, thousandsSeparator)}</td>
                        <td style={{ padding: "5px 6px" }}>{fmtMoney(t.monthlyDirectCosts, currencySymbol, thousandsSeparator)}</td>
                        <td style={{ padding: "5px 6px" }}>
                          {cadenceLabel(t.billingIntervalMonths)} ({timingLabel(t.billingTiming)})
                        </td>
                        <td style={{ padding: "5px 6px" }}>Day {t.invoiceSendDay}</td>
                        <td style={{ padding: "5px 6px", color: "#475569" }}>{t.changeReason || "—"}</td>
                        <td style={{ padding: "5px 6px", textAlign: "right" }}>
                          {!isReadOnly && !isLegacyVar && t.id && tiers.length > 1 && (
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => runAction({ action: "delete_tier", tierId: t.id })}
                              style={{ border: "none", background: "transparent", color: "#dc2626", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer" }}
                            >
                              Remove
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {!isReadOnly && !isLegacyVar && (
                <div style={{ padding: "8px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", display: "flex", flexDirection: "column", gap: "8px" }}>
                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#0f172a" }}>Add rate change or renewal</div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))", gap: "6px" }}>
                    <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>
                      <span>Effective from</span>
                      <input type="month" value={tierFromYm} onChange={(e) => setTierFromYm(e.target.value)} style={inputStyle} />
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>
                      <span>Monthly fee</span>
                      <input type="number" step="0.01" min="0" value={tierRevenue} onChange={(e) => setTierRevenue(e.target.value)} placeholder="0.00" style={inputStyle} />
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>
                      <span>Monthly direct costs</span>
                      <input type="number" step="0.01" min="0" value={tierDirectCosts} onChange={(e) => setTierDirectCosts(e.target.value)} style={inputStyle} />
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>
                      <span>Billing cadence</span>
                      <select value={tierInterval} onChange={(e) => setTierInterval(e.target.value)} style={inputStyle}>
                        <option value="1">Monthly</option>
                        <option value="2">Bi-monthly</option>
                        <option value="3">Quarterly</option>
                        <option value="6">Semi-annual</option>
                        <option value="12">Annual</option>
                      </select>
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>
                      <span>Billing timing</span>
                      <select value={tierTiming} onChange={(e) => setTierTiming(e.target.value)} style={inputStyle}>
                        <option value="upfront">Upfront</option>
                        <option value="in_month">In month</option>
                        <option value="arrears">In arrears</option>
                      </select>
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>
                      <span>Invoice send day</span>
                      <input type="number" min="1" max="31" value={tierSendDay} onChange={(e) => setTierSendDay(e.target.value)} style={inputStyle} />
                    </label>
                  </div>
                  <div style={{ display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" }}>
                    <input
                      type="text"
                      value={tierReason}
                      onChange={(e) => setTierReason(e.target.value)}
                      placeholder="Reason (for example, annual renewal uplift)"
                      style={{ ...inputStyle, flex: "1 1 200px" }}
                    />
                    <button
                      type="button"
                      disabled={saving}
                      onClick={handleSaveTier}
                      style={{
                        padding: "5px 12px",
                        borderRadius: "6px",
                        border: "none",
                        background: "#0047AB",
                        color: "#ffffff",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: saving ? "wait" : "pointer",
                      }}
                    >
                      Save rate tier
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : activeTab === "pauses" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
              {pausedPeriods.length === 0 ? (
                <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>No paused months scheduled.</div>
              ) : (
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                  {pausedPeriods.map((p) => (
                    <span
                      key={p.periodYm}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "6px",
                        padding: "4px 8px",
                        borderRadius: "6px",
                        background: "#fff7ed",
                        border: "1px solid #fdba74",
                        color: "#9a3412",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                      }}
                    >
                      <span>{formatYmShortLabel(p.periodYm)}</span>
                      {!isReadOnly && !isLegacyVar && (
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => runAction({ action: "set_pause_range", startYm: p.periodYm, endYm: p.periodYm, paused: false })}
                          style={{ border: "none", background: "transparent", color: "#0047AB", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, cursor: "pointer", padding: 0 }}
                        >
                          Resume
                        </button>
                      )}
                    </span>
                  ))}
                </div>
              )}

              {!isReadOnly && !isLegacyVar && (
                <div style={{ padding: "8px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0", display: "flex", gap: "6px", alignItems: "flex-end", flexWrap: "wrap" }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>
                    <span>From month</span>
                    <input type="month" value={pauseStartYm} onChange={(e) => setPauseStartYm(e.target.value)} style={inputStyle} />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>
                    <span>To month</span>
                    <input type="month" value={pauseEndYm} onChange={(e) => setPauseEndYm(e.target.value)} style={inputStyle} />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11px)", color: "#475569", flex: "1 1 160px" }}>
                    <span>Reason</span>
                    <input type="text" value={pauseReason} onChange={(e) => setPauseReason(e.target.value)} placeholder="Temporary pause" style={inputStyle} />
                  </label>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={handlePauseRange}
                    style={{
                      padding: "5px 12px",
                      borderRadius: "6px",
                      border: "1px solid #f59e0b",
                      background: "#fffbeb",
                      color: "#b45309",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      cursor: saving ? "wait" : "pointer",
                    }}
                  >
                    Pause retainer months
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div style={{ maxHeight: "260px", overflowY: "auto", overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                <thead>
                  <tr style={{ borderBottom: "1px solid #e2e8f0", textAlign: "left", color: "#475569" }}>
                    <th style={{ padding: "5px 6px" }}>Month</th>
                    <th style={{ padding: "5px 6px" }}>Status</th>
                    <th style={{ padding: "5px 6px" }}>Recognised fee</th>
                    <th style={{ padding: "5px 6px" }}>Direct costs</th>
                    <th style={{ padding: "5px 6px" }}>Billing</th>
                    <th style={{ padding: "5px 6px", textAlign: "right" }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {periods.map((p) => {
                    const isEditing = editingYm === p.periodYm;
                    const statusLabel =
                      p.periodStatus === "paused"
                        ? "Paused"
                        : p.periodStatus === "closed_pin"
                          ? "Closed"
                          : p.isManualOverride
                            ? "Override"
                            : p.hasRealInvoice
                              ? "Invoiced"
                              : "Active";
                    return (
                      <tr key={p.existingPeriodId || p.periodYm} style={{ borderBottom: "1px solid #f1f5f9" }}>
                        <td style={{ padding: "4px 6px", whiteSpace: "nowrap" }}>{formatYmShortLabel(p.periodYm)}</td>
                        <td style={{ padding: "4px 6px" }}>{statusLabel}</td>
                        <td style={{ padding: "4px 6px" }}>
                          {isEditing ? (
                            <input type="number" step="0.01" min="0" value={editRev} onChange={(e) => setEditRev(e.target.value)} style={{ ...inputStyle, width: "86px" }} />
                          ) : (
                            fmtMoney(p.monthlyRevenue, currencySymbol, thousandsSeparator)
                          )}
                        </td>
                        <td style={{ padding: "4px 6px" }}>
                          {isEditing ? (
                            <input type="number" step="0.01" min="0" value={editDc} onChange={(e) => setEditDc(e.target.value)} style={{ ...inputStyle, width: "86px" }} />
                          ) : (
                            fmtMoney(p.monthlyDirectCosts, currencySymbol, thousandsSeparator)
                          )}
                        </td>
                        <td style={{ padding: "4px 6px", color: "#475569", whiteSpace: "nowrap" }}>
                          {p.billingGroupKey
                            ? (p.isBillingAnchorMonth ? `Anchor ${fmtMoney(p.expectedGroupInvoiceNet, currencySymbol, thousandsSeparator)}` : "Grouped")
                            : (p.invoiceRefs?.[0] || (p.expectsInvoice ? "Scheduled" : "—"))}
                        </td>
                        <td style={{ padding: "4px 6px", textAlign: "right", whiteSpace: "nowrap" }}>
                          {!isReadOnly && !isLegacyVar && (
                            isEditing ? (
                              <span style={{ display: "inline-flex", gap: "6px" }}>
                                <button type="button" disabled={saving} onClick={() => handleSaveOverride(p.periodYm)} style={{ border: "none", background: "transparent", color: "#0047AB", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, cursor: "pointer" }}>
                                  Save
                                </button>
                                <button type="button" onClick={() => setEditingYm("")} style={{ border: "none", background: "transparent", color: "#64748b", fontSize: "var(--pma-text-xs, 11.5px)", cursor: "pointer" }}>
                                  Cancel
                                </button>
                              </span>
                            ) : (
                              <span style={{ display: "inline-flex", gap: "8px" }}>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingYm(p.periodYm);
                                    setEditRev(String(p.monthlyRevenue ?? 0));
                                    setEditDc(String(p.monthlyDirectCosts ?? 0));
                                  }}
                                  style={{ border: "none", background: "transparent", color: "#0047AB", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer" }}
                                >
                                  Override
                                </button>
                                {p.isManualOverride && (
                                  <button
                                    type="button"
                                    disabled={saving}
                                    onClick={() => runAction({ action: "set_period_override", periodYm: p.periodYm, resetToTier: true })}
                                    style={{ border: "none", background: "transparent", color: "#475569", fontSize: "var(--pma-text-xs, 11.5px)", cursor: "pointer" }}
                                  >
                                    Reset
                                  </button>
                                )}
                              </span>
                            )
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
