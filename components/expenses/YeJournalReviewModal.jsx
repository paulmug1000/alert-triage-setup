import React, { useState, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "../Spinner";
import { useModalEscape } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { useAppGlobals } from "../../hooks/useAppGlobals";
import { broadcastClientDataChanged } from "../../utils/clientDataSync";
import DepreciationTreatmentPanel from "./DepreciationTreatmentPanel";
import {
  addMonthsToYm,
  formatFyRangeLabel,
  formatYmShortLabel,
  normalizeDepreciationTreatmentConfig,
} from "../../utils/depreciationTreatmentHelpers";

const STATUS_BADGE = {
  pending: { label: "Held for review", bg: "#FEF3C7", color: "#92400E", border: "#FCD34D" },
  unreviewed: { label: "Unreviewed", bg: "#F1F5F9", color: "#475569", border: "#CBD5E1" },
  exclude: { label: "Ignored", bg: "#FEE2E2", color: "#991B1B", border: "#FCA5A5" },
  spread_fy: { label: "Spread across FY", bg: "#DBEAFE", color: "#1E40AF", border: "#93C5FD" },
  apply: { label: "Kept in month", bg: "#DCFCE7", color: "#166534", border: "#86EFAC" },
  non_operating_info: { label: "Outside operating expenses", bg: "#F8FAFC", color: "#64748B", border: "#E2E8F0" },
};

function fmtSignedMoney(amount, symbol = "£") {
  const n = Number(amount) || 0;
  const abs = Math.abs(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${n < 0 ? "-" : "+"}${symbol}${abs}`;
}

export default function YeJournalReviewModal({
  isOpen,
  onClose,
  clientId = "",
  clientName = "",
  currencySymbol = "£",
  focusPeriodYm = "",
  initialTab = "journals",
  openedFromAlert = false,
  originAlertKey = "",
  sessionId = "",
  isReadOnly = false,
  isSysAdmin = false,
  onSaved,
}) {
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const cleanErr = useCallback((msg) => (isSysAdmin ? String(msg ?? "") : sanitizeSpreadsheetTerms(String(msg ?? ""))), [isSysAdmin]);
  const { invalidateCachedClientData } = useAppGlobals() || {};
  const [activeTab, setActiveTab] = useState(initialTab === "depreciation" ? "depreciation" : "journals");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const [journals, setJournals] = useState([]);
  const [fyList, setFyList] = useState([]);
  const [depConfig, setDepConfig] = useState(() => normalizeDepreciationTreatmentConfig(null));
  const [selections, setSelections] = useState({});
  const [depShortcutByKey, setDepShortcutByKey] = useState({});
  const [depShortcutFutureByKey, setDepShortcutFutureByKey] = useState({});
  const [expandedNonOpByJournal, setExpandedNonOpByJournal] = useState({});
  const [showAllBoundaryMonths, setShowAllBoundaryMonths] = useState(false);
  const [hasUnsaved, setHasUnsaved] = useState(false);

  const loadSeqRef = useRef(0);
  const loadData = useCallback(async (scanLive = true) => {
    const reqSeq = ++loadSeqRef.current;
    if (!clientId && !clientName) return;
    setLoading(true);
    setError("");
    setWarning("");
    try {
      const qs = new URLSearchParams();
      if (clientId) qs.set("clientId", clientId);
      if (clientName) qs.set("clientName", clientName);
      if (scanLive) qs.set("scanLive", "true");
      const res = await fetch(`/api/pma/ye-journals?${qs.toString()}`);
      if (loadSeqRef.current !== reqSeq) return;
      if (res.status === 403 && scanLive) {
        const retryQs = new URLSearchParams();
        if (clientId) retryQs.set("clientId", clientId);
        if (clientName) retryQs.set("clientName", clientName);
        const retryRes = await fetch(`/api/pma/ye-journals?${retryQs.toString()}`);
        const retryData = await retryRes.json().catch(() => ({}));
        if (loadSeqRef.current !== reqSeq) return;
        if (!retryRes.ok || !retryData.success) {
          throw new Error(retryData.error || "Failed to load year-end journals.");
        }
        setJournals(Array.isArray(retryData.journals) ? retryData.journals : []);
        setFyList(Array.isArray(retryData.fyList) ? retryData.fyList : []);
        setDepConfig(normalizeDepreciationTreatmentConfig(retryData.depreciationTreatment));
        setWarning(cleanErr(retryData.warning || ""));
        const nextSelRetry = {};
        for (const j of retryData.journals || []) {
          for (const ln of j.lines || []) {
            if (!ln.isActionable) continue;
            nextSelRetry[`${j.periodYm}|${ln.lineKey}`] =
              !ln.treatment || ln.treatment === "pending" ? "apply" : ln.treatment;
          }
        }
        setSelections(nextSelRetry);
        setDepShortcutByKey({});
        setDepShortcutFutureByKey({});
        setExpandedNonOpByJournal({});
        setHasUnsaved(false);
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (loadSeqRef.current !== reqSeq) return;
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to load year-end journals.");
      }
      setJournals(Array.isArray(data.journals) ? data.journals : []);
      setFyList(Array.isArray(data.fyList) ? data.fyList : []);
      setDepConfig(normalizeDepreciationTreatmentConfig(data.depreciationTreatment));
      setWarning(cleanErr(data.warning || ""));

      const nextSel = {};
      for (const j of data.journals || []) {
        for (const ln of j.lines || []) {
          if (!ln.isActionable) continue;
          // Default unactioned (`pending` / empty) lines to `apply` ("Keep in month"); preserve previously saved decisions
          nextSel[`${j.periodYm}|${ln.lineKey}`] =
            !ln.treatment || ln.treatment === "pending" ? "apply" : ln.treatment;
        }
      }
      setSelections(nextSel);
      setDepShortcutByKey({});
      setDepShortcutFutureByKey({});
      setExpandedNonOpByJournal({});
      setHasUnsaved(false);
    } catch (err) {
      if (loadSeqRef.current !== reqSeq) return;
      setError(cleanErr(err?.message || "Failed to load year-end journals."));
    } finally {
      if (loadSeqRef.current === reqSeq) setLoading(false);
    }
  }, [clientId, clientName, cleanErr]);

  useEffect(() => {
    if (!isOpen) return;
    setJournals([]);
    setSelections({});
    setActiveTab(initialTab === "depreciation" ? "depreciation" : "journals");
    setShowAllBoundaryMonths(false);
    loadData(!isReadOnly);
  }, [isOpen, initialTab, focusPeriodYm, openedFromAlert, isReadOnly, loadData]);

  useModalEscape(Boolean(isOpen), onClose, {
    isSaving: saving,
    hasUnsavedChanges: hasUnsaved,
  });

  if (!isOpen || typeof document === "undefined") return null;

  const setLineTreatment = (periodYm, lineKey, value) => {
    setSelections((prev) => ({ ...prev, [`${periodYm}|${lineKey}`]: value }));
    setHasUnsaved(true);
  };

  const applyBulkToJournal = (journal, value) => {
    setSelections((prev) => {
      const next = { ...prev };
      for (const ln of journal.lines || []) {
        if (ln.isActionable) {
          next[`${journal.periodYm}|${ln.lineKey}`] = value;
        }
      }
      return next;
    });
    setHasUnsaved(true);
  };

  const invalidateClientExpensesCaches = () => {
    const targetRef = clientId ? { clientId, clientName } : clientName;
    if (typeof invalidateCachedClientData === "function" && targetRef) {
      invalidateCachedClientData(targetRef, [
        "expenses",
        "outgoings",
        "views",
        "cash",
        "performance",
        "dashboard",
        "nbtofind",
      ]);
    } else {
      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["expenses", "outgoings", "views", "cash", "performance"],
        source: "ye_journals",
      });
    }
  };

  const handleSaveJournals = async () => {
    if (isReadOnly) return;
    setSaving(true);
    setError("");
    try {
      const decisions = [];
      let nextDepCfg = null;

      for (const j of displayedJournals) {
        for (const ln of j.lines || []) {
          if (!ln.isActionable) continue;
          const k = `${j.periodYm}|${ln.lineKey}`;
          const rawChosen = selections[k] || ln.treatment || "apply";
          const chosen = rawChosen === "pending" ? "apply" : rawChosen;
          decisions.push({
            periodYm: j.periodYm,
            fyStartYm: j.fyStartYm,
            periodRole: j.periodRole,
            journalId: j.journalId,
            lineKey: ln.lineKey,
            docNumber: j.docNumber,
            txnDate: j.txnDate,
            narration: j.narration,
            lineDescription: ln.lineDescription,
            accountName: ln.accountName,
            normalizedAccount: ln.normalizedAccount,
            signedNetAmount: ln.signedNetAmount,
            vatAmount: ln.vatAmount,
            isAdjusting: j.isAdjusting,
            treatment: chosen,
          });

          if (depShortcutByKey[k] && ln.plBucket === "depreciation" && Number(ln.signedNetAmount) > 0) {
            const monthlyAmt = Math.round((Number(ln.signedNetAmount) / 12) * 100) / 100;
            const nextFyStartYm = addMonthsToYm(j.fyStartYm, 12);
            const applyFuture = Boolean(depShortcutFutureByKey[k]);
            const base = nextDepCfg || normalizeDepreciationTreatmentConfig(depConfig);
            const nextByFy = { ...(base.byFyStartYm || {}) };
            if (nextFyStartYm) {
              nextByFy[nextFyStartYm] = { mode: "fixed_per_month", monthlyAmount: monthlyAmt };
            }
            if (applyFuture) {
              for (const fy of fyList) {
                if (fy.fyStartYm >= nextFyStartYm) {
                  nextByFy[fy.fyStartYm] = { mode: "fixed_per_month", monthlyAmount: monthlyAmt };
                }
              }
            }
            nextDepCfg = { ...base, byFyStartYm: nextByFy };
          }
        }
      }

      const res = await fetch("/api/pma/ye-journals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_journal_treatments",
          ...(clientId ? { clientId } : {}),
          clientName,
          decisions,
          ...(nextDepCfg ? { depreciationTreatment: nextDepCfg } : {}),
          openedFromAlert: Boolean(openedFromAlert),
          ...(originAlertKey ? { originAlertKey } : {}),
          ...(sessionId ? { sessionId } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to save journal treatments.");
      }
      invalidateClientExpensesCaches();
      setHasUnsaved(false);
      if (typeof onSaved === "function") onSaved(data);
      onClose();
    } catch (err) {
      setError(cleanErr(err?.message || "Failed to save journal treatments."));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveDepreciation = async () => {
    if (isReadOnly) return;
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/api/pma/ye-journals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_depreciation_treatment",
          ...(clientId ? { clientId } : {}),
          clientName,
          depreciationTreatment: depConfig,
          openedFromAlert: Boolean(openedFromAlert),
          ...(originAlertKey ? { originAlertKey } : {}),
          ...(sessionId ? { sessionId } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to save depreciation treatment.");
      }
      invalidateClientExpensesCaches();
      setHasUnsaved(false);
      if (typeof onSaved === "function") onSaved(data);
      onClose();
    } catch (err) {
      setError(cleanErr(err?.message || "Failed to save depreciation treatment."));
    } finally {
      setSaving(false);
    }
  };

  // Detect any positive depreciation line in latest year-end journal as suggested monthly estimate
  let suggestedDepMonthly = 0;
  let suggestedDepLabel = "";
  for (const j of journals) {
    const depLn = (j.lines || []).find((l) => l.plBucket === "depreciation" && Number(l.signedNetAmount) > 0);
    if (depLn) {
      suggestedDepMonthly = Math.round((Number(depLn.signedNetAmount) / 12) * 100) / 100;
      suggestedDepLabel = `Derived from ${formatYmShortLabel(j.periodYm)} manual journal depreciation (${currencySymbol}${Number(depLn.signedNetAmount).toFixed(2)} ÷ 12).`;
      break;
    }
  }

  const orderedJournals = focusPeriodYm
    ? [...journals].sort((a, b) => {
        if (a.periodYm === focusPeriodYm && b.periodYm !== focusPeriodYm) return -1;
        if (b.periodYm === focusPeriodYm && a.periodYm !== focusPeriodYm) return 1;
        return b.periodYm.localeCompare(a.periodYm);
      })
    : journals;
  const visibleJournals = orderedJournals.filter((j) =>
    (j.lines || []).some((ln) => ln.isActionable)
  );
  const isAlertScopedCapable = Boolean(
    openedFromAlert &&
    focusPeriodYm &&
    visibleJournals.some((j) => j.periodYm === focusPeriodYm)
  );
  const otherBoundaryJournals = isAlertScopedCapable
    ? visibleJournals.filter((j) => j.periodYm !== focusPeriodYm)
    : [];
  const displayedJournals = isAlertScopedCapable && !showAllBoundaryMonths
    ? visibleJournals.filter((j) => j.periodYm === focusPeriodYm)
    : visibleJournals;

  const otherMonthLabels = [...new Set(otherBoundaryJournals.map((j) => formatYmShortLabel(j.periodYm)))];
  const otherPendingCount = otherBoundaryJournals.reduce(
    (sum, j) => sum + (j.lines || []).filter((ln) => ln.isActionable && ln.uiStatus === "pending").length,
    0
  );

  // Recommendation summary across currently displayed journals
  const recommendedCounts = { apply: 0, spread_fy: 0, exclude: 0 };
  let totalRecommendedLines = 0;
  let differFromRecommendedCount = 0;
  for (const j of displayedJournals) {
    for (const ln of j.lines || []) {
      if (!ln.isActionable || !ln.recommendedTreatment) continue;
      if (recommendedCounts[ln.recommendedTreatment] !== undefined) {
        recommendedCounts[ln.recommendedTreatment]++;
      }
      totalRecommendedLines++;
      const k = `${j.periodYm}|${ln.lineKey}`;
      const rawChoice = selections[k] || ln.treatment || "apply";
      const curChoice = rawChoice === "pending" ? "apply" : rawChoice;
      if (curChoice !== ln.recommendedTreatment) {
        differFromRecommendedCount++;
      }
    }
  }

  const applyRecommendedToDisplayed = () => {
    setSelections((prev) => {
      const next = { ...prev };
      for (const j of displayedJournals) {
        for (const ln of j.lines || []) {
          if (ln.isActionable && ln.recommendedTreatment) {
            next[`${j.periodYm}|${ln.lineKey}`] = ln.recommendedTreatment;
          }
        }
      }
      return next;
    });
    setHasUnsaved(true);
  };

  const buildRecommendationSummaryText = () => {
    const parts = [];
    if (recommendedCounts.spread_fy > 0) {
      parts.push(`spread ${recommendedCounts.spread_fy} line${recommendedCounts.spread_fy === 1 ? "" : "s"} across FY`);
    }
    if (recommendedCounts.exclude > 0) {
      parts.push(`ignore ${recommendedCounts.exclude} reversing line${recommendedCounts.exclude === 1 ? "" : "s"}`);
    }
    if (recommendedCounts.apply > 0) {
      parts.push(
        totalRecommendedLines === recommendedCounts.apply
          ? `keep all ${recommendedCounts.apply} line${recommendedCounts.apply === 1 ? "" : "s"} in month`
          : `keep ${recommendedCounts.apply} line${recommendedCounts.apply === 1 ? "" : "s"} in month`
      );
    }
    if (parts.length === 0) return "";
    const joined = parts.length === 1
      ? parts[0]
      : parts.length === 2
        ? `${parts[0]} and ${parts[1]}`
        : `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
    const sentence = joined.charAt(0).toUpperCase() + joined.slice(1);
    return totalRecommendedLines === recommendedCounts.apply
      ? `Suggested action: ${sentence} — entries match recurring monthly releases or single-month items.`
      : `Suggested action: ${sentence} based on journal history and monthly patterns.`;
  };

  return createPortal(
    <div
      style={{
        position: "fixed",
        inset: 0,
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
        backgroundColor: "rgba(15, 23, 42, 0.6)",
        backdropFilter: "blur(3px)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 10050,
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div
        onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
        style={{
          background: "#FFFFFF",
          borderRadius: "12px",
          width: "100%",
          maxWidth: "960px",
          maxHeight: mobileViewport ? "100%" : "min(90dvh, 100%)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 20px 50px rgba(15, 23, 42, 0.25)",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: "16px 20px",
            borderBottom: "1px solid #E2E8F0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-xl, 17px)", fontWeight: 700, color: "#0F172A" }}>
              Year-end journals &amp; depreciation
            </h3>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748B", marginTop: "2px" }}>
              {clientName} — Manage manual journals in the final month of each financial year and reversals in month 1.
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            style={{
              border: "none",
              background: "transparent",
              fontSize: "20px",
              color: "#64748B",
              cursor: saving ? "not-allowed" : "pointer",
              padding: "4px 8px",
            }}
            aria-label="Close modal"
          >
            ×
          </button>
        </div>

        {/* Tabs */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            padding: "0 20px",
            borderBottom: "1px solid #E2E8F0",
            background: "#F8FAFC",
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", gap: "4px" }}>
            {[
              { id: "journals", label: `Manual journals (${displayedJournals.length})` },
              { id: "depreciation", label: "Depreciation treatment" },
            ].map((t) => {
              const active = activeTab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setActiveTab(t.id)}
                  style={{
                    padding: "10px 14px",
                    border: "none",
                    borderBottom: active ? "2px solid #023f98" : "2px solid transparent",
                    background: "transparent",
                    color: active ? "#023f98" : "#475569",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: active ? 700 : 600,
                    cursor: "pointer",
                  }}
                >
                  {t.label}
                </button>
              );
            })}
          </div>
          {activeTab === "journals" && (
            <button
              type="button"
              disabled={loading || saving}
              onClick={() => loadData(true)}
              style={{
                padding: "5px 10px",
                borderRadius: "6px",
                border: "1px solid #CBD5E1",
                background: "#FFFFFF",
                color: "#334155",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: loading || saving ? "not-allowed" : "pointer",
                margin: "6px 0",
              }}
            >
              {loading ? "Refreshing..." : "Refresh from accounting"}
            </button>
          )}
        </div>

        {/* Body */}
        <div style={{ padding: "18px 20px", overflowY: "auto", flex: "1 1 auto", minHeight: 0 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
          {error && (
            <div style={{ padding: "10px 12px", borderRadius: "8px", background: "#FEF2F2", border: "1px solid #FECACA", color: "#991B1B", fontSize: "var(--pma-text-sm, 12px)" }}>
              {error}
            </div>
          )}
          {warning && (
            <div style={{ padding: "10px 12px", borderRadius: "8px", background: "#FFFBEB", border: "1px solid #FDE68A", color: "#92400E", fontSize: "var(--pma-text-sm, 12px)" }}>
              {warning}
            </div>
          )}

          {loading ? (
            <div style={{ padding: "48px 16px", textAlign: "center", color: "#64748B", fontSize: "var(--pma-text-base, 13px)", display: "flex", flexDirection: "column", alignItems: "center", gap: "10px" }}>
              <Spinner size={24} color="#023f98" />
              <span>Checking year-end and start-of-year manual journals...</span>
            </div>
          ) : activeTab === "depreciation" ? (
            <DepreciationTreatmentPanel
              value={depConfig}
              onChange={(nextCfg) => {
                setDepConfig(nextCfg);
                setHasUnsaved(true);
              }}
              fyList={fyList}
              currencySymbol={currencySymbol}
              suggestedMonthlyAmount={suggestedDepMonthly}
              suggestedSourceLabel={suggestedDepLabel}
              defaultExpandedFyOverrides
              disabled={saving}
            />
          ) : displayedJournals.length === 0 ? (
            <div style={{ padding: "36px 20px", textAlign: "center", background: "#F8FAFC", borderRadius: "10px", border: "1px solid #E2E8F0", color: "#475569", fontSize: "var(--pma-text-base, 13px)" }}>
              No manual journals affecting operating expenses were found in the final month or opening month of this client&apos;s financial years.
            </div>
          ) : (
            <>
              {isAlertScopedCapable && otherBoundaryJournals.length > 0 && (
                <div
                  style={{
                    padding: "10px 14px",
                    borderRadius: "8px",
                    background: "#F8FAFC",
                    border: "1px solid #CBD5E1",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "12px",
                    flexWrap: "wrap",
                    fontSize: "var(--pma-text-sm, 12px)",
                    color: "#334155",
                    flexShrink: 0,
                  }}
                >
                  <span>
                    {showAllBoundaryMonths
                      ? "Showing all financial-year boundary months."
                      : `Showing ${formatYmShortLabel(focusPeriodYm)} journals from this alert.${
                          otherPendingCount > 0
                            ? ` (${otherPendingCount} held line${otherPendingCount === 1 ? "" : "s"} also pending in ${otherMonthLabels.join(", ")}.)`
                            : ""
                        }`}
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowAllBoundaryMonths((prev) => !prev)}
                    style={{
                      padding: "4px 10px",
                      borderRadius: "6px",
                      border: "1px solid #CBD5E1",
                      background: "#FFFFFF",
                      color: "#023f98",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    {showAllBoundaryMonths
                      ? `Show ${formatYmShortLabel(focusPeriodYm)} only`
                      : `Show ${otherBoundaryJournals.length} journal${otherBoundaryJournals.length === 1 ? "" : "s"} in other boundary months (${otherMonthLabels.join(", ")})`}
                  </button>
                </div>
              )}

              {totalRecommendedLines > 0 && (
                <div
                  style={{
                    padding: "10px 14px",
                    borderRadius: "8px",
                    background: "#EFF6FF",
                    border: "1px solid #BFDBFE",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "12px",
                    flexWrap: "wrap",
                    fontSize: "var(--pma-text-sm, 12px)",
                    color: "#1E3A8A",
                    flexShrink: 0,
                  }}
                >
                  <span>{buildRecommendationSummaryText()}</span>
                  {differFromRecommendedCount > 0 && (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={applyRecommendedToDisplayed}
                      style={{
                        padding: "4px 10px",
                        borderRadius: "6px",
                        border: "1px solid #93C5FD",
                        background: "#FFFFFF",
                        color: "#1D4ED8",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        cursor: saving ? "not-allowed" : "pointer",
                      }}
                    >
                      Apply suggested actions
                    </button>
                  )}
                </div>
              )}

              {displayedJournals.map((j) => {
              const roleLabel = j.periodRole === "fy_start_reverse"
                ? "Start of financial year (reversals)"
                : "End of financial year";
              const nextFyStartYm = addMonthsToYm(j.fyStartYm, 12);
              const nextFyLabel = nextFyStartYm ? formatFyRangeLabel(nextFyStartYm) : "";
              const jCardKey = `${j.periodYm}|${j.journalId}`;
              const actionableLines = (j.lines || []).filter((ln) => ln.isActionable);
              const nonActionableLines = (j.lines || []).filter((ln) => !ln.isActionable);
              const isNonOpOpen = Boolean(expandedNonOpByJournal[jCardKey]);

              const renderLineRow = (ln) => {
                const k = `${j.periodYm}|${ln.lineKey}`;
                const rawChoice = selections[k] || ln.treatment || "apply";
                const curChoice = rawChoice === "pending" ? "apply" : rawChoice;
                const badge = STATUS_BADGE[ln.uiStatus] || STATUS_BADGE.unreviewed;
                const isPosDep = ln.plBucket === "depreciation" && Number(ln.signedNetAmount) > 0 && Boolean(nextFyStartYm);
                const monthlyDepPreview = isPosDep ? (Math.round((Number(ln.signedNetAmount) / 12) * 100) / 100).toFixed(2) : "";

                return (
                  <div
                    key={ln.lineKey}
                    style={{
                      padding: "10px 14px",
                      borderBottom: "1px solid #F1F5F9",
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                      background: ln.isActionable ? "#FFFFFF" : "#FAFAFA",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
                      <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                        <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, color: "#1E293B", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          <span>{ln.accountName}</span>
                          <span
                            style={{
                              fontSize: "var(--pma-text-2xs, 10px)",
                              fontWeight: 700,
                              padding: "1px 6px",
                              borderRadius: "999px",
                              background: badge.bg,
                              color: badge.color,
                              border: `1px solid ${badge.border}`,
                            }}
                          >
                            {badge.label}
                          </span>
                        </div>
                        {ln.lineDescription && (
                          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", marginTop: "2px" }}>
                            {ln.lineDescription}
                          </div>
                        )}
                        {ln.isActionable && ln.recommendedTreatment && (() => {
                          const recBadge = ln.recommendedTreatment === "spread_fy"
                            ? {
                                label: `Suggested: Spread 1/12 across ${j.fyRangeLabel || "FY"}`,
                                bg: "#DBEAFE",
                                color: "#1E40AF",
                                border: "#93C5FD",
                              }
                            : ln.recommendedTreatment === "exclude"
                              ? {
                                  label: "Suggested: Ignore line",
                                  bg: "#FEE2E2",
                                  color: "#991B1B",
                                  border: "#FCA5A5",
                                }
                              : {
                                  label: `Suggested: Keep in ${formatYmShortLabel(j.periodYm)}`,
                                  bg: "#DCFCE7",
                                  color: "#166534",
                                  border: "#86EFAC",
                                };
                          return (
                            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", marginTop: "4px", fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>
                              <span
                                style={{
                                  fontSize: "var(--pma-text-2xs, 10px)",
                                  fontWeight: 700,
                                  padding: "1px 6px",
                                  borderRadius: "999px",
                                  background: recBadge.bg,
                                  color: recBadge.color,
                                  border: `1px solid ${recBadge.border}`,
                                }}
                              >
                                {recBadge.label}
                              </span>
                              {ln.recommendationReason && (
                                <span>{ln.recommendationReason}</span>
                              )}
                              {curChoice !== ln.recommendedTreatment && (
                                <button
                                  type="button"
                                  disabled={saving}
                                  onClick={() => setLineTreatment(j.periodYm, ln.lineKey, ln.recommendedTreatment)}
                                  style={{
                                    border: "none",
                                    background: "transparent",
                                    padding: 0,
                                    color: "#023f98",
                                    fontSize: "var(--pma-text-xs, 11px)",
                                    fontWeight: 600,
                                    textDecoration: "underline",
                                    cursor: saving ? "not-allowed" : "pointer",
                                  }}
                                >
                                  Use suggestion
                                </button>
                              )}
                            </div>
                          );
                        })()}
                      </div>

                      <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: Number(ln.signedNetAmount) < 0 ? "#047857" : "#0F172A", minWidth: "95px", textAlign: "right" }}>
                        {fmtSignedMoney(ln.signedNetAmount, currencySymbol)}
                      </div>

                      <div style={{ minWidth: "255px", textAlign: "right" }}>
                        {ln.isActionable ? (
                          <>
                            <select
                              disabled={saving}
                              value={curChoice}
                              onChange={(e) => setLineTreatment(j.periodYm, ln.lineKey, e.target.value)}
                              style={{
                                width: "100%",
                                padding: "5px 8px",
                                borderRadius: "6px",
                                border: "1px solid #CBD5E1",
                                fontSize: "var(--pma-text-sm, 12px)",
                                fontWeight: 600,
                                color: "#0F172A",
                                background: "#FFFFFF",
                              }}
                            >
                              <option value="apply">Keep in month ({formatYmShortLabel(j.periodYm)})</option>
                              <option value="spread_fy">Spread 1/12 across {j.fyRangeLabel || "FY"}</option>
                              <option value="exclude">Ignore line</option>
                            </select>
                            {curChoice === "spread_fy" && j.fyRangeLabel && (
                              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#1E40AF", marginTop: "3px" }}>
                                Spreads {fmtSignedMoney(Math.round((Number(ln.signedNetAmount) / 12) * 100) / 100, currencySymbol)}/mo across {j.fyRangeLabel}
                              </div>
                            )}
                          </>
                        ) : (
                          <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", fontStyle: "italic" }}>
                            Managed outside operating expenses
                          </span>
                        )}
                      </div>
                    </div>

                    {isPosDep && (
                      <div
                        style={{
                          marginTop: "2px",
                          padding: "8px 10px",
                          borderRadius: "6px",
                          background: "#EFF6FF",
                          border: "1px solid #BFDBFE",
                          display: "flex",
                          flexDirection: "column",
                          gap: "4px",
                          fontSize: "var(--pma-text-sm, 12px)",
                          color: "#1E3A8A",
                        }}
                      >
                        <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer", fontWeight: 600 }}>
                          <input
                            type="checkbox"
                            checked={Boolean(depShortcutByKey[k])}
                            onChange={(e) => {
                              setDepShortcutByKey((prev) => ({ ...prev, [k]: e.target.checked }));
                              setHasUnsaved(true);
                            }}
                          />
                          <span>
                            Also set fixed monthly depreciation of {currencySymbol}{monthlyDepPreview}/mo (1/12 of {currencySymbol}{Number(ln.signedNetAmount).toFixed(2)}) for next financial year ({nextFyLabel})
                          </span>
                        </label>
                        {depShortcutByKey[k] && (
                          <label style={{ display: "flex", alignItems: "center", gap: "8px", marginLeft: "22px", cursor: "pointer", fontSize: "var(--pma-text-xs, 11px)", color: "#1D4ED8" }}>
                            <input
                              type="checkbox"
                              checked={Boolean(depShortcutFutureByKey[k])}
                              onChange={(e) => setDepShortcutFutureByKey((prev) => ({ ...prev, [k]: e.target.checked }))}
                            />
                            <span>Also apply to future financial years</span>
                          </label>
                        )}
                      </div>
                    )}
                  </div>
                );
              };

              return (
                <div
                  key={jCardKey}
                  style={{
                    border: "1px solid #E2E8F0",
                    borderRadius: "10px",
                    overflow: "hidden",
                    flexShrink: 0,
                  }}
                >
                  <div
                    style={{
                      padding: "10px 14px",
                      background: "#F1F5F9",
                      borderBottom: "1px solid #E2E8F0",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: "10px",
                    }}
                  >
                    <div>
                      <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0F172A", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        <span>{formatYmShortLabel(j.periodYm)} — {j.docNumber || j.journalId}</span>
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, padding: "2px 7px", borderRadius: "999px", background: "#E2E8F0", color: "#334155" }}>
                          {roleLabel}
                        </span>
                        {j.fyRangeLabel && (
                          <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, padding: "2px 7px", borderRadius: "999px", background: "#EEF2FF", color: "#3730A3", border: "1px solid #C7D2FE" }}>
                            Spread target FY: {j.fyRangeLabel}
                          </span>
                        )}
                        {j.isAdjusting && (
                          <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, padding: "2px 7px", borderRadius: "999px", background: "#FEF3C7", color: "#92400E" }}>
                            Adjusting journal
                          </span>
                        )}
                      </div>
                      <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748B", marginTop: "2px" }}>
                        {j.txnDate ? `${j.txnDate} · ` : ""}{j.narration || "Manual journal"} ({j.fyRangeLabel})
                      </div>
                    </div>

                    <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                      {[
                        { val: "apply", label: "Keep all in month" },
                        { val: "spread_fy", label: "Spread all across FY" },
                        { val: "exclude", label: "Ignore all lines" },
                      ].map((b) => (
                        <button
                          key={b.val}
                          type="button"
                          disabled={saving}
                          title={b.val === "spread_fy" && j.fyRangeLabel ? `Spread 1/12 across ${j.fyRangeLabel}` : undefined}
                          onClick={() => applyBulkToJournal(j, b.val)}
                          style={{
                            padding: "4px 8px",
                            borderRadius: "5px",
                            border: "1px solid #CBD5E1",
                            background: "#FFFFFF",
                            color: "#334155",
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: 600,
                            cursor: saving ? "not-allowed" : "pointer",
                          }}
                        >
                          {b.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div style={{ display: "flex", flexDirection: "column" }}>
                    {actionableLines.map(renderLineRow)}

                    {nonActionableLines.length > 0 && (
                      <>
                        <div
                          style={{
                            padding: "8px 14px",
                            background: "#F8FAFC",
                            borderTop: actionableLines.length > 0 ? "1px solid #E2E8F0" : "none",
                          }}
                        >
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedNonOpByJournal((prev) => ({
                                ...prev,
                                [jCardKey]: !prev[jCardKey],
                              }))
                            }
                            style={{
                              border: "none",
                              background: "transparent",
                              padding: 0,
                              color: "#475569",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 600,
                              cursor: "pointer",
                            }}
                          >
                            {isNonOpOpen ? "Hide" : "Show"} {nonActionableLines.length} non-operating or balance-sheet balancing line{nonActionableLines.length === 1 ? "" : "s"}
                          </button>
                        </div>
                        {isNonOpOpen && nonActionableLines.map(renderLineRow)}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
            </>
          )}
          </div>
        </div>

        {/* Footer */}
        <div
          style={{
            padding: "14px 20px",
            borderTop: "1px solid #E2E8F0",
            background: "#F8FAFC",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
          }}
        >
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748B" }}>
            {(depConfig?.defaultMode === "fixed_per_month" ||
              Object.values(depConfig?.byFyStartYm || {}).some((v) => v?.mode === "fixed_per_month")) &&
            journals.some((j) =>
              (j.lines || []).some(
                (l) =>
                  l.plBucket === "depreciation" &&
                  (selections[`${j.periodYm}|${l.lineKey}`] || l.treatment) === "spread_fy"
              )
            )
              ? "Note: fixed monthly depreciation is active and overrides spread-FY depreciation journal lines in expenses."
              : "Changes update expenses, forecasts, and cross-check automatically."}
          </div>
          <div style={{ display: "flex", gap: "10px" }}>
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              style={{
                padding: "8px 14px",
                borderRadius: "6px",
                border: "1px solid #CBD5E1",
                background: "#FFFFFF",
                color: "#334155",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: 600,
                cursor: saving ? "not-allowed" : "pointer",
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={isReadOnly || loading || saving || (activeTab === "journals" && displayedJournals.length === 0)}
              onClick={activeTab === "depreciation" ? handleSaveDepreciation : handleSaveJournals}
              style={{
                padding: "8px 18px",
                borderRadius: "6px",
                border: "none",
                background: isReadOnly ? "#94a3b8" : "#023f98",
                color: "#FFFFFF",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: 700,
                cursor: (isReadOnly || loading || saving || (activeTab === "journals" && displayedJournals.length === 0)) ? "not-allowed" : "pointer",
                opacity: (isReadOnly || (activeTab === "journals" && displayedJournals.length === 0)) ? 0.6 : 1,
                display: "inline-flex",
                alignItems: "center",
                gap: "8px",
              }}
            >
              {saving && <Spinner size={14} color="#FFFFFF" />}
              <span>
                {saving
                  ? "Saving..."
                  : activeTab === "depreciation"
                    ? "Save depreciation treatment"
                    : "Save & resync expenses"}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
