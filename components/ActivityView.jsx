import React, { useEffect, useMemo, useRef, useState } from "react";
import Spinner from "./Spinner";
import Skeleton, { PmaActivitySkeleton } from "./Skeleton";
import { useActivity } from "../hooks/useActivity";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { formatClientNameDisplay } from "../utils/noClientNameHelpers";
import {
  ACTIVITY_EVENT_TYPE_OPTIONS,
  buildAdminActivityMatcher,
  classifyActivityEventType,
  isAdminActivityEvent,
  matchesActivityEventType,
} from "../utils/activityEventTypes";

/**
 * CardScrollContainer:
 * Solves the "scroll trap" by using an 800ms hover-intent timer.
 * - While cursor is moving across cards: overflow is hidden so mousewheel scrolls page unimpeded.
 * - If cursor pauses over card >= 800ms: activates inner scroll.
 * - Clicking inside card activates immediately.
 * - overscrollBehavior: auto ensures no trapped scroll lock at top or bottom.
 */
function CardScrollContainer({ children, hasEvents }) {
  const [isActive, setIsActive] = useState(false);
  const hoverTimerRef = useRef(null);

  const handleMouseEnter = () => {
    if (!hasEvents) return;
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = setTimeout(() => {
      setIsActive(true);
    }, 800);
  };

  const handleMouseLeave = () => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    setIsActive(false);
  };

  const handleClick = () => {
    if (!hasEvents) return;
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    setIsActive(true);
  };

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    };
  }, []);

  return (
    <div
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onClick={handleClick}
      style={{
        maxHeight: "360px",
        overflowY: isActive ? "auto" : "hidden",
        overscrollBehavior: "auto",
        flex: 1,
        position: "relative"
      }}
    >
      {children}
    </div>
  );
}

export default function ActivityView({
  allOutgoingsClients = [],
  styles,
  isAdmin = false,
  user,
  managedClient,
  onClearManagedClient
}) {
  const effectiveIsAdmin = Boolean(!user?.isReadOnly && (isAdmin || user?.isAdmin || user?.role === "Admin"));
  const canViewSalaryActivity = Boolean(
    effectiveIsAdmin ||
    (user && user.role === "ClientManager") ||
    (user && !user.isSenior && !String(user.role || "").toLowerCase().includes("senior"))
  );
  const {
    activityData,
    selectedClient,
    setSelectedClient,
    includeRoutine,
    setIncludeRoutine,
    excludeAdmin,
    setExcludeAdmin,
    selectedEventType,
    setSelectedEventType,
    isLoading,
    isRefreshing,
    error,
    expandedEvents,
    toggleExpand,
    loadActivity
  } = useActivity(allOutgoingsClients);

  const fallbackAdminMatcher = useMemo(
    () => (effectiveIsAdmin && user ? buildAdminActivityMatcher([user]) : null),
    [effectiveIsAdmin, user]
  );
  const isEventAdminActivity = (ev) => {
    if (typeof ev?.isAdminActivity === "boolean") return ev.isAdminActivity;
    return isAdminActivityEvent(ev, fallbackAdminMatcher);
  };
  const matchesAdminFilter = (ev) => {
    if (!effectiveIsAdmin || !excludeAdmin) return true;
    return !isEventAdminActivity(ev);
  };

  const visibleEventTypeOptions = canViewSalaryActivity
    ? ACTIVITY_EVENT_TYPE_OPTIONS
    : ACTIVITY_EVENT_TYPE_OPTIONS.filter((opt) => opt.value !== "salaries");
  const activeEventTypeOption =
    visibleEventTypeOptions.find((opt) => opt.value === selectedEventType) ||
    visibleEventTypeOptions[0];

  // Auto-filter by managedClient when in manage mode
  useEffect(() => {
    if (managedClient?.clientName) {
      setSelectedClient(managedClient.clientName);
      loadActivity({
        clientName: managedClient.clientName,
        includeRoutine,
        eventType: selectedEventType,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [managedClient]);

  // Instant load: On mount, load cached activity immediately and revalidate in the background.
  // Users can click "Refresh" anytime to force a fresh Supabase reload.
  const revalidatedRef = useRef(false);
  useEffect(() => {
    if (!revalidatedRef.current && !managedClient?.clientName) {
      revalidatedRef.current = true;
      loadActivity({ forceRefresh: false });
    }
  }, [loadActivity, managedClient?.clientName]);

  // Handle client change
  const handleClientChange = (e) => {
    const val = e.target.value;
    setSelectedClient(val);
    loadActivity({ clientName: val, includeRoutine, eventType: selectedEventType });
  };

  // Handle routine toggle
  const handleRoutineToggle = (e) => {
    const checked = e.target.checked;
    setIncludeRoutine(checked);
    loadActivity({ clientName: selectedClient, includeRoutine: checked, eventType: selectedEventType });
  };

  // Handle exclude-admin toggle (admin-only, instant client-side filter over server-tagged events)
  const handleExcludeAdminToggle = (e) => {
    setExcludeAdmin(Boolean(e.target.checked));
  };

  // Handle event type filter change
  const handleEventTypeChange = (nextType) => {
    const clean = String(nextType || "all").trim().toLowerCase() || "all";
    setSelectedEventType(clean);
    loadActivity({
      clientName: selectedClient,
      includeRoutine,
      eventType: clean,
      forceRefresh: false,
    });
  };

  // Format last synced time from actual data timestamp
  const formatCachedTime = (isoString) => {
    if (!isoString) return null;
    const d = new Date(isoString);
    if (isNaN(d.getTime())) return null;
    const now = new Date();
    const isToday = d.toDateString() === now.toDateString();
    const timeStr = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
    if (isToday) return `Today ${timeStr}`;
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (d.toDateString() === yesterday.toDateString()) return `Yesterday ${timeStr}`;
    const dayMonth = d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
    return `${dayMonth}, ${timeStr}`;
  };

  const lastRefreshStr = formatCachedTime(activityData.cachedAt);

  // Helper for normalizing action badge text to concise labels (e.g., "New", "Updated", "Paid")
  const getActionBadgeLabel = (text = "", defaultLabel = "Updated") => {
    const t = String(text).toLowerCase();
    if (t.includes("new")) return "New";
    if (t.includes("paid")) return "Paid";
    if (t.includes("gap")) return "Gap";
    if (t.includes("match")) return "Matched";
    if (t.includes("vat")) return "VAT updated";
    if (t.includes("overdue")) return "Overdue";
    if (t.includes("manual")) return "Manual";
    if (t.includes("date")) return "Date moved";
    if (t.includes("update") || t.includes("adjust") || t.includes("import")) return "Updated";
    return text || defaultLabel;
  };

  // Helper for action badge colors
  const getActionBadgeStyle = (actionType = "", text = "") => {
    const t = (text + " " + actionType).toLowerCase();
    if (t.includes("paid")) {
      return { bg: "#dcfce7", color: "#166534", border: "#bbf7d0" };
    }
    if (t.includes("overdue") || t.includes("sent (was")) {
      return { bg: "#fee2e2", color: "#991b1b", border: "#fecaca" };
    }
    if (t.includes("new")) {
      return { bg: "#e0f2fe", color: "#0369a1", border: "#bae6fd" };
    }
    if (t.includes("vat")) {
      return { bg: "#e0e7ff", color: "#3730a3", border: "#c7d2fe" };
    }
    if (t.includes("match") || t.includes("created")) {
      return { bg: "#f0fdf4", color: "#15803d", border: "#bbf7d0" };
    }
    if (t.includes("manual") || t.includes("date")) {
      return { bg: "#fef3c7", color: "#92400e", border: "#fde68a" };
    }
    return { bg: "#f3e8ff", color: "#6b21a8", border: "#e9d5ff" };
  };

  const formatCategory = (cat = "") => {
    const c = String(cat).trim();
    if (!c) return "";
    const upper = c.toUpperCase();
    if (upper === "CRM") return "CRM";
    if (upper === "EOM") return "EoM";
    if (upper === "PMA") return "PMA";
    if (upper === "AUTH") return "Auth";
    if (upper === "PORTAL") return "Portal";
    if (upper === "SECURITY") return "Security";
    if (upper === "SESSION") return "Session";
    if (upper === "CASH_RECON") return "Cash recon";
    if (upper === "CROSS_CHECK") return "Cross-check";
    return c.charAt(0).toUpperCase() + c.slice(1).toLowerCase();
  };

  // Render Category Badge:
  // - Description: "Invoices (auto)", "Invoices (PMA)", "Job (user)", etc.
  // - Exact spreadsheet highlight colours based on activity type (consistent across sources):
  //     Invoices: Soft mint green (#e6f4ea)
  //     Expenses / Outgoings / Vendors: Soft pink/peach (#feebeb)
  //     CRM: Soft periwinkle/blue (#e8f0fe)
  //     Job: Soft yellow/amber (#fef3c7)
  //     Retainers: Soft purple (#f3e8ff)
  //     EoM: Soft teal/cyan (#e0f2fe)
  //     Triage / Alerts: Soft orange/coral (#ffedd5)
  //     System / Other: Neutral slate (#f1f5f9)
  // - Text colour: Always black (#000000)
  const renderBadge = (ev) => {
    const catUpper = String(ev.category || "").toUpperCase();
    let bg = "#f1f5f9";
    let border = "#e2e8f0";

    if (catUpper === "AUTH" || catUpper === "PORTAL" || catUpper === "SECURITY" || catUpper === "SESSION") {
      bg = "#e0f2fe";
      border = "#7dd3fc";
    } else if (catUpper === "INVOICES") {
      bg = "#e6f4ea";
      border = "#ceead6";
    } else if (catUpper === "CRM") {
      bg = "#e8f0fe";
      border = "#d2e3fc";
    } else if (catUpper === "EXPENSES" || catUpper === "OUTGOINGS" || catUpper === "VENDORS" || catUpper === "CONTRACTORS") {
      bg = "#feebeb";
      border = "#fad2cf";
    } else if (catUpper === "JOB" || catUpper === "JOBS" || catUpper === "SALARIES") {
      bg = "#fef3c7";
      border = "#fde68a";
    } else if (catUpper === "RETAINER" || catUpper === "RETAINERS") {
      bg = "#f3e8ff";
      border = "#e9d5ff";
    } else if (catUpper === "EOM") {
      bg = "#e0f2fe";
      border = "#bae6fd";
    } else if (catUpper === "TRIAGE" || catUpper === "ALERTS") {
      bg = "#ffedd5";
      border = "#fed7aa";
    } else {
      bg = "#f1f5f9";
      border = "#e2e8f0";
    }

    const categoryTitle = formatCategory(ev.category);
    let sourceText = "auto";
    if (ev.source === "pma" || ev.source === "PMA") {
      sourceText = "PMA";
    } else if (ev.source === "user") {
      sourceText = "user";
    } else if (ev.source === "auto") {
      sourceText = "auto";
    } else if (["JOB", "SESSION", "OUTGOINGS", "SALARIES"].includes(catUpper)) {
      sourceText = "user";
    }
    const badgeLabel = `${categoryTitle} (${sourceText})`;

    return (
      <span style={{
        display: "inline-flex",
        alignItems: "center",
        padding: "2px 8px",
        borderRadius: "4px",
        fontSize: "var(--pma-text-xs, 11px)",
        fontWeight: "600",
        background: bg,
        border: `1px solid ${border}`,
        color: "#000000",
        letterSpacing: "0.2px"
      }}>
        {badgeLabel}
      </span>
    );
  };

  // Render Details Drawer
  const renderEventDetails = (ev) => {
    const details = ev.structuredDetails || {};
    const isPma = ev.source === "PMA" || ev.source === "pma";

    // Invoices segmentation (handles both new structured keys and legacy cached events)
    const accountingInvoices = details.accountingInvoices ||
      (Array.isArray(details.invoices) ? details.invoices.filter(inv => !inv.sheet && !inv.slot && !inv.row) : []);
    const matchedInvoices = details.matchedInvoices ||
      (Array.isArray(details.invoices) ? details.invoices.filter(inv => inv.sheet || inv.slot || inv.row) : []);
    const invoiceGaps = Array.isArray(details.invoiceGaps) ? details.invoiceGaps : [];

    // Expenses segmentation (handles both new structured keys and legacy cached events)
    const accountingExpenses = details.accountingExpenses ||
      (Array.isArray(details.expenses) ? details.expenses.filter(e => !e.sheet) : []);
    const matchedExpenses = details.matchedExpenses ||
      (Array.isArray(details.expenses) ? details.expenses.filter(e => e.sheet && !e.statusType?.includes("manual") && !e.action?.toLowerCase().includes("manual")) : []);
    const manualAdjustments = details.manualAdjustments ||
      (Array.isArray(details.expenses) ? details.expenses.filter(e => e.sheet && (e.statusType?.includes("manual") || e.action?.toLowerCase().includes("manual") || e.action?.toLowerCase() === "date moved")) : []);

    const hasAccountingInvoices = accountingInvoices.length > 0;
    const hasMatchedInvoices = matchedInvoices.length > 0;
    const hasInvoiceGaps = invoiceGaps.length > 0;

    const hasAccountingExpenses = accountingExpenses.length > 0;
    const hasMatchedExpenses = matchedExpenses.length > 0;
    const hasManualAdjustments = manualAdjustments.length > 0;

    const hasOpportunities = Array.isArray(details.opportunities) && details.opportunities.length > 0;
    const hasCreatedJobs = Array.isArray(details.createdJobs) && details.createdJobs.length > 0;
    const hasSkippedJobs = Array.isArray(details.skippedJobs) && details.skippedJobs.length > 0;
    const hasViews = Array.isArray(details.viewsLog) && details.viewsLog.length > 0;
    const hasChanges = details.changes && typeof details.changes === "object";

    return (
      <div style={{
        marginTop: "10px",
        padding: "12px",
        background: "#f8fafc",
        border: "1px solid #e2e8f0",
        borderRadius: "6px",
        fontSize: "var(--pma-text-sm, 12px)",
        color: "#334155"
      }}>
        {/* PMA ACTION DETAILS DRAWER */}
        {isPma && (
          <div style={{ marginBottom: "12px" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px", flexWrap: "wrap", gap: "6px" }}>
              <div style={{ fontWeight: "700", color: "#0f172a", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                {ev.action || "Pulse management action"}
              </div>
              <span style={{
                fontSize: "var(--pma-text-xs, 11px)",
                fontWeight: "600",
                color: "#475569",
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                padding: "2px 8px",
                borderRadius: "4px"
              }}>
                Performed by: {ev.userEmail || "PMA Admin"}
              </span>
            </div>
            {/* Key-Value Attribute Cards */}
            {(() => {
              const hiddenKeys = effectiveIsAdmin
                ? ["raw", "pmaAction", "pmaUser", "pmaTimestamp", "changes"]
                : ["raw", "pmaAction", "pmaUser", "pmaTimestamp", "changes", "sheetRow", "colLetter", "tabName", "cellCoord", "rowNum", "slotNum", "targetCol", "targetRow", "formula", "parentRowNum", "confirmedRow", "pipelineRow", "outgoingsRow", "sheet", "tab", "masterRow", "clientRow", "sourceRow", "reconTab"];
              const entries = details
                ? Object.entries(details).filter(
                  ([k]) => !hiddenKeys.includes(k) && (effectiveIsAdmin || (!k.toLowerCase().includes("sheetid") && !k.toLowerCase().includes("sheeturl")))
                )
                : [];
              if (entries.length === 0) return null;
              return (
                <div style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
                  gap: "8px",
                  marginTop: "6px"
                }}>
                  {entries.map(([k, v], i) => {
                    const rawText = typeof v === "object" ? JSON.stringify(v) : String(v ?? "-");
                    const displayVal = effectiveIsAdmin ? rawText : sanitizeSpreadsheetTerms(rawText);
                    return (
                    <div key={i} style={{
                      background: "#ffffff",
                      border: "1px solid #e2e8f0",
                      borderRadius: "4px",
                      padding: "6px 10px"
                    }}>
                      <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b", textTransform: "capitalize", fontWeight: "600" }}>
                        {k.replace(/([A-Z])/g, " $1").toLowerCase()}
                      </div>
                      <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#0f172a", fontWeight: "600", marginTop: "2px" }}>
                        {displayVal}
                      </div>
                    </div>
                    );
                  })}
                </div>
              );
            })()}
          </div>
        )}
        {/* INVOICE GAPS (Clean Bullet Cards) */}
        {hasInvoiceGaps && (
          <div style={{ marginBottom: "14px" }}>
            <div style={{ fontWeight: "600", color: "#1e293b", marginBottom: "8px" }}>
              {invoiceGaps.length} invoice gap{invoiceGaps.length > 1 ? "s" : ""} created / adjusted in Pulse:
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              {invoiceGaps.map((gap, i) => (
                <div key={i} style={{
                  background: "#ffffff",
                  border: "1px solid #e2e8f0",
                  borderRadius: "6px",
                  padding: "10px 12px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: "8px"
                }}>
                  <div>
                    <div style={{ fontWeight: "600", color: "#0f172a", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                      {formatClientNameDisplay(gap.client)} {gap.jobName ? <span style={{ color: "#64748b", fontWeight: "normal" }}>• {gap.jobName}</span> : null}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", marginTop: "4px", flexWrap: "wrap" }}>
                      <span style={{
                        padding: "1px 6px",
                        borderRadius: "3px",
                        background: "#f1f5f9",
                        color: "#475569",
                        fontSize: "var(--pma-text-2xs, 10.5px)",
                        fontWeight: "600"
                      }}>
                        {gap.invoiceType || "Invoice"}
                      </span>
                      {effectiveIsAdmin && gap.slot && (
                        <span style={{
                          padding: "1px 6px",
                          borderRadius: "3px",
                          background: "#e0f2fe",
                          color: "#0369a1",
                          fontSize: "var(--pma-text-2xs, 10.5px)"
                        }}>
                          {gap.slot} {gap.row ? `(Row ${gap.row})` : ""}
                        </span>
                      )}
                      {effectiveIsAdmin && (
                        <span style={{
                          padding: "1px 6px",
                          borderRadius: "3px",
                          background: "#fef3c7",
                          color: "#92400e",
                          fontSize: "var(--pma-text-2xs, 10.5px)"
                        }}>
                          {gap.sheet || "Pipeline"}
                        </span>
                      )}
                      {gap.rawChanges && (
                        <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", fontStyle: "italic" }}>
                          {effectiveIsAdmin ? gap.rawChanges : sanitizeSpreadsheetTerms(String(gap.rawChanges))}
                        </span>
                      )}
                    </div>
                  </div>
                  {gap.amount && (
                    <div style={{
                      fontSize: "var(--pma-text-base, 13.5px)",
                      fontWeight: "700",
                      color: "#0f766e"
                    }}>
                      {gap.amount}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* INVOICES TABLE 1: ACCOUNTING TOOL DOWNLOAD */}
        {hasAccountingInvoices && (
          <div style={{ marginBottom: "14px" }}>
            <div style={{ fontWeight: "600", color: "#1e293b", marginBottom: "8px" }}>
              {accountingInvoices.length} invoice{accountingInvoices.length > 1 ? "s" : ""} adjusted / imported from accounting tool:
            </div>
            <div style={{ overflowX: "auto", border: "1px solid #e2e8f0", borderRadius: "6px" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 11px)", background: "#fff" }}>
                <thead>
                  <tr style={{ background: "#f1f5f9", textAlign: "left", borderBottom: "1px solid #e2e8f0" }}>
                    <th style={{ padding: "6px 10px", fontWeight: "600", color: "#475569", width: "95px" }}>Invoice #</th>
                    <th style={{ padding: "6px 10px", fontWeight: "600", color: "#475569" }}>Client / job & status details</th>
                  </tr>
                </thead>
                <tbody>
                  {accountingInvoices.map((inv, i) => {
                    const actionText = inv.action || inv.status || "Updated";
                    const badgeLabel = getActionBadgeLabel(actionText, "Updated");
                    const bStyle = getActionBadgeStyle(inv.statusType, actionText);
                    return (
                      <tr key={i} style={{ borderBottom: i < accountingInvoices.length - 1 ? "1px solid #f1f5f9" : "none" }}>
                        <td style={{ padding: "8px 10px", verticalAlign: "top", width: "95px" }}>
                          <div style={{ fontWeight: "700", color: "#1e293b", fontFamily: "monospace", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                            {inv.invoiceNumber || "-"}
                          </div>
                          <div style={{ marginTop: "4px" }}>
                            <span style={{
                              display: "inline-block",
                              padding: "2px 6px",
                              borderRadius: "4px",
                              fontSize: "var(--pma-text-2xs, 10px)",
                              fontWeight: "600",
                              background: bStyle.bg,
                              color: bStyle.color,
                              border: `1px solid ${bStyle.border}`,
                              lineHeight: "1.3"
                            }}>
                              {badgeLabel}
                            </span>
                          </div>
                        </td>
                        <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "4px" }}>
                            <strong style={{ color: "#0f172a", fontSize: "var(--pma-text-sm, 12px)" }}>
                              {inv.clientName || inv.description || "Invoice"}
                            </strong>
                            {inv.jobName && (
                              <span style={{ color: "#64748b", fontSize: "var(--pma-text-xs, 11.5px)" }}>• {inv.jobName}</span>
                            )}
                          </div>
                          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px", marginTop: "5px" }}>
                            {inv.amount && inv.amount !== "-" && (
                              <span style={{
                                padding: "2px 7px",
                                borderRadius: "4px",
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: "700",
                                background: "#f0fdf4",
                                color: "#0f766e",
                                border: "1px solid #bbf7d0"
                              }}>
                                {inv.amount}
                              </span>
                            )}
                            {Array.isArray(inv.dates) && inv.dates.map((d, dIdx) => (
                              <span key={dIdx} style={{
                                padding: "2px 6px",
                                borderRadius: "3px",
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                fontWeight: "500",
                                background: "#f8fafc",
                                border: "1px solid #e2e8f0",
                                color: "#475569"
                              }}>
                                {d}
                              </span>
                            ))}
                          </div>
                          {inv.rawChanges && inv.rawChanges !== inv.status && !inv.rawChanges.startsWith("Amount:") && (
                            <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", marginTop: "4px", fontStyle: "italic" }}>
                              {effectiveIsAdmin ? inv.rawChanges : sanitizeSpreadsheetTerms(String(inv.rawChanges))}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* INVOICES TABLE 2: PULSE MATCHED & UPDATED */}
        {hasMatchedInvoices && (
          <div style={{ marginBottom: "14px" }}>
            <div style={{ fontWeight: "600", color: "#1e293b", marginBottom: "8px" }}>
              {matchedInvoices.length} invoice{matchedInvoices.length > 1 ? "s" : ""} matched & updated in Pulse:
            </div>
            <div style={{ overflowX: "auto", border: "1px solid #e2e8f0", borderRadius: "6px" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 11px)", background: "#fff" }}>
                <thead>
                  <tr style={{ background: "#f1f5f9", textAlign: "left", borderBottom: "1px solid #e2e8f0" }}>
                    <th style={{ padding: "6px 10px", fontWeight: "600", color: "#475569", width: "95px" }}>Invoice #</th>
                    <th style={{ padding: "6px 10px", fontWeight: "600", color: "#475569" }}>Client / job & status details</th>
                  </tr>
                </thead>
                <tbody>
                  {matchedInvoices.map((inv, i) => {
                    const actionText = inv.action || inv.status || "Updated in Pulse";
                    const badgeLabel = getActionBadgeLabel(actionText, "Matched");
                    const bStyle = getActionBadgeStyle(inv.statusType, actionText);
                    return (
                      <tr key={i} style={{ borderBottom: i < matchedInvoices.length - 1 ? "1px solid #f1f5f9" : "none" }}>
                        <td style={{ padding: "8px 10px", verticalAlign: "top", width: "95px" }}>
                          <div style={{ fontWeight: "700", color: "#1e293b", fontFamily: "monospace", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                            {inv.invoiceNumber || "-"}
                          </div>
                          <div style={{ marginTop: "4px" }}>
                            <span style={{
                              display: "inline-block",
                              padding: "2px 6px",
                              borderRadius: "4px",
                              fontSize: "var(--pma-text-2xs, 10px)",
                              fontWeight: "600",
                              background: bStyle.bg,
                              color: bStyle.color,
                              border: `1px solid ${bStyle.border}`,
                              lineHeight: "1.3"
                            }}>
                              {badgeLabel}
                            </span>
                          </div>
                        </td>
                        <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "4px" }}>
                            <strong style={{ color: "#0f172a", fontSize: "var(--pma-text-sm, 12px)" }}>
                              {inv.clientName || inv.description || "Invoice"}
                            </strong>
                            {inv.jobName && (
                              <span style={{ color: "#64748b", fontSize: "var(--pma-text-xs, 11.5px)" }}>• {inv.jobName}</span>
                            )}
                          </div>
                          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px", marginTop: "5px" }}>
                            {effectiveIsAdmin && (inv.sheet || inv.slot) && (
                              <span style={{
                                padding: "1px 6px",
                                borderRadius: "3px",
                                background: "#fef3c7",
                                color: "#92400e",
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                fontWeight: "600"
                              }}>
                                {inv.sheet || "Confirmed"}{inv.slot ? ` • ${inv.slot}` : ""}{inv.row ? ` (Row ${inv.row})` : ""}
                              </span>
                            )}
                            {inv.amount && inv.amount !== "-" && (
                              <span style={{
                                padding: "2px 7px",
                                borderRadius: "4px",
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: "700",
                                background: "#f0fdf4",
                                color: "#0f766e",
                                border: "1px solid #bbf7d0"
                              }}>
                                {inv.amount}
                              </span>
                            )}
                            {Array.isArray(inv.dates) && inv.dates.map((d, dIdx) => (
                              <span key={dIdx} style={{
                                padding: "2px 6px",
                                borderRadius: "3px",
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                fontWeight: "500",
                                background: "#f8fafc",
                                border: "1px solid #e2e8f0",
                                color: "#475569"
                              }}>
                                {d}
                              </span>
                            ))}
                          </div>
                          {inv.rawChanges && inv.rawChanges !== inv.status && (
                            <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", marginTop: "4px", fontStyle: "italic" }}>
                              {effectiveIsAdmin ? inv.rawChanges : sanitizeSpreadsheetTerms(String(inv.rawChanges))}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* EXPENSES TABLE 1: ACCOUNTING TOOL DOWNLOAD */}
        {hasAccountingExpenses && (
          <div style={{ marginBottom: "14px" }}>
            <div style={{ fontWeight: "600", color: "#1e293b", marginBottom: "8px" }}>
              {accountingExpenses.length} expense{accountingExpenses.length > 1 ? "s" : ""} adjusted / imported from accounting tool:
            </div>
            <div style={{ overflowX: "auto", border: "1px solid #e2e8f0", borderRadius: "6px" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 11px)", background: "#fff" }}>
                <thead>
                  <tr style={{ background: "#f1f5f9", textAlign: "left", borderBottom: "1px solid #e2e8f0" }}>
                    <th style={{ padding: "6px 10px", fontWeight: "600", color: "#475569", width: "105px" }}>Supplier / ref</th>
                    <th style={{ padding: "6px 10px", fontWeight: "600", color: "#475569" }}>Supplier / job & status details</th>
                  </tr>
                </thead>
                <tbody>
                  {accountingExpenses.map((exp, i) => {
                    const actionText = exp.action || exp.status || "Updated";
                    const badgeLabel = getActionBadgeLabel(actionText, "Updated");
                    const bStyle = getActionBadgeStyle(exp.statusType, actionText);
                    return (
                      <tr key={i} style={{ borderBottom: i < accountingExpenses.length - 1 ? "1px solid #f1f5f9" : "none" }}>
                        <td style={{ padding: "8px 10px", verticalAlign: "top", width: "105px" }}>
                          <div style={{ fontWeight: "700", color: "#1e293b", fontFamily: "monospace", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                            {exp.ref || exp.supplier || "-"}
                          </div>
                          <div style={{ marginTop: "4px" }}>
                            <span style={{
                              display: "inline-block",
                              padding: "2px 6px",
                              borderRadius: "4px",
                              fontSize: "var(--pma-text-2xs, 10px)",
                              fontWeight: "600",
                              background: bStyle.bg,
                              color: bStyle.color,
                              border: `1px solid ${bStyle.border}`,
                              lineHeight: "1.3"
                            }}>
                              {badgeLabel}
                            </span>
                          </div>
                        </td>
                        <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "4px" }}>
                            <strong style={{ color: "#0f172a", fontSize: "var(--pma-text-sm, 12px)" }}>
                              {exp.supplier || exp.description || "Expense"}
                            </strong>
                            {exp.jobOrRef && (
                              <span style={{ color: "#64748b", fontSize: "var(--pma-text-xs, 11.5px)" }}>• {exp.jobOrRef}</span>
                            )}
                          </div>
                          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px", marginTop: "5px" }}>
                            {exp.amount && exp.amount !== "-" && (
                              <span style={{
                                padding: "2px 7px",
                                borderRadius: "4px",
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: "700",
                                background: "#f0fdf4",
                                color: "#0f766e",
                                border: "1px solid #bbf7d0"
                              }}>
                                {exp.amount}
                              </span>
                            )}
                            {Array.isArray(exp.dates) && exp.dates.map((d, dIdx) => (
                              <span key={dIdx} style={{
                                padding: "2px 6px",
                                borderRadius: "3px",
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                fontWeight: "500",
                                background: "#f8fafc",
                                border: "1px solid #e2e8f0",
                                color: "#475569"
                              }}>
                                {d}
                              </span>
                            ))}
                          </div>
                          {exp.rawChanges && exp.rawChanges !== exp.status && (
                            <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", marginTop: "4px", fontStyle: "italic" }}>
                              {effectiveIsAdmin ? exp.rawChanges : sanitizeSpreadsheetTerms(String(exp.rawChanges))}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* EXPENSES TABLE 2: PULSE MATCHED & UPDATED */}
        {hasMatchedExpenses && (
          <div style={{ marginBottom: "14px" }}>
            <div style={{ fontWeight: "600", color: "#1e293b", marginBottom: "8px" }}>
              {matchedExpenses.length} expense{matchedExpenses.length > 1 ? "s" : ""} matched & updated in Pulse:
            </div>
            <div style={{ overflowX: "auto", border: "1px solid #e2e8f0", borderRadius: "6px" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 11px)", background: "#fff" }}>
                <thead>
                  <tr style={{ background: "#f1f5f9", textAlign: "left", borderBottom: "1px solid #e2e8f0" }}>
                    <th style={{ padding: "6px 10px", fontWeight: "600", color: "#475569", width: "110px" }}>Supplier / item</th>
                    <th style={{ padding: "6px 10px", fontWeight: "600", color: "#475569" }}>Location & status details</th>
                  </tr>
                </thead>
                <tbody>
                  {matchedExpenses.map((exp, i) => {
                    const actionText = exp.action || exp.status || "Matched in Pulse";
                    const badgeLabel = getActionBadgeLabel(actionText, "Matched");
                    const bStyle = getActionBadgeStyle(exp.statusType, actionText);
                    return (
                      <tr key={i} style={{ borderBottom: i < matchedExpenses.length - 1 ? "1px solid #f1f5f9" : "none" }}>
                        <td style={{ padding: "8px 10px", verticalAlign: "top", width: "110px" }}>
                          <div style={{ fontWeight: "700", color: "#1e293b", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                            {exp.supplier || exp.description || "-"}
                          </div>
                          <div style={{ marginTop: "4px" }}>
                            <span style={{
                              display: "inline-block",
                              padding: "2px 6px",
                              borderRadius: "4px",
                              fontSize: "var(--pma-text-2xs, 10px)",
                              fontWeight: "600",
                              background: bStyle.bg,
                              color: bStyle.color,
                              border: `1px solid ${bStyle.border}`,
                              lineHeight: "1.3"
                            }}>
                              {badgeLabel}
                            </span>
                          </div>
                        </td>
                        <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                            {effectiveIsAdmin && (exp.sheet || exp.slot) && (
                              <span style={{
                                padding: "1px 6px",
                                borderRadius: "3px",
                                background: "#fef3c7",
                                color: "#92400e",
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                fontWeight: "600"
                              }}>
                                {exp.sheet}{exp.slot ? ` • ${exp.slot}` : ""}{exp.row && !String(exp.row).includes("-") ? ` (Row ${exp.row})` : ""}
                              </span>
                            )}
                            {exp.amount && exp.amount !== "-" && (
                              <span style={{
                                padding: "2px 7px",
                                borderRadius: "4px",
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: "700",
                                background: "#f0fdf4",
                                color: "#0f766e",
                                border: "1px solid #bbf7d0"
                              }}>
                                {exp.amount}
                              </span>
                            )}
                          </div>
                          {exp.rawChanges && exp.rawChanges !== exp.status && (
                            <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", marginTop: "4px", fontStyle: "italic" }}>
                              {effectiveIsAdmin ? exp.rawChanges : sanitizeSpreadsheetTerms(String(exp.rawChanges))}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* EXPENSES TABLE 3: PLACEHOLDER EXPENSE ENTRIES & GAPS ADJUSTED IN OUTGOINGS */}
        {hasManualAdjustments && (
          <div style={{ marginBottom: "14px" }}>
            <div style={{ fontWeight: "600", color: "#1e293b", marginBottom: "8px" }}>
              {manualAdjustments.length} placeholder entry / gap adjustment{manualAdjustments.length > 1 ? "s" : ""} in Pulse:
            </div>
            <div style={{ overflowX: "auto", border: "1px solid #e2e8f0", borderRadius: "6px" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 11px)", background: "#fff" }}>
                <thead>
                  <tr style={{ background: "#f1f5f9", textAlign: "left", borderBottom: "1px solid #e2e8f0" }}>
                    <th style={{ padding: "6px 10px", fontWeight: "600", color: "#475569", width: "115px" }}>Entry / description</th>
                    <th style={{ padding: "6px 10px", fontWeight: "600", color: "#475569" }}>Location & amount details</th>
                  </tr>
                </thead>
                <tbody>
                  {manualAdjustments.map((exp, i) => {
                    const actionText = exp.action || exp.status || "Placeholder adjusted";
                    const badgeLabel = getActionBadgeLabel(actionText, "Placeholder");
                    const bStyle = getActionBadgeStyle(exp.statusType, actionText);
                    return (
                      <tr key={i} style={{ borderBottom: i < manualAdjustments.length - 1 ? "1px solid #f1f5f9" : "none" }}>
                        <td style={{ padding: "8px 10px", verticalAlign: "top", width: "115px" }}>
                          <div style={{ fontWeight: "600", color: "#0f172a", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                            {exp.entry || exp.supplier || exp.description || "Placeholder entry"}
                          </div>
                          <div style={{ marginTop: "4px" }}>
                            <span style={{
                              display: "inline-block",
                              padding: "2px 6px",
                              borderRadius: "4px",
                              fontSize: "var(--pma-text-2xs, 10px)",
                              fontWeight: "600",
                              background: bStyle.bg,
                              color: bStyle.color,
                              border: `1px solid ${bStyle.border}`,
                              lineHeight: "1.3"
                            }}>
                              {badgeLabel}
                            </span>
                          </div>
                        </td>
                        <td style={{ padding: "8px 10px", verticalAlign: "top" }}>
                          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                            {effectiveIsAdmin && (exp.sheet || exp.slot) && (
                              <span style={{
                                padding: "1px 6px",
                                borderRadius: "3px",
                                background: "#fef3c7",
                                color: "#92400e",
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                fontWeight: "600"
                              }}>
                                {exp.sheet || "Outgoings"}{exp.slot ? ` • ${exp.slot}` : ""}{exp.row && !String(exp.row).includes("-") ? ` (Row ${exp.row})` : ""}
                              </span>
                            )}
                            {exp.amount && exp.amount !== "-" && (
                              <span style={{
                                padding: "2px 7px",
                                borderRadius: "4px",
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: "700",
                                background: "#f0fdf4",
                                color: "#0f766e",
                                border: "1px solid #bbf7d0"
                              }}>
                                {exp.amount}
                              </span>
                            )}
                            {Array.isArray(exp.dates) && exp.dates.map((d, dIdx) => (
                              <span key={dIdx} style={{
                                padding: "2px 6px",
                                borderRadius: "3px",
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                fontWeight: "500",
                                background: "#f8fafc",
                                border: "1px solid #e2e8f0",
                                color: "#475569"
                              }}>
                                {d}
                              </span>
                            ))}
                          </div>
                          {exp.rawChanges && exp.rawChanges !== exp.status && (
                            <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", marginTop: "4px", fontStyle: "italic" }}>
                              {effectiveIsAdmin ? exp.rawChanges : sanitizeSpreadsheetTerms(String(exp.rawChanges))}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* CRM CREATED CONFIRMED JOBS */}
        {hasCreatedJobs && (
          <div style={{ marginBottom: "12px" }}>
            <div style={{ fontWeight: "600", color: "#1e293b", marginBottom: "8px" }}>
              Created confirmed jobs ({details.createdJobs.length}):
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              {details.createdJobs.map((cj, i) => (
                <div key={i} style={{
                  background: "#ffffff",
                  border: "1px solid #e2e8f0",
                  borderRadius: "6px",
                  padding: "8px 12px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center"
                }}>
                  <div>
                    <strong style={{ color: "#0f172a", fontSize: "var(--pma-text-sm, 12px)" }}>{cj.client}</strong>
                    <span style={{ color: "#64748b", marginLeft: "4px" }}>• {cj.jobName}</span>
                  </div>
                  {effectiveIsAdmin && (
                    <span style={{
                      padding: "1px 6px",
                      borderRadius: "3px",
                      background: "#dcfce7",
                      color: "#166534",
                      fontSize: "var(--pma-text-2xs, 10.5px)",
                      fontWeight: "600"
                    }}>
                      Confirmed{cj.row ? ` (Row ${cj.row})` : ""}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* CRM OPPORTUNITIES */}
        {hasOpportunities && (
          <div style={{ marginBottom: "10px" }}>
            <div style={{ fontWeight: "600", color: "#1e293b", marginBottom: "6px" }}>Opportunity updates:</div>
            <ul style={{ margin: "0", paddingLeft: "18px", lineHeight: "1.6" }}>
              {details.opportunities.map((op, i) => (
                <li key={i}>
                  {op.name ? <strong>{op.name}: </strong> : null}
                  <span>{effectiveIsAdmin ? (op.details || op.note || JSON.stringify(op)) : sanitizeSpreadsheetTerms(String(op.details || op.note || JSON.stringify(op)))}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* CRM SKIPPED / VERIFIED EXISTING JOBS */}
        {hasSkippedJobs && (
          <div style={{ marginBottom: "10px" }}>
            <div style={{ fontWeight: "600", color: "#475569", marginBottom: "6px" }}>
              Verified / skipped existing jobs ({details.skippedJobs.length}):
            </div>
            <ul style={{ margin: "0", paddingLeft: "18px", lineHeight: "1.5", fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
              {details.skippedJobs.map((sj, i) => (
                <li key={i}>
                  <code style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#0369a1" }}>{sj.projectCode}</code>: {effectiveIsAdmin ? sj.reason : sanitizeSpreadsheetTerms(String(sj.reason || ""))}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* SESSION OVERVIEW & PAGE VIEWS */}
        {(hasViews || details.totalViews > 0 || details.durationMins > 0) && (
          <div style={{ marginBottom: "10px" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px", flexWrap: "wrap", gap: "6px" }}>
              <div style={{ fontWeight: "600", color: "#1e293b" }}>
                Session overview ({details.totalViews || 0} page{details.totalViews === 1 ? "" : "s"} viewed):
              </div>
              {details.timeSpanText && (
                <span style={{
                  fontSize: "var(--pma-text-xs, 11px)",
                  fontWeight: "600",
                  color: "#0369a1",
                  background: "#e0f2fe",
                  padding: "2px 8px",
                  borderRadius: "12px"
                }}>
                  Duration: {details.timeSpanText}
                </span>
              )}
            </div>

            {/* Unique pages visited summary pills */}
            {details.pageFrequencies && Object.keys(details.pageFrequencies).length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginBottom: "8px" }}>
                {Object.entries(details.pageFrequencies).map(([pg, count], i) => (
                  <span key={i} style={{
                    background: "#ffffff",
                    border: "1px solid #cbd5e1",
                    borderRadius: "4px",
                    padding: "3px 8px",
                    fontSize: "var(--pma-text-xs, 11px)",
                    color: "#334155"
                  }}>
                    <strong style={{ textTransform: "capitalize", color: "#0284c7" }}>{pg}</strong>
                    <span style={{ color: "#64748b", marginLeft: "4px" }}>({count})</span>
                  </span>
                ))}
              </div>
            )}

            {/* Individual view stream */}
            {hasViews && (
              <details style={{ marginTop: "6px" }}>
                <summary style={{ color: "#64748b", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", cursor: "pointer" }}>
                  View click stream ({details.viewsLog.length} events)
                </summary>
                <div style={{
                  maxHeight: "150px",
                  overflowY: "auto",
                  marginTop: "6px",
                  padding: "6px 8px",
                  background: "#ffffff",
                  border: "1px solid #e2e8f0",
                  borderRadius: "4px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "4px"
                }}>
                  {details.viewsLog.map((v, i) => {
                    const timeStr = v.time
                      ? new Date(v.time).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" })
                      : null;
                    return (
                      <div key={i} style={{ display: "flex", justifyContent: "space-between", fontSize: "var(--pma-text-xs, 11px)" }}>
                        <span style={{ textTransform: "capitalize", fontWeight: "500", color: "#1e293b" }}>
                          {v.page || "page view"}
                        </span>
                        {timeStr && <span style={{ color: "#94a3b8", fontFamily: "monospace" }}>{timeStr}</span>}
                      </div>
                    );
                  })}
                </div>
              </details>
            )}
          </div>
        )}

        {/* JOB CHANGES */}
        {hasChanges && (
          <div style={{ marginBottom: "10px" }}>
            <div style={{ fontWeight: "600", color: "#1e293b", marginBottom: "6px" }}>Modified fields:</div>
            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              {Object.entries(details.changes).map(([field, val], i) => (
                <div key={i} style={{ fontFamily: "monospace", fontSize: "var(--pma-text-xs, 11px)" }}>
                  <span style={{ fontWeight: "600", color: "#0f766e" }}>{field}:</span>{" "}
                  <span style={{ color: "#334155" }}>{effectiveIsAdmin ? JSON.stringify(val) : sanitizeSpreadsheetTerms(JSON.stringify(val))}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* RAW LOG ACCORDION */}
        {effectiveIsAdmin && ev.rawDetails && (
          <details style={{ marginTop: "6px", cursor: "pointer" }}>
            <summary style={{ color: "#64748b", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600" }}>Raw log detail</summary>
            <pre style={{
              margin: "6px 0 0 0",
              padding: "8px",
              background: "#1e293b",
              color: "#f1f5f9",
              borderRadius: "4px",
              fontSize: "var(--pma-text-2xs, 10.5px)",
              overflowX: "auto",
              whiteSpace: "pre-wrap",
              wordBreak: "break-word"
            }}>
              {ev.rawDetails}
            </pre>
          </details>
        )}
      </div>
    );
  };

  // Render a single Event Row
  const renderEventItem = (ev, compact = false) => {
    const isExpanded = expandedEvents.has(ev.id);

    return (
      <div key={ev.id} style={{
        padding: compact ? "8px 10px" : "12px 14px",
        borderBottom: "1px solid #f1f5f9",
        transition: "background 0.15s ease",
        background: isExpanded ? "#f8fafc" : "transparent"
      }}>
        {/* Whole Summary Item is Clickable to Expand / Collapse */}
        <div
          onClick={() => toggleExpand(ev.id)}
          style={{
            cursor: "pointer",
            borderRadius: "4px",
            userSelect: "none"
          }}
          title={isExpanded ? "Click to collapse" : "Click to view details"}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              {renderBadge(ev)}
              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", fontWeight: "500" }}>
                {ev.relativeTime}
              </span>
              {ev.userEmail && (
                <span style={{
                  fontSize: "var(--pma-text-2xs, 10.5px)",
                  color: "#475569",
                  background: "#f1f5f9",
                  padding: "1px 6px",
                  borderRadius: "3px",
                  fontFamily: "monospace"
                }}>
                  {ev.userEmail}
                </span>
              )}
            </div>

            <div
              style={{
                color: "#0284c7",
                fontSize: "var(--pma-text-xs, 11px)",
                fontWeight: "600",
                padding: "2px 4px",
                display: "flex",
                alignItems: "center",
                gap: "2px",
                flexShrink: 0
              }}
            >
              {isExpanded ? "▲ Less" : "▼ Detail"}
            </div>
          </div>

          <div style={{
            marginTop: "6px",
            fontSize: compact ? "var(--pma-text-sm, 12px)" : "var(--pma-text-base, 13.5px)",
            fontWeight: "500",
            color: "#1e293b",
            lineHeight: "1.4"
          }}>
            {ev.summary}
          </div>
        </div>

        {isExpanded && renderEventDetails(ev)}
      </div>
    );
  };

  const getFilteredEventsForClient = (cName) => {
    const raw = activityData?.clients?.[cName]?.events || [];
    return raw.filter((ev) => matchesAdminFilter(ev) && matchesActivityEventType(ev, selectedEventType));
  };

  // Build card list for ALL view: include System & security card for admins when events exist or Logins filter active
  const fallbackClientsFromData = Object.keys(activityData?.clients || {})
    .filter((k) => k !== "SYSTEM")
    .map((clientName) => ({ clientName }));
  const baseCardClients =
    Array.isArray(allOutgoingsClients) && allOutgoingsClients.length > 0
      ? [...allOutgoingsClients]
      : fallbackClientsFromData;
  const systemVisibleEvents = (activityData?.clients?.SYSTEM?.events || []).filter(matchesAdminFilter);
  const systemEventsCount = systemVisibleEvents.filter((ev) =>
    matchesActivityEventType(ev, selectedEventType)
  ).length;
  if (
    effectiveIsAdmin &&
    (systemEventsCount > 0 || selectedEventType === "logins" || systemVisibleEvents.length > 0)
  ) {
    baseCardClients.unshift({ clientName: "SYSTEM", displayName: "System & security" });
  }

  // Sort clients: active clients with matching events first (alphabetical A-Z), zero-event clients LAST (alphabetical A-Z)
  const sortedClients = [...baseCardClients].sort((a, b) => {
    const hasA = getFilteredEventsForClient(a.clientName).length > 0;
    const hasB = getFilteredEventsForClient(b.clientName).length > 0;

    if (hasA && !hasB) return -1;
    if (!hasA && hasB) return 1;

    // Keep System & security near the top among matching groups when active
    if (a.clientName === "SYSTEM" && b.clientName !== "SYSTEM") return -1;
    if (b.clientName === "SYSTEM" && a.clientName !== "SYSTEM") return 1;

    const labelA = a.displayName || a.clientName;
    const labelB = b.displayName || b.clientName;
    return labelA.localeCompare(labelB);
  });

  // Compute current scope events for single-client timeline and pill counters
  const singleClientRawEvents = selectedClient !== "ALL"
    ? (activityData?.clients?.[selectedClient]?.events || [])
    : [];
  const singleClientScopedEvents = selectedClient !== "ALL"
    ? singleClientRawEvents.filter(matchesAdminFilter)
    : [];
  const singleClientFilteredEvents = selectedClient !== "ALL"
    ? singleClientScopedEvents.filter((ev) => matchesActivityEventType(ev, selectedEventType))
    : [];
  const allScopedEvents = (activityData?.allEvents || []).filter(matchesAdminFilter);

  // Pill counts based on currently loaded scope when unfiltered ("all")
  const scopeEventsForCounts = selectedClient !== "ALL"
    ? singleClientScopedEvents
    : allScopedEvents;
  const eventTypeCounts = {};
  if (selectedEventType === "all") {
    eventTypeCounts.all = scopeEventsForCounts.length;
    for (const ev of scopeEventsForCounts) {
      const classified = classifyActivityEventType(ev);
      if (classified === "salaries" && !canViewSalaryActivity) continue;
      eventTypeCounts[classified] = (eventTypeCounts[classified] || 0) + 1;
    }
  } else {
    eventTypeCounts[selectedEventType] = selectedClient !== "ALL"
      ? singleClientFilteredEvents.length
      : allScopedEvents.filter((ev) => matchesActivityEventType(ev, selectedEventType)).length;
  }

  const hasAnyLoadedEvents =
    (activityData?.allEvents?.length > 0) ||
    Object.values(activityData?.clients || {}).some((c) => (c?.events?.length || 0) > 0);
  const showAllLoadingState =
    selectedClient === "ALL" &&
    (isLoading || (isRefreshing && (!hasAnyLoadedEvents || sortedClients.length === 0)));

  return (
    <div className="pma-page-container" style={{ width: "100%", maxWidth: "100%", margin: "0 auto", padding: "20px 32px 60px", boxSizing: "border-box" }}>
      {/* ── HEADER ─────────────────────────────────────────────────────────── */}
      <div style={{
        display: "flex",
        flexWrap: "wrap",
        justifyContent: "space-between",
        alignItems: "center",
        gap: "16px",
        marginBottom: "12px",
        background: "#fff",
        padding: "16px 20px",
        borderRadius: "8px",
        boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
        border: "1px solid #e2e8f0"
      }}>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            <h2 style={{ fontSize: "22px", fontWeight: "700", color: "#0f172a", margin: 0 }}>
              Activity
            </h2>
            <span style={{
              background: "#e2e8f0",
              color: "#475569",
              padding: "2px 8px",
              borderRadius: "12px",
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: "600"
            }}>
              Last 30 days
            </span>
          </div>
          <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", marginTop: "4px" }}>
            Timeline of all activity including accounting and CRM syncs plus user actions
            {lastRefreshStr && <span style={{ marginLeft: "6px" }}>• Last synced {lastRefreshStr}</span>}
            {(isRefreshing || isLoading) && (
              <span style={{
                marginLeft: "8px",
                color: "#0284c7",
                fontWeight: "600",
                display: "inline-flex",
                alignItems: "center",
                gap: "5px"
              }}>
                <Spinner size={11} color="#0284c7" /> {isLoading ? "Loading activity..." : "Checking for updates..."}
              </span>
            )}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
          {/* CLIENT SELECTOR DROPDOWN */}
          {!managedClient && (allOutgoingsClients || []).length > 1 && (
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <label htmlFor="pma-activity-client-select" style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#475569" }}>Client:</label>
              <select
                id="pma-activity-client-select"
                value={selectedClient}
                onChange={handleClientChange}
                style={{
                  padding: "7px 12px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  fontSize: "var(--pma-text-input, 13px)",
                  fontWeight: "500",
                  color: "#1e293b",
                  background: "#f8fafc",
                  cursor: "pointer",
                  outline: "none"
                }}
              >
                <option value="ALL">All clients ({allOutgoingsClients.length})</option>
                {effectiveIsAdmin && (
                  <option value="SYSTEM">System & security (global)</option>
                )}
                {allOutgoingsClients.map(c => (
                  <option key={c.clientName} value={c.clientName}>{c.clientName}</option>
                ))}
              </select>
            </div>
          )}

          {/* ACTIVITY TYPE SELECTOR DROPDOWN */}
          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
            <label htmlFor="pma-activity-type-select" style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#475569" }}>Type:</label>
            <select
              id="pma-activity-type-select"
              value={selectedEventType}
              onChange={(e) => handleEventTypeChange(e.target.value)}
              style={{
                padding: "7px 12px",
                borderRadius: "6px",
                border: selectedEventType !== "all" ? "1px solid #0284c7" : "1px solid #cbd5e1",
                fontSize: "var(--pma-text-input, 13px)",
                fontWeight: "500",
                color: selectedEventType !== "all" ? "#0369a1" : "#1e293b",
                background: selectedEventType !== "all" ? "#f0f9ff" : "#f8fafc",
                cursor: "pointer",
                outline: "none"
              }}
            >
              {visibleEventTypeOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          {/* ROUTINE TOGGLE */}
          <label style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "6px",
            fontSize: "var(--pma-text-sm, 12px)",
            color: "#475569",
            cursor: "pointer",
            userSelect: "none"
          }}>
            <input
              type="checkbox"
              checked={includeRoutine}
              onChange={handleRoutineToggle}
              style={{ cursor: "pointer" }}
            />
            <span>Include zero-change checks</span>
          </label>

          {/* EXCLUDE ADMIN ACTIVITY TOGGLE (ADMIN ONLY) */}
          {effectiveIsAdmin && (
            <label
              htmlFor="pma-activity-exclude-admin"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                fontSize: "var(--pma-text-sm, 12px)",
                color: excludeAdmin ? "#0369a1" : "#475569",
                fontWeight: excludeAdmin ? "600" : "400",
                background: excludeAdmin ? "#f0f9ff" : "transparent",
                border: excludeAdmin ? "1px solid #bae6fd" : "1px solid transparent",
                borderRadius: "6px",
                padding: "4px 8px",
                cursor: "pointer",
                userSelect: "none",
              }}
            >
              <input
                id="pma-activity-exclude-admin"
                type="checkbox"
                checked={excludeAdmin}
                onChange={handleExcludeAdminToggle}
                style={{ cursor: "pointer" }}
              />
              <span>Exclude all admin activity</span>
            </label>
          )}

          {/* REFRESH BUTTON */}
          <button
            onClick={() => loadActivity({ forceRefresh: true, eventType: selectedEventType })}
            disabled={isLoading || isRefreshing}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              background: "#0284c7",
              color: "#fff",
              border: "none",
              padding: "7px 14px",
              borderRadius: "6px",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: "600",
              cursor: isLoading || isRefreshing ? "not-allowed" : "pointer",
              boxShadow: "0 1px 2px rgba(0,0,0,0.05)"
            }}
          >
            {isRefreshing || isLoading ? <Spinner size={13} color="#fff" /> : "↻"}
            <span>{isRefreshing ? "Refreshing..." : isLoading ? "Loading..." : "Refresh"}</span>
          </button>
        </div>
      </div>

      {/* ── EVENT TYPE QUICK FILTER PILLS ─────────────────────────────────── */}
      <div style={{
        display: "flex",
        alignItems: "center",
        gap: "8px",
        flexWrap: "wrap",
        marginBottom: "18px",
        padding: "10px 14px",
        background: "#fff",
        borderRadius: "8px",
        border: "1px solid #e2e8f0",
        boxShadow: "0 1px 2px rgba(0,0,0,0.03)"
      }}>
        <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", color: "#64748b", marginRight: "2px" }}>
          Filter by activity type:
        </span>
        {visibleEventTypeOptions.map((opt) => {
          const isSelected = selectedEventType === opt.value;
          const count = eventTypeCounts[opt.value];
          return (
            <button
              key={opt.value}
              type="button"
              onClick={() => handleEventTypeChange(opt.value)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                padding: "4px 10px",
                borderRadius: "9999px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: isSelected ? "700" : "500",
                background: isSelected ? opt.badgeBg : "#f8fafc",
                color: isSelected ? opt.badgeColor : "#475569",
                border: `1px solid ${isSelected ? opt.badgeBorder : "#e2e8f0"}`,
                cursor: "pointer",
                transition: "all 0.12s ease"
              }}
            >
              <span>{opt.label}</span>
              {typeof count === "number" && (
                <span style={{
                  fontSize: "var(--pma-text-2xs, 10.5px)",
                  fontWeight: "600",
                  padding: "0 5px",
                  borderRadius: "9999px",
                  background: isSelected ? "rgba(255,255,255,0.75)" : "#e2e8f0",
                  color: isSelected ? opt.badgeColor : "#475569"
                }}>
                  {count}
                </span>
              )}
            </button>
          );
        })}
        {selectedEventType !== "all" && (
          <button
            type="button"
            onClick={() => handleEventTypeChange("all")}
            style={{
              marginLeft: "auto",
              background: "transparent",
              border: "none",
              color: "#0284c7",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: "600",
              cursor: "pointer",
              padding: "2px 6px"
            }}
          >
            Clear filter
          </button>
        )}
      </div>

      {/* ── ERROR BANNER ───────────────────────────────────────────────────── */}
      {error && (
        <div style={{
          background: "#fef2f2",
          border: "1px solid #fecaca",
          color: "#991b1b",
          padding: "12px 16px",
          borderRadius: "6px",
          marginBottom: "16px",
          fontSize: "var(--pma-text-base, 13px)"
        }}>
          ⚠️ {effectiveIsAdmin ? error : sanitizeSpreadsheetTerms(error)}
        </div>
      )}

      {/* ── LOADING STATE ──────────────────────────────────────────────────── */}
      {showAllLoadingState ? (
        <div>
          <div style={{
            display: "flex",
            alignItems: "center",
            gap: "10px",
            padding: "12px 16px",
            marginBottom: "12px",
            background: "#f8fafc",
            border: "1px solid #e2e8f0",
            borderRadius: "8px",
            color: "#334155",
            fontSize: "var(--pma-text-base, 13px)",
            fontWeight: "600"
          }}>
            <Spinner size={16} color="#0284c7" />
            <span>Loading activity...</span>
          </div>
          <PmaActivitySkeleton standalone={false} />
        </div>
      ) : selectedClient !== "ALL" ? (
        /* ── SINGLE CLIENT DEEP FEED ───────────────────────────────────────── */
        <div style={{
          background: "#fff",
          borderRadius: "8px",
          boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
          border: "1px solid #e2e8f0",
          overflow: "hidden"
        }}>
          <div style={{
            padding: "14px 20px",
            background: "#f8fafc",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center"
          }}>
            <div>
              {!managedClient && (allOutgoingsClients || []).length > 1 && (
                <span
                  style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#0284c7", fontWeight: "600", cursor: "pointer" }}
                  onClick={() => {
                    setSelectedClient("ALL");
                    loadActivity({ clientName: "ALL", includeRoutine, eventType: selectedEventType });
                  }}
                >
                  ← Back to all clients
                </span>
              )}
              <h3 style={{ margin: "4px 0 0 0", fontSize: "var(--pma-text-xl, 18px)", color: "#0f172a" }}>
                {selectedClient === "SYSTEM" ? "System & security timeline" : `${selectedClient} timeline`}
              </h3>
            </div>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
              {(isLoading || isRefreshing) && singleClientFilteredEvents.length === 0
                ? "Loading..."
                : `${singleClientFilteredEvents.length} ${singleClientFilteredEvents.length === 1 ? "event" : "events"} found`}
            </div>
          </div>

          <div style={{ maxHeight: "75vh", overflowY: "auto" }}>
            {(isLoading || isRefreshing) && singleClientFilteredEvents.length === 0 ? (
              <div style={{ padding: "48px 24px", display: "flex", alignItems: "center", justifyContent: "center", gap: "10px", color: "#475569", fontSize: "var(--pma-text-base, 13px)", fontWeight: "500" }}>
                <Spinner size={18} color="#0284c7" />
                <span>Loading activity...</span>
              </div>
            ) : singleClientFilteredEvents.length === 0 ? (
              <div style={{ padding: "40px", textAlign: "center", color: "#94a3b8" }}>
                {selectedEventType !== "all"
                  ? `No ${effectiveIsAdmin && excludeAdmin ? "non-admin " : ""}${activeEventTypeOption.label.toLowerCase()} events found for ${selectedClient === "SYSTEM" ? "System & security" : selectedClient} in the last 30 days.`
                  : `No ${effectiveIsAdmin && excludeAdmin ? "non-admin " : ""}events found for ${selectedClient === "SYSTEM" ? "System & security" : selectedClient} in the last 30 days.`}
              </div>
            ) : (
              singleClientFilteredEvents.map(ev => renderEventItem(ev, false))
            )}
          </div>
        </div>
      ) : (
        /* ── ALL CLIENTS MULTI-CARD GRID (OPTION A) ────────────────────────── */
        <div style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(380px, 1fr))",
          gap: "20px"
        }}>
          {sortedClients.map((client) => {
            const clientEvents = getFilteredEventsForClient(client.clientName);
            const hasEvents = clientEvents.length > 0;
            // Show up to 15 matching events in the in-card scrollable container
            const displayEvents = clientEvents.slice(0, 15);
            const cardTitle = client.displayName || client.clientName;

            return (
              <div
                key={client.clientName}
                style={{
                  background: "#fff",
                  borderRadius: "8px",
                  border: "1px solid #e2e8f0",
                  boxShadow: "0 1px 3px rgba(0,0,0,0.04)",
                  display: "flex",
                  flexDirection: "column",
                  overflow: "hidden"
                }}
              >
                {/* CARD HEADER */}
                <div style={{
                  padding: "12px 16px",
                  background: "#f8fafc",
                  borderBottom: "1px solid #e2e8f0",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center"
                }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                    <span style={{
                      width: "8px",
                      height: "8px",
                      borderRadius: "50%",
                      background: hasEvents ? "#10b981" : "#cbd5e1"
                    }} />
                    <strong style={{ fontSize: "var(--pma-text-lg, 15px)", color: "#0f172a" }}>
                      {cardTitle}
                    </strong>
                  </div>
                  <button
                    onClick={() => {
                      setSelectedClient(client.clientName);
                      loadActivity({ clientName: client.clientName, includeRoutine, eventType: selectedEventType });
                    }}
                    style={{
                      background: "none",
                      border: "none",
                      color: "#0284c7",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: "600",
                      cursor: "pointer",
                      padding: "0"
                    }}
                  >
                    View full feed →
                  </button>
                </div>

                {/* IN-CARD SCROLLABLE CONTAINER WITH HOVER-INTENT ACTIVATION */}
                <CardScrollContainer hasEvents={hasEvents}>
                  {!hasEvents && (isLoading || isRefreshing) ? (
                    <div style={{ padding: "30px 16px", display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", color: "#64748b", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "500" }}>
                      <Spinner size={14} color="#0284c7" />
                      <span>Loading activity...</span>
                    </div>
                  ) : !hasEvents ? (
                    <div style={{ padding: "30px 16px", textAlign: "center", color: "#94a3b8", fontSize: "var(--pma-text-sm, 12px)" }}>
                      {selectedEventType !== "all"
                        ? `No ${effectiveIsAdmin && excludeAdmin ? "non-admin " : ""}${activeEventTypeOption.label.toLowerCase()} activity recorded`
                        : `No recent ${effectiveIsAdmin && excludeAdmin ? "non-admin " : ""}activity recorded`}
                    </div>
                  ) : (
                    displayEvents.map(ev => renderEventItem(ev, true))
                  )}
                </CardScrollContainer>

                {/* CARD FOOTER */}
                {hasEvents && (
                  <div style={{
                    padding: "8px 16px",
                    background: "#f8fafc",
                    borderTop: "1px solid #f1f5f9",
                    fontSize: "var(--pma-text-xs, 11px)",
                    color: "#64748b",
                    display: "flex",
                    justifyContent: "space-between"
                  }}>
                    <span>Showing latest {displayEvents.length} of {clientEvents.length}</span>
                    {clientEvents.length > 15 && (
                      <span
                        style={{ color: "#0284c7", cursor: "pointer", fontWeight: "600" }}
                        onClick={() => {
                          setSelectedClient(client.clientName);
                          loadActivity({ clientName: client.clientName, includeRoutine, eventType: selectedEventType });
                        }}
                      >
                        +{clientEvents.length - 15} more in timeline
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
