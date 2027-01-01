import React, { useEffect, useMemo, useState } from "react";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../utils/searchHelpers";
import Spinner from "./Spinner";
import Skeleton from "./Skeleton";
import AnimatedAlertExitWrapper from "./alerts/AnimatedAlertExitWrapper";
import { useIgnoredAlerts } from "../hooks/useIgnoredAlerts";
import { useAlertExitMap } from "../hooks/useAlertExitMap";
import { useTriage } from "../contexts/TriageContext";
import { useAuth } from "../hooks/useAuth";
import { getAlertExitState } from "../utils/alertExitAnimation";
import { getFlagName as defaultGetFlagName, PROACTIVE_TYPE_LABELS as DEFAULT_PROACTIVE_LABELS, parseSheetDate, formatSeenTimestamp, sanitizeSpreadsheetTerms } from "../utils/helpers";

export default function IgnoredAlertsView({
  styles,
  getFlagName = defaultGetFlagName,
  PROACTIVE_TYPE_LABELS = DEFAULT_PROACTIVE_LABELS,
  topTabsBar = null,
}) {
  const { user } = useAuth();
  const isReadOnly = Boolean(user?.isReadOnly);
  const isSysAdmin = Boolean(!isReadOnly && (user?.isAdmin || user?.role === "Admin"));
  const cleanErr = (m) => (isSysAdmin ? String(m || "") : sanitizeSpreadsheetTerms(String(m || "")));
  const { acceptError, setAcceptError, setScreen } = useTriage();
  const { ignoredAlerts, isLoadingIgnored, isUnignoring, unignoreAlert, loadIgnoredAlerts } = useIgnoredAlerts(setAcceptError);
  const { exitingAlerts, animateAlertExit } = useAlertExitMap();
  const [isFixingHashes, setIsFixingHashes] = useState(false);
  const [rehashSuccessMsg, setRehashSuccessMsg] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [clientFilter, setClientFilter] = useState("all");
  const [typeFilter, setTypeFilter] = useState("all");
  const [onlyReviewDue, setOnlyReviewDue] = useState(false);

  useEffect(() => {
    loadIgnoredAlerts();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const getReadableType = (alert) => {
    const raw = alert?.flagType || alert?.alertType || "";
    return PROACTIVE_TYPE_LABELS[raw] || getFlagName?.(raw) || raw || "Alert";
  };

  const formatReviewDate = (iso) => {
    if (!iso) return "";
    const d = parseSheetDate(iso);
    if (!d) return iso;
    return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  };

  const clientOptions = useMemo(() => {
    return Array.from(new Set((ignoredAlerts || []).map((a) => String(a?.clientName || "").trim()).filter(Boolean)))
      .sort((a, b) => a.localeCompare(b));
  }, [ignoredAlerts]);

  const typeOptions = useMemo(() => {
    const map = new Map();
    for (const a of ignoredAlerts || []) {
      const key = String(a?.flagType || a?.alertType || "").trim();
      if (!key || map.has(key)) continue;
      map.set(key, getReadableType(a));
    }
    return Array.from(map.entries()).sort((a, b) => a[1].localeCompare(b[1]));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ignoredAlerts]);

  const reviewDueCount = useMemo(
    () => (ignoredAlerts || []).filter((a) => a.isReviewDue).length,
    [ignoredAlerts]
  );

  const filteredAlerts = useMemo(() => {
    const parsedSearch = compileSearchQuery(searchQuery);
    return (ignoredAlerts || []).filter((a) => {
      if (clientFilter !== "all" && String(a.clientName || "").trim() !== clientFilter) return false;
      const tKey = String(a?.flagType || a?.alertType || "").trim();
      if (typeFilter !== "all" && tKey !== typeFilter) return false;
      if (onlyReviewDue && !a.isReviewDue) return false;
      if (!parsedSearch.isEmpty) {
        if (!matchesCompiledSearchQuery([a.clientName, getReadableType(a), a.alertSummary, a.ignoreReason], parsedSearch)) return false;
      }
      return true;
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ignoredAlerts, clientFilter, typeFilter, onlyReviewDue, searchQuery]);

  const hasFilters = Boolean(searchQuery.trim() || clientFilter !== "all" || typeFilter !== "all" || onlyReviewDue);

  return (
    <div className="pma-page-container" style={styles.container}>
      <div style={styles.header}>
        <h1 style={styles.title}>Ignored alerts</h1>
        <p style={styles.subtitle}>Alerts permanently excluded from triage unless their underlying data changes</p>
      </div>

      {topTabsBar}

      <div style={styles.card}>
        {acceptError && <div style={styles.errorBanner}>{cleanErr(acceptError)}</div>}
        {rehashSuccessMsg && (
          <div style={{ padding: "10px 14px", marginBottom: "12px", borderRadius: "8px", background: "#f0fdf4", border: "1px solid #bbf7d0", color: "#166534", fontSize: "var(--pma-text-base, 13px)", fontWeight: 600 }}>
            {rehashSuccessMsg}
          </div>
        )}

        {!isLoadingIgnored && ignoredAlerts.length > 0 && (
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center", marginBottom: "14px", paddingBottom: "12px", borderBottom: "1px solid #e2e8f0" }}>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search by client, alert type, summary, or reason..."
              style={{ flex: "1 1 220px", fontSize: "var(--pma-text-input, 13px)", padding: "7px 10px", border: "1px solid #cbd5e1", borderRadius: "6px", backgroundColor: "#ffffff" }}
            />
            <select
              value={clientFilter}
              onChange={(e) => setClientFilter(e.target.value)}
              style={{ fontSize: "var(--pma-text-input, 13px)", padding: "7px 10px", border: "1px solid #cbd5e1", borderRadius: "6px", backgroundColor: "#ffffff", color: "#334155" }}
            >
              <option value="all">All clients ({clientOptions.length})</option>
              {clientOptions.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              style={{ fontSize: "var(--pma-text-input, 13px)", padding: "7px 10px", border: "1px solid #cbd5e1", borderRadius: "6px", backgroundColor: "#ffffff", color: "#334155" }}
            >
              <option value="all">All alert types</option>
              {typeOptions.map(([k, label]) => (
                <option key={k} value={k}>{label}</option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => setOnlyReviewDue((v) => !v)}
              style={{
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: "600",
                padding: "6px 11px",
                borderRadius: "999px",
                cursor: "pointer",
                border: `1px solid ${onlyReviewDue ? "#d97706" : "#cbd5e1"}`,
                backgroundColor: onlyReviewDue ? "#fef3c7" : "#f8fafc",
                color: onlyReviewDue ? "#92400e" : "#475569",
              }}
            >
              Review due ({reviewDueCount})
            </button>
            {hasFilters && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery("");
                  setClientFilter("all");
                  setTypeFilter("all");
                  setOnlyReviewDue(false);
                }}
                style={{ fontSize: "var(--pma-text-sm, 12px)", background: "none", border: "none", color: "#0066cc", cursor: "pointer", fontWeight: "600" }}
              >
                Clear filters
              </button>
            )}
          </div>
        )}

        {isLoadingIgnored ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "10px", padding: "8px 0" }}>
            {[0, 1, 2].map((i) => (
              <div key={i} style={{ padding: "14px 16px", border: "1px solid #e2e8f0", borderRadius: "6px", background: "#f8fafc", display: "flex", justifyContent: "space-between", alignItems: "center", gap: "16px" }}>
                <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: "6px" }}>
                  <Skeleton width="65%" height="15px" />
                  <Skeleton width="40%" height="12px" />
                </div>
                <Skeleton width="90px" height="30px" borderRadius="6px" />
              </div>
            ))}
          </div>
        ) : ignoredAlerts.length === 0 ? (
          <div style={{ textAlign: "center", padding: "24px", color: "#666" }}>
            No ignored alerts yet.
          </div>
        ) : filteredAlerts.length === 0 ? (
          <div style={{ textAlign: "center", padding: "24px", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
            No ignored alerts match your current filters.
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 0, marginBottom: "-10px" }}>
            {filteredAlerts.map((a) => {
              const ignoredTimestampLabel = a.ignoredAt
                ? formatSeenTimestamp(a.ignoredAt)
                : (a.lastSeen ? formatSeenTimestamp(a.lastSeen) : "—");
              const exitState = getAlertExitState(exitingAlerts, a, a.fingerprintHash);
              return (
                <AnimatedAlertExitWrapper key={a.fingerprintHash} exitState={exitState} gapPx={10}>
                  {({ badge, cardExitStyle, cardClassName }) => (
                    <div
                      className={cardClassName}
                      style={{
                        ...styles.ignoredAlertCard,
                        marginBottom: 0,
                        ...(a.status === "superseded" ? { background: "#fff8f2", borderColor: "#fed7aa" } : {}),
                        ...(a.isReviewDue ? { borderColor: "#f59e0b", background: "#fffbeb" } : {}),
                        ...cardExitStyle,
                      }}
                    >
                      {badge}
                <div style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "4px" }}>
                    <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "2px 8px", borderRadius: "999px", background: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe" }}>
                      {getReadableType(a)}
                    </span>
                    {a.status === "superseded" && (
                      <span style={{
                        fontSize: "var(--pma-text-xs, 11px)",
                        fontWeight: "600",
                        padding: "2px 8px",
                        borderRadius: "999px",
                        background: "#fff7ed",
                        color: "#c2410c",
                        border: "1px solid #fdba74",
                      }}>
                        Data changed since ignored
                      </span>
                    )}
                    {a.reviewAfterDate && (
                      <span style={{
                        fontSize: "var(--pma-text-xs, 11px)",
                        fontWeight: "600",
                        padding: "2px 8px",
                        borderRadius: "999px",
                        background: a.isReviewDue ? "#fef3c7" : "#f1f5f9",
                        color: a.isReviewDue ? "#92400e" : "#475569",
                        border: `1px solid ${a.isReviewDue ? "#f59e0b" : "#cbd5e1"}`,
                      }}>
                        {a.isReviewDue ? `Review due (${formatReviewDate(a.reviewAfterDate)})` : `Review after ${formatReviewDate(a.reviewAfterDate)}`}
                      </span>
                    )}
                  </div>
                  <div style={{ fontWeight: "600", fontSize: "var(--pma-text-md, 14px)", color: "#1a1a1a" }}>
                    {a.alertSummary || "(no summary)"}
                  </div>
                  <div style={styles.ignoredAlertMeta}>
                    {a.clientName} · Ignored {ignoredTimestampLabel}
                    {a.ignoredBy ? ` by ${a.ignoredBy}` : ""}
                  </div>
                  {a.ignoreReason && (
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "4px", fontStyle: "italic" }}>
                      Reason: {a.ignoreReason}
                    </div>
                  )}
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: "6px", flexShrink: 0 }}>
                  <button className="triage-btn"
                    onClick={() => {
                      if (isReadOnly) return;
                      unignoreAlert(a.fingerprintHash, {
                        beforeRemove: () =>
                          animateAlertExit(a, {
                            kind: "restored",
                            label: "Restored to alerts",
                            toastMessage: "Alert restored to active alerts",
                          }),
                      });
                    }}
                    disabled={isReadOnly || isUnignoring === a.fingerprintHash || Boolean(exitState)}
                    style={{
                      ...styles.unignoreButton,
                      opacity: isReadOnly || isUnignoring === a.fingerprintHash ? 0.6 : 1,
                      cursor: isReadOnly ? "not-allowed" : undefined,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                    }}
                  >
                    {isUnignoring === a.fingerprintHash ? <><Spinner size={11} /> Restoring...</> : "↩ Un-ignore"}
                  </button>
                </div>
              </div>
                  )}
                </AnimatedAlertExitWrapper>
              );
            })}
          </div>
        )}

        <div style={{ marginTop: "20px", display: "flex", gap: "10px", flexWrap: "wrap" }}>
          <button className="triage-btn"
            onClick={() => { setAcceptError(""); setScreen("clientSelection"); }}
            style={styles.buttonSecondary}
          >
            ← Back to clients
          </button>
          {isSysAdmin && (
          <button className="triage-btn"
            disabled={isFixingHashes || isReadOnly}
            onClick={async () => {
              if (isReadOnly || !isSysAdmin) return;
              setIsFixingHashes(true);
              try {
                setAcceptError("");
                setRehashSuccessMsg("");
                const r = await fetch("/api/triage", { method: "POST", headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ action: "rehash_ignored_alerts" }) });
                const d = await r.json();
                if (d.success) {
                  setRehashSuccessMsg(`Rehashed ${d.updated} of ${d.total} ignored alerts. Click Refresh to reload.`);
                } else {
                  setAcceptError(`Failed: ${d.error}`);
                }
              } catch (e) { setAcceptError(`Error: ${e.message}`); }
              finally { setIsFixingHashes(false); }
            }}
            style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-base, 13px)", display: "inline-flex", alignItems: "center", gap: "6px", opacity: isFixingHashes ? 0.7 : 1 }}
            title="Fix ignored alerts that reappeared after a system update"
          >
            {isFixingHashes ? <><Spinner size={12} /> Fixing hashes...</> : "Fix stale hashes"}
          </button>
          )}
        </div>
      </div>
    </div>
  );
}
