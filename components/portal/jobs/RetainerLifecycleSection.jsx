import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  formatInvoiceRefForDisplay,
  isPlaceholderInvoice,
  MIN_INPUT_MONTH,
  MAX_INPUT_MONTH,
  sanitizeSpreadsheetTerms,
} from "../../../utils/helpers";
import { formatMoney } from "../../../utils/formatMoney";
import { formatYmShortLabel, ymAddMonths } from "../../../utils/retainerLifecycleEngine";
import {
  DEFAULT_STRETCH_LEAD_SOURCE,
  getLondonTodayYm,
  getLondonTodayYmd,
  parseBookingDateYm,
  resolveDefaultStretchLeadSource,
} from "../../../utils/bookingAdjustmentsEngine";
import { ExternalSheetFieldTrigger } from "../../jobs/JobsRoleExtensions";
import { CrmSyncIcon } from "../../CrmSyncBadge";

function fmtMoney(val, symbol = "£", thousandsSep = ",") {
  return formatMoney(Number(val) || 0, 2, symbol, thousandsSep);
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

const HOVER_SCROLL_UNLOCK_MS = 1000;
const LATEST_LIFECYCLE_CACHE_MAX = 50;
const latestLifecycleCacheByKey = new Map();

function rememberLifecycleCache(key, entry) {
  if (!key || !entry?.compiled) return;
  if (latestLifecycleCacheByKey.has(key)) latestLifecycleCacheByKey.delete(key);
  latestLifecycleCacheByKey.set(key, entry);
  while (latestLifecycleCacheByKey.size > LATEST_LIFECYCLE_CACHE_MAX) {
    const oldestKey = latestLifecycleCacheByKey.keys().next().value;
    if (oldestKey === undefined) break;
    latestLifecycleCacheByKey.delete(oldestKey);
  }
}

/**
 * Unified retainer contract timeline editor (monthly schedule with per-month
 * overrides and external field links, effective-dated rate tiers, pause ranges,
 * decoupled billing cadences, split retainer, and one-click pipeline promotion).
 * Shared across `/pulse` and `/pma` inside `PortalJobEditModal.jsx`.
 */
export default function RetainerLifecycleSection({
  clientId = "",
  clientName = "",
  jobUuid = "",
  retainerSeriesId = "",
  initialLifecycle = null,
  isPipeline = false,
  currencySymbol = "£",
  thousandsSeparator = ",",
  canUnlockClosedMonths = false,
  canManageBookings = false,
  canManageAdvanced = false,
  externalSheetLinkingEnabled = false,
  isSysAdmin = false,
  invoiceNumberFormatting = "Full",
  jobLabel = "",
  tabName = "Confirmed",
  externalLinkSaveSeq = 0,
  onOpenExternalFieldLink = null,
  defaultMonthlyRevenue = "",
  defaultMonthlyDirectCosts = "",
  showDirectCosts = true,
  directCostsLabel = "Direct costs",
  onSplitRetainer = null,
  splitSaving = false,
  splitError = "",
  onClearSplitError = null,
  leadSourceOptions = [],
  dateConfirmed = "",
  excludeFromBookings = false,
  isReadOnly = false,
  onLifecycleMutated = null,
  onPromoted = null,
}) {
  const lookupKey = `${clientId}|${clientName}|${jobUuid}|${retainerSeriesId}`;
  const seedLifecycle = latestLifecycleCacheByKey.get(lookupKey) || (initialLifecycle?.compiled ? initialLifecycle : null);

  const [expanded, setExpanded] = useState(true);
  const [activeTab, setActiveTab] = useState("schedule");
  const [loading, setLoading] = useState(() => !seedLifecycle?.compiled);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [schemaReady, setSchemaReady] = useState(() => seedLifecycle?.schemaReady !== false);
  const [isLegacyVar, setIsLegacyVar] = useState(() => Boolean(seedLifecycle?.isLegacyVariableRetainer));
  const [reconciledThroughYm, setReconciledThroughYm] = useState(() => String(seedLifecycle?.reconciledThroughYm || ""));
  const [signedOffMonths, setSignedOffMonths] = useState(() => (Array.isArray(seedLifecycle?.signedOffMonths) ? seedLifecycle.signedOffMonths : []));
  const [unlockClosedMonths, setUnlockClosedMonths] = useState(false);
  const [compiled, setCompiled] = useState(() => seedLifecycle?.compiled || null);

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
  const [editRevCleared, setEditRevCleared] = useState(false);
  const [editDcCleared, setEditDcCleared] = useState(false);
  const [bookingOptions, setBookingOptions] = useState({});

  // Inline split retainer panel state
  const [splitOpen, setSplitOpen] = useState(false);
  const [splitFromYm, setSplitFromYm] = useState("");
  const [splitRevVal, setSplitRevVal] = useState("");
  const [splitDcVal, setSplitDcVal] = useState("");

  const hydratedKeyRef = useRef("");
  const sectionRootRef = useRef(null);
  const scheduleScrollRef = useRef(null);
  const theadRef = useRef(null);
  const didInitialScrollRef = useRef(false);
  const isPointerInsideRef = useRef(false);
  const innerScrollUnlockedRef = useRef(false);
  const hoverUnlockTimerRef = useRef(null);

  const clearHoverUnlockTimer = useCallback(() => {
    if (hoverUnlockTimerRef.current !== null) {
      clearTimeout(hoverUnlockTimerRef.current);
      hoverUnlockTimerRef.current = null;
    }
  }, []);

  const armHoverScrollUnlock = useCallback(() => {
    clearHoverUnlockTimer();
    hoverUnlockTimerRef.current = setTimeout(() => {
      hoverUnlockTimerRef.current = null;
      if (isPointerInsideRef.current) {
        innerScrollUnlockedRef.current = true;
      }
    }, HOVER_SCROLL_UNLOCK_MS);
  }, [clearHoverUnlockTimer]);

  const handleSectionMouseEnter = useCallback(() => {
    isPointerInsideRef.current = true;
    if (!innerScrollUnlockedRef.current) {
      armHoverScrollUnlock();
    }
  }, [armHoverScrollUnlock]);

  const handleSectionMouseMove = useCallback(() => {
    isPointerInsideRef.current = true;
    if (!innerScrollUnlockedRef.current && hoverUnlockTimerRef.current === null) {
      armHoverScrollUnlock();
    }
  }, [armHoverScrollUnlock]);

  const unlockInnerScrollNow = useCallback(() => {
    isPointerInsideRef.current = true;
    clearHoverUnlockTimer();
    innerScrollUnlockedRef.current = true;
  }, [clearHoverUnlockTimer]);

  const lockInnerScroll = useCallback(() => {
    isPointerInsideRef.current = false;
    clearHoverUnlockTimer();
    innerScrollUnlockedRef.current = false;
  }, [clearHoverUnlockTimer]);
  const hasId = Boolean((clientId || clientName) && (jobUuid || retainerSeriesId));

  const hydrateSeqRef = useRef(0);
  const hydrate = useCallback(async ({ silent = false } = {}) => {
    const reqSeq = ++hydrateSeqRef.current;
    if (!hasId) return;
    if (!silent) setLoading(true);
    if (!silent) setError("");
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
        if (!silent && res.status !== 404) {
          setError(sanitizeSpreadsheetTerms(json?.error || "Could not load retainer timeline."));
        }
        return;
      }
      const nextEntry = {
        schemaReady: json?.schemaReady !== false,
        isLegacyVariableRetainer: Boolean(json?.isLegacyVariableRetainer),
        reconciledThroughYm: String(json?.reconciledThroughYm || ""),
        signedOffMonths: Array.isArray(json?.signedOffMonths) ? json.signedOffMonths : [],
        compiled: json?.compiled || null,
      };
      setSchemaReady(nextEntry.schemaReady);
      setIsLegacyVar(nextEntry.isLegacyVariableRetainer);
      setReconciledThroughYm(nextEntry.reconciledThroughYm);
      setSignedOffMonths(nextEntry.signedOffMonths);
      setCompiled(nextEntry.compiled);
      rememberLifecycleCache(lookupKey, nextEntry);
    } catch (err) {
      if (hydrateSeqRef.current !== reqSeq) return;
      if (!silent) {
        setError(sanitizeSpreadsheetTerms(err?.message || "Could not load retainer timeline."));
      }
    } finally {
      if (hydrateSeqRef.current === reqSeq && !silent) setLoading(false);
    }
  }, [hasId, clientId, clientName, jobUuid, retainerSeriesId, lookupKey]);

  useEffect(() => {
    if (!hasId || hydratedKeyRef.current === lookupKey) return;
    hydratedKeyRef.current = lookupKey;
    didInitialScrollRef.current = false;
    setSplitOpen(false);
    setEditingYm("");
    setEditRev("");
    setEditDc("");
    setEditRevCleared(false);
    setEditDcCleared(false);
    setUnlockClosedMonths(false);
    setError("");
    setNotice("");
    const seed = latestLifecycleCacheByKey.get(lookupKey) || (initialLifecycle?.compiled ? initialLifecycle : null);
    if (seed?.compiled) {
      setSchemaReady(seed.schemaReady !== false);
      setIsLegacyVar(Boolean(seed.isLegacyVariableRetainer));
      setReconciledThroughYm(String(seed.reconciledThroughYm || ""));
      setSignedOffMonths(Array.isArray(seed.signedOffMonths) ? seed.signedOffMonths : []);
      setCompiled(seed.compiled);
      setLoading(false);
      hydrate({ silent: true });
    } else {
      hydrate({ silent: false });
    }
  }, [hasId, lookupKey, hydrate, initialLifecycle]);

  useEffect(() => {
    if (!hasId || externalLinkSaveSeq <= 0) return;
    hydrate();
  }, [hasId, externalLinkSaveSeq, hydrate]);

  const tiers = useMemo(() => (Array.isArray(compiled?.tiers) ? compiled.tiers : []), [compiled]);
  const periods = useMemo(() => (Array.isArray(compiled?.periods) ? compiled.periods : []), [compiled]);
  const pausedPeriods = useMemo(() => periods.filter((p) => p.periodStatus === "paused"), [periods]);

  const prevCalendarYm = useMemo(() => ymAddMonths(getLondonTodayYm(), -1), []);

  useEffect(() => {
    if (!expanded || activeTab !== "schedule" || loading || periods.length === 0) return;
    if (didInitialScrollRef.current) return;
    const container = scheduleScrollRef.current;
    if (!container) return;
    const raf =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(() => {
            const rows = Array.from(container.querySelectorAll("tbody tr[data-period-ym]"));
            if (rows.length === 0) return;
            const target =
              rows.find((el) => String(el.getAttribute("data-period-ym") || "") >= prevCalendarYm) ||
              rows[rows.length - 1];
            const headerH = theadRef.current?.offsetHeight || 34;
            container.scrollTop = Math.max(0, target.offsetTop - headerH);
            didInitialScrollRef.current = true;
          })
        : null;
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(raf);
      }
    };
  }, [expanded, activeTab, loading, periods, prevCalendarYm]);

  useEffect(() => {
    const rootEl = sectionRootRef.current;
    const outerScroller =
      rootEl && typeof rootEl.closest === "function"
        ? rootEl.closest(".portal-job-modal-body")
        : null;
    if (!outerScroller) {
      return () => clearHoverUnlockTimer();
    }
    const onOuterScroll = () => {
      if (!innerScrollUnlockedRef.current && isPointerInsideRef.current) {
        armHoverScrollUnlock();
      }
    };
    outerScroller.addEventListener("scroll", onOuterScroll, { passive: true });
    return () => {
      outerScroller.removeEventListener("scroll", onOuterScroll);
      clearHoverUnlockTimer();
    };
  }, [armHoverScrollUnlock, clearHoverUnlockTimer]);

  useEffect(() => {
    if (!expanded || activeTab !== "schedule" || loading) {
      clearHoverUnlockTimer();
      innerScrollUnlockedRef.current = false;
      return undefined;
    }
    const container = scheduleScrollRef.current;
    if (!container) return undefined;

    const onScheduleWheel = (e) => {
      if (innerScrollUnlockedRef.current) return;
      if (e.ctrlKey || e.metaKey) return;
      if (e.deltaY === 0 || Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
      const outerScroller =
        typeof container.closest === "function"
          ? container.closest(".portal-job-modal-body")
          : null;
      if (!outerScroller || outerScroller.scrollHeight <= outerScroller.clientHeight + 1) {
        return;
      }
      const pixelDeltaY =
        e.deltaMode === 1
          ? e.deltaY * 16
          : e.deltaMode === 2
            ? e.deltaY * (outerScroller.clientHeight || 400)
            : e.deltaY;
      e.preventDefault();
      outerScroller.scrollTop += pixelDeltaY;
      armHoverScrollUnlock();
    };

    container.addEventListener("wheel", onScheduleWheel, { passive: false });
    return () => {
      container.removeEventListener("wheel", onScheduleWheel);
    };
  }, [expanded, activeTab, loading, armHoverScrollUnlock, clearHoverUnlockTimer]);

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
      if (json?.compiled) {
        setCompiled(json.compiled);
        rememberLifecycleCache(lookupKey, {
          schemaReady: json?.schemaReady !== undefined ? json.schemaReady !== false : schemaReady,
          isLegacyVariableRetainer: json?.isLegacyVariableRetainer !== undefined ? Boolean(json.isLegacyVariableRetainer) : isLegacyVar,
          reconciledThroughYm: json?.reconciledThroughYm !== undefined ? String(json.reconciledThroughYm || "") : reconciledThroughYm,
          signedOffMonths: Array.isArray(json?.signedOffMonths) ? json.signedOffMonths : signedOffMonths,
          compiled: json.compiled,
        });
      }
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

  const handleSaveOverride = async (period) => {
    const isRevLinked = Boolean(period.externalLinks?.revenue?.linked);
    const isDcLinked = Boolean(period.externalLinks?.directCosts?.linked);
    const hasRevInput = !isRevLinked && editRev.trim() !== "";
    const hasDcInput = !isDcLinked && editDc.trim() !== "";
    const clearedRev = !isRevLinked && editRevCleared;
    const clearedDc = !isDcLinked && editDcCleared;
    if (!hasRevInput && !hasDcInput && !clearedRev && !clearedDc) {
      setEditingYm("");
      setEditRevCleared(false);
      setEditDcCleared(false);
      return;
    }
    let ok = false;
    if (clearedRev || clearedDc) {
      const keepRev = clearedRev ? null : (hasRevInput ? Number(editRev) : null);
      const keepDc = clearedDc ? null : (hasDcInput ? Number(editDc) : null);
      ok = await runAction({
        action: "set_period_override",
        periodYm: period.periodYm,
        monthlyRevenue: keepRev,
        monthlyDirectCosts: keepDc,
        resetRevenueToTier: clearedRev,
        resetDirectCostsToTier: clearedDc,
        resetToTier: Boolean(clearedRev && clearedDc),
      });
    } else {
      ok = await runAction({
        action: "set_period_override",
        periodYm: period.periodYm,
        monthlyRevenue: hasRevInput ? Number(editRev) : null,
        monthlyDirectCosts: hasDcInput ? Number(editDc) : null,
        resetToTier: false,
      });
    }
    if (ok) {
      setEditingYm("");
      setEditRev("");
      setEditDc("");
      setEditRevCleared(false);
      setEditDcCleared(false);
    }
  };

  const handleToggleSplitPanel = () => {
    if (typeof onClearSplitError === "function") onClearSplitError();
    if (!splitOpen) {
      setSplitFromYm((cur) => cur || getLondonTodayYm());
      setSplitRevVal(String(defaultMonthlyRevenue || ""));
      setSplitDcVal(String(defaultMonthlyDirectCosts || ""));
      setSplitOpen(true);
    } else {
      setSplitOpen(false);
    }
  };

  const handleConfirmSplit = async () => {
    if (typeof onSplitRetainer !== "function") return;
    await onSplitRetainer({
      splitMonthOverride: splitFromYm,
      newMonthlyRevenueOverride: splitRevVal,
      newMonthlyDirectCostsOverride: splitDcVal,
    });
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
    padding: "5px 11px",
    borderRadius: "6px",
    border: active ? "1px solid #0047AB" : "1px solid #cbd5e1",
    background: active ? "#eff6ff" : "#ffffff",
    color: active ? "#0047AB" : "#475569",
    fontSize: "var(--pma-text-sm, 12.5px)",
    fontWeight: 600,
    cursor: "pointer",
  });

  const inputStyle = {
    padding: "4px 7px",
    borderRadius: "5px",
    border: "1px solid #cbd5e1",
    fontSize: "var(--pma-text-base, 13px)",
    color: "#0f172a",
    background: "#ffffff",
  };

  const stickyThStyle = {
    position: "sticky",
    top: 0,
    zIndex: 2,
    background: "#f8fafc",
    boxShadow: "inset 0 -1px 0 #e2e8f0",
    padding: "7px 8px",
    fontSize: "var(--pma-text-sm, 12.5px)",
    fontWeight: 700,
    color: "#334155",
  };

  const renderBillingCell = (p) => {
    if (p.billingGroupKey) {
      return p.isBillingAnchorMonth
        ? `Anchor ${fmtMoney(p.expectedGroupInvoiceNet, currencySymbol, thousandsSeparator)}`
        : "Grouped";
    }
    const rawRefs = Array.isArray(p.realInvoiceRefs)
      ? p.realInvoiceRefs
      : (Array.isArray(p.invoiceRefs) ? p.invoiceRefs.filter((r) => r && !isPlaceholderInvoice(r)) : []);
    if (rawRefs.length > 0) {
      const formatted = rawRefs.map((r) => {
        const clean = String(r).replace(/^#/, "").trim();
        return formatInvoiceRefForDisplay(clean, invoiceNumberFormatting || "Full") || clean;
      });
      const fullTitle = rawRefs.join(", ");
      const dispText = formatted.join(", ");
      return <span title={fullTitle !== dispText ? `Full reference: ${fullTitle}` : undefined}>{dispText}</span>;
    }
    return p.expectsInvoice ? "Scheduled" : "—";
  };

  return (
    <div
      ref={sectionRootRef}
      onMouseEnter={handleSectionMouseEnter}
      onMouseMove={handleSectionMouseMove}
      onMouseDown={unlockInnerScrollNow}
      onMouseLeave={lockInnerScroll}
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
          padding: "9px 12px",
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
          <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0047AB" }}>
            Retainer contract timeline
          </span>
          <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>{summaryText}</span>
        </div>
        <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#0047AB" }}>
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
                        style={{ ...inputStyle, fontSize: "var(--pma-text-sm, 11.5px)", padding: "2px 6px" }}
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
                        style={{ ...inputStyle, fontSize: "var(--pma-text-sm, 11.5px)", padding: "2px 6px", maxWidth: "200px" }}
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
            <div style={{ marginBottom: "8px", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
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
              <button type="button" onClick={() => setActiveTab("schedule")} style={tabBtnStyle(activeTab === "schedule")}>
                Monthly schedule
              </button>
              <button type="button" onClick={() => setActiveTab("tiers")} style={tabBtnStyle(activeTab === "tiers")}>
                Rate history &amp; renewals
              </button>
              <button type="button" onClick={() => setActiveTab("pauses")} style={tabBtnStyle(activeTab === "pauses")}>
                Pause periods
              </button>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
              {!isPipeline && !isReadOnly && !isLegacyVar && typeof onSplitRetainer === "function" && (
                <button
                  type="button"
                  disabled={saving || splitSaving}
                  onClick={handleToggleSplitPanel}
                  style={{
                    padding: "5px 11px",
                    borderRadius: "6px",
                    border: splitOpen ? "1px solid #0047AB" : "1px solid #bfdbfe",
                    background: splitOpen ? "#eff6ff" : "#f8fafc",
                    color: "#0047AB",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    cursor: saving || splitSaving ? "wait" : "pointer",
                  }}
                >
                  {splitOpen ? "Hide split" : "Split retainer"}
                </button>
              )}
              {isPipeline && !isReadOnly && !isLegacyVar && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => runAction({ action: "promote_pipeline_retainer" })}
                  style={{
                    padding: "5px 11px",
                    borderRadius: "6px",
                    border: "none",
                    background: "#16a34a",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    cursor: saving ? "wait" : "pointer",
                  }}
                >
                  Promote retainer to confirmed
                </button>
              )}
            </div>
          </div>

          {splitOpen && !isPipeline && !isReadOnly && !isLegacyVar && (
            <div
              style={{
                marginBottom: "10px",
                padding: "10px 12px",
                borderRadius: "6px",
                border: "1px solid #bfdbfe",
                background: "#f8fafc",
                display: "flex",
                flexDirection: "column",
                gap: "8px",
              }}
            >
              <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#0f172a" }}>
                Split retainer into a separate job
              </div>
              <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                End this retainer before the chosen month and create a separate retainer job from that month onwards.
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: "8px", alignItems: "end" }}>
                <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#475569" }}>
                  <span>Split from month</span>
                  <input
                    type="month"
                    min={MIN_INPUT_MONTH}
                    max={MAX_INPUT_MONTH}
                    disabled={splitSaving}
                    value={splitFromYm}
                    onChange={(e) => setSplitFromYm(e.target.value)}
                    style={inputStyle}
                  />
                </label>
                <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#475569" }}>
                  <span>New monthly revenue (excl. VAT)</span>
                  <input
                    type="text"
                    disabled={splitSaving}
                    value={splitRevVal}
                    placeholder={defaultMonthlyRevenue || "0.00"}
                    onChange={(e) => setSplitRevVal(e.target.value)}
                    style={inputStyle}
                  />
                </label>
                {showDirectCosts && (
                <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#475569" }}>
                  <span>New monthly {directCostsLabel.toLowerCase()} (excl. VAT)</span>
                  <input
                    type="text"
                    disabled={splitSaving}
                    value={splitDcVal}
                    placeholder={defaultMonthlyDirectCosts || "0.00"}
                    onChange={(e) => setSplitDcVal(e.target.value)}
                    style={inputStyle}
                  />
                </label>
                )}
              </div>
              {splitError && (
                <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#b91c1c", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "4px", padding: "6px 8px" }}>
                  {splitError}
                </div>
              )}
              <div style={{ display: "flex", justifyContent: "flex-end", gap: "6px" }}>
                <button
                  type="button"
                  disabled={splitSaving}
                  onClick={() => {
                    setSplitOpen(false);
                    if (typeof onClearSplitError === "function") onClearSplitError();
                  }}
                  style={{
                    padding: "5px 11px",
                    borderRadius: "5px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#475569",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    cursor: splitSaving ? "not-allowed" : "pointer",
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={splitSaving}
                  onClick={handleConfirmSplit}
                  style={{
                    padding: "5px 12px",
                    borderRadius: "5px",
                    border: "none",
                    background: "#0047AB",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    cursor: splitSaving ? "wait" : "pointer",
                  }}
                >
                  {splitSaving ? "Splitting..." : "Split retainer"}
                </button>
              </div>
            </div>
          )}

          {error && (
            <div style={{ marginBottom: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#dc2626", fontWeight: 600 }}>{error}</div>
          )}
          {notice && (
            <div style={{ marginBottom: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#15803d", fontWeight: 600 }}>{notice}</div>
          )}

          {loading ? (
            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", padding: "6px 0" }}>Loading retainer timeline...</div>
          ) : activeTab === "schedule" ? (
            <div
              ref={scheduleScrollRef}
              style={{
                maxHeight: "300px",
                overflowY: "auto",
                overflowX: "auto",
                border: "1px solid #e2e8f0",
                borderRadius: "6px",
                background: "#ffffff",
              }}
            >
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-base, 13px)" }}>
                <thead ref={theadRef}>
                  <tr style={{ textAlign: "left" }}>
                    <th style={stickyThStyle}>Month</th>
                    <th style={stickyThStyle}>Status</th>
                    <th style={stickyThStyle}>Recognised fee</th>
                    {showDirectCosts && <th style={stickyThStyle}>{directCostsLabel}</th>}
                    <th style={stickyThStyle}>Billing</th>
                    <th style={{ ...stickyThStyle, textAlign: "right" }}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {periods.map((p) => {
                    const isEditing = editingYm === p.periodYm;
                    const revLink = p.externalLinks?.revenue || null;
                    const dcLink = p.externalLinks?.directCosts || null;
                    const isRevLinked = Boolean(revLink);
                    const isDcLinked = Boolean(dcLink);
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
                    const canResetSome = (p.revenueOverridden && !isRevLinked) || (p.directCostOverridden && !isDcLinked);
                    const canOverrideSome = !isRevLinked || !isDcLinked;
                    const isLockedClosed = Boolean(p.isClosedMonth && !unlockClosedMonths);
                    const canMatchInvoiced = Boolean(
                      !isPipeline &&
                        !isReadOnly &&
                        !isLegacyVar &&
                        !isRevLinked &&
                        !isLockedClosed &&
                        p.periodStatus !== "paused" &&
                        (Number(p.billingIntervalMonths) || 1) === 1 &&
                        p.hasRealInvoice &&
                        Number(p.actualInvoicedNet) > 0.005 &&
                        Math.abs(Number(p.actualInvoicedNet) - Number(isEditing && editRev.trim() !== "" ? editRev : p.monthlyRevenue)) > 0.005
                    );
                    const canMatchBilled = Boolean(
                      !isPipeline &&
                        !isReadOnly &&
                        !isLegacyVar &&
                        !isDcLinked &&
                        !isLockedClosed &&
                        p.periodStatus !== "paused" &&
                        p.hasRealDirectCosts &&
                        Number(p.actualDirectCosts) > 0.005 &&
                        Math.abs(Number(p.actualDirectCosts) - Number(isEditing && editDc.trim() !== "" ? editDc : p.monthlyDirectCosts)) > 0.005
                    );
                    const matchPillStyle = {
                      padding: "2px 7px",
                      borderRadius: "6px",
                      border: "1px solid #93c5fd",
                      background: "#eff6ff",
                      color: "#1d4ed8",
                      fontSize: "var(--pma-text-2xs, 11px)",
                      fontWeight: 600,
                      cursor: saving ? "wait" : "pointer",
                      whiteSpace: "nowrap",
                    };
                    return (
                      <tr
                        key={p.existingPeriodId || p.periodYm}
                        data-period-ym={p.periodYm}
                        style={{ borderBottom: "1px solid #f1f5f9" }}
                      >
                        <td style={{ padding: "7px 8px", whiteSpace: "nowrap", fontWeight: 500 }}>{formatYmShortLabel(p.periodYm)}</td>
                        <td style={{ padding: "7px 8px", whiteSpace: "nowrap" }}>{statusLabel}</td>
                        <td style={{ padding: "7px 8px" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                            {isEditing ? (
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                disabled={isRevLinked}
                                readOnly={isRevLinked}
                                title={isRevLinked ? "Synced with linked source" : undefined}
                                value={editRev}
                                placeholder={String(p.monthlyRevenue ?? 0)}
                                onChange={(e) => {
                                  const v = e.target.value;
                                  setEditRev(v);
                                  setEditRevCleared(Boolean(p.revenueOverridden && v.trim() === ""));
                                }}
                                style={{
                                  ...inputStyle,
                                  width: "96px",
                                  ...(isRevLinked ? { background: "#f0f9ff", color: "#0369a1", borderColor: "#bae6fd", cursor: "not-allowed" } : {}),
                                }}
                              />
                            ) : (
                              <span
                                style={isRevLinked ? { color: "#0369a1", fontWeight: 600, display: "inline-flex", alignItems: "center", gap: "4px" } : undefined}
                                title={isRevLinked ? "Synced with linked source" : undefined}
                              >
                                {isRevLinked && <CrmSyncIcon size={10} color="#0369a1" strokeWidth={2.2} />}
                                {fmtMoney(p.monthlyRevenue, currencySymbol, thousandsSeparator)}
                              </span>
                            )}
                            {!isReadOnly && !isLegacyVar && (
                              <ExternalSheetFieldTrigger
                                canManageAdvanced={canManageAdvanced}
                                externalSheetLinkingEnabled={externalSheetLinkingEnabled}
                                isSysAdmin={isSysAdmin}
                                fieldLabel="revenue"
                                link={revLink}
                                compact
                                onClick={() =>
                                  onOpenExternalFieldLink?.({
                                    jobUuid,
                                    retainerPeriodId: p.existingPeriodId || null,
                                    periodYm: p.periodYm,
                                    tabName,
                                    jobLabel: `${jobLabel} (${formatYmShortLabel(p.periodYm)})`,
                                    fieldType: "revenue",
                                    currentLink: revLink,
                                  })
                                }
                              />
                            )}
                            {canMatchInvoiced && (
                              <button
                                type="button"
                                disabled={saving}
                                title={`Set recognised fee to match ${fmtMoney(p.actualInvoicedNet, currencySymbol, thousandsSeparator)} net invoiced`}
                                onClick={() =>
                                  isEditing
                                    ? (setEditRev(String(p.actualInvoicedNet)), setEditRevCleared(false))
                                    : runAction({
                                        action: "set_period_override",
                                        periodYm: p.periodYm,
                                        monthlyRevenue: p.actualInvoicedNet,
                                        monthlyDirectCosts: null,
                                        resetToTier: false,
                                      })
                                }
                                style={matchPillStyle}
                              >
                                Match invoiced ({fmtMoney(p.actualInvoicedNet, currencySymbol, thousandsSeparator)})
                              </button>
                            )}
                          </div>
                        </td>
                        {showDirectCosts && (
                        <td style={{ padding: "7px 8px" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                            {isEditing ? (
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                disabled={isDcLinked}
                                readOnly={isDcLinked}
                                title={isDcLinked ? "Synced with linked source" : undefined}
                                value={editDc}
                                placeholder={String(p.monthlyDirectCosts ?? 0)}
                                onChange={(e) => {
                                  const v = e.target.value;
                                  setEditDc(v);
                                  setEditDcCleared(Boolean(p.directCostOverridden && v.trim() === ""));
                                }}
                                style={{
                                  ...inputStyle,
                                  width: "96px",
                                  ...(isDcLinked ? { background: "#f0f9ff", color: "#0369a1", borderColor: "#bae6fd", cursor: "not-allowed" } : {}),
                                }}
                              />
                            ) : (
                              <span
                                style={isDcLinked ? { color: "#0369a1", fontWeight: 600, display: "inline-flex", alignItems: "center", gap: "4px" } : undefined}
                                title={isDcLinked ? "Synced with linked source" : undefined}
                              >
                                {isDcLinked && <CrmSyncIcon size={10} color="#0369a1" strokeWidth={2.2} />}
                                {fmtMoney(p.monthlyDirectCosts, currencySymbol, thousandsSeparator)}
                              </span>
                            )}
                            {!isReadOnly && !isLegacyVar && (
                              <ExternalSheetFieldTrigger
                                canManageAdvanced={canManageAdvanced}
                                externalSheetLinkingEnabled={externalSheetLinkingEnabled}
                                isSysAdmin={isSysAdmin}
                                fieldLabel="direct costs"
                                link={dcLink}
                                compact
                                onClick={() =>
                                  onOpenExternalFieldLink?.({
                                    jobUuid,
                                    retainerPeriodId: p.existingPeriodId || null,
                                    periodYm: p.periodYm,
                                    tabName,
                                    jobLabel: `${jobLabel} (${formatYmShortLabel(p.periodYm)})`,
                                    fieldType: "directCosts",
                                    currentLink: dcLink,
                                  })
                                }
                              />
                            )}
                            {canMatchBilled && (
                              <button
                                type="button"
                                disabled={saving}
                                title={`Set direct cost budget to match ${fmtMoney(p.actualDirectCosts, currencySymbol, thousandsSeparator)} in attached bills`}
                                onClick={() =>
                                  isEditing
                                    ? (setEditDc(String(p.actualDirectCosts)), setEditDcCleared(false))
                                    : runAction({
                                        action: "set_period_override",
                                        periodYm: p.periodYm,
                                        monthlyRevenue: null,
                                        monthlyDirectCosts: p.actualDirectCosts,
                                        resetToTier: false,
                                      })
                                }
                                style={matchPillStyle}
                              >
                                Match billed ({fmtMoney(p.actualDirectCosts, currencySymbol, thousandsSeparator)})
                              </button>
                            )}
                          </div>
                        </td>
                        )}
                        <td style={{ padding: "7px 8px", color: "#475569", whiteSpace: "nowrap" }}>
                          {renderBillingCell(p)}
                        </td>
                        <td style={{ padding: "7px 8px", textAlign: "right", whiteSpace: "nowrap" }}>
                          {!isReadOnly && !isLegacyVar && (
                            isEditing ? (
                              <span style={{ display: "inline-flex", gap: "8px" }}>
                                <button type="button" disabled={saving} onClick={() => handleSaveOverride(p)} style={{ border: "none", background: "transparent", color: "#0047AB", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, cursor: "pointer" }}>
                                  Save
                                </button>
                                <button type="button" onClick={() => { setEditingYm(""); setEditRevCleared(false); setEditDcCleared(false); }} style={{ border: "none", background: "transparent", color: "#64748b", fontSize: "var(--pma-text-sm, 12.5px)", cursor: "pointer" }}>
                                  Cancel
                                </button>
                              </span>
                            ) : (
                              <span style={{ display: "inline-flex", gap: "10px" }}>
                                {canOverrideSome && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingYm(p.periodYm);
                                      setEditRev(p.revenueOverridden ? String(p.monthlyRevenue ?? 0) : "");
                                      setEditDc(p.directCostOverridden ? String(p.monthlyDirectCosts ?? 0) : "");
                                      setEditRevCleared(false);
                                      setEditDcCleared(false);
                                    }}
                                    style={{ border: "none", background: "transparent", color: "#0047AB", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, cursor: "pointer" }}
                                  >
                                    Override
                                  </button>
                                )}
                                {p.isManualOverride && canResetSome && (
                                  <button
                                    type="button"
                                    disabled={saving}
                                    onClick={() => runAction({ action: "set_period_override", periodYm: p.periodYm, resetToTier: true })}
                                    style={{ border: "none", background: "transparent", color: "#475569", fontSize: "var(--pma-text-sm, 12.5px)", cursor: "pointer" }}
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
          ) : activeTab === "tiers" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
              <div style={{ overflowX: "auto", border: "1px solid #e2e8f0", borderRadius: "6px", background: "#ffffff" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-base, 13px)" }}>
                  <thead>
                    <tr style={{ textAlign: "left" }}>
                      <th style={stickyThStyle}>Effective</th>
                      <th style={stickyThStyle}>Monthly fee</th>
                      {showDirectCosts && <th style={stickyThStyle}>{directCostsLabel}</th>}
                      <th style={stickyThStyle}>Billing cadence</th>
                      <th style={stickyThStyle}>Send day</th>
                      <th style={stickyThStyle}>Reason</th>
                      <th style={{ ...stickyThStyle, textAlign: "right" }}>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tiers.map((t) => (
                      <tr key={t.id || t.effectiveFromYm} style={{ borderBottom: "1px solid #f1f5f9" }}>
                        <td style={{ padding: "7px 8px", whiteSpace: "nowrap" }}>
                          {formatYmShortLabel(t.effectiveFromYm)}
                          {t.effectiveToYm ? ` – ${formatYmShortLabel(t.effectiveToYm)}` : " onwards"}
                        </td>
                        <td style={{ padding: "7px 8px", fontWeight: 600 }}>{fmtMoney(t.monthlyRevenue, currencySymbol, thousandsSeparator)}</td>
                        {showDirectCosts && <td style={{ padding: "7px 8px" }}>{fmtMoney(t.monthlyDirectCosts, currencySymbol, thousandsSeparator)}</td>}
                        <td style={{ padding: "7px 8px" }}>
                          {cadenceLabel(t.billingIntervalMonths)} ({timingLabel(t.billingTiming)})
                        </td>
                        <td style={{ padding: "7px 8px" }}>Day {t.invoiceSendDay}</td>
                        <td style={{ padding: "7px 8px", color: "#475569" }}>{t.changeReason || "—"}</td>
                        <td style={{ padding: "7px 8px", textAlign: "right" }}>
                          {!isReadOnly && !isLegacyVar && t.id && tiers.length > 1 && (
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => runAction({ action: "delete_tier", tierId: t.id })}
                              style={{ border: "none", background: "transparent", color: "#dc2626", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, cursor: "pointer" }}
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
                  <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#0f172a" }}>Add rate change or renewal</div>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))", gap: "6px" }}>
                    <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                      <span>Effective from</span>
                      <input type="month" value={tierFromYm} onChange={(e) => setTierFromYm(e.target.value)} style={inputStyle} />
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                      <span>Monthly fee</span>
                      <input type="number" step="0.01" min="0" value={tierRevenue} onChange={(e) => setTierRevenue(e.target.value)} placeholder="0.00" style={inputStyle} />
                    </label>
                    {showDirectCosts && (
                    <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                      <span>Monthly {directCostsLabel.toLowerCase()}</span>
                      <input type="number" step="0.01" min="0" value={tierDirectCosts} onChange={(e) => setTierDirectCosts(e.target.value)} style={inputStyle} />
                    </label>
                    )}
                    <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                      <span>Billing cadence</span>
                      <select value={tierInterval} onChange={(e) => setTierInterval(e.target.value)} style={inputStyle}>
                        <option value="1">Monthly</option>
                        <option value="2">Bi-monthly</option>
                        <option value="3">Quarterly</option>
                        <option value="6">Semi-annual</option>
                        <option value="12">Annual</option>
                      </select>
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                      <span>Billing timing</span>
                      <select value={tierTiming} onChange={(e) => setTierTiming(e.target.value)} style={inputStyle}>
                        <option value="upfront">Upfront</option>
                        <option value="in_month">In month</option>
                        <option value="arrears">In arrears</option>
                      </select>
                    </label>
                    <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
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
                        fontSize: "var(--pma-text-sm, 12.5px)",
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
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
              {pausedPeriods.length === 0 ? (
                <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b" }}>No paused months scheduled.</div>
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
                        fontSize: "var(--pma-text-sm, 12.5px)",
                        fontWeight: 600,
                      }}
                    >
                      <span>{formatYmShortLabel(p.periodYm)}</span>
                      {!isReadOnly && !isLegacyVar && (
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => runAction({ action: "set_pause_range", startYm: p.periodYm, endYm: p.periodYm, paused: false })}
                          style={{ border: "none", background: "transparent", color: "#0047AB", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, cursor: "pointer", padding: 0 }}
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
                  <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                    <span>From month</span>
                    <input type="month" value={pauseStartYm} onChange={(e) => setPauseStartYm(e.target.value)} style={inputStyle} />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                    <span>To month</span>
                    <input type="month" value={pauseEndYm} onChange={(e) => setPauseEndYm(e.target.value)} style={inputStyle} />
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569", flex: "1 1 160px" }}>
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
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 600,
                      cursor: saving ? "wait" : "pointer",
                    }}
                  >
                    Pause retainer months
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
